const plugin = require("@opencode/plugin")
const ui = require("@opencode/ui")
const catalogs = require("./text.js")

const ID = "opencode-model-manager"
const DIRECT = "direct"

/** @typedef {{ at: number, ok: boolean, first: number | null, total: number, status?: number | null, code?: string, message?: string }} Result */
/** @typedef {{ providerID: string, id: string, name: string, context: number, tools: boolean, input: number | null, output: number | null, reads: string[], reasoning: boolean, released: number, fresh?: boolean }} Model */
/** @typedef {{ model: Model, key: string, status: "ok" | "none" | "fail", tags: Record<string, string[]> }} Item */
/** @typedef {{ id: string, items: Item[] }} Group */
/** @typedef {{ id: string, name: string, type: string, host: string, port: number, user: string, hasPass: boolean, ping?: { ok: boolean, ms?: number, message?: string } }} Proxy */

// The filter groups that have a fixed list. Providers, failure reasons and proxies come from the data.
const ABILITIES = ["tools", "reasoning", "image", "pdf", "audio", "video"]
const PRICES = ["free", "low", "middle", "high"]
const CONTEXTS = ["c1", "c2", "c3", "c4"]
const SPEEDS = ["s1", "s2", "s3"]
const SORTS = ["best", "newest", "cheap", "context", "name"]
const STATUSES = ["ok", "fail", "none"]
const ORIGINS = ["fresh", "here"]
const AGES = ["a1", "a2", "a3", "a4"]
const MORE = ["ability", "price", "context", "speed", "age", "via"]
const DAY_MS = 86400000
const DOUBLE_PRESS_MS = 450

/** @param {{ providerID: string, id: string }} model */
const keyOf = (model) => `${model.providerID}\n${model.id}`

/** Reads socks5://user:pass@host:port, http://host:port and Telegram's t.me/socks links. @param {string} text */
function parseLink(text) {
  const decode = (/** @type {string} */ value) => { try { return decodeURIComponent(value) } catch { return value } }
  const telegram = text.match(/^(?:https?:\/\/t\.me\/|tg:\/\/)(socks|http)\/?\?(.+)$/i)
  if (telegram) {
    const query = Object.fromEntries(telegram[2].split("&").map((part) => part.split("=").map(decode)))
    return { type: telegram[1].toLowerCase() === "http" ? "http" : "socks5", host: query.server ?? "", port: query.port ?? "", user: query.user ?? "", pass: query.pass ?? "" }
  }
  const link = text.match(/^(socks5h?|https?):\/\/(?:([^:@/]*)(?::([^@/]*))?@)?([^:/@]+):(\d+)\/?$/i)
  if (!link) return
  return { type: link[1].toLowerCase().startsWith("socks") ? "socks5" : "http", host: link[4], port: link[5], user: decode(link[2] ?? ""), pass: decode(link[3] ?? "") }
}

module.exports = plugin.defineWindow((ctx) => {
  const Server = ctx.GetService("Server")
  const Composer = ctx.GetService("Composer")
  const Models = ctx.GetService("Models")
  const Dialog = ctx.GetService("Dialog")
  const Popover = ctx.GetService("Popover")
  const Toast = ctx.GetService("Toast")
  const Sessions = ctx.GetService("Sessions")
  const I18n = ctx.GetService("I18n")
  const Workspace = ctx.GetService("Workspace")
  const Store = ctx.GetService("Store")
  const language = Store.Value("language", "")
  const sort = Store.Value("sort", "best")
  const grouped = Store.Value("grouped", "yes")
  const changed = ctx.CreateSignal()
  const fields = {
    search: ctx.CreateEditor(), name: ctx.CreateEditor(), host: ctx.CreateEditor(),
    port: ctx.CreateEditor(), user: ctx.CreateEditor(), pass: ctx.CreateEditor(),
    provider: ctx.CreateEditor(), backupPass: ctx.CreateEditor(), backupAgain: ctx.CreateEditor(), restorePass: ctx.CreateEditor(),
    address: ctx.CreateEditor(), key: ctx.CreateEditor(), title: ctx.CreateEditor(), names: ctx.CreateEditor(),
  }

  const state = {
    directory: "",
    tab: "models",
    version: "",
    /** @type {Proxy[]} */ proxies: [],
    /** @type {Record<string, string>} */ routes: {},
    /** @type {Record<string, Record<string, Result[]>>} */ results: {},
    run: { active: false, done: 0, total: 0, error: "" },
    /** @type {Set<string>} */ testRoutes: new Set([DIRECT]),
    route: DIRECT,
    wholeProvider: false,
    /** @type {null | "test" | "sessions" | "backup" | "add" | "find"} */ confirm: null,
    /** @type {null | { id?: string, type: string, hasPass: boolean }} */ form: null,
    /** @type {null | { path: string, locked: boolean, total: number, extraKeys: number, extraProxies: number }} */ restore: null,
    extras: false, // also bring the other keys and proxies of the open backup
    /** @type {Record<string, { name: string, list: { kind: string, label: string, active: boolean }[] }>} */ keys: {},
    /** What the last check of each provider said, as the name of a text or as its own words. @type {Record<string, string>} */ checks: {},
    /** @type {Model[] | null} */ known: null, // the models OpenCode lists
    /** @type {Model[]} */ fresh: [], // models that providers offer and OpenCode does not list yet
    /** @type {null | { route: string, found: null | { id: string, name: string, address: string }, listed: boolean }} */ manual: null,
    checking: { active: false, done: 0, total: 0 },
    checkRoute: "own",
    testAfter: false, // test the new models as soon as they are found
    pinging: false,
    busy: false,
    note: { text: "", bad: false },
  }
  // Three lists use the same search, filters and tests: the models here, those of a backup, and those of an address the user typed.
  const emptyList = () => ({
    /** @type {Model[] | null} */ models: null,
    /** @type {Record<string, Set<string>>} */
    filters: Object.fromEntries(["provider", "status", "origin", ...MORE].map((group) => [group, new Set()])),
    /** @type {Set<string>} */ checked: new Set(),
    marked: "", // the row pressed once
    pressedAt: 0,
    picked: "", // the model whose details are open
    /** @type {Set<string>} */ turned: new Set(), // provider groups the user opened, or closed where they start open
  })
  const lists = { models: emptyList(), restore: emptyList(), manual: emptyList() }
  /** @returns {"models" | "restore" | "manual"} */
  const listName = () => (state.tab === "manual" || state.tab === "restore" ? state.tab : "models")
  const here = () => lists[listName()]

  const lang = () => {
    const chosen = language.Get() || I18n.Locale().id.slice(0, 2)
    return chosen === "fa" ? "fa" : "en"
  }
  /** @param {string} key @param {Record<string, any>} [args] */
  const t = (key, args = {}) => {
    const text = /** @type {Record<string, string>} */ (catalogs[lang()])[key].replace(/\{\{(\w+)\}\}/g, (_, name) =>
      // Isolates keep an English name or a number from reordering the Persian text around it.
      `\u2068${args[name] ?? "-"}\u2069`)
    return directed(text)
  }
  /** The window keeps one layout in both languages, so a Persian text, or a line joined from several, carries its own direction. @param {string} text */
  const directed = (text) => (lang() === "fa" && text ? `\u2067${text}\u2069` : text)
  const draw = () => changed.Fire()
  /** @param {string} text @param {boolean} [bad] */
  const note = (text, bad = false) => { state.note = { text, bad }; draw() }

  // Data -------------------------------------------------------------------------------------------

  /** @param {string} method @param {any} [input] */
  async function call(method, input = {}) {
    const res = await Server.RpcAsync(ID, method, input, { timeout: 120000, ...(state.directory ? { directory: state.directory } : {}) })
    if (!res.ok) throw new Error(t("noServer", { error: res.json?.message ?? res.error ?? res.status }))
    const out = res.json?.output ?? res.json
    if (out?.error) throw new Error(/^e_\w+$/.test(out.error) ? t(out.error) : out.error)
    return out
  }
  /** @param {() => Promise<void>} work */
  function run(work) {
    task.spawn(async () => {
      try { await work() } catch (error) {
        const text = error instanceof Error ? error.message : String(error)
        if (Dialog.IsOpen("manager")) note(text, true)
        else Toast.Error(t("title"), text)
      }
      draw()
    })
  }
  const routeName = (/** @type {string} */ id) => (id === DIRECT ? t("direct") : state.proxies.find((proxy) => proxy.id === id)?.name ?? t("gone"))
  const routeIDs = () => [DIRECT, ...state.proxies.map((proxy) => proxy.id)]
  /** The newest result of each route that still exists. @param {string} key */
  const latest = (key) => routeIDs().flatMap((route) => {
    const result = state.results[key]?.[route]?.[0]
    return result ? [{ route, result }] : []
  })
  /** The fastest working result, or a failed one when no route works. @param {string} key */
  const best = (key) => {
    const all = latest(key)
    const working = all.filter((item) => item.result.ok).sort((a, b) => a.result.total - b.result.total)
    return working[0] ?? all[0]
  }
  /** @param {string} key */
  const statusOf = (key) => { const item = best(key); return !item ? "none" : item.result.ok ? "ok" : "fail" }

  /** @param {Result} result */
  const resultText = (result) => (result.ok ? t("ms", { n: result.total }) : t(`c_${result.code ?? "unknown"}`))

  function badges() {
    Models.SetBadges((state.known ?? []).flatMap((model) => {
      const item = best(keyOf(model))
      if (!item) return []
      return [{ providerId: model.providerID, modelId: model.id, label: resultText(item.result), critical: !item.result.ok }]
    }))
  }
  /** Puts OpenCode's models and the new ones of their providers in one list. */
  function join() {
    const have = new Set((state.known ?? []).map(keyOf))
    state.fresh = state.fresh.filter((model) => !have.has(keyOf(model)))
    lists.models.models = state.known && [...state.known, ...state.fresh]
  }
  async function load() {
    const out = await call("state")
    state.known = out.models
    join()
    state.keys = out.keys
    state.version = out.version
    state.proxies = out.proxies
    state.routes = out.routes
    state.results = out.results
    state.run = out.run
    for (const id of state.testRoutes) if (!routeIDs().includes(id)) state.testRoutes.delete(id)
    badges()
    if (out.run.active) watch()
  }
  let watching = false
  function watch() {
    if (watching) return
    watching = true
    let from = 0
    const step = async () => {
      try {
        const out = await call("poll", { from })
        from = out.next
        Object.assign(state.results, out.results)
        state.run = out.run
        for (const id of out.run.sessions) Sessions.SetOwner(id, { hideFromList: true })
        badges()
      } catch (error) {
        state.run.active = false
        note(error instanceof Error ? error.message : String(error), true)
      }
      draw()
      if (state.run.active) task.delay(0.7, step)
      else { watching = false; if (state.run.error) note(state.run.error, true) }
    }
    task.spawn(step)
  }

  /** What each filter group says about a model. @param {Model} model @returns {Item} */
  function itemOf(model) {
    const key = keyOf(model)
    const status = /** @type {"ok" | "none" | "fail"} */ (statusOf(key))
    const top = best(key)?.result
    const price = Math.max(model.input ?? 0, 0)
    return {
      model, key, status,
      tags: {
        provider: [model.providerID],
        status: [status, ...(status === "fail" ? [top?.code ?? "unknown"] : [])],
        origin: [model.fresh ? "fresh" : "here"],
        ability: [...(model.tools ? ["tools"] : []), ...(model.reasoning ? ["reasoning"] : []), ...(model.reads ?? [])],
        price: [!price && !model.output ? "free" : price < 1 ? "low" : price <= 5 ? "middle" : "high"],
        context: [model.context < 100000 ? "c1" : model.context < 300000 ? "c2" : model.context < 1000000 ? "c3" : "c4"],
        speed: top?.ok ? [top.total < 1000 ? "s1" : top.total < 3000 ? "s2" : "s3"] : [],
        age: [!model.released ? "a4" : Date.now() - model.released < 90 * DAY_MS ? "a1" : Date.now() - model.released < 365 * DAY_MS ? "a2" : "a3"],
        via: latest(key).filter((item) => item.result.ok).map((item) => item.route),
      },
    }
  }
  const wordsOf = (/** @type {Editor} */ editor) => editor.Text().toLowerCase().split(/\s+/).filter(Boolean)
  /** @param {Model} model @param {string[]} words */
  const named = (model, words) => {
    const text = `${model.name} ${model.providerID} ${model.id}`.toLowerCase()
    return words.every((word) => text.includes(word))
  }
  /** Several choices in one group widen the list, except abilities: a model must have all of those. @param {Item} item @param {string} [except] */
  const passes = (item, except) => Object.entries(here().filters).every(([group, wanted]) => {
    if (group === except || !wanted.size) return true
    const has = (/** @type {string} */ tag) => item.tags[group].includes(tag)
    return group === "ability" ? [...wanted].every(has) : [...wanted].some(has)
  })
  const filtering = () => Object.values(here().filters).some((wanted) => wanted.size > 0)
  const clearFilters = () => { for (const wanted of Object.values(here().filters)) wanted.clear(); draw() }
  /** @param {Model} a @param {Model} b */
  const byName = (a, b) => a.name.localeCompare(b.name) || a.providerID.localeCompare(b.providerID)
  /** @type {Record<string, (a: Item, b: Item) => number>} */
  const orders = {
    best: (a, b) => {
      const rank = { ok: 0, none: 1, fail: 2 }
      return rank[a.status] - rank[b.status]
        || (a.status === "ok" ? (best(a.key)?.result.total ?? 0) - (best(b.key)?.result.total ?? 0) : 0)
        || a.model.providerID.localeCompare(b.model.providerID)
    },
    newest: (a, b) => b.model.released - a.model.released,
    cheap: (a, b) => (a.model.input ?? 0) - (b.model.input ?? 0) || (a.model.output ?? 0) - (b.model.output ?? 0),
    context: (a, b) => b.model.context - a.model.context,
    name: () => 0,
  }
  function shown() {
    const words = wordsOf(fields.search)
    const order = orders[sort.Get()] ?? orders.best
    return (here().models ?? []).filter((model) => named(model, words)).map(itemOf).filter((item) => passes(item))
      .sort((a, b) => order(a, b) || byName(a.model, b.model))
  }
  /** Ticked models, or the whole list when none is ticked. */
  const targets = () => (here().checked.size
    ? (here().models ?? []).filter((model) => here().checked.has(keyOf(model)))
    : shown().map((item) => item.model))
  /** A model that is not added yet cannot be in a backup. */
  const saveable = () => targets().filter((model) => !model.fresh)
  /** Ticked models that can be added. */
  const addable = () => (here().models ?? []).filter((model) => here().checked.has(keyOf(model)) && (listName() !== "models" || model.fresh))
  const startTest = (which = targets()) => {
    const models = which.map(({ providerID, id }) => ({ providerID, id }))
    state.confirm = null
    state.note.text = ""
    run(async () => { state.run = (await call("start", { models, routes: [...state.testRoutes], from: listName() })).run; watch() })
  }
  /** @param {Model} model @param {{ route: string, wholeProvider?: boolean, allSessions?: boolean }} how */
  const use = (model, { route, wholeProvider = false, allSessions = false }) => {
    if (state.busy) return
    state.confirm = null
    state.busy = true
    draw()
    run(async () => {
      try {
        const out = await call("use", { providerID: model.providerID, id: model.id, route, wholeProvider, allSessions })
        state.routes = out.routes
        Composer.SetModel(model.providerID, model.id)
        if (out.failed) return note(t("usedSome", { n: out.changed, failed: out.failed }), true)
        here().picked = ""
        Dialog.Close()
        Toast.Success(allSessions ? t("usedAll", { n: out.changed, name: model.name }) : t("usedHere", { name: model.name }))
      } finally { state.busy = false }
    })
  }
  /** The connection a model should use: the fastest that worked, or else the saved one. @param {Model} model */
  const routeFor = (model) => {
    const item = best(keyOf(model))
    return item?.result.ok ? item.route : savedRoute(model.providerID, model.id)
  }
  const closeDetails = () => { here().picked = ""; state.confirm = null; draw() }
  /** One press marks a row. A second quick press opens its details, because the host has no double-click event. @param {Model} model */
  const press = (model) => {
    const key = keyOf(model)
    const now = Date.now()
    const second = here().marked === key && now - here().pressedAt < DOUBLE_PRESS_MS
    here().marked = key
    here().pressedAt = second ? 0 : now
    if (second) {
      here().picked = key
      state.route = routeFor(model)
      state.wholeProvider = false
      state.confirm = null
      state.note.text = ""
    } else if (here().picked !== key) here().picked = ""
    draw()
  }

  /** @param {Proxy} [proxy] */
  const openForm = (proxy) => {
    state.form = { id: proxy?.id, type: proxy?.type ?? "socks5", hasPass: !!proxy?.hasPass }
    fields.name.SetText(proxy?.name ?? "")
    fields.host.SetText(proxy?.host ?? "")
    fields.port.SetText(proxy ? String(proxy.port) : "")
    fields.user.SetText(proxy?.user ?? "")
    fields.pass.SetText("")
    note("")
  }
  fields.host.Changed.Connect((text) => {
    const link = state.form && parseLink(text.trim())
    if (!link || !state.form) return
    state.form.type = link.type
    fields.host.SetText(link.host)
    fields.port.SetText(link.port)
    fields.user.SetText(link.user)
    fields.pass.SetText(link.pass)
    draw()
  })
  const ping = (/** @type {string[]} */ ids) => {
    if (state.pinging || !ids.length) return
    state.pinging = true
    draw()
    run(async () => { try { state.proxies = (await call("ping", { ids })).proxies } finally { state.pinging = false } })
  }
  const saveProxy = () => {
    const form = state.form
    const host = fields.host.Text().trim()
    const port = Number(fields.port.Text().trim())
    if (!form) return
    if (!host || !Number.isInteger(port) || port < 1 || port > 65535) return note(t("badProxy"), true)
    run(async () => {
      const known = new Set(state.proxies.map((proxy) => proxy.id))
      const pass = fields.pass.Text()
      const out = await call("saveProxy", {
        id: form.id, name: fields.name.Text().trim(), type: form.type, host, port, user: fields.user.Text().trim(),
        ...(pass ? { pass } : {}),
      })
      fields.pass.SetText("")
      state.proxies = out.proxies
      state.form = null
      state.note.text = ""
      const id = form.id ?? state.proxies.find((proxy) => !known.has(proxy.id))?.id
      if (id) { state.testRoutes.add(id); ping([id]) }
    })
  }

  /** Runs one backup step at a time, so a second press cannot start it twice. @param {() => Promise<void>} work */
  const exclusive = (work) => {
    if (state.busy) return
    state.busy = true
    note("")
    run(async () => { try { await work() } finally { state.busy = false } })
  }
  const saveBackup = () => {
    const password = fields.backupPass.Text()
    if (password !== fields.backupAgain.Text()) return note(t("passDiffers"), true)
    const models = saveable().map(({ providerID, id }) => ({ providerID, id }))
    exclusive(async () => {
      const directory = await Workspace.PickDirectoryAsync({ title: t("pickFolder") })
      if (!directory) return
      const out = await call("backup", { directory, password, models })
      fields.backupPass.SetText("")
      fields.backupAgain.SetText("")
      state.confirm = null
      note([t("backupDone", { path: out.path }), t("backupCounts", out), out.left.length ? t("backupLeft", { list: out.left.join(", ") }) : ""].filter(Boolean).join("\n"))
    })
  }
  /** Opens the chosen file and lists its new models. Nothing is written. */
  const openBackup = async () => {
    const chosen = state.restore
    if (!chosen) return
    const out = await call("openBackup", { path: chosen.path, password: fields.restorePass.Text() })
    if (out.locked) {
      state.restore = { ...chosen, locked: true }
      if (out.wrong) note(t("passWrong"), true)
      return
    }
    fields.restorePass.SetText("")
    state.restore = { ...chosen, locked: false, total: out.total, extraKeys: out.extraKeys, extraProxies: out.extraProxies }
    lists.restore = { ...emptyList(), models: out.models }
    Object.assign(state.results, out.results)
  }
  const pickBackup = () => exclusive(async () => {
    const [path] = (await Workspace.PickFileAsync({ title: t("pickBackup"), extensions: ["json"] })) ?? []
    if (!path) return
    fields.restorePass.SetText("")
    state.restore = { path, locked: false, total: 0, extraKeys: 0, extraProxies: 0 }
    state.extras = false
    try { await openBackup() } catch (error) { state.restore = null; throw error }
  })
  const closeBackup = () => {
    state.restore = null
    state.confirm = null
    lists.restore = emptyList()
    fields.restorePass.SetText("")
    note("")
    run(async () => { await call("closeBackup") })
  }
  const hasExtras = () => state.tab === "restore" && !!state.restore && state.restore.extraKeys + state.restore.extraProxies > 0

  /** Adds the ticked models. Each keeps the connection that worked best in its test. */
  const addModels = () => {
    const name = listName()
    const list = here()
    const models = addable().map((model) => {
      const item = best(keyOf(model))
      return { providerID: model.providerID, id: model.id, ...(item?.result.ok ? { route: item.route } : {}) }
    })
    exclusive(async () => {
      const out = await call({ models: "addFound", restore: "addBackup", manual: "addManual" }[name], { models, extras: state.extras && hasExtras() })
      state.confirm = null
      const added = new Set(models.map(keyOf))
      for (const key of added) list.checked.delete(key)
      list.picked = ""
      if (name === "models") state.fresh = state.fresh.filter((model) => !added.has(keyOf(model)))
      if (name === "models" && !state.fresh.length) list.filters.origin.clear()
      else list.models = (list.models ?? []).filter((model) => !added.has(keyOf(model)))
      if (state.restore && state.extras) state.restore = { ...state.restore, extraKeys: 0, extraProxies: 0 }
      if (name === "restore" && !list.models?.length) { state.restore = null; lists.restore = emptyList(); await call("closeBackup") }
      // The new provider opens in the main list, unless its key still has to be saved.
      if (name === "manual" && !out.failed?.length) { leaveManual(); if (models[0]) lists.models.turned.add(models[0].providerID) }
      note([
        t("added", { n: out.added }), out.keys || out.proxies ? t("addedExtras", out) : "", out.copy ? t("restoreCopy", { path: out.copy }) : "",
        out.failed?.length ? t("restoreFailed", { list: out.failed.join(", ") }) : "",
      ].filter(Boolean).join("\n"), !!out.failed?.length)
      // OpenCode reads its changed config by itself, a moment later.
      await task.wait(3)
      await load()
      // A key that came along can bring models of its own.
      const have = new Set((state.known ?? []).map(keyOf))
      if (name === "restore" && list.models) list.models = list.models.filter((model) => !have.has(keyOf(model)))
    })
  }

  /** The connection to ask a provider with: the saved one, or the fastest that worked for one of its models. @param {string} providerID */
  const providerRoute = (providerID) => {
    if (state.routes[providerID]) return state.routes[providerID]
    const working = (state.known ?? []).filter((model) => model.providerID === providerID)
      .map((model) => best(keyOf(model))).filter((item) => item?.result.ok)
      .sort((a, b) => (a?.result.total ?? 0) - (b?.result.total ?? 0))
    return working[0]?.route ?? DIRECT
  }
  /** Asks providers for their model lists, a few at a time, and keeps what OpenCode does not show yet. @param {string[]} ids */
  const checkProviders = (ids) => {
    if (state.checking.active || !ids.length) return
    state.checking = { active: true, done: 0, total: ids.length }
    note("")
    const queue = [...ids]
    const work = async () => {
      for (let id = queue.shift(); id; id = queue.shift()) {
        const providerID = id
        try {
          const out = await call("find", { providerID, route: state.checkRoute === "own" ? providerRoute(providerID) : state.checkRoute })
          state.checks[providerID] = out.failed ?? "upToDate"
          state.fresh = [...state.fresh.filter((model) => model.providerID !== providerID), ...(out.models ?? []).map((/** @type {Model} */ model) => ({ ...model, fresh: true }))]
          Object.assign(state.results, out.results)
          join()
        } catch (error) { state.checks[providerID] = error instanceof Error ? error.message : String(error) }
        state.checking.done++
        draw()
      }
    }
    run(async () => { try { await Promise.all(Array.from({ length: Math.min(6, queue.length) }, work)) } finally { state.checking.active = false }
      if (ids.length === 1) { if (state.fresh.some((model) => model.providerID === ids[0]) && !lists.models.turned.has(ids[0])) lists.models.turned.add(ids[0]); return }
      note(t(state.fresh.length ? "foundNew" : "foundNone", { n: state.fresh.length }))
      if (!state.fresh.length || listName() !== "models") return
      for (const wanted of Object.values(lists.models.filters)) wanted.clear()
      lists.models.filters.origin.add("fresh")
      lists.models.checked.clear()
      if (state.testAfter && state.testRoutes.size && !state.run.active) startTest(state.fresh)
    })
  }
  // Adding a provider by its address --------------------------------------------------------------

  const openManual = () => {
    state.tab = "manual"
    state.manual = { route: DIRECT, found: null, listed: false }
    state.confirm = null
    lists.manual = emptyList()
    for (const editor of [fields.address, fields.key, fields.title, fields.names, fields.search]) editor.SetText("")
    note("")
  }
  const leaveManual = () => {
    state.tab = "models"
    state.manual = null
    state.confirm = null
    lists.manual = emptyList()
    fields.key.SetText("")
  }
  const cancelManual = () => {
    const asked = !!state.manual?.found
    leaveManual()
    note("")
    if (asked) run(async () => { await call("closeManual") })
  }
  const tryAddress = () => {
    const manual = state.manual
    if (!manual) return
    if (!fields.address.Text().trim()) return note(t("e_badAddress"), true)
    if (!fields.key.Text().trim()) return note(t("needKey"), true)
    exclusive(async () => {
      const out = await call("tryAddress", { address: fields.address.Text(), key: fields.key.Text(), name: fields.title.Text(), route: manual.route })
      // The window can be left while the provider answers.
      if (state.manual !== manual) return
      if (out.same) return note(t("haveKey", { name: out.same }), true)
      fields.key.SetText("")
      state.manual = { ...manual, found: out.provider, listed: out.listed }
      lists.manual = { ...emptyList(), models: out.models }
      // What answered the list will most likely answer the tests too.
      state.testRoutes = new Set([manual.route])
    })
  }
  const nameModels = () => {
    const ids = fields.names.Text().split(/[\s,،;]+/).filter(Boolean)
    if (!ids.length) return
    exclusive(async () => {
      const out = await call("nameModels", { ids })
      lists.manual.models = out.models
      for (const model of out.models) if (ids.includes(model.id)) lists.manual.checked.add(keyOf(model))
      fields.names.SetText("")
    })
  }

  /** The connection saved for a model. @param {string} providerID @param {string} id */
  const savedRoute = (providerID, id) => state.routes[`${providerID}\n${id}`] ?? state.routes[providerID] ?? DIRECT
  /** @param {string} providerID @param {string} id @param {string} route */
  const setRoute = (providerID, id, route) => run(async () => {
    state.routes = (await call("use", { providerID, id, route })).routes
    Toast.Success(t("routeSet", { name: routeName(route) }))
  })

  // Interface --------------------------------------------------------------------------------------

  /** @param {any} view */
  function parts(view) {
    /** @param {string} text @param {() => void} press @param {any} [props] */
    const button = (text, press, props = {}) => ui.button({ text, size: "small", onPress: view.Handler(press), ...props })
    /** @param {string} text @param {any} [props] */
    const small = (text, props = {}) => ui.text(text, { size: 12, color: "text-weak", wrap: true, ...props })
    /** @param {string} label @param {Editor} editor @param {() => void} submit */
    const secret = (label, editor, submit) => ui.col({ gap: 4, shrink: true, w: "full" }, [
      small(t(label)), ui.field({ editor, label: t(label), dir: "ltr", w: "full", secure: true, onSubmit: view.Handler(submit) }),
    ])
    const card = (/** @type {any[]} */ children) => ui.col({ w: "full", gap: 8, pad: 12, radius: 8, shrink: false, fill: "surface-1", border: "border-weak" }, children)
    const cancel = () => button(t("cancel"), () => { state.confirm = null; note("") }, { variant: "ghost", disabled: state.busy })
    return { button, small, secret, card, cancel }
  }

  const currentKey = () => { const now = Composer.Model(); return now ? `${now.providerId}\n${now.modelId}` : "" }

  /** A dropdown button like OpenCode's own. Its list is a popover, so several choices can be made before it closes. @param {any} view @param {string} id @param {string} text @param {any} [props] */
  function combo(view, id, text, props = {}) {
    const { active, icon, ...rest } = props
    return ui.row({
      key: `combo-${id}`, h: 28, px: 8, gap: 4, align: "center", justify: "between", radius: 6, role: "button", label: text, focusable: true,
      border: active ? "border-strong" : "border-weak", hover: "surface-hover", shrink: true, minW: 0,
      onPress: view.Handler(() => Popover.Toggle({ id: "combo", anchorKey: `combo-${id}`, triggerKey: `combo-${id}`, gap: 4, align: "start", data: { id } })), ...rest,
    }, [
      icon ? ui.icon(icon, { size: 14, color: active ? "text-strong" : "text-weak" }) : null,
      ui.text(text, { size: 12, truncate: true, grow: 1, shrink: true, minW: 0, color: active ? "text-strong" : "text-base" }),
      ui.icon("chevron-down", { size: 14, color: "text-weak" }),
    ])
  }
  /** OpenCode's own dropdown takes no icon, so one stands beside it. @param {string} icon @param {any} select */
  const withIcon = (icon, select) => ui.row({ gap: 4, align: "center", shrink: true, minW: 0 }, [ui.icon(icon, { size: 14, color: "text-weak" }), select])
  /** The label of a filter button: its name, then what is chosen. @param {string} name @param {string[]} chosen */
  const summary = (name, chosen) => (!chosen.length ? t(name) : directed(`${t(name)}: ${chosen.length === 1 ? `\u2068${chosen[0]}\u2069` : t("chosen", { n: chosen.length })}`))
  /** @param {string} group @param {string} value */
  const tagName = (group, value) => (group === "provider" ? value : group === "via" ? routeName(value) : group === "status" && !STATUSES.includes(value) ? t(`c_${value}`) : t(value))

  /** @param {any} view @param {{ text: string, on: boolean, count?: number, press: () => void, key: string }} choice */
  const choiceRow = (view, { text, on, count, press: onPress, key }) => ui.row({
    key, w: "full", h: 30, px: 8, gap: 8, align: "center", radius: 4, shrink: false, role: "checkbox", label: text, focusable: true, hover: "surface-hover",
    onPress: view.Handler(() => { onPress(); draw() }),
  }, [
    ui.checkbox({ text: "", label: text, checked: on, presentation: true }),
    ui.text(text, { shrink: true, minW: 0, size: 13, truncate: true, color: count === 0 && !on ? "text-weaker" : "text-base" }),
    ui.spacer(),
    count === undefined ? null : ui.text(String(count), { size: 12, color: "text-weaker" }),
  ])

  /** The host places a popover but draws no box around it. @param {number} w @returns {any} */
  const sheet = (w) => ({ w, gap: 4, pad: 4, radius: 8, fill: "surface-1", border: "border-weak", shadow: "floating" })

  /** What a dropdown shows. @param {any} view @param {string} id */
  function comboList(view, id) {
    const { button, small } = parts(view)
    const flip = (/** @type {Set<string>} */ set, /** @type {string} */ value) => { set.has(value) ? set.delete(value) : set.add(value) }
    const words = wordsOf(fields.search)
    const items = (here().models ?? []).filter((model) => named(model, words)).map(itemOf)
    /** @param {string} group @param {string[]} values */
    const choices = (group, values) => {
      const open = items.filter((item) => passes(item, group === "ability" ? undefined : group))
      return values.map((value) => choiceRow(view, {
        key: `${group}-${value}`, text: tagName(group, value), on: here().filters[group].has(value),
        count: open.filter((item) => item.tags[group].includes(value)).length,
        press: () => flip(here().filters[group], value),
      }))
    }
    const heading = (/** @type {string} */ name) => small(t(name), { px: 8, pt: 6, weight: "medium", shrink: false })
    /** @type {any[]} */
    let rows = []
    let clear = () => {}
    let used = false
    if (id === "provider") {
      const find = wordsOf(fields.provider)
      const names = [...new Set((here().models ?? []).map((model) => model.providerID))]
      const counts = new Map(names.map((name) => [name, items.filter((item) => item.model.providerID === name && passes(item, "provider")).length]))
      // Providers with nothing to show go last.
      names.sort((a, b) => Number(!counts.get(a)) - Number(!counts.get(b)) || a.localeCompare(b))
      rows = choices("provider", names.filter((name) => find.every((word) => name.toLowerCase().includes(word))))
      clear = () => here().filters.provider.clear()
      used = here().filters.provider.size > 0
    } else if (id === "status") {
      const reasons = [...new Set((here().models ?? []).flatMap((model) => itemOf(model).tags.status.filter((tag) => !STATUSES.includes(tag))))].sort()
      rows = [...choices("status", STATUSES), ...(reasons.length ? [heading("reason"), ...choices("status", reasons)] : []),
        ...(listName() === "models" ? [heading("origin"), ...choices("origin", ORIGINS)] : [])]
      clear = () => { here().filters.status.clear(); here().filters.origin.clear() }
      used = here().filters.status.size + here().filters.origin.size > 0
    } else if (id === "more") {
      rows = [
        heading("ability"), ...choices("ability", ABILITIES), heading("price_"), ...choices("price", PRICES),
        heading("context_"), ...choices("context", CONTEXTS), heading("speed"), ...choices("speed", SPEEDS), heading("age"), ...choices("age", AGES),
        ...(state.proxies.length ? [heading("via_"), ...choices("via", routeIDs())] : []),
      ]
      clear = () => MORE.forEach((group) => here().filters[group].clear())
      used = MORE.some((group) => here().filters[group].size > 0)
    } else {
      rows = routeIDs().map((route) => choiceRow(view, { key: route, text: routeName(route), on: state.testRoutes.has(route), press: () => flip(state.testRoutes, route) }))
    }
    return ui.col({ ...sheet(270), dir: "ltr" }, [
      id === "provider" ? ui.field({ editor: fields.provider, placeholder: t("findProvider"), label: t("findProvider"), icon: "magnifying-glass", size: "small", clearable: true, w: "full", dir: "auto" }) : null,
      ui.col({ w: "full", maxH: 328, minH: 0, shrink: true, scrollY: true }, rows.length ? rows : [small(t("empty"), { pad: 8 })]),
      used ? button(t("clear"), () => { clear(); draw() }, { variant: "ghost", w: "full" }) : null,
      id === "routes" ? button(t("addProxy"), () => { Popover.Close(); state.tab = "proxies"; closeDetails(); openForm() }, { variant: "ghost", icon: "plus-small", w: "full" }) : null,
    ])
  }

  /** The list with its filters and actions. @param {any} view */
  function modelsTab(view) {
    const { button, small, secret, card, cancel } = parts(view)
    const own = listName() === "models"
    const list = shown()
    const picked = here().checked.size
    const rows = rowsOf(list)
    const adding = addable().length
    const working = picked ? [] : list.filter((item) => item.status === "ok" && (!own || item.model.fresh))
    const addWorking = () => { for (const item of working) here().checked.add(item.key); state.confirm = "add"; note("") }
    const checking = own && state.checking.active
    const chosen = (/** @type {string[]} */ ...groups) => groups.flatMap((group) => [...here().filters[group]].map((value) => tagName(group, value)))
    const more = chosen(...MORE)
    const ready = state.testRoutes.size > 0 && (here().checked.size || list.length) > 0
    const testText = picked ? t("testPicked", { n: picked }) : list.length === here().models?.length ? t("testAll", { n: list.length }) : t("testShown", { n: list.length })
    const actions = state.run.active
      ? ui.col({ w: "full", gap: 6 }, [
          ui.row({ w: "full", justify: "between", align: "center" }, [
            small(t("running", state.run)),
            button(t("stop"), () => run(async () => { await call("stop") }), { icon: "stop" }),
          ]),
          ui.progressBar({ value: state.run.done, max: Math.max(1, state.run.total), label: t("running", state.run) }),
        ])
      : state.confirm === "test"
        ? ui.row({ w: "full", justify: "between", align: "center", gap: 8 }, [
            small(t("confirmTest", { n: targets().length * state.testRoutes.size }), { grow: 1, shrink: true, color: "text-base" }),
            button(t("start"), () => startTest(), { variant: "primary" }),
            cancel(),
          ])
        : state.confirm === "backup" ? card([
            small(t("backupWhat", { n: saveable().length }), { color: "text-base" }),
            ui.row({ w: "full", gap: 8 }, [secret("backupPass", fields.backupPass, saveBackup), secret("backupAgain", fields.backupAgain, saveBackup)]),
            small(t(fields.backupPass.Text() ? "backupLocked" : "backupOpen"), { color: fields.backupPass.Text() ? "text-weaker" : "status-warning" }),
            ui.row({ w: "full", gap: 8 }, [button(t("backupSave"), saveBackup, { variant: "primary", icon: "download", disabled: state.busy || !saveable().length }), cancel()]),
          ])
        : state.confirm === "find" ? card([
            small(t("findWhat"), { color: "text-base" }),
            ui.row({ w: "full", gap: 8, align: "center" }, [small(t("route"), { shrink: false }), withIcon("globe", ui.select({
              key: "check-route", value: state.checkRoute, label: t("route"), w: 220,
              options: [{ value: "own", label: t("ownRoute") }, ...routeIDs().map((id) => ({ value: id, label: routeName(id) }))],
              onChange: view.Handler((/** @type {UiEvent} */ event) => { state.checkRoute = event.value ?? "own"; draw() }),
            }))]),
            ui.checkbox({ text: t("testAfter"), checked: state.testAfter, onChange: view.Handler(() => { state.testAfter = !state.testAfter; draw() }) }),
            ui.row({ w: "full", gap: 8 }, [button(t("start"), () => { state.confirm = null; checkProviders(Object.keys(state.keys).filter((id) => state.keys[id].list.length)) }, { variant: "primary" }), cancel()]),
          ])
        : state.confirm === "add" ? card([
            small(t("addSure", { n: adding }), { color: "text-base" }),
            hasExtras() ? ui.checkbox({
              text: t("extras", { keys: state.restore?.extraKeys, proxies: state.restore?.extraProxies }), checked: state.extras,
              onChange: view.Handler(() => { state.extras = !state.extras; draw() }),
            }) : null,
            listName() !== "restore" ? null : small(t("restoreTrust"), { color: "status-warning" }),
            ui.row({ w: "full", gap: 8 }, [button(t("addYes"), addModels, { variant: "primary", disabled: state.busy || (!adding && !(state.extras && hasExtras())) }), cancel()]),
          ])
        : ui.row({ w: "full", gap: 8, align: "center" }, [
            ui.checkbox({
              text: picked ? t("picked", { n: picked }) : t("count", { n: list.length }), label: t("selectAll"),
              checked: picked > 0 && list.every((item) => here().checked.has(item.key)), indeterminate: picked > 0 && !list.every((item) => here().checked.has(item.key)),
              onChange: view.Handler(() => { if (picked) here().checked.clear(); else for (const item of list) here().checked.add(item.key); draw() }),
            }),
            ui.spacer(),
            combo(view, "routes", summary("testWith", [...state.testRoutes].map(routeName)), { maxW: 180, icon: "globe" }),
            button(testText, () => { state.confirm = "test"; draw() }, { variant: own && !adding && !working.length ? "primary" : "secondary", disabled: !ready }),
            working.length ? button(t("addWorking", { n: working.length }), addWorking, { variant: "primary", icon: "plus-small" }) : null,
            own && !adding
              ? button(t("backup"), () => { state.confirm = "backup"; note("") }, { icon: "archive", disabled: !saveable().length })
              : working.length ? null : button(t("addPicked", { n: adding }), () => { state.confirm = "add"; note("") }, { variant: "primary", disabled: !adding && !hasExtras() }),
          ])

    return [
      ui.row({ w: "full", gap: 6, align: "center", shrink: false }, [
        ui.field({ editor: fields.search, placeholder: t("search"), label: t("search"), icon: "magnifying-glass", size: "small", clearable: true, grow: 1, shrink: true, minW: 0, dir: "auto" }),
        own ? button(checking ? t("asking", state.checking) : t("findNew"), () => { state.confirm = "find"; note("") }, { icon: "refresh", loading: checking, disabled: checking || state.run.active || !Object.keys(state.keys).length }) : null,
        own ? button(t("addProvider"), openManual, { icon: "plus-small" }) : null,
      ]),
      ui.row({ w: "full", gap: 6, align: "center", shrink: false }, [
        combo(view, "provider", summary("provider", chosen("provider")), { icon: "providers", active: here().filters.provider.size > 0 }),
        combo(view, "status", summary("status", chosen("status", "origin")), { icon: "circle-check", active: here().filters.status.size + here().filters.origin.size > 0 }),
        combo(view, "more", summary("more", more), { icon: "sliders", active: more.length > 0 }),
        ui.spacer(),
        ui.iconButton({
          icon: "bullet-list", label: t(grouping() ? "ungroup" : "group"), help: t(grouping() ? "ungroup" : "group"), size: "small", pressed: grouping(),
          onPress: view.Handler(() => { grouped.Set(grouping() ? "no" : "yes"); draw() }),
        }),
        withIcon("chevron-grabber-vertical", ui.select({
          key: "sort", value: sort.Get(), label: t("sort"), options: SORTS.map((value) => ({ value, label: t(`o_${value}`) })),
          onChange: view.Handler((/** @type {UiEvent} */ event) => { sort.Set(event.value ?? "best"); draw() }),
        })),
      ]),
      // Every filter in use, so a combination is visible at once and each part can be removed alone.
      filtering() ? ui.row({ w: "full", gap: 4, align: "center", shrink: false, wrap: true }, [
        ...Object.entries(here().filters).flatMap(([group, wanted]) => [...wanted].map((value) =>
          button(tagName(group, value), () => { wanted.delete(value); draw() }, { key: `chip-${group}-${value}`, icon: "close-small", label: t("removeFilter", { name: tagName(group, value) }) }))),
        button(t("clear"), clearFilters, { variant: "ghost" }),
      ]) : null,
      actions,
      here().models && rows.length
        ? ui.virtualList({
            // A new key per filter and order, so a changed list starts at its top.
            key: `${listName()}-${grouped.Get()}-${sort.Get()}-${Object.values(here().filters).map((wanted) => [...wanted].join()).join("-")}`, w: "full", grow: 1, shrink: true, minH: 0, count: rows.length, estimatedRowHeight: 44,
            version: `${changed.Version()}:${fields.search.Version()}:${lang()}:${sort.Version()}:${currentKey()}`, rowKey: (index) => { const row = rows[index]; return "items" in row ? `group-${row.id}` : row.key },
            renderRow: (index) => { const row = rows[index]; return "items" in row ? groupRow(view, row) : modelRow(view, row) },
          })
        : ui.col({ w: "full", grow: 1, center: true, gap: 8 }, [
            small(!here().models ? t("loading") : here().models?.length ? t("empty") : t(own ? "empty" : listName() === "manual" ? "nameFirst" : "noNew")),
            here().models && filtering() ? button(t("clear"), clearFilters) : null,
          ]),
      details(view) ?? small(t(own ? "pickHint" : "pickNew"), { color: "text-weaker" }),
    ]
  }

  const grouping = () => grouped.Get() !== "no"
  const searching = () => wordsOf(fields.search).length > 0 || filtering()
  /** Groups are closed in the full list, and open where the list is short: after a search, or for models that are not here yet. */
  const startsOpen = () => searching() || listName() !== "models"
  /** @param {string} id */
  const isOpen = (id) => startsOpen() !== here().turned.has(id)
  /** The rows to draw: the models alone, or under their providers. The provider of the first model comes first. @param {Item[]} list @returns {(Item | Group)[]} */
  function rowsOf(list) {
    if (!grouping()) return list
    /** @type {Map<string, Item[]>} */
    const groups = new Map()
    for (const item of list) groups.set(item.model.providerID, [...(groups.get(item.model.providerID) ?? []), item])
    // A connected provider without any model can still get some from its own list.
    if (listName() === "models" && here().models && !searching()) for (const id of Object.keys(state.keys)) if (!groups.has(id)) groups.set(id, [])
    return [...groups].flatMap(([id, items]) => [
      { id, items }, ...(isOpen(id) ? [...items.filter((item) => item.model.fresh), ...items.filter((item) => !item.model.fresh)] : []),
    ])
  }

  /** @param {any} view @param {Group} group */
  function groupRow(view, { id, items }) {
    const own = listName() === "models"
    const { checked, turned } = here()
    const picked = items.filter((item) => checked.has(item.key)).length
    const all = items.length > 0 && picked === items.length
    const open = isOpen(id)
    const name = (own ? state.keys[id]?.name : state.tab === "manual" ? state.manual?.found?.name : "") || id
    const keys = own ? state.keys[id]?.list ?? [] : []
    const accounts = keys.filter((key) => key.kind === "account").length
    const labels = keys.filter((key) => key.label && keys.length > 1).map((key) => (key.active ? t("activeKey", { name: key.label }) : key.label))
    const working = items.filter((item) => item.status === "ok").length
    const fresh = items.filter((item) => item.model.fresh).length
    const facts = directed([
      t("count", { n: items.length - fresh }), working ? t("nWorking", { n: working }) : "",
      accounts ? t("nAccounts", { n: accounts }) : "", own && (keys.length > accounts || !accounts) ? (keys.length ? t("nKeys", { n: keys.length - accounts }) : t("noKey")) : "",
      labels.join(lang() === "fa" ? "، " : ", "),
    ].filter(Boolean).map((fact) => `\u2068${fact}\u2069`).join("  ·  "))
    const check = own ? state.checks[id] : undefined
    const turn = () => { turned.has(id) ? turned.delete(id) : turned.add(id); draw() }
    return ui.row({ w: "full", h: 48, py: 2 }, [ui.row({ w: "full", h: "full", px: 8, gap: 8, align: "center", radius: 6, fill: "surface-1" }, [
      ui.checkbox({
        text: "", label: t("selectGroup", { name }), checked: all, indeterminate: picked > 0 && !all, disabled: !items.length,
        onChange: view.Handler(() => { for (const item of items) all ? checked.delete(item.key) : checked.add(item.key); draw() }),
      }),
      ui.row({ grow: 1, shrink: true, minW: 0, h: "full", gap: 8, align: "center", role: "button", label: name, focusable: true, radius: 6, px: 4, hover: "surface-hover", onPress: view.Handler(turn) }, [
        ui.icon(open ? "chevron-down" : "chevron-right", { size: 14, color: "text-weak" }),
        ui.col({ grow: 1, shrink: true, minW: 0, align: "start" }, [
          ui.text(name, { truncate: true, color: "text-strong", weight: "medium", dir: "auto" }),
          ui.text(facts, { size: 12, truncate: true, color: "text-weak" }),
        ]),
        check && !fresh ? ui.text(/^([ec]_\w+|upToDate)$/.test(check) ? t(check) : check, { size: 12, color: check === "upToDate" ? "status-success" : "status-danger", truncate: true, maxW: 180 }) : null,
        fresh && own ? ui.badge({ text: t("nNew", { n: fresh }), variant: "success" }) : null,
      ]),
      own ? ui.iconButton({ icon: "refresh", label: t("findNew"), help: t("findNew"), size: "small", disabled: state.checking.active || !keys.length, onPress: view.Handler(() => checkProviders([id])) }) : null,
    ])])
  }

  /** @param {any} view @param {Item} item */
  function modelRow(view, { model, key, status }) {
    const top = best(key)
    const on = here().checked.has(key)
    return ui.row({ w: "full", h: 44, pl: grouping() ? 22 : 2, pr: 2, gap: 6, align: "center" }, [
      ui.checkbox({
        text: "", label: model.name, checked: on,
        onChange: view.Handler(() => { on ? here().checked.delete(key) : here().checked.add(key); draw() }),
      }),
      ui.row({
        grow: 1, shrink: true, minW: 0, h: "full", gap: 10, align: "center", role: "button", label: model.name, focusable: true,
        selected: here().marked === key, radius: 6, px: 8, hover: "surface-hover", onPress: view.Handler(() => press(model)),
      }, [
        ui.col({ grow: 1, shrink: true, minW: 0, align: "start" }, [
          ui.text(model.name, { truncate: true, color: "text-strong", dir: "ltr" }),
          // Under its provider, the exact name tells apart models that show the same title.
          ui.text(grouping() ? model.id : model.providerID, { size: 12, truncate: true, color: "text-weaker", dir: "ltr" }),
        ]),
        model.fresh ? ui.badge({ text: t("fresh"), variant: "neutral" }) : null,
        key === currentKey() && listName() === "models" ? ui.text(t("inUse"), { size: 12, color: "text-weak" }) : null,
        top?.result.ok && top.route !== DIRECT ? ui.text(t("via", { name: routeName(top.route) }), { size: 12, color: "text-weak", truncate: true, maxW: 140 }) : null,
        status === "none" || !top ? ui.text(t("none"), { size: 12, color: "text-weaker" })
          : ui.badge({ text: resultText(top.result), variant: top.result.ok ? "success" : "danger" }),
      ]),
    ])
  }

  /** @param {any} view */
  function details(view) {
    const { button, small } = parts(view)
    const model = here().models?.find((item) => keyOf(item) === here().picked)
    if (!model) return
    const results = state.results[here().picked] ?? {}
    const [result, ...older] = (results[state.route] ?? []).slice(0, 6)
    const keys = state.keys[model.providerID]?.list.length
    const facts = directed([
      model.providerID, keys ? t("nKeys", { n: keys }) : "",
      model.context ? t("context", { n: I18n.Number(model.context, { notation: "compact" }) }) : "",
      model.input || model.output ? t("price", { in: model.input, out: model.output }) : t("free"),
    ].filter(Boolean).map((fact) => `\u2068${fact}\u2069`).join("  ·  "))
    return ui.col({ w: "full", gap: 8, pad: 12, radius: 8, shrink: false, fill: "surface-1", border: "border-weak" }, [
      ui.row({ w: "full", justify: "between", gap: 8, align: "center" }, [
        ui.col({ grow: 1, shrink: true, minW: 0, align: "start" }, [
          ui.text(model.name, { weight: "medium", color: "text-strong", truncate: true, dir: "ltr" }),
          small(facts),
        ]),
        ui.iconButton({ icon: "close-small", label: t("close"), size: "small", onPress: view.Handler(closeDetails) }),
      ]),
      ui.row({ w: "full", gap: 8, align: "center" }, [
        small(t("route"), { shrink: false }),
        withIcon("globe", ui.select({
          key: "route", w: 260, value: state.route, label: t("route"),
          options: routeIDs().map((id) => ({ value: id, label: results[id]?.[0] ? directed(`\u2068${routeName(id)}\u2069  (${resultText(results[id][0])})`) : routeName(id) })),
          onChange: view.Handler((/** @type {UiEvent} */ event) => { state.route = event.value ?? DIRECT; draw() }),
        })),
      ]),
      result ? small(result.ok ? t("first", result) : t(`r_${result.code}`), { color: result.ok ? "status-success" : "status-danger" }) : null,
      result?.message ? ui.text(result.message, { size: 12, color: "text-weaker", dir: "ltr", maxLines: 2, wrap: true, selectable: true }) : null,
      older.length ? small(t("history", { list: older.map((item) => (item.ok ? item.total : "×")).join(" , ") })) : null,
      ...(listName() !== "models" || model.fresh ? [] : [ui.checkbox({
        text: t("wholeProvider", { name: model.providerID }), checked: state.wholeProvider,
        onChange: view.Handler(() => { state.wholeProvider = !state.wholeProvider; draw() }),
      }),
      state.confirm === "sessions"
        ? ui.row({ w: "full", gap: 8, align: "center" }, [
            small(t("useAllSure"), { grow: 1, color: "text-base" }),
            button(t("yes"), () => use(model, { ...state, allSessions: true }), { variant: "primary" }),
            button(t("cancel"), () => { state.confirm = null; draw() }, { variant: "ghost" }),
          ])
        : ui.row({ w: "full", gap: 8 }, [
            button(t("useHere"), () => use(model, state), { variant: "primary", disabled: state.busy }),
            button(t("useAll"), () => { state.confirm = "sessions"; draw() }, { disabled: state.busy, loading: state.busy }),
          ])]),
    ])
  }

  /** @param {any} view */
  function proxiesTab(view) {
    const { button, small } = parts(view)
    if (state.form) return proxyForm(view, state.form)
    return [
      ui.row({ w: "full", gap: 8 }, [
        button(t("addProxy"), () => openForm(), { variant: "primary", icon: "plus-small" }),
        state.proxies.length ? button(t("checkAll"), () => ping(state.proxies.map((proxy) => proxy.id)), { disabled: state.pinging, loading: state.pinging }) : null,
      ]),
      state.proxies.length ? null : small(t("noProxies")),
      ui.col({ w: "full", grow: 1, shrink: true, minH: 0, gap: 4, scrollY: true }, state.proxies.map((proxy) => {
        const { ping: last } = proxy
        const status = state.pinging ? t("checking") : !last ? t("notChecked") : last.ok ? t("ms", { n: last.ms }) : t("fail")
        return ui.row({ key: proxy.id, w: "full", pad: 10, gap: 10, align: "center", radius: 8, fill: "surface-1" }, [
          ui.col({ grow: 1, shrink: true, minW: 0, align: "start" }, [
            ui.text(proxy.name, { color: "text-strong", truncate: true, dir: "auto" }),
            ui.text(`${proxy.type.toUpperCase()}  ${proxy.host}:${proxy.port}`, { size: 12, color: "text-weaker", truncate: true, dir: "ltr" }),
            last && !last.ok ? ui.text(last.message ?? "", { size: 12, color: "status-danger", dir: "ltr", maxLines: 2, wrap: true }) : null,
          ]),
          ui.badge({ text: status, variant: !last || state.pinging ? "neutral" : last.ok ? "success" : "danger" }),
          ui.iconButton({ icon: "refresh", label: t("check"), size: "small", disabled: state.pinging, onPress: view.Handler(() => ping([proxy.id])) }),
          ui.iconButton({ icon: "pencil-line", label: t("edit"), size: "small", onPress: view.Handler(() => openForm(proxy)) }),
          ui.iconButton({
            icon: "trash", label: t("remove"), size: "small",
            onPress: view.Handler(() => run(async () => {
              state.proxies = (await call("removeProxy", { id: proxy.id })).proxies
              state.testRoutes.delete(proxy.id)
              if (state.route === proxy.id) state.route = DIRECT
            })),
          }),
        ])
      })),
    ]
  }

  /** @param {any} view @param {{ id?: string, type: string, hasPass: boolean }} form */
  function proxyForm(view, form) {
    const { button, small } = parts(view)
    /** @param {string} label @param {any} editor @param {any} [props] */
    const field = (label, editor, props = {}) => ui.col({ gap: 4, shrink: true, w: "full" }, [
      small(t(label)),
      ui.field({ editor, label: t(label), dir: "ltr", w: "full", onSubmit: view.Handler(saveProxy), ...props }),
    ])
    return [
      ui.text(t(form.id ? "editProxy" : "addProxy"), { weight: "medium", color: "text-strong" }),
      ui.row({ w: "full" }, [ui.segmented({
        value: form.type, showLabels: true, label: t("type"), items: [{ id: "socks5", label: "SOCKS5" }, { id: "http", label: "HTTP" }],
        onChange: view.Handler((/** @type {UiEvent} */ event) => { form.type = event.value === "http" ? "http" : "socks5"; draw() }),
      })]),
      ui.row({ w: "full", gap: 8 }, [
        field("server", fields.host, { placeholder: "127.0.0.1" }),
        ui.col({ w: 110, shrink: false }, [field("port", fields.port, { placeholder: form.type === "http" ? "8080" : "1080" })]),
      ]),
      small(t("paste"), { color: "text-weaker" }),
      ui.row({ w: "full", gap: 8 }, [field("user", fields.user), field("pass", fields.pass, { secure: true, placeholder: form.hasPass ? t("passKept") : "" })]),
      field("name", fields.name, { dir: "auto" }),
      small(t("stored"), { color: "text-weaker" }),
      ui.row({ w: "full", gap: 8 }, [
        button(t("save"), saveProxy, { variant: "primary" }),
        button(t("cancel"), () => { state.form = null; note("") }, { variant: "ghost" }),
      ]),
      ui.spacer(),
    ]
  }

  /** @param {any} view */
  function manualTab(view) {
    const { button, small, card } = parts(view)
    const { manual } = state
    if (!manual) return []
    const back = button(t("back"), cancelManual, { variant: "ghost", icon: "arrow-left", disabled: state.busy || state.run.active })
    /** @param {string} label @param {Editor} editor @param {any} [props] */
    const field = (label, editor, props = {}) => ui.col({ gap: 4, shrink: true, w: "full" }, [
      small(t(label)), ui.field({ editor, label: t(label), dir: "ltr", w: "full", onSubmit: view.Handler(tryAddress), ...props }),
    ])
    if (manual.found) {
      return [
        ui.row({ w: "full", gap: 8, align: "center" }, [
          back,
          ui.col({ grow: 1, shrink: true, minW: 0, align: "start" }, [
            ui.text(manual.found.name, { weight: "medium", color: "text-strong", truncate: true, dir: "auto" }),
            ui.text(manual.found.address, { size: 12, color: "text-weaker", truncate: true, dir: "ltr" }),
          ]),
        ]),
        manual.listed ? null : small(t("notListed"), { color: "status-warning" }),
        ui.row({ w: "full", gap: 8, align: "center", shrink: false }, [
          ui.field({ editor: fields.names, placeholder: t("names"), label: t("names"), size: "small", grow: 1, shrink: true, minW: 0, dir: "auto", onSubmit: view.Handler(nameModels) }),
          button(t("addNames"), nameModels, { icon: "plus-small", disabled: state.busy }),
        ]),
        ...modelsTab(view),
      ]
    }
    const open = /^http:\/\//i.test(fields.address.Text().trim()) && !/^http:\/\/(localhost|127\.|\[::1\]|10\.|192\.168\.)/i.test(fields.address.Text().trim())
    return [
      ui.row({ w: "full" }, [back]),
      card([
        ui.text(t("addProvider"), { weight: "medium", color: "text-strong" }),
        small(t("manualWhat")),
        field("address", fields.address, { placeholder: "https://api.example.com/v1" }),
        open ? small(t("openAddress"), { color: "status-warning" }) : null,
        field("key", fields.key, { secure: true }),
        ui.row({ w: "full", gap: 8 }, [
          field("name", fields.title, { dir: "auto" }),
          ui.col({ gap: 4, shrink: true, w: "full" }, [small(t("route")), withIcon("globe", ui.select({
            key: "manual-route", value: manual.route, label: t("route"), options: routeIDs().map((id) => ({ value: id, label: routeName(id) })),
            onChange: view.Handler((/** @type {UiEvent} */ event) => { manual.route = event.value ?? DIRECT; draw() }),
          }))]),
        ]),
        ui.row({ w: "full" }, [button(t("findModels"), tryAddress, { variant: "primary", icon: "magnifying-glass", disabled: state.busy, loading: state.busy })]),
      ]),
      ui.spacer(),
    ]
  }

  /** @param {any} view */
  function restoreTab(view) {
    const { button, small, secret, card } = parts(view)
    const { restore } = state
    if (restore && lists.restore.models) {
      return [
        ui.row({ w: "full", gap: 8, align: "center" }, [
          small(t("openWhat", { n: lists.restore.models.length, total: restore.total }), { grow: 1, shrink: true, color: "text-base" }),
          button(t("closeFile"), closeBackup, { icon: "close-small", variant: "ghost", disabled: state.busy }),
        ]),
        ...modelsTab(view),
      ]
    }
    return [
      card([
        ui.text(t("restoreTitle"), { weight: "medium", color: "text-strong" }),
        small(t("restoreWhat")),
        restore ? ui.text(restore.path, { size: 12, color: "text-weak", dir: "ltr", wrap: true }) : null,
        restore?.locked ? secret("restorePass", fields.restorePass, () => exclusive(openBackup)) : null,
        ui.row({ w: "full", gap: 8 }, [
          restore?.locked ? button(t("unlock"), () => exclusive(openBackup), { variant: "primary", disabled: state.busy }) : null,
          button(t("pickBackup"), pickBackup, { variant: restore ? "secondary" : "primary", icon: "folder", disabled: state.busy }),
          restore ? button(t("cancel"), closeBackup, { variant: "ghost", disabled: state.busy }) : null,
        ]),
      ]),
      ui.spacer(),
    ]
  }

  /** @param {any} view */
  function aboutTab(view) {
    const { small, card } = parts(view)
    return [
      card([
        ui.row({ w: "full", gap: 10, align: "center" }, [
          ui.icon("models", { size: 20, color: "text-strong" }),
          ui.text("Model Manager", { weight: "medium", color: "text-strong" }),
          ui.badge({ text: t("version", { n: state.version || "-" }), variant: "neutral" }),
        ]),
        small(t("aboutWhat"), { color: "text-base" }),
        small(t("aboutKeys")),
      ]),
      card([
        ui.text(t("updates"), { weight: "medium", color: "text-strong" }),
        small(t("updatesLater")),
      ]),
      ui.spacer(),
    ]
  }

  /** @param {any} view */
  function manager(view) {
    return ui.col({ w: "full", h: "full", minH: 0, gap: 10, pad: 16, dir: "ltr" }, [
      ui.row({ w: "full", justify: "between", align: "center" }, [
        ui.segmented({
          value: state.tab === "manual" ? "models" : state.tab, showLabels: true, label: t("title"),
          items: [{ id: "models", label: t("models"), icon: "models" }, { id: "restore", label: t("restore"), icon: "archive" }, { id: "proxies", label: t("proxies"), icon: "globe" }, { id: "about", label: t("about"), icon: "info" }],
          onChange: view.Handler((/** @type {UiEvent} */ event) => { if (state.busy) return; closeDetails(); if (state.manual) cancelManual(); state.tab = event.value ?? "models"; fields.provider.SetText(""); note("") }),
        }),
        withIcon("outline-text", ui.select({
          key: "language", value: lang(), label: t("language"), options: [{ value: "fa", label: "فارسی" }, { value: "en", label: "English" }],
          onChange: view.Handler((/** @type {UiEvent} */ event) => { language.Set(event.value ?? "en"); state.note.text = ""; badges(); draw() }),
        })),
      ]),
      ...({ models: modelsTab, manual: manualTab, restore: restoreTab, proxies: proxiesTab, about: aboutTab }[state.tab] ?? modelsTab)(view),
      state.note.text ? ui.text(state.note.text, { size: 12, w: "full", wrap: true, color: state.note.bad ? "status-danger" : "status-success", selectable: true }) : null,
    ])
  }
  ctx.AddDialog({
    id: "manager",
    title: "Model Manager",
    size: "large",
    render: (view) => {
      const editors = Object.values(fields).map((editor) => editor.Version()).join(",")
      return view.Memo("manager", `${changed.Version()}:${editors}:${language.Version()}:${sort.Version()}:${grouped.Version()}:${I18n.Locale().id}:${currentKey()}`, () => {
        // Without this, a drawing error leaves an empty window and no reason.
        try { return manager(view) } catch (error) {
          return ui.text(String(error instanceof Error ? error.stack ?? error.message : error), { wrap: true, selectable: true, color: "status-danger", dir: "ltr", pad: 16 })
        }
      })
    },
  })

  ctx.AddPopover({
    id: "combo", width: 270,
    render: (view, props) => view.Memo(`combo-${props.data?.id}`, `${changed.Version()}:${fields.search.Version()}:${fields.provider.Version()}:${language.Version()}`, () => comboList(view, props.data?.id)),
  })
  /** @param {string} directory */
  const enter = (directory) => {
    if (directory === state.directory) return false
    state.directory = directory
    Object.assign(lists, { models: emptyList(), restore: emptyList(), manual: emptyList() })
    Object.assign(state, { restore: null, manual: null, checks: {}, confirm: null, known: null, fresh: [], tab: state.form ? "proxies" : "models" })
    return true
  }
  /** @param {string} directory */
  const open = (directory) => {
    enter(directory)
    // A popover would look more like OpenCode's own list, but the host cannot anchor one to a composer button.
    try { Dialog.Open("manager") } catch (error) { Toast.Error(t("title"), error instanceof Error ? error.message : String(error)) }
    run(load)
  }
  ctx.AddSlot({
    id: "open",
    at: "composer.toolbar",
    render: (view, props) => {
      const key = currentKey()
      // Saved results show on the button and in OpenCode's own list before the window is opened. Opening it reports any error.
      if (!state.directory && props.directory && enter(props.directory)) task.spawn(async () => { try { await load(); draw() } catch {} })
      return view.Memo("open", `${changed.Version()}:${language.Version()}:${I18n.Locale().id}:${key}:${props.directory}`, () => {
        const item = key ? best(key) : undefined
        const text = state.run.active ? `${state.run.done}/${state.run.total}` : item ? resultText(item.result) : t("open")
        const now = Composer.Model()
        const route = now ? savedRoute(now.providerId, now.modelId) : DIRECT
        const start = ui.row({
          key: "ocmm-open", h: 28, px: 8, gap: 4, align: "center", radius: 6, role: "button", label: t("title"), help: t("title"), focusable: true, hover: "surface-hover",
          onPress: view.Handler(() => open(props.directory || Composer.Directory())),
        }, [
          ui.icon("models", { size: 14, color: "text-weak" }),
          ui.text(text, { size: 13, color: "text-base" }),
          ui.icon("chevron-down", { size: 14, color: "text-weak" }),
        ])
        if (!now) return start
        const choices = routeIDs().map((id) => ({ value: id, label: routeName(id) }))
        // A model can still point at a proxy that was deleted.
        if (!routeIDs().includes(route)) choices.push({ value: route, label: routeName(route) })
        return ui.row({ gap: 2, align: "center" }, [start, withIcon("globe", ui.select({
          key: "ocmm-route", value: route, label: t("routeOf"), maxW: props.compact ? 110 : 170, options: [...choices, { value: "+", label: t("addProxy") }],
          onChange: view.Handler((/** @type {UiEvent} */ event) => {
            if (event.value === "+") { state.tab = "proxies"; openForm(); open(props.directory || Composer.Directory()) }
            else if (event.value && event.value !== route) setRoute(now.providerId, now.modelId, event.value)
          }),
        }))])
      })
    },
  })
})
