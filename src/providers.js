// What OpenCode knows about the connected providers: their settings, keys and models.
import { allProviders, BLOCKS } from "./config.js"

/** Models that are being tested before they are added live for a moment under a provider with this prefix. */
export const STAGE = "ocmm-test-"
/** The groups the user made are providers whose id starts with this. */
export const GROUP = "ocmm-group-"
const own = (id) => id.startsWith(STAGE) || id.startsWith(GROUP)
export const modelKey = (providerID, id) => `${providerID}\n${id}`
const data = (listed) => listed.data ?? listed

/** The facts the page needs. A model's settings can hold an API key, so nothing else may leave the server. */
export const describe = (model) => ({
  providerID: model.providerID, id: model.id, name: model.name,
  context: model.limit?.context ?? 0, tools: !!model.capabilities?.tools,
  input: model.cost?.[0]?.input ?? null, output: model.cost?.[0]?.output ?? null,
  reads: (model.capabilities?.input ?? []).filter((kind) => kind !== "text"),
  reasoning: !!model.variants?.length, released: model.time?.released ?? 0,
})
export const writesText = (model) => !model.capabilities?.output || model.capabilities.output.includes("text")

/** A model with OpenCode's own defaults, for one that only its name is known of. */
export const bareModel = (providerID, id, name = id) => ({
  id, modelID: id, providerID, name, capabilities: { tools: true, input: ["text"], output: ["text"] },
  variants: [], time: { released: 0 }, cost: [], status: "active", enabled: true, limit: { context: 0, output: 0 },
})

/** How a model is written in the config. The older `provider` block gets the name alone. */
export function configModel(model, block) {
  const { name, capabilities, limit } = model
  if (block === "provider" || !limit?.context) return { name }
  return {
    name, capabilities: { tools: !!capabilities.tools, input: capabilities.input, output: capabilities.output },
    limit: { context: limit.context, ...(limit.output ? { output: limit.output } : {}) },
  }
}

export function providerTools(ctx) {
  const active = async () => data(await ctx.provider.list()).filter((provider) => !own(provider.id))
  const models = async () => data(await ctx.model.list()).filter((model) => !own(model.providerID))
  const configKey = (config, id) => BLOCKS.map((block) => config[block]?.[id]).map((value) => value?.settings?.apiKey ?? value?.options?.apiKey).find((key) => typeof key === "string" && key)

  /** The key a provider uses now, or undefined for one that signs in another way. */
  async function keyOf(provider) {
    // A provider from the config has no integrationID, and its saved key is under its own name.
    const connection = await ctx.integration.connection.active(provider.integrationID ?? provider.id)
    const value = connection && await ctx.integration.connection.resolve(connection)
    if (value) return value.type === "key" ? value.key : undefined
    return provider.settings?.apiKey
  }

  /** Whether a provider signs in with an account. Its login is renewed by OpenCode and cannot be used elsewhere. */
  async function usesAccount(provider) {
    const connection = await ctx.integration.connection.active(provider.integrationID ?? provider.id)
    const value = connection && await ctx.integration.connection.resolve(connection)
    return !!value && value.type !== "key"
  }

  /** How many keys and accounts each connected provider has, by name only. */
  async function keyCounts() {
    const config = await allProviders(ctx.location.directory)
    const integrations = new Map(data(await ctx.integration.list()).map((item) => [item.id, item]))
    const out = {}
    for (const provider of await active()) {
      const saved = integrations.get(provider.integrationID ?? provider.id)
      const using = saved?.connections.length ? await ctx.integration.connection.active(saved.id) : undefined
      const list = (saved?.connections ?? []).map((item) => ({
        kind: item.type === "env" ? "env" : item.method === "key" ? "key" : "account", label: item.label ?? item.name ?? "",
        active: !!using && using.type === item.type && (item.type === "env" ? using.name === item.name : using.id === item.id),
      }))
      if (configKey(config, provider.id)) list.push({ kind: "config", label: "", active: !using })
      out[provider.id] = { name: provider.name, list }
    }
    return out
  }
  return { active, models, keyOf, usesAccount, keyCounts, configKey }
}
