// A headless engineer: joins a room and drives it (the same rules as crew-bots). node scripts/crew-driver.mjs <roomId> [name] [url]
import { Client } from '@colyseus/sdk'
import { decodeSnap, newSnap } from '../src/shared/crewSim.js'
import { botStep } from './botstep.mjs'

const [roomId, name = 'driver', url = 'ws://localhost:2567'] = process.argv.slice(2)
const room = await new Client(url).joinById(roomId, { dev: name })
for (const m of ['welcome', 'roster', 'ev', 'profiles', 'pong', 'no', 'left', 'restart', 'payout']) room.onMessage(m, () => {})
const snap = newSnap()
const b = { sent: {}, shovelAt: 0, legSeen: 0, waitUntil: 0, leaving: false }
room.onMessage('s', (bytes) => decodeSnap(bytes, snap) && botStep(b, snap, (m) => room.send('cmd', m)))
console.log('driving as', name)
process.on('SIGINT', () => room.leave().then(() => process.exit(0)))
