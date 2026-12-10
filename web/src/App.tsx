import { useMemo, useRef, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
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
import { listDir, openArchive, type PgEntry } from "@/lib/pg"
import { cn } from "@/lib/utils"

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

function filterTree(nodes: Node[], query: string): Node[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes
  const out: Node[] = []
  for (const node of nodes) {
    if (node.kind === "dir") {
      const children = filterTree(node.children ?? [], query)
      if (node.name.toLowerCase().includes(q) || children.length > 0) out.push({ ...node, children })
    } else if (node.name.toLowerCase().includes(q)) {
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
  onSelect: (path: string) => void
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
        className={cn(
          "group flex h-8 items-center gap-1 rounded-sm px-2 text-[13px] hover:bg-accent",
          isActive && "bg-accent text-accent-foreground"
        )}
        style={{ paddingLeft: 8 + level * 14 }}
        onClick={() => (isDir ? onToggle(node) : onSelect(node.path))}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            if (isDir) onToggle(node)
            else onSelect(node.path)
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

export default function App() {
  const inputRef = useRef<HTMLInputElement | null>(null)
  const [archiveName, setArchiveName] = useState<string | null>(null)
  const [archiveEntries, setArchiveEntries] = useState<number | null>(null)
  const [tree, setTree] = useState<Node[]>([])
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState<Set<string>>(new Set())
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const visibleTree = useMemo(() => filterTree(tree, query), [tree, query])
  const rootCount = visibleCounts[""] ?? PAGE_SIZE
  const visibleRoot = visibleTree.slice(0, rootCount)
  const hasMoreRoot = visibleTree.length > rootCount

  async function onOpenFile(file: File) {
    setBusy(true)
    setError(null)
    setSelectedPath(null)
    setExpanded(new Set())
    setVisibleCounts({})
    try {
      const info = await openArchive(file)
      setArchiveName(info.name)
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
              ref={inputRef}
              type="file"
              accept=".pg"
              className="hidden"
              onChange={(e) => {
                const f = e.target.files?.[0]
                e.target.value = ""
                if (f) void onOpenFile(f)
              }}
            />
            <Button variant="outline" size="sm" onClick={() => inputRef.current?.click()} disabled={busy}>
              {busy ? <Loader2 className="mr-2 size-4 animate-spin" /> : null}
              Открыть архив
            </Button>
          </div>
        </header>

        <main className="flex min-h-0 flex-1 overflow-hidden">
          <aside className="flex w-72 shrink-0 flex-col border-r">
            <div className="flex h-10 shrink-0 items-center border-b px-2">
              <div className="relative w-full">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 size-4 -translate-y-1/2 text-muted-foreground" />
                <Input
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Поиск файлов..."
                  className="h-8 pl-8 text-[13px]"
                  disabled={!archiveName}
                />
              </div>
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="p-1">
                {error && <div className="px-2 py-2 text-sm text-red-400">{error}</div>}
                {!archiveName && !error && (
                  <div className="px-3 py-6 text-center text-sm text-muted-foreground">
                    Откройте `.pg` архив
                  </div>
                )}
                {visibleRoot.map((node) => (
                  <TreeRow
                    key={node.path}
                    node={node}
                    level={0}
                    expanded={expanded}
                    selectedPath={selectedPath}
                    visibleCounts={visibleCounts}
                    onToggle={(n) => void toggle(n)}
                    onSelect={setSelectedPath}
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
              </div>
            </ScrollArea>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center border-b px-4 text-sm text-muted-foreground">
              {selectedPath ? <span className="truncate">{selectedPath}</span> : <span>Превью файла</span>}
            </div>

            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <div className="text-center text-sm text-muted-foreground">
                <div className="mb-2 text-foreground/80">Область превью</div>
                <div>
                  {archiveName
                    ? "Файл выбран в дереве. Просмотр содержимого пока не подключён."
                    : "Откройте .pg архив, чтобы увидеть содержимое."}
                </div>
                {archiveEntries != null && (
                  <div className="mt-2 text-xs text-muted-foreground">Записей в TOC: {archiveEntries}</div>
                )}
              </div>
            </div>
          </section>
        </main>
      </div>
    </div>
  )
}
