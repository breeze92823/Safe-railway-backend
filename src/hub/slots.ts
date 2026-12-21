// The hub's four boarding slots as a pure state machine (no network, no clock of its own: every
// call gets `now`), so the rules are testable. HubRoom feeds it who stepped on / off a platform.
//
//   free -> choosing (one player picks the crew size and the route, locked to them, 15 s)
//        -> open (green: others can join; a countdown runs)
//        -> departing (whistle, the room hands everyone to their run)
//        -> cooldown (a few seconds) -> free
export const HUB = {
  slots: 4,
  pickMs: 15_000, // the picker closes by itself
  soloWaitMs: 5_000, // a solo crew leaves quickly (the player rides alone: no AI crew)
  teamWaitMs: 30_000, // a duo/trio waits this long for players to join
  fullWaitMs: 5_000, // a full crew leaves after this
  startNowAfterMs: 10_000, // the leader may skip the wait only after this
  startNowLeadMs: 1_500,
  departMs: 3_000,
  cooldownMs: 3_000,
  leaveGraceMs: 2_000, // standing off the platform this long leaves the slot
};

export type SlotState = "free" | "choosing" | "open" | "departing" | "cooldown";

export interface Slot {
  id: number;
  state: SlotState;
  leader: string;
  members: string[];
  size: number; // 1 solo, 2 duo, 3 trio (0 while choosing)
  route: number;
  openedAt: number;
  deadline: number; // when the current state ends
}

export interface Departure {
  slot: number;
  members: string[];
  size: number;
  route: number;
}

export type StepResult = "ok" | "busy" | "full" | "already";

export class SlotBoard {
  slots: Slot[] = Array.from({ length: HUB.slots }, (_, id): Slot => ({ id, state: "free", leader: "", members: [], size: 0, route: 1, openedAt: 0, deadline: 0 }));
  changed = true;

  slotOf(who: string): Slot | null {
    return this.slots.find((s) => (s.state === "choosing" || s.state === "open") && s.members.includes(who)) ?? null;
  }

  private reset(s: Slot, state: SlotState = "free", deadline = 0) {
    s.state = state;
    s.deadline = deadline;
    if (state === "free") (s.leader = ""), (s.members = []), (s.size = 0), (s.openedAt = 0);
    this.changed = true;
  }

  /** `who` stepped onto platform `id`. */
  step(id: number, who: string, now: number): StepResult {
    const s = this.slots[id];
    if (!s) return "busy";
    if (s.members.includes(who) && (s.state === "choosing" || s.state === "open")) return "already";
    if (s.state === "free") {
      this.leave(who, now); // one slot at a time
      s.state = "choosing";
      s.leader = who;
      s.members = [who];
      s.deadline = now + HUB.pickMs;
      this.changed = true;
      return "ok";
    }
    if (s.state !== "open") return "busy";
    if (s.members.length >= s.size) return "full";
    this.leave(who, now);
    s.members.push(who);
    if (s.members.length >= s.size) s.deadline = Math.min(s.deadline, now + HUB.fullWaitMs);
    this.changed = true;
    return "ok";
  }

  /** The leader picked the crew size (1-3) and the route: the slot turns green. */
  choose(id: number, who: string, size: number, route: number, now: number): boolean {
    const s = this.slots[id];
    if (!s || s.state !== "choosing" || s.leader !== who) return false;
    if (!Number.isInteger(size) || size < 1 || size > 3) return false;
    s.state = "open";
    s.size = size;
    s.route = route;
    s.openedAt = now;
    s.deadline = now + (size === 1 ? HUB.soloWaitMs : HUB.teamWaitMs);
    this.changed = true;
    return true;
  }

  /** A player left the platform, the room, or cancelled. */
  leave(who: string, now: number) {
    const s = this.slotOf(who);
    if (!s) return;
    s.members = s.members.filter((m) => m !== who);
    if (s.state === "choosing" || s.members.length === 0) return this.reset(s);
    if (s.leader === who) s.leader = s.members[0];
    // No longer full: the countdown that was cut short runs on again (never less than the short wait).
    const full = s.openedAt + (s.size === 1 ? HUB.soloWaitMs : HUB.teamWaitMs);
    s.deadline = Math.max(now + HUB.fullWaitMs, full);
    this.changed = true;
  }

  /** The leader skips the rest of the wait (not at once: the others need time to see the slot). */
  startNow(id: number, who: string, now: number): boolean {
    const s = this.slots[id];
    if (!s || s.state !== "open" || s.leader !== who || now - s.openedAt < HUB.startNowAfterMs) return false;
    s.deadline = Math.min(s.deadline, now + HUB.startNowLeadMs);
    this.changed = true;
    return true;
  }

  /** Advances the timers; returns the crews that leave now. */
  tick(now: number): Departure[] {
    const out: Departure[] = [];
    for (const s of this.slots) {
      if (s.state === "free" || now < s.deadline) continue;
      if (s.state === "choosing") this.reset(s);
      else if (s.state === "open") {
        out.push({ slot: s.id, members: s.members.slice(), size: s.size, route: s.route });
        this.reset(s, "departing", now + HUB.departMs);
      } else if (s.state === "departing") this.reset(s, "cooldown", now + HUB.cooldownMs);
      else this.reset(s); // cooldown over: free again
    }
    return out;
  }

  /** What the clients draw: ids are the room's player indexes. */
  view(now: number, idOf: (who: string) => number) {
    return this.slots.map((s) => ({ s: s.state, l: s.leader ? idOf(s.leader) : -1, m: s.members.map(idOf), n: s.size, r: s.route, d: s.state === "free" ? 0 : Math.max(0, s.deadline - now), o: s.openedAt ? now - s.openedAt : 0 }));
  }
}
