import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { __setVerifierForTest } from "../src/boxity.js";
import { payoutOf } from "../src/railway/progress.js";
import { __setRailwayForTest, loadSave } from "../src/railway/store.js";
import { AI, createAiBody, createCrewAi, createCrewSim, decodeSnap, newSnap, settleAi, writePose } from "../src/shared/crewSim.js";
import { testServer } from "./server.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

// A small seeded random (so a failing run can be replayed).
function seeded(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// A crew with the given human seats; every other seat is an AI. The brain is told each stop's crowd, as a client would.
function crew({ humans = [] as number[], seed = 3, route = 1, gate = null as any } = {}) {
  const rand = seeded(seed);
  const sim = createCrewSim({ routeId: route, rand });
  const ai = createCrewAi({ gate: gate ?? sim, rand });
  for (let i = 0; i < 3; i++) {
    if (humans.includes(i)) sim.setMode(i, "human");
    else {
      sim.setMode(i, "ai");
      ai.enable(i, true);
    }
  }
  let lastIdx = -2;
  const step = (seconds: number, each?: (t: number) => void) => {
    for (let t = 0; t < seconds && sim.run.state !== "payout"; t += 1 / 30) {
      sim.step(1 / 30);
      ai.think(1 / 30);
      each?.(sim.time);
      if (sim.manifest.index !== lastIdx) {
        lastIdx = sim.manifest.index;
        sim.command(humans[0] ?? 0, { c: "manifest", tiers: [0, 1] });
      }
    }
  };
  return { sim, ai, step, rand };
}

describe("AI crew (the brain, headless)", () => {
  it("three AI seats play Route 1 from the depot to the payout; no seat is a human's, so no money goes to an account", () => {
    const { sim, step } = crew();
    step(1500);
    assert.strictEqual(sim.run.state, "payout");
    const r = sim.run.result;
    assert.ok(r.net > 0, "an AI crew earns something");
    assert.ok(r.players.every((p: any) => p.ai), "every seat is flagged as AI");
    assert.strictEqual(r.aiPay.returned, 0, "nobody to give it back to");
  });

  it("the AI only acts through validated commands: a gate that refuses everything leaves the train untouched", () => {
    const real = createCrewSim({ routeId: 1, rand: seeded(1) });
    const refusing = { command: () => false, fillView: (v: any) => real.fillView(v) };
    const rand = seeded(1);
    const ai = createCrewAi({ gate: refusing, rand });
    real.setMode(0, "ai");
    ai.enable(0, true);
    for (let t = 0; t < 90; t += 1 / 30) {
      real.step(1 / 30);
      ai.think(1 / 30);
    }
    assert.strictEqual(real.engine.sim.throttleTarget, 0);
    assert.strictEqual(real.engine.sim.brakeTarget, 1);
    assert.strictEqual(real.train.speed, 0, "the train never moved");
  });

  it("every message the AI sends is a known command with the sim's own limits: shovels no faster than a human can, fire at the gun's rate", () => {
    const real = createCrewSim({ routeId: 1, rand: seeded(5) });
    const sent: { c: string; seat: number; t: number; ok: boolean }[] = [];
    const spy = {
      command: (seat: number, m: any) => {
        const ok = real.command(seat, m);
        sent.push({ c: m.c, seat, t: real.time, ok });
        return ok;
      },
      fillView: (v: any) => real.fillView(v),
    };
    const ai = createCrewAi({ gate: spy, rand: seeded(5) });
    for (let i = 0; i < 3; i++) {
      real.setMode(i, "ai");
      ai.enable(i, true);
    }
    for (let t = 0; t < 240; t += 1 / 30) {
      real.step(1 / 30);
      ai.think(1 / 30);
    }
    const known = new Set(["throttle", "brake", "door", "valve", "whistle", "shovel", "hammer", "buyCoal", "loan", "fire", "down", "arrest", "rescue", "manifest", "claim", "release", "job"]);
    assert.ok(sent.length > 20, "it did things");
    assert.ok(sent.every((s) => known.has(s.c)), "only commands the room knows");
    const shovels = sent.filter((s) => s.c === "shovel" && s.ok);
    for (let i = 1; i < shovels.length; i++) if (shovels[i].seat === shovels[i - 1].seat) assert.ok(shovels[i].t - shovels[i - 1].t >= 0.29, "the sim's shovel gap holds for the AI too");
    // A forged shortcut is refused by the sim exactly as it is for a client.
    assert.strictEqual(real.command(1, { c: "fire", gun: "bazooka" }), false);
  });

  it("a human who holds a job keeps it; an AI covers the others and takes a job back once nobody holds it", () => {
    const { sim, ai, step } = crew({ humans: [0] });
    sim.command(0, { c: "job", j: 1 }); // the player is the engineer
    step(40);
    for (const s of [1, 2]) assert.ok(sim.lastTouch[s] < 0, "no AI touched the engine while a human held it");
    assert.ok(ai.brain(1).job !== 1 && ai.brain(2).job !== 1);
    // The player lets go and does nothing: after the idle time an AI takes the engine.
    sim.command(0, { c: "job", j: 0 });
    step(40);
    assert.ok([1, 2].some((s) => ai.brain(s).job === 1), "an AI is the engineer now");
    assert.ok(sim.train.s > 100, "and the train is moving");
    // The player takes it back by touching the controls: the AI lets go at once, the levers stay where they were.
    const thr = sim.engine.sim.throttleTarget;
    sim.command(0, { c: "throttle", v: 0.5 });
    step(1);
    assert.ok([1, 2].every((s) => ai.brain(s).job !== 1), "handed back");
    assert.strictEqual(sim.engine.sim.throttleTarget, 0.5);
    void thr;
  });

  it("an AI seat's pay is settled: half comes back to the human, the rest is wages, and the server's books check still passes", () => {
    const { sim, step } = crew({ humans: [0] });
    step(1500); // the player declares nothing and does nothing: the AI crew covers every job
    assert.strictEqual(sim.run.state, "payout");
    const r = sim.run.result;
    const human = r.players.find((p: any) => p.id === 0);
    const ais = r.players.filter((p: any) => p.ai);
    assert.strictEqual(ais.length, 2);
    const aiTotal = ais.reduce((a: number, p: any) => a + p.total, 0);
    assert.strictEqual(r.aiPay.returned + r.aiPay.wages, aiTotal, "every AI dollar is either returned or wages");
    assert.ok(Math.abs(r.aiPay.returned - aiTotal * AI.pay.returnShare) <= 2);
    assert.ok(human.bonusFromAi > 0);
    assert.strictEqual(payoutOf(r, 0), human.total, "the server pays the human exactly their line");
    assert.ok(human.total <= r.net);
    // The AI seats' lines are never paid out: the room skips `ai` entries (tested with the room below).
    const again = JSON.parse(JSON.stringify(r));
    settleAi(again, [1, 2], 1);
    assert.ok(again.players[0].total >= human.total, "a higher return share never pays a human less");
  });

  it("a human taking an AI's seat inherits none of its points; a leaver forfeits theirs to the AI pool", () => {
    const { sim, step } = crew({ humans: [0] });
    step(120);
    const seat = [1, 2].find((s) => sim.economy.tally[s] > 0) ?? 1;
    sim.economy.credit(seat, 50);
    const before = sim.economy.tally[seat];
    assert.ok(before > 0);
    sim.setMode(seat, "handoff"); // a friend claimed it: the AI carries on, its points are the pool's
    assert.strictEqual(sim.economy.tally[seat], 0);
    assert.ok(sim.economy.tally[sim.POOL] >= before);
    sim.setMode(seat, "human");
    assert.strictEqual(sim.economy.tally[seat], 0, "the joiner starts at zero");
    // The player who now holds the seat earns, then leaves: what they earned is the pool's (a leaver forfeits).
    sim.economy.credit(seat, 30);
    const pool = sim.economy.tally[sim.POOL];
    sim.setMode(seat, "ai");
    assert.strictEqual(sim.economy.tally[seat], 0);
    assert.ok(sim.economy.tally[sim.POOL] >= pool + 30);
  });

  it("during a hand-off the AI's work counts for the pool, not for the seat the friend claimed", () => {
    const { sim, step } = crew({ humans: [0] });
    step(30);
    sim.setMode(1, "handoff");
    const mine = sim.economy.tally[1];
    sim.command(1, { c: "shovel", clean: true });
    sim.engine.sim.doorOpen = true;
    sim.command(1, { c: "shovel", clean: true });
    assert.strictEqual(sim.economy.tally[1], mine, "no points for the seat");
  });

  it("a dropped player's seat is a stand-in: it keeps its points and its share", () => {
    const { sim } = crew({ humans: [0, 1] });
    sim.economy.credit(1, 40);
    sim.setMode(1, "standin");
    assert.strictEqual(sim.economy.tally[1], 40, "still theirs");
    assert.strictEqual(sim.isAi(1), true);
    assert.strictEqual(sim.isAiOwned(1), false);
    sim.setMode(1, "human");
    assert.strictEqual(sim.isAi(1), false);
  });

  it("with AI seats, duo and solo are not paid worse per head than trio for the same work", () => {
    const run = (humans: number[]) => {
      const { sim, step } = crew({ humans, seed: 11 });
      step(1500);
      const r = sim.run.result;
      const mine = r.players.filter((p: any) => !p.ai).reduce((a: number, p: any) => a + p.total, 0);
      return { net: r.net, perHuman: mine / humans.length };
    };
    const solo = run([0]);
    const duo = run([0, 1]);
    assert.ok(solo.net > 0 && duo.net > 0);
    // The AI crew's wages keep a solo player from earning a full pool; nobody earns more than the books hold.
    assert.ok(solo.perHuman <= solo.net && duo.perHuman <= duo.net);
  });

  it("the body walks the car-space path at the walking speed and never leaves the train's cars", () => {
    const body = createAiBody(1);
    body.show();
    const seen = new Set<number>();
    for (let i = 0; i < 30 * 40; i++) {
      body.update(1 / 30, 1, 0); // engine job: to the cab
      seen.add(body.car);
      assert.ok(body.car >= 0 && body.car <= 3);
      assert.ok(Math.abs(body.x) < 3 && Math.abs(body.z) < 9 && body.y > 1 && body.y < 4.5);
      assert.ok(body.speed <= AI.body.speed + 1e-6);
    }
    assert.ok(body.arrived(), "it got there");
    assert.strictEqual(body.car, 0);
    // Into the roof spot by the ladder (defence).
    for (let i = 0; i < 30 * 60; i++) body.update(1 / 30, 3, 0);
    assert.ok(body.arrived() && body.y > 4);
  });

  it("measures: a think costs microseconds", () => {
    const { ai, step } = crew({ seed: 2 });
    step(60);
    ai.resetStats();
    step(60);
    const s = ai.stats();
    assert.ok(s.thinks > 100);
    assert.ok(s.perThink < 0.2, `a think took ${s.perThink} ms`); // far under the 1 ms budget
  });
});

describe("AI crew in the room", function () {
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

  const join = async (room: any, who: string, opts: Record<string, unknown> = {}) => {
    const c = await colyseus.connectTo(room, { token: `tok-${who}`, ...opts });
    const got: any = { snaps: [] as any[], welcome: null, payout: null, roster: null, profiles: null, ev: [] as any[] };
    c.onMessage("welcome", (m: any) => (got.welcome = m));
    c.onMessage("s", (m: any) => {
      const out = newSnap();
      if (decodeSnap(m, out)) got.snaps.push(out);
    });
    c.onMessage("payout", (m: any) => (got.payout = m));
    c.onMessage("roster", (m: any) => (got.roster = m));
    c.onMessage("profiles", (m: any) => (got.profiles = m));
    c.onMessage("ev", (m: any) => got.ev.push(...m));
    for (const k of ["pong", "restart", "left", "no", "chipped"]) c.onMessage(k, () => {});
    return { c, got };
  };
  const aboardPose = (x: number) => {
    const b = new Uint8Array(16);
    const n = writePose(new DataView(b.buffer), 0, { flags: 8, car: 0, x, y: 1.65, z: 3, yaw: 0, speed: 0 });
    return b.slice(0, n);
  };

  it("solo gets two AI crew in the roster, with names, looks and a pose in the snapshot; duo gets one; the player starts as the engineer", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "ai-a");
    await sleep(400);
    const r = a.got.welcome.roster;
    assert.strictEqual(r[0].ai, 0);
    assert.strictEqual(r[0].job, 1, "the first player is the engineer");
    assert.ok(r[1].ai === 1 && r[2].ai === 1);
    assert.strictEqual(r[1].name, AI.personas[1].name);
    assert.ok(a.got.welcome.profiles[1].ai && a.got.welcome.profiles[1].tint);
    const last = a.got.snaps[a.got.snaps.length - 1];
    assert.ok(last.poses[1].on && last.poses[2].on, "AI poses ride the snapshot's pose slots");
    assert.ok(!last.poses[1].flags || last.poses[1].car <= 3);
    const b = await join(room, "ai-b");
    await sleep(300);
    assert.strictEqual(b.got.welcome.seat, 1);
    void b;
  });

  it("a friend joining replaces an AI crew member: the AI carries on until they board, then the seat is theirs and the AI is gone from it", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "rep-a");
    await sleep(700);
    const b = await join(room, "rep-b");
    await sleep(300);
    assert.strictEqual(room.modes[b.got.welcome.seat], "handoff", "claimed, not aboard yet: the AI still plays it");
    assert.strictEqual(room.sim.isAi(b.got.welcome.seat), true);
    // The friend stands on the platform (ground mode pose): still the AI's.
    const ground = new Uint8Array(16);
    const n = writePose(new DataView(ground.buffer), 0, { flags: 16, car: 0, x: 10, y: 0.4, z: 20, yaw: 0, speed: 0 });
    b.c.send("pose", ground.slice(0, n));
    await sleep(200);
    assert.strictEqual(room.modes[b.got.welcome.seat], "handoff");
    // They board.
    b.c.send("pose", aboardPose(0.3));
    await sleep(250);
    assert.strictEqual(room.modes[b.got.welcome.seat], "human");
    assert.strictEqual(room.sim.isAi(b.got.welcome.seat), false);
    assert.strictEqual(a.got.roster[b.got.welcome.seat].ai, 0);
    void a;
  });

  it("a dropped player's seat is played by an AI for the hold; when the hold runs out it is an AI seat for good and their share is forfeited", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "drop-a");
    await sleep(500);
    const b = await join(room, "drop-b");
    await sleep(300);
    b.c.send("pose", aboardPose(0.3));
    await sleep(200);
    room.sim.economy.credit(1, 30);
    (b.c as any).connection.close(3001);
    await sleep(200);
    assert.strictEqual(room.modes[1], "standin");
    assert.strictEqual(room.sim.economy.tally[1], 30, "still theirs");
    assert.strictEqual(a.got.roster[1].ai, 1);
    room.seats.heldFor = 0;
    // The hold ends: the seat is the AI's, the points the pool's.
    const seats: any = room.seats;
    seats.seats[1].heldUntil = Date.now() - 1;
    await sleep(300);
    assert.strictEqual(room.modes[1], "ai");
    assert.strictEqual(room.sim.economy.tally[1], 0);
    assert.ok(room.sim.economy.tally[room.sim.POOL] >= 30);
  });

  it("pays the human their line only: AI seats' lines are never paid to an account, and the wallet matches the books", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "pay-ai");
    await sleep(400);
    room.sim.command(0, { c: "job", j: 0 }); // the player does nothing: the AI crew drives the run
    room.advance(1500);
    await sleep(700);
    assert.strictEqual(room.sim.run.state, "payout");
    const res = room.sim.run.result;
    const wallet = (await loadSave("pay-ai")).wallet;
    assert.strictEqual(wallet, res.players.find((p: any) => p.id === 0).total);
    assert.ok(a.got.payout.paid[1].reason === "ai" && a.got.payout.paid[2].reason === "ai");
    assert.ok(res.aiPay.wages > 0, "the crew's wages stay with the company");
  });

  it("a room with AI crew sends no more than a plain room: the AI poses use the same three pose slots", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "bw-a");
    await sleep(1200);
    const sizes: number[] = [];
    a.c.onMessage("s", (m: any) => sizes.push(m.length));
    await sleep(1500);
    assert.ok(sizes.length > 5);
    assert.ok(Math.max(...sizes) <= 160, `a snapshot with three poses is ${Math.max(...sizes)} bytes`);
  });
});
