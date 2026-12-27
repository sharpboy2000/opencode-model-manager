// Asks a provider which models a key can use.
import { diagnose } from "./diagnose.js"

const LIMIT_MS = 20000
const NOT_CHAT = /embed|whisper|\btts\b|text-to-|speech|transcri|moderation|rerank|dall-e|stable-diffusion|\bflux\b|imagen|\bveo\b|\bsora\b|gpt-image|realtime|\bocr\b|\bguard\b/i

function requestFor(provider, key, path) {
  const base = provider.settings?.baseURL
  if (!/^https?:\/\//.test(base ?? "") || base.includes("${")) throw new Error("e_noList")
  const url = new URL(base)
  url.pathname = `${url.pathname.replace(/\/+$/, "")}${path}`
  const headers = { accept: "application/json", ...provider.headers }
  if (/\/anthropic|\/messages$/.test(provider.package)) {
    Object.assign(headers, { "x-api-key": key, "anthropic-version": "2023-06-01" })
    if (!provider.package.endsWith("/anthropic")) headers.authorization = `Bearer ${key}`
    url.searchParams.set("limit", "1000")
  } else if (/\/google(\/|$)/.test(provider.package)) {
    headers["x-goog-api-key"] = key
    url.searchParams.set("pageSize", "1000")
  } else headers.authorization = `Bearer ${key}`
  // A redirect could carry the key to another host.
  return new Request(url, { headers, redirect: "manual", signal: AbortSignal.timeout(LIMIT_MS) })
}

/** @returns {Promise<{ id: string, name: string, context: number }[]>} */
export async function listModels(provider, key, send) {
  const ask = async (path) => {
    const response = await send(requestFor(provider, key, path))
    const text = await response.text()
    let body
    try { body = JSON.parse(text) } catch {}
    return { response, text, list: Array.isArray(body) ? body : body?.data ?? body?.models }
  }
  let answer = await ask("/models")
  // Some addresses are saved without the version that the model list needs.
  const elsewhere = answer.response.ok || answer.response.status === 404
  if (!Array.isArray(answer.list) && elsewhere && !/\/v\d\w*\/*$/.test(provider.settings.baseURL)) answer = await ask("/v1/models")
  const { response, text, list } = answer
  if (!response.ok || !Array.isArray(list)) {
    const code = response.ok || response.status === 404 || (response.status >= 300 && response.status < 400) ? undefined : diagnose(response.status, text.slice(0, 2000))
    throw new Error(code ? `c_${code}` : "e_noList")
  }
  const found = new Map()
  for (const item of list) {
    const id = String(typeof item === "string" ? item : item?.id ?? item?.name ?? "").replace(/^models\//, "")
    const kind = String(item?.type ?? "")
    const writes = item?.architecture?.output_modalities
    const actions = item?.supportedGenerationMethods
    if (!id || id.length > 200 || /[#\u0000-\u001f]/.test(id) || NOT_CHAT.test(id) || /embed|image|audio|rerank|moderation|video/i.test(kind)) continue
    if (Array.isArray(writes) && !writes.includes("text")) continue
    if (Array.isArray(actions) && !actions.includes("generateContent")) continue
    const context = Number(item?.context_length ?? item?.context_window ?? item?.max_model_len ?? item?.max_input_tokens ?? item?.inputTokenLimit)
    found.set(id, { id, name: String(item?.display_name ?? item?.displayName ?? (item?.id && item?.name) ?? "").slice(0, 200) || id, context: Number.isSafeInteger(context) && context > 0 ? context : 0 })
  }
  return [...found.values()]
}
