// Two headless crew members hammering the engine controls (door, valve, shovel) and firing (as fast as the room allows) for a few seconds,
// to prove the audio caps hold when the others are loud. node scripts/crew-storm.mjs <roomId> [seconds] [url]
import { Client } from '@colyseus/sdk'

const [roomId, secs = '8', url = 'ws://localhost:2567'] = process.argv.slice(2)
const rooms = await Promise.all(['stormA', 'stormB'].map((n) => new Client(url).joinById(roomId, { dev: n })))
for (const r of rooms) for (const m of ['welcome', 'roster', 's', 'ev', 'profiles', 'pong', 'no', 'left', 'restart', 'payout']) r.onMessage(m, () => {})
let on = false
const t = setInterval(() => {
  on = !on
  rooms[0].send('cmd', { c: 'door', on })
  rooms[1].send('cmd', { c: 'valve', on })
  rooms[0].send('cmd', { c: 'shovel', clean: on })
  rooms[1].send('cmd', { c: 'shovel', clean: !on })
  rooms[0].send('cmd', { c: 'fire', gun: 'revolver' })
  rooms[1].send('cmd', { c: 'fire', gun: 'rifle' })
}, 50)
setTimeout(() => {
  clearInterval(t)
  rooms.forEach((r) => r.leave())
  setTimeout(() => process.exit(0), 300)
}, Number(secs) * 1000)
