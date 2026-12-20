import cors from "cors";
import { defineServer, defineRoom, monitor, playground, WebSocketTransport } from "colyseus";

import { WorldRoom } from "./rooms/WorldRoom.js";
import { MAX_PAYLOAD_BYTES } from "./constants.js";
import { CrewRoom } from "./crew/CrewRoom.js";
import { HubRoom } from "./hub/HubRoom.js";
import { railwayRoutes } from "./railway/routes.js";

const server = defineServer({
  // saveProgress carries the owned boats/engines/trails/pets, over the default 4 KB message cap.
  transport: new WebSocketTransport({ maxPayload: MAX_PAYLOAD_BYTES }),

  rooms: {
    // The client calls joinOrCreate("world", ...). Progress is shared across rooms via Mongo.
    world: defineRoom(WorldRoom),
    crew: defineRoom(CrewRoom),
    hub: defineRoom(HubRoom),
  },

  express: (app) => {
    // Readiness/liveness probe required by Bloxity Legion.
    app.get("/health", (_req, res) => {
      res.sendStatus(200);
    });

    // Bloxity injects CLIENT_ORIGIN in deployed environments; wildcard
    // remains for local dev where the var isn't set.
    app.use(cors({
      origin: process.env.CLIENT_ORIGIN || "*",
      allowedHeaders: ["Content-Type", "Authorization"],
    }));

    // Iron Frontier Railway saves (src/railway/routes.ts).
    railwayRoutes(app);

    // Dev-only tooling -- never expose in production.
    if (process.env.NODE_ENV !== "production") {
      app.use("/monitor", monitor());
      app.use("/", playground());
    }
  },
});

export default server;
