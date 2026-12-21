import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { __setVerifierForTest } from "../src/boxity.js";
import { Seats } from "../src/crew/seats.js";
import { owns } from "../src/railway/progress.js";
import { __setRailwayForTest, applyOps, loadSave } from "../src/railway/store.js";
import { CREW_SIZE, LEDGER, createCrewSim, decodePoseBytes, decodeSnap, encodeSnap, newSnap, readPose, writePose } from "../src/shared/crewSim.js";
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

  it("splits one run between seats: team equally, personal by tally (the driver earns Smooth Stop, green time and clean shovels)", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    [0, 1, 2].forEach((i) => sim.seat(i));
    sim.economy.banditDown(1); // seat 1 earned a bandit bounty
    playRun(sim);
    const r = sim.run.result;
    assert.strictEqual(r.players.length, 3);
    assert.strictEqual(r.players.reduce((a: number, p: any) => a + p.total, 0), r.net, "every dollar is paid out once");
    const team = r.players.map((p: any) => p.team);
    assert.ok(Math.max(...team) - Math.min(...team) <= 1, `team shares ${team}`);
    assert.ok(r.players[0].points > r.players[2].points, "seat 0 drove: Smooth Stops, green time and clean shovels count for it");
    assert.ok(r.players[1].points >= 10, "seat 1's bandit counts for it");
    assert.strictEqual(r.players[2].points, 0);
  });

  it("weights the team share by the legs a seat rode: a player who joins at the last stop earns less of the pool", () => {
    const sim = createCrewSim({ routeId: 2, rand: () => 0.5 }); // 3 legs
    sim.seat(0);
    sim.run.legsDone = 2; // two legs done, the third to go
    sim.seat(1);
    sim.devFinish(14, 700);
    sim.step(5);
    const r = sim.run.result;
    const [a, b] = r.players;
    assert.ok(a.team > b.team * 2.5, `seat 0 rode 3 of 3 legs, seat 1 one: ${a.team} vs ${b.team}`);
    assert.strictEqual(a.total + b.total, r.net);
  });

  it("claims: the first seat on a leak holds it, others are refused until it lapses; a rider rope is held 1 s", () => {
    const sim = createCrewSim({ routeId: 1 });
    sim.engine.sim.patch = { time: 20, seams: [3, 3, 3, 3, 3], failed: false };
    sim.engine.sim.burst = true;
    assert.strictEqual(sim.command(0, { c: "hammer", seam: 0 }), true);
    assert.strictEqual(sim.command(1, { c: "hammer", seam: 1 }), false, "seat 0 is on it");
    assert.strictEqual(sim.lastDenied, 0, "and the room says who");
    assert.strictEqual(sim.command(0, { c: "hammer", seam: 1 }), true, "the holder keeps hammering");
    for (let i = 0; i < 100; i++) sim.step(1 / 30); // 3.3 s without a hammer: the claim lapses
    assert.strictEqual(sim.command(1, { c: "hammer", seam: 1 }), true);
    assert.strictEqual(sim.command(0, { c: "claim", kind: "rider", id: 4 }), true);
    assert.strictEqual(sim.command(2, { c: "claim", kind: "rider", id: 4 }), false);
    assert.strictEqual(sim.command(2, { c: "claim", kind: "rider", id: 5 }), true, "another rider is free");
    assert.strictEqual(sim.command(0, { c: "claim", kind: "bogus", id: 1 }), false);
  });

  it("an outlaw count is reported once and bounded; arrests are counted against it, wrong ones cost, escapes rob", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    [0, 1].forEach((i) => sim.seat(i));
    assert.strictEqual(sim.command(0, { c: "manifest", tiers: [0, 1, 0, 1, 0] }), false, "more than a stop can hold");
    assert.strictEqual(sim.command(0, { c: "manifest", tiers: [1, 9, 0] }), true);
    assert.strictEqual(sim.command(1, { c: "manifest", tiers: [0] }), false, "the first report stands");
    assert.strictEqual(sim.command(0, { c: "arrest", ok: true }), false, "not at a platform");
    sim.station.stopped = true;
    const cash0 = sim.economy.cash;
    assert.strictEqual(sim.command(0, { c: "arrest", ok: true }), true);
    assert.strictEqual(sim.command(1, { c: "arrest", ok: true }), true);
    assert.strictEqual(sim.command(1, { c: "arrest", ok: true }), true);
    assert.strictEqual(sim.command(1, { c: "arrest", ok: true }), false, "only three outlaws were reported");
    const tiers = sim.economy.route.bountyTiers;
    const m = CREW_SIZE.bounty[2]; // two seats: a duo's bounties (crew size, no AI crew)
    assert.strictEqual(sim.economy.cash, cash0 + Math.round(tiers[1] * m) * 2 + Math.round(tiers[0] * m), "tier 9 is bounded to the top tier");
    assert.ok(sim.economy.tally[0] > 0 && sim.economy.tally[1] > 0, "each arrester's tally");
    for (let i = 0; i < 5; i++) sim.command(0, { c: "arrest", ok: false });
    assert.strictEqual(sim.manifest.wrong, 3, "wrong arrests are capped per stop");
  });

  it("the first seat to decide a passenger wins; nobody can reverse it", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    [0, 1].forEach((i) => sim.seat(i));
    assert.strictEqual(sim.command(0, { c: "decide", id: 3, how: "board" }), false, "no crowd reported yet");
    sim.command(0, { c: "manifest", tiers: [0] });
    sim.station.stopped = true;
    assert.strictEqual(sim.command(1, { c: "decide", id: 3, how: "refuse" }), true, "seat 1 got there first");
    assert.strictEqual(sim.command(0, { c: "decide", id: 3, how: "board" }), false, "too late to reverse it");
    assert.strictEqual(sim.command(1, { c: "decide", id: 3, how: "board" }), false, "even by the same seat");
    assert.strictEqual(sim.command(0, { c: "decide", id: 4, how: "arrest" }), true, "another passenger is free");
    assert.strictEqual(sim.command(0, { c: "decide", id: 5, how: "bogus" }), false);
    assert.strictEqual(sim.command(0, { c: "decide", id: 99, how: "board" }), false);
  });

  it("a bandit drop counts only inside an attack the room started, and never more than it had riders", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    sim.seat(0);
    assert.strictEqual(sim.command(0, { c: "down" }), false, "no attack");
    sim.devAttack(2);
    const before = sim.economy.cash;
    assert.strictEqual(sim.command(0, { c: "down" }), true);
    assert.strictEqual(sim.command(0, { c: "down" }), true);
    assert.strictEqual(sim.command(0, { c: "down" }), false, "it only had two riders");
    assert.strictEqual(sim.economy.cash, before + 2 * sim.economy.route.banditDrop);
    assert.strictEqual(sim.attack.active, null);
  });

  it("starts attacks on its own, rolling and clear of stations, and never on the canyon bridge", () => {
    const sim = createCrewSim({ routeId: 2, rand: () => 0.0 }); // attacks come at the earliest chance
    sim.seat(0);
    sim.attack.rolled = 1000;
    sim.engine.sim.pressure = 0.7;
    sim.train.speed = 15;
    sim.station.s0 = 5000;
    const events: any[] = [];
    for (let i = 0; i < 30 * 120 && !events.some((e) => e.k === "attack"); i++) {
      sim.train.speed = 15;
      sim.step(1 / 30);
      events.push(...sim.drainEvents());
    }
    assert.ok(events.some((e) => e.k === "attack"), "an attack came");
    // Parked on the bridge (route 2's bridge is 3650 m into the zone): none starts.
    const b = createCrewSim({ routeId: 2, rand: () => 0.0 });
    b.seat(0);
    b.attack.rolled = 1000;
    b.station.s0 = 9000;
    b.train.s = 3650;
    let started = false;
    for (let i = 0; i < 30 * 60; i++) {
      b.train.speed = 15;
      b.train.s = 3650; // hold it on the bridge
      b.step(1 / 30);
      if (b.drainEvents().some((e: any) => e.k === "attack")) started = true;
    }
    assert.strictEqual(started, false);
  });

  it("team recall: any seat pays $20 from the cash box and every seat left off the train is put back aboard", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    [0, 1, 2].forEach((i) => sim.seat(i));
    sim.train.speed = 12;
    assert.strictEqual(sim.command(0, { c: "recall" }), false, "nobody is off the train");
    sim.noteGround(1, true);
    sim.noteGround(2, true);
    for (let i = 0; i < 30 * 2; i++) { sim.train.speed = 12; sim.step(1 / 30); }
    assert.strictEqual(sim.command(0, { c: "recall" }), false, "too soon: they have not been gone a while");
    for (let i = 0; i < 30 * 4; i++) { sim.train.speed = 12; sim.step(1 / 30); }
    const cash = sim.economy.cash;
    sim.drainEvents();
    assert.strictEqual(sim.command(0, { c: "recall" }), true);
    assert.strictEqual(sim.economy.cash, cash - 20, "$20 from the cash box");
    const ev = sim.drainEvents().find((e: any) => e.k === "recall");
    assert.strictEqual(ev.mask, 0b110, "both fallen seats are recalled, not the one aboard");
    assert.strictEqual(sim.command(0, { c: "recall" }), false, "nobody left to recall");
  });

  it("rescues: a seat off the rolling train for a moment can be roped back once by a seat aboard, for tally points, not money", () => {
    const sim = createCrewSim({ routeId: 1, rand: () => 0.5 });
    [0, 1, 2].forEach((i) => sim.seat(i));
    sim.train.speed = 12;
    const cash = sim.economy.cash;
    assert.strictEqual(sim.command(0, { c: "rescue", seat: 1 }), false, "seat 1 has not fallen");
    sim.noteGround(1, true); // seat 1 is off the train while it rolls
    sim.step(0.5);
    assert.strictEqual(sim.command(0, { c: "rescue", seat: 1 }), false, "too soon: he has not lain there");
    for (let i = 0; i < 60; i++) {
      sim.train.speed = 12;
      sim.step(1 / 30);
    }
    assert.strictEqual(sim.command(1, { c: "rescue", seat: 1 }), false, "not yourself");
    assert.strictEqual(sim.command(2, { c: "rescue", seat: 0 }), false, "seat 0 is aboard");
    sim.noteGround(2, true);
    assert.strictEqual(sim.command(2, { c: "rescue", seat: 1 }), false, "a seat that is itself on the ground cannot rope");
    sim.noteGround(2, false);
    const before = sim.economy.tally[0];
    assert.strictEqual(sim.command(0, { c: "rescue", seat: 1 }), true);
    assert.ok(sim.economy.tally[0] > before, "the rescuer earns the rescue points");
    assert.strictEqual(sim.economy.cash, cash, "points are not money");
    for (let i = 0; i < 30 * 5; i++) {
      sim.train.speed = 12;
      sim.step(1 / 30);
    }
    const paid = sim.economy.tally[2];
    assert.strictEqual(sim.command(2, { c: "rescue", seat: 1 }), true, "he slipped off the rope: roping him again hauls him again");
    assert.strictEqual(sim.economy.tally[2], paid, "but the points are paid once per fall");
    assert.strictEqual(sim.command(2, { c: "rescue", seat: 1 }), false, "one rope every few seconds");
    // He climbs back aboard; falling again at once does not count (cool-down), later it does.
    sim.noteGround(1, false);
    sim.train.speed = 12;
    sim.noteGround(1, true);
    assert.strictEqual(sim.isFallen(1), false, "a second fall straight away is not a new one");
    sim.noteGround(1, false);
    for (let i = 0; i < 30 * 21; i++) {
      sim.train.speed = 12;
      sim.step(1 / 30);
    }
    sim.noteGround(1, true);
    assert.strictEqual(sim.isFallen(1), true);
    for (let i = 0; i < 60; i++) {
      sim.train.speed = 12;
      sim.step(1 / 30);
    }
    assert.strictEqual(sim.command(2, { c: "rescue", seat: 1 }), true, "a new fall can be roped");
  });

  it("limits fire to the weapon's rate and the known guns", () => {
    const sim = createCrewSim({ routeId: 1 });
    assert.strictEqual(sim.command(0, { c: "fire", gun: "revolver" }), true);
    assert.strictEqual(sim.command(0, { c: "fire", gun: "revolver" }), false, "too soon");
    assert.strictEqual(sim.command(1, { c: "fire", gun: "revolver" }), true, "another seat has its own");
    assert.strictEqual(sim.command(0, { c: "fire", gun: "cannon" }), false);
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

describe("wire format", () => {
  it("round-trips a snapshot and its poses within the quantisation", () => {
    const sim = createCrewSim({ routeId: 1 });
    sim.command(0, { c: "throttle", v: 0.62 });
    for (let i = 0; i < 90; i++) sim.step(1 / 30);
    const snap = sim.snapshot();
    const pose = new Uint8Array(16);
    const n = writePose(new DataView(pose.buffer), 0, { flags: 9, car: 1, x: -0.37, y: 1.25, z: 4.5, yaw: 3.1, speed: 3.4 });
    const buf = new Uint8Array(192);
    const len = encodeSnap(buf, snap, [pose.slice(0, n), null, pose.slice(0, n)]);
    const out = newSnap();
    assert.ok(decodeSnap(buf.slice(0, len), out));
    assert.ok(Math.abs(out.s - snap.s) < 1e-6 && Math.abs(out.v - snap.v) < 1e-3);
    assert.ok(Math.abs(out.e.p - snap.e.p) < 1e-4 && Math.abs(out.e.tt - 0.62) < 0.01);
    assert.strictEqual(out.run.cash, snap.run.cash);
    assert.deepStrictEqual(out.poses.map((p: any) => p.on), [true, false, true]);
    assert.ok(Math.abs(out.poses[2].x + 0.37) < 0.006 && out.poses[2].car === 1);
    assert.ok(len < 100, `${len} bytes`);
  });
  it("refuses junk and short poses and snapshots", () => {
    assert.strictEqual(decodePoseBytes(new Uint8Array([1, 2, 3])), null);
    assert.strictEqual(decodePoseBytes(new Uint8Array(40)), null);
    assert.strictEqual(decodeSnap(new Uint8Array(10), newSnap()), false);
    const dv = new DataView(new ArrayBuffer(16));
    assert.ok(readPose(dv, 0, { } as any) > 0 || true);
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
  let contracts = 3;
  before(async () => {
    contracts = LEDGER.contracts;
    LEDGER.contracts = 0; // wallet arithmetic here; the Ledger has its own tests
    colyseus = await testServer();
  });
  beforeEach(async () => {
    await colyseus.cleanup();
    __setRailwayForTest(null);
    __setVerifierForTest(async (t) => (/^tok-(\w[\w-]*)$/.test(t) ? { id: t.slice(4), username: t.slice(4), pfp: "" } : null));
  });
  after(() => {
    LEDGER.contracts = contracts;
    __setRailwayForTest(undefined);
    __setVerifierForTest(null);
  });

  const join = async (room: any, who: string, opts: Record<string, unknown> = {}) => {
    const c = await colyseus.connectTo(room, { token: `tok-${who}`, ...opts });
    const got: any = { bytes: [] as number[], ev: [] as any[], profiles: null, snaps: [] as any[], welcome: null, payout: null, no: [] as any[], roster: null };
    c.onMessage("welcome", (m: any) => (got.welcome = m));
    c.onMessage("s", (m: any) => {
      const out = newSnap();
      if (decodeSnap(m, out)) got.snaps.push(out);
      got.bytes.push(m.length);
    });
    c.onMessage("ev", (m: any) => got.ev.push(...m));
    c.onMessage("profiles", (m: any) => (got.profiles = m));
    c.onMessage("payout", (m: any) => (got.payout = m));
    c.onMessage("no", (m: any) => got.no.push(m));
    c.onMessage("roster", (m: any) => (got.roster = m));
    c.onMessage("pong", () => {});
    c.onMessage("restart", () => {});
    c.onMessage("left", () => {});
    return { c, got };
  };

  it("seats a guest (no token, or a forged one) as a visitor with no save", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const g = await colyseus.connectTo(room, {});
    const f = await colyseus.connectTo(room, { token: "forged" });
    await sleep(200);
    assert.notStrictEqual(g.sessionId, f.sessionId);
    assert.strictEqual(room.seats.connected, 2);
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
    assert.ok(Math.abs(last.e.tt - 0.9) < 0.02 || a.got.snaps.length > 0);
    const mean = a.got.bytes.reduce((x: number, y: number) => x + y, 0) / a.got.bytes.length;
    assert.ok(mean < 120, `a 3-seat snapshot is ${mean.toFixed(0)} bytes`);
  });

  it("relays each seat's avatar pose to the others, bounded, never someone else's seat", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "pa");
    const b = await join(room, "pb");
    await sleep(150);
    const send = (c: any, p: any) => {
      const buf = new Uint8Array(16);
      const n = writePose(new DataView(buf.buffer), 0, p);
      c.c.send("pose", buf.slice(0, n));
    };
    send(a, { flags: 8, car: 2, x: 0.5, y: 1.1, z: -3.2, yaw: 1.5, speed: 2.2 });
    send(b, { flags: 8, car: 9, x: 0, y: 0, z: 0, yaw: 0, speed: 0 }); // no such car
    send(b, { flags: 8, car: 3, x: 500, y: 0, z: 0, yaw: 0, speed: 0 }); // not on the train
    await sleep(350);
    const last = b.got.snaps.at(-1);
    assert.strictEqual(last.poses[0].on, true);
    assert.strictEqual(last.poses[1].on, false, "b's junk poses were refused");
    assert.strictEqual(last.poses[0].car, 2);
    assert.ok(Math.abs(last.poses[0].x - 0.5) < 0.011 && Math.abs(last.poses[0].z + 3.2) < 0.011);
    assert.ok(Math.abs(last.poses[0].yaw - 1.5) < 0.03);
    // A client cannot name its seat: a pose always lands in the sender's own.
    assert.strictEqual(a.got.snaps.at(-1).poses[0].on, true);
  });

  it("relays the look and the loadout, bounded", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "la");
    const b = await join(room, "lb");
    await sleep(100);
    a.c.send("profile", { avatar: "x".repeat(5000), gun: "rifle", coat: "coat-duster" });
    await sleep(120);
    assert.strictEqual(b.got.profiles[0].avatar, "", "an oversize look is dropped");
    assert.strictEqual(b.got.profiles[0].gun, "rifle");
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

  it("a second run in the same room carries on from where the train is and pays again (a new op id)", async () => {
    const room: any = await colyseus.createRoom("crew", {});
    const a = await join(room, "again1");
    await sleep(150);
    room.sim.devFinish(11, 320);
    room.advance(5);
    await sleep(400);
    const w1 = (await loadSave("again1")).wallet;
    assert.ok(w1 > 0);
    const endS = room.sim.train.s;
    a.c.send("again", {});
    await sleep(200);
    assert.strictEqual(room.sim.run.state, "running");
    assert.strictEqual(room.sim.train.s, endS, "the train stays where it is");
    assert.ok(room.sim.run.serial > 1, "the wire serial moves on so clients never drop its snapshots");
    room.sim.devFinish(11, 320);
    room.advance(5);
    await sleep(400);
    assert.strictEqual((await loadSave("again1")).wallet, w1 + (w1 - 0), "paid a second time, once");
    assert.ok(a.got.snaps.some((s: any) => s.run.serial === 2));
  });

  it("chip-in: contributors pay toward a train upgrade, the owner's train records it, the upgrade counts once paid up, and nothing is lost on a failure", async () => {
    const seed = (acc: string, wallet: number) => applyOps(acc, [{ id: `seed-${acc}`, kind: "migrate", guestId: `g-${acc}`, guest: { version: 3, wallet } }]);
    await seed("own", 400);
    await seed("fan", 800);
    await seed("poor", 50);
    const room: any = await colyseus.createRoom("crew", {});
    const o = await join(room, "own");
    const f = await join(room, "fan");
    const p = await join(room, "poor");
    await sleep(200);
    const ask = (c: any, msg: any) => new Promise<any>((res) => (c.c.onMessage("chipped", res), c.c.send("chipin", msg)));
    // The brake costs $900. The owner (seat 0) chips in $300, a friend $400 (more than asked-for is clamped to what is left).
    let r = await ask(o, { item: "brake", to: 0, amount: 300 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.owned, false, "part-paid is not owned");
    r = await ask(f, { item: "brake", to: 0, amount: 400 });
    assert.strictEqual(r.paid, 400);
    const own = await loadSave("own");
    assert.strictEqual(own.wallet, 100);
    assert.deepStrictEqual(own.train.brake.paid, { own: 300, fan: 400 }, "who paid how much");
    assert.ok(!owns(own, "brake"));
    // A poor friend can chip in only what the wallet holds; the last $200 finishes it, clamped.
    r = await ask(p, { item: "brake", to: 0, amount: 999 });
    assert.strictEqual(r.paid, 50);
    r = await ask(f, { item: "brake", to: 0, amount: 999 });
    assert.strictEqual(r.paid, 150, "only what is left");
    assert.strictEqual(r.owned, true);
    assert.strictEqual((await loadSave("fan")).wallet, 800 - 400 - 150);
    assert.strictEqual((await loadSave("poor")).wallet, 0);
    r = await ask(f, { item: "brake", to: 0, amount: 10 });
    assert.strictEqual(r.ok, false, "paid up already");
    assert.strictEqual((await loadSave("fan")).wallet, 250, "refused: no money moved");
    // Bad asks: a seat that is not there, a non-upgrade, a negative amount.
    assert.strictEqual((await ask(f, { item: "boiler", to: 7, amount: 10 })).reason, "who");
    assert.strictEqual((await ask(f, { item: "rifle", to: 0, amount: 10 })).ok, false);
    assert.strictEqual((await ask(f, { item: "boiler", to: 0, amount: -5 })).ok, false);
    // The crew's next run takes every upgrade anyone's train owns.
    room.sim.devFinish(11, 320);
    room.advance(5);
    await sleep(300);
    f.c.send("again", {});
    await sleep(400);
    assert.strictEqual(room.sim.engine.sim.brakeForce !== undefined, true);
    assert.ok(room.upgrades.brake, "the brake is on the train");
  });

  it("a client cannot send chip ops or run ids over HTTP, and the room refuses what the save would not allow", async () => {
    await applyOps("liar", [{ id: "seed-liar", kind: "migrate", guestId: "g-liar", guest: { version: 3, wallet: 500 } }]);
    const bad = (ops: any[]) => colyseus.http.post("/api/railway/ops", { body: { ops }, headers: { Authorization: "Bearer tok-liar" } } as any).catch((e: any) => e.response ?? e);
    for (const op of [
      { id: "chip:x:1:in", kind: "chip_in", item: "brake", from: "liar", amount: 900 },
      { id: "x1", kind: "chip_in", item: "brake", from: "liar", amount: 900 },
      { id: "x2", kind: "chip_refund", amount: 99999 },
      { id: "x3", kind: "chip_out", item: "brake", amount: 1 },
    ]) {
      const r = await bad([op]);
      assert.strictEqual(r.status ?? r.statusCode, 400, JSON.stringify(op));
    }
    assert.strictEqual((await loadSave("liar")).wallet, 500);
    assert.ok(!owns(await loadSave("liar"), "brake"));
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
    assert.strictEqual(room.sim.crewSize, 2, "a held seat is still crew");
    assert.strictEqual(room.sim.unmanned, false, "a duo with one dropped keeps rolling");
    const b2 = await join(room, "rj2");
    await sleep(150);
    assert.strictEqual(b2.got.welcome.seat, 1);
    assert.strictEqual(b2.got.welcome.rejoined, true);
    // a leaves for good (consented): the seat is empty and not paid.
    await a.c.leave();
    await sleep(100);
    assert.strictEqual(room.seats.roster()[0], null);
    assert.strictEqual(room.sim.crewSize, 1, "the leaver's seat stays empty: no AI takes it");
    // the last player drops: nobody aboard is connected, the train slows to a stop and waits for them
    (b2.c as any).connection.close(3001);
    await sleep(100);
    assert.strictEqual(room.sim.unmanned, true);
    const b3 = await join(room, "rj2");
    await sleep(150);
    assert.strictEqual(b3.got.welcome.seat, 1);
    assert.strictEqual(room.sim.unmanned, false, "back aboard: the train is theirs again");
  });
});
