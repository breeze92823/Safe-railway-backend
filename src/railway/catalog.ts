// Iron Frontier Railway: the server's own price list and plausibility limits (Phase 10).
// Keep in step by hand with the client's src/config.js SHOP / UPGRADES / ECONOMY / SAVE. The
// server never takes a price, a wallet or an item from the client: purchases are checked here.
// Everything is in dollars earned in play; nothing is sold for premium currency or real money.

export interface Item {
  id: string;
  price: number;
  slot: "gun" | "paint" | "coat" | "whistle" | null; // null = passive upgrade
  train?: boolean; // owned by the train (co-op can split it later)
  page?: number; // Phase 17a: earned by finishing this Outlaw Ledger page, never bought
  levels?: number; // Part D: the highest level (2-5 are bought one at a time for levelPrice)
  minRoute?: number; // Part D: on sale once this route is open
  finish?: number; // Part D: on sale once a run on this route has been paid (that route's cosmetic set)
}

export const ITEMS: Item[] = [
  { id: "revolver", price: 0, slot: "gun" },
  { id: "rifle", price: 450, slot: "gun", levels: 5 },
  { id: "shotgun", price: 2500, slot: "gun", levels: 5, minRoute: 3 },
  { id: "lasso2", price: 600, slot: null, levels: 5 },
  { id: "spyglass", price: 2500, slot: null, minRoute: 3 },
  { id: "tender", price: 1100, slot: null, train: true },
  { id: "boiler", price: 1000, slot: null, train: true, levels: 5 },
  { id: "brake", price: 900, slot: null, train: true, levels: 5 },
  { id: "plates", price: 6000, slot: null, train: true, levels: 5, minRoute: 5 },
  { id: "paint-red", price: 0, slot: "paint" },
  { id: "paint-crimson", price: 225, slot: "paint" },
  { id: "paint-forest", price: 225, slot: "paint" },
  { id: "paint-navy", price: 225, slot: "paint" },
  { id: "coat-rust", price: 0, slot: "coat" },
  { id: "coat-duster", price: 200, slot: "coat" },
  { id: "coat-indigo", price: 200, slot: "coat" },
  { id: "whistle-std", price: 0, slot: "whistle" },
  { id: "whistle-chime", price: 175, slot: "whistle" },
  { id: "whistle-shriek", price: 175, slot: "whistle" },
  // Ledger rewards (client SHOP.items with `page`): price 0 but not free, not buyable.
  { id: "paint-gilt", price: 0, slot: "paint", page: 0 },
  { id: "coat-marshal", price: 0, slot: "coat", page: 1 },
  { id: "paint-outlaw", price: 0, slot: "paint", page: 2 },
  // Part D: a cosmetic set per route, on sale once that route is finished (client SHOP.items `finish`).
  ...([[1, "dust", 550], [2, "canyon", 1450], [3, "silver", 2500], [4, "trestle", 3500], [5, "thunder", 5500], [6, "gold", 10000]] as const).flatMap(([finish, key, price]) =>
    (["paint", "coat", "whistle"] as const).map((slot) => ({ id: `${slot}-${key}`, price, slot, finish })),
  ),
];
export const ITEM = new Map(ITEMS.map((i) => [i.id, i]));
export const FREE = ITEMS.filter((i) => i.price === 0 && i.page === undefined).map((i) => i.id);
// A page's cosmetic (client LEDGER.pages[i].item). The money and the pages themselves come from the shared rules (shared/daily.js).
export const PAGE_ITEMS = ["paint-gilt", "coat-marshal", "paint-outlaw"];
// A guest save joining an account brings at most this many Ledger kinds (never a whole page: guest saves cannot be checked).
export const GUEST_LEDGER_MAX = 5;
export const DEFAULTS = { gun: "revolver", paint: "paint-red", coat: "coat-rust", whistle: "whistle-std" } as const;
export const SLOTS = Object.keys(DEFAULTS) as (keyof typeof DEFAULTS)[];

// The bigger tender must never carry enough coal to skip a station: it holds `legs` legs of a
// route (client UPGRADES.tender.legs), at most `maxLegs` (rounded to whole shovels, as the client does).
export const TENDER = { legs: 1.78, maxLegs: 1.8 };

// What a run can plausibly pay one player, per route (client ECONOMY.routes). Route 1: a good
// run pays ~$300-450 (Phase 10 autopilot runs); the cap leaves room for a great one, no more.
// minSeconds: the shortest the run can take (3 legs at top speed plus the stops).
// Phase 11: Route 1 is 2 legs of 1200 m (about 4 min), Route 2 is 3 legs of 2000 m (about 8 min).
// shovelsPerLeg: for the tender check. repAboard / unlock mirror the client's ECONOMY.routes:
// Route 2 opens when a Route 1 run ends with >= 6 aboard and the saved reputation is >= 5.
export interface RouteRule {
  maxPayout: number;
  minSeconds: number;
  shovelsPerLeg: number;
  repAboard: number;
  unlock?: { after: number; aboard: number; rep: number };
}
export const ROUTES: Record<number, RouteRule> = {
  1: { maxPayout: 800, minSeconds: 100, shovelsPerLeg: 12, repAboard: 6 },
  2: { maxPayout: 2400, minSeconds: 210, shovelsPerLeg: 20, repAboard: 8, unlock: { after: 1, aboard: 6, rep: 5 } },
  // Phase 16a: Routes 3-6 (client ECONOMY.routes). maxPayout ~3.3x the autopilot net, minSeconds ~40% of it.
  3: { maxPayout: 5000, minSeconds: 240, shovelsPerLeg: 16, repAboard: 11, unlock: { after: 2, aboard: 8, rep: 10 } },
  4: { maxPayout: 7000, minSeconds: 330, shovelsPerLeg: 20, repAboard: 12, unlock: { after: 3, aboard: 11, rep: 15 } },
  5: { maxPayout: 11000, minSeconds: 480, shovelsPerLeg: 22, repAboard: 14, unlock: { after: 4, aboard: 12, rep: 20 } },
  6: { maxPayout: 17000, minSeconds: 700, shovelsPerLeg: 26, repAboard: 17, unlock: { after: 5, aboard: 14, rep: 25 } },
};
export const REP_GAIN = 5;
// Payouts accrue like tokens: one per PAYOUT_EVERY_MS of real time, banked up to PAYOUT_BANK
// (so a few runs queued while offline still go through, but a script cannot post a thousand).
export const PAYOUT_EVERY_MS = 150_000;
export const PAYOUT_BANK = 3;
// A guest save carried into an account brings at most this much (wallet + items, in dollars):
// guest saves live in the browser and cannot be checked.
export const GUEST_MIGRATE_MAX = 5000;

// Onboarding (Phase 12), mirrors the client's ONBOARD. The tip is money only (never Gems/Robux),
// paid once inside a `payout` op that carries `tutorial: true`; `mask` bounds the saved lesson bits.
export const ONBOARD = { tip: 100, mask: 63, lessonsMask: 255 }; // lessonsMask: the later short lessons (client ONBOARD.lessons), op `lesson`

// Part D: upgrade levels (client LEVELS / levelPrice): level n costs price x MULT^(n-1), rounded to ROUND. Money only.
export const LEVELS = { max: 5, mult: 1.8, round: 50 };
export const levelPrice = (it: Item, level: number) => (level <= 1 ? it.price : Math.round((it.price * Math.pow(LEVELS.mult, level - 1)) / LEVELS.round) * LEVELS.round);

export const SAVE_VERSION = 5;
export const HISTORY = 10;
export const APPLIED_MAX = 64;
export const OPS_PER_CALL = 32;
export const USER_ID_MAX = 128;
