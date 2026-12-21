import express, { type Application } from "express";

import { authenticate } from "../boxity.js";
import { OPS_PER_CALL } from "./catalog.js";
import { adReward, applyOps, loadSave, videoState, watchVideo } from "./store.js";

// Iron Frontier Railway save API (Phase 10). Plain HTTP on the game server's Express app (no room
// needed: networking is a later phase). Small JSON both ways.
//   GET  /api/railway/save             -> { progress }
//   POST /api/railway/ops { ops: [...] } -> { progress, results: [{ id, ok, reason?, delta? }] }
// Signed-in Bloxity users only (guests keep their save in the browser). The account is the one
// the Bloxity API vouches for (`Authorization: Bearer <game token>`, src/boxity.ts); a userId in
// the query or body is ignored, so nobody can read or write another account. Every op is also
// checked against this server's prices, the saved wallet and the payout caps.
//   401 = no / refused token (the client keeps playing from its cache and retries later).

export function railwayRoutes(app: Application) {
  const json = express.json({ limit: "64kb" });

  app.get("/api/railway/save", async (req, res) => {
    const userId = await authenticate(req.headers.authorization);
    if (!userId) return res.status(401).json({ error: "auth" });
    try {
      res.json({ progress: await loadSave(userId), serverTime: Date.now() });
    } catch (err) {
      console.warn("[railway] load failed", err);
      res.status(503).json({ error: "load" });
    }
  });

  // Rewarded videos (src/platform/rewarded.ts): the client sends Boxity's one-time reward token; the server verifies it.
  app.get("/api/railway/video", async (req, res) => {
    const userId = await authenticate(req.headers.authorization);
    if (!userId) return res.status(401).json({ error: "auth" });
    try {
      res.json(await videoState(userId));
    } catch {
      res.status(503).json({ error: "load" });
    }
  });
  app.post("/api/railway/video", json, async (req, res) => {
    const userId = await authenticate(req.headers.authorization);
    if (!userId) return res.status(401).json({ error: "auth" });
    try {
      res.json(req.body?.kind === "cash" ? await adReward(userId, req.body?.rewardToken) : await watchVideo(userId, req.body?.id, req.body?.rewardToken));
    } catch (err) {
      console.warn("[railway] video failed", err);
      res.status(503).json({ error: "save" });
    }
  });

  app.post("/api/railway/ops", json, async (req, res) => {
    const userId = await authenticate(req.headers.authorization);
    if (!userId) return res.status(401).json({ error: "auth" });
    const ops = req.body?.ops;
    if (!Array.isArray(ops) || ops.length > OPS_PER_CALL) return res.status(400).json({ error: "ops" });
    // `run:` op ids belong to the crew room's own payouts (CrewRoom.payOut): a client can never send one.
    // (`chip:` ids and the chip_* kinds are the room's too: one account never writes another's save.)
    if (ops.some((o) => (typeof o?.id === "string" && /^(run|chip):/.test(o.id)) || (typeof o?.kind === "string" && o.kind.startsWith("chip_")))) return res.status(400).json({ error: "reserved" });
    try {
      res.json({ ...(await applyOps(userId, ops)), serverTime: Date.now() });
    } catch (err) {
      console.warn("[railway] save failed", err);
      res.status(503).json({ error: "save" });
    }
  });
}
