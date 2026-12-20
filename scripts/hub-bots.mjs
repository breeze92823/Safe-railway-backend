// Fills the hub with walking bots (dev only): node scripts/hub-bots.mjs [count=8] [url=ws://localhost:2567] [seconds=600]
// Bot 0 stands on platform 2 and opens a DUO (a green slot to join); the others wander the plaza.
import { Client } from "@colyseus/sdk";

const n = Number(process.argv[2] || 8);
const url = process.argv[3] || "ws://localhost:2567";
const secs = Number(process.argv[4] || 600);
const names = ["Dusty", "Maverick", "Sundance", "Calamity", "Tex", "Juniper", "Wrangler", "Bandit", "Marshal", "Prairie", "Cinder", "Rustle"];
const bots = [];
const http = url.replace(/^ws/, "http");
// crews open after Old Gus's lesson: skip it for the bots (and for the dev user named by the 5th argument)
for (const id of [...Array(n).keys()].map((i) => `bot-${i}`).concat(process.argv[5] ? [process.argv[5]] : []))
  await fetch(`${http}/api/railway/ops`, { method: "POST", headers: { "Content-Type": "application/json", Authorization: `Dev ${id}` }, body: JSON.stringify({ ops: [{ id: `skip-${id}`, kind: "skip" }] }) }).catch(() => {});
for (let i = 0; i < n; i++) {
  const room = await new Client(url).joinOrCreate("hub", { dev: `bot-${i}`, name: names[i % names.length] + (i >= names.length ? i : "") });
  const b = { room, x: 0, z: 12, tx: (Math.random() - 0.5) * 60, tz: 0 + Math.random() * 20, idx: -1, yaw: 0 };
  room.onMessage("welcome", (m) => ((b.idx = m.idx), (b.x = m.x), (b.z = m.z), (b.layout = m.layout)));
  for (const t of ["roster", "slots", "p", "em", "no", "go", "whistle"]) room.onMessage(t, () => {});
  bots.push(b);
}
await new Promise((r) => setTimeout(r, 800));
const P = bots[0].layout?.platforms ?? [];
if (P[1]) bots[0].tx = P[1].x, bots[0].tz = P[1].z, (bots[0].lead = true);
const t0 = Date.now();
const iv = setInterval(() => {
  for (const [i, b] of bots.entries()) {
    const dx = b.tx - b.x, dz = b.tz - b.z, d = Math.hypot(dx, dz);
    if (d < 0.5) {
      if (b.lead) {
        b.room.send("choose", { slot: 1, size: 2, route: 1 });
      } else (b.tx = (Math.random() - 0.5) * 70), (b.tz = Math.random() * 24 - 4);
    } else (b.x += (dx / d) * 0.45), (b.z += (dz / d) * 0.45), (b.yaw = Math.atan2(dx, dz) + Math.PI * 2);
    b.room.send("m", [b.x, b.z, b.yaw % (Math.PI * 2), d < 0.5 ? 0 : 4.5, 1]);
  }
  if (Date.now() - t0 > secs * 1000) (clearInterval(iv), process.exit(0));
}, 100);
console.log(`${n} hub bots on ${url}`);
