// Plays one crew run with 1-3 headless clients over a (bad) network and reports what a phone
// would see: snapshot gaps, jitter, bytes per second up and down per client, the payout.
//   (server running on 2567)  node scripts/crew-bots.mjs --bots 3 --delay 120 --jitter 60 --stall 0.02 --scale 6
// Needs the server started with NODE_ENV unset (dev auth + timeScale).
import { Client } from '@colyseus/sdk'
import { startNetem } from './netem.mjs'

const arg = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith('--') ? [...acc, [v.slice(2), Number(all[i + 1])]] : acc), []))
const N = arg.bots ?? 3
const SCALE = arg.scale ?? 6
const CAB_Z = 3.55
const net = await startNetem({ target: arg.target ?? 2567, port: arg.port ?? 2570, delay: arg.delay ?? 0, jitter: arg.jitter ?? 0, stall: arg.stall ?? 0 })
const stamp = Date.now().toString(36)

function botStep(b, snap, send) {
  if (snap.run.state !== 'running') return
  const t = snap.t
  const dist = snap.st.s0 - (snap.s - CAB_Z)
  const v = snap.v
  const e = snap.e
  const once = (k, val, m) => { if (b.sent[k] !== val) { b.sent[k] = val; send(m) } }
  if (snap.st.stopped && snap.run.leg !== b.legSeen) { b.legSeen = snap.run.leg; b.waitUntil = t + 4; b.leaving = false; send({ c: 'buyCoal' }) }
  if (snap.st.stopped && t < b.waitUntil) { once('th', 0, { c: 'throttle', v: 0 }); once('br', 1, { c: 'brake', v: 1 }) }
  else {
    if (snap.st.stopped) b.leaving = true
    if (b.leaving && dist < -8) b.leaving = false
    const target = b.leaving || dist < -3 ? 15 : dist > 0 ? Math.min(15, Math.sqrt(2 * 0.55 * Math.max(0, dist - 0.6))) : 0
    let th = 0.25, br = 0
    if (v < target - 0.5) th = 0.8
    else if (v > target + 0.3) { th = 0; br = Math.min(1, (v - target) * 0.5 + (target < 3 ? 0.4 : 0.1)) }
    once('th', +th.toFixed(2), { c: 'throttle', v: th }); once('br', +br.toFixed(2), { c: 'brake', v: br })
  }
  if (t >= b.shovelAt && e.f < 0.4 && e.c > 0 && e.p < 0.75) { b.shovelAt = t + 2.2; send({ c: 'door', on: true }); send({ c: 'shovel', clean: true }); send({ c: 'door', on: false }) }
  once('valve', e.w < 0.6, { c: 'valve', on: e.w < 0.6 })
  if (e.p > 0.86) send({ c: 'door', on: true }); else if (e.d && e.p < 0.8) send({ c: 'door', on: false })
}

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
  room.onMessage('snap', (snap) => {
    const now = performance.now()
    if (b.last) b.gaps.push(now - b.last)
    b.last = now
    b.snaps++
    b.ev += snap.ev?.length ?? 0
    if (b.i === 0) botStep(b, snap, (m) => room.send('cmd', m)) // one bot drives, the rest stand by
  })
  setInterval(() => room.send('ping', { t: Date.now() }), 1000)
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
