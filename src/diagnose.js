// Turns a provider's status and message into one of a few reasons the page can explain.

// Error text can carry a proxy password, a bearer token or a key.
export const clean = (error) =>
  String(error?.message ?? error)
    .replace(/\/\/[^/@\s]+@/g, "//***@")
    .replace(/(bearer\s+|\bsk-|\bkey[=:]\s*)[\w.-]+/gi, "$1***")
    .slice(0, 300)

const rules = [
  ["proxy", (s, m) => s === 407 || /socks5|proxy|NO_PROXY/i.test(m)],
  ["quota", (s, m) => s === 402 || /quota|insufficient|credit|balance|billing|payment|usage limit/i.test(m)],
  ["region", (s, m) => s === 451 || /(country|region|location|territory).{0,40}(not|un)\s?-?(supported|available|allowed)|(not|un)\s?-?(supported|available|allowed).{0,40}(country|region|location|territory)/i.test(m)],
  ["key", (s, m) => s === 401 || /api.?key|unauthori[sz]ed|authenticat|expired token|sign.?in|credential/i.test(m)],
  ["rate", (s, m) => s === 429 || /rate.?limit|too many requests|overloaded/i.test(m)],
  ["missing", (s, m) => s === 404 || s === 403 || /model.{0,40}(not found|does not exist|not exist|no access|decommission|deprecated)/i.test(m)],
  ["timeout", (_, m) => /timed? ?out|no answer within/i.test(m)],
  ["network", (_, m) => /ECONN|ENOTFOUND|EAI_AGAIN|ENETUNREACH|unable to connect|socket|network|certificate|transport/i.test(m)],
  ["server", (s) => s >= 500],
]

export function diagnose(status, message) {
  return rules.find(([, match]) => match(status ?? 0, message))?.[0] ?? "unknown"
}
