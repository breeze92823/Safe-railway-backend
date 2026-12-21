// Shared bits of the Boxity hosting calls (docs.bloxity.io): the pod has BLOXITY_REPORT_TOKEN, BLOXITY_GAME_ID and
// BLOXITY_API_URL. Without the token and id (local dev, tests) every helper here is a no-op, so nothing ever throws into the game.
export const apiUrl = () => (process.env.BLOXITY_API_URL || "https://api.bloxity.io").replace(/\/$/, "");
export const gameSlug = () => process.env.BLOXITY_GAME_SLUG || "totally-safe-railway-co";

export function hosted(): { token: string; id: string; api: string; slug: string } | null {
  const token = process.env.BLOXITY_REPORT_TOKEN;
  const id = process.env.BLOXITY_GAME_ID;
  return token && id ? { token, id, api: apiUrl(), slug: gameSlug() } : null;
}

// The account id Boxity knows ("legion_<id>"), or "" for a guest / dev id. A "#m..." mode suffix is stripped.
export function legionId(account: string): string {
  const id = String(account).split("#m")[0];
  if (!id || /\s/.test(id) || id.startsWith("g-") || id.startsWith("guest-")) return "";
  return id.startsWith("legion_") ? id : `legion_${id}`;
}

export async function call(method: "GET" | "POST", url: string, body?: unknown): Promise<any | null> {
  const h = hosted();
  if (!h) return null;
  try {
    const res = await fetch(url, {
      method,
      headers: { Authorization: `Bearer ${h.token}`, "Content-Type": "application/json" },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(8000),
    });
    const json: any = await res.json().catch((): null => null);
    if (!res.ok) console.warn(`[boxity] ${method} ${url.replace(h.api, "")} -> HTTP ${res.status}`);
    return res.ok ? json ?? {} : null;
  } catch (err) {
    console.warn("[boxity] call failed", (err as Error).message);
    return null;
  }
}
