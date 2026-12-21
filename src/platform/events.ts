// Boxity events (docs: "Events and knobs"): Boxity plans Double Cash weekends and the like; this server declares what may change
// (one knob: the payout multiplier, range 1-3), asks for the live values every ~60 s and applies them to every payout through
// cashMultiplier(). Never a value from a client.
import { call, hosted } from "./hosted.js";

export const KNOBS = [
  { key: "cashMultiplier", kind: "multiplier", group: "reward", role: "coins", label: "Cash", describe: "Multiplies every run payout.", min: 1, max: 3, step: 0.5, tags: ["generous", "any"], visible: true },
];
let mult = 1;
let declared = false;

// Always inside the declared range, whatever Boxity answers.
export const cashMultiplier = (): number => mult;

async function poll(): Promise<void> {
  const h = hosted();
  if (!h) return;
  const base = `${h.api}/v1/game-events/hosted/${encodeURIComponent(h.id)}`;
  if (!declared) declared = !!(await call("POST", `${base}/declare`, { gameSlug: h.slug, knobs: KNOBS }));
  const res = await call("GET", `${base}/active?gameSlug=${encodeURIComponent(h.slug)}`);
  const v = Number(res?.knobs?.cashMultiplier);
  if (res) mult = Number.isFinite(v) ? Math.max(1, Math.min(3, v)) : 1;
}

export function installEvents(): void {
  if (!hosted()) return;
  void poll();
  setInterval(() => void poll(), 60_000).unref();
}
export function __setCashMultiplierForTest(v: number): void {
  mult = v;
}
