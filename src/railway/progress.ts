import { cashMultiplier } from "../platform/events.js";
import { applyLedger, cleanLedger, dayOf, freshLedger, LEDGER, pagesDone } from "../shared/crewSim.js";
import { APPLIED_MAX, DEFAULTS, FREE, GUEST_LEDGER_MAX, LEVELS, PAGE_ITEMS, GUEST_MIGRATE_MAX, HISTORY, ONBOARD, ITEM, REP_GAIN, ROUTES, SAVE_VERSION, SLOTS, TENDER, levelPrice } from "./catalog.js";
import type { Item } from "./catalog.js";

// The saved progress and the ops that change it (Phase 10): the server's copy of the client's
// src/save/progress.js rules, plus the checks only the server can make (its price list, its saved
// wallet, the payout cap and rate, the guest-merge budget). Pure: no database here.

export interface RunSummary {
  version: number;
  route: number;
  aboard: number;
  tows: number;
  legs: number;
  time: number;
  float: number;
  ledger: Record<string, number>;
  bonus: number;
  loan: number;
  cashBox: number;
  net: number;
  team: number;
  personal: number;
  players: { id: number; team: number; personal: number; total: number; ledger: number }[];
  stats: { arrests: number; wrong: number; bandits: number; robbed: number; bridges: number; bridgesClean: number; boss: number };
  rep: number;
  at: number;
  paid?: number;
}

export interface Progress {
  version: number;
  wallet: number;
  owned: string[];
  equipped: Record<string, string>;
  train: Record<string, { paid: Record<string, number> }>;
  levels: Record<string, number>; // Part D: upgrade levels 2-5 (an owned item is level 1)
  routes: { unlocked: number[]; best: Record<string, number>; selected: number };
  onboarding: { taught: number; done: boolean; rewarded: boolean; lessons: number };
  hubGuide: boolean; // the hub's on-screen "how to play" card was finished or skipped: never shown again
  ledger: ReturnType<typeof freshLedger>;
  rep: number;
  runs: number;
  bestPayout: number;
  history: RunSummary[];
  applied: string[];
  migrated: string[];
}

const int = (v: unknown, lo = 0, hi = 1e12) => (typeof v === "number" && Number.isFinite(v) ? Math.max(lo, Math.min(hi, Math.round(v))) : lo);
const str = (v: unknown, max = 64) => (typeof v === "string" ? v.slice(0, max) : "");

export function fresh(): Progress {
  return { version: SAVE_VERSION, wallet: 0, owned: FREE.slice(), equipped: { ...DEFAULTS }, train: {}, levels: {}, routes: { unlocked: [1], best: {}, selected: 1 }, onboarding: { taught: 0, done: false, rewarded: false, lessons: 0 }, hubGuide: false, ledger: freshLedger(), rep: 0, runs: 0, bestPayout: 0, history: [], applied: [], migrated: [] };
}

export function summary(r: any): RunSummary | null {
  if (!r || typeof r !== "object") return null;
  const L = r.ledger ?? {};
  const ledger: Record<string, number> = {};
  for (const k of ["fares", "bounties", "bandits", "wrongArrest", "robbed", "leftBehind", "tow", "coal", "water", "shed", "blast", "herd", "limit", "rival"]) ledger[k] = int(L[k]);
  const players = Array.isArray(r.players) ? r.players.slice(0, 4).map((q: any) => ({ id: int(q?.id, 0, 3), team: int(q?.team), personal: int(q?.personal), total: int(q?.total), ledger: int(q?.ledger, 0, 0x7fff) })) : [];
  const C = r.counts ?? {};
  const S = r.stats ?? {};
  const stats = { arrests: int(S.arrests ?? C.bounties, 0, 99), wrong: int(S.wrong ?? C.wrongArrest, 0, 99), bandits: int(S.bandits ?? C.bandits, 0, 999), robbed: int(S.robbed ?? C.robbed, 0, 99), bridges: int(S.bridges ?? C.bridges, 0, 9), bridgesClean: int(S.bridgesClean ?? C.bridgesClean, 0, 9), boss: int(S.boss ?? C.boss, 0, 1) };
  return {
    version: 1,
    route: int(r.route, 1, 6),
    aboard: int(typeof r.bonus === "object" ? r.bonus?.aboard : r.aboard, 0, 99),
    tows: int(r.counts?.tows ?? r.tows, 0, 99),
    legs: int(r.legs, 0, 20),
    time: int(r.time, 0, 36000),
    float: int(r.float),
    ledger,
    stats,
    bonus: int(typeof r.bonus === "object" ? r.bonus?.amount : r.bonus),
    loan: int(typeof r.loan === "object" ? r.loan?.repay : r.loan),
    cashBox: int(r.cashBox),
    net: int(r.net),
    team: int(r.team),
    personal: int(r.personal),
    players,
    rep: int(r.rep, -1e6, 1e6),
    at: int(r.at ?? Date.now(), 0, 1e15),
    ...(r.paid !== undefined ? { paid: int(r.paid) } : {}),
  };
}

// 1 -> 2 (Phase 11, routes). A v1 save that finished any run has finished Route 1, so Route 2 is
// open; best payouts per route are rebuilt from the kept history and the saved best.
function upgrade(p: any): any {
  if (int(p?.version, 0, 99) >= 2) return p;
  const best: Record<number, number> = {};
  for (const h of Array.isArray(p.history) ? p.history : []) {
    const r = int(h?.route, 1, 6);
    best[r] = Math.max(best[r] ?? 0, int(h?.paid ?? h?.net));
  }
  if (int(p.bestPayout) > 0) best[1] = Math.max(best[1] ?? 0, int(p.bestPayout));
  const unlocked = [1];
  if (int(p.runs) > 0 || best[1] > 0) unlocked.push(2);
  return { ...p, routes: { unlocked, best, selected: 1 }, version: 2 };
}

// 2 -> 3 (Phase 12, onboarding). A save that has finished any run skips the tutorial for good.
function upgrade3(p: any): any {
  if (int(p?.version, 0, 99) >= 3) return p;
  const played = int(p.runs) > 0 || int(p.bestPayout) > 0 || (Array.isArray(p.history) && p.history.length > 0);
  return { ...p, onboarding: played ? { taught: ONBOARD.mask, done: true, rewarded: true, lessons: ONBOARD.lessonsMask } : { taught: 0, done: false, rewarded: false, lessons: 0 }, version: 3 };
}

// 3 -> 4 (Phase 17a): the Outlaw Ledger and the day's contracts. Past arrests were never recorded by kind: the book starts empty.
function upgrade4(p: any): any {
  if (int(p?.version, 0, 99) >= 4) return p;
  return { ...p, ledger: freshLedger(), version: 4 };
}

// 4 -> 5 (Part D): upgrade levels. Everything owned is level 1.
function upgrade5(p: any): any {
  if (int(p?.version, 0, 99) >= 5) return p;
  return { ...p, levels: {}, version: 5 };
}

// Part D: an item's level (0 not owned, 1 bought, 2-5 raised) and whether its route allows buying it.
export const levelOf = (p: Progress, id: string) => (owns(p, id) ? Math.max(1, p.levels?.[id] ?? 1) : 0);
export function lockedBy(p: Progress, it: Item): string {
  if (it.minRoute && !p.routes.unlocked.includes(it.minRoute)) return "route";
  if (it.finish && p.routes.best[it.finish] === undefined) return "finish";
  return "";
}

// lessons: the later short lessons seen. A save from before they existed has none recorded: 2+ runs = past them (all
// marked), anyone newer still gets them (mirrors the client's save/progress.js).
function cleanOnboarding(o: any, runs = 0): Progress["onboarding"] {
  const done = o?.done === true;
  const L = ONBOARD.lessonsMask;
  const lessons = typeof o?.lessons === "number" ? int(o.lessons, 0, L) & L : runs >= 2 ? L : 0;
  return { taught: int(o?.taught, 0, ONBOARD.mask) & ONBOARD.mask, done, rewarded: done || o?.rewarded === true, lessons };
}

function cleanRoutes(r: any): Progress["routes"] {
  const unlocked = new Set<number>([1]);
  if (Array.isArray(r?.unlocked)) for (const id of r.unlocked) if (ROUTES[id]) unlocked.add(id);
  const best: Record<string, number> = {};
  if (r?.best && typeof r.best === "object") for (const id of Object.keys(r.best)) if (ROUTES[+id]) best[id] = int(r.best[id]);
  const selected = unlocked.has(r?.selected) ? r.selected : 1;
  return { unlocked: [...unlocked].sort((a, b) => a - b), best, selected };
}

// Reputation a finished run earns: its own change (a tow costs) plus the clean-run gain.
function repChange(run: RunSummary): number {
  const R = ROUTES[run.route];
  const gain = R && run.aboard >= R.repAboard && !run.tows ? REP_GAIN : 0;
  return Math.max(-1e5, Math.min(1e5, run.rep)) + gain;
}

// Bounds and cleans any stored or client-sent save (unknown fields dropped).
export function clean(raw: any): Progress {
  const p = upgrade5(upgrade4(upgrade3(upgrade(raw && typeof raw === "object" ? raw : {}))));
  const out = fresh();
  out.wallet = int(p.wallet);
  const owned = new Set(FREE);
  out.ledger = cleanLedger(p.ledger);
  if (Array.isArray(p.owned)) for (const id of p.owned) if (ITEM.has(id) && !ITEM.get(id)!.train && ITEM.get(id)!.page === undefined) owned.add(id);
  // A finished page's cosmetic belongs to the ledger, never to a hand-written owned list.
  for (const pg of pagesDone(out.ledger.seen)) if (out.ledger.claimed & (1 << pg)) owned.add(PAGE_ITEMS[pg]);
  out.owned = [...owned];
  for (const slot of SLOTS) {
    const id = p.equipped?.[slot];
    if (owned.has(id) && ITEM.get(id)!.slot === slot) out.equipped[slot] = id;
  }
  if (p.train && typeof p.train === "object") {
    for (const id of Object.keys(p.train)) {
      if (!ITEM.get(id)?.train) continue;
      const paid: Record<string, number> = {};
      for (const [who, n] of Object.entries(p.train[id]?.paid ?? {})) paid[str(who)] = int(n);
      out.train[id] = { paid };
    }
  }
  out.routes = cleanRoutes(p.routes);
  if (p.levels && typeof p.levels === "object") {
    for (const id of Object.keys(p.levels)) {
      const it = ITEM.get(id);
      const n = int(p.levels[id], 0, it?.levels ?? 1);
      if (it?.levels && n >= 2 && owns(out, id)) out.levels[id] = n;
    }
  }
  out.onboarding = cleanOnboarding(p.onboarding, int(p.runs));
  out.hubGuide = p.hubGuide === true;
  out.rep = int(p.rep ?? 0, -1e6, 1e6);
  out.runs = int(p.runs);
  out.bestPayout = int(p.bestPayout);
  out.history = Array.isArray(p.history) ? (p.history.slice(-HISTORY).map(summary).filter(Boolean) as RunSummary[]) : [];
  out.applied = Array.isArray(p.applied) ? p.applied.filter((s: unknown) => typeof s === "string").slice(-APPLIED_MAX) : [];
  out.migrated = Array.isArray(p.migrated) ? p.migrated.filter((s: unknown) => typeof s === "string").slice(-32) : [];
  return out;
}

// A train upgrade is owned once the crew's chip-ins (`paid`, by who) add up to its price.
export const paidOf = (p: Progress, id: string) => Object.values(p.train[id]?.paid ?? {}).reduce((a, b) => a + b, 0);
export const owns = (p: Progress, id: string) => (ITEM.get(id)?.train ? paidOf(p, id) >= ITEM.get(id)!.price : p.owned.includes(id));

// What a run pays one player, if the books add up and the player is in them; else -1.
export function payoutOf(run: any, player = 0): number {
  const s = summary(run);
  if (!s || s.team + s.personal !== s.net) return -1;
  const q = s.players.find((x) => x.id === player);
  if (!q || q.team + q.personal !== q.total || q.total > s.net) return -1;
  return q.total;
}

export interface Clock {
  now: number; // epoch ms
  tokens: number; // payouts banked
  tokenAt: number; // epoch ms the bank was last topped up
}

export interface Result {
  id: string;
  ok: boolean;
  reason?: string;
  delta?: number;
  tip?: number;
  unlocked?: number[];
  ledger?: { kinds: number[]; pages: number[]; daily: number; contracts: any[]; money: number };
}

// Apply one client op on the server. Mutates p (and the payout clock).
export function applyOp(p: Progress, op: any, clock: Clock, who = "me"): Result {
  const id = str(op?.id, 80);
  if (!id) return { id: "", ok: false, reason: "bad" };
  if (p.applied.includes(id)) return { id, ok: true, reason: "dup", delta: 0 };
  const done = (r: Result) => {
    if (r.ok) {
      p.applied.push(id);
      if (p.applied.length > APPLIED_MAX) p.applied.splice(0, p.applied.length - APPLIED_MAX);
    }
    return r;
  };
  switch (op.kind) {
    case "payout": {
      const run = summary(op.run);
      let n = payoutOf(op.run, int(op.player, 0, 3));
      if (!run || n < 0) return { id, ok: false, reason: "books" };
      const R = ROUTES[run.route];
      if (!R) return { id, ok: false, reason: "route" };
      // The route must be unlocked in the SAVED progress (never in what the client says).
      if (!p.routes.unlocked.includes(run.route)) return { id, ok: false, reason: "locked" };
      if (run.time < R.minSeconds) return { id, ok: false, reason: "time" };
      if (clock.tokens < 1) return { id, ok: false, reason: "rate" };
      clock.tokens -= 1;
      n = Math.min(n, R.maxPayout);
      n = Math.round(n * cashMultiplier()); // a Boxity event (Double Cash): the server's own multiplier, 1 when none is running
      // Old Gus's tip: only the first Route 1 payout of a save that has not finished or skipped
      // the tutorial, and only when the op says it was the tutorial run. Decided here, once.
      const tip = op.tutorial === true && run.route === 1 && !p.onboarding.done && !p.onboarding.rewarded ? ONBOARD.tip : 0;
      p.onboarding = { taught: ONBOARD.mask, done: true, rewarded: true, lessons: p.onboarding.lessons };
      p.wallet += n + tip;
      p.runs++;
      p.bestPayout = Math.max(p.bestPayout, n);
      p.routes.best[run.route] = Math.max(p.routes.best[run.route] ?? 0, n);
      p.rep = Math.max(-1e6, Math.min(1e6, p.rep + repChange(run)));
      // The unlock is decided here from the books and the saved reputation, never sent by the client.
      const topBefore = Math.max(1, ...p.routes.unlocked); // the day's contracts are set by the routes open BEFORE this run opens another
      const opened: number[] = [];
      for (const [rid, rule] of Object.entries(ROUTES)) {
        const u = rule.unlock;
        if (u && u.after === run.route && run.aboard >= u.aboard && p.rep >= u.rep && !p.routes.unlocked.includes(+rid)) opened.push(+rid);
      }
      for (const rid of opened) p.routes.unlocked.push(rid);
      p.routes.unlocked.sort((a, b) => a - b);
      // Phase 17a: the Outlaw Ledger, the daily poster and the day's contracts. The DAY is this server's clock; the run's claim (a bitmask
      // of the kinds this player arrested) is bounded by the run's own arrest count (shared/daily.js applyLedger); all of it is
      // money or a cosmetic, and the payout caps above still bind the run itself.
      const seat = int(op.player, 0, 3);
      const led = applyLedger(p.ledger, run.players.find((q) => q.id === seat)?.ledger ?? 0, run, seat, topBefore, dayOf(clock.now));
      for (const pg of led.pages) if (!p.owned.includes(PAGE_ITEMS[pg])) p.owned.push(PAGE_ITEMS[pg]);
      p.wallet += led.money;
      p.history.push({ ...run, at: clock.now, paid: n });
      if (p.history.length > HISTORY) p.history.splice(0, p.history.length - HISTORY);
      return done({ id, ok: true, delta: n + tip + led.money, tip, unlocked: opened, ledger: led });
    }
    case "onboard": {
      // Lessons seen: bits are only ever added, and nothing is given for them.
      const bits = int(op.taught, 0, ONBOARD.mask) & ONBOARD.mask;
      if (p.onboarding.done || (p.onboarding.taught | bits) === p.onboarding.taught) return { id, ok: true, reason: "same", delta: 0 };
      p.onboarding.taught |= bits;
      return done({ id, ok: true, delta: 0 });
    }
    case "lesson": {
      // A later short lesson was played or skipped: bits are only ever added, nothing is given.
      const L = ONBOARD.lessonsMask;
      const bits = int(op.bit, 0, L) & L;
      if (!bits || (p.onboarding.lessons | bits) === p.onboarding.lessons) return { id, ok: true, reason: "same", delta: 0 };
      p.onboarding.lessons |= bits;
      return done({ id, ok: true, delta: 0 });
    }
    case "skip": {
      if (p.onboarding.done) return { id, ok: true, reason: "same", delta: 0 };
      p.onboarding = { taught: p.onboarding.taught, done: true, rewarded: true, lessons: p.onboarding.lessons }; // the tip is forfeited
      return done({ id, ok: true, delta: 0 });
    }
    case "hubguide": {
      // The hub's how-to card was completed or skipped: a one-way flag, nothing is given for it.
      if (p.hubGuide) return { id, ok: true, reason: "same", delta: 0 };
      p.hubGuide = true;
      return done({ id, ok: true, delta: 0 });
    }
    case "buy": {
      const it = ITEM.get(str(op.item));
      if (!it || it.page !== undefined) return { id, ok: false, reason: "item" }; // Ledger rewards are earned, never bought
      const why = lockedBy(p, it);
      if (why) return { id, ok: false, reason: why };
      const level = op.level === undefined ? 1 : int(op.level, 0, LEVELS.max);
      if (level >= 2) {
        // Part D: the next level of an owned item, one step at a time, paid by this player alone (this server's price).
        if (!it.levels || level > it.levels || levelOf(p, it.id) !== level - 1) return { id, ok: false, reason: "level" };
        const lcost = levelPrice(it, level);
        if (p.wallet < lcost) return { id, ok: false, reason: "funds" };
        p.wallet -= lcost;
        p.levels[it.id] = level;
        return done({ id, ok: true, delta: -lcost });
      }
      if (level !== 1) return { id, ok: false, reason: "level" };
      if (owns(p, it.id)) return { id, ok: false, reason: "owned" };
      if (it.id === "tender" && Object.values(ROUTES).some((r) => Math.round(r.shovelsPerLeg * TENDER.legs) > Math.floor(r.shovelsPerLeg * TENDER.maxLegs + 1e-6))) return { id, ok: false, reason: "cap" };
      // A train upgrade part-paid by the crew costs only what is left.
      const cost = it.train ? it.price - paidOf(p, it.id) : it.price;
      if (p.wallet < cost) return { id, ok: false, reason: "funds" };
      p.wallet -= cost;
      if (it.train) p.train[it.id] = { paid: { ...(p.train[it.id]?.paid ?? {}), [who]: (p.train[it.id]?.paid?.[who] ?? 0) + cost } };
      else p.owned.push(it.id);
      if (it.slot) p.equipped[it.slot] = it.id;
      return done({ id, ok: true, delta: -cost });
    }
    // --- Crew chip-in (Phase 13d). Only the crew room sends these (ids `chip:`; routes.ts refuses them from clients). ---
    // chip_out: the contributor pays; chip_in: the train's owner records it; chip_refund: a chip_in that failed.
    case "chip_out": {
      const amount = int(op.amount, 0, 1e9);
      if (!ITEM.get(str(op.item))?.train || amount <= 0) return { id, ok: false, reason: "item" };
      if (p.wallet < amount) return { id, ok: false, reason: "funds" };
      p.wallet -= amount;
      return done({ id, ok: true, delta: -amount });
    }
    case "chip_in": {
      const it = ITEM.get(str(op.item));
      const amount = int(op.amount, 0, 1e9);
      if (!it?.train || amount <= 0) return { id, ok: false, reason: "item" };
      if (it.id === "tender" && Object.values(ROUTES).some((r) => Math.round(r.shovelsPerLeg * TENDER.legs) > Math.floor(r.shovelsPerLeg * TENDER.maxLegs + 1e-6))) return { id, ok: false, reason: "cap" };
      if (amount > it.price - paidOf(p, it.id)) return { id, ok: false, reason: "done" }; // already paid up (or paid meanwhile)
      const from = str(op.from, 64) || "crew";
      p.train[it.id] = { paid: { ...(p.train[it.id]?.paid ?? {}), [from]: (p.train[it.id]?.paid?.[from] ?? 0) + amount } };
      return done({ id, ok: true, delta: 0 });
    }
    case "chip_refund": {
      const amount = int(op.amount, 0, 1e9);
      if (amount <= 0) return { id, ok: false, reason: "item" };
      p.wallet += amount;
      return done({ id, ok: true, delta: amount });
    }
    case "equip": {
      const it = ITEM.get(str(op.item));
      if (!it || it.slot !== op.slot || !owns(p, it.id)) return { id, ok: false, reason: "item" };
      p.equipped[it.slot] = it.id;
      return done({ id, ok: true, delta: 0 });
    }
    case "select": {
      const rid = int(op.route, 0, 99);
      if (!ROUTES[rid] || !p.routes.unlocked.includes(rid)) return { id, ok: false, reason: "locked" };
      if (p.routes.selected === rid) return { id, ok: true, reason: "same", delta: 0 };
      p.routes.selected = rid;
      return done({ id, ok: true, delta: 0 });
    }
    case "migrate": {
      // A guest save joins the account once. Guest saves live in the browser (unchecked), so
      // what one brings is limited to GUEST_MIGRATE_MAX dollars of wallet and items together.
      const gid = str(op.guestId);
      if (!gid) return { id, ok: false, reason: "bad" };
      if (p.migrated.includes(gid)) return done({ id, ok: true, reason: "dup", delta: 0 });
      const g = clean(op.guest);
      let left = GUEST_MIGRATE_MAX;
      for (const iid of g.owned) {
        const it = ITEM.get(iid)!;
        if (it.page !== undefined || owns(p, iid) || it.price > left) continue; // Ledger cosmetics come only from the account's own ledger
        left -= it.price;
        p.owned.push(iid);
      }
      for (const iid of Object.keys(g.train)) {
        const it = ITEM.get(iid)!;
        if (owns(p, iid) || it.price > left) continue;
        left -= it.price;
        p.train[iid] = { paid: { [who]: it.price } };
      }
      for (const iid of Object.keys(g.levels)) {
        const it = ITEM.get(iid)!;
        for (let n = levelOf(p, iid) + 1; n <= g.levels[iid] && owns(p, iid); n++) {
          const c = levelPrice(it, n);
          if (c > left) break;
          left -= c;
          p.levels[iid] = n;
        }
      }
      // The guest's choices stand where the account still wears the defaults.
      for (const slot of SLOTS) {
        const eid = g.equipped[slot];
        if (p.equipped[slot] === DEFAULTS[slot] && owns(p, eid)) p.equipped[slot] = eid;
      }
      // Old Gus's tip is paid once per ACCOUNT, by a server-checked payout. A guest save is
      // editable, so when this account already had its tip (paid or forfeited) a guest that
      // claims one too gets that much less wallet: editing the guest cannot mint it again.
      const tipAgain = g.onboarding.rewarded && p.onboarding.rewarded ? ONBOARD.tip : 0;
      const add = Math.min(Math.max(0, g.wallet - tipAgain), left);
      p.wallet += add;
      p.runs += Math.min(g.runs, 1000);
      p.bestPayout = Math.max(p.bestPayout, Math.min(g.bestPayout, ROUTES[1].maxPayout));
      // A guest's unlocks stand (a guest save cannot be checked, and the payout caps still bind).
      for (const rid of g.routes.unlocked) if (!p.routes.unlocked.includes(rid)) p.routes.unlocked.push(rid);
      p.routes.unlocked.sort((a, b) => a - b);
      for (const [rid, v] of Object.entries(g.routes.best)) p.routes.best[rid] = Math.max(p.routes.best[rid] ?? 0, Math.min(v, ROUTES[+rid].maxPayout));
      p.history = p.history.concat(g.history).sort((a, b) => a.at - b.at).slice(-HISTORY);
      p.onboarding.taught |= g.onboarding.taught;
      p.onboarding.lessons |= g.onboarding.lessons;
      if (g.onboarding.done) p.onboarding = { taught: ONBOARD.mask, done: true, rewarded: true, lessons: p.onboarding.lessons };
      // The guest's Ledger entries: at most GUEST_LEDGER_MAX kinds, never a page's cosmetic or money (a guest save cannot be checked).
      let room = GUEST_LEDGER_MAX;
      for (let b = 0; b < 15 && room > 0; b++) {
        const bit = 1 << b;
        if (g.ledger.seen & bit && !(p.ledger.seen & bit)) {
          p.ledger.seen |= bit;
          room--;
        }
      }
      p.migrated.push(gid);
      if (p.migrated.length > 32) p.migrated.splice(0, p.migrated.length - 32);
      return done({ id, ok: true, delta: add });
    }
    default:
      return { id, ok: false, reason: "kind" };
  }
}

// Top up the payout bank for the time that has passed.
export function refill(clock: Clock, everyMs: number, bank: number) {
  if (clock.tokenAt <= 0) {
    clock.tokens = bank;
    clock.tokenAt = clock.now;
    return;
  }
  const earned = Math.floor((clock.now - clock.tokenAt) / everyMs);
  if (earned > 0) {
    clock.tokens = Math.min(bank, clock.tokens + earned);
    clock.tokenAt = clock.tokens >= bank ? clock.now : clock.tokenAt + earned * everyMs;
  }
}
