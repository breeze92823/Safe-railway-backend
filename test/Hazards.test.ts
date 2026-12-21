import assert from "assert";

import { HAZARDS, createCrewSim, decodeSnap, encodeSnap, newSnap } from "../src/shared/crewSim.js";
import { botStep, newBot } from "./crewBot.js";

// Phase 15: special bandits and random events, headless (the same shared rules the room and the solo game run).
function mulberry(a: number) {
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const DT = 1 / 30;

// A seat-0 bot drives the train to the payout (no AI crew: hazards are never countered).
function drive(route: number, seed: number, onEvent?: (e: any, sim: any) => void) {
  const sim = createCrewSim({ routeId: route, rand: mulberry(seed) });
  sim.seat(0);
  const bot = newBot();
  const events: any[] = [];
  for (let n = 0; n < 30 * 1800 && sim.run.state !== "payout"; n++) {
    if (n % 3 === 0) botStep(bot, sim.snapshot(), (m) => sim.command(0, m));
    sim.step(DT);
    for (const e of sim.drainEvents()) {
      events.push({ ...e, atkOn: !!sim.attack.active, hzOn: sim.hz.active, t: sim.time });
      onEvent?.(e, sim);
    }
  }
  return { sim, events };
}

// A sim that is rolling at cruise with the books warm, ready for an incident.
function rolling(route = 2, seed = 5) {
  const sim = createCrewSim({ routeId: route, rand: mulberry(seed) });
  sim.seat(0);
  sim.noteGround(0, false, 0); // the engineer is in the cab (an empty cab would hold: BOILER.hold)
  sim.train.speed = 13;
  sim.train.s += 700;
  sim.run.departed = true;
  sim.run.aboard = 12;
  sim.economy.fare(12);
  goFast(sim);
  for (let i = 0; i < 90; i++) (keepSteam(sim), sim.step(DT)); // settle (rolled metres, station mark ahead)
  sim.drainEvents();
  return sim;
}
// The lever positions and a hot boiler of a train that is holding cruise (the sim starts with the brake on).
const goFast = (sim: any, th = 0.45) => (sim.command(0, { c: "brake", v: 0 }), sim.command(0, { c: "throttle", v: th }));
const keepSteam = (sim: any) => {
  sim.engine.sim.pressure = Math.max(sim.engine.sim.pressure, 0.78);
  sim.engine.sim.fire = Math.max(sim.engine.sim.fire, 0.5);
};
const run = (sim: any, secs: number, keep = true) => {
  const out: any[] = [];
  for (let t = 0; t < secs; t += DT) {
    if (keep) keepSteam(sim);
    sim.step(DT);
    out.push(...sim.drainEvents());
  }
  return out;
};

describe("hazards (Phase 15)", () => {
  it("per run: capped, each kind once, never in an attack, one at a time with a quiet gap", () => {
    for (const route of [1, 2]) {
      let total = 0;
      for (let seed = 1; seed <= 12; seed++) {
        const { events } = drive(route, seed);
        const hz = events.filter((e) => e.k === "haz");
        const ends = events.filter((e) => e.k === "hazEnd");
        total += hz.length;
        assert.ok(hz.length <= (HAZARDS.caps as any)[route], `route ${route} seed ${seed}: ${hz.length}`);
        assert.strictEqual(new Set(hz.map((e) => e.kind)).size, hz.length);
        assert.ok(hz.every((e) => !e.atkOn), "a hazard started during an attack");
        assert.ok(events.filter((e) => e.k === "attack").every((e) => !e.hzOn), "an attack started during a hazard");
        let prev = -1e9;
        for (const h of hz) {
          assert.ok(h.t - prev >= HAZARDS.quiet - 0.2, `hazards ${h.t - prev} s apart`);
          prev = ends.find((x) => x.id === h.id)?.t ?? 1e9;
        }
      }
      assert.ok(total > 0, `route ${route} saw no hazards in 12 runs`);
    }
  });

  it("Route 1 stays gentle: only a herd; Route 2 can have the special bandits", () => {
    const kinds = (route: number) => {
      const set = new Set<string>();
      for (let seed = 1; seed <= 30; seed++) {
        const sim = createCrewSim({ routeId: route, rand: mulberry(seed) });
        for (const k of sim.hz.planned) set.add(k);
      }
      return set;
    };
    assert.deepStrictEqual([...kinds(1)].sort(), ["herd"]);
    assert.ok(kinds(2).has("uncoupler") && kinds(2).has("dynamite"));
  });

  it("the same seed makes the same run of events (and weather), so every screen sees one world", () => {
    const a = drive(2, 7).events.filter((e) => e.k === "haz").map((e) => `${e.kind}:${e.seed}`);
    const b = drive(2, 7).events.filter((e) => e.k === "haz").map((e) => `${e.kind}:${e.seed}`);
    assert.deepStrictEqual(a, b);
    assert.strictEqual(createCrewSim({ routeId: 2, rand: mulberry(9) }).hz.weather, createCrewSim({ routeId: 2, rand: mulberry(9) }).hz.weather);
  });

  it("an uncoupler nobody stops sheds the last car: aboard and a bounded fine, never below $0", () => {
    const sim = rolling();
    const cash0 = sim.economy.cash;
    assert.ok(sim.devHazard("uncoupler"));
    const ev = run(sim, 20);
    const shed = ev.find((e) => e.k === "shed");
    assert.ok(shed, "the car is shed after ride + pull");
    assert.strictEqual(shed.lost, 6, "half of 12 aboard");
    assert.strictEqual(sim.run.aboard, 6);
    assert.ok(shed.amount > 0 && shed.amount <= HAZARDS.uncoupler.total, `fine ${shed.amount}`);
    assert.strictEqual(sim.economy.ledger.shed, shed.amount);
    assert.ok(sim.economy.cash >= 0 && sim.economy.cash <= cash0);
    assert.strictEqual(ev.find((e) => e.k === "hazEnd")?.how, "lost");
    // the box can't go negative however poor it is
    const poor = rolling();
    poor.economy.state.cash = 10;
    poor.devHazard("uncoupler");
    run(poor, 20);
    assert.strictEqual(poor.economy.cash, 0);
  });

  it("a counter in time saves the car and pays the bandit bounty once; forged counters are refused", () => {
    const sim = rolling();
    sim.devHazard("uncoupler");
    const id = sim.hz.id;
    assert.strictEqual(sim.command(0, { c: "counter", id: id + 1, how: "shot" }), false, "wrong id");
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "bundle" }), false, "a way that is not for this one");
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "x".repeat(40) }), false);
    sim.noteGround(1, true);
    assert.strictEqual(sim.command(1, { c: "counter", id, how: "shot" }), false, "a seat that is off the train");
    run(sim, 3);
    const bounty0 = sim.economy.ledger.bandits;
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "shot" }), true);
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "shot" }), false, "once per incident");
    assert.ok(sim.economy.ledger.bandits > bounty0);
    assert.strictEqual(sim.run.aboard, 12);
    const ev = run(sim, 25);
    assert.ok(!ev.some((e) => e.k === "shed"), "saved: nothing is shed");
    assert.strictEqual(sim.economy.ledger.shed, 0);
  });

  it("dynamite: braking in time is a miss; keeping speed is a bounded blast (a stop, a fine, no fail)", () => {
    const braked = rolling();
    braked.devHazard("dynamite");
    braked.command(0, { c: "throttle", v: 0 });
    braked.command(0, { c: "brake", v: 1 });
    const ev = run(braked, 60);
    const blast = ev.find((e) => e.k === "blast");
    assert.ok(blast && !blast.hit, "stopped clear of the radius");
    assert.strictEqual(braked.economy.ledger.blast, 0);

    const sim = rolling();
    const p0 = sim.engine.sim.pressure;
    sim.devHazard("dynamite");
    goFast(sim);
    const ev2 = run(sim, 60);
    const b2 = ev2.find((e) => e.k === "blast");
    assert.ok(b2?.hit, "kept speed: it caught the train");
    assert.ok(b2.amount > 0 && b2.amount <= HAZARDS.dynamite.fineCap);
    assert.ok(sim.engine.sim.pressure < p0 + 0.01);
    assert.ok(Math.abs(sim.train.speed) < 3, "forced stop, over a few seconds");
    assert.strictEqual(sim.run.state, "running", "never an instant fail");
  });

  it("dynamite: the bundle can only be shot once planted and in range", () => {
    const sim = rolling();
    sim.devHazard("dynamite");
    const id = sim.hz.id;
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "bundle" }), false, "not planted yet");
    run(sim, HAZARDS.dynamite.ride + 0.5);
    assert.ok(sim.hz.inc.phase === 1, "planted");
    sim.command(0, { c: "throttle", v: 0 });
    sim.command(0, { c: "brake", v: 1 });
    // far away: out of range
    sim.train.s = sim.hz.bundle - 300;
    sim.step(DT);
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "bundle" }), false, "out of range");
    sim.train.s = sim.hz.bundle - 120;
    sim.step(DT);
    assert.strictEqual(sim.command(0, { c: "counter", id, how: "bundle" }), true);
    assert.strictEqual(sim.hz.active, false);
    assert.ok(sim.economy.ledger.blast === 0);
  });

  it("a herd: whistle at a distance scatters it free; ploughing into it is a small fine and a stop", () => {
    const a = rolling(1);
    a.devHazard("herd");
    goFast(a, 0.3);
    for (let i = 0; i < 30 * 40 && a.hz.active; i++) {
      keepSteam(a);
      a.step(DT);
      if (a.hz.herdAt - a.train.s < 250 && a.hz.herdAt - a.train.s > 150) a.command(0, { c: "whistle", on: true });
    }
    const ev = run(a, 6);
    assert.strictEqual(a.economy.ledger.herd, 0, "scattered by the whistle");
    void ev;
    const b = rolling(1);
    b.devHazard("herd");
    goFast(b, 0.5);
    const e2 = run(b, 60);
    const end = e2.find((e) => e.k === "hazEnd");
    assert.ok(end?.how === "hit" || end?.how === "nudged", end?.how);
    if (end.how === "hit") assert.ok(b.economy.ledger.herd > 0 && b.economy.ledger.herd <= HAZARDS.herd.fineCap);
  });

  it("the snapshot carries the weather and the incident on the wire", () => {
    const sim = rolling();
    sim.devHazard("herd");
    const buf = new Uint8Array(192);
    const n = encodeSnap(buf, sim.snapshot(), [null, null, null]);
    const out: any = newSnap();
    assert.ok(decodeSnap(buf.slice(0, n), out));
    assert.strictEqual(out.hz.id, sim.hz.id);
    assert.strictEqual(out.hz.k, 3);
    assert.strictEqual(out.hz.w, sim.hz.weather);
  });

  it("a crew meets events only through commands: whistling at a herd and shooting a bundle counter them, the books stay >= $0", () => {
    let countered = 0;
    let ended = 0;
    for (let seed = 1; seed <= 10; seed++) {
      const sim = createCrewSim({ routeId: 2, rand: mulberry(seed) });
      for (let i = 0; i < 3; i++) sim.setSeat(i, "on");
      sim.train.speed = 14;
      sim.station.s0 = sim.train.s + 3000; // a long open line
      sim.step(DT);
      for (const kind of ["herd", "dynamite", "uncoupler"]) {
        if (!sim.devHazard(kind)) continue;
        for (let n = 0; n < 30 * 90; n++) {
          sim.train.speed = 14;
          sim.step(DT);
          if (n === 30 * 4) {
            if (kind === "herd") (sim.command(0, { c: "whistle", on: true }), sim.command(0, { c: "whistle", on: false }));
            else sim.command(1, { c: "counter", id: sim.hz.id, how: kind === "dynamite" ? "bundle" : "shot" });
          }
          const evs = sim.drainEvents();
          if (evs.some((e: any) => e.k === "hazEnd")) {
            ended++;
            if (evs.some((e: any) => e.k === "hazEnd" && (e.how === "saved" || e.how === "scattered" || e.how === "braked"))) countered++;
            break;
          }
        }
        for (let n = 0; n < 30 * (HAZARDS.quiet + 2); n++) (sim.train.speed = 14), sim.step(DT), sim.drainEvents();
      }
      assert.ok(sim.economy.cash >= 0);
    }
    assert.ok(ended > 0, "the incidents end");
    assert.ok(countered > 0, "a crew that acts in time counters some");
  });
});
