import { useEffect, useMemo, useRef, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  Download,
  Ellipsis,
  FileCode2,
  Folder,
  FolderOpen,
  Loader2,
  Search,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { listDir, openGameFolder, readFile, type PgEntry } from "@/lib/pg"
import { cancelDecompile, decompileInWorker } from "@/lib/decompile-worker"
import { cn } from "@/lib/utils"
import { ddsToDataUrl } from "@/lib/dds"

const PAGE_SIZE = 50

type Node = {
  name: string
  path: string
  kind: "dir" | "file"
  size: number | null
  ext: string
  children?: Node[]
  loaded?: boolean
  loading?: boolean
  error?: string
}

function formatSize(size: number | null, kind: Node["kind"]) {
  if (kind === "dir" || size == null) return ""
  if (size < 1024) return `${size} Б`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} КБ`
  return `${(size / (1024 * 1024)).toFixed(2)} МБ`
}

function toNode(e: PgEntry): Node {
  return {
    name: e.name,
    path: e.path,
    kind: e.is_dir ? "dir" : "file",
    size: e.is_dir ? null : e.size,
    ext: e.extension || "",
    children: e.is_dir ? [] : undefined,
    loaded: !e.is_dir,
  }
}

function sortNodes(nodes: Node[]): Node[] {
  return [...nodes].sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1
    return a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" })
  })
}

type PreviewState =
  | { status: "idle" }
  | { status: "loading"; path: string; name: string }
  | { status: "script"; path: string; name: string; source: string; clean: boolean; bytes: Uint8Array }
  | { status: "image"; path: string; name: string; url: string; bytes: Uint8Array }
  | { status: "audio"; path: string; name: string; url: string; bytes: Uint8Array; note?: string }
  | { status: "video"; path: string; name: string; url: string; bytes: Uint8Array; note?: string }
  | { status: "error"; path: string; name: string; message: string; bytes?: Uint8Array }
  | { status: "unsupported"; path: string; name: string; message: string; bytes?: Uint8Array }

function isScriptName(name: string) {
  const lower = name.toLowerCase()
  return lower.endsWith(".o") || lower.endsWith(".pyo") || lower.endsWith(".pyc")
}

function isImageName(name: string) {
  const lower = name.toLowerCase()
  return [".png", ".jpg", ".jpeg", ".webp", ".gif", ".bmp", ".dds"].some((ext) => lower.endsWith(ext))
}

function isAudioName(name: string) {
  const lower = name.toLowerCase()
  return [".ogg", ".mp3", ".mp2", ".wav"].some((ext) => lower.endsWith(ext))
}

function isVideoName(name: string) {
  const lower = name.toLowerCase()
  return [".avi", ".bik", ".movie", ".mp4", ".webm"].some((ext) => lower.endsWith(ext))
}

function imageMime(name: string) {
  const lower = name.toLowerCase()
  if (lower.endsWith(".png")) return "image/png"
  if (lower.endsWith(".jpg") || lower.endsWith(".jpeg")) return "image/jpeg"
  if (lower.endsWith(".webp")) return "image/webp"
  if (lower.endsWith(".gif")) return "image/gif"
  if (lower.endsWith(".bmp")) return "image/bmp"
  if (lower.endsWith(".dds")) return "image/vnd-ms.dds"
  return "application/octet-stream"
}

function mediaMime(name: string) {
  const lower = name.toLowerCase()
  if (lower.endsWith(".ogg")) return "audio/ogg"
  if (lower.endsWith(".mp3") || lower.endsWith(".mp2")) return "audio/mpeg"
  if (lower.endsWith(".wav")) return "audio/wav"
  if (lower.endsWith(".mp4")) return "video/mp4"
  if (lower.endsWith(".webm")) return "video/webm"
  if (lower.endsWith(".avi")) return "video/x-msvideo"
  if (lower.endsWith(".bik")) return "video/vnd.radgametools.bink"
  if (lower.endsWith(".movie")) return "application/octet-stream"
  return "application/octet-stream"
}

function downloadBlob(name: string, data: Uint8Array | string, type: string) {
  const part = typeof data === "string" ? data : new Uint8Array(data)
  const blob = new Blob([part as BlobPart], { type })
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = name
  document.body.appendChild(a)
  a.click()
  a.remove()
  URL.revokeObjectURL(url)
}

function makeNameMatcher(query: string): (name: string) => boolean {
  const q = query.trim()
  if (!q) return () => true

  // Как в проводнике Windows: обычный текст = поиск по подстроке, * и ? = маска.
  if (/[*?]/.test(q)) {
    const escaped = q.replace(/[.+^${}()|[\]\\]/g, "\\$&").replace(/\*/g, ".*").replace(/\?/g, ".")
    try {
      const re = new RegExp(`^${escaped}$`, "i")
      return (name) => re.test(name)
    } catch {
      const lower = q.toLowerCase()
      return (name) => name.toLowerCase().includes(lower)
    }
  }

  const lower = q.toLowerCase()
  return (name) => name.toLowerCase().includes(lower)
}

function filterTree(nodes: Node[], matcher: (name: string) => boolean, active: boolean): Node[] {
  if (!active) return nodes
  const out: Node[] = []
  for (const node of nodes) {
    if (node.kind === "dir") {
      const children = filterTree(node.children ?? [], matcher, active)
      if (matcher(node.name) || children.length > 0) out.push({ ...node, children })
    } else if (matcher(node.name)) {
      out.push(node)
    }
  }
  return out
}

function updateNode(nodes: Node[], path: string, updater: (n: Node) => Node): Node[] {
  return nodes.map((n) => {
    if (n.path === path) return updater(n)
    if (n.children) return { ...n, children: updateNode(n.children, path, updater) }
    return n
  })
}

function findNode(nodes: Node[], path: string): Node | null {
  for (const n of nodes) {
    if (n.path === path) return n
    if (n.children) {
      const found = findNode(n.children, path)
      if (found) return found
    }
  }
  return null
}

function TreeRow({
  node,
  level,
  expanded,
  selectedPath,
  visibleCounts,
  onToggle,
  onSelect,
  onShowMore,
}: {
  node: Node
  level: number
  expanded: Set<string>
  selectedPath: string | null
  visibleCounts: Record<string, number>
  onToggle: (node: Node) => void
  onSelect: (path: string, name: string) => void
  onShowMore: (path: string) => void
}) {
  const isDir = node.kind === "dir"
  const isOpen = expanded.has(node.path)
  const isActive = selectedPath === node.path
  const children = node.children ?? []
  const shownCount = visibleCounts[node.path] ?? PAGE_SIZE
  const visibleChildren = children.slice(0, shownCount)
  const hasMore = node.loaded && children.length > shownCount

  return (
    <div>
      <div
        data-tree-path={node.path}
        className={cn(
          "group flex h-8 w-full min-w-0 items-center gap-1 overflow-hidden rounded-sm px-2 text-[13px] hover:bg-accent",
          isActive && "bg-accent text-accent-foreground"
        )}
        style={{ paddingLeft: 8 + level * 14 }}
        onClick={() => (isDir ? onToggle(node) : onSelect(node.path, node.name))}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            if (isDir) onToggle(node)
            else onSelect(node.path, node.name)
          }
        }}
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {isDir ? isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" /> : null}
        </span>
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {node.loading ? (
            <Loader2 className="size-4 animate-spin" />
          ) : isDir ? (
            isOpen ? <FolderOpen className="size-4" /> : <Folder className="size-4" />
          ) : (
            <FileCode2 className="size-4" />
          )}
        </span>
        <span className="min-w-0 flex-1 truncate">{node.name}</span>
        {node.kind === "file" && (
          <span className="ml-2 shrink-0 text-[11px] tabular-nums text-muted-foreground">
            {formatSize(node.size, node.kind)}
          </span>
        )}
      </div>

      {isDir && isOpen && (
        <div>
          {node.error && (
            <div className="px-2 py-1 text-xs text-red-400" style={{ paddingLeft: 8 + (level + 1) * 14 + 20 }}>
              {node.error}
            </div>
          )}
          {visibleChildren.map((child) => (
            <TreeRow
              key={child.path}
              node={child}
              level={level + 1}
              expanded={expanded}
              selectedPath={selectedPath}
              visibleCounts={visibleCounts}
              onToggle={onToggle}
              onSelect={onSelect}
              onShowMore={onShowMore}
            />
          ))}
          {hasMore && (
            <button
              type="button"
              className="flex h-8 w-full items-center justify-center rounded-sm px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
              onClick={() => onShowMore(node.path)}
              title="Показать ещё"
            >
              <Ellipsis className="size-4" />
            </button>
          )}
        </div>
      )}
    </div>
  )
}

export default 
function App() {
  const folderInputRef = useRef<HTMLInputElement | null>(null)
  const [archiveName, setArchiveName] = useState<string | null>(null)
  const [archiveEntries, setArchiveEntries] = useState<number | null>(null)
  const [tree, setTree] = useState<Node[]>([])
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [preview, setPreview] = useState<PreviewState>({ status: "idle" })
  const treeRef = useRef<Node[]>([])
  const selectedPathRef = useRef<string | null>(null)
  const previewReq = useRef(0)
  const previewRef = useRef<PreviewState>({ status: "idle" })
  const decompileCache = useRef<Map<string, { source: string; clean: boolean; bytes: Uint8Array }>>(new Map())
  const objectUrlRef = useRef<string | null>(null)
  const indexRef = useRef<Node[] | null>(null)
  const indexCancelRef = useRef(0)
  const [indexStatus, setIndexStatus] = useState<"idle" | "building" | "ready">("idle")
  const [indexCount, setIndexCount] = useState(0)

  function clearObjectUrl() {
    if (objectUrlRef.current && objectUrlRef.current.startsWith("blob:")) {
      URL.revokeObjectURL(objectUrlRef.current)
    }
    objectUrlRef.current = null
  }

  function setPreviewState(next: PreviewState) {
    const prev = previewRef.current
    const prevUrl = prev.status === "image" || prev.status === "audio" || prev.status === "video" ? prev.url : null
    const nextUrl = next.status === "image" || next.status === "audio" || next.status === "video" ? next.url : null
    if (prevUrl && prevUrl !== nextUrl) {
      clearObjectUrl()
    }
    if (nextUrl && nextUrl.startsWith("blob:")) {
      objectUrlRef.current = nextUrl
    } else if (!nextUrl) {
      objectUrlRef.current = null
    }
    previewRef.current = next
    setPreview(next)
  }

  useEffect(() => {
    treeRef.current = tree
  }, [tree])

  useEffect(() => {
    selectedPathRef.current = selectedPath
  }, [selectedPath])

  async function revealPath(targetPath: string) {
    const sep = targetPath.includes("\\") ? "\\" : "/"
    const parts = targetPath.split(/[\\/]/).filter(Boolean)
    if (parts.length === 0) return
    const dirPaths: string[] = []
    for (let i = 0; i < parts.length - 1; i++) dirPaths.push(parts.slice(0, i + 1).join(sep))

    setExpanded((prev) => {
      const next = new Set(prev)
      for (const d of dirPaths) next.add(d)
      return next
    })

    const ensureVisible = (parentPath: string, childPath: string, treeNow: Node[]) => {
      const siblings = parentPath === "" ? treeNow : (findNode(treeNow, parentPath)?.children ?? [])
      const idx = siblings.findIndex((n) => n.path === childPath)
      if (idx < 0) return
      const needed = Math.floor(idx / PAGE_SIZE) * PAGE_SIZE + PAGE_SIZE
      setVisibleCounts((prev) => {
        const cur = prev[parentPath] ?? PAGE_SIZE
        return cur >= needed ? prev : { ...prev, [parentPath]: needed }
      })
    }

    let currentTree = treeRef.current
    ensureVisible("", dirPaths[0] ?? targetPath, currentTree)

    for (let i = 0; i < dirPaths.length; i++) {
      const dir = dirPaths[i]
      const node = findNode(currentTree, dir)
      if (!node) break
      if (!node.loaded) {
        setTree((prev) => updateNode(prev, dir, (n) => ({ ...n, loading: true, error: undefined })))
        try {
          const children = sortNodes((await listDir(dir)).map(toNode))
          currentTree = updateNode(currentTree, dir, (n) => ({ ...n, children, loaded: true, loading: false, error: undefined }))
          setTree((prev) => updateNode(prev, dir, (n) => ({ ...n, children, loaded: true, loading: false, error: undefined })))
        } catch (e) {
          setTree((prev) => updateNode(prev, dir, (n) => ({ ...n, loading: false })))
          break
        }
      }
      const childPath = i + 1 < dirPaths.length ? dirPaths[i + 1] : targetPath
      ensureVisible(dir, childPath, currentTree)
    }

    if (dirPaths.length === 0) ensureVisible("", targetPath, currentTree)

    const scroll = (tries = 0) => {
      const el = document.querySelector(`[data-tree-path="${CSS.escape(targetPath)}"]`) as HTMLElement | null
      if (el) {
        el.scrollIntoView({ block: "center" })
        const vp = el.closest("[data-slot='scroll-area-viewport']") as HTMLElement | null
        if (vp) {
          const er = el.getBoundingClientRect()
          const vr = vp.getBoundingClientRect()
          vp.scrollTop += er.top - vr.top - vr.height / 2 + er.height / 2
        }
        return
      }
      if (tries < 20) setTimeout(() => scroll(tries + 1), 60)
    }
    requestAnimationFrame(() => requestAnimationFrame(() => scroll()))
  }

  const qTrimmed = query.trim()
  const nameMatcher = useMemo(() => makeNameMatcher(query), [query])
  const visibleTree = useMemo(() => filterTree(tree, nameMatcher, qTrimmed.length > 0), [tree, nameMatcher, qTrimmed])
  const searchResults = useMemo(() => {
    if (!qTrimmed) return null
    const source = indexRef.current
    if (!source) return null
    const matched = source.filter((n) => nameMatcher(n.name))
    matched.sort((a, b) => {
      if (a.kind !== b.kind) return a.kind === "dir" ? -1 : 1
      return a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" })
    })
    return matched.slice(0, 2000)
  }, [qTrimmed, nameMatcher, indexStatus, indexCount])

  const rootCount = visibleCounts[""] ?? PAGE_SIZE
  const visibleRoot = visibleTree.slice(0, rootCount)
  const hasMoreRoot = visibleTree.length > rootCount

  async function onOpenFolder(files: FileList | File[]) {
    const list = Array.from(files)
    if (list.length === 0) return
    cancelDecompile()
    decompileCache.current.clear()
    indexCancelRef.current++
    indexRef.current = null
    setIndexStatus("idle")
    setIndexCount(0)
    setBusy(true)
    setError(null)
    setSelectedPath(null)
    setPreviewState({ status: "idle" })
    setExpanded(new Set())
    setVisibleCounts({})
    try {
      const info = await openGameFolder(list)
      const label = info.archives ? `${info.name} (${info.archives} archives)` : info.name
      setArchiveName(label)
      setArchiveEntries(info.entries)
      const root = await listDir("")
      setTree(sortNodes(root.map(toNode)))
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e))
      setTree([])
      setArchiveName(null)
      setArchiveEntries(null)
    } finally {
      setBusy(false)
    }
  }

  async function buildIndex(token: number) {
    setIndexStatus("building")
    setIndexCount(0)
    const out: Node[] = []
    const pending: string[] = [""]
    let active = 0

    await new Promise<void>((resolve) => {
      const pump = () => {
        if (indexCancelRef.current !== token) {
          resolve()
          return
        }
        while (active < 6 && pending.length > 0) {
          const dir = pending.shift()!
          active++
          void listDir(dir)
            .then((entries) => {
              if (indexCancelRef.current !== token) return
              for (const e of entries) {
                const n = toNode(e)
                out.push(n)
                if (e.is_dir) pending.push(e.path)
              }
              if (out.length % 500 === 0) setIndexCount(out.length)
            })
            .catch(() => {
              // пропускаем проблемные папки, чтобы поиск всё равно работал
            })
            .finally(() => {
              active--
              if (indexCancelRef.current !== token) {
                resolve()
                return
              }
              if (active === 0 && pending.length === 0) resolve()
              else pump()
            })
        }
        if (active === 0 && pending.length === 0) resolve()
      }
      pump()
    })

    if (indexCancelRef.current !== token) return
    indexRef.current = out
    setIndexCount(out.length)
    setIndexStatus("ready")
  }

  useEffect(() => {
    if (!archiveName) return
    if (!query.trim()) return
    if (indexRef.current || indexStatus === "building") return
    const token = ++indexCancelRef.current
    void buildIndex(token)
  }, [archiveName, query, indexStatus])

  const CACHE_MIN_BYTES = 256 * 1024

  async function onSelectFile(path: string, name: string, force = false) {
    cancelDecompile()
    setSelectedPath(path)

    if (isImageName(name)) {
      const req = ++previewReq.current
      setPreviewState({ status: "loading", path, name })
      try {
        const bytes = await readFile(path)
        if (previewReq.current !== req) return
        const lower = name.toLowerCase()
        const url = lower.endsWith(".dds")
          ? ddsToDataUrl(bytes)
          : URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: imageMime(name) }))
        setPreviewState({ status: "image", path, name, url, bytes })
      } catch (e) {
        if (previewReq.current !== req) return
        const message = e instanceof Error ? e.message : String(e)
        setPreviewState({ status: "error", path, name, message })
      }
      return
    }

    if (isAudioName(name) || isVideoName(name)) {
      const req = ++previewReq.current
      setPreviewState({ status: "loading", path, name })
      try {
        const bytes = await readFile(path)
        if (previewReq.current !== req) return
        const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)], { type: mediaMime(name) }))
        if (isAudioName(name)) {
          setPreviewState({ status: "audio", path, name, url, bytes })
        } else {
          setPreviewState({ status: "video", path, name, url, bytes })
        }
      } catch (e) {
        if (previewReq.current !== req) return
        const message = e instanceof Error ? e.message : String(e)
        setPreviewState({ status: "error", path, name, message })
      }
      return
    }

    if (!isScriptName(name)) {
      setPreviewState({ status: "unsupported", path, name, message: "Этот тип файла пока не поддерживается для предпросмотра. Можно скачать файл." })
      return
    }

    const req = ++previewReq.current
    setPreviewState({ status: "loading", path, name })
    let bytes: Uint8Array | undefined
    try {
      bytes = await readFile(path)
      if (previewReq.current !== req) return

      const canCache = bytes.length > CACHE_MIN_BYTES
      if (!force && canCache) {
        const cached = decompileCache.current.get(path)
        if (cached) {
          setPreviewState({ status: "script", path, name, source: cached.source, clean: cached.clean, bytes: cached.bytes })
          return
        }
      }

      const result = await decompileInWorker(bytes)
      if (previewReq.current !== req) return
      if (bytes.length > CACHE_MIN_BYTES) {
        decompileCache.current.set(path, { source: result.source, clean: result.clean, bytes })
      }
      setPreviewState({ status: "script", path, name, source: result.source, clean: result.clean, bytes })
    } catch (e) {
      if (previewReq.current !== req) return
      const message = e instanceof Error ? e.message : String(e)
      setPreviewState({ status: "error", path, name, message, bytes })
    }
  }

  function onCancelDecompile() {
    cancelDecompile()
    const cur = previewRef.current
    if (cur.status === "loading") {
      previewReq.current++
      setPreviewState({ status: "error", path: cur.path, name: cur.name, message: "Декомпиляция отменена." })
    }
  }

  async function toggle(node: Node) {
    const isOpen = expanded.has(node.path)
    if (isOpen) {
      setExpanded((prev) => {
        const next = new Set(prev)
        next.delete(node.path)
        return next
      })
      return
    }

    setExpanded((prev) => new Set(prev).add(node.path))
    if (node.loaded || node.loading) return

    setTree((prev) => updateNode(prev, node.path, (n) => ({ ...n, loading: true, error: undefined })))
    try {
      const children = sortNodes((await listDir(node.path)).map(toNode))
      setTree((prev) =>
        updateNode(prev, node.path, (n) => ({ ...n, children, loaded: true, loading: false }))
      )
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e)
      setTree((prev) =>
        updateNode(prev, node.path, (n) => ({ ...n, loading: false, error: msg }))
      )
    }
  }

  function showMore(path: string) {
    setVisibleCounts((prev) => ({ ...prev, [path]: (prev[path] ?? PAGE_SIZE) + PAGE_SIZE }))
  }

  return (
    <div className="h-screen overflow-hidden bg-background text-foreground">
      <div className="flex h-full flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b px-4">
          <div className="flex items-center gap-3">
            <div className="font-semibold">
              <span>RevOnline PG Viewer</span>
            </div>
            {archiveName && (
              <Badge variant="secondary" className="font-normal">
                {archiveName}
              </Badge>
            )}
          </div>
          <div className="flex items-center gap-2">
            <input
              ref={(el) => {
                folderInputRef.current = el
                if (el) {
                  el.setAttribute("webkitdirectory", "")
                  el.setAttribute("directory", "")
                }
              }}
              type="file"
              className="hidden"
              multiple
              onChange={(e) => {
                const files = e.target.files
                e.target.value = ""
                if (!files || files.length === 0) {
                  setError("Папка не выбрана или браузер не вернул файлы.")
                  return
                }
                console.log("[pg] selected files:", files.length)
                setError(null)
                void onOpenFolder(files)
              }}
            />
            <Button
              size="sm"
              disabled={busy}
              onClick={async () => {
                setError(null)
                try {
                  const picker = (window as any).showDirectoryPicker
                  if (picker) {
                    const dirHandle = await (window as any).showDirectoryPicker({ mode: "read" })
                    setBusy(true)

                    const collectPgFiles = async (rootHandle: any): Promise<File[]> => {
                      const rootName = (rootHandle?.name || "").toLowerCase()
                      const isRes = rootName === "res"
                      const out: File[] = []
                      const walk = async (handle: any, prefix: string, atRoot: boolean) => {
                        // Support both entries() and values() across browser versions
                        const iter = handle.entries ? handle.entries() : (async function* () {
                          for await (const v of handle.values()) yield [v.name, v]
                        })()
                        for await (const [name, h] of iter as any) {
                          const path = prefix ? `${prefix}/${name}` : name
                          if (h.kind === "file") {
                            if (/\.pg$/i.test(String(name))) {
                              const file = await h.getFile()
                              try { Object.defineProperty(file, "webkitRelativePath", { value: path, configurable: true }) } catch {}
                              out.push(file)
                            }
                          } else if (h.kind === "directory") {
                            const lower = String(name).toLowerCase()
                            if (atRoot && !isRes && lower !== "res") continue
                            await walk(h, path, false)
                          }
                        }
                      }
                      await walk(rootHandle, (rootHandle?.name || "root"), true)
                      return out
                    }

                    const files = await collectPgFiles(dirHandle)
                    console.log("[pg] picked files:", files.length)
                    if (files.length === 0) {
                      setError("В выбранной папке не найдено .pg архивов. Выберите корень игры или папку res.")
                      setBusy(false)
                      return
                    }
                    await onOpenFolder(files)
                    return
                  }
                } catch (e: any) {
                  if (e && e.name === "AbortError") { setBusy(false); return }
                  console.error("[pg] folder open failed", e)
                  setError(e instanceof Error ? e.message : String(e))
                  setBusy(false)
                  return
                }
                folderInputRef.current?.click()
              }}
            >
              {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Открыть папку игры
            </Button>
          </div>
        </header>

        <main className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-[24rem] shrink-0 flex-col border-r">
            <div className="flex h-10 shrink-0 items-center border-b px-2">
              <div className="relative w-full">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => {
                    const next = e.target.value
                    const wasSearching = query.trim().length > 0
                    setQuery(next)
                    if (wasSearching && !next.trim() && selectedPathRef.current) {
                      void revealPath(selectedPathRef.current)
                    }
                  }}
                  placeholder="Поиск (имя или расширение, *.dds)..."
                  className="h-8 pl-8 text-[13px]"
                  disabled={!archiveName}
                />
              </div>
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="w-full overflow-x-hidden p-1">
                {error && <div className="px-2 py-2 text-sm text-red-400">{error}</div>}
                {!archiveName && !error && (
                  <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                    Откройте папку игры (res), чтобы увидеть содержимое архивов.
                  </div>
                )}

                {qTrimmed ? (
                  <>
                    {indexStatus === "building" && (
                      <div className="flex items-center gap-2 px-2 py-2 text-xs text-muted-foreground">
                        <Loader2 className="size-3.5 animate-spin" />
                        <span>Индексация файлов для поиска... {indexCount > 0 ? `(${indexCount})` : ""}</span>
                      </div>
                    )}
                    {searchResults ? (
                      <>
                        <div className="px-2 py-1 text-[11px] text-muted-foreground">
                          Найдено: {searchResults.length}{searchResults.length >= 2000 ? "+" : ""}
                        </div>
                        {searchResults.slice(0, visibleCounts["__search__"] ?? PAGE_SIZE).map((node) => (
                          <div
                            key={node.path}
                            className={cn(
                              "group flex min-h-8 w-full min-w-0 items-center gap-2 rounded-sm px-2 py-1 text-[13px] hover:bg-accent",
                              selectedPath === node.path && "bg-accent text-accent-foreground"
                            )}
                            role="button"
                            tabIndex={0}
                            onClick={() => {
                              if (node.kind === "file") void onSelectFile(node.path, node.name)
                            }}
                            onKeyDown={(e) => {
                              if ((e.key === "Enter" || e.key === " ") && node.kind === "file") {
                                e.preventDefault()
                                void onSelectFile(node.path, node.name)
                              }
                            }}
                            title={node.path}
                          >
                            <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
                              {node.kind === "dir" ? <Folder className="size-4" /> : <FileCode2 className="size-4" />}
                            </span>
                            <span className="min-w-0 flex-1">
                              <div className="truncate">{node.name}</div>
                              <div className="truncate text-[11px] text-muted-foreground">{node.path}</div>
                            </span>
                            {node.kind === "file" && (
                              <span className="ml-2 shrink-0 text-[11px] tabular-nums text-muted-foreground">
                                {formatSize(node.size, node.kind)}
                              </span>
                            )}
                          </div>
                        ))}
                        {searchResults.length > (visibleCounts["__search__"] ?? PAGE_SIZE) && (
                          <button
                            type="button"
                            className="flex h-8 w-full items-center justify-center rounded-sm px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                            onClick={() => showMore("__search__")}
                            title="Показать ещё"
                          >
                            <Ellipsis className="size-4" />
                          </button>
                        )}
                        {searchResults.length === 0 && indexStatus === "ready" && (
                          <div className="px-3 py-6 text-center text-sm text-muted-foreground">Ничего не найдено</div>
                        )}
                      </>
                    ) : (
                      <>
                        {/* Пока индекс строится — показываем фильтр по уже загруженным папкам */}
                        {visibleRoot.map((node) => (
                          <TreeRow
                            key={node.path}
                            node={node}
                            level={0}
                            expanded={expanded}
                            selectedPath={selectedPath}
                            visibleCounts={visibleCounts}
                            onToggle={(n) => void toggle(n)}
                            onSelect={(path, name) => void onSelectFile(path, name)}
                            onShowMore={showMore}
                          />
                        ))}
                        {hasMoreRoot && (
                          <button
                            type="button"
                            className="flex h-8 w-full items-center justify-center rounded-sm px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                            onClick={() => showMore("")}
                            title="Показать ещё"
                          >
                            <Ellipsis className="size-4" />
                          </button>
                        )}
                        {archiveName && visibleTree.length === 0 && indexStatus !== "building" && !error && (
                          <div className="px-3 py-6 text-center text-sm text-muted-foreground">Ничего не найдено</div>
                        )}
                      </>
                    )}
                  </>
                ) : (
                  <>
                    {visibleRoot.map((node) => (
                      <TreeRow
                        key={node.path}
                        node={node}
                        level={0}
                        expanded={expanded}
                        selectedPath={selectedPath}
                        visibleCounts={visibleCounts}
                        onToggle={(n) => void toggle(n)}
                        onSelect={(path, name) => void onSelectFile(path, name)}
                        onShowMore={showMore}
                      />
                    ))}
                    {hasMoreRoot && (
                      <button
                        type="button"
                        className="flex h-8 w-full items-center justify-center rounded-sm px-2 text-muted-foreground hover:bg-accent hover:text-foreground"
                        onClick={() => showMore("")}
                        title="Показать ещё"
                      >
                        <Ellipsis className="size-4" />
                      </button>
                    )}
                    {archiveName && visibleTree.length === 0 && !error && (
                      <div className="px-3 py-6 text-center text-sm text-muted-foreground">Ничего не найдено</div>
                    )}
                  </>
                )}
              </div>
            </ScrollArea>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center justify-between gap-3 border-b px-4 text-sm">
              <div className="min-w-0 truncate text-muted-foreground">
                {selectedPath ? selectedPath : "Файл не выбран"}
              </div>
              {(preview.status === "script" || preview.status === "error" || preview.status === "image" || preview.status === "audio" || preview.status === "video") && (
                <div className="flex shrink-0 items-center gap-2">
                  {(preview.status === "script" || (preview.status === "error" && isScriptName(preview.name))) && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => void onSelectFile(preview.path, preview.name, true)}
                    >
                      Повторить декомпиляцию
                    </Button>
                  )}
                  {(preview.status === "image" || preview.status === "audio" || preview.status === "video") && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const mime = preview.status === "image" ? imageMime(preview.name) : mediaMime(preview.name)
                        downloadBlob(preview.name, preview.bytes, mime)
                      }}
                    >
                      <Download className="size-4" />
                      Скачать файл
                    </Button>
                  )}
                  {(preview.status === "script" || (preview.status === "error" && preview.bytes && isScriptName(preview.name))) && preview.bytes && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => downloadBlob(preview.name, preview.bytes!, "application/octet-stream")}
                    >
                      <Download className="size-4" />
                      Скачать байткод
                    </Button>
                  )}
                  {preview.status === "script" && (
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => {
                        const base = preview.name.replace(/\.(o|pyo|pyc)$/i, "")
                        downloadBlob(base + ".py", preview.source, "text/x-python;charset=utf-8")
                      }}
                    >
                      <Download className="size-4" />
                      Скачать исходник
                    </Button>
                  )}
                </div>
              )}
            </div>

            <div className="min-h-0 flex-1 overflow-hidden">
              {preview.status === "idle" && (
                <div className="flex h-full items-center justify-center p-6">
                  <div className="text-center text-sm text-muted-foreground">
                    <div className="mb-2 text-foreground/80">Область просмотра</div>
                    <div>
                      {archiveName
                        ? "Выберите файл в дереве. Доступны декомпиляция, предпросмотр, аудио и текст."
                        : "Откройте папку игры, чтобы увидеть объединённое содержимое архивов."}
                    </div>
                    {archiveEntries != null && (
                      <div className="mt-2 text-xs text-muted-foreground">Записей в TOC (все архивы): {archiveEntries}</div>
                    )}
                  </div>
                </div>
              )}

              {preview.status === "loading" && (
                <div className="flex h-full items-center justify-center gap-3 text-sm text-muted-foreground">
                  <Loader2 className="size-4 animate-spin" />
                  <span>{isScriptName(preview.name) ? `Декомпилирую ${preview.name}...` : `Загружаю ${preview.name}...`}</span>
                  {isScriptName(preview.name) && (
                    <Button variant="outline" size="sm" onClick={onCancelDecompile}>
                      Отмена
                    </Button>
                  )}
                </div>
              )}

              {preview.status === "unsupported" && (
                <div className="flex h-full items-center justify-center p-6">
                  <div className="text-center text-sm text-muted-foreground">
                    <div className="mb-1 text-foreground/80">{preview.name}</div>
                    <div>{preview.message}</div>
                  </div>
                </div>
              )}

              {preview.status === "error" && (
                <div className="flex h-full items-center justify-center p-6">
                  <div className="max-w-2xl text-center text-sm">
                    <div className="mb-2 text-foreground/80">{preview.name}</div>
                    <div className="rounded-md border border-red-900/40 bg-red-950/20 px-3 py-2 text-red-300">
                      {preview.message}
                    </div>
                  </div>
                </div>
              )}

              {preview.status === "script" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">
                    Декомпилированный код (исходный файл: {preview.name})
                    {!preview.clean ? " — декомпиляция неполная (clean=false)" : ""}
                  </div>
                  <ScrollArea className="min-h-0 flex-1">
                    <pre className="p-4 text-[12px] leading-5 whitespace-pre-wrap break-words font-mono">
                      <code>{preview.source}</code>
                    </pre>
                  </ScrollArea>
                </div>
              )}

              {preview.status === "image" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">
                    Изображение: {preview.name}
                  </div>
                  <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
                    <img src={preview.url} alt={preview.name} className="max-h-full max-w-full object-contain" />
                  </div>
                </div>
              )}

              {preview.status === "audio" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">
                    Аудио: {preview.name}
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 p-6">
                    <audio
                      controls
                      preload="metadata"
                      src={preview.url}
                      className="w-full max-w-2xl"
                      onError={() =>
                        setPreviewState({ ...preview, note: "Не удалось отрисовать этот формат. Можно скачать файл." })
                      }
                    />
                    {preview.note && (
                      <div className="max-w-2xl rounded-md border border-amber-900/40 bg-amber-950/20 px-3 py-2 text-sm text-amber-200">
                        {preview.note}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {preview.status === "video" && (
                <div className="flex h-full min-h-0 flex-col">
                  <div className="border-b px-4 py-2 text-xs text-muted-foreground">
                    Видео: {preview.name}
                  </div>
                  <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-4 overflow-auto p-4">
                    <video
                      controls
                      preload="metadata"
                      src={preview.url}
                      className="max-h-full max-w-full rounded-md bg-black"
                      onError={() =>
                        setPreviewState({ ...preview, note: "Не удалось отрисовать этот формат/модель. Можно скачать файл и открыть во внешнем просмотрщике." })
                      }
                    />
                    {preview.note && (
                      <div className="max-w-2xl rounded-md border border-amber-900/40 bg-amber-950/20 px-3 py-2 text-sm text-amber-200">
                        {preview.note}
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          </section>
        </main>
      </div>
    </div>
  )
}
