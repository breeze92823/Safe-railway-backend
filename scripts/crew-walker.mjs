// A headless crew member that only walks (a pose 10 times a second): for looking at the remote
// avatar in a browser, or loading a room. node scripts/crew-walker.mjs <roomId> [name] [car] [url]
import { Client } from '@colyseus/sdk'
import { writePose } from '../src/shared/crewSim.js'

const [roomId, name = 'walker', car = '2', url = 'ws://localhost:2567'] = process.argv.slice(2)
const room = await new Client(url).joinById(roomId, { dev: name })
for (const m of ['welcome', 'roster', 's', 'ev', 'profiles', 'pong', 'no', 'left', 'restart', 'payout']) room.onMessage(m, () => {})
console.log('seated', name)
const pb = new Uint8Array(16)
let ph = 0
const t0 = Date.now()
setInterval(() => {
  ph = (Date.now() - t0) / 1000
  // up and down the coach (z +-3 m, ~1.9 m/s) with a little sway across, facing the way it walks
  const z = Math.sin(ph * 0.65) * 3
  const vz = Math.cos(ph * 0.65)
  const n = writePose(new DataView(pb.buffer), 0, { flags: 8, car: Number(car), x: Math.sin(ph * 0.3) * 0.6, y: 1.1, z, yaw: vz > 0 ? 0 : Math.PI, speed: Math.abs(vz) * 1.95 })
  room.send('pose', pb.slice(0, n))
}, 100)
process.on('SIGINT', () => room.leave().then(() => process.exit(0)))
