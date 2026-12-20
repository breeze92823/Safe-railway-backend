// A scripted crew member: reads the SNAPSHOT a client would get and answers with the commands a
// player's hands would send (the same driving rules as the browser's dev autopilot). Used by the
// crew tests; the same function drives a bot over the websocket or straight into the room.
const CAB_Z = 3.55; // TRAIN.cab.z

export interface BotState {
  shovelAt: number;
  sent: Record<string, number | boolean>;
  leaving: boolean;
  legSeen: number;
  waitUntil: number;
  rolling: boolean;
}
export const newBot = (): BotState => ({ shovelAt: 0, sent: {}, leaving: false, legSeen: 0, waitUntil: 0, rolling: false });

export function botStep(b: BotState, snap: any, send: (m: any) => void) {
  if (snap.run.state !== "running") return;
  const t = snap.t;
  const dist = snap.st.s0 - (snap.s - CAB_Z);
  const v = snap.v;
  const e = snap.e;
  const once = (key: string, val: number | boolean, msg: any) => {
    if (b.sent[key] !== val) {
      b.sent[key] = val;
      send(msg);
    }
  };
  // Stopped at a platform: buy coal, wait a few seconds, then leave.
  if (snap.st.stopped && snap.run.leg !== b.legSeen) {
    b.legSeen = snap.run.leg;
    b.waitUntil = t + 4;
    b.leaving = false;
    send({ c: "buyCoal" });
  }
  if (snap.st.stopped && t < b.waitUntil) {
    once("th", 0, { c: "throttle", v: 0 });
    once("br", 1, { c: "brake", v: 1 });
  } else {
    if (snap.st.stopped) b.leaving = true;
    if (b.leaving && dist < -8) b.leaving = false;
    const cruise = 15;
    const target = b.leaving || dist < -3 ? cruise : dist > 0 ? Math.min(cruise, Math.sqrt(2 * 0.55 * Math.max(0, dist - 0.6))) : 0;
    let th = 0.25;
    let br = 0;
    if (v < target - 0.5) th = 0.8;
    else if (v > target + 0.3) (th = 0), (br = Math.min(1, (v - target) * 0.5 + (target < 3 ? 0.4 : 0.1)));
    once("th", +th.toFixed(2), { c: "throttle", v: th });
    once("br", +br.toFixed(2), { c: "brake", v: br });
  }
  // Keep the fire fed, the boiler watered and out of the red.
  if (t >= b.shovelAt && e.f < 0.4 && e.c > 0 && e.p < 0.75) {
    b.shovelAt = t + 2.2;
    send({ c: "door", on: true });
    send({ c: "shovel", clean: true });
    send({ c: "door", on: false });
  }
  once("valve", e.w < 0.6, { c: "valve", on: e.w < 0.6 });
  if (e.p > 0.86) send({ c: "door", on: true });
  else if (e.d && e.p < 0.8) send({ c: "door", on: false });
}
