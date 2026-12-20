import express, { type Application } from "express";

import { GUEST_ID_PREFIX } from "../constants.js";
import { OPS_PER_CALL, USER_ID_MAX } from "./catalog.js";
import { applyOps, loadSave } from "./store.js";

// Iron Frontier Railway save API (Phase 10). Plain HTTP on the game server's Express app (no room
// needed: networking is a later phase). Small JSON both ways.
//   GET  /api/railway/save?userId=      -> { progress }
//   POST /api/railway/ops { userId, ops: [...] } -> { progress, results: [{ id, ok, reason?, delta? }] }
// Signed-in Bloxity users only: guests (and empty ids) keep their save in the browser.
// The user id is taken from the client as the old world room did (no Bloxity token to verify
// yet); every op is still checked against this server's prices, the saved wallet and the payout
// caps, so a forged request cannot create money or items, only spend or claim within the rules.

function userIdOf(v: unknown): string {
  const id = typeof v === "string" ? v.trim().slice(0, USER_ID_MAX) : "";
  if (!id || id.startsWith(GUEST_ID_PREFIX) || id.startsWith("g-")) return "";
  return id;
}

export function railwayRoutes(app: Application) {
  const json = express.json({ limit: "64kb" });

  app.get("/api/railway/save", async (req, res) => {
    const userId = userIdOf(req.query.userId);
    if (!userId) return res.status(400).json({ error: "userId" });
    try {
      res.json({ progress: await loadSave(userId) });
    } catch (err) {
      console.warn("[railway] load failed", err);
      res.status(503).json({ error: "load" });
    }
  });

  app.post("/api/railway/ops", json, async (req, res) => {
    const userId = userIdOf(req.body?.userId);
    const ops = req.body?.ops;
    if (!userId) return res.status(400).json({ error: "userId" });
    if (!Array.isArray(ops) || ops.length > OPS_PER_CALL) return res.status(400).json({ error: "ops" });
    try {
      res.json(await applyOps(userId, ops));
    } catch (err) {
      console.warn("[railway] save failed", err);
      res.status(503).json({ error: "save" });
    }
  });
}
