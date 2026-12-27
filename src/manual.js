// A provider the user types in: its address and key are tried first and saved only when its models are added.
import { allProviders, BLOCKS } from "./config.js"
import { listModels } from "./discover.js"

const VERSION = /\/v\d\w*$/
const PACKAGES = { openai: "@opencode/ai/providers/openai-compatible", anthropic: "@opencode/ai/providers/anthropic-compatible" }
const trim = (path) => path.replace(/\/+$/, "")

/** Reads an address as people paste it: without a scheme, or with the path of one request still on it. */
export function readAddress(text) {
  const typed = text.trim()
  const local = /^(localhost|127\.|\[::1\]|10\.|192\.168\.)/.test(typed)
  let url
  try { url = new URL(/^https?:\/\//i.test(typed) ? typed : `${local ? "http" : "https"}://${typed}`) } catch { throw new Error("e_badAddress") }
  if (url.username || url.password || !/^(localhost|\[.+\]|[^.]+(\.[^.]+)+)$/.test(url.hostname)) throw new Error("e_badAddress")
  const path = trim(url.pathname)
  const base = trim(path.replace(/\/(chat\/completions|completions|responses|messages|models|embeddings)$/, ""))
  const anthropic = /\/messages$/.test(path) || /anthropic/i.test(url.host + path)
  // An address that named its version, or one request, says exactly where the service is.
  const exact = VERSION.test(base) || base !== path
  return { bases: (exact ? [base] : [`${base}/v1`, base]).map((item) => url.origin + item), anthropic, host: url.hostname }
}

/** Finds the kind of service at an address, and its models. `models` is null when it gives no list. */
export async function askAddress(address, key, send) {
  const { bases, anthropic } = readAddress(address)
  const kinds = anthropic ? ["anthropic", "openai"] : ["openai", "anthropic"]
  let problem
  for (const kind of kinds) {
    for (const baseURL of bases) {
      const provider = { package: PACKAGES[kind], settings: { baseURL } }
      try {
        const models = await listModels(provider, key, send)
        if (models.length) return { ...provider, models }
      } catch (error) {
        if (error?.message !== "e_noList") problem ??= error
        // An address that cannot be reached will not answer the other tries either.
        if (!/^[ec]_/.test(error?.message ?? "")) throw error
      }
    }
  }
  if (problem) throw problem
  return { package: PACKAGES[kinds[0]], settings: { baseURL: bases[0] }, models: null }
}

/** A provider ID that nothing here uses yet. */
export async function freeID(name, address, tools, directory) {
  const config = await allProviders(directory)
  const taken = new Set([...(await tools.active()).map((provider) => provider.id), ...BLOCKS.flatMap((block) => Object.keys(config[block] ?? {})), ...tools.knownIDs()])
  const slug = (text) => text.toLowerCase().normalize("NFKD").replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "").slice(0, 40)
  const labels = readAddress(address).host.split(".").filter((label) => !/^(api|www|gateway|ai|v\d+)$/.test(label))
  const start = slug(name) || slug(labels.length > 1 ? labels.slice(0, -1).at(-1) : labels[0] ?? "") || "provider"
  let id = start
  for (let n = 2; taken.has(id); n++) id = `${start}-${n}`
  return id
}
