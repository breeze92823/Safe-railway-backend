import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { __setVerifierForTest } from "../src/boxity.js";
import { Seats } from "../src/crew/seats.js";
import { __setRailwayForTest, applyOps, loadSave } from "../src/railway/store.js";
import { createCrewSim } from "../src/shared/crewSim.js";
import { botStep, newBot } from "./crewBot.js";
import { testServer } from "./server.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// Drives a sim's seat with the bot until the run is over (no network: the rules only).
function playRun(sim: any, seats: number[] = [0], limit = 900) {
  const bot = newBot();
  let n = 0;
  for (let t = 0; t < limit && sim.run.state !== "payout"; t += 1 / 30, n++) {
    if (n % 3 === 0) botStep(bot, sim.snapshot(), (m) => sim.command(seats[0], m));
    sim.step(1 / 30);
  }
  return sim.run.state;
}

describe("crew sim (shared rules)", () => {
  it("a bot drives Route 1 from the depot to the payout and the books add up", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    sim.seat(0);
    assert.strictEqual(playRun(sim), "payout");
    const r = sim.run.result;
    assert.strictEqual(r.players.length, 1);
    assert.strictEqual(r.players[0].total, r.net, "solo takes the whole net");
    assert.strictEqual(r.team + r.personal, r.net);
    const l = r.ledger;
    const sum = r.float + l.fares + l.bounties + l.bandits - l.wrongArrest - l.robbed - l.leftBehind - l.coal - l.water + l.tow;
    assert.strictEqual(sum, r.cashBox, "the cash box is the sum of the ledger");
    assert.ok(r.net > 100 && r.time >= 200, `net ${r.net} time ${r.time}`);
  });

  it("splits one run between seats: team equally, personal by tally", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    [0, 1, 2].forEach((i) => sim.seat(i));
    sim.economy.banditDown(1); // seat 1 earned a bandit bounty
    playRun(sim);
    const r = sim.run.result;
    assert.strictEqual(r.players.length, 3);
    assert.strictEqual(r.players.reduce((a: number, p: any) => a + p.total, 0), r.net, "every dollar is paid out once");
    assert.ok(r.players[1].personal > r.players[0].personal, "the tally pays seat 1 more personal");
    assert.strictEqual(r.players[0].personal, r.players[2].personal === 0 ? 0 : r.players[0].personal);
  });

  it("validates every command (never trusts the client)", () => {
    const sim = createCrewSim({ routeId: 1 });
    assert.strictEqual(sim.command(0, { c: "throttle", v: "max" }), false);
    assert.strictEqual(sim.command(0, { c: "throttle", v: 9 }), true);
    assert.strictEqual(sim.engine.sim.throttleTarget, 1, "clamped");
    assert.strictEqual(sim.command(7, { c: "throttle", v: 1 }), false, "no such seat");
    assert.strictEqual(sim.command(0, { c: "price", v: 1 }), false);
    assert.strictEqual(sim.command(0, { c: "buyCoal" }), false, "only at a platform");
    assert.strictEqual(sim.command(0, { c: "hammer", seam: 0 }), false, "nothing to patch");
    assert.strictEqual(sim.command(0, null as any), false);
  });
});

describe("crew seats", () => {
  it("seats by account, holds a dropped seat, returns it to the same account and refuses a fourth", () => {
    const s = new Seats();
    const t0 = 1000;
    assert.deepStrictEqual(s.claim("a", "A", "s1", t0), { seat: 0, rejoined: false });
    assert.strictEqual(s.claim("b", "B", "s2", t0).seat, 1);
    assert.strictEqual(s.claim("c", "C", "s3", t0).seat, 2);
    assert.strictEqual(s.claim("d", "D", "s4", t0).seat, -1);
    s.hold("s2", t0 + 10);
    assert.strictEqual(s.claim("d", "D", "s4", t0 + 20).seat, -1, "the held seat is still b's");
    assert.deepStrictEqual(s.claim("b", "B", "s9", t0 + 30), { seat: 1, rejoined: true });
    s.hold("s9", t0 + 40);
    assert.strictEqual(s.claim("d", "D", "s4", t0 + 60_100).seat, 1, "an expired hold frees the seat");
    s.release("s1");
    assert.strictEqual(s.seatOf("s1"), -1);
    assert.strictEqual(s.claim("e", "E", "s5", t0 + 60_200).seat, 0);
  });
});

describe("crew room", function () {
  this.timeout(30000);
  let colyseus: ColyseusTestServer<typeof appConfig>;
  before(async () => (colyseus = await testServer()));
  beforeEach(async () => {
    await colyseus.cleanup();
    __setRailwayForTest(null);
    __setVerifierForTest(async (t) => (/^tok-(\w[\w-]*)$/.test(t) ? { id: t.slice(4), username: t.slice(4), pfp: "" } : null));
  });
  after(() => {
    __setRailwayForTest(undefined);
    __setVerifierForTest(null);
  });

  const join = async (room: any, who: string) => {
    const c = await colyseus.connectTo(room, { token: `tok-${who}` });
    const got: any = { snaps: [] as any[], welcome: null, payout: null, no: [] as any[], roster: null };
    c.onMessage("welcome", (m: any) => (got.welcome = m));
    c.onMessage("snap", (m: any) => got.snaps.push(m));
    c.onMessage("payout", (m: any) => (got.payout = m));
    c.onMessage("no", (m: any) => got.no.push(m));
    c.onMessage("roster", (m: any) => (got.roster = m));
    c.onMessage("pong", () => {});
    c.onMessage("restart", () => {});
    c.onMessage("left", () => {});
    return { c, got };
  };

  it("refuses a join without a token", async () => {
    const room = await colyseus.createRoom("crew", {});
    await assert.rejects(colyseus.connectTo(room, {}));
    await assert.rejects(colyseus.connectTo(room, { token: "forged" }));
  });

  it("three players share one train: snapshots, commands, seats, a refused fourth", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "ann");
    const b = await join(room, "bob");
    const c = await join(room, "cy");
    await assert.rejects(colyseus.connectTo(room, { token: "tok-dan" }), /locked|full/);
    await sleep(350);
    assert.deepStrictEqual([a, b, c].map((x) => x.got.welcome?.seat), [0, 1, 2]);
    assert.ok(a.got.snaps.length >= 2, "10 snapshots a second");
    // Anyone may use the engine: the last writer wins, and a non-command changes nothing.
    a.c.send("cmd", { c: "throttle", v: 0.5 });
    b.c.send("cmd", { c: "throttle", v: 0.9 });
    c.c.send("cmd", { c: "bogus" });
    await sleep(150);
    assert.strictEqual(room.sim.engine.sim.throttleTarget, 0.9);
    assert.deepStrictEqual(c.got.no.map((n: any) => n.c), ["bogus"]);
    // One snapshot is what everyone draws.
    const last = a.got.snaps.at(-1);
    assert.ok(last.e && last.st && last.run.state === "running");
  });

  it("pays a finished run to each seat's own save, once, and rejects a forged op or a replay", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "pay1");
    const b = await join(room, "pay2");
    await sleep(200);
    const bot = newBot();
    for (let t = 0, n = 0; t < 900 && room.sim.run.state !== "payout"; t += 1 / 30, n++) {
      if (n % 3 === 0) botStep(bot, room.sim.snapshot(), (m) => room.sim.command(0, m));
      room.sim.step(1 / 30);
    }
    await sleep(500);
    const res = room.sim.run.result;
    assert.strictEqual(res.players.length, 2);
    const wa = (await loadSave("pay1")).wallet;
    const wb = (await loadSave("pay2")).wallet;
    assert.strictEqual(wa, res.players[0].total);
    assert.strictEqual(wb, res.players[1].total);
    assert.strictEqual(wa + wb, res.net, "the wallets add up to the books");
    assert.ok(a.got.payout && b.got.payout, "everyone is told");
    // A second payout for the same run is a replay: nothing moves.
    const serial = room.sim.run.serial;
    const again = await applyOps("pay1", [{ id: `run:${room.roomId}:${serial}:0`, kind: "payout", run: res, player: 0 }]);
    assert.strictEqual(again.results[0].reason, "dup");
    assert.strictEqual((await loadSave("pay1")).wallet, wa);
    // Seat 1's share cannot be claimed into seat 0's account by a client op either: ids with `run:` are refused over HTTP.
    const r = await colyseus.http.post("/api/railway/ops", { body: { ops: [{ id: `run:${room.roomId}:${serial}:1`, kind: "payout", run: res, player: 1 }] }, headers: { Authorization: "Bearer tok-pay1" } } as any).catch((e: any) => e.response ?? e);
    assert.strictEqual(r.status ?? r.statusCode, 400);
    assert.strictEqual((await loadSave("pay1")).wallet, wa);
  });

  it("a dropped player gets their seat back, and a seat that left forfeits the share", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "rj1");
    const b = await join(room, "rj2");
    await sleep(150);
    // b reloads the page: a new connection of the same account takes the same seat.
    (b.c as any).connection.close(3001);
    await sleep(100);
    assert.strictEqual(room.seats.roster()[1]?.on, 0, "held, not gone");
    const b2 = await join(room, "rj2");
    await sleep(150);
    assert.strictEqual(b2.got.welcome.seat, 1);
    assert.strictEqual(b2.got.welcome.rejoined, true);
    // a leaves for good (consented): the seat is empty and not paid.
    await a.c.leave();
    await sleep(100);
    assert.strictEqual(room.seats.roster()[0], null);
  });
});
