// A bad-network proxy for the crew room (Phase 13b): HTTP and websocket pass through to the real
// server with added delay, jitter and stalls, and every byte is counted per websocket.
//   node scripts/netem.mjs --target 2567 --port 2570 --delay 120 --jitter 60 --stall 0.02
// --delay/--jitter (ms, each direction), --stall = chance per message of holding that direction
// 150-700 ms (what packet loss looks like on top of TCP). Exports `startNetem` for crew-bots.mjs.
import http from 'node:http'
import { WebSocketServer, WebSocket } from 'ws'

export function startNetem({ target = 2567, port = 2570, delay = 0, jitter = 0, stall = 0 } = {}) {
  const stats = { sockets: [] }
  const server = http.createServer((req, res) => {
    const p = http.request({ host: '127.0.0.1', port: target, path: req.url, method: req.method, headers: req.headers }, (r) => {
      res.writeHead(r.statusCode, r.headers)
      r.pipe(res)
    })
    p.on('error', () => res.writeHead(502).end())
    req.pipe(p)
  })
  const wss = new WebSocketServer({ noServer: true })
  server.on('upgrade', (req, socket, head) => {
    wss.handleUpgrade(req, socket, head, (client) => {
      const up = new WebSocket(`ws://127.0.0.1:${target}${req.url}`, { headers: { origin: req.headers.origin ?? '' } })
      const st = { url: req.url.split('?')[0], upBytes: 0, downBytes: 0, upMsgs: 0, downMsgs: 0, t0: Date.now(), t1: 0 }
      stats.sockets.push(st)
      const queue = { up: [], down: [] }
      const hold = { up: 0, down: 0 }
      // Messages keep their order: each is released at max(own due time, the previous one's).
      const lane = (dir, to, count) => (data, isBinary) => {
        st[dir + 'Bytes'] += data.length
        st[dir + 'Msgs']++
        let due = Date.now() + delay + (Math.random() * 2 - 1) * jitter
        if (stall && Math.random() < stall) hold[dir] = Math.max(hold[dir], Date.now() + 150 + Math.random() * 550)
        due = Math.max(due, hold[dir], queue[dir].at(-1)?.due ?? 0)
        const item = { due, data, isBinary }
        queue[dir].push(item)
        setTimeout(() => {
          const i = queue[dir].indexOf(item)
          if (i >= 0) queue[dir].splice(i, 1)
          if (to.readyState === WebSocket.OPEN) to.send(data, { binary: isBinary })
        }, Math.max(0, due - Date.now()))
      }
      const pending = []
      client.on('message', (d, b) => (up.readyState === WebSocket.OPEN ? lane('up', up)(d, b) : pending.push([d, b])))
      up.on('open', () => pending.splice(0).forEach(([d, b]) => lane('up', up)(d, b)))
      up.on('message', lane('down', client))
      const end = () => {
        st.t1 ||= Date.now()
        try { client.close() } catch {}
        try { up.close() } catch {}
      }
      client.on('close', end)
      up.on('close', end)
      client.on('error', end)
      up.on('error', end)
    })
  })
  return new Promise((resolve) =>
    server.listen(port, () => resolve({ port, stats, close: () => { wss.clients.forEach((c) => c.terminate()); server.close() } })),
  )
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}` || process.argv[1]?.endsWith('netem.mjs')) {
  const a = Object.fromEntries(process.argv.slice(2).reduce((acc, v, i, all) => (v.startsWith('--') ? [...acc, [v.slice(2), Number(all[i + 1])]] : acc), []))
  const n = await startNetem(a)
  console.log('netem on', n.port, '->', a.target ?? 2567, a)
}
