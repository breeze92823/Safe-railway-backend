import { existsSync, mkdirSync, readFileSync, writeFile } from "fs";
import type { Collection } from "mongodb";

import { getCollection } from "../db.js";
import { PAYOUT_BANK, PAYOUT_EVERY_MS } from "./catalog.js";
import { applyOp, clean, fresh, refill, type Progress, type Result } from "./progress.js";
import { reportRun } from "./leaderboard.js";
import { noteProgress } from "./../platform/stats.js";
import { awardFor } from "./../platform/badges.js";
import { sameAccount, verifyReward, videoConfig, videosNeeded } from "../platform/rewarded.js";
import { dayOf } from "../shared/crewSim.js";

// Where Iron Frontier Railway saves live: the `railway` Mongo collection when the database is up,
// else a process map (written to data/railway-dev.json outside production, so a local server
// restart keeps them). One write chain per user, so two requests for one account never interleave.

export interface RailwayDoc {
  _id: string;
  progress: Progress;
  tokens: number;
  tokenAt: number;
  updatedAt: Date;
  videos?: Record<string, number>; // videos watched toward each video item (progress is saved; reset when the item is given)
  ad?: { day: number; n: number }; // the day's cash-bonus videos
}

const memory = new Map<string, RailwayDoc>();
const FILE = "data/railway-dev.json";
const useFile = process.env.NODE_ENV !== "production" && !process.env.RAILWAY_NO_FILE;
let fileLoaded = false;
let fake: Collection<RailwayDoc> | null | undefined;

// Test seam: undefined = the real store; null = memory only; a fake collection otherwise.
export function __setRailwayForTest(c: Collection<RailwayDoc> | null | undefined): void {
  fake = c;
  memory.clear();
  fileLoaded = true;
}

function collection(): Collection<RailwayDoc> | null {
  if (fake !== undefined) return fake;
  return getCollection<RailwayDoc>("railway");
}

function loadFile() {
  if (fileLoaded) return;
  fileLoaded = true;
  if (!useFile || !existsSync(FILE)) return;
  try {
    const rows = JSON.parse(readFileSync(FILE, "utf8")) as RailwayDoc[];
    for (const r of rows) memory.set(r._id, { ...r, updatedAt: new Date(r.updatedAt) });
  } catch (err) {
    console.warn("[railway] dev save file unreadable:", err);
  }
}
let fileTimer: NodeJS.Timeout | null = null;
function saveFile() {
  if (!useFile || fake !== undefined || fileTimer) return;
  fileTimer = setTimeout(() => {
    fileTimer = null;
    try {
      mkdirSync("data", { recursive: true });
      writeFile(FILE, JSON.stringify([...memory.values()]), () => {});
    } catch {
      // dev convenience only
    }
  }, 200);
}

async function read(userId: string): Promise<RailwayDoc> {
  const c = collection();
  if (c) {
    const doc = await c.findOne({ _id: userId });
    if (doc) return { ...doc, progress: clean(doc.progress) };
  } else {
    loadFile();
    const doc = memory.get(userId);
    if (doc) return { ...doc, progress: clean(doc.progress) };
  }
  return { _id: userId, progress: fresh(), tokens: PAYOUT_BANK, tokenAt: 0, updatedAt: new Date() };
}

async function write(doc: RailwayDoc): Promise<void> {
  doc.updatedAt = new Date();
  const c = collection();
  if (c) {
    await c.replaceOne({ _id: doc._id }, doc, { upsert: true });
  } else {
    memory.set(doc._id, doc);
    saveFile();
  }
}

// One chain of work per user id (a single server process; Legion runs one per game channel).
const chains = new Map<string, Promise<unknown>>();
function serial<T>(userId: string, fn: () => Promise<T>): Promise<T> {
  const prev = chains.get(userId) ?? Promise.resolve();
  const next = prev.then(fn, fn);
  chains.set(userId, next.catch(() => {}));
  next.finally(() => {
    if (chains.get(userId) === next) chains.delete(userId);
  }).catch(() => {});
  return next;
}

export async function loadSave(userId: string): Promise<Progress> {
  return (await read(userId)).progress;
}

export function applyOps(userId: string, ops: unknown[], now = Date.now()): Promise<{ progress: Progress; results: Result[] }> {
  return serial(userId, async () => {
    const doc = await read(userId);
    const clock = { now, tokens: doc.tokens, tokenAt: doc.tokenAt };
    refill(clock, PAYOUT_EVERY_MS, PAYOUT_BANK);
    const results: Result[] = [];
    const runs: any[] = []; // Part D: accepted payouts, reported to the platform's leaderboards once saved
    let changed = false;
    for (const op of ops) {
      const r = applyOp(doc.progress, op, clock);
      results.push(r);
      if (r.ok && r.reason !== "dup") changed = true;
      if (r.ok && r.reason !== "dup" && (op as any)?.kind === "payout") runs.push(doc.progress.history.at(-1));
      if (!r.ok) console.warn(`[railway] ${userId}: refused ${(op as any)?.kind} (${r.reason})`);
    }
    doc.tokens = clock.tokens;
    doc.tokenAt = clock.tokenAt;
    if (changed) await write(doc);
    for (const run of runs) if (run) reportRun(userId, run);
    if (changed) {
      noteProgress(userId, doc.progress);
      if (runs.length) void awardFor(userId, doc.progress).catch(() => {});
    }
    return { progress: doc.progress, results };
  });
}

// --- Rewarded videos (Boxity checks the video; this server checks the token and gives the reward) ---
export const AD_CASH = { placement: "cash", amount: 40, perDay: 5 };

// Progress toward each video item and what is on offer (the admins' counts), for the client's panel.
export async function videoState(userId: string) {
  const doc = await read(userId);
  return { videos: doc.videos ?? {}, config: videoConfig(), owned: doc.progress.owned, ad: { amount: AD_CASH.amount, left: Math.max(0, AD_CASH.perDay - (doc.ad?.day === dayOf(Date.now()) ? doc.ad.n : 0)) } };
}

// One verified video toward a video item. +1 progress; at the item's count the item is given and the progress reset in the SAME write.
export function watchVideo(userId: string, itemId: unknown, token: unknown): Promise<{ ok: boolean; reason?: string; granted?: boolean; progress?: Progress; videos?: Record<string, number> }> {
  return serial(userId, async () => {
    const id = typeof itemId === "string" ? itemId : "";
    const need = videosNeeded(id);
    if (need === null) return { ok: false, reason: "item" };
    const doc = await read(userId);
    if (doc.progress.owned.includes(id)) return { ok: false, reason: "owned" };
    const v = await verifyReward(token);
    if (!v.valid || v.placement !== `item-${id}` || !sameAccount(v, userId)) return { ok: false, reason: v.reason ?? "token" };
    doc.videos = { ...(doc.videos ?? {}) };
    const n = (doc.videos[id] ?? 0) + 1;
    let granted = false;
    if (n >= need) {
      doc.progress.owned.push(id);
      delete doc.videos[id];
      granted = true;
    } else doc.videos[id] = n;
    await write(doc);
    return { ok: true, granted, progress: doc.progress, videos: doc.videos };
  });
}

// A cash-bonus video: a small, capped sum (per day, on this server's clock), granted only for a token Boxity vouches for.
export function adReward(userId: string, token: unknown, now = Date.now()): Promise<{ ok: boolean; reason?: string; delta?: number; progress?: Progress; left?: number }> {
  return serial(userId, async () => {
    const doc = await read(userId);
    const day = dayOf(now);
    const used = doc.ad?.day === day ? doc.ad.n : 0;
    if (used >= AD_CASH.perDay) return { ok: false, reason: "limit" };
    const v = await verifyReward(token);
    if (!v.valid || v.placement !== AD_CASH.placement || !sameAccount(v, userId)) return { ok: false, reason: v.reason ?? "token" };
    doc.ad = { day, n: used + 1 };
    doc.progress.wallet += AD_CASH.amount;
    await write(doc);
    noteProgress(userId, doc.progress);
    return { ok: true, delta: AD_CASH.amount, progress: doc.progress, left: AD_CASH.perDay - doc.ad.n };
  });
}
