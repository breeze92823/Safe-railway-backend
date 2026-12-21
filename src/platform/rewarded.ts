// Rewarded videos: the client sends result.rewardToken, THIS server checks it with Boxity (POST /v1/ads/reward/verify) and only
// then grants anything. Each token verifies once, for this game, within 5 minutes. Also the video items (revive stays client-side):
// what the game gives for videos, declared on start, and the admins' live config (counts, on/off) read every 60 s.
import { apiUrl, call, gameSlug, hosted } from "./hosted.js";

export interface RewardCheck {
  valid: boolean;
  userId?: string | null;
  placement?: string;
  test?: boolean;
  reason?: string;
}
type Verifier = (token: string) => Promise<RewardCheck>;
let override: Verifier | null = null;
export function __setRewardVerifierForTest(fn: Verifier | null): void {
  override = fn;
}

export async function verifyReward(token: unknown): Promise<RewardCheck> {
  if (typeof token !== "string" || !token || token.length > 4096) return { valid: false, reason: "token" };
  if (override) return override(token);
  try {
    const res = await fetch(`${apiUrl()}/v1/ads/reward/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ gameSlug: gameSlug(), rewardToken: token }),
      signal: AbortSignal.timeout(8000),
    });
    const json: any = await res.json().catch((): null => null);
    return json && typeof json === "object" ? { valid: json.valid === true, userId: json.userId ?? null, placement: json.placement, test: json.test, reason: json.reason } : { valid: false, reason: "answer" };
  } catch (err) {
    console.warn("[rewarded] verify failed", (err as Error).message);
    return { valid: false, reason: "unreachable" };
  }
}

// The token must belong to this player: when Boxity names the account it must be the verified one (a guest's userId can be null).
export const sameAccount = (v: RewardCheck, account: string): boolean => !v.userId || String(v.userId).replace(/^legion_/, "") === String(account).replace(/^legion_/, "");

// --- Video items: existing shop items that cost videos (never sold for Gems; money is the normal way to get them) ---
export interface VideoItem {
  id: string; // = the shop item id (lowercase a-z, 0-9, -)
  name: string;
  description: string;
  videos: number;
  kind: "permanent";
  best?: boolean;
}
export const VIDEO_ITEMS: VideoItem[] = [
  { id: "coat-duster", name: "Dusty Duster", description: "A weathered long coat.", videos: 1, kind: "permanent" },
  { id: "whistle-chime", name: "Chime Whistle", description: "A bright, bell-like train whistle.", videos: 2, kind: "permanent" },
  { id: "paint-crimson", name: "Crimson Paint", description: "Paint the engine deep crimson.", videos: 3, kind: "permanent" },
  { id: "whistle-shriek", name: "Shriek Whistle", description: "A piercing steam shriek.", videos: 4, kind: "permanent" },
  { id: "rifle", name: "Rifle", description: "A long gun for the bandits on the roof.", videos: 10, kind: "permanent", best: true },
];
const live = new Map<string, { videos: number; enabled: boolean }>(VIDEO_ITEMS.map((i) => [i.id, { videos: i.videos, enabled: true }]));

// What an item costs now (the admins' number once read, else the declared one); null = not a video item or switched off.
export function videosNeeded(id: string): number | null {
  const v = live.get(id);
  return v && v.enabled ? Math.max(1, Math.min(20, Math.floor(v.videos))) : null;
}
export const videoConfig = () => [...live.entries()].map(([id, v]) => ({ id, ...v }));

async function pollConfig(): Promise<void> {
  try {
    const res = await fetch(`${apiUrl()}/v1/video-rewards/${encodeURIComponent(gameSlug())}`, { signal: AbortSignal.timeout(8000) });
    if (!res.ok) return;
    const items = ((await res.json()) as any)?.config?.items;
    if (!Array.isArray(items)) return;
    for (const it of items) {
      const cur = live.get(String(it?.id));
      if (cur && Number.isFinite(it.videos)) live.set(String(it.id), { videos: it.videos, enabled: it.enabled !== false });
    }
  } catch {
    // keep the last good answer
  }
}

export function installVideoRewards(): void {
  const h = hosted();
  if (!h) return;
  let done = false;
  const go = async () => {
    if (!done) done = !!(await call("POST", `${h.api}/v1/video-rewards/hosted/${encodeURIComponent(h.id)}/declare`, { gameSlug: h.slug, revive: true, items: VIDEO_ITEMS }));
    await pollConfig();
  };
  void go();
  setInterval(() => void go(), 30_000).unref();
  setInterval(() => void pollConfig(), 60_000).unref();
}
