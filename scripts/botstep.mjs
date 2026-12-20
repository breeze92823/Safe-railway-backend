// The scripted driver shared by the bot scripts: snapshot in, commands out.
const CAB_Z = 3.55
export function botStep(b, snap, send) {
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

