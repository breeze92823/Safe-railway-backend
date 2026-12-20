// A headless crew mate lying on the ground at an absolute world point (a fallen player, for the lasso).
// node scripts/crew-faller.mjs <roomId> <x> <y> <z> [secs] [url]
import { Client } from '@colyseus/sdk'
import { writePose } from '../src/shared/crewSim.js'

const [roomId, x, y, z, secs = '60', url = 'ws://localhost:2567'] = process.argv.slice(2)
const room = await new Client(url).joinById(roomId, { dev: 'faller' })
for (const m of ['welcome', 'roster', 's', 'profiles', 'pong', 'left', 'restart', 'payout', 'no']) room.onMessage(m, () => {})
room.onMessage('ev', (l) => l.filter((e) => e.k === 'rescue' || e.k === 'fell').forEach((e) => console.log('event', JSON.stringify(e))))
const pb = new Uint8Array(16)
setInterval(() => room.send('pose', pb.slice(0, writePose(new DataView(pb.buffer), 0, { flags: 8 | 16, car: 0, x: Number(x), y: Number(y), z: Number(z), yaw: 0, speed: 0 }))), 100)
setTimeout(() => (room.leave(), setTimeout(() => process.exit(0), 300)), Number(secs) * 1000)
