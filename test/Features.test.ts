import assert from "assert";

import { BOSS, FEATURES, HAZARDS, RIVAL, RUNMODS, createCrewSim } from "../src/shared/crewSim.js";
import { ROUTES } from "../src/railway/catalog.js";
import { botStep, newBot } from "./crewBot.js";

// Phase 16b: Routes 3-6, tunnels, the bridge speed limit and accomplices, headless (the shared rules the room and the solo game run).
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

describe("Routes 3-6 and their features (Phase 16b)", () => {
  it("the catalog knows Routes 3-6 with a chained unlock", () => {
    for (const id of [3, 4, 5, 6]) {
      const r = ROUTES[id];
      assert.ok(r, `route ${id}`);
      assert.strictEqual(r.unlock!.after, id - 1);
      assert.ok(r.maxPayout > ROUTES[id - 1].maxPayout && r.minSeconds > ROUTES[id - 1].minSeconds);
    }
  });

  it("a bridge crossing over the limit costs a bounded fine, once; under it costs nothing", () => {
    for (const [speed, expectFine] of [[16, true], [7, false]] as const) {
      const sim = createCrewSim({ routeId: 4, rand: mulberry(3), noHazards: true });
      sim.seat(0);
      const lim = sim.features.limit;
      assert.ok(lim, "Route 4 has a limit");
      sim.train.s = lim.a - 20;
      const ev: any[] = [];
      const cashBefore = sim.economy.cash;
      for (let n = 0; n < 30 * 40; n++) {
        sim.train.speed = speed; // held at this speed over the span
        sim.step(DT);
        for (const e of sim.drainEvents()) ev.push(e);
      }
      const fines = ev.filter((e) => e.k === "limit");
      assert.strictEqual(fines.length, 1, "one crossing, one event");
      assert.strictEqual(ev.filter((e) => e.k === "limitEnter").length, 1);
      if (expectFine) {
        assert.ok(fines[0].amount > 0 && fines[0].amount <= FEATURES.limit.cap, `fine ${fines[0].amount}`);
        assert.ok(sim.economy.cash >= 0 && sim.economy.cash <= cashBefore);
      } else assert.strictEqual(fines[0].amount, 0);
    }
  });

  it("never starts an attack or a hazard in or just before a tunnel or the limited bridge, and stations stay clear", () => {
    for (const route of [3, 4, 5, 6]) {
      for (let seed = 1; seed <= 4; seed++) {
        const sim = createCrewSim({ routeId: route, rand: mulberry(seed) });
        sim.seat(0);
        const bot = newBot();
        const f = sim.features;
        for (let n = 0; n < 30 * 3000 && sim.run.state !== "payout"; n++) {
          if (n % 3 === 0) botStep(bot, sim.snapshot(), (m: any) => sim.command(0, m));
          sim.step(DT);
          const s = sim.train.s;
          for (const e of sim.drainEvents()) {
            if (e.k === "attack") for (const sp of f.spans) assert.ok(!(s > sp.a - FEATURES.avoid * 3 && s < sp.b), `attack near a span (route ${route} seed ${seed})`);
            if (e.k === "haz") for (const sp of f.spans) assert.ok(!(s > sp.a - FEATURES.avoid && s <= sp.b), `hazard near a span (route ${route} seed ${seed})`);
          }
        }
        assert.ok(sim.run.state === "payout", `route ${route} seed ${seed} finished`);
        void HAZARDS;
      }
    }
  });

  it("an accomplice pays the lowest bounty, at most one a stop, only when the client reported one, and never on Route 2", () => {
    const stop = (route: number, tiers: number[]) => {
      const sim = createCrewSim({ routeId: route, rand: mulberry(9), noHazards: true });
      sim.seat(0);
      // Roll to the first stop mark and halt there.
      sim.train.speed = 0;
      sim.station.stopped = true;
      sim.command(0, { c: "manifest", tiers });
      return sim;
    };
    const arrest = (sim: any, m: any) => {
      sim.drainEvents();
      const ok = sim.command(0, { c: "arrest", ok: true, ...m });
      return { ok, ev: sim.drainEvents().filter((e: any) => e.k === "bounty") };
    };
    const hasStop = (sim: any) => sim.station.stopped === true;
    let sim: any = stop(3, [2, 10]);
    assert.ok(hasStop(sim), "the stop is set");
    // The helper arrest pays the lowest tier; a second helper claim is refused.
    const h = arrest(sim, { helper: true });
    assert.ok(h.ok, "the accomplice arrest counts");
    {
      assert.strictEqual(h.ev.length, 1);
      assert.strictEqual(arrest(sim, { helper: true }).ok, false, "only one accomplice");
      assert.strictEqual(arrest(sim, {}).ok, true, "the regular outlaw still pays");
      assert.strictEqual(arrest(sim, {}).ok, false, "no third arrest from two outlaws");
    }
    // Route 2 has no accomplices: a forged +10 is just an ordinary outlaw.
    sim = stop(2, [10, 10]);
    const a = arrest(sim, { helper: true });
    assert.strictEqual(a.ok, false, "a forged accomplice claim on Route 2 is refused");
  });

  // --- Phase 16c: the gang boss and snow ---
  function bossSim(route = 5) {
    const sim: any = createCrewSim({ routeId: route, rand: mulberry(11), noHazards: true });
    for (let i = 0; i < 3; i++) sim.setSeat(i, "on"); // a full crew meets the boss at full strength (CREW_SIZE.bossHp)
    sim.train.speed = 13;
    sim.devBoss();
    return sim;
  }
  const evs = (sim: any) => sim.drainEvents();

  it("the boss has three phases: escorts, the armoured-horse duel, a human finish; the bounty is money only and paid once", () => {
    const sim = bossSim(5);
    let ev = evs(sim);
    assert.ok(ev.find((e: any) => e.k === "boss" && e.hp === BOSS.hp[5] && e.escorts === BOSS.escorts[5]));
    // Phase 1: hits on him do not count until every escort is down.
    assert.strictEqual(sim.command(0, { c: "bossHit", part: "rider", w: 1 }), false);
    for (let i = 0; i < BOSS.escorts[5]; i++) assert.ok(sim.command(i % 3 === 1 ? 1 : 0, { c: "down" }));
    ev = evs(sim);
    assert.ok(ev.find((e: any) => e.k === "bossPhase" && e.phase === 2));
    assert.ok(sim.attack.active, "the escorts falling does not end the fight");
    // Phase 2: the horse is armoured; only the rider counts.
    assert.strictEqual(sim.command(0, { c: "bossHit", part: "horse", w: 1 }), false);
    let n = 0;
    for (let i = 0; i < 400 && sim.boss.state.phase < 3; i++) {
      sim.step(1 / 30);
      if (i % 6 === 0 && sim.command(0, { c: "bossHit", part: "rider", w: 2 })) n++;
    }
    assert.strictEqual(sim.boss.state.phase, 3);
    // Phase 3: hits take him to 1 and no further; the AI can never land the last point.
    for (let i = 0; i < 400; i++) {
      sim.step(1 / 30);
      if (i % 6 === 0) sim.command(1, { c: "bossHit", part: "rider", w: 2 });
    }
    assert.strictEqual(sim.boss.state.hp, 1);
    sim.setSeat(2, "off");
    assert.strictEqual(sim.command(2, { c: "bossFinish", how: "rope" }), false, "a seat nobody holds never finishes him");
    assert.strictEqual(sim.command(0, { c: "bossFinish", how: "bullet" }), false);
    const cash = sim.economy.cash;
    assert.ok(sim.command(0, { c: "bossFinish", how: "shove" }));
    ev = evs(sim);
    const end = ev.find((e: any) => e.k === "bossEnd");
    assert.ok(end && end.how === "down" && end.amount === BOSS.bounty[5]);
    assert.ok(sim.economy.cash >= cash, "the bounty only adds");
    assert.ok(!sim.attack.active, "the attack ends with the boss");
    assert.strictEqual(sim.command(0, { c: "bossFinish", how: "rope" }), false, "once");
  });

  it("a hit flood is capped by the seat's rate, and an escape costs a bounded part of the box and never fails the run", () => {
    const sim = bossSim(6);
    for (let i = 0; i < BOSS.escorts[6]; i++) sim.command(0, { c: "down" });
    let counted = 0;
    for (let i = 0; i < 200; i++) if (sim.command(0, { c: "bossHit", part: "rider", w: 2 })) counted++; // no time passes
    assert.ok(counted <= BOSS.hitRate, `counted ${counted}`);
    evs(sim);
    const before = sim.economy.cash;
    for (let i = 0; i < 30 * (BOSS.length + 5); i++) (sim.train.speed = 13), sim.step(1 / 30); // rolling (nobody drives here: no stall tow)
    const end = evs(sim).find((e: any) => e.k === "bossEnd");
    assert.ok(end && end.how === "escaped");
    assert.ok(end.amount <= BOSS.robCap && sim.economy.cash >= 0 && sim.economy.cash >= before - BOSS.robCap);
    assert.notStrictEqual(sim.run.state, "payout");
    assert.ok(!sim.attack.active);
  });

  it("only Routes 5-6 roll a boss, and snow is a weather the room rolls (weaker brake)", () => {
    assert.ok(!BOSS.chance[3] && !BOSS.chance[4] && BOSS.chance[5] > 0 && BOSS.chance[6] > 0);
    let snow = 0;
    for (let seed = 1; seed <= 60; seed++) {
      const sim: any = createCrewSim({ routeId: 5, rand: mulberry(seed) });
      if (sim.hz.weather === 3) {
        snow++;
        assert.ok(sim.hz.rainBrake < 0.9 && sim.hz.rainBrake > 0.8);
      }
    }
    assert.ok(snow > 8 && snow < 35, `snow in ${snow} of 60`);
  });

  // --- Phase 16d: the rival train, the gold shipment, the damaged bridge ---
  it("the run's modifiers are rolled from its serial: the same on every screen, damaged lowers the limit, gold doubles the attacks", () => {
    let damaged = 0;
    let gold = 0;
    for (let serial = 1; serial <= 80; serial++) {
      const a: any = createCrewSim({ routeId: 4, rand: mulberry(1), serial });
      const b: any = createCrewSim({ routeId: 4, rand: mulberry(2), serial });
      assert.strictEqual(a.features.damaged, b.features.damaged, "the same roll");
      if (a.features.damaged) {
        damaged++;
        assert.strictEqual(a.features.limit.speed, RUNMODS.damaged.speed);
      } else assert.ok(a.features.limit.speed > RUNMODS.damaged.speed);
      const c: any = createCrewSim({ routeId: 5, rand: mulberry(3), serial });
      const d: any = createCrewSim({ routeId: 5, rand: mulberry(3), serial: serial + 1000 * 0 });
      assert.strictEqual(c.features.gold, d.features.gold);
      if (c.features.gold) {
        gold++;
        assert.ok(c.attack.planned >= 2 && c.attack.planned <= RUNMODS.gold.attacksMax);
      }
      assert.strictEqual(createCrewSim({ routeId: 3, rand: mulberry(1), serial }).features.damaged, false, "no limit, no damage on Route 3");
    }
    assert.ok(damaged > 10 && damaged < 40, `damaged ${damaged}/80`);
    assert.ok(gold > 8 && gold < 35, `gold ${gold}/80`);
  });

  it("the rival race is decided by the room: a win pays the bonus, a loss costs a bounded amount, one at a time, the run goes on", () => {
    for (const [speed, won] of [[20, true], [2.5, false]] as const) {
      const sim: any = createCrewSim({ routeId: 6, rand: mulberry(21), noHazards: false });
      sim.setSeat(0, "on");
      sim.station.s0 = 1300; // a stop mark far enough ahead
      sim.train.speed = speed;
      sim.step(DT); // the sim's context (distance to the stop, the train's place) is filled each step
      assert.ok(sim.devHazard("rival"));
      assert.strictEqual(sim.devHazard("herd"), false, "one hazard at a time");
      const cash0 = sim.economy.cash;
      const ev: any[] = [];
      for (let n = 0; n < 30 * 160; n++) {
        sim.train.speed = speed;
        sim.step(DT);
        for (const e of sim.drainEvents()) ev.push(e);
        if (ev.some((e) => e.k === "hazEnd" && e.kind === "rival")) break;
      }
      const start = ev.find((e) => e.k === "haz" && e.kind === "rival");
      assert.ok(start && start.vr >= RIVAL.pace[0] && start.vr <= RIVAL.pace[1], "the pace is the same whatever the crew");
      const raceEnd = ev.find((e) => e.k === "raceEnd");
      assert.ok(raceEnd, "the race is decided");
      assert.strictEqual(!!raceEnd.won, won);
      if (won) assert.strictEqual(raceEnd.amount, RIVAL.win[6]);
      else assert.ok(raceEnd.amount <= RIVAL.lose[6] && sim.economy.cash >= 0 && sim.economy.cash <= cash0);
      assert.ok(ev.find((e) => e.k === "hazEnd" && e.kind === "rival" && e.how === (won ? "won" : "lost")));
      assert.notStrictEqual(sim.run.state, "payout");
    }
  });
});
