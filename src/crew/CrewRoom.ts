import { Client, CloseCode, Room, ServerError } from "colyseus";

import { devAuthAllowed, verifyToken } from "../boxity.js";
import { ITEM } from "../railway/catalog.js";
import { fresh, levelOf, owns, paidOf } from "../railway/progress.js";
import { loadSave, applyOps } from "../railway/store.js";
import { createCrewSim, decodePoseBytes, encodeSnap, routeById } from "../shared/crewSim.js";
import { HOLD_MS, Seats } from "./seats.js";
import { ROOM_MAX_CLIENTS } from "../constants.js";
import { CREW_ID, routeOfCrewId } from "../hub/crewTickets.js";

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
const GUEST = "guest-";
const EMPTY_CLOSE_MS = 60_000; // nobody connected this long: the run is gone

interface Join {
  token?: string;
  dev?: string; // local development only (see devAuthAllowed)
  name?: string;
  route?: number;
  timeScale?: number; // dev only: run the sim faster (tests)
}

// A seat's player: connected, dropped (the seat is held for CREW.hold), or nobody. There is no AI crew: an empty seat stays empty,
// a dropped player's job sits empty until they are back, and when nobody aboard is connected the train slows to a stop and waits.
type SeatState = "on" | "held" | "off";

export class CrewRoom extends Room {
  // Reported to Boxity as the game's room size (constants.ts), so it never learns "3" and splits the hub. Seats stay SEATS_MAX (3):
  // seats.claim refuses a 4th player in onJoin ("the crew is full").
  maxClients = ROOM_MAX_CLIENTS;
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
  private emoteAt: number[] = [0, 0, 0];
  private profiles: ({ avatar: string; gun: string; coat: string } | null)[] = [null, null, null];
  private poseBucket = new Map<string, { tokens: number; at: number }>();
  private buf = new Uint8Array(192);
  private emptySince = 0;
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
        this.poses[seat] = clean;
        const ground = (clean[0] & 16) !== 0;
        this.sim?.noteGround(seat, ground, ground ? -1 : clean[1]); // car 0 = the engine (an empty cab holds: BOILER.hold)
      }
    },
    // Who I look like (the Bloxity look JSON, bounded) and what I carry: relayed to the others, never parsed here.
    profile: (client: Client, msg: any) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0) return;
      const str = (v: unknown, n: number) => (typeof v === "string" && v.length <= n ? v : "");
      this.profiles[seat] = { avatar: str(msg?.avatar, 3000), gun: str(msg?.gun, 24), coat: str(msg?.coat, 24) };
      this.broadcast("profiles", this.profilesOut());
    },
    // An emote the player picked in Boxity's wheel: the catalogue id (24 hex chars, opaque), or "" = stop. Relayed to the others
    // with the seat it came from (never taken from the client), at most a few a second.
    emote: (client: Client, msg: any) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0) return;
      const id = typeof msg?.id === "string" && /^[a-zA-Z0-9]{1,32}$/.test(msg.id) ? msg.id : "";
      const now = Date.now();
      if (now - (this.emoteAt[seat] ?? 0) < 250) return;
      this.emoteAt[seat] = now;
      this.broadcast("emote", { seat, id });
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
  async onAuth(client: Client, options: Join) {
    let id = "";
    let name = "";
    const user = await verifyToken(options?.token);
    if (user) (id = user.id), (name = user.username);
    else if (devAuthAllowed() && typeof options?.dev === "string" && options.dev && !/^(g-|guest-)/.test(options.dev)) (id = options.dev.slice(0, 128)), (name = options.dev);
    // No account: a guest rides too. Its seat id is private to this connection (the dev ids g-/guest- can never claim it),
    // it has no save on the server and no payout (see saveOf / payOut).
    if (!id) (id = `${GUEST}${client.sessionId}`), (name = "Visitor");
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
    this.setSeat(seat, "on");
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
    const save = await this.saveOf(account);
    const wanted = Number(options?.route);
    // The hub (src/hub) names the route when it makes the room (server side only); else the first joiner's own pick.
    const route = this.hubRoute ? this.hubRoute : save.routes.unlocked.includes(wanted) ? wanted : save.routes.selected;
    this.routeId = routeById(route).id;
    this.upgrades = { tender: owns(save, "tender"), boiler: levelOf(save, "boiler"), brake: levelOf(save, "brake") };
    if (devAuthAllowed() && Number(options?.timeScale) > 1) this.timeScale = Math.min(40, Number(options.timeScale));
    this.attach(createCrewSim({ routeId: this.routeId, upgrades: this.upgrades }));
  }

  private isGuest = (account: string) => account.startsWith(GUEST);
  // A guest has no server save: a fresh one stands in (route 1, no upgrades), nothing is read or written.
  private saveOf = (account: string) => (this.isGuest(account) ? Promise.resolve(fresh()) : loadSave(account));

  // The sim, with the seats as they stand (a new run keeps the crew).
  private attach(sim: any) {
    this.sim = sim;
    const roster = this.seats.roster();
    for (let i = 0; i < 3; i++) this.setSeat(i, !roster[i] ? "off" : roster[i]!.on ? "on" : "held", true);
  }
  private setSeat(seat: number, state: SeatState, quiet = false) {
    if (!this.sim) return;
    this.sim.setSeat(seat, state);
    if (state !== "on") this.poses[seat] = null;
    if (!quiet) this.broadcast("roster", this.rosterOut());
  }
  private rosterOut() {
    return this.seats.roster();
  }
  private profilesOut() {
    return this.profiles.slice();
  }
  private routeId = 1;
  private routeStartS = 0;
  private upgrades = {};

  // Test seam (never in production): steps the sim `seconds` ahead at once.
  advance(seconds: number) {
    if (!devAuthAllowed() || !this.sim) return;
    for (let t = 0; t < seconds; t += TICK) {
      this.sim.step(TICK);
    }
  }

  private chipNo = 0;
  // Returns { ok, reason?, paid?, owned? }. Order: pay out of the contributor, record at the owner, refund on failure.
  async chipIn(from: number, item: string, to: number, ask: number) {
    const it = ITEM.get(item);
    const fromAcc = this.seats.accountOf(from);
    const toAcc = this.seats.accountOf(Number.isInteger(to) ? to : -1);
    if (!it?.train || !fromAcc || !toAcc || this.isGuest(fromAcc) || this.isGuest(toAcc)) return { ok: false, reason: "who" };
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

  // The train takes every upgrade ANY seated player's train owns (so a chip-in helps the whole crew), at the highest level among them.
  private async unionUpgrades() {
    const up: Record<string, number> = {};
    for (const s of this.seats.roster()) {
      if (!s) continue;
      const save = await this.saveOf(this.seats.accountOf(s.seat));
      for (const id of ["tender", "boiler", "brake"]) up[id] = Math.max(up[id] ?? 0, levelOf(save, id));
    }
    this.upgrades = up;
  }

  private newRun(routeId: number) {
    const old = this.sim!;
    this.runNo++;
    const next = createCrewSim({ routeId, upgrades: this.upgrades, startS: old.train.s, serial: this.runNo, routeStartS: this.routeStartS });
    void old;
    this.attach(next);
    this.broadcast("restart", { snap: next.snapshot() });
  }

  private hubRoute = 0;
  onCreate(options?: { crew?: string }) {
    // A crew from the hub: its first member makes the room with the hub's id (every member then finds this one room), and the
    // route is the one the hub chose for that id. A client's own `route` is only a wish, checked against its save in makeSim.
    if (typeof options?.crew === "string" && CREW_ID.test(options.crew)) {
      this.roomId = options.crew;
      const r = routeOfCrewId(options.crew);
      if (r > 0 && routeById(r).id === r) this.hubRoute = r;
    }
    this.setSimulationInterval((ms) => {
      if (!this.sim) return;
      this.acc += Math.min(0.25, ms / 1000) * this.timeScale;
      while (this.acc >= TICK) {
        this.sim.step(TICK);
        this.acc -= TICK;
      }
      for (const seat of this.seats.expire(Date.now())) {
        this.broadcast("left", { seat });
        this.profiles[seat] = null;
        this.setSeat(seat, "off"); // a hold that ran out: the seat is empty (what the player earned there is forfeited)
      }
      if (this.sim.run.state === "payout" && !this.paid.has(this.runNo)) void this.payOut();
    }, 1000 / 30);
    this.clock.setInterval(() => {
      if (!this.sim) return;
      const events = this.sim.drainEvents();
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
      const account = this.seats.accountOf(p.id);
      if (!account) {
        out[p.id] = { ok: false, reason: "gone" }; // the seat was released: no payout (their job sat empty)
        continue;
      }
      if (this.isGuest(account)) {
        out[p.id] = { ok: false, reason: "guest" }; // no account to pay into: the client books it in its own browser save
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
        this.setSeat(seat, "off"); // a leaver forfeits their share; the seat stays empty for a friend to join at the next stop
        this.broadcast("profiles", this.profilesOut());
      }
      return;
    }
    const seat0 = this.seats.seatOf(client.sessionId);
    const account = this.seats.accountOf(seat0);
    const name = this.seats.roster()[seat0]?.name ?? "Player";
    const seat = this.seats.hold(client.sessionId, Date.now());
    if (seat >= 0) {
      this.setSeat(seat, "held"); // the seat is theirs for the hold; their job sits empty (alone: the train slows to a stop and waits)
    }
    // The same session may come back (WiFi blip) and keeps its seat; a NEW connection of the
    // account (a reloaded page) takes the held seat in onJoin -> seats.claim.
    try {
      await this.allowReconnection(client, HOLD_MS / 1000);
      if (account && this.seats.claim(account, name, client.sessionId, Date.now()).seat >= 0) {
        const back = this.seats.seatOf(client.sessionId);
        if (this.sim && back >= 0) this.setSeat(back, "on");
        if (this.sim) client.send("welcome", { seat: back, rejoined: true, roster: this.rosterOut(), snap: this.sim.snapshot(), hold: HOLD_MS / 1000, profiles: this.profilesOut(), cars: this.sim.maxCar + 1, route: this.sim.route.id });
      }
    } catch {
      // not coming back on this session; the hold expires on its own
    }
  }
}
