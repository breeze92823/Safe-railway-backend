import assert from "assert";

import { BOSS, CREW_SIZE, ECONOMY, createCrewSim } from "../src/shared/crewSim.js";

// No AI crew: an empty seat stays empty. The danger and the pay follow the players riding (CREW_SIZE), an empty cab holds
// (BOILER.hold), and when nobody aboard is connected the train slows to a stop and waits.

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
const R1 = ECONOMY.routes[0];

describe("crew size (no AI crew)", () => {
  it("the float, fares and bounties follow the crew; solo starts with the bigger float", () => {
    const fares = [0, 0, 0, 0];
    const bounty = [0, 0, 0, 0];
    for (const n of [1, 2, 3]) {
      const sim: any = createCrewSim({ routeId: 1, rand: mulberry(n) });
      for (let i = 0; i < n; i++) sim.setSeat(i, "on");
      assert.strictEqual(sim.crewSize, n);
      assert.strictEqual(sim.economy.cash, Math.round(R1.float * (n === 1 ? CREW_SIZE.solo.float : 1)), `float for ${n}`);
      fares[n] = sim.economy.fare(1);
      bounty[n] = sim.economy.bounty(0, 0);
    }
    assert.strictEqual(fares[1], R1.fare);
    assert.strictEqual(fares[3], Math.round(R1.fare * CREW_SIZE.pot[3]));
    assert.strictEqual(bounty[2], Math.round(R1.bountyTiers[0] * CREW_SIZE.bounty[2]));
    // a group's pot per head is above solo's (the crew bonus), never below
    for (const n of [2, 3]) assert.ok(CREW_SIZE.pot[n] / n > 1 && CREW_SIZE.bounty[n] >= 1);
  });

  it("attacks and the gang boss scale with the crew", () => {
    for (const n of [1, 2, 3]) {
      const sim: any = createCrewSim({ routeId: 5, rand: mulberry(3), noHazards: true });
      for (let i = 0; i < n; i++) sim.setSeat(i, "on");
      sim.train.speed = 13;
      for (let k = 0; k < 20; k++) {
        sim.devAttack(undefined);
        const a = sim.attack.active;
        const [lo, hi] = CREW_SIZE.riders[n];
        assert.ok(a.riders >= lo && a.riders <= hi, `crew ${n}: ${a.riders} riders`);
        sim.attack.active = null;
      }
      sim.drainEvents();
      sim.devBoss();
      const boss = sim.drainEvents().find((e: any) => e.k === "boss");
      assert.strictEqual(boss.hp, Math.max(4, Math.round(BOSS.hp[5] * CREW_SIZE.bossHp[n])));
      assert.ok(boss.escorts <= CREW_SIZE.riders[n][1]);
    }
  });

  it("a leaver forfeits: the payout splits between the seats still held", () => {
    const sim: any = createCrewSim({ routeId: 1, rand: mulberry(5) });
    sim.setSeat(0, "on");
    sim.setSeat(1, "on");
    sim.setSeat(1, "off");
    sim.devFinish(9, 200);
    for (let n = 0; n < 10; n++) sim.step(DT);
    const ids = sim.run.result.players.map((p: any) => p.id);
    assert.deepStrictEqual(ids, [0]);
    assert.strictEqual(sim.run.result.players[0].total, sim.run.result.net);
  });

  it("nobody connected: the train slows to a stop, no attack starts, no tow; back aboard, the levers are theirs", () => {
    const sim: any = createCrewSim({ routeId: 2, rand: mulberry(7), noHazards: true });
    sim.setSeat(0, "on");
    sim.station.s0 = sim.train.s + 5000;
    sim.engine.sim.throttleTarget = 0.6;
    sim.engine.sim.brakeTarget = 0;
    sim.train.speed = 14;
    sim.run.departed = true;
    sim.setSeat(0, "held");
    assert.ok(sim.unmanned);
    const ev: any[] = [];
    for (let n = 0; n < 30 * 120; n++) {
      sim.step(DT);
      ev.push(...sim.drainEvents());
    }
    assert.ok(Math.abs(sim.train.speed) < 0.1, `stopped (speed ${sim.train.speed})`);
    assert.ok(!ev.some((e) => e.k === "attack" || e.k === "tow"), "no attack and no tow while nobody is here");
    sim.setSeat(0, "on");
    assert.ok(!sim.unmanned);
    assert.ok(sim.command(0, { c: "brake", v: 0 }) && sim.command(0, { c: "throttle", v: 0.5 }));
    for (let n = 0; n < 30 * 10; n++) sim.step(DT);
    assert.ok(sim.train.speed > 1, "it pulls away again");
  });

  it("a duo with one player dropped keeps rolling (their job sits empty)", () => {
    const sim: any = createCrewSim({ routeId: 2, rand: mulberry(9), noHazards: true });
    sim.setSeat(0, "on");
    sim.setSeat(1, "on");
    sim.station.s0 = sim.train.s + 5000;
    sim.engine.sim.throttleTarget = 0.5;
    sim.engine.sim.brakeTarget = 0;
    sim.train.speed = 14;
    sim.setSeat(0, "held");
    assert.ok(!sim.unmanned);
    for (let n = 0; n < 30 * 20; n++) sim.step(DT);
    assert.ok(sim.train.speed > 8, "still under way");
    assert.strictEqual(sim.crewSize, 2, "a held seat still counts as crew");
  });

  it("an empty cab holds: a full fire never bursts the boiler; a manned cab is the player's own business", () => {
    for (const manned of [false, true]) {
      const sim: any = createCrewSim({ routeId: 2, rand: mulberry(11), noHazards: true });
      sim.setSeat(0, "on");
      sim.noteGround(0, false, manned ? 0 : 2);
      Object.assign(sim.engine.sim, { pressure: 0.7, fire: 1, heat: 1, throttleTarget: 0.3, throttle: 0.3, brakeTarget: 0, brake: 0, brakeForce: 0 });
      sim.station.s0 = sim.train.s + 5000;
      sim.train.speed = 13;
      let burst = false;
      for (let n = 0; n < 30 * 60; n++) {
        sim.step(DT);
        if (sim.engine.sim.burst) burst = true;
      }
      if (manned) assert.ok(burst, "nobody tending a full fire from the cab: it bursts");
      else assert.ok(!burst, "an empty cab holds under the red");
    }
  });
});
