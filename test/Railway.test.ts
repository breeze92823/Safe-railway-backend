import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { GUEST_MIGRATE_MAX, PAYOUT_BANK, ROUTES } from "../src/railway/catalog.js";
import { __setRailwayForTest } from "../src/railway/store.js";
import { testServer } from "./server.js";

// Iron Frontier Railway save API (src/railway/): the server re-checks every op.
const run = (net: number, extra: Record<string, unknown> = {}) => {
  const team = Math.round(net * 0.7);
  const personal = net - team;
  return { version: 1, route: 1, legs: 3, time: 540, float: 20, ledger: { fares: 150 }, bonus: { amount: 50 }, loan: { repay: 0 }, cashBox: net - 50, net, team, personal, players: [{ id: 0, team, personal, total: net }], rep: 0, ...extra };
};
let n = 0;
const id = () => `t${++n}`;

describe("railway saves", () => {
  let colyseus: ColyseusTestServer<typeof appConfig>;
  let base = "";
  before(async () => {
    colyseus = await testServer();
    base = `http://localhost:${(colyseus as any).sdk?.settings?.port ?? 2568}`;
  });
  beforeEach(() => __setRailwayForTest(null));
  after(() => __setRailwayForTest(undefined));

  const post = async (body: unknown) => {
    const r = await colyseus.http.post("/api/railway/ops", { body } as any).catch((e: any) => e.response ?? e);
    return { status: r.status ?? r.statusCode, data: r.data };
  };
  const ops = (userId: string, list: unknown[]) => post({ userId, ops: list });

  it("loads a fresh save with the free items", async () => {
    const r = await colyseus.http.get("/api/railway/save?userId=u-load");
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
    const r = await post({ userId: "u3", ops: [], wallet: 1e9, progress: { wallet: 1e9, owned: ["rifle"] } });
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
    assert.strictEqual((await ops("g-x", [])).status, 400);
    assert.strictEqual((await ops("guest-1", [])).status, 400);
    assert.strictEqual((await post({ userId: "u9", ops: "nope" })).status, 400);
  });
});
