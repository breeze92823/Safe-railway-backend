// A headless crew mate who ropes a fallen seat: stands aboard (pose) and sends `rescue` for <targetSeat> every second
// for `secs`, printing the room's answers. node scripts/crew-rope.mjs <roomId> <targetSeat> [secs] [url]
import { Client } from '@colyseus/sdk'
import { writePose } from '../src/shared/crewSim.js'

const [roomId, target, secs = '20', url = 'ws://localhost:2567'] = process.argv.slice(2)
const room = await new Client(url).joinById(roomId, { dev: 'roper' })
for (const m of ['welcome', 'roster', 's', 'profiles', 'pong', 'left', 'restart', 'payout']) room.onMessage(m, () => {})
room.onMessage('ev', (l) => l.filter((e) => e.k === 'rescue' || e.k === 'fell').forEach((e) => console.log('event', JSON.stringify(e))))
room.onMessage('no', (m) => console.log('no', JSON.stringify(m)))
const pb = new Uint8Array(16)
setInterval(() => room.send('pose', pb.slice(0, writePose(new DataView(pb.buffer), 0, { flags: 8, car: 2, x: 0, y: 1.1, z: 0, yaw: 0, speed: 0 }))), 100)
const t = setInterval(() => room.send('cmd', { c: 'rescue', seat: Number(target) }), 1000)
setTimeout(() => (clearInterval(t), room.leave(), setTimeout(() => process.exit(0), 300)), Number(secs) * 1000)
