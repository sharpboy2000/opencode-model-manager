// Sends one fetch through an HTTP or SOCKS5 proxy.
// Bun's fetch takes an HTTP proxy directly. SOCKS5 goes through a loopback CONNECT bridge.
import http from "node:http"
import net from "node:net"
import { randomBytes } from "node:crypto"

const bridges = new Map()

function reader(socket) {
  let buffer = Buffer.alloc(0)
  let waiting
  const check = () => {
    if (!waiting || buffer.length < waiting.size) return
    const { size, resolve } = waiting
    waiting = undefined
    const head = buffer.subarray(0, size)
    buffer = buffer.subarray(size)
    resolve(head)
  }
  const onData = (chunk) => { buffer = Buffer.concat([buffer, chunk]); check() }
  const fail = (error) => waiting?.reject(error ?? new Error("SOCKS5 proxy closed the connection"))
  const onClose = () => fail()
  socket.on("data", onData)
  socket.on("error", fail)
  socket.on("close", onClose)
  return {
    take: (size) => new Promise((resolve, reject) => { waiting = { size, resolve, reject }; check() }),
    release: () => { socket.off("data", onData); socket.off("close", onClose); return buffer },
  }
}

async function socks5(proxy, host, port) {
  const socket = net.connect(Number(proxy.port || 1080), proxy.hostname)
  try {
    await new Promise((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject) })
    const read = reader(socket)
    const user = Buffer.from(decodeURIComponent(proxy.username))
    const pass = Buffer.from(decodeURIComponent(proxy.password))
    socket.write(user.length ? Buffer.from([5, 2, 0, 2]) : Buffer.from([5, 1, 0]))
    const [, method] = await read.take(2)
    if (method === 2) {
      socket.write(Buffer.concat([Buffer.from([1, user.length]), user, Buffer.from([pass.length]), pass]))
      if ((await read.take(2))[1] !== 0) throw new Error("SOCKS5 proxy rejected the username or password")
    } else if (method !== 0) throw new Error("SOCKS5 proxy needs a sign-in method that is not supported")
    const name = Buffer.from(host)
    // The proxy resolves the host name, so DNS follows the same route.
    socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([port >> 8, port & 255])]))
    const reply = await read.take(4)
    if (reply[1] !== 0) throw new Error(`SOCKS5 proxy could not reach the host (code ${reply[1]})`)
    const size = reply[3] === 1 ? 4 : reply[3] === 4 ? 16 : (await read.take(1))[0]
    await read.take(size + 2)
    return { socket, rest: read.release() }
  } catch (error) {
    socket.destroy()
    throw error
  }
}

async function bridge(proxyUrl) {
  const existing = bridges.get(proxyUrl)
  if (existing) return existing
  const proxy = new URL(proxyUrl)
  const token = randomBytes(16).toString("hex")
  const expected = "Basic " + Buffer.from(`ocmm:${token}`).toString("base64")
  const sockets = new Set()
  const entry = { url: "", lastError: "" }
  const failed = (error) => { entry.lastError = String(error?.message ?? error) }
  // Plain http:// targets arrive as ordinary requests, https:// targets as CONNECT.
  const server = http.createServer(async (req, res) => {
    if (req.headers["proxy-authorization"] !== expected) return res.writeHead(407).end()
    try {
      const target = new URL(req.url)
      const port = Number(target.port || 80)
      const { socket } = await socks5(proxy, target.hostname, port)
      const headers = { ...req.headers, connection: "close" }
      delete headers["proxy-authorization"]
      delete headers["proxy-connection"]
      const out = http.request({ method: req.method, path: target.pathname + target.search, headers, createConnection: () => socket }, (reply) => {
        res.writeHead(reply.statusCode, reply.headers)
        reply.pipe(res)
      })
      out.on("error", (error) => { failed(error); res.destroy() })
      res.on("close", () => socket.destroy())
      req.pipe(out)
    } catch (error) { failed(error); res.writeHead(502, { "x-ocmm-bridge": "failed" }).end() }
  })
  server.on("connect", async (req, client, head) => {
    sockets.add(client)
    client.on("close", () => sockets.delete(client))
    client.on("error", () => client.destroy())
    if (req.headers["proxy-authorization"] !== expected) return client.end("HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
    const at = req.url.lastIndexOf(":")
    try {
      const { socket, rest } = await socks5(proxy, req.url.slice(0, at), Number(req.url.slice(at + 1)))
      socket.on("error", () => client.destroy())
      client.on("close", () => socket.destroy())
      client.write("HTTP/1.1 200 Connection Established\r\n\r\n")
      if (rest.length) client.write(rest)
      if (head.length) socket.write(head)
      socket.pipe(client)
      client.pipe(socket)
    } catch (error) {
      failed(error)
      client.end("HTTP/1.1 502 Bad Gateway\r\n\r\n")
    }
  })
  await new Promise((resolve, reject) => { server.once("error", reject); server.listen(0, "127.0.0.1", resolve) })
  entry.url = `http://ocmm:${token}@127.0.0.1:${server.address().port}`
  entry.close = () => { for (const s of sockets) s.destroy(); server.close() }
  bridges.set(proxyUrl, entry)
  return entry
}

// Bun skips an explicit proxy when NO_PROXY matches the host, and the request silently goes direct.
function bypassed(host) {
  const list = (process.env.NO_PROXY ?? process.env.no_proxy ?? "").split(",").map((x) => x.trim().toLowerCase()).filter(Boolean)
  return list.some((x) => {
    const name = x.replace(/:\d+$/, "").replace(/^\*?\./, "")
    return x === "*" || host === name || host.endsWith("." + name)
  })
}

export async function proxyFetch(request, proxyUrl) {
  const scheme = new URL(proxyUrl).protocol
  const host = new URL(request.url).hostname.toLowerCase()
  if (bypassed(host)) throw new Error(`NO_PROXY includes ${host}, so the proxy would be skipped`)
  if (!["http:", "https:", "socks5:"].includes(scheme)) throw new Error(`Unsupported proxy type ${scheme}`)
  const entry = scheme === "socks5:" ? await bridge(proxyUrl) : undefined
  if (entry) entry.lastError = ""
  const response = await fetch(request, { proxy: entry?.url ?? proxyUrl }).catch((error) => {
    if (request.signal.aborted || /certificate/i.test(error.message)) throw error
    throw new Error(`Proxy connection failed: ${entry?.lastError || error.message}`)
  })
  if (response.headers.get("x-ocmm-bridge")) throw new Error(`Proxy connection failed: ${entry.lastError}`)
  return response
}

export function closeBridges() {
  for (const item of bridges.values()) item.close()
  bridges.clear()
}
