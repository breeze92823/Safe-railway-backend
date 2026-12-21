import { installRoomReporter } from "./platform/roomReporter.js";
import { installStatReporter } from "./platform/stats.js";
import { installBadges } from "./platform/badges.js";
import { installEvents } from "./platform/events.js";
import { installVideoRewards } from "./platform/rewarded.js";
import { listen } from "@colyseus/tools";

import app from "./app.config.js";
import { connectDb } from "./db.js";

// Player-progress persistence (src/db.ts) connects before the room accepts
// players; connectDb() itself never throws or hangs (degrades to "no persistence").
await connectDb();

// Listens on PORT (or 2567).
await listen(app);
// Boxity hosting integrations (all no-ops outside a Boxity deployment).
installRoomReporter();
installStatReporter();
installBadges();
installEvents();
installVideoRewards();
