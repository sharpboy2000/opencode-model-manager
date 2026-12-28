// Reads the provider lists of OpenCode's config files, and changes them without touching the rest of the file.
import { copyFile, mkdir, readFile, writeFile } from "node:fs/promises"
import { homedir } from "node:os"
import { dirname, join } from "node:path"

const NAMES = ["opencode.json", "opencode.jsonc"] // the later one wins, as in OpenCode
export const BLOCKS = ["providers", "provider"] // the current name, and the one from OpenCode 1

export const isObject = (value) => !!value && typeof value === "object" && !Array.isArray(value)
export const same = (a, b) => {
  if (isObject(a) && isObject(b)) {
    const keys = Object.keys(a)
    return keys.length === Object.keys(b).length && keys.every((key) => Object.hasOwn(b, key) && same(a[key], b[key]))
  }
  if (Array.isArray(a) && Array.isArray(b)) return a.length === b.length && a.every((item, index) => same(item, b[index]))
  return a === b
}

/** Adds what `mine` lacks. Where both have a different value, `mine` stays unless `overwrite`, and `onConflict` is called. */
export function merge(mine, theirs, overwrite = false, onConflict = () => {}) {
  if (mine === undefined) return theirs
  if (isObject(mine) && isObject(theirs)) {
    const out = new Map(Object.entries(mine))
    for (const [key, value] of Object.entries(theirs)) out.set(key, merge(out.get(key), value, overwrite, onConflict))
    return Object.fromEntries(out)
  }
  if (same(mine, theirs)) return mine
  onConflict()
  return overwrite ? theirs : mine
}

const STRING = String.raw`"(?:\\.|[^"\\])*"`
/** Blanks comments and trailing commas with spaces, so every position still matches the original text. */
function plain(text) {
  const blank = (found) => (found[0] === '"' ? found : found.replace(/[^\r\n]/g, " "))
  return text
    .replace(/^\uFEFF/, " ")
    .replace(new RegExp(`${STRING}|//[^\\n]*|/\\*[\\s\\S]*?\\*/`, "g"), blank)
    .replace(new RegExp(`${STRING}|,(?=\\s*[}\\]])`, "g"), blank)
}
export const parse = (text) => (text.trim() ? JSON.parse(plain(text)) : {})

/** Where each member of the object that opens at `start` lies. */
function members(text, start) {
  const found = new Map()
  const token = new RegExp(`${STRING}|[{}\\[\\],:]`, "g")
  token.lastIndex = start + 1
  let depth = 0
  let key
  let from = -1
  for (let match = token.exec(text); match; match = token.exec(text)) {
    const [part] = match
    if (depth === 0 && key === undefined && part[0] === '"') key = JSON.parse(part)
    else if (depth === 0 && from < 0 && part === ":") from = token.lastIndex + text.slice(token.lastIndex).search(/\S/)
    else if (part === "{" || part === "[") depth++
    else if (depth > 0 && (part === "}" || part === "]")) depth--
    else if (depth === 0 && (part === "," || part === "}")) {
      if (key !== undefined) found.set(key, { from, to: from + text.slice(from, match.index).trimEnd().length })
      key = undefined
      from = -1
      if (part === "}") return { found, end: match.index }
    }
  }
  throw new Error("The config file is not valid JSON")
}

/** Sets one member of an object in a JSON text, and keeps comments and layout everywhere else. */
function setMember(text, start, key, value, level) {
  const { found, end } = members(plain(text), start)
  const pad = "  ".repeat(level)
  const body = JSON.stringify(value, null, 2).replace(/\n/g, `\n${pad}`)
  const at = found.get(key)
  if (at) return text.slice(0, at.from) + body + text.slice(at.to)
  const last = Math.max(start + 1, ...[...found.values()].map((member) => member.to))
  // The comma goes right after the last value, before any comment that follows it.
  const comma = found.size && !/^\s*,/.test(text.slice(last, end).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, "")) ? "," : ""
  const tail = text.slice(last, end).trimEnd()
  return `${text.slice(0, last)}${comma}${tail}\n${pad}${JSON.stringify(key)}: ${body}\n${"  ".repeat(level - 1)}${text.slice(end)}`
}

export function setProvider(text, block, id, value) {
  let out = text.trim() ? text : "{}"
  const root = () => plain(out).indexOf("{")
  let list = members(plain(out), root()).found.get(block)
  if (!list) {
    out = setMember(out, root(), block, {}, 1)
    list = members(plain(out), root()).found.get(block)
  }
  return setMember(out, list.from, id, value, 2)
}

const globalDir = () => process.env.OPENCODE_CONFIG_DIR || join(process.env.XDG_CONFIG_HOME || join(homedir(), ".config"), "opencode")
async function read(path) {
  try { return await readFile(path, "utf8") } catch (error) { if (error.code === "ENOENT" || error.code === "ENOTDIR") return; throw error }
}
async function blocksOf(paths) {
  let out = {}
  for (const path of paths) {
    const text = await read(path)
    if (text === undefined) continue
    let config
    try { config = parse(text) } catch { throw new Error(`This config file is not valid JSON: ${path}`) }
    // A later file wins, as in OpenCode.
    for (const block of BLOCKS) if (isObject(config[block])) out = merge(out, { [block]: config[block] }, true)
  }
  return out
}
const inside = (dir) => NAMES.map((name) => join(dir, name))
const globalFiles = () => [join(globalDir(), "config.json"), ...inside(globalDir())]
export const globalProviders = () => blocksOf(globalFiles())

/** Every provider OpenCode reads for a project: the user's own config, then the project's folders from far to near. */
export function allProviders(directory) {
  const dirs = []
  for (let dir = directory; ; dir = dirname(dir)) {
    dirs.unshift(dir)
    if (dirname(dir) === dir) break
  }
  return blocksOf([...globalFiles(), ...dirs.flatMap(inside), ...dirs.flatMap((dir) => inside(join(dir, ".opencode")))])
}

/** Writes providers into the user's own config, after a copy of the old file when `stamp` names one. Returns the path of the copy. */
export async function writeProviders(changes, stamp) {
  if (!changes.length) return
  const dir = globalDir()
  const [json, jsonc] = inside(dir)
  const path = (await read(jsonc)) === undefined && (await read(json)) !== undefined ? json : jsonc
  const old = await read(path)
  const before = parse(old ?? "")
  let text = old ?? ""
  let expected = before
  for (const { block, id, value } of changes) {
    text = setProvider(text, block, id, value)
    expected = { ...expected, [block]: { ...expected[block], [id]: value } }
  }
  if (!same(parse(text), expected)) throw new Error("The config file could not be changed safely, so nothing was written")
  await mkdir(dir, { recursive: true })
  let copy
  if (old !== undefined && stamp) await copyFile(path, copy = `${path}.${stamp}.bak`)
  await writeFile(path, text, { mode: 0o600 })
  return copy
}
