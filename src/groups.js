// Groups of the user's models. Each one is a provider of its own in OpenCode's list, and the original models stay where they are.
import { randomUUID } from "node:crypto"
import { clean, diagnose } from "./diagnose.js"
import { GROUP, modelKey } from "./providers.js"

const MINUTE_MS = 60000
/** How long a smart group leaves out a model that failed, by reason. */
const REST_MS = { rate: MINUTE_MS, quota: 30 * MINUTE_MS, key: 30 * MINUTE_MS, missing: 30 * MINUTE_MS, region: 30 * MINUTE_MS }
const REST_OTHER_MS = 3 * MINUTE_MS

export const inGroup = ({ providerID }) => providerID.startsWith(GROUP)
/** A model's id inside a group. A provider's id has no slash, so the first one ends it. */
const memberID = ({ providerID, id }) => `${providerID}/${id}`
/** The model that stands behind a group's model. Any other model stands for itself. */
export function original(model) {
  if (!inGroup(model)) return model
  const at = model.id.indexOf("/")
  return { providerID: model.id.slice(0, at), id: model.id.slice(at + 1) }
}

/** @param moved Called when a smart group went on with another model. */
export function modelGroups({ ctx, tools, update, moved }) {
  const { storage, session } = ctx
  const saved = async () => (await storage.get("groups")) ?? []
  let built = [] // the groups as providers, in memory only, because their settings hold keys
  let absent = {} // group -> member -> why it cannot be used now
  const resting = new Map() // group and member -> when a smart group may use it again

  /** Puts each member's own address and key into its copy, so one group can hold models of several providers. */
  async function build() {
    const providers = new Map((await tools.active()).map((provider) => [provider.id, provider]))
    const models = new Map((await tools.models()).map((model) => [modelKey(model.providerID, model.id), model]))
    const access = new Map()
    const accessOf = async (provider) => {
      if (!access.has(provider.id)) access.set(provider.id, { key: await tools.keyOf(provider), account: await tools.usesAccount(provider) })
      return access.get(provider.id)
    }
    const why = {}
    const records = []
    for (const group of await saved()) {
      const missing = why[group.id] = {}
      const members = []
      for (const member of group.models) {
        const key = modelKey(member.providerID, member.id)
        const provider = providers.get(member.providerID)
        const model = models.get(key)
        if (!provider || !model) { missing[key] = "gone"; continue }
        const { key: apiKey, account } = await accessOf(provider)
        if (account) { missing[key] = "account"; continue }
        const { headers, body, settings } = provider
        members.push({ provider, model: {
          ...structuredClone(model), id: memberID(member), providerID: group.id, package: model.package ?? provider.package,
          settings: { ...settings, ...model.settings, ...(apiKey ? { apiKey } : {}) },
          ...(headers || model.headers ? { headers: { ...headers, ...model.headers } } : {}), ...(body || model.body ? { body: { ...body, ...model.body } } : {}),
        } })
      }
      if (!members.length) continue
      const names = Map.groupBy(members, ({ model }) => model.name)
      records.push({
        info: { id: group.id, name: group.name, activation: "enabled", package: members[0].model.package },
        // Two providers often serve a model under one name.
        models: members.map(({ provider, model }) => ({ ...model, name: names.get(model.name).length > 1 ? `${model.name} (${provider.name})` : model.name })),
      })
    }
    return { records, why }
  }

  let working = Promise.resolve()
  /** Brings the groups up to date. OpenCode reads its providers again only when something changed. */
  function refresh() {
    const work = working.then(async () => {
      const { records, why } = await build()
      absent = why
      if (JSON.stringify(records) === JSON.stringify(built)) return
      built = records
      await ctx.provider.reload()
    })
    working = work.catch(() => {})
    return work
  }

  const restKey = (groupID, memberID) => `${groupID}\n${memberID}`
  const rests = (groupID, memberID) => (resting.get(restKey(groupID, memberID)) ?? 0) > Date.now()
  const smart = async (groupID) => (await saved()).find((group) => group.id === groupID)?.smart
  /** The members that a smart group tries for a chosen one: itself, then the ones after it, then those before it. */
  function lineOf(groupID, id) {
    const models = built.find(({ info }) => info.id === groupID)?.models ?? []
    const at = Math.max(0, models.findIndex((model) => model.id === id))
    return [...models.slice(at), ...models.slice(0, at)]
  }

  async function hooks() {
    // OpenCode asks for the model again before each try, so a try after a failure can go to the next member.
    await session.hook("experimental.model.resolve", async (event) => {
      const { providerID, id, variant } = event.model
      if (!inGroup(event.model) || !await smart(providerID)) return
      const next = lineOf(providerID, id).find((model) => !rests(providerID, model.id))
      if (!next || next.id === id) return
      event.model = { providerID, id: next.id, ...(variant && next.variants?.some((item) => item.id === variant) ? { variant } : {}) }
    })
    await session.hook("retry", async (event) => {
      const { providerID, id } = event.model
      if (!inGroup(event.model) || !await smart(providerID)) return
      const code = diagnose(event.error.status, clean(event.error))
      resting.set(restKey(providerID, id), Date.now() + (REST_MS[code] ?? REST_OTHER_MS))
      const next = lineOf(providerID, id).find((model) => !rests(providerID, model.id))
      if (!next) return
      event.decision = { retry: true, delay: 0 }
      await moved({ group: providerID, from: original(event.model), to: original(next), code })
    })
  }

  return {
    refresh, hooks, smart,
    records: () => built,
    list: async () => (await saved()).map((group) => ({ ...group, absent: absent[group.id] ?? {} })),
    async save({ id, name, smart: on, models }) {
      const title = name?.trim()
      if (!title) throw new Error("e_groupName")
      if (!models?.length) throw new Error("e_nothingChosen")
      const group = { id: id ?? GROUP + randomUUID().slice(0, 8), name: title, smart: !!on, models: models.map(({ providerID, id: model }) => ({ providerID, id: model })) }
      await update("groups", [], (list) => {
        if (list.some((item) => item.id !== group.id && item.name === title)) throw new Error("e_groupTaken")
        return list.some((item) => item.id === group.id) ? list.map((item) => (item.id === group.id ? group : item)) : [...list, group]
      })
      for (const key of resting.keys()) if (key.startsWith(`${group.id}\n`)) resting.delete(key)
      await refresh()
      return group.id
    },
    async remove({ id }) {
      await update("groups", [], (list) => list.filter((group) => group.id !== id))
      await refresh()
    },
  }
}
