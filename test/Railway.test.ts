import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { GUEST_MIGRATE_MAX, ONBOARD, PAYOUT_BANK, ROUTES, SAVE_VERSION } from "../src/railway/catalog.js";
import { __setVerifierForTest, authenticate } from "../src/boxity.js";
import { clean } from "../src/railway/progress.js";
import { LEDGER } from "../src/shared/crewSim.js";
import { __setRailwayForTest } from "../src/railway/store.js";
import { testServer } from "./server.js";

// Iron Frontier Railway save API (src/railway/): the server re-checks every op.
const run = (net: number, extra: Record<string, unknown> = {}) => {
  const team = Math.round(net * 0.7);
  const personal = net - team;
  return { version: 1, route: 1, legs: 3, time: 540, float: 20, ledger: { fares: 150 }, bonus: { amount: 50, aboard: 9 }, counts: { tows: 0 }, loan: { repay: 0 }, cashBox: net - 50, net, team, personal, players: [{ id: 0, team, personal, total: net }], rep: 0, ...extra };
};
let n = 0;
const id = () => `t${++n}`;

describe("railway saves", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  let base = "";
  let contracts = 3;
  before(async () => {
    contracts = LEDGER.contracts;
    LEDGER.contracts = 0; // these checks are about wallets and unlocks: Ledger.test.ts covers the contracts
    colyseus = await testServer();
    base = `http://localhost:${(colyseus as any).sdk?.settings?.port ?? 2568}`;
  });
  // The Bloxity API is faked: the token "tok-<id>" is that account, anything else is refused.
  beforeEach(() => {
    __setRailwayForTest(null);
    __setVerifierForTest(async (t) => (/^tok-(\w[\w-]*)$/.test(t) ? { id: t.slice(4), username: "p", pfp: "" } : null));
  });
  after(() => {
    LEDGER.contracts = contracts;
    __setRailwayForTest(undefined);
    __setVerifierForTest(null);
  });

  const auth = (userId: string) => ({ Authorization: `Bearer tok-${userId}` });
  const post = async (body: unknown, headers: Record<string, string> = {}) => {
    const r = await colyseus.http.post("/api/railway/ops", { body, headers } as any).catch((e: any) => e.response ?? e);
    return { status: r.status ?? r.statusCode, data: r.data };
  };
  const ops = (userId: string, list: unknown[]) => post({ ops: list }, auth(userId));

  it("loads a fresh save with the free items", async () => {
    const r = await colyseus.http.get("/api/railway/save", { headers: auth("u-load") } as any);
    assert.strictEqual(r.data.progress.wallet, 0);
    assert.ok(r.data.progress.owned.includes("revolver"));
    void base;
  });

  it("pays a run into the wallet, then sells the rifle for its server price", async () => {
    let r = await ops("u1", [{ id: id(), kind: "payout", run: run(500), player: 0 }]);
    assert.strictEqual(r.data.results[0].ok, true);
    assert.strictEqual(r.data.progress.wallet, 500);
    assert.strictEqual(r.data.progress.runs, 1);
    r = await ops("u1", [{ id: id(), kind: "buy", item: "rifle", price: 1 }]);
    assert.strictEqual(r.data.results[0].ok, true);
    assert.strictEqual(r.data.progress.wallet, 50, "the server's price, not the forged one");
    assert.strictEqual(r.data.progress.equipped.gun, "rifle");
  });

  it("rejects a purchase the saved wallet cannot pay, an unknown item and a second copy", async () => {
    await ops("u2", [{ id: id(), kind: "payout", run: run(300), player: 0 }]);
    let r = await ops("u2", [{ id: id(), kind: "buy", item: "rifle" }]);
    assert.strictEqual(r.data.results[0].ok, false);
    assert.strictEqual(r.data.results[0].reason, "funds");
    assert.strictEqual(r.data.progress.wallet, 300);
    assert.ok(!r.data.progress.owned.includes("rifle"));
    r = await ops("u2", [{ id: id(), kind: "buy", item: "gatling" }]);
    assert.strictEqual(r.data.results[0].reason, "item");
    r = await ops("u2", [{ id: id(), kind: "buy", item: "paint-navy" }, { id: id(), kind: "buy", item: "paint-navy" }]);
    assert.strictEqual(r.data.results[0].ok, true);
    assert.strictEqual(r.data.results[1].reason, "owned");
    assert.strictEqual(r.data.progress.wallet, 75);
    assert.strictEqual(r.data.progress.equipped.paint, "paint-navy");
  });

  it("ignores a client-sent wallet or owned list (a forged snapshot)", async () => {
    const r = await post({ ops: [], wallet: 1e9, progress: { wallet: 1e9, owned: ["rifle"] } }, auth("u3"));
    assert.strictEqual(r.data.progress.wallet, 0);
    assert.ok(!r.data.progress.owned.includes("rifle"));
    const e = await ops("u3", [{ id: id(), kind: "equip", slot: "gun", item: "rifle" }]);
    assert.strictEqual(e.data.results[0].reason, "item", "cannot equip what is not owned");
  });

  it("replays an op id only once", async () => {
    const op = { id: id(), kind: "payout", run: run(200), player: 0 };
    await ops("u4", [op]);
    const r = await ops("u4", [op, op]);
    assert.strictEqual(r.data.progress.wallet, 200);
    assert.strictEqual(r.data.results[0].reason, "dup");
  });

  it("caps payouts, checks the books and the run time, and rate-limits them", async () => {
    let r = await ops("u5", [{ id: id(), kind: "payout", run: run(99999), player: 0 }]);
    assert.strictEqual(r.data.progress.wallet, ROUTES[1].maxPayout);
    r = await ops("u5", [{ id: id(), kind: "payout", run: { ...run(300), team: 1 }, player: 0 }]);
    assert.strictEqual(r.data.results[0].reason, "books");
    r = await ops("u5", [{ id: id(), kind: "payout", run: run(300, { time: 20 }), player: 0 }]);
    assert.strictEqual(r.data.results[0].reason, "time");
    const many = Array.from({ length: PAYOUT_BANK + 2 }, () => ({ id: id(), kind: "payout", run: run(100), player: 0 }));
    r = await ops("u6", many);
    assert.strictEqual(r.data.results.filter((x: any) => x.ok).length, PAYOUT_BANK);
    assert.strictEqual(r.data.results.at(-1).reason, "rate");
  });

  it("merges a guest save once, within the budget", async () => {
    const guest = { version: 1, wallet: 900, owned: ["revolver", "rifle"], equipped: { gun: "rifle" }, runs: 3, history: [] as unknown[] };
    const op = { id: id(), kind: "migrate", guestId: "g-abc", guest };
    let r = await ops("u7", [op]);
    assert.strictEqual(r.data.progress.wallet, 900);
    assert.ok(r.data.progress.owned.includes("rifle"));
    assert.strictEqual(r.data.progress.equipped.gun, "rifle", "the guest's choice carries over");
    r = await ops("u7", [{ ...op, id: id() }]);
    assert.strictEqual(r.data.progress.wallet, 900, "never doubled");
    r = await ops("u8", [{ id: id(), kind: "migrate", guestId: "g-big", guest: { wallet: 1e9, owned: ["rifle", "lasso2"] } }]);
    assert.strictEqual(r.data.progress.wallet, GUEST_MIGRATE_MAX - 450 - 600);
  });

  it("refuses guests and bad bodies", async () => {
    assert.strictEqual((await post({ ops: [] })).status, 401, "a guest has no token, so no account");
    assert.strictEqual((await post({ userId: "guest-1", ops: [] })).status, 401);
    assert.strictEqual((await post({ ops: "nope" }, auth("u9"))).status, 400);
  });

  // --- Phase 13a: the Bloxity token is the only identity ---
  it("takes the account from the verified token, never from a userId in the request", async () => {
    await ops("alice", [{ id: id(), kind: "payout", run: run(500), player: 0 }]);
    // No token, a refused token, and a forged userId beside someone else's token: nothing is read or written.
    assert.strictEqual((await post({ userId: "alice", ops: [] })).status, 401);
    assert.strictEqual((await post({ userId: "alice", ops: [] }, { Authorization: "Bearer forged" })).status, 401);
    const r = await post({ userId: "alice", ops: [{ id: id(), kind: "payout", run: run(300), player: 0 }] }, auth("mallory"));
    assert.strictEqual(r.data.progress.wallet, 300, "went to mallory's own save");
    const a = await colyseus.http.get("/api/railway/save", { headers: auth("alice") } as any);
    assert.strictEqual(a.data.progress.wallet, 500);
    const g = await colyseus.http.get("/api/railway/save?userId=alice").catch((e: any) => e.response ?? e);
    assert.strictEqual(g.status ?? g.statusCode, 401);
  });

  it("accepts the dev stand-in only outside production", async () => {
    assert.strictEqual(await authenticate("Dev ann"), "ann");
    assert.strictEqual(await authenticate("Dev guest-1"), null);
    const was = process.env.NODE_ENV;
    process.env.NODE_ENV = "production";
    try {
      assert.strictEqual(await authenticate("Dev ann"), null);
    } finally {
      process.env.NODE_ENV = was;
    }
    assert.strictEqual(await authenticate(undefined), null);
  });

  it("a guest save cannot mint the tutorial tip again for an account that has had it", async () => {
    await ops("tip1", [{ id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }]); // $300 + $100 tip, done
    const g = clean({ version: 3, wallet: 500, runs: 1, onboarding: { done: true, rewarded: true, taught: 63 } });
    const r = await ops("tip1", [{ id: id(), kind: "migrate", guestId: "g-tip1", guest: g }]);
    assert.strictEqual(r.data.progress.wallet, 400 + 400, "the guest's $500 less the $100 tip");
    // A fresh account that has not had its tip keeps the guest's honestly (it is paid once per account).
    const f = await ops("tip2", [{ id: id(), kind: "migrate", guestId: "g-tip2", guest: g }]);
    assert.strictEqual(f.data.progress.wallet, 500);
  });

  // --- Phase 11: routes ---
  it("refuses a payout for a route the save has not unlocked, and Route 2 opens after a good Route 1", async () => {
    let r = await ops("r1", [{ id: id(), kind: "payout", run: run(700, { route: 2, time: 600 }), player: 0 }]);
    assert.strictEqual(r.data.results[0].ok, false);
    assert.strictEqual(r.data.results[0].reason, "locked");
    assert.strictEqual(r.data.progress.wallet, 0);
    r = await ops("r1", [{ id: id(), kind: "select", route: 2 }]);
    assert.strictEqual(r.data.results[0].reason, "locked", "cannot select a locked route either");
    // A forged `unlocked` on the op or the run changes nothing.
    r = await ops("r1", [{ id: id(), kind: "payout", run: run(300, { unlocked: [2] }), player: 0, unlocked: [2] }]);
    assert.strictEqual(r.data.results[0].ok, true);
    assert.deepStrictEqual(r.data.progress.routes.unlocked, [1, 2], "9 aboard and +5 reputation: Route 2 opens");
    assert.strictEqual(r.data.progress.rep, 5);
    r = await ops("r1", [{ id: id(), kind: "payout", run: run(900, { route: 2, time: 600 }), player: 0 }]);
    assert.strictEqual(r.data.results[0].ok, true);
    assert.strictEqual(r.data.progress.routes.best["2"], 900);
    r = await ops("r1", [{ id: id(), kind: "select", route: 2 }]);
    assert.strictEqual(r.data.progress.routes.selected, 2);
  });

  it("does not unlock Route 2 for a thin train or a towed run, and caps Route 2 payouts and times", async () => {
    let r = await ops("r2", [{ id: id(), kind: "payout", run: run(300, { bonus: { amount: 0, aboard: 2 } }), player: 0 }]);
    assert.deepStrictEqual(r.data.progress.routes.unlocked, [1]);
    r = await ops("r3", [{ id: id(), kind: "payout", run: run(300, { counts: { tows: 1 }, rep: -10 }), player: 0 }]);
    assert.deepStrictEqual(r.data.progress.routes.unlocked, [1]);
    assert.strictEqual(r.data.progress.rep, -10);
    await ops("r4", [{ id: id(), kind: "payout", run: run(300), player: 0 }]);
    r = await ops("r4", [{ id: id(), kind: "payout", run: run(99999, { route: 2, time: 600 }), player: 0 }]);
    assert.strictEqual(r.data.progress.wallet, 300 + ROUTES[2].maxPayout);
    r = await ops("r4", [{ id: id(), kind: "payout", run: run(500, { route: 2, time: 30 }), player: 0 }]);
    assert.strictEqual(r.data.results[0].reason, "time");
  });

  it("migrates a v1 save to v2 (old saves load)", () => {
    const v1 = { version: 1, wallet: 120, owned: ["revolver", "rifle"], equipped: { gun: "rifle" }, train: {}, rep: 5, runs: 3, bestPayout: 400, history: [{ route: 1, net: 250, paid: 250 }], applied: [] as string[], migrated: [] as string[] };
    const p = clean(v1);
    assert.strictEqual(p.version, SAVE_VERSION);
    assert.deepStrictEqual(p.routes.unlocked, [1, 2]);
    assert.strictEqual(p.routes.best["1"], 400);
    assert.strictEqual(p.wallet, 120);
    assert.strictEqual(p.equipped.gun, "rifle");
    assert.deepStrictEqual(clean({ version: 1, wallet: 5 }).routes.unlocked, [1]);
    assert.deepStrictEqual(clean({ version: 2, routes: { unlocked: [1, 9], selected: 9, best: { 9: 1 } } }).routes, { unlocked: [1], best: {}, selected: 1 });
  });

  it("migrates a v2 save to v3: a player with runs skips the tutorial, an empty save gets it", () => {
    const v2 = { version: 2, wallet: 80, owned: ["revolver"], routes: { unlocked: [1, 2], best: { 1: 300 }, selected: 1 }, rep: 5, runs: 2, bestPayout: 300, history: [{ route: 1, net: 250, paid: 250 }] };
    const p = clean(v2);
    assert.strictEqual(p.version, SAVE_VERSION);
    assert.deepStrictEqual({ d: p.onboarding.done, r: p.onboarding.rewarded }, { d: true, r: true });
    assert.strictEqual(p.wallet, 80);
    assert.strictEqual(clean({ version: 2, wallet: 0 }).onboarding.done, false);
    assert.strictEqual(clean({ version: 3, onboarding: { done: "yes", taught: 99999 } }).onboarding.done, false);
    assert.strictEqual(clean({ version: 3, onboarding: { taught: 99999 } }).onboarding.taught, 63);
  });

  it("keeps the later lessons apart from the first payout: op `lesson` adds bits, a payout keeps them, veterans have them all", async () => {
    let r = await ops("lesson1", [{ id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }]);
    assert.strictEqual(r.data.progress.onboarding.lessons, 0, "the first payout does not mark the later lessons");
    r = await ops("lesson1", [{ id: id(), kind: "lesson", bit: 1 }]);
    assert.strictEqual(r.data.progress.onboarding.lessons, 1);
    r = await ops("lesson1", [{ id: id(), kind: "lesson", bit: 1 }, { id: id(), kind: "lesson", bit: 0 }, { id: id(), kind: "lesson", bit: 99999 }]);
    assert.strictEqual(r.data.results[0].reason, "same");
    assert.strictEqual(r.data.results[1].reason, "same", "zero changes nothing");
    assert.strictEqual(r.data.progress.onboarding.lessons, 255, "bits bounded by the mask");
    r = await ops("lesson1", [{ id: id(), kind: "payout", run: run(300), player: 0 }]);
    assert.strictEqual(r.data.progress.onboarding.lessons, 255, "a payout never lowers a lesson");
    assert.strictEqual(r.data.progress.wallet, 600 + ONBOARD.tip, "lessons give nothing");
    assert.strictEqual(clean({ version: 5, runs: 3, onboarding: { done: true, rewarded: true, taught: 63 } }).onboarding.lessons, ONBOARD.lessonsMask, "a veteran save (2+ runs) has every lesson");
    assert.strictEqual(clean({ version: 5, runs: 1, onboarding: { done: true, rewarded: true, taught: 63 } }).onboarding.lessons, 0, "one run in: the lessons still come");
    assert.strictEqual(clean({ version: 5, runs: 9, onboarding: { done: true, rewarded: true, taught: 63, lessons: 1 } }).onboarding.lessons, 1, "a recorded value is kept");
    assert.strictEqual(clean({ version: 2, runs: 1, wallet: 0 }).onboarding.lessons, ONBOARD.lessonsMask, "an old save that played is past the lessons");
  });

  it("remembers that the hub guide was finished or skipped, one way only", async () => {
    let r = await ops("guide1", [{ id: id(), kind: "payout-nope" }]);
    assert.strictEqual(r.data.progress.hubGuide, false);
    r = await ops("guide1", [{ id: id(), kind: "hubguide" }]);
    assert.strictEqual(r.data.progress.hubGuide, true);
    r = await ops("guide1", [{ id: id(), kind: "hubguide" }, { id: id(), kind: "onboard", taught: 0 }]);
    assert.strictEqual(r.data.results[0].reason, "same");
    assert.strictEqual(r.data.progress.hubGuide, true, "it never goes back");
  });

  it("pays Old Gus's tip once, only with the tutorial flag, and a forged reset or second claim does nothing", async () => {
    let r = await ops("gus1", [{ id: id(), kind: "onboard", taught: 3 }]);
    assert.strictEqual(r.data.progress.onboarding.taught, 3);
    r = await ops("gus1", [{ id: id(), kind: "onboard", taught: 0 }, { id: id(), kind: "reset" }, { id: id(), kind: "onboarding", done: false }]);
    assert.strictEqual(r.data.results[1].reason, "kind", "there is no reset op");
    assert.strictEqual(r.data.results[2].reason, "kind");
    assert.strictEqual(r.data.progress.onboarding.taught, 3, "lessons never go down");
    r = await ops("gus1", [{ id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }]);
    assert.strictEqual(r.data.results[0].tip, ONBOARD.tip);
    assert.strictEqual(r.data.progress.wallet, 300 + ONBOARD.tip);
    assert.strictEqual(r.data.progress.onboarding.done, true);
    r = await ops("gus1", [{ id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }, { id: id(), kind: "onboard", taught: 63 }, { id: id(), kind: "payout", run: run(300), player: 0, tutorial: true, tip: 9999, onboarding: { done: false, rewarded: false } }]);
    assert.strictEqual(r.data.results[0].tip, 0, "a second claim pays no tip");
    assert.strictEqual(r.data.progress.wallet, 900 + ONBOARD.tip, "only the plain payouts landed (the third was rate limited or plain)");
  });

  it("gives nothing for a skip, a plain payout or a Route 2 tutorial flag", async () => {
    let r = await ops("gus2", [{ id: id(), kind: "skip" }, { id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }]);
    assert.strictEqual(r.data.results[1].tip, 0, "a skipper forfeits the tip");
    assert.strictEqual(r.data.progress.wallet, 300);
    r = await ops("gus3", [{ id: id(), kind: "payout", run: run(300), player: 0 }]);
    assert.strictEqual(r.data.results[0].tip, 0);
    assert.strictEqual(r.data.progress.onboarding.done, true, "any payout ends onboarding");
    r = await ops("gus3", [{ id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }]);
    assert.strictEqual(r.data.progress.wallet, 600);
  });

  it("merges a finished guest tutorial into the account without a second tip", async () => {
    const g = clean({ version: 3, wallet: 400, runs: 1, onboarding: { done: true, rewarded: true, taught: 63 } });
    const r = await ops("gus4", [{ id: id(), kind: "migrate", guestId: "g-gus4", guest: g }]);
    assert.strictEqual(r.data.progress.onboarding.done, true);
    const p = await ops("gus4", [{ id: id(), kind: "payout", run: run(300), player: 0, tutorial: true }]);
    assert.strictEqual(p.data.results[0].tip, 0);
  });
});
