// Game Ribbons (Legion.SDK.badges): declared on start, awarded here from the saved progress after an accepted payout.
// A browser can never give one; sending an award twice is harmless.
import { call, hosted, legionId } from "./hosted.js";

export const BADGES = [
  { key: "first-run", name: "First Fare", description: "Finish your first run.", icon: "🚂", rarity: "common" },
  { key: "ten-runs", name: "Regular Conductor", description: "Finish 10 runs.", icon: "🎫", rarity: "uncommon" },
  { key: "first-arrest", name: "Sharp Eye", description: "Arrest an outlaw hiding among the passengers.", icon: "🔎", rarity: "common" },
  { key: "bandit-hunter", name: "Bandit Hunter", description: "Beat 25 bandits in total.", icon: "🤠", rarity: "rare" },
  { key: "boss-slayer", name: "Boss Breaker", description: "Beat the outlaw boss.", icon: "💀", rarity: "epic" },
  { key: "clean-bridge", name: "Steady Hands", description: "Cross a bridge cleanly.", icon: "🌉", rarity: "uncommon" },
  { key: "all-routes", name: "End of the Line", description: "Open every route.", icon: "🗺️", rarity: "epic" },
  { key: "rich", name: "Gold Baron", description: "Hold $5,000.", icon: "💰", rarity: "legendary" },
];

let declared = false;
async function declare(): Promise<boolean> {
  const h = hosted();
  if (!h) return false;
  if (declared) return true;
  const res = await call("POST", `${h.api}/v1/game-badges/hosted/${encodeURIComponent(h.id)}/declare`, { gameSlug: h.slug, badges: BADGES });
  declared = !!res;
  return declared;
}
export function installBadges(): void {
  if (!hosted()) return;
  const go = (): void => void declare();
  go();
  setInterval((): void => { if (!declared) go() }, 30_000).unref();
}

export function earned(p: { runs: number; wallet: number; routes: { unlocked: number[] }; history: { stats?: { arrests?: number; bandits?: number; boss?: number; bridgesClean?: number } }[] }): string[] {
  let arrests = 0, bandits = 0, boss = 0, clean = 0;
  for (const r of p.history) {
    arrests += r.stats?.arrests ?? 0;
    bandits += r.stats?.bandits ?? 0;
    boss += r.stats?.boss ?? 0;
    clean += r.stats?.bridgesClean ?? 0;
  }
  const out: string[] = [];
  if (p.runs >= 1) out.push("first-run");
  if (p.runs >= 10) out.push("ten-runs");
  if (arrests >= 1) out.push("first-arrest");
  if (bandits >= 25) out.push("bandit-hunter");
  if (boss >= 1) out.push("boss-slayer");
  if (clean >= 1) out.push("clean-bridge");
  if (p.routes.unlocked.length >= 6) out.push("all-routes");
  if (p.wallet >= 5000) out.push("rich");
  return out;
}

export async function awardFor(account: string, p: Parameters<typeof earned>[0]): Promise<void> {
  const h = hosted();
  const userId = legionId(account);
  if (!h || !userId || !(await declare())) return;
  const awards = earned(p).map((key) => ({ userId, key }));
  if (awards.length) await call("POST", `${h.api}/v1/game-badges/hosted/${encodeURIComponent(h.id)}/award`, { awards });
}
