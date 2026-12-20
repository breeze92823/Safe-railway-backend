import { Client, CloseCode, Room, ServerError } from "colyseus";

import { devAuthAllowed, verifyToken } from "../boxity.js";
import { ITEM } from "../railway/catalog.js";
import { owns, paidOf } from "../railway/progress.js";
import { loadSave, applyOps } from "../railway/store.js";
import { AI, createAiBody, createCrewAi, createCrewSim, decodePoseBytes, encodeSnap, routeById, writePose } from "../shared/crewSim.js";
import { HOLD_MS, Seats } from "./seats.js";

// One crew run on one SERVER-AUTHORITATIVE train (Phase 13b). The room owns the engine sim, the
// train's motion, the station stops, the run and its books (shared/crewSim.js = the browser's own
// rules, bundled). Clients send small validated commands (`cmd`) and draw the snapshots (`snap`,
// 10/s); nobody can send a price, a tally, a position of the train or a payout. When the run
// ends the ROOM pays each seat's share into that account's save (`run:<room>:<serial>:<seat>`).
//
// 13b scope: one train, seats by verified account, reconnect by account, payout, a stub crowd
// (counts, no passenger manifest yet), no avatars/poses yet (13c), shared-job claims (13d).

const TICK = 1 / 30; // s, the sim step
const SNAP_MS = 100;
const CMD_RATE = 40; // commands per second per seat (token bucket)
const CMD_BURST = 60;
const EMPTY_CLOSE_MS = 60_000; // nobody connected this long: the run is gone

interface Join {
  token?: string;
  dev?: string; // local development only (see devAuthAllowed)
  name?: string;
  route?: number;
  timeScale?: number; // dev only: run the sim faster (tests)
  ai?: boolean; // dev only: false = no AI crew in this room (tests of the plain rules)
  aiLevel?: string; // dev only
}

// How a seat is played (Phase 14): a connected player, a dropped player's stand-in, an empty seat, or a seat a player has
// claimed but not boarded yet (the AI carries on until the first pose that is aboard).
type Mode = "human" | "standin" | "ai" | "handoff";

export class CrewRoom extends Room {
  maxClients = 3;
  seats = new Seats();
  // sessionId -> command bucket
  private bucket = new Map<string, { tokens: number; at: number }>();
  sim: ReturnType<typeof createCrewSim> | null = null;
  private starting: Promise<void> | null = null;
  private timeScale = 1;
  private acc = 0;
  private paid = new Set<number>(); // run numbers already paid
  private runNo = 1; // this room's run counter (the sim's own serial restarts with each sim)
  private poses: (Uint8Array | null)[] = [null, null, null]; // each seat's latest avatar pose (raw wire bytes)
  private profiles: ({ avatar: string; gun: string; coat: string } | null)[] = [null, null, null];
  private poseBucket = new Map<string, { tokens: number; at: number }>();
  private buf = new Uint8Array(192);
  private emptySince = 0;
  // AI crew (Phase 14): the brain thinks 4x a second inside the sim tick and acts only through sim.command; its bodies are
  // car-space walkers whose poses ride the snapshot's pose slots (the same bytes a human's avatar uses).
  private ai: any = null;
  private bodies: any[] = [];
  private modes: Mode[] = ["ai", "ai", "ai"];
  private aiOn = true;
  private aiLevel = AI.level as string;
  private humanProfiles: ({ avatar: string; gun: string; coat: string } | null)[] = [null, null, null];
  private aiPose = { flags: 0, car: 0, x: 0, y: 0, z: 0, yaw: 0, speed: 0 };
  private aiView = new DataView(new ArrayBuffer(16));
  lastPayout: Record<number, { ok: boolean; delta?: number; reason?: string }> = {};

  messages = {
    // A command from this seat: { c: 'throttle' | 'brake' | 'door' | 'valve' | 'whistle' | 'shovel' | 'hammer' | 'buyCoal' | 'loan', ... }.
    cmd: (client: Client, msg: unknown) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0 || !this.sim || !this.take(client.sessionId)) return;
      const ok = this.sim.command(seat, msg as any);
      if (!ok) client.send("no", { c: (msg as any)?.c, by: this.sim.lastDenied });
    },
    // The seat's own avatar pose, ~10/s: binary (shared/wire.js POSE). Bounded here, relayed in every snapshot.
    pose: (client: Client, bytes: unknown) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0 || !(bytes instanceof Uint8Array) || bytes.length > 16) return;
      const now = Date.now();
      const b = this.poseBucket.get(client.sessionId) ?? { tokens: 30, at: now };
      b.tokens = Math.min(30, b.tokens + ((now - b.at) / 1000) * 20);
      b.at = now;
      this.poseBucket.set(client.sessionId, b);
      if (b.tokens < 1) return;
      b.tokens -= 1;
      const clean = decodePoseBytes(bytes, this.sim?.maxCar ?? 5);
      if (clean) {
        if (this.modes[seat] === "handoff" && (clean[0] & 16) === 0) this.setMode(seat, "human"); // boarded: the AI steps aside
        if (this.modes[seat] !== "human") return; // the AI still plays this seat
        this.poses[seat] = clean;
        this.sim?.noteGround(seat, (clean[0] & 16) !== 0);
      }
    },
    // Who I look like (the Bloxity look JSON, bounded) and what I carry: relayed to the others, never parsed here.
    profile: (client: Client, msg: any) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0) return;
      const str = (v: unknown, n: number) => (typeof v === "string" && v.length <= n ? v : "");
      this.humanProfiles[seat] = { avatar: str(msg?.avatar, 3000), gun: str(msg?.gun, 24), coat: str(msg?.coat, 24) };
      this.broadcast("profiles", this.profilesOut());
    },
    // Local development / tests only: bandits now.
    devAttack: (client: Client, msg: { riders?: number }) => {
      if (!devAuthAllowed() || this.seats.seatOf(client.sessionId) < 0) return;
      this.sim?.devAttack(Math.max(1, Math.min(6, Number(msg?.riders) || 3)));
    },
    // Local development / tests only: a special bandit or event now (uncoupler | dynamite | herd | sand).
    devHazard: (client: Client, msg: { kind?: string }) => {
      if (!devAuthAllowed() || this.seats.seatOf(client.sessionId) < 0) return;
      this.sim?.devHazard(String(msg?.kind ?? ""));
    },
    // Local development / tests only: end the run now (the books as they stand).
    devFinish: (client: Client, msg: { aboard?: number; seconds?: number }) => {
      if (!devAuthAllowed() || this.seats.seatOf(client.sessionId) < 0) return;
      this.sim?.devFinish(Number(msg?.aboard) || 10, Number(msg?.seconds) || 0);
    },
    // Chip in toward a train upgrade of the seat `to` (default: the first seat). The room moves the money:
    // the contributor's wallet pays, the owner's train records it under the contributor. A client never sends either half.
    chipin: async (client: Client, msg: { item?: unknown; to?: unknown; amount?: unknown }) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0) return;
      client.send("chipped", await this.chipIn(seat, String(msg?.item ?? ""), Number(msg?.to ?? 0), Number(msg?.amount)));
    },
    ping: (client: Client, msg: { t?: unknown }) => {
      client.send("pong", { t: typeof msg?.t === "number" ? msg.t : 0, ts: Date.now() });
    },
    // After the payout: another run on the same route (any seat may ask).
    again: (client: Client) => {
      if (this.seats.seatOf(client.sessionId) < 0 || !this.sim || this.sim.run.state !== "payout") return;
      void this.unionUpgrades().then(() => this.sim && this.sim.run.state === "payout" && this.newRun(this.sim.route.id));
    },
  };

  private take(sessionId: string): boolean {
    const now = Date.now();
    const b = this.bucket.get(sessionId) ?? { tokens: CMD_BURST, at: now };
    b.tokens = Math.min(CMD_BURST, b.tokens + ((now - b.at) / 1000) * CMD_RATE);
    b.at = now;
    this.bucket.set(sessionId, b);
    if (b.tokens < 1) return false;
    b.tokens -= 1;
    return true;
  }

  // Identity is the Bloxity token only (src/boxity.ts); `dev` stands in for it outside production.
  async onAuth(_client: Client, options: Join) {
    let id = "";
    let name = "";
    const user = await verifyToken(options?.token);
    if (user) (id = user.id), (name = user.username);
    else if (devAuthAllowed() && typeof options?.dev === "string" && options.dev && !/^(g-|guest-)/.test(options.dev)) (id = options.dev.slice(0, 128)), (name = options.dev);
    if (!id) throw new ServerError(401, "sign in to join a crew");
    return { id, name: String(options?.name || name || "Player").slice(0, 32) };
  }

  async onJoin(client: Client, options: Join, auth: { id: string; name: string }) {
    const { seat, rejoined } = this.seats.claim(auth.id, auth.name, client.sessionId, Date.now());
    if (seat < 0) throw new ServerError(4000, "the crew is full");
    this.emptySince = 0;
    if (rejoined) this.dropStale(auth.id, client.sessionId);
    if (!this.sim) {
      // The first player makes the train: their save decides the route and the upgrades.
      this.starting ??= this.makeSim(auth.id, options);
      await this.starting;
    }
    // A friend taking an AI seat: the AI carries on until they board (its points go to the pool, nobody inherits them); a player
    // coming back to their held seat takes it at once. A room without AI seats the human directly.
    this.setMode(seat, this.modes[seat] === "ai" && this.aiOn && this.sim!.time > 0.5 ? "handoff" : "human");
    if (this.sim!.jobOf(seat) === 0 && this.firstHuman(seat)) this.sim!.command(seat, { c: "job", j: 1 }); // the first player starts as the engineer
    client.send("welcome", { seat, rejoined, roster: this.rosterOut(), snap: this.sim!.snapshot(), hold: HOLD_MS / 1000, profiles: this.profilesOut(), cars: this.sim!.maxCar + 1, route: this.sim!.route.id });
    this.broadcast("roster", this.rosterOut());
  }

  // The same account on a new connection (reload): the old connection loses.
  private dropStale(account: string, keep: string) {
    for (const c of this.clients) {
      if (c.sessionId !== keep && this.seats.accountOf(this.seats.seatOf(c.sessionId)) === account) {
        this.bucket.delete(c.sessionId);
        try {
          c.leave(CloseCode.CONSENTED);
        } catch {
          // already gone
        }
      }
    }
  }

  private async makeSim(account: string, options: Join) {
    const save = await loadSave(account);
    const wanted = Number(options?.route);
    // The hub (src/hub) names the route when it makes the room (server side only); else the first joiner's own pick.
    const route = this.hubRoute ? this.hubRoute : save.routes.unlocked.includes(wanted) ? wanted : save.routes.selected;
    this.routeId = routeById(route).id;
    this.upgrades = { tender: owns(save, "tender"), boiler: owns(save, "boiler"), brake: owns(save, "brake") };
    if (devAuthAllowed() && Number(options?.timeScale) > 1) this.timeScale = Math.min(40, Number(options.timeScale));
    if (devAuthAllowed() && options?.ai === false) this.aiOn = false;
    if (devAuthAllowed() && typeof options?.aiLevel === "string") this.aiLevel = options.aiLevel;
    this.attach(createCrewSim({ routeId: this.routeId, upgrades: this.upgrades }));
  }

  // The sim and its AI crew: every seat starts as an AI seat, then the humans take theirs.
  private attach(sim: any) {
    this.sim = sim;
    this.ai = createCrewAi({ gate: sim, level: this.aiLevel });
    this.bodies = [0, 1, 2].map((i) => createAiBody(i));
    for (let i = 0; i < 3; i++) {
      const r = this.seats.roster()[i];
      this.modes[i] = "ai";
      this.setMode(i, !r ? "ai" : r.on ? "human" : "standin", true);
    }
  }
  private firstHuman(seat: number) {
    return this.modes.every((m, i) => i === seat || m === "ai");
  }
  // One place decides how a seat is played (sim rules, the brain, the body, who is shown).
  private setMode(seat: number, mode: Mode, quiet = false) {
    if (!this.sim) return;
    const was = this.modes[seat];
    if (!this.aiOn && mode === "ai") {
      this.modes[seat] = "ai";
      this.poses[seat] = null;
      return; // no AI crew in this room: an empty seat is just empty
    }
    this.modes[seat] = mode;
    this.sim.setMode(seat, mode);
    const aiRun = mode !== "human";
    this.ai.enable(seat, aiRun);
    const body = this.bodies[seat];
    if (aiRun) {
      if (!body.on) body.show();
    } else {
      body.hide();
      if (was !== "human") this.poses[seat] = null;
    }
    if (!quiet) {
      this.broadcast("roster", this.rosterOut());
      this.broadcast("profiles", this.profilesOut());
    }
  }
  // The roster the clients see: an empty seat holds an AI crew member (a name and a job), a held seat its dropped player.
  private rosterOut() {
    const base = this.seats.roster();
    return base.map((r, i) => {
      const ai = this.aiOn && (this.modes[i] === "ai" || this.modes[i] === "handoff");
      if (ai) return { seat: i, name: AI.personas[i].name, on: 1, ai: 1, job: this.ai?.brain(i)?.job ?? 0 };
      return r ? { ...r, ai: this.modes[i] === "standin" ? 1 : 0, job: this.sim?.jobOf(i) ?? 0 } : null;
    });
  }
  private profilesOut() {
    return [0, 1, 2].map((i) => {
      const ai = this.aiOn && (this.modes[i] === "ai" || this.modes[i] === "handoff" || this.modes[i] === "standin");
      if (ai && this.modes[i] !== "standin") return { avatar: "", gun: "revolver", coat: "", ai: 1, tint: AI.personas[i].tint };
      return this.humanProfiles[i] ?? this.profiles[i];
    });
  }
  private routeId = 1;
  private routeStartS = 0;
  private upgrades = {};

  // The AI's turn inside the sim tick: think (4 Hz inside), then walk the bodies of the seats it plays.
  private tickAi() {
    this.ai.think(TICK);
    for (let i = 0; i < 3; i++) {
      if (this.modes[i] === "human") continue;
      const b = this.ai.brain(i);
      this.bodies[i].update(TICK, b.job, b.act, this.sim.ice); // snow: the AI's roof walk slows like the solo AI's (Phase 17)
    }
  }
  // The AI's poses ride the same pose slots as a human's (10/s): written into the snapshot's raw bytes.
  private aiPoses() {
    for (let i = 0; i < 3; i++) {
      if (this.modes[i] === "human") continue;
      const body = this.bodies[i];
      if (!body.on) {
        this.poses[i] = null;
        continue;
      }
      body.pose(this.aiPose, this.ai.brain(i).act);
      const n = writePose(this.aiView, 0, this.aiPose);
      this.poses[i] = new Uint8Array(this.aiView.buffer.slice(0, n));
    }
  }

  // Test seam (never in production): steps the sim `seconds` ahead at once.
  advance(seconds: number) {
    if (!devAuthAllowed() || !this.sim) return;
    for (let t = 0; t < seconds; t += TICK) {
      this.sim.step(TICK);
      if (this.aiOn) this.tickAi();
    }
  }

  private chipNo = 0;
  // Returns { ok, reason?, paid?, owned? }. Order: pay out of the contributor, record at the owner, refund on failure.
  async chipIn(from: number, item: string, to: number, ask: number) {
    const it = ITEM.get(item);
    const fromAcc = this.seats.accountOf(from);
    const toAcc = this.seats.accountOf(Number.isInteger(to) ? to : -1);
    if (!it?.train || !fromAcc || !toAcc) return { ok: false, reason: "who" };
    if (!(ask > 0)) return { ok: false, reason: "amount" };
    const owner = await loadSave(toAcc);
    const wallet = (await loadSave(fromAcc)).wallet;
    const amount = Math.min(Math.floor(ask), it.price - paidOf(owner, item), wallet);
    if (amount <= 0) return { ok: false, reason: owns(owner, item) ? "done" : "funds" };
    const n = ++this.chipNo;
    const id = `chip:${this.roomId}:${n}`;
    const out = (await applyOps(fromAcc, [{ id: `${id}:out`, kind: "chip_out", item, amount }])).results[0];
    if (!out.ok) return { ok: false, reason: out.reason };
    const inn = (await applyOps(toAcc, [{ id: `${id}:in`, kind: "chip_in", item, from: fromAcc, amount }])).results[0];
    if (!inn.ok) {
      await applyOps(fromAcc, [{ id: `${id}:refund`, kind: "chip_refund", amount }]); // never lose a player's money
      return { ok: false, reason: inn.reason };
    }
    const after = await loadSave(toAcc);
    return { ok: true, paid: amount, owned: owns(after, item), item };
  }

  // The train takes every upgrade ANY seated player's train owns (so a chip-in helps the whole crew).
  private async unionUpgrades() {
    const up: Record<string, boolean> = {};
    for (const s of this.seats.roster()) {
      if (!s) continue;
      const save = await loadSave(this.seats.accountOf(s.seat));
      for (const id of ["tender", "boiler", "brake"]) if (owns(save, id)) up[id] = true;
    }
    this.upgrades = up;
  }

  private newRun(routeId: number) {
    const old = this.sim!;
    this.runNo++;
    const next = createCrewSim({ routeId, upgrades: this.upgrades, startS: old.train.s, serial: this.runNo, routeStartS: this.routeStartS });
    void old;
    const modes = this.modes.slice();
    this.attach(next);
    for (let i = 0; i < 3; i++) if (modes[i] === "human" || modes[i] === "standin") this.setMode(i, modes[i], true);
    for (let i = 0; i < 3; i++) if (next.jobOf(i) === 0 && modes[i] === "human" && this.firstHuman(i)) next.command(i, { c: "job", j: 1 });
    this.broadcast("restart", { snap: next.snapshot() });
  }

  private hubRoute = 0;
  onCreate(options?: { route?: number }) {
    const r = Number(options?.route);
    if (Number.isInteger(r) && r > 0 && routeById(r).id === r) this.hubRoute = r;
    this.setSimulationInterval((ms) => {
      if (!this.sim) return;
      this.acc += Math.min(0.25, ms / 1000) * this.timeScale;
      while (this.acc >= TICK) {
        this.sim.step(TICK);
        if (this.aiOn) this.tickAi();
        this.acc -= TICK;
      }
      for (const seat of this.seats.expire(Date.now())) {
        this.broadcast("left", { seat });
        this.humanProfiles[seat] = null;
        this.setMode(seat, "ai"); // a hold that ran out: the seat is the AI's (what the player earned there is forfeited, as before)
      }
      if (this.sim.run.state === "payout" && !this.paid.has(this.runNo)) void this.payOut();
    }, 1000 / 30);
    this.clock.setInterval(() => {
      if (!this.sim) return;
      const events = this.sim.drainEvents();
      if (this.aiOn) this.aiPoses();
      const n = encodeSnap(this.buf, this.sim.snapshot(), this.poses);
      this.broadcast("s", this.buf.slice(0, n));
      if (events.length) this.broadcast("ev", events);
      if (this.seats.connected === 0 && this.seats.occupied === 0 && this.clients.length === 0) {
        this.emptySince ||= Date.now();
        if (Date.now() - this.emptySince > EMPTY_CLOSE_MS) this.disconnect();
      }
    }, SNAP_MS);
  }

  // The run's books go to each seat's own save, decided here from the room's books only.
  private async payOut() {
    const sim = this.sim!;
    const serial = this.runNo;
    this.paid.add(serial);
    const result = sim.run.result;
    const out: Record<string, unknown> = {};
    for (const p of result.players) {
      if (p.ai) {
        out[p.id] = { ok: false, reason: "ai" }; // an AI seat's money never reaches an account (its share was settled into the books)
        continue;
      }
      const account = this.seats.accountOf(p.id);
      if (!account) {
        out[p.id] = { ok: false, reason: "gone" }; // the seat was released: no payout (their job sat empty)
        continue;
      }
      try {
        const r = await applyOps(account, [{ id: `run:${this.roomId}:${serial}:${p.id}`, kind: "payout", run: result, player: p.id }]);
        const res = r.results[0];
        out[p.id] = { ok: res.ok, delta: res.delta, reason: res.reason, wallet: r.progress.wallet, unlocked: res.unlocked };
        this.lastPayout[p.id] = { ok: res.ok, delta: res.delta, reason: res.reason };
      } catch (err) {
        console.warn("[crew] payout failed", err);
        out[p.id] = { ok: false, reason: "save" };
      }
    }
    this.broadcast("payout", { serial, result, paid: out });
  }

  async onLeave(client: Client, code?: number) {
    this.bucket.delete(client.sessionId);
    this.poseBucket.delete(client.sessionId);
    if (code === CloseCode.CONSENTED) {
      const seat = this.seats.release(client.sessionId);
      if (seat >= 0) {
        this.poses[seat] = null;
        this.profiles[seat] = null;
        this.humanProfiles[seat] = null;
        this.setMode(seat, "ai"); // a leaver forfeits their share; an AI crew member takes the seat
        this.broadcast("roster", this.rosterOut());
      }
      return;
    }
    const seat0 = this.seats.seatOf(client.sessionId);
    const account = this.seats.accountOf(seat0);
    const name = this.seats.roster()[seat0]?.name ?? "Player";
    const seat = this.seats.hold(client.sessionId, Date.now());
    if (seat >= 0) {
      this.poses[seat] = null;
      this.setMode(seat, "standin"); // an AI plays the dropped player's seat for the hold; it is theirs again if they return
      this.broadcast("roster", this.rosterOut());
    }
    // The same session may come back (WiFi blip) and keeps its seat; a NEW connection of the
    // account (a reloaded page) takes the held seat in onJoin -> seats.claim.
    try {
      await this.allowReconnection(client, HOLD_MS / 1000);
      if (account && this.seats.claim(account, name, client.sessionId, Date.now()).seat >= 0) {
        const back = this.seats.seatOf(client.sessionId);
        if (this.sim && back >= 0) this.setMode(back, "human", true);
        this.broadcast("roster", this.rosterOut());
        if (this.sim) client.send("welcome", { seat: back, rejoined: true, roster: this.rosterOut(), snap: this.sim.snapshot(), hold: HOLD_MS / 1000, profiles: this.profilesOut(), cars: this.sim.maxCar + 1, route: this.sim.route.id });
      }
    } catch {
      // not coming back on this session; the hold expires on its own
    }
  }
}
