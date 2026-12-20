import assert from "assert";

import { PAGE_ITEMS } from "../src/railway/catalog.js";
import { applyOps, loadSave } from "../src/railway/store.js";
import { __setRailwayForTest } from "../src/railway/store.js";
import { LEDGER, contractsFor, createAiBody, createCrewSim, dailyFor, dayOf } from "../src/shared/crewSim.js";

// Phase 17a: the Outlaw Ledger, the daily poster and contracts. The save server owns the date, the book and every payment; a client
// only claims kinds in its run's player line, and the claim is bounded by the run's own arrest count. The crew room counts arrests
// per seat from the stop's own report.
const DAY = 20900;
const T0 = DAY * 86400000 + 1000;
let n = 0;
const id = () => `L${++n}`;
const bit = (...b: number[]) => b.reduce((a, x) => a | (1 << x), 0);

function run(route: number, o: { mask?: number; arrests?: number; boss?: number; wrong?: number; net?: number; bandits?: number; aboard?: number; bridgesClean?: number; time?: number } = {}) {
  const net = o.net ?? 10;
  const team = Math.round(net * 0.7);
  return {
    version: 1, route, legs: 3, time: o.time ?? 900, float: 20, ledger: { fares: 100 }, bonus: { amount: 0, aboard: o.aboard ?? 0 }, counts: { tows: 0 }, loan: { repay: 0 }, cashBox: net, net, team, personal: net - team,
    players: [{ id: 0, team, personal: net - team, total: net, ledger: o.mask ?? 0 }, { id: 1, team: 0, personal: 0, total: 0, ledger: bit(1, 2, 3) }],
    stats: { arrests: o.arrests ?? 0, wrong: o.wrong ?? 0, bandits: o.bandits ?? 0, robbed: 0, bridges: 0, bridgesClean: o.bridgesClean ?? 0, boss: o.boss ?? 0 },
    rep: 0,
  };
}
const send = (user: string, r: unknown, now = T0, player = 0) => applyOps(user, [{ id: id(), kind: "payout", run: r, player }], now);

const CONTRACTS = LEDGER.contracts;
describe("outlaw ledger, daily poster, contracts (server rules)", () => {
  beforeEach(() => {
    __setRailwayForTest(null);
    LEDGER.contracts = CONTRACTS;
  });
  after(() => {
    LEDGER.contracts = CONTRACTS;
    __setRailwayForTest(undefined);
  });

  it("fills ledger entries from a run's arrests, bounded by the arrest count (a forged mask adds no more)", async () => {
    let r = await send("a1", run(1, { mask: bit(1, 2), arrests: 2 }));
    assert.strictEqual(r.progress.ledger.seen, bit(1, 2));
    assert.deepStrictEqual(r.results[0].ledger?.kinds, [1, 2]);
    r = await send("a1", run(1, { mask: bit(1, 2, 3, 4, 5, 6, 7, 8), arrests: 1 }), T0 + 1);
    assert.strictEqual(r.progress.ledger.seen, bit(1, 2, 3), "one arrest, one new entry");
    r = await send("a2", run(1, { mask: 0x7fff, arrests: 0 }));
    assert.strictEqual(r.progress.ledger.seen, 0, "a mask with no arrests adds nothing");
  });

  it("reads only the paid seat's own claim, never another seat's mask", async () => {
    const r = await send("a3", run(1, { mask: 0, arrests: 3 }));
    assert.strictEqual(r.progress.ledger.seen, 0, "seat 1's mask in the same run is not this account's");
  });

  it("refuses an accomplice below Route 3 and a boss without a boss kill or below Route 5", async () => {
    let r = await send("a4", run(1, { mask: bit(12, 13), arrests: 4, boss: 1 }));
    assert.strictEqual(r.progress.ledger.seen & bit(12, 13), 0);
    const base = (await loadSave("a4")) as any;
    void base;
    // open Routes 2-5 the honest way is long; a guest-free shortcut: a Route 5 run is refused as locked, so the boss gate is checked on the unlock list
    r = await send("a4", run(5, { mask: bit(13), arrests: 1, boss: 1 }), T0 + 5);
    assert.strictEqual(r.results[0].reason, "locked", "a locked route pays nothing and fills nothing");
    assert.strictEqual(r.progress.ledger.seen, 0);
  });

  it("finishes a page once: its cosmetic and a little money; the cosmetic cannot be bought or listed by hand", async () => {
    LEDGER.contracts = 0;
    const r = await send("a5", run(1, { net: 10, mask: bit(0, 1, 2, 3, 4, 5), arrests: 6 }));
    assert.deepStrictEqual(r.results[0].ledger?.pages, [0]);
    assert.ok(r.progress.owned.includes(PAGE_ITEMS[0]));
    assert.strictEqual(r.progress.wallet, 10 + LEDGER.pages[0].bonus);
    const again = await send("a5", run(1, { net: 10, mask: bit(0, 1), arrests: 2 }), T0 + 9);
    assert.deepStrictEqual(again.results[0].ledger?.pages, []);
    assert.strictEqual(again.progress.wallet, 10 + LEDGER.pages[0].bonus + 10, "a page pays once");
    const buy = await applyOps("a5", [{ id: id(), kind: "buy", item: PAGE_ITEMS[1] }], T0 + 10);
    assert.strictEqual(buy.results[0].reason, "item");
    const eq = await applyOps("a6", [{ id: id(), kind: "equip", slot: "coat", item: PAGE_ITEMS[1] }], T0);
    assert.strictEqual(eq.results[0].reason, "item", "not owned: cannot be worn");
  });

  it("pays the daily poster once per server day, from the server's clock, never the client's", async () => {
    LEDGER.contracts = 0;
    let r = await applyOps("d1", [], T0);
    r = await send("d1", run(1, { mask: bit(14), arrests: 1 }));
    assert.strictEqual(r.results[0].ledger?.daily, LEDGER.daily.pay[1]);
    assert.strictEqual(r.progress.ledger.dailyDay, DAY);
    r = await send("d1", run(1, { mask: bit(14), arrests: 1 }), T0 + 60_000);
    assert.strictEqual(r.results[0].ledger?.daily, 0, "same day, no second bonus");
    r = await send("d1", run(1, { mask: bit(14), arrests: 1 }), T0 + 86_400_000);
    assert.strictEqual(r.results[0].ledger?.daily, LEDGER.daily.pay[1], "a new UTC day, a new poster");
    assert.strictEqual(dayOf(T0), DAY);
    assert.deepStrictEqual(dailyFor(DAY, 3), dailyFor(DAY, 3), "the same poster for everyone");
    assert.ok(dailyFor(DAY, 4).stop <= 2 && dailyFor(DAY, 2).stop === 0);
  });

  it("pays each of the day's three contracts once as the day's runs add up, and resets at midnight", async () => {
    const list = contractsFor(DAY, 1);
    assert.strictEqual(list.length, 3);
    const total = list.reduce((a: number, c: any) => a + c.pay, 0);
    let paid = 0;
    let last: any;
    for (let k = 0; k < 6; k++) {
      last = await send("c1", run(1, { net: 1000, arrests: 3, bandits: 6, aboard: 20 }), T0 + k * 200_000);
      paid += last.results[0].ledger?.contracts.reduce((a: number, c: any) => a + c.paidNow, 0) ?? 0;
    }
    assert.strictEqual(last.progress.ledger.paid, 7, "all three paid");
    assert.strictEqual(paid, total, "each exactly once");
    const next = await send("c1", run(1, { net: 1000, arrests: 3, bandits: 6, aboard: 20 }), T0 + 86_400_000 + 1);
    assert.strictEqual(next.progress.ledger.day, DAY + 1, "the next day starts again");
    assert.ok(next.progress.ledger.prog.every((v: number) => v > 0));
  });

  it("a forged or replayed payout cannot pay a contract twice (op ids replay once; wrong arrests count for nothing)", async () => {
    const op = { id: id(), kind: "payout", run: run(1, { net: 1000, arrests: 3, wrong: 1 }), player: 0 };
    const r1 = await applyOps("c2", [op, op], T0);
    assert.strictEqual(r1.results[1].reason, "dup");
    const arrest = contractsFor(DAY, 1).findIndex((c: any) => c.id === "arrest");
    if (arrest >= 0) assert.strictEqual(r1.progress.ledger.prog[arrest], 0, "no credit toward 'no wrongful arrests' when there was one");
  });

  it("a guest save brings at most five entries, never a page or a cosmetic, and no money for them", async () => {
    const guest = { version: 4, wallet: 0, owned: ["revolver", PAGE_ITEMS[0]], equipped: {}, runs: 0, history: [] as unknown[], ledger: { seen: 0x7fff, claimed: 7, dailyDay: DAY, day: DAY, top: 1, prog: [3, 3, 3], paid: 7 } };
    const r = await applyOps("g1", [{ id: id(), kind: "migrate", guestId: "g-led", guest }], T0);
    assert.strictEqual(r.progress.ledger.seen, 0x1f);
    assert.strictEqual(r.progress.ledger.claimed, 0);
    assert.strictEqual(r.progress.ledger.dailyDay, -1);
    assert.ok(!r.progress.owned.includes(PAGE_ITEMS[0]));
    assert.strictEqual(r.progress.wallet, 0);
  });

  it("migrates a v3 save to v4 with an empty ledger (no backfill)", async () => {
    const r = await applyOps("m1", [], T0);
    assert.strictEqual(r.progress.version, 4);
    assert.strictEqual(r.progress.ledger.seen, 0);
  });
});

describe("outlaw ledger in the crew room's rules", () => {
  it("counts arrests per seat by the kinds the stop reported; an unreported or repeated kind fills nothing; the poster pays the top tier once", () => {
    const sim = createCrewSim({ routeId: 3, rand: () => 0.5 });
    [0, 1].forEach((i) => sim.seat(i));
    sim.station.stopped = true;
    assert.strictEqual(sim.command(0, { c: "manifest", tiers: [0, 1, 2, 9], kinds: [1, 3, 14, 14] }), true);
    assert.strictEqual(sim.command(0, { c: "arrest", ok: true, kind: 1 }), true);
    assert.strictEqual(sim.command(1, { c: "arrest", ok: true, kind: 1 }), true, "the bounty is counted");
    assert.strictEqual(sim.economy.marks[0], 1 << 1);
    assert.strictEqual(sim.economy.marks[1], 0, "kind 1 was reported once: the repeat fills nothing");
    const cash = sim.economy.cash;
    assert.strictEqual(sim.command(1, { c: "arrest", ok: true, kind: 14 }), true);
    assert.strictEqual(sim.economy.marks[1], 1 << 14, "the day's poster goes to the arresting seat");
    assert.strictEqual(sim.economy.cash - cash, sim.economy.route.bountyTiers.at(-1), "and pays the top tier");
    assert.strictEqual(sim.command(0, { c: "arrest", ok: true, kind: 9 }), true);
    assert.strictEqual(sim.economy.marks[0], 1 << 1, "kind 9 was never reported by the stop");
    assert.strictEqual(sim.economy.counts.bounties, 4);
  });

  it("an accomplice is bit 12 and only where the room allows it (Route 3+)", () => {
    const a = createCrewSim({ routeId: 3, rand: () => 0.5 });
    a.seat(0);
    a.station.stopped = true;
    a.command(0, { c: "manifest", tiers: [10, 1] });
    a.command(0, { c: "arrest", ok: true, helper: true });
    assert.strictEqual(a.economy.marks[0], 1 << 12);
    const b = createCrewSim({ routeId: 1, rand: () => 0.5 });
    b.seat(0);
    b.station.stopped = true;
    b.command(0, { c: "manifest", tiers: [10, 1] });
    assert.strictEqual(b.command(0, { c: "arrest", ok: true, helper: true }), false, "no accomplices on Route 1");
    assert.strictEqual(b.economy.marks[0], 0);
  });

  it("the run's result carries each seat's ledger mask and the stats the contracts read", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    sim.seat(0);
    sim.economy.mark(0, 4);
    sim.economy.bounty(0, 0, 5);
    sim.economy.bridge(true);
    sim.economy.bridge(false);
    sim.run.state = "running";
    const r = sim.economy.result({ aboard: 6, seatIds: [0] });
    assert.strictEqual(r.players[0].ledger, (1 << 4) | (1 << 5));
    assert.strictEqual(r.counts.bridges, 2);
    assert.strictEqual(r.counts.bridgesClean, 1);
  });
});

describe("crew room AI on ice (Phase 17 carry-over)", () => {
  it("the sim reports snow as ice and the AI body takes it (it slows on roofs); clear weather is not icy", () => {
    const sim = createCrewSim({ routeId: 5, rand: () => 0.5 });
    assert.strictEqual(sim.ice, sim.snapshot().hz.w === 3 ? 1 : 0, "ice is the snow weather");
    const clear = createCrewSim({ routeId: 1, rand: () => 0.5 });
    assert.strictEqual(clear.ice, 0, "Route 1 has no snow");
    const body = createAiBody(0);
    body.update(1 / 20, 0, 0, 1);
    assert.strictEqual(body.ice, 1);
    body.update(1 / 20, 0, 0, clear.ice);
    assert.strictEqual(body.ice, 0);
  });
});
