// Plays one crew run with 1-3 headless clients over a (bad) network and reports what a phone
// would see: snapshot gaps, jitter, bytes per second up and down per client, the payout.
//   (server running on 2567)  node scripts/crew-bots.mjs --bots 3 --delay 120 --jitter 60 --stall 0.02 --scale 6
// Needs the server started with NODE_ENV unset (dev auth + timeScale).
import { Client } from '@colyseus/sdk'
import { startNetem } from './netem.mjs'
import { decodeSnap, newSnap, writePose } from '../src/shared/crewSim.js'
import { botStep } from './botstep.mjs'

const arg = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith('--') ? [...acc, [v.slice(2), Number(all[i + 1])]] : acc), []))
const N = arg.bots ?? 3
const SCALE = arg.scale ?? 6
const net = await startNetem({ target: arg.target ?? 2567, port: arg.port ?? 2570, delay: arg.delay ?? 0, jitter: arg.jitter ?? 0, stall: arg.stall ?? 0 })
const stamp = Date.now().toString(36)

const client = new Client(`ws://localhost:${net.port}`)
const bots = []
let room0 = null
for (let i = 0; i < N; i++) {
  const room = room0 ? await client.joinById(room0, { dev: `bot${i}-${stamp}` }) : await client.create('crew', { dev: `bot${i}-${stamp}`, timeScale: SCALE })
  room0 ??= room.roomId
  const b = { room, i, snaps: 0, last: 0, gaps: [], rtts: [], payout: null, sent: {}, shovelAt: 0, legSeen: 0, waitUntil: 0, leaving: false, seat: -1, ev: 0 }
  room.onMessage('welcome', (m) => (b.seat = m.seat))
  room.onMessage('roster', () => {}); room.onMessage('no', () => {}); room.onMessage('left', () => {}); room.onMessage('restart', () => {})
  room.onMessage('pong', (m) => b.rtts.push(Date.now() - m.t))
  room.onMessage('payout', (m) => (b.payout = m))
  const snap = newSnap()
  room.onMessage('ev', (m) => (b.ev += m.length)); room.onMessage('profiles', () => {})
  room.onMessage('s', (bytes) => {
    if (!decodeSnap(bytes, snap)) return
    const now = performance.now()
    if (b.last) b.gaps.push(now - b.last)
    b.last = now
    b.snaps++
    if (b.i === 0) botStep(b, snap, (m) => room.send('cmd', m)) // one bot drives, the rest stand by
  })
  setInterval(() => room.send('ping', { t: Date.now() }), 1000)
  // The two passengers also shoot (about 6 a second each) and try for the same rope: the loud case.
  if (i > 0) setInterval(() => { room.send('cmd', { c: 'fire', gun: i === 1 ? 'revolver' : 'rifle' }); room.send('cmd', { c: 'claim', kind: 'rider', id: 1 }) }, 160)
  // Every bot walks up and down its coach (10 poses a second, like a phone would send).
  const pb = new Uint8Array(16)
  let ph = i
  setInterval(() => {
    ph += 0.1
    const n = writePose(new DataView(pb.buffer), 0, { flags: 8, car: 2, x: Math.sin(ph * 0.7) * 0.8, y: 1.1, z: Math.sin(ph) * 3, yaw: ph, speed: 2 })
    room.send('pose', pb.slice(0, n))
  }, 100)
  bots.push(b)
}
const t0 = Date.now()
while (!bots[0].payout && Date.now() - t0 < 240000) await new Promise((r) => setTimeout(r, 250))
const secs = (Date.now() - t0) / 1000
const pct = (a, p) => (a.length ? [...a].sort((x, y) => x - y)[Math.min(a.length - 1, Math.floor(a.length * p))] : 0)
console.log(`\nrun over in ${secs.toFixed(1)} s real (x${SCALE}), payout:`, bots[0].payout ? JSON.stringify(bots[0].payout.paid) : 'NONE')
for (const b of bots) {
  const st = net.stats.sockets[b.i]
  const dur = ((st.t1 || Date.now()) - st.t0) / 1000
  console.log(`bot${b.i} seat ${b.seat}: ${b.snaps} snaps, gap p50 ${pct(b.gaps, 0.5).toFixed(0)} ms p99 ${pct(b.gaps, 0.99).toFixed(0)} ms max ${Math.max(0, ...b.gaps).toFixed(0)} ms, rtt p50 ${pct(b.rtts, 0.5)} ms, up ${(st.upBytes / dur).toFixed(0)} B/s (${st.upMsgs} msgs), down ${(st.downBytes / dur).toFixed(0)} B/s (${st.downMsgs} msgs)`)
}
for (const b of bots) b.room.leave()
setTimeout(() => process.exit(0), 300)
