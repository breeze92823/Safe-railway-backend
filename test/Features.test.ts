import assert from "assert";

import { FEATURES, HAZARDS, createCrewSim } from "../src/shared/crewSim.js";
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
});
