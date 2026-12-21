// Profile stats (docs: "Report your game's stats"): shown under "Only in this game". Values come from the saves THIS server
// accepted, never from a client packet. Current values, flushed every 60 s and on shutdown, batched at 200 players.
import { call, hosted, legionId } from "./hosted.js";

const DEFS = [
  { key: "runs", label: "Runs Finished", type: "number", sortOrder: 1 },
  { key: "best_payout", label: "Best Payout", type: "currency", sortOrder: 2 },
  { key: "wallet", label: "Cash", type: "currency", sortOrder: 3 },
  { key: "outlaws", label: "Outlaws Caught", type: "number", sortOrder: 4 },
  { key: "bandits", label: "Bandits Beaten", type: "number", sortOrder: 5 },
  { key: "routes", label: "Routes Open", type: "number", sortOrder: 6 },
];
const LIMITS: Record<string, number> = { number: 1e9, currency: 1e12 };
const pending = new Map<string, Record<string, number>>();
let timer: NodeJS.Timeout | null = null;

// A save the server just wrote (store.applyOps). Cheap: one object per account until the next flush.
export function noteProgress(account: string, p: { runs: number; bestPayout: number; wallet: number; routes: { unlocked: number[] }; history: { stats?: { arrests?: number; bandits?: number } }[] }): void {
  const userId = legionId(account);
  if (!userId || !hosted()) return;
  let arrests = 0;
  let bandits = 0;
  for (const r of p.history) {
    arrests += r.stats?.arrests ?? 0;
    bandits += r.stats?.bandits ?? 0;
  }
  pending.set(userId, { runs: p.runs, best_payout: p.bestPayout, wallet: p.wallet, outlaws: arrests, bandits, routes: p.routes.unlocked.length });
}

function valid(values: Record<string, number>): Record<string, number> {
  const out: Record<string, number> = {};
  for (const d of DEFS) {
    const v = values[d.key];
    if (typeof v === "number" && Number.isFinite(v) && v >= 0 && v <= LIMITS[d.type]) out[d.key] = Math.round(v);
  }
  return out;
}

export async function flushStats(): Promise<void> {
  const h = hosted();
  if (!h || !pending.size) return;
  const rows = [...pending.entries()].map(([userId, values]) => ({ userId, values: valid(values) })).filter((r) => Object.keys(r.values).length);
  pending.clear();
  for (let i = 0; i < rows.length; i += 200) {
    const res = await call("POST", `${h.api}/v1/games/${encodeURIComponent(h.id)}/stats`, { definitions: DEFS, players: rows.slice(i, i + 200) });
    if (res) console.info("[stats]", JSON.stringify(res));
  }
}

export function installStatReporter(): void {
  if (!hosted() || timer) return;
  timer = setInterval(() => void flushStats(), 60_000);
  timer.unref();
  for (const sig of ["SIGTERM", "SIGINT"] as const) process.once(sig, () => void flushStats());
}
