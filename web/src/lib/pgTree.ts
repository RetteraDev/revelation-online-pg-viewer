import type { PgEntry } from "./pg"

const VDIR_PREFIX = "__vdir__:"
const FAM_PREFIX = "__fam__:"
const F_PREFIX = "__f__:"

/**
 * Build a path -> children index for the convenience tree.
 *
 * Entry path namespaces:
 * - __vdir__:<relDir>                 virtual folder mirroring archive folder structure
 * - __fam__:<familyKey>               merged archive family (e.g. char.pg + char.1.pg)
 * - __f__:<familyKey>::<innerPath>    file/directory inside the family namespace
 *
 * Note: archive listing entries may use backslashes as inner path separators,
 * so inner paths are normalized to "/" before computing parents.
 */
export function buildChildrenMap(entries: PgEntry[]): Map<string, PgEntry[]> {
  const map = new Map<string, PgEntry[]>()
  const put = (parent: string, e: PgEntry) => {
    const arr = map.get(parent)
    if (arr) arr.push(e)
    else map.set(parent, [e])
  }

  const vdirs = new Set<string>()
  for (const e of entries) {
    if (e.path.startsWith(VDIR_PREFIX)) vdirs.add(e.path)
  }

  for (const e of entries) {
    let parent = ""

    if (e.path.startsWith(VDIR_PREFIX)) {
      const rel = e.path.slice(VDIR_PREFIX.length).replace(/\\/g, "/")
      const parts = rel.split("/").filter(Boolean)
      parent = parts.length <= 1 ? "" : `${VDIR_PREFIX}${parts.slice(0, -1).join("/")}`
    } else if (e.path.startsWith(FAM_PREFIX)) {
      const key = e.path.slice(FAM_PREFIX.length).replace(/\\/g, "/")
      const parts = key.split("/").filter(Boolean)
      for (let i = parts.length - 1; i >= 1; i--) {
        const maybe = `${VDIR_PREFIX}${parts.slice(0, i).join("/")}`
        if (vdirs.has(maybe)) {
          parent = maybe
          break
        }
      }
    } else if (e.path.startsWith(F_PREFIX)) {
      const sep = e.path.indexOf("::")
      if (sep !== -1) {
        const famKey = e.path.slice(F_PREFIX.length, sep)
        const inner = e.path.slice(sep + 2).replace(/\\/g, "/")
        const slash = inner.lastIndexOf("/")
        parent = slash === -1 ? `${FAM_PREFIX}${famKey}` : `${F_PREFIX}${famKey}::${inner.slice(0, slash)}`
      }
    } else {
      const p = e.path.replace(/\\/g, "/")
      const slash = p.lastIndexOf("/")
      parent = slash === -1 ? "" : p.slice(0, slash)
    }

    put(parent, e)
  }

  for (const arr of map.values()) {
    arr.sort((a, b) => {
      if (a.is_dir !== b.is_dir) return a.is_dir ? -1 : 1
      return a.name.localeCompare(b.name)
    })
  }

  return map
}
