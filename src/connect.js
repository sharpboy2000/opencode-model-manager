// Sends one request through the connections of a model, in the user's order, until one of them reaches the provider.
import { clean, diagnose } from "./diagnose.js"

const SLOW_MS = 8000 // no answer after this long: find out whether the provider can be reached at all
const REACH_MS = 8000
const ELSEWHERE = ["proxy", "region", "timeout", "network", "server", "unknown"]

/** Whether another connection could change this result. A bad key or an empty account fails everywhere. */
export const movesOn = ({ code, status }) => ELSEWHERE.includes(code) || status === 403

/** Whether the answer comes from a block on the way, not from the provider's own checks. */
async function blocked(response) {
  if (![403, 407, 451].includes(response.status)) return false
  return !["key", "quota", "rate"].includes(diagnose(response.status === 403 ? 0 : response.status, (await response.clone().text()).slice(0, 4000)))
}

/** One try. A model can think for a long time, so a slow answer is given up only when the provider cannot be reached. */
async function attempt(request, send) {
  const stop = new AbortController()
  let timer
  const lost = new Promise((_, reject) => {
    timer = setTimeout(async () => {
      try { await send(new Request(new URL("/", request.url), { method: "HEAD", signal: AbortSignal.any([AbortSignal.timeout(REACH_MS), stop.signal]) })) } catch (error) {
        reject(new Error(`Unable to connect: ${clean(error)}`))
        stop.abort()
      }
    }, SLOW_MS)
  })
  try {
    return await Promise.race([send(new Request(request.clone(), { signal: AbortSignal.any([request.signal, stop.signal]) })), lost])
  } finally { clearTimeout(timer) }
}

/** Returns the answer and the connection it came through. When none works, the first one's answer or error counts. */
export async function connect(request, routes, senderFor) {
  let first
  for (const route of routes) {
    let outcome
    try {
      const response = await attempt(request, await senderFor(route))
      if (!await blocked(response)) return { response, route }
      outcome = { response, route }
    } catch (error) {
      if (request.signal.aborted) throw error
      outcome = { error }
    }
    first ??= outcome
  }
  if (first.error) throw first.error
  return first
}
