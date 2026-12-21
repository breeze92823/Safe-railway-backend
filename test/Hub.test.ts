import assert from "assert";
import type { ColyseusTestServer } from "@colyseus/testing";

import type appConfig from "../src/app.config.js";
import { __setVerifierForTest } from "../src/boxity.js";
import { HUB_LAYOUT } from "../src/hub/HubRoom.js";
import { HUB, SlotBoard } from "../src/hub/slots.js";
import { __setRailwayForTest, applyOps } from "../src/railway/store.js";
import { testServer } from "./server.js";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("hub slots (rules)", () => {
  it("free -> choosing -> open -> departing -> cooldown -> free, with the waits", () => {
    const b = new SlotBoard();
    assert.strictEqual(b.step(0, "a", 0), "ok");
    assert.strictEqual(b.slots[0].state, "choosing");
    assert.strictEqual(b.step(0, "b", 10), "busy", "nobody joins while the leader is choosing");
    assert.ok(b.choose(0, "a", 2, 1, 1000));
    assert.strictEqual(b.slots[0].state, "open");
    assert.strictEqual(b.slots[0].deadline, 1000 + HUB.teamWaitMs);
    assert.strictEqual(b.step(0, "b", 2000), "ok");
    assert.strictEqual(b.step(0, "c", 2100), "full", "a duo has two seats");
    assert.strictEqual(b.slots[0].deadline, 2000 + HUB.fullWaitMs, "a full crew leaves after the short wait");
    assert.deepStrictEqual(b.tick(2000 + HUB.fullWaitMs - 1), []);
    const dep = b.tick(2000 + HUB.fullWaitMs);
    assert.deepStrictEqual(dep, [{ slot: 0, members: ["a", "b"], size: 2, route: 1 }]);
    assert.strictEqual(b.slots[0].state, "departing");
    const t = 2000 + HUB.fullWaitMs;
    b.tick(t + HUB.departMs);
    assert.strictEqual(b.slots[0].state, "cooldown");
    b.tick(t + HUB.departMs + HUB.cooldownMs);
    assert.strictEqual(b.slots[0].state, "free", "the slot is released for the next crew");
  });

  it("the picker times out, solo leaves fast, an empty slot frees, the leader passes on", () => {
    const b = new SlotBoard();
    b.step(1, "a", 0);
    b.tick(HUB.pickMs);
    assert.strictEqual(b.slots[1].state, "free");
    b.step(1, "a", 0);
    b.choose(1, "a", 1, 2, 0);
    assert.strictEqual(b.slots[1].deadline, HUB.soloWaitMs);
    b.step(2, "a", 100); // stepping onto another slot leaves the first
    assert.strictEqual(b.slots[1].state, "free");
    b.choose(2, "a", 3, 1, 100);
    b.step(2, "b", 200);
    b.step(2, "c", 300);
    assert.strictEqual(b.slots[2].deadline, 300 + HUB.fullWaitMs);
    b.leave("a", 400);
    assert.strictEqual(b.slots[2].leader, "b", "the next player leads");
    assert.ok(b.slots[2].deadline >= 400 + HUB.fullWaitMs && b.slots[2].deadline <= 100 + HUB.teamWaitMs, "no longer full: the countdown runs on");
    b.leave("b", 500);
    b.leave("c", 600);
    assert.strictEqual(b.slots[2].state, "free");
  });

  it("START NOW waits ten seconds, only for the leader", () => {
    const b = new SlotBoard();
    b.step(3, "a", 0);
    b.choose(3, "a", 3, 1, 0);
    b.step(3, "b", 1);
    assert.ok(!b.startNow(3, "a", 5000));
    assert.ok(!b.startNow(3, "b", HUB.startNowAfterMs + 1));
    assert.ok(b.startNow(3, "a", HUB.startNowAfterMs));
    assert.strictEqual(b.slots[3].deadline, HUB.startNowAfterMs + HUB.startNowLeadMs);
  });
});

describe("hub room", function () {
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
    const got: any = { welcome: null, slots: null, go: null, no: [], roster: null, pos: null };
    c.onMessage("welcome", (m: any) => (got.welcome = m));
    c.onMessage("slots", (m: any) => (got.slots = m));
    c.onMessage("go", (m: any) => (got.go = m));
    c.onMessage("no", (m: any) => got.no.push(m));
    c.onMessage("roster", (m: any) => (got.roster = m));
    c.onMessage("p", (m: any) => (got.pos = m));
    c.onMessage("em", () => {});
    c.onMessage("whistle", () => {});
    return { c, got };
  };
  const walkTo = async (c: any, x: number, z: number) => {
    for (let i = 0; i < 40; i++) {
      c.send("m", [x, z, 0, 0, 1]);
      await sleep(30);
    }
  };
  const finishLesson = (who: string) => applyOps(who, [{ id: `skip-${who}`, kind: "skip" }]);

  it("two players make a duo on a platform, the crew room is made with the chosen route, a stranger is bumped off a full slot", async () => {
    await finishLesson("ann");
    await finishLesson("bob");
    await finishLesson("cy");
    const room: any = await colyseus.createRoom("hub", {});
    const a = await join(room, "ann");
    const b = await join(room, "bob");
    const c = await join(room, "cy");
    assert.strictEqual(a.got.welcome.layout.platforms.length, 4);
    const P = HUB_LAYOUT.platforms;
    await walkTo(a.c, P[1].x, P[1].z);
    await sleep(400);
    assert.strictEqual(a.got.slots[1].s, "choosing");
    a.c.send("choose", { slot: 1, size: 2, route: 1 });
    await sleep(300);
    assert.strictEqual(a.got.slots[1].s, "open");
    await walkTo(b.c, P[1].x, P[1].z);
    await sleep(400);
    assert.deepStrictEqual(a.got.slots[1].m.length, 2);
    await walkTo(c.c, P[1].x, P[1].z);
    await sleep(400);
    assert.ok(c.got.no.some((n: any) => n.why === "full"));
    // Both players go to the same crew room, and the room exists.
    const t0 = Date.now();
    while (!a.got.go && Date.now() - t0 < 12000) await sleep(100);
    assert.ok(a.got.go && b.got.go, "both got the hand-off");
    assert.strictEqual(a.got.go.mode, "crew");
    assert.strictEqual(a.got.go.roomId, b.got.go.roomId);
    assert.deepStrictEqual([a.got.go.order, b.got.go.order].sort(), [0, 1]);
    assert.ok(!c.got.go, "the stranger stays in the hub");
    // The first member makes the crew room with the hub's id; a second create with that id lands in the SAME room.
    const id = a.got.go.roomId;
    const r1 = await colyseus.sdk.create("crew", { token: "tok-ann", crew: id, route: 5 });
    const r2 = await colyseus.sdk.create("crew", { token: "tok-bob", crew: id });
    assert.strictEqual(r1.roomId, id);
    assert.strictEqual(r2.roomId, id, "both members in one room");
    const crew: any = colyseus.getRoomById(id);
    await sleep(300);
    assert.strictEqual(crew.sim.route.id, 1, "the hub's route, not the client's wish");
    await r1.leave();
    await r2.leave();
  });

  it("a solo slot hands over to the solo game; a player in the lesson can now make a crew", async () => {
    await finishLesson("dee");
    const room: any = await colyseus.createRoom("hub", {});
    const d = await join(room, "dee");
    const e = await join(room, "eve"); // eve is still in Old Gus's lesson
    const P = HUB_LAYOUT.platforms;
    await walkTo(d.c, P[0].x, P[0].z);
    await sleep(400);
    d.c.send("choose", { slot: 0, size: 1, route: 1 });
    await walkTo(e.c, P[3].x, P[3].z);
    await sleep(400);
    e.c.send("choose", { slot: 3, size: 2, route: 1 });
    await sleep(300);
    assert.ok(!e.got.no.some((n: any) => n.why === "lesson"));
    const t0 = Date.now();
    while (!d.got.go && Date.now() - t0 < 12000) await sleep(100);
    assert.strictEqual(d.got.go.mode, "solo");
  });

  it("a position is clamped to the plaza and to a walking speed", async () => {
    const room: any = await colyseus.createRoom("hub", {});
    const f = await join(room, "fay");
    f.c.send("m", [9999, 9999, 0, 0, 1]);
    await sleep(200);
    const p = [...room.who.values()][0];
    assert.ok(Math.abs(p.x) <= HUB_LAYOUT.bounds.x && p.z <= HUB_LAYOUT.bounds.zMax);
    assert.ok(Math.hypot(p.x - HUB_LAYOUT.spawn.x, p.z - HUB_LAYOUT.spawn.z) < 30, "it did not teleport");
  });
});
