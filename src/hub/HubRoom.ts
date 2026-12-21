import { Client, Room, ServerError } from "colyseus";

import { devAuthAllowed, verifyToken } from "../boxity.js";
import { ROOM_MAX_CLIENTS } from "../constants.js";
import { loadSave } from "../railway/store.js";
import { routeById } from "../shared/crewSim.js";
import { issueCrewId } from "./crewTickets.js";
import { HUB, SlotBoard } from "./slots.js";

// The hub (Junction Town): up to 30 players walk one plaza and step onto one of four boarding
// platforms. The room owns the slot rules (slots.ts), validates every position it relays, and
// when a crew departs it makes the crew room (route chosen HERE, never by a client) and tells each
// member where to go. It never touches money or a run: those stay in the crew room / save API.

export const HUB_LAYOUT = {
  bounds: { x: 44, zMin: -27, zMax: 30 },
  spawn: { x: 0, z: 12, yaw: Math.PI },
  // Platform centres and half sizes (the plaza floor is y = 0, platforms are 0.35 up).
  platforms: [-30, -10, 10, 30].map((x) => ({ x, z: -16, hx: 5, hz: 4 })),
};

const MAX = ROOM_MAX_CLIENTS; // the hub's size is the game's room size (constants.ts)
const TICK_MS = 100;
const MOVE_RATE = 24; // positions per second a client may send
const SPEED_MAX = 11; // m/s (sprint ~ 7): anything quicker is clamped
const AVATAR_MAX = 3000;

interface Join {
  token?: string;
  dev?: string;
  name?: string;
}
interface Who {
  idx: number;
  account: string; // "" = guest
  name: string;
  avatar: string;
  x: number;
  z: number;
  yaw: number;
  speed: number;
  flags: number;
  at: number;
  tokens: number;
  tokAt: number;
  emoteAt: number;
  onSince: number; // when it stood on the platform it is on (0 = none)
  platform: number;
  offSince: number;
  blocked: number; // a platform it declined: it must step off before that one reacts again
  lesson: boolean; // true = still in Old Gus's lesson (solo only)
}

const clamp = (v: number, a: number, b: number) => (v < a ? a : v > b ? b : v);
const inRect = (p: { x: number; z: number }, r: { x: number; z: number; hx: number; hz: number }) => Math.abs(p.x - r.x) <= r.hx && Math.abs(p.z - r.z) <= r.hz;

export class HubRoom extends Room {
  maxClients = MAX;
  board = new SlotBoard();
  private who = new Map<string, Who>(); // sessionId -> player
  private bySlotIdx: (string | null)[] = Array(MAX).fill(null);
  private buf = new Uint8Array(1 + MAX * 8);
  private lastView = "";
  private lastSendAt = 0;
  clock0 = Date.now();

  messages = {
    // [x, z, yaw, speed, flags] ~10-20/s
    m: (client: Client, msg: unknown) => {
      const p = this.who.get(client.sessionId);
      if (!p || !Array.isArray(msg) || msg.length < 5) return;
      const now = Date.now();
      p.tokens = Math.min(30, p.tokens + ((now - p.tokAt) / 1000) * MOVE_RATE);
      const dt = Math.max(0.02, (now - p.at) / 1000);
      p.tokAt = now;
      if (p.tokens < 1) return;
      p.tokens -= 1;
      const [x, z, yaw, speed, flags] = msg.map(Number);
      if (![x, z, yaw, speed, flags].every(Number.isFinite)) return;
      const B = HUB_LAYOUT.bounds;
      let nx = clamp(x, -B.x, B.x);
      let nz = clamp(z, B.zMin, B.zMax);
      const reach = SPEED_MAX * Math.min(dt, 0.5) + 1; // no teleporting
      const d = Math.hypot(nx - p.x, nz - p.z);
      if (d > reach) (nx = p.x + ((nx - p.x) / d) * reach), (nz = p.z + ((nz - p.z) / d) * reach);
      p.x = nx;
      p.z = nz;
      p.yaw = ((yaw % (Math.PI * 2)) + Math.PI * 2) % (Math.PI * 2);
      p.speed = clamp(speed, 0, 25);
      p.flags = flags & 7;
      p.at = now;
    },
    // The Bloxity look JSON (bounded), relayed to everyone: the clients build the avatar from it.
    profile: (client: Client, msg: any) => {
      const p = this.who.get(client.sessionId);
      if (!p) return;
      p.avatar = typeof msg?.avatar === "string" && msg.avatar.length <= AVATAR_MAX ? msg.avatar : "";
      this.sendRoster();
    },
    emote: (client: Client, msg: any) => {
      const p = this.who.get(client.sessionId);
      // A Boxity emote catalogue id (opaque), or "" = stop.
      const id = typeof msg?.id === "string" && /^[a-zA-Z0-9]{1,32}$/.test(msg.id) ? msg.id : "";
      const now = Date.now();
      if (!p || now - p.emoteAt < 250) return;
      p.emoteAt = now;
      this.broadcast("em", [p.idx, id]);
    },
    // The leader of a slot picks its crew size (1-3) and route.
    choose: async (client: Client, msg: any): Promise<void> => {
      const p = this.who.get(client.sessionId);
      if (!p) return;
      const slot = Math.floor(Number(msg?.slot));
      const size = Math.floor(Number(msg?.size));
      let route = Math.floor(Number(msg?.route)) || 1;
      const s = this.board.slots[slot];
      if (!s || s.state !== "choosing" || s.leader !== client.sessionId) return;
      if (size > 1 && p.lesson) {
        client.send("no", { why: "lesson" });
        return;
      }
      if (p.account) {
        const save = await loadSave(p.account).catch((): null => null);
        if (save && !save.routes.unlocked.includes(route)) route = save.routes.selected;
      } else route = 1;
      if (!this.who.has(client.sessionId)) return;
      if (!this.board.choose(slot, client.sessionId, size, route, Date.now())) return;
      this.sendSlots(true);
    },
    // Walk off the picker / leave the slot without leaving the platform.
    cancel: (client: Client) => {
      const p = this.who.get(client.sessionId);
      if (!p) return;
      p.blocked = p.platform;
      this.board.leave(client.sessionId, Date.now());
      this.sendSlots(true);
    },
    start: (client: Client, msg: any) => {
      if (this.board.startNow(Math.floor(Number(msg?.slot)), client.sessionId, Date.now())) this.sendSlots(true);
    },
  };

  async onAuth(_client: Client, options: Join) {
    let account = "";
    let name = "";
    const user = await verifyToken(options?.token);
    if (user) (account = user.id), (name = user.username);
    else if (devAuthAllowed() && typeof options?.dev === "string" && options.dev) {
      const guest = /^(g-|guest-)/.test(options.dev);
      if (!guest) (account = options.dev.slice(0, 128)), (name = options.dev);
    }
    // A signed-out visitor may walk around and play solo; crew runs need an account.
    return { account, name: String(options?.name || name || "Visitor").slice(0, 32) };
  }

  async onJoin(client: Client, _options: Join, auth: { account: string; name: string }) {
    const idx = this.bySlotIdx.findIndex((v) => v === null);
    if (idx < 0) throw new ServerError(4000, "the hub is full");
    this.bySlotIdx[idx] = client.sessionId;
    const sp = HUB_LAYOUT.spawn;
    const now = Date.now();
    const jitter = () => (Math.random() - 0.5) * 6;
    const p: Who = { idx, account: auth.account, name: auth.name, avatar: "", x: sp.x + jitter(), z: sp.z + jitter(), yaw: sp.yaw, speed: 0, flags: 1, at: now, tokens: 30, tokAt: now, emoteAt: 0, onSince: 0, platform: -1, offSince: 0, blocked: -1, lesson: false };
    this.who.set(client.sessionId, p);
    // Old Gus's lesson no longer locks Duo/Trio: anyone signed in may lead or join a crew (p.lesson stays false).
    client.send("welcome", { idx, layout: HUB_LAYOUT, hub: { ...HUB }, guest: !auth.account, lesson: p.lesson, x: p.x, z: p.z });
    this.sendRoster();
    this.sendSlots(true);
  }

  onLeave(client: Client) {
    const p = this.who.get(client.sessionId);
    if (!p) return;
    this.board.leave(client.sessionId, Date.now());
    this.who.delete(client.sessionId);
    this.bySlotIdx[p.idx] = null;
    this.sendRoster();
    this.sendSlots(true);
  }

  onCreate(options?: { private?: boolean }) {
    if (options?.private === true) this.setPrivate(true); // CrazyGames Play with friends: only invited friends find it
    this.setSimulationInterval(() => this.tick(), TICK_MS);
  }

  private idOf = (session: string) => this.who.get(session)?.idx ?? -1;

  private tick() {
    const now = Date.now();
    // Stepping onto / off the platforms.
    for (const [sid, p] of this.who) {
      const k = HUB_LAYOUT.platforms.findIndex((r) => inRect(p, r));
      if (k !== p.platform) {
        p.platform = k;
        p.onSince = k >= 0 ? now : 0;
        if (k < 0) p.blocked = -1;
      }
      const mine = this.board.slotOf(sid);
      if (mine && (k !== mine.id)) {
        p.offSince ||= now;
        if (now - p.offSince >= HUB.leaveGraceMs) {
          p.offSince = 0;
          this.board.leave(sid, now);
        }
      } else p.offSince = 0;
      if (!mine && k >= 0 && p.blocked !== k && now - p.onSince >= 250) {
        const r = this.board.step(k, sid, now);
        if (r === "full") (p.blocked = k), this.clients.find((c) => c.sessionId === sid)?.send("no", { why: "full" });
        else if (r === "ok" && this.board.slots[k].state === "open") {
          // joined an open crew: refuse what the player can't do in a crew
          if (p.lesson) this.refuse(sid, p, k, "lesson", now);
        }
      }
    }
    for (const d of this.board.tick(now)) this.depart(d);
    this.sendSlots(false);
    this.sendPositions();
  }

  private refuse(sid: string, p: Who, k: number, why: string, now: number) {
    p.blocked = k;
    this.board.leave(sid, now);
    this.clients.find((c) => c.sessionId === sid)?.send("no", { why });
  }

  // A crew gets a room ID, and the first member to arrive makes the room with it (crewTickets.ts says why the hub can't).
  private depart(d: { slot: number; members: string[]; size: number; route: number }) {
    const crew = d.size > 1;
    const roomId = crew ? issueCrewId(d.route) : "";
    d.members.forEach((sid, order) => {
      const p = this.who.get(sid);
      if (p) p.blocked = d.slot; // whoever lingers on the platform does not open a new picker
      // order 0 makes the room at once; the others look for it in Boxity's directory first.
      this.clients.find((c) => c.sessionId === sid)?.send("go", { slot: d.slot, mode: crew ? "crew" : "solo", roomId, route: d.route, size: d.size, order });
    });
    this.broadcast("whistle", { slot: d.slot });
  }

  private sendRoster() {
    const list = [...this.who.values()].map((p) => ({ i: p.idx, n: p.name, a: p.avatar }));
    this.broadcast("roster", list);
  }

  private sendSlots(force: boolean) {
    const now = Date.now();
    if (!force && !this.board.changed && now - this.lastSendAt < 1000) return;
    this.board.changed = false;
    this.lastSendAt = now;
    this.broadcast("slots", this.board.view(now, this.idOf));
  }

  // id u8, x i16 (cm), z i16 (cm), yaw u8, speed u8 (dm/s), flags u8 = 8 bytes a player.
  private sendPositions() {
    const dv = new DataView(this.buf.buffer);
    let n = 0;
    let o = 1;
    for (const p of this.who.values()) {
      dv.setUint8(o, p.idx);
      dv.setInt16(o + 1, Math.round(p.x * 100), true);
      dv.setInt16(o + 3, Math.round(p.z * 100), true);
      dv.setUint8(o + 5, Math.round((p.yaw / (Math.PI * 2)) * 255) & 255);
      dv.setUint8(o + 6, Math.min(255, Math.round(p.speed * 10)));
      dv.setUint8(o + 7, p.flags);
      o += 8;
      n++;
    }
    dv.setUint8(0, n);
    this.broadcast("p", this.buf.slice(0, o));
  }
}
