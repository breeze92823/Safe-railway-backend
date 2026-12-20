// Server side of Bloxity identity (docs.bloxity.io): the player's game token is checked with
// POST {BLOXITY_API_URL}/v1/auth/game-token/verify (Bearer token + { gameSlug }). The account id
// comes ONLY from that answer, never from a user id the client sends.
const apiUrl = () => (process.env.BLOXITY_API_URL || "https://api.bloxity.io").replace(/\/$/, "");

// The slug the client's SDK is initialised with (client src/config.js GAME_SLUG).
export const GAME_SLUG = "totally-safe-railway-co";
export const gameSlug = () => process.env.BLOXITY_GAME_SLUG || GAME_SLUG;

const TIMEOUT_MS = 8000;
const TOKEN_MAX = 4096;
const CACHE_MS = 60_000; // a verified token is trusted this long (saves send a few calls a minute)
const CACHE_MAX = 500;

export interface VerifiedUser {
  id: string; // the Bloxity account id (user._id)
  username: string;
  pfp: string;
}

type Verifier = (token: string) => Promise<VerifiedUser | null>;
let override: Verifier | null = null;
const cache = new Map<string, { user: VerifiedUser; until: number }>();

// Test seam: replaces the call to the Bloxity API.
export function __setVerifierForTest(fn: Verifier | null): void {
  override = fn;
  cache.clear();
}

async function remoteVerify(token: string): Promise<VerifiedUser | null> {
  try {
    const res = await fetch(`${apiUrl()}/v1/auth/game-token/verify`, {
      method: "POST",
      headers: { "Content-Type": "application/json", Authorization: `Bearer ${token}` },
      body: JSON.stringify({ gameSlug: gameSlug() }),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    const json: any = await res.json().catch((): any => null);
    const u = json?.user;
    if (res.status !== 200 || !json?.valid || typeof u?._id !== "string" || !u._id) return null;
    return { id: u._id, username: String(u.displayName || u.username || ""), pfp: typeof u.pfp === "string" ? u.pfp : "" };
  } catch (err) {
    console.warn("[boxity] token verify failed", (err as Error).message);
    return null;
  }
}

// The platform-verified identity behind a token, or null (missing, refused, unreachable).
export async function verifyToken(token: unknown): Promise<VerifiedUser | null> {
  if (typeof token !== "string" || !token || token.length > TOKEN_MAX) return null;
  const hit = cache.get(token);
  if (hit && hit.until > Date.now()) return hit.user;
  const user = await (override ?? remoteVerify)(token);
  if (user) {
    if (cache.size >= CACHE_MAX) cache.delete(cache.keys().next().value as string);
    cache.set(token, { user, until: Date.now() + CACHE_MS });
  } else cache.delete(token);
  return user;
}

// Local development only: `Authorization: Dev <id>` stands in for a token (the client's
// ?devUser=<id>), so the game runs against `npm start` without the Bloxity portal. Never in
// production, and RAILWAY_DEV_AUTH=0 turns it off anywhere.
export const devAuthAllowed = () => process.env.NODE_ENV !== "production" && process.env.RAILWAY_DEV_AUTH !== "0";

// The account behind an HTTP request's Authorization header, or null.
export async function authenticate(header: unknown): Promise<string | null> {
  if (typeof header !== "string") return null;
  const m = /^(Bearer|Dev)\s+(\S+)$/.exec(header.trim());
  if (!m) return null;
  if (m[1] === "Dev") {
    const id = devAuthAllowed() ? m[2].slice(0, 128) : "";
    return id && !id.startsWith("g-") && !id.startsWith("guest-") ? id : null;
  }
  return (await verifyToken(m[2]))?.id ?? null;
}
