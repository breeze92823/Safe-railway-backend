import assert from "assert";

import { ITEM, LEVELS, levelPrice } from "../src/railway/catalog.js";
import { BOARDS, __queued, __setLeaderboardForTest, boardUser, flush, reportRun } from "../src/railway/leaderboard.js";
import { applyOp, clean, fresh, levelOf } from "../src/railway/progress.js";
import { LEADERBOARDS, SHOP, levelPrice as clientPrice } from "../src/shared/crewSim.js";

// Part D on the server: upgrade levels, route-gated items, the route cosmetic sets, and the leaderboard reports.

const clock = () => ({ now: Date.now(), tokens: 9, tokenAt: Date.now() });
let n = 0;
const op = (o: Record<string, unknown>) => ({ id: `pd${++n}`, ...o });

describe("Part D: levels, new items, leaderboards", () => {
  it("the server's prices and items match the client's (money only)", () => {
    for (const it of SHOP.items) {
      const s = ITEM.get(it.id);
      assert.ok(s, `server knows ${it.id}`);
      assert.strictEqual(s!.price, it.price, `${it.id} price`);
      assert.strictEqual(s!.levels ?? 0, it.levels ?? 0, `${it.id} levels`);
      assert.strictEqual(s!.minRoute ?? 0, it.minRoute ?? 0, `${it.id} minRoute`);
      assert.strictEqual(s!.finish ?? 0, it.finish ?? 0, `${it.id} finish`);
      for (let l = 2; l <= LEVELS.max; l++) if (it.levels) assert.strictEqual(levelPrice(s!, l), clientPrice(it, l), `${it.id} level ${l}`);
    }
    assert.deepStrictEqual(BOARDS.map((b) => b.id), LEADERBOARDS.map((b: any) => b.id), "the same boards on both sides");
  });

  it("levels go up one at a time for the server's price, never past the max, never for an item not owned", () => {
    const p = fresh();
    p.wallet = 50_000;
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "brake", level: 2 }), clock()).reason, "level");
    assert.ok(applyOp(p, op({ kind: "buy", item: "brake" }), clock()).ok);
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "brake", level: 3 }), clock()).reason, "level", "no skipping");
    const w = p.wallet;
    assert.ok(applyOp(p, op({ kind: "buy", item: "brake", level: 2, price: 1 }), clock()).ok);
    assert.strictEqual(w - p.wallet, 1600, "the server's price, never the client's");
    for (const l of [3, 4, 5]) assert.ok(applyOp(p, op({ kind: "buy", item: "brake", level: l }), clock()).ok);
    assert.strictEqual(levelOf(p, "brake"), 5);
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "brake", level: 6 }), clock()).ok, false);
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "tender", level: 2 }), clock()).reason, "level", "the tender has no levels");
    const forged = clean({ ...p, levels: { brake: 99, rifle: 3, tender: 2 } });
    assert.strictEqual(levelOf(forged, "brake"), 5);
    assert.strictEqual(levelOf(forged, "rifle"), 0);
    assert.strictEqual(levelOf(forged, "tender"), 0);
  });

  it("the shotgun and spyglass wait for Route 3, the plates for Route 5, a route set for that route's first payout", () => {
    const p = fresh();
    p.wallet = 50_000;
    for (const id of ["shotgun", "spyglass"]) assert.strictEqual(applyOp(p, op({ kind: "buy", item: id }), clock()).reason, "route");
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "plates" }), clock()).reason, "route");
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "coat-canyon" }), clock()).reason, "finish");
    p.routes.unlocked = [1, 2, 3, 4, 5];
    p.routes.best[2] = 700;
    for (const id of ["shotgun", "spyglass", "plates", "coat-canyon"]) assert.ok(applyOp(p, op({ kind: "buy", item: id }), clock()).ok, id);
    assert.strictEqual(p.equipped.coat, "coat-canyon");
    assert.strictEqual(applyOp(p, op({ kind: "buy", item: "whistle-silver" }), clock()).reason, "finish", "Route 3 not finished yet");
  });

  it("a v4 save loads as v5 with every item at level 1", () => {
    const p = clean({ version: 4, wallet: 5, owned: ["revolver", "rifle"], levels: { rifle: 4 } });
    assert.strictEqual(p.version, 5);
    assert.deepStrictEqual(p.levels, {});
    assert.strictEqual(levelOf(p, "rifle"), 1);
  });

  describe("leaderboard reports", () => {
    const envKeys = ["BLOXITY_REPORT_TOKEN", "BLOXITY_GAME_ID", "BLOXITY_API_URL"] as const;
    const saved: Record<string, string | undefined> = {};
    before(() => envKeys.forEach((k) => (saved[k] = process.env[k])));
    after(() => {
      envKeys.forEach((k) => (saved[k] === undefined ? delete process.env[k] : (process.env[k] = saved[k])));
      __setLeaderboardForTest(null);
    });

    it("sends nothing without the report token (local dev)", async () => {
      delete process.env.BLOXITY_REPORT_TOKEN;
      __setLeaderboardForTest(async () => {
        throw new Error("must not be called");
      });
      reportRun("abc", { route: 1, paid: 300, stats: { arrests: 2 } });
      assert.strictEqual(__queued(), 0);
    });

    it("reports a run's payout and its arrests to the hosted endpoint, batched, as legion_ ids; dev ids never rank", async () => {
      process.env.BLOXITY_REPORT_TOKEN = "rt";
      process.env.BLOXITY_GAME_ID = "g1";
      process.env.BLOXITY_API_URL = "https://api.example/";
      const calls: { url: string; init: any }[] = [];
      __setLeaderboardForTest(async (url, init) => (calls.push({ url, init }), new Response("{}", { status: 200 })));
      reportRun("abc", { route: 3, paid: 1200, stats: { arrests: 3 } });
      reportRun("legion_xyz#m2", { route: 1, paid: 250, stats: { arrests: 0 } });
      reportRun("Dev tester", { route: 1, paid: 999 });
      assert.strictEqual(__queued(), 3);
      const r = await flush();
      assert.ok(r.ok);
      assert.strictEqual(calls.length, 1);
      assert.strictEqual(calls[0].url, "https://api.example/v1/leaderboards/hosted/g1/report");
      assert.strictEqual(calls[0].init.headers.Authorization, "Bearer rt");
      const body = JSON.parse(calls[0].init.body);
      assert.deepStrictEqual(body.scores, [
        { board: "best-r3", userId: "legion_abc", score: 1200 },
        { board: "outlaws-week", userId: "legion_abc", score: 3 },
        { board: "best-r1", userId: "legion_xyz", score: 250 },
      ]);
      assert.strictEqual(body.boards.length, BOARDS.length);
      assert.strictEqual(boardUser("Dev tester"), "");
    });
  });
});
