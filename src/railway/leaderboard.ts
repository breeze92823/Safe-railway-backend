// Part D: the platform's leaderboards (Boxity draws the trophy button and the panel; the client declares the boards with
// leaderboard.define so the button shows). Scores are reported from HERE, from runs this server accepted, never from a client:
//   POST {BLOXITY_API_URL}/v1/leaderboards/hosted/{BLOXITY_GAME_ID}/report   Authorization: Bearer {BLOXITY_REPORT_TOKEN}
//   { boards, scores: [{ board, userId: 'legion_<id>', score }] }   (docs.bloxity.io "From your game server"; at most 200 a call)
// Boards (the client's LEADERBOARDS in src/config.js, same ids): best payout per route ('best' mode, kept for good) and outlaws
// caught this week ('sum', weekly). Without the three env vars (local dev, tests) nothing is sent. Reporting never blocks a save:
// scores are queued and sent in batches; a failed send is logged and dropped (the next run reports again).

export const BOARDS = [
  { id: "best-r1", label: "Best payout: Dust Flats", format: "compact", reset: "none" },
  { id: "best-r2", label: "Best payout: Red Rock Canyon", format: "compact", reset: "none" },
  { id: "best-r3", label: "Best payout: Silver Hills", format: "compact", reset: "none" },
  { id: "best-r4", label: "Best payout: High Trestle Line", format: "compact", reset: "none" },
  { id: "best-r5", label: "Best payout: Thunder Pass", format: "compact", reset: "none" },
  { id: "best-r6", label: "Best payout: Gold Coast Express", format: "compact", reset: "none" },
  { id: "outlaws-week", label: "Outlaws caught this week", mode: "sum", reset: "weekly" },
];
const MAX_PER_CALL = 200;
const FLUSH_MS = 3000;

type Score = { board: string; userId: string; score: number };
let queue: Score[] = [];
let timer: ReturnType<typeof setTimeout> | null = null;
let send: ((url: string, init: RequestInit) => Promise<Response>) | null = null;

const env = () => {
  const token = process.env.BLOXITY_REPORT_TOKEN;
  const game = process.env.BLOXITY_GAME_ID;
  const api = (process.env.BLOXITY_API_URL || "https://api.bloxity.io").replace(/\/$/, "");
  return token && game ? { token, url: `${api}/v1/leaderboards/hosted/${encodeURIComponent(game)}/report` } : null;
};

// Only legion_ identities rank; a mode suffix (#m...) is stripped. Dev ids ("Dev x") never reach a board.
export function boardUser(account: string): string {
  const id = String(account).split("#m")[0];
  if (!id || /\s/.test(id)) return "";
  return id.startsWith("legion_") ? id : `legion_${id}`;
}

// A run this server accepted for `account`: its payout on that route and the outlaws its crew caught.
export function reportRun(account: string, run: { route: number; paid?: number; stats?: { arrests?: number } }): void {
  const userId = boardUser(account);
  if (!userId || !env()) return;
  const paid = Math.max(0, Math.round(run.paid ?? 0));
  if (run.route >= 1 && run.route <= 6) queue.push({ board: `best-r${run.route}`, userId, score: paid });
  const caught = Math.max(0, Math.round(run.stats?.arrests ?? 0));
  if (caught > 0) queue.push({ board: "outlaws-week", userId, score: caught });
  timer ??= setTimeout(() => void flush(), FLUSH_MS);
}

export async function flush(): Promise<{ sent: number; ok: boolean }> {
  timer = null;
  const e = env();
  if (!e || !queue.length) return { sent: 0, ok: true };
  const batch = queue.splice(0, MAX_PER_CALL);
  if (queue.length) timer = setTimeout(() => void flush(), FLUSH_MS);
  try {
    const res = await (send ?? fetch)(e.url, {
      method: "POST",
      headers: { Authorization: `Bearer ${e.token}`, "Content-Type": "application/json" },
      body: JSON.stringify({ boards: BOARDS, scores: batch }),
    });
    if (!res.ok) console.warn(`[leaderboard] report refused: HTTP ${res.status}`);
    return { sent: batch.length, ok: res.ok };
  } catch (err) {
    console.warn("[leaderboard] report failed", err);
    return { sent: batch.length, ok: false };
  }
}

// Test seam: a fake fetch (null = the real one); clears the queue.
export function __setLeaderboardForTest(fn: ((url: string, init: RequestInit) => Promise<Response>) | null): void {
  send = fn;
  queue = [];
  if (timer) clearTimeout(timer);
  timer = null;
}
export const __queued = () => queue.length;
