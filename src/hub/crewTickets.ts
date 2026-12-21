import { randomBytes } from "node:crypto";

// A crew leaving the hub (src/hub/HubRoom.ts) gets a crew room ID, not a room: the room is made by the first member to arrive,
// through that player's OWN matchmaker relay (Boxity pins each relay to the room it joined, so a room the server made by itself
// cannot be reached: relay 404 / 4404). The others find it in Boxity's directory and join through the creator's relay.
// The id carries the route the hub chose; the crew room (src/crew/CrewRoom.ts) takes it from here, never from a client.

const TTL_MS = 5 * 60_000;
const tickets = new Map<string, { route: number; until: number }>();

export const CREW_ID = /^h[a-z0-9]{11}$/;

export function issueCrewId(route: number): string {
  const now = Date.now();
  for (const [k, v] of tickets) if (v.until < now) tickets.delete(k);
  let id = "";
  do id = "h" + randomBytes(8).toString("hex").slice(0, 11); while (tickets.has(id));
  tickets.set(id, { route, until: now + TTL_MS });
  return id;
}

// The hub's route for this crew id (0 = unknown: another pod's hub, or expired).
export function routeOfCrewId(id: string): number {
  const t = tickets.get(id);
  return t && t.until >= Date.now() ? t.route : 0;
}
