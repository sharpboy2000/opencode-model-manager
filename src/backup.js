// The backup file: chosen models with their providers, keys, proxies and connections, and an optional password.
import { createCipheriv, createDecipheriv, randomBytes, randomUUID, scrypt } from "node:crypto"
import { readFile, stat, writeFile } from "node:fs/promises"
import { join } from "node:path"
import { promisify } from "node:util"
import { allProviders, BLOCKS, globalProviders, isObject, merge, same, writeProviders } from "./config.js"
import { bareModel, configModel, describe, modelKey, writesText } from "./providers.js"

// Errors that start with e_ are names of texts in gui/text.js.
const APP = "opencode-model-manager"
const VERSION = 1
const COST = { N: 2 ** 17, r: 8, p: 1, maxmem: 2 ** 28 }
const MAX_BYTES = 32 * 1024 * 1024
const derive = promisify(scrypt)
const stampNow = () => new Date().toISOString().slice(0, 19).replace(/[-:]/g, "").replace("T", "-")

async function seal(data, password) {
  const head = { app: APP, version: VERSION, created: new Date().toISOString() }
  if (!password) return { ...head, encrypted: false, data }
  const salt = randomBytes(16)
  const iv = randomBytes(12)
  const cipher = createCipheriv("aes-256-gcm", await derive(password, salt, 32, COST), iv)
  const body = Buffer.concat([cipher.update(JSON.stringify(data), "utf8"), cipher.final()])
  const text = (bytes) => bytes.toString("base64")
  return { ...head, encrypted: true, salt: text(salt), iv: text(iv), tag: text(cipher.getAuthTag()), data: text(body) }
}

/** Returns `{ data }`, or `{ locked, wrong }` when the file needs a password. */
async function unseal(path, password) {
  if ((await stat(path)).size > MAX_BYTES) throw new Error("e_notBackup")
  let file
  try { file = JSON.parse(await readFile(path, "utf8")) } catch { throw new Error("e_notBackup") }
  if (file?.app !== APP) throw new Error("e_notBackup")
  if (file.version !== VERSION) throw new Error("e_newer")
  let data = file.data
  if (file.encrypted) {
    if (!password) return { locked: true, wrong: false }
    const bytes = (name) => Buffer.from(String(file[name]), "base64")
    const key = await derive(password, bytes("salt"), 32, COST)
    try {
      const decipher = createDecipheriv("aes-256-gcm", key, bytes("iv"), { authTagLength: 16 })
      decipher.setAuthTag(bytes("tag"))
      data = JSON.parse(Buffer.concat([decipher.update(bytes("data")), decipher.final()]).toString("utf8"))
    } catch { return { locked: true, wrong: true } }
  }
  const list = (value) => (Array.isArray(value) ? value.filter(isObject) : [])
  if (!isObject(data)) throw new Error("e_notBackup")
  return { data: { config: isObject(data.config) ? data.config : {}, keys: list(data.keys), proxies: list(data.proxies), routes: isObject(data.routes) ? data.routes : {}, providers: list(data.providers), models: list(data.models) } }
}

const sameProxy = (a, b) => a.type === b.type && a.host === b.host && Number(a.port) === Number(b.port) && (a.user ?? "") === (b.user ?? "")
const validProxy = (proxy) => ["http", "socks5"].includes(proxy.type) && typeof proxy.host === "string" && proxy.host && proxy.port > 0 && proxy.port < 65536

const REFERENCE = /\{(?:env|file):([^}"]+)\}/g
/** Settings without the key, which has its own place in the file. Values read from a variable or a file stay out too. */
function withoutSecrets(info, config) {
  const { apiKey, ...settings } = info.settings ?? {}
  const referred = JSON.stringify(config ?? {}).search(REFERENCE) >= 0
  const { headers, body, ...rest } = info
  if (referred) return { ...rest, settings: settings.baseURL ? { baseURL: settings.baseURL } : {} }
  return { ...info, settings }
}
const blockOf = (config, id) => BLOCKS.find((block) => isObject(config[block]?.[id]))
const baseOf = (value) => String(value?.settings?.baseURL ?? value?.options?.baseURL ?? "").replace(/\/+$/, "")
/** One provider's config with only some of its models. */
function onlyModels(value, ids) {
  if (!isObject(value.models)) return value
  return { ...value, models: Object.fromEntries(Object.entries(value.models).filter(([id]) => ids.has(id))) }
}
const groupIDs = (models) => {
  const out = new Map()
  for (const { providerID, id } of models) out.set(providerID, (out.get(providerID) ?? new Set()).add(id))
  return out
}

/** @param {{ ctx: any, tools: any, proxies: () => Promise<any[]>, routes: () => Promise<Record<string, string>>, update: Function }} plugin */
export function backups({ ctx, tools, proxies, routes, update }) {
  /** Saved API keys of some providers, and the names of accounts whose sign-in cannot move to another computer. */
  async function savedKeys(wanted) {
    const all = await ctx.integration.list()
    const keys = []
    const left = []
    for (const integration of all.data ?? all) {
      if (wanted && !wanted.has(integration.id)) continue
      const active = integration.connections.length ? await ctx.integration.connection.active(integration.id) : undefined
      for (const connection of integration.connections) {
        const value = connection.type === "credential" && connection.method === "key" ? await ctx.integration.connection.resolve(connection) : undefined
        if (value?.type !== "key") { left.push(connection.type === "env" ? connection.name : integration.name); continue }
        keys.push({ provider: integration.id, label: connection.label, key: value.key, ...(value.metadata ? { metadata: value.metadata } : {}), active: active?.id === connection.id, id: connection.id })
      }
    }
    return { keys, left }
  }

  /** Saves only the chosen models and what they need: their providers, keys, connections and proxies. */
  async function save({ directory, password, models: chosen }) {
    const wanted = groupIDs(chosen)
    const all = await allProviders(ctx.location.directory)
    const config = {}
    for (const block of BLOCKS) {
      const kept = Object.entries(isObject(all[block]) ? all[block] : {}).filter(([id, value]) => wanted.has(id) && isObject(value))
      if (kept.length) config[block] = Object.fromEntries(kept.map(([id, value]) => [id, onlyModels(value, wanted.get(id))]))
    }
    const raw = (id) => BLOCKS.map((block) => config[block]?.[id])
    const active = (await tools.active()).filter((provider) => wanted.has(provider.id))
    const models = (await tools.models()).filter((model) => wanted.get(model.providerID)?.has(model.id))
    if (!models.length) throw new Error("e_nothingChosen")
    const { keys, left } = await savedKeys(new Set(active.flatMap((provider) => [provider.id, provider.integrationID])))
    const used = Object.fromEntries(Object.entries(await routes()).filter(([key]) => {
      const [providerID, id] = key.split("\n")
      return id === undefined ? wanted.has(providerID) : wanted.get(providerID)?.has(id)
    }))
    const list = (await proxies()).filter((proxy) => Object.values(used).includes(proxy.id)).map(({ ping, history, ...proxy }) => proxy)
    // A config can point at a variable or a file instead of holding the key itself.
    for (const [, name] of JSON.stringify(config).matchAll(REFERENCE)) left.push(name)
    const data = {
      config, keys: keys.map(({ id, ...key }) => key), proxies: list, routes: used,
      providers: active.map((provider) => withoutSecrets(provider, raw(provider.id))),
      models: models.map((model) => withoutSecrets(model, raw(model.providerID))),
    }
    const inConfig = [...wanted.keys()].filter((id) => /^(?!.*\{(?:env|file):)/.test(tools.configKey(config, id) ?? "{env:"))
    const path = join(directory, `opencode-models-${stampNow()}.json`)
    await writeFile(path, JSON.stringify(await seal(data, password), null, 2), { mode: 0o600, flag: "wx" })
    return { path, models: models.length, providers: wanted.size, keys: keys.length + inConfig.length, proxies: list.length, left: [...new Set(left)] }
  }

  let opened // the file that is open now, so its password is needed once

  /** A file from before models were listed in it holds them only in its config. */
  function modelsOf(file) {
    if (file.models.length) return file.models.filter((model) => typeof model.providerID === "string" && typeof model.id === "string" && writesText(model))
    return BLOCKS.flatMap((block) => Object.entries(isObject(file.config[block]) ? file.config[block] : {}).flatMap(([providerID, value]) =>
      Object.entries(isObject(value?.models) ? value.models : {}).map(([id, model]) => bareModel(providerID, id, model?.name))))
  }
  function providerOf(file, id) {
    const found = file.providers.find((provider) => provider.id === id)
    if (found) return found
    const value = file.config[blockOf(file.config, id)]?.[id]
    return value && { id, name: value.name ?? id, activation: "enabled", package: value.package ?? "@opencode/ai/providers/openai-compatible", settings: { baseURL: baseOf(value) } }
  }
  function keyIn(file, id) {
    const integration = providerOf(file, id)?.integrationID ?? id
    const keys = file.keys.filter((key) => key.provider === integration)
    const own = tools.configKey(file.config, id)
    return (keys.find((key) => key.active) ?? keys[0])?.key ?? (own && !/\{(env|file):/.test(own) ? own : undefined)
  }

  /** Opens a file and lists the models this computer does not have. Writes nothing. */
  async function open({ path, password }) {
    opened = undefined
    const { data: file, ...lock } = await unseal(path, password)
    if (!file) return lock
    const active = new Map((await tools.active()).map((provider) => [provider.id, provider]))
    const mine = await allProviders(ctx.location.directory)
    /** A provider here can have the same name and another address. The one from the file then gets a new name. */
    const localID = (id) => {
      const theirs = file.config[blockOf(file.config, id)]?.[id]
      const taken = (name) => {
        const here = active.get(name) ?? mine[blockOf(mine, name)]?.[name]
        return here && baseOf(here) && baseOf(theirs) && baseOf(here) !== baseOf(theirs)
      }
      let name = id
      for (let n = 2; theirs && taken(name); n++) name = `${id}-${n}`
      return name
    }
    const have = new Set((await tools.models()).map((model) => modelKey(model.providerID, model.id)))
    const candidates = new Map()
    const all = modelsOf(file)
    for (const model of all) {
      const providerID = localID(model.providerID)
      const key = modelKey(providerID, model.id)
      if (have.has(key)) continue
      const local = active.get(providerID)
      const provider = local ?? { ...providerOf(file, model.providerID), id: providerID }
      candidates.set(key, { model: { ...model, providerID }, source: model.providerID, provider, key: local ? await tools.keyOf(local) : keyIn(file, model.providerID) })
    }
    const saved = (await savedKeys()).keys
    const known = await proxies()
    opened = { file, candidates, localID }
    return {
      models: [...candidates.values()].map((item) => describe(item.model)), total: all.length,
      extraKeys: file.keys.filter((key) => !saved.some((old) => old.provider === key.provider && old.key === key.key)).length,
      extraProxies: file.proxies.filter((proxy) => validProxy(proxy) && !known.some((old) => sameProxy(old, proxy))).length,
    }
  }

  async function connectKeys(keys) {
    const saved = (await savedKeys()).keys
    const missing = keys.filter((key) => typeof key.provider === "string" && typeof key.key === "string" && !saved.some((old) => old.provider === key.provider && old.key === key.key))
    const failed = []
    let added = 0
    for (const provider of new Set(missing.map((key) => key.provider))) {
      // OpenCode needs a moment to know a provider that was just written to its config.
      for (let i = 0; i < 20; i++) {
        const all = await ctx.integration.list()
        if ((all.data ?? all).some((item) => item.id === provider)) break
        await new Promise((resolve) => setTimeout(resolve, 250))
      }
      const before = saved.find((key) => key.provider === provider && key.active)
      // Adding a key makes it the active one, so the one that should be active goes last.
      const list = missing.filter((key) => key.provider === provider).sort((a, b) => Number(!!a.active) - Number(!!b.active))
      for (const { key, label, metadata } of list) {
        try { await ctx.integration.connect.key({ integrationID: provider, key, ...(label ? { label } : {}), ...(metadata ? { answer: metadata } : {}) }); added++ } catch { failed.push(provider) }
      }
      if (before) await ctx.credential.activate({ credentialID: before.id })
    }
    return { added, failed: [...new Set(failed)] }
  }

  /** Writes models into the config. `theirs` is the provider as another config had it, when there is one. */
  async function writeModels(items, copied = false) {
    const mine = await globalProviders()
    const everywhere = await allProviders(ctx.location.directory)
    const active = new Set((await tools.active()).map((provider) => provider.id))
    const groups = Map.groupBy(items, (item) => item.model.providerID)
    const changes = []
    for (const [id, group] of groups) {
      const { theirs, theirBlock } = group[0]
      const block = blockOf(mine, id) ?? blockOf(everywhere, id) ?? theirBlock ?? "providers"
      const old = mine[block]?.[id]
      const ids = new Set(group.map((item) => item.model.id))
      const next = theirs && block === theirBlock ? onlyModels(theirs, ids) : {}
      // A model that no config names comes with its provider's key, unless the provider is already connected here.
      if (active.has(id) || theirs) {
        const named = group.filter((item) => !isObject(theirs?.models?.[item.model.id]) && (active.has(id) || !theirs.discovery) || block !== theirBlock)
        if (named.length) next.models = { ...next.models, ...Object.fromEntries(named.map((item) => [item.model.id, configModel(item.model, block)])) }
      }
      const value = merge(old, next)
      if (Object.keys(next).length && !(old && same(old, value))) changes.push({ block, id, value })
    }
    return writeProviders(changes, copied ? undefined : stampNow())
  }

  /** Adds the chosen models of the open file. What this computer already has always stays as it is. */
  async function add({ models, extras, copied }) {
    if (!opened) throw new Error("e_closed")
    const { file, candidates, localID } = opened
    const chosen = models.map(({ providerID, id, route }) => ({ ...candidates.get(modelKey(providerID, id)), route })).filter((item) => item.model)
    const sources = new Set(chosen.map((item) => item.source))
    const copy = await writeModels(chosen.map((item) => {
      const theirBlock = blockOf(file.config, item.source)
      return { model: item.model, theirBlock, theirs: file.config[theirBlock]?.[item.source] }
    }), copied)

    const integrations = new Map([...sources].map((id) => [providerOf(file, id)?.integrationID ?? id, id]))
    const keys = file.keys.filter((key) => extras || integrations.has(key.provider))
      .map((key) => { const id = localID(key.provider); return { ...key, provider: id } })
    const { added, failed } = await connectKeys(keys)

    const wanted = new Set(chosen.map((item) => modelKey(item.source, item.model.id)))
    const fileRoutes = Object.entries(file.routes).filter(([key]) => extras || wanted.has(key) || sources.has(key))
    const proxyID = new Map([["direct", "direct"]])
    let newProxies = 0
    await update("proxies", [], (old) => {
      const list = [...old]
      for (const proxy of file.proxies.filter(validProxy)) {
        let at = list.find((item) => sameProxy(item, proxy))
        if (!at) {
          if (!extras && !fileRoutes.some(([, id]) => id === proxy.id)) continue
          const { id, name, type, host, port, user, pass } = proxy
          at = { id: !id || list.some((item) => item.id === id) ? randomUUID() : id, name: name || `${host}:${port}`, type, host, port: Number(port), user: user ?? "", pass: pass ?? "" }
          list.push(at)
          newProxies++
        }
        proxyID.set(proxy.id, at.id)
      }
      return list
    })
    await update("routes", {}, (old) => {
      const next = { ...old }
      for (const [key, id] of fileRoutes) {
        const [source, model] = key.split("\n")
        const local = model === undefined ? localID(source) : modelKey(localID(source), model)
        if (proxyID.has(id)) next[local] ??= proxyID.get(id)
      }
      return next
    })
    return { copy, added: chosen.length, keys: added, proxies: newProxies, failed }
  }
  const candidates = () => opened?.candidates ?? new Map()
  const close = async () => { opened = undefined; return {} }
  return { save, open, add, close, candidates, writeModels, connectKeys }
}
