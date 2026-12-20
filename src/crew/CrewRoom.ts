import { Client, CloseCode, Room, ServerError } from "colyseus";

import { devAuthAllowed, verifyToken } from "../boxity.js";
import { loadSave, applyOps } from "../railway/store.js";
import { createCrewSim, routeById } from "../shared/crewSim.js";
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
}

export class CrewRoom extends Room {
  maxClients = 3;
  seats = new Seats();
  // sessionId -> command bucket
  private bucket = new Map<string, { tokens: number; at: number }>();
  sim: ReturnType<typeof createCrewSim> | null = null;
  private starting: Promise<void> | null = null;
  private timeScale = 1;
  private acc = 0;
  private paid = new Set<number>(); // run serials already paid
  private emptySince = 0;
  lastPayout: Record<number, { ok: boolean; delta?: number; reason?: string }> = {};

  messages = {
    // A command from this seat: { c: 'throttle' | 'brake' | 'door' | 'valve' | 'whistle' | 'shovel' | 'hammer' | 'buyCoal' | 'loan', ... }.
    cmd: (client: Client, msg: unknown) => {
      const seat = this.seats.seatOf(client.sessionId);
      if (seat < 0 || !this.sim || !this.take(client.sessionId)) return;
      const ok = this.sim.command(seat, msg as any);
      if (!ok) client.send("no", { c: (msg as any)?.c });
    },
    ping: (client: Client, msg: { t?: unknown }) => {
      client.send("pong", { t: typeof msg?.t === "number" ? msg.t : 0, ts: Date.now() });
    },
    // After the payout: another run on the same route (any seat may ask).
    again: (client: Client) => {
      if (this.seats.seatOf(client.sessionId) < 0 || !this.sim || this.sim.run.state !== "payout") return;
      this.newRun(this.sim.route.id);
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
    this.sim!.seat(seat);
    client.send("welcome", { seat, rejoined, roster: this.seats.roster(), snap: this.sim!.snapshot(), hold: HOLD_MS / 1000 });
    this.broadcast("roster", this.seats.roster());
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
    const route = save.routes.unlocked.includes(wanted) ? wanted : save.routes.selected;
    this.routeId = routeById(route).id;
    this.upgrades = { tender: !!save.train.tender, boiler: !!save.train.boiler, brake: !!save.train.brake };
    if (devAuthAllowed() && Number(options?.timeScale) > 1) this.timeScale = Math.min(40, Number(options.timeScale));
    this.sim = createCrewSim({ routeId: this.routeId, upgrades: this.upgrades });
  }
  private routeId = 1;
  private upgrades = {};

  // Test seam (never in production): steps the sim `seconds` ahead at once.
  advance(seconds: number) {
    if (!devAuthAllowed() || !this.sim) return;
    for (let t = 0; t < seconds; t += TICK) this.sim.step(TICK);
  }

  private newRun(routeId: number) {
    const old = this.sim!;
    const next = createCrewSim({ routeId, upgrades: this.upgrades });
    for (const s of this.seats.roster()) if (s) next.seat(s.seat);
    void old;
    this.sim = next;
    this.broadcast("restart", { snap: next.snapshot() });
  }

  onCreate() {
    this.setSimulationInterval((ms) => {
      if (!this.sim) return;
      this.acc += Math.min(0.25, ms / 1000) * this.timeScale;
      while (this.acc >= TICK) {
        this.sim.step(TICK);
        this.acc -= TICK;
      }
      for (const seat of this.seats.expire(Date.now())) this.broadcast("left", { seat });
      if (this.sim.run.state === "payout" && !this.paid.has(this.sim.run.serial)) void this.payOut();
    }, 1000 / 30);
    this.clock.setInterval(() => {
      if (!this.sim) return;
      const events = this.sim.drainEvents();
      this.broadcast("snap", { ...this.sim.snapshot(), ev: events.length ? events : undefined });
      if (this.seats.connected === 0 && this.seats.occupied === 0 && this.clients.length === 0) {
        this.emptySince ||= Date.now();
        if (Date.now() - this.emptySince > EMPTY_CLOSE_MS) this.disconnect();
      }
    }, SNAP_MS);
  }

  // The run's books go to each seat's own save, decided here from the room's books only.
  private async payOut() {
    const sim = this.sim!;
    const serial = sim.run.serial;
    this.paid.add(serial);
    const result = sim.run.result;
    const out: Record<string, unknown> = {};
    for (const p of result.players) {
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
    if (code === CloseCode.CONSENTED) {
      const seat = this.seats.release(client.sessionId);
      if (seat >= 0) this.broadcast("roster", this.seats.roster());
      return;
    }
    const seat0 = this.seats.seatOf(client.sessionId);
    const account = this.seats.accountOf(seat0);
    const name = this.seats.roster()[seat0]?.name ?? "Player";
    const seat = this.seats.hold(client.sessionId, Date.now());
    if (seat >= 0) this.broadcast("roster", this.seats.roster());
    // The same session may come back (WiFi blip) and keeps its seat; a NEW connection of the
    // account (a reloaded page) takes the held seat in onJoin -> seats.claim.
    try {
      await this.allowReconnection(client, HOLD_MS / 1000);
      if (account && this.seats.claim(account, name, client.sessionId, Date.now()).seat >= 0) {
        this.broadcast("roster", this.seats.roster());
        if (this.sim) client.send("welcome", { seat: this.seats.seatOf(client.sessionId), rejoined: true, roster: this.seats.roster(), snap: this.sim.snapshot(), hold: HOLD_MS / 1000 });
      }
    } catch {
      // not coming back on this session; the hold expires on its own
    }
  }
}
