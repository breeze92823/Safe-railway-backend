// The crew's seats (max 3). A seat belongs to a verified ACCOUNT, not a connection: a dropped
// player keeps it for HOLD_MS and takes it back with any new connection of the same account
// (same tab reconnecting or a reloaded page). A seat that is released is simply empty (no AI
// crew until Phase 14).
export const SEATS_MAX = 3;
export const HOLD_MS = 60_000;

interface Seat {
  account: string;
  name: string;
  sessionId: string; // "" while held
  heldUntil: number; // 0 = connected
}

export class Seats {
  private seats: (Seat | null)[] = [null, null, null];

  /** The seat for an account joining now: its own held/connected one, else the first free. -1 = full. */
  claim(account: string, name: string, sessionId: string, now: number): { seat: number; rejoined: boolean } {
    this.expire(now);
    let i = this.seats.findIndex((s) => s?.account === account);
    const rejoined = i >= 0;
    if (i < 0) i = this.seats.findIndex((s) => !s);
    if (i < 0) return { seat: -1, rejoined: false };
    this.seats[i] = { account, name, sessionId, heldUntil: 0 };
    return { seat: i, rejoined };
  }
  /** Connection dropped: keep the seat for HOLD_MS. */
  hold(sessionId: string, now: number): number {
    const i = this.seats.findIndex((s) => s?.sessionId === sessionId);
    if (i >= 0) {
      this.seats[i]!.sessionId = "";
      this.seats[i]!.heldUntil = now + HOLD_MS;
    }
    return i;
  }
  /** A deliberate leave (or an expired hold): the seat is empty. */
  release(sessionId: string): number {
    const i = this.seats.findIndex((s) => s?.sessionId === sessionId);
    if (i >= 0) this.seats[i] = null;
    return i;
  }
  expire(now: number): number[] {
    const gone: number[] = [];
    this.seats.forEach((s, i) => {
      if (s && s.heldUntil && s.heldUntil <= now) {
        this.seats[i] = null;
        gone.push(i);
      }
    });
    return gone;
  }
  seatOf = (sessionId: string) => this.seats.findIndex((s) => s?.sessionId === sessionId);
  accountOf = (seat: number) => this.seats[seat]?.account ?? "";
  get connected(): number {
    return this.seats.filter((s) => s && !s.heldUntil).length;
  }
  get occupied(): number {
    return this.seats.filter(Boolean).length;
  }
  roster() {
    return this.seats.map((s, i) => (s ? { seat: i, name: s.name, on: s.heldUntil ? 0 : 1, uid: s.account } : null));
  }
}
