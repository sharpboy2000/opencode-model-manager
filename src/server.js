import { randomUUID } from "node:crypto"
import { readFile } from "node:fs/promises"
import { Plugin } from "@opencode/plugin"
import { backups } from "./backup.js"
import { connect, movesOn } from "./connect.js"
import { clean, diagnose } from "./diagnose.js"
import { listModels } from "./discover.js"
import { inGroup, modelGroups, original } from "./groups.js"
import { bareModel, describe, modelKey, providerTools, STAGE, writesText } from "./providers.js"
import { allProviders, BLOCKS } from "./config.js"
import { askAddress, freeID } from "./manual.js"
import { closeBridges, proxyFetch } from "./proxy.js"

const ID = "opencode-model-manager"
const DIRECT = "direct"
const HISTORY = 20 // results kept for each model and route
const WORKERS = 20 // tests at once
const PER_PROVIDER = 2 // tests at once for one provider, so a big run does not cause rate limits
const RATE_WAITS_MS = [5000, 15000] // how long a provider rests after it says there are too many requests
const SAVE_MS = 15000 // how often a run saves the working models it found, and what is left of it
const LIMIT_S = 30 // how long a test waits for the whole answer, unless the user chose another limit
const SEND_MS = 10000 // time OpenCode may take before it sends the request
const SILENT_MS = 60000 // how long a smart group waits for an answer to begin, before its next model takes over
const PING_URL = "https://www.gstatic.com/generate_204"

const any = { type: "object" }
const method = { input: any, output: any }
const contract = {
  id: ID,
  methods: {
    state: method, poll: method, start: method, stop: method, use: method,
    saveGroup: method, removeGroup: method, saveOrder: method, saveProxy: method, removeProxy: method, resume: method, forget: method, ping: method, backup: method,
    find: method, addFound: method, tryAddress: method, nameModels: method, addManual: method, closeManual: method, openBackup: method, closeBackup: method, addBackup: method,
  },
  events: {
    moved: { schema: any }, // a chat went on through another connection
    switched: { schema: any }, // a smart group went on with another model
  },
}

function proxyUrl(proxy) {
  const auth = proxy.user ? `${encodeURIComponent(proxy.user)}:${encodeURIComponent(proxy.pass ?? "")}@` : ""
  const host = proxy.host.includes(":") ? `[${proxy.host}]` : proxy.host
  return `${proxy.type}://${auth}${host}:${proxy.port}`
}

const { version } = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"))
const alive = (pid) => { try { return process.kill(pid, 0) } catch { return false } }
const shortName = (id) => id.split("/").pop().toLowerCase()

export default Plugin.define({
  id: ID,
  async setup(ctx) {
    const { storage, session } = ctx
    // Storage is shared by every open project, so it is read again instead of cached.
    const proxies = async () => (await storage.get("proxies")) ?? []
    const routes = async () => (await storage.get("routes")) ?? {}
    /** The user's order of the connections, and whether a chat may go on through the next one when its own fails. */
    async function connections() {
      const saved = (await storage.get("connections")) ?? {}
      const ids = [DIRECT, ...(await proxies()).map((item) => item.id)]
      const order = [...(saved.order ?? []).filter((id) => ids.includes(id)), ...ids.filter((id) => !saved.order?.includes(id))]
      return { order, inChat: !!saved.inChat, skip: (saved.skip ?? []).filter((id) => ids.includes(id)) }
    }
    let writing = Promise.resolve()
    const update = (key, initial, change) => {
      const work = writing.then(async () => storage.set(key, change((await storage.get(key)) ?? initial)))
      writing = work.catch(() => {})
      return work
    }

    const tools = { ...providerTools(ctx), knownIDs: () => [] }
    const backup = backups({ ctx, tools, proxies, routes, update })

    const groups = modelGroups({ ctx, tools, update, moved: async (data) => { await rpc?.events.emit("switched", data).catch(() => {}) } })

    const found = new Map() // models a provider offers and OpenCode does not list yet
    let manual // the provider being typed in, with its key and models
    const candidates = { models: () => found, restore: backup.candidates, manual: () => manual?.models ?? new Map() }
    let staged = [] // providers that exist only while such models are tested
    let known = () => new Map() // what OpenCode's own list says about a model name, whoever serves it
    const staging = await ctx.provider.transform((editor) => {
      const records = editor.list()
      tools.knownIDs = () => records.map((record) => record.provider.id)
      let names
      known = () => (names ??= new Map(records.flatMap((record) => [...record.models.values()].map((model) => [shortName(model.id), model]))))
      for (const item of [...staged, ...groups.records()]) editor.add(item)
    })
    /** Makes models that are not added yet usable for a test, in memory only. */
    async function stage(items) {
      staged = [...Map.groupBy(items, (item) => item.model.providerID)].map(([id, group]) => {
        const { integrationID, canonical, ...info } = group[0].provider
        const settings = { ...info.settings, ...(group[0].key ? { apiKey: group[0].key } : {}) }
        return {
          info: { ...info, id: STAGE + id, name: "Model Manager test", activation: "enabled", settings },
          models: group.map((item) => ({ ...item.model, providerID: STAGE + id, enabled: true })),
        }
      })
      await ctx.provider.reload()
    }

    const probes = new Map() // test session -> the test it runs now
    let run // the current or last test run
    let rpc

    async function urlFor(route) {
      if (!route || route === DIRECT) return
      const proxy = (await proxies()).find((item) => item.id === route)
      // Going direct here would send the request over the wrong network.
      if (!proxy) throw new Error("The proxy chosen for this model was removed")
      return proxyUrl(proxy)
    }
    async function routeFor(model) {
      const all = await routes()
      return all[modelKey(model.providerID, model.id)] ?? all[model.providerID] ?? DIRECT
    }
    const senderFor = async (route) => sender(await urlFor(route))
    /** Sends a chat's request. The connection that worked is remembered for the model. */
    async function chat(event) {
      const { providerID, id } = original(event.model) // a group's model uses the connection of the model behind it
      const own = await routeFor({ providerID, id })
      const { order, inChat, skip } = await connections()
      if (!inChat) {
        const url = await urlFor(own)
        if (url) event.response = await proxyFetch(event.request, url)
        return
      }
      const { response, route } = await connect(event.request, [own, ...order.filter((id) => id !== own && !skip.includes(id))], senderFor)
      event.response = response
      if (route === own) return
      await update("routes", {}, (old) => ({ ...old, [modelKey(providerID, id)]: route }))
      await rpc?.events.emit("moved", { providerID, id, route }).catch(() => {})
    }

    /** Gives up on a model that does not begin to answer, so the next one of its group can. */
    async function patiently(event) {
      const late = new AbortController()
      const { request } = event
      event.request = new Request(request, { signal: AbortSignal.any([request.signal, late.signal]) })
      const timer = setTimeout(() => late.abort(), SILENT_MS)
      try {
        await chat(event)
        event.response ??= await fetch(event.request)
      } catch (error) {
        if (request.signal.aborted) throw error
        // An error thrown here would end the chat. A failed answer lets OpenCode try again, and that try goes to the next model.
        const message = late.signal.aborted ? "The model timed out" : clean(error)
        event.response = Response.json({ error: { message } }, { status: late.signal.aborted ? 504 : 502 })
      } finally { clearTimeout(timer) }
    }

    await groups.hooks()
    await session.hook("http.request", async (event) => {
      const probe = probes.get(event.sessionID)
      if (!probe) return inGroup(event.model) && await groups.smart(event.model.providerID) ? patiently(event) : chat(event)
      const url = await urlFor(probe.route)
      probe.begin()
      event.request = new Request(event.request, { signal: AbortSignal.any([event.request.signal, probe.signal]) })
      if (url) event.response = await proxyFetch(event.request, url)
      // OpenCode repeats a request that cannot connect until the time limit. A test needs the first error.
      else event.response = await fetch(event.request)
    })
    await session.hook("http.response", (event) => {
      const probe = probes.get(event.sessionID)
      if (!probe) return
      probe.status = event.response.status
      if (!event.response.body) return
      const timed = event.response.body.pipeThrough(new TransformStream({
        transform(chunk, controller) { probe.first ??= performance.now(); controller.enqueue(chunk) },
      }))
      event.response = new Response(timed, event.response)
    })
    // WebSocket requests skip the hook above, so a chosen proxy cannot be used for them.
    await session.hook("experimental.ws.handshake", async (event) => {
      const probe = probes.get(event.sessionID)
      probe?.begin()
      const route = probe ? probe.route : await routeFor(original(event.model))
      if (route !== DIRECT) throw new Error("This provider uses WebSocket, which cannot go through a proxy yet")
    })
    await session.hook("retry", (event) => {
      if (probes.has(event.sessionID)) event.decision = { retry: false }
    })

    async function testOne(sessionID, model, route) {
      const { limit } = run
      const late = new AbortController()
      const abort = AbortSignal.any([late.signal, run.abort.signal])
      let timer = setTimeout(() => late.abort(), limit * 1000 + SEND_MS)
      // The limit counts from the request, so a busy computer does not make a model look slow.
      const probe = {
        route, signal: abort,
        begin() { probe.sent = performance.now(); clearTimeout(timer); timer = setTimeout(() => late.abort(), limit * 1000) },
      }
      probes.set(sessionID, probe)
      const start = performance.now()
      let message = ""
      try {
        await session.switchModel({ sessionID, model })
        const stopped = new Promise((_, reject) => abort.addEventListener("abort", () => reject(new Error(`No answer within ${limit} seconds`)), { once: true }))
        await Promise.race([session.generate({ sessionID, prompt: "Reply with the single word OK." }, { signal: abort }), stopped])
        if (route !== DIRECT && !probe.sent) message = "This provider does not send its requests in a way that can use a proxy"
      } catch (error) { message = clean(error) }
      clearTimeout(timer)
      probes.delete(sessionID)
      if (late.signal.aborted && message) message = `No answer within ${limit} seconds`
      const since = (time) => (time ? Math.round(time - (probe.sent ?? start)) : null)
      const result = { at: Date.now(), ok: !message, first: since(probe.first), total: since(performance.now()) }
      return message ? { ...result, status: probe.status ?? null, code: late.signal.aborted ? "timeout" : diagnose(probe.status, message), limit, message } : result
    }

    /** Notes that one job of a model ended. When it was the last one, a model that works and is not added yet waits to be added. */
    function finished(current, { model }, route, result) {
      const key = modelKey(model.providerID, model.id)
      const item = current.models.get(key)
      if (result?.ok && !(item.best?.total <= result.total)) item.best = { route, total: result.total }
      if (--item.jobs) return
      if (current.add && !item.listed && item.best) current.good.push({ providerID: model.providerID, id: model.id, route: item.best.route })
      else current.models.delete(key)
    }
    /** Adds the working models found since the last time. */
    async function addGood(current, last = false) {
      const models = current.good
      const only = last && current.extras && !current.saves
      if (!current.add || !(models.length || only)) return
      current.good = []
      try {
        // One run keeps one copy of the config as it was before it.
        const out = await adders[current.from]({ models, extras: current.extras, copied: current.saves > 0 })
        current.saves++
        current.added += out.added
        current.copy ??= out.copy
        current.keys += out.keys ?? 0
        current.proxies += out.proxies ?? 0
        current.failed = [...new Set([...current.failed, ...(out.failed ?? [])])]
        for (const model of models) current.models.delete(modelKey(model.providerID, model.id))
      } catch (error) {
        current.good = [...models, ...current.good]
        current.error = clean(error)
      }
    }
    /** Keeps what is left of a run, so it can go on after OpenCode was closed. The models of a file or of a typed key are not kept. */
    async function keepJob(current, at = Date.now()) {
      if (!current.add || current.from !== "models") return
      const models = [...current.models.values()].filter((item) => !item.listed).map(({ providerID, id }) => ({ providerID, id }))
      const { routes, first, limit } = current
      await storage.set("job", { at, pid: process.pid, models, routes, first, limit })
    }
    async function work(current) {
      let saving = Promise.resolve()
      const save = () => { saving = saving.then(async () => { await addGood(current); await keepJob(current) }).catch((error) => { current.error = clean(error) }) }
      save()
      const timer = setInterval(save, SAVE_MS)
      try { await test(current) } finally { clearInterval(timer) }
      await saving
      if (current.closing) return keepJob(current, 0)
      // A stopped comparison still adds the models that already worked through one connection.
      for (const { providerID, id, listed, jobs, best } of current.models.values()) if (jobs && best && !listed) current.good.push({ providerID, id, route: best.route })
      await addGood(current, true)
      if (current.from === "models" && current.add) await storage.remove("job")
      current.active = false
      if (current.release) { manual = undefined; await backup.close() }
    }
    async function test(current) {
      const busy = new Map()
      const slow = new Map() // provider -> when it may be asked again, one request at a time from then on
      const next = () => {
        const at = current.queue.findIndex(({ model: { providerID } }) => {
          const until = slow.get(providerID)
          return until === undefined ? (busy.get(providerID) ?? 0) < PER_PROVIDER : Date.now() >= until && !busy.get(providerID)
        })
        return at < 0 ? undefined : current.queue.splice(at, 1)[0]
      }
      const worker = async () => {
        let sessionID
        // A busy job can come back to the queue, so a worker stays until every test is done.
        while (!current.abort.signal.aborted && current.done < current.total) {
          const job = next()
          if (!job) { await new Promise((resolve) => setTimeout(resolve, 100)); continue }
          const { model, ref, routes: [route, ...others] } = job
          let again = false
          let result
          busy.set(model.providerID, (busy.get(model.providerID) ?? 0) + 1)
          try {
            if (!sessionID) {
              const made = await session.create({ title: "Model Manager test", model: ref })
              sessionID = made.id
              current.sessions.push(sessionID)
              await update("sessions", [], (list) => [...list, { id: sessionID, at: Date.now() }])
            }
            result = await testOne(sessionID, ref, route)
            if (current.abort.signal.aborted) break
            const wait = result.code === "rate" ? RATE_WAITS_MS[job.waits ?? 0] : undefined
            if (wait) {
              slow.set(model.providerID, Date.now() + wait)
              current.queue.push({ ...job, waits: (job.waits ?? 0) + 1 })
              again = true
              continue
            }
            const key = modelKey(model.providerID, model.id)
            await update(`result/${key}`, {}, (old) => ({ ...old, [route]: [result, ...(old[route] ?? [])].slice(0, HISTORY) }))
            current.changed.push(key)
            if (!result.ok && others.length && (!current.first || movesOn(result))) {
              current.queue.unshift({ ...job, routes: others, waits: 0 })
              again = true
            } else if (result.ok && current.first && route !== DIRECT && job.listed) {
              // What the user chose for a model stays.
              await update("routes", {}, (old) => (old[key] ?? old[model.providerID] ? old : { ...old, [key]: route }))
            }
            // A request that was cut off may still hold its session.
            if (result.code === "timeout") { await drop([sessionID]); sessionID = undefined }
          } catch (error) { current.error = clean(error) }
          finally {
            busy.set(model.providerID, busy.get(model.providerID) - 1)
            if (!again && !(current.abort.signal.aborted && !result)) {
              current.done++
              finished(current, job, route, result)
            }
          }
        }
      }
      await Promise.all(Array.from({ length: Math.min(WORKERS, current.queue.length) }, worker))
      await drop(current.sessions)
      if (staged.length) await stage([])
    }
    async function drop(ids) {
      const gone = new Set(ids)
      for (const sessionID of gone) await session.remove({ sessionID }).catch(() => {})
      await update("sessions", [], (list) => list.filter((item) => !gone.has(item.id)))
    }

    // Test sessions left by a run that OpenCode closed in the middle. A newer one may belong to another open project.
    const left = ((await storage.get("sessions")) ?? []).filter((item) => item.at < Date.now() - 3600000)
    if (left.length) await drop(left.map((item) => item.id))

    const visible = ({ pass, ...proxy }) => ({ ...proxy, hasPass: !!pass })
    const progress = () => (run ? { active: run.active, done: run.done, total: run.total, error: run.error, sessions: run.sessions, add: run.add, added: run.added, from: run.from, copy: run.copy, keys: run.keys, proxies: run.proxies, failed: run.failed }
      : { active: false, done: 0, total: 0, error: "", sessions: [], add: false, added: 0 })
    /** A run that OpenCode closed in the middle. A fresh one still works, maybe in another open project. */
    const leftJob = async () => {
      const job = await storage.get("job")
      if (!job?.models.length || run?.active) return null
      return job.at < Date.now() - 3 * SAVE_MS || !alive(job.pid) ? job : null
    }
    async function results(keys) {
      const out = {}
      for (const key of keys) out[key] = (await storage.get(`result/${key}`)) ?? {}
      return out
    }
    const catalog = async () => (await tools.models()).filter(writesText).map(describe)

    const sender = (url) => (request) => (url ? proxyFetch(request, url) : fetch(request))
    /** The name of a text that explains why a model list did not come. */
    const reason = (error) => { const message = clean(error); return /^[ec]_\w+$/.test(message) ? message : `c_${diagnose(0, message)}` }
    /** A model that only a provider's list names, with what is known about that name. Undefined when it is not for chat. */
    function modelFrom(providerID, { id, name, context }) {
      const like = known().get(shortName(id))
      if (like && !writesText(like)) return
      return {
        // The price can differ from other providers, so it is left unknown.
        ...bareModel(providerID, id, name === id && like ? like.name : name), ...(like ? { capabilities: like.capabilities, time: like.time } : {}),
        limit: { context: context || like?.limit?.context || 0, output: like?.limit?.output ?? 0 },
      }
    }

    /** A model that was tested before it was added keeps the connection that worked best. */
    const keepRoutes = (models) => update("routes", {}, (old) => ({
      ...old, ...Object.fromEntries(models.filter((model) => model.route).map((model) => [modelKey(model.providerID, model.id), model.route])),
    }))

    // A thrown error reaches the page only as "RPC call failed", so its text is returned instead.
    // The copy drops undefined fields, which OpenCode refuses.
    const guard = (handlers) => Object.fromEntries(Object.entries(handlers).map(([name, handler]) =>
      [name, async (input) => { try { return JSON.parse(JSON.stringify(await handler(input))) } catch (error) { return { error: clean(error) } } }]))

    const adders = {
      async restore({ copied, ...input }) {
        const models = input.models.filter((model) => backup.candidates().has(modelKey(model.providerID, model.id)))
        const out = await backup.add({ ...input, models, copied })
        await keepRoutes(models)
        return out
      },
      async models({ models, copied }) {
        const items = models.map((model) => found.get(modelKey(model.providerID, model.id))).filter(Boolean)
        const copy = await backup.writeModels(items, copied)
        for (const item of items) found.delete(modelKey(item.model.providerID, item.model.id))
        await keepRoutes(models.filter((model) => items.some((item) => item.model.providerID === model.providerID && item.model.id === model.id)))
        return { copy, added: items.length }
      },
      async manual({ models, copied }) {
        if (!manual) throw new Error("e_closed")
        const { provider: { id, name, package: pack, settings }, key } = manual
        const chosen = models.filter((model) => manual.models.has(modelKey(model.providerID, model.id)))
        if (!chosen.length) throw new Error("e_nothingChosen")
        const theirs = { name, package: pack, settings, models: {} }
        const copy = await backup.writeModels(chosen.map((model) => ({ model: manual.models.get(modelKey(model.providerID, model.id)).model, theirs, theirBlock: "providers" })), copied)
        const { failed } = await backup.connectKeys([{ provider: id, key, label: name, active: true }])
        await keepRoutes(chosen)
        return { copy, added: chosen.length, failed }
      },
    }
    // A run that adds models still needs them after their page was closed.
    const release = (from, close) => async () => {
      if (run?.active && run.add && run.from === from) { run.release = true; return {} }
      await close()
      return {}
    }
    /** Asks a provider for its list, and keeps the models OpenCode does not list yet. */
    async function findNew({ providerID, route }) {
      const provider = (await tools.active()).find((item) => item.id === providerID)
      const key = provider && await tools.keyOf(provider)
      if (!key) return { failed: "e_noKey" }
      const url = await urlFor(route ?? (await routes())[providerID])
      let listed
      try { listed = await listModels(provider, key, sender(url)) } catch (error) { return { failed: reason(error) } }
      for (const [name, item] of found) if (item.model.providerID === providerID) found.delete(name)
      const have = new Set((await tools.models()).filter((model) => model.providerID === providerID).flatMap((model) => [model.id, model.modelID]))
      const config = await allProviders(ctx.location.directory)
      // A model the user switched off in the config is not new.
      for (const block of BLOCKS) for (const id of Object.keys(config[block]?.[providerID]?.models ?? {})) have.add(id)
      const fresh = listed.filter((item) => !have.has(item.id)).map((item) => modelFrom(providerID, item)).filter(Boolean)
      for (const model of fresh) found.set(modelKey(providerID, model.id), { model, provider, key })
      return { models: fresh.map(describe), total: listed.length, results: await results(fresh.map((model) => modelKey(providerID, model.id))) }
    }
    /** Starts a run. With `add`, each model that works is added to OpenCode without asking again. */
    async function start({ models, routes: chosen, from, first = false, limit = LIMIT_S, add = false, extras = false }) {
      if (run?.active) return { run: progress() }
      const listed = new Set((await catalog()).map((model) => modelKey(model.providerID, model.id)))
      const items = models.flatMap(({ providerID, id }) => {
        const key = modelKey(providerID, id)
        // The list of a file or of a typed address can name a provider that is also here, with another key.
        const extra = from === "models" && listed.has(key) ? undefined : candidates[from]().get(key)
        return extra ? [extra] : from === "models" && listed.has(key) ? [{ model: { providerID, id }, listed: true }] : []
      })
      const unlisted = items.filter((item) => !item.listed)
      if (unlisted.length) await stage(unlisted)
      const list = items.map(({ model: { providerID, id }, listed: plain }) => ({ model: { providerID, id }, ref: { providerID: plain ? providerID : STAGE + providerID, id }, listed: !!plain }))
      const routes = (await connections()).order.filter((id) => chosen.includes(id))
      if (!routes.length) throw new Error("e_noRoute")
      // Either one test after another until a connection works, or each connection on its own to compare them.
      const queue = list.flatMap((item) => (first ? [{ ...item, routes }] : routes.map((route) => ({ ...item, routes: [route] }))))
      run = {
        active: true, from, first, routes, limit: Math.min(300, Math.max(1, Number(limit) || LIMIT_S)), queue, done: 0, total: queue.length, error: "", changed: [], sessions: [], abort: new AbortController(),
        add, extras, good: [], added: 0, saves: 0, copy: undefined, keys: 0, proxies: 0, failed: [],
        models: new Map(list.map(({ model, listed: here }) => [modelKey(model.providerID, model.id), { ...model, listed: here, jobs: first ? 1 : routes.length }])), // models that are not finished yet
      }
      const current = run
      work(current).catch((error) => { current.error = clean(error); current.active = false })
      return { run: progress() }
    }

    rpc = await ctx.rpc.register(contract, guard({
      backup: backup.save,
      async openBackup(input) {
        const out = await backup.open(input)
        return out.models ? { ...out, results: await results(out.models.map((model) => modelKey(model.providerID, model.id))) } : out
      },
      /** Looks for the models of an address and key. Keeps both in memory only. */
      async tryAddress({ address, key, name, route }) {
        manual = undefined
        if (!key?.trim()) throw new Error("e_noKey")
        const secret = key.trim()
        const url = await urlFor(route)
        let answer
        try { answer = await askAddress(address, secret, sender(url)) } catch (error) { throw new Error(reason(error)) }
        const base = answer.settings.baseURL
        for (const provider of await tools.active()) {
          if (provider.settings?.baseURL?.replace(/\/+$/, "") === base && await tools.keyOf(provider) === secret) return { same: provider.name }
        }
        const id = await freeID(name ?? "", address, tools, ctx.location.directory)
        const provider = { id, name: name?.trim() || id, activation: "enabled", package: answer.package, settings: { baseURL: base } }
        const models = (answer.models ?? []).map((item) => modelFrom(id, item)).filter(Boolean)
        manual = { provider, key: secret, models: new Map(models.map((model) => [modelKey(id, model.id), { model, provider, key: secret }])) }
        return { provider: { id, name: provider.name, address: base }, listed: !!answer.models, models: models.map(describe) }
      },
      /** Adds model names the user typed, for a service that gives no list. */
      async nameModels({ ids }) {
        if (!manual) throw new Error("e_closed")
        const { provider, key, models } = manual
        for (const id of ids) {
          const model = id.length <= 200 && !/[#\u0000-\u001f]/.test(id) && !models.has(modelKey(provider.id, id)) && modelFrom(provider.id, { id, name: id, context: 0 })
          if (model) models.set(modelKey(provider.id, id), { model, provider, key })
        }
        return { models: [...models.values()].map((item) => describe(item.model)) }
      },
      async addManual(input) {
        const out = await adders.manual(input)
        // The key stays in memory until it is saved, so a second try is possible.
        if (!out.failed.length) manual = undefined
        return out
      },
      closeManual: release("manual", () => { manual = undefined }),
      closeBackup: release("restore", backup.close),
      addBackup: adders.restore,
      addFound: adders.models,
      find: findNew,
      async state() {
        await groups.refresh().catch(() => {})
        const models = await catalog()
        return {
          version, models, proxies: (await proxies()).map(visible), connections: await connections(), routes: await routes(), groups: await groups.list(), keys: await tools.keyCounts(),
          results: await results(models.map((model) => modelKey(model.providerID, model.id))), run: progress(), job: (await leftJob())?.models.length ?? 0,
        }
      },
      async poll({ from = 0 }) {
        const changed = run?.changed.slice(from) ?? []
        return { run: progress(), next: from + changed.length, results: await results(new Set(changed)), routes: await routes() }
      },
      start,
      /** Goes on with a run that OpenCode closed in the middle. Its models are asked from their providers again. */
      async resume() {
        const job = await leftJob()
        if (!job) return { run: progress() }
        const providers = [...new Set(job.models.map((model) => model.providerID))]
        await Promise.all(providers.map((providerID) => findNew({ providerID })))
        const models = job.models.filter((model) => found.has(modelKey(model.providerID, model.id)))
        if (!models.length) throw new Error("e_jobGone")
        return start({ ...job, models, from: "models", add: true })
      },
      async forget() { await storage.remove("job"); return {} },
      async stop() { run?.abort.abort(); return {} },
      async use({ providerID, id, route, wholeProvider, allSessions }) {
        await urlFor(route)
        await update("routes", {}, (old) => {
          if (!wholeProvider) return { ...old, [modelKey(providerID, id)]: route }
          const kept = Object.entries(old).filter(([key]) => !key.startsWith(`${providerID}\n`))
          return { ...Object.fromEntries(kept), [providerID]: route }
        })
        let changed = 0
        let failed = 0
        if (allSessions) {
          const own = new Set(((await storage.get("sessions")) ?? []).map((item) => item.id))
          let page = await session.list({ directory: ctx.location.directory, parentID: null, limit: 100 })
          for (;;) {
            for (const item of page.data) {
              if (own.has(item.id)) continue
              await session.switchModel({ sessionID: item.id, model: { providerID, id } }).then(() => changed++, () => failed++)
            }
            if (!page.cursor.next) break
            page = await session.list({ cursor: page.cursor.next, limit: 100 })
          }
        }
        return { changed, failed, routes: await routes() }
      },
      async saveGroup(input) { const id = await groups.save(input); return { id, groups: await groups.list() } },
      async removeGroup(input) { await groups.remove(input); return { groups: await groups.list() } },
      async saveOrder({ order, inChat, skip }) {
        await update("connections", {}, () => ({ order, inChat: !!inChat, skip }))
        return { connections: await connections() }
      },
      async saveProxy({ id, name, type, host, port, user, pass }) {
        if (!["http", "socks5"].includes(type) || !host || !(port > 0 && port < 65536)) throw new Error("Invalid proxy")
        await update("proxies", [], (list) => {
          const old = list.find((item) => item.id === id)
          const proxy = {
            id: old?.id ?? randomUUID(), name: name || `${host}:${port}`, type, host, port, user: user ?? "",
            // The page never receives a saved password. It sends none to keep the old one.
            pass: user ? pass ?? old?.pass ?? "" : "",
          }
          return old ? list.map((item) => (item === old ? proxy : item)) : [...list, proxy]
        })
        return { proxies: (await proxies()).map(visible), connections: await connections() }
      },
      async removeProxy({ id }) {
        await update("proxies", [], (list) => list.filter((item) => item.id !== id))
        // Models that used it keep the choice and report an error, so none of them goes direct unnoticed.
        return { proxies: (await proxies()).map(visible), connections: await connections() }
      },
      async ping({ ids }) {
        const check = async (id) => {
          const start = performance.now()
          let ping
          try {
            const res = await proxyFetch(new Request(PING_URL, { signal: AbortSignal.timeout(15000) }), await urlFor(id))
            await res.arrayBuffer()
            if (res.status >= 400) throw new Error(`HTTP ${res.status}`)
            ping = { ok: true, ms: Math.round(performance.now() - start), at: Date.now() }
          } catch (error) { ping = { ok: false, message: clean(error), at: Date.now() } }
          await update("proxies", [], (list) => list.map((item) => item.id === id
            ? { ...item, ping, history: [ping, ...(item.history ?? [])].slice(0, HISTORY) } : item))
        }
        await Promise.all(ids.map(check))
        return { proxies: (await proxies()).map(visible), connections: await connections() }
      },
    }))

    // A key, a config file or a list of models can change at any time, and a group holds copies of them.
    const watching = new AbortController()
    ;(async () => {
      await groups.refresh()
      for await (const _ of ctx.event.subscribe({ types: ["provider.updated", "model.updated", "integration.updated", "credential.updated", "credential.switched"], signal: watching.signal })) await groups.refresh().catch(() => {})
    })().catch(() => {})

    return async () => {
      watching.abort()
      if (run?.active) { run.closing = true; run.abort.abort(); await keepJob(run, 0) }
      await staging.dispose()
      closeBridges()
    }
  },
})
