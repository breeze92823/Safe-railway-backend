import { APPLIED_MAX, DEFAULTS, FREE, GUEST_MIGRATE_MAX, HISTORY, ITEM, ROUTES, SAVE_VERSION, SLOTS, TENDER } from "./catalog.js";

// The saved progress and the ops that change it (Phase 10): the server's copy of the client's
// src/save/progress.js rules, plus the checks only the server can make (its price list, its saved
// wallet, the payout cap and rate, the guest-merge budget). Pure: no database here.

export interface RunSummary {
  version: number;
  route: number;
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
  players: { id: number; team: number; personal: number; total: number }[];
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
  return { version: SAVE_VERSION, wallet: 0, owned: FREE.slice(), equipped: { ...DEFAULTS }, train: {}, rep: 0, runs: 0, bestPayout: 0, history: [], applied: [], migrated: [] };
}

export function summary(r: any): RunSummary | null {
  if (!r || typeof r !== "object") return null;
  const L = r.ledger ?? {};
  const ledger: Record<string, number> = {};
  for (const k of ["fares", "bounties", "bandits", "wrongArrest", "robbed", "leftBehind", "tow", "coal", "water"]) ledger[k] = int(L[k]);
  const players = Array.isArray(r.players) ? r.players.slice(0, 4).map((q: any) => ({ id: int(q?.id, 0, 3), team: int(q?.team), personal: int(q?.personal), total: int(q?.total) })) : [];
  return {
    version: 1,
    route: int(r.route, 1, 6),
    legs: int(r.legs, 0, 20),
    time: int(r.time, 0, 36000),
    float: int(r.float),
    ledger,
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

// Bounds and cleans any stored or client-sent save (unknown fields dropped).
export function clean(raw: any): Progress {
  const p = raw && typeof raw === "object" ? raw : {};
  const out = fresh();
  out.wallet = int(p.wallet);
  const owned = new Set(FREE);
  if (Array.isArray(p.owned)) for (const id of p.owned) if (ITEM.has(id) && !ITEM.get(id)!.train) owned.add(id);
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
  out.rep = int(p.rep, -1e6, 1e6);
  out.runs = int(p.runs);
  out.bestPayout = int(p.bestPayout);
  out.history = Array.isArray(p.history) ? (p.history.slice(-HISTORY).map(summary).filter(Boolean) as RunSummary[]) : [];
  out.applied = Array.isArray(p.applied) ? p.applied.filter((s: unknown) => typeof s === "string").slice(-APPLIED_MAX) : [];
  out.migrated = Array.isArray(p.migrated) ? p.migrated.filter((s: unknown) => typeof s === "string").slice(-32) : [];
  return out;
}

const owns = (p: Progress, id: string) => (ITEM.get(id)?.train ? !!p.train[id] : p.owned.includes(id));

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
      if (run.time < R.minSeconds) return { id, ok: false, reason: "time" };
      if (clock.tokens < 1) return { id, ok: false, reason: "rate" };
      clock.tokens -= 1;
      n = Math.min(n, R.maxPayout);
      p.wallet += n;
      p.runs++;
      p.bestPayout = Math.max(p.bestPayout, n);
      p.rep = run.rep;
      p.history.push({ ...run, at: clock.now, paid: n });
      if (p.history.length > HISTORY) p.history.splice(0, p.history.length - HISTORY);
      return done({ id, ok: true, delta: n });
    }
    case "buy": {
      const it = ITEM.get(str(op.item));
      if (!it) return { id, ok: false, reason: "item" };
      if (owns(p, it.id)) return { id, ok: false, reason: "owned" };
      if (it.id === "tender" && TENDER.shovels > TENDER.perLeg * TENDER.maxLegs) return { id, ok: false, reason: "cap" };
      if (p.wallet < it.price) return { id, ok: false, reason: "funds" };
      p.wallet -= it.price;
      if (it.train) p.train[it.id] = { paid: { [who]: it.price } };
      else p.owned.push(it.id);
      if (it.slot) p.equipped[it.slot] = it.id;
      return done({ id, ok: true, delta: -it.price });
    }
    case "equip": {
      const it = ITEM.get(str(op.item));
      if (!it || it.slot !== op.slot || !owns(p, it.id)) return { id, ok: false, reason: "item" };
      p.equipped[it.slot] = it.id;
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
        if (owns(p, iid) || it.price > left) continue;
        left -= it.price;
        p.owned.push(iid);
      }
      for (const iid of Object.keys(g.train)) {
        const it = ITEM.get(iid)!;
        if (owns(p, iid) || it.price > left) continue;
        left -= it.price;
        p.train[iid] = { paid: { [who]: it.price } };
      }
      // The guest's choices stand where the account still wears the defaults.
      for (const slot of SLOTS) {
        const eid = g.equipped[slot];
        if (p.equipped[slot] === DEFAULTS[slot] && owns(p, eid)) p.equipped[slot] = eid;
      }
      const add = Math.min(g.wallet, left);
      p.wallet += add;
      p.runs += Math.min(g.runs, 1000);
      p.bestPayout = Math.max(p.bestPayout, Math.min(g.bestPayout, ROUTES[1].maxPayout));
      p.history = p.history.concat(g.history).sort((a, b) => a.at - b.at).slice(-HISTORY);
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
