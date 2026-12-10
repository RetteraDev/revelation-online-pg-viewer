import { useMemo, useState } from "react"
import {
  ChevronDown,
  ChevronRight,
  Ellipsis,
  FileCode2,
  Folder,
  FolderOpen,
  Search,
} from "lucide-react"

import { Badge } from "@/components/ui/badge"
import { Button } from "@/components/ui/button"
import { Input } from "@/components/ui/input"
import { ScrollArea } from "@/components/ui/scroll-area"
import { mockArchive, mockTree, type MockNode } from "@/lib/mock-data"
import { cn } from "@/lib/utils"

const PAGE_SIZE = 50

function formatSize(size: number | null, kind: MockNode["kind"]) {
  if (kind === "dir" || size == null) return ""
  if (size < 1024) return `${size} Б`
  if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} КБ`
  return `${(size / (1024 * 1024)).toFixed(2)} МБ`
}

function filterTree(nodes: MockNode[], query: string): MockNode[] {
  const q = query.trim().toLowerCase()
  if (!q) return nodes

  const out: MockNode[] = []
  for (const node of nodes) {
    if (node.kind === "dir") {
      const children = filterTree(node.children ?? [], query)
      if (node.name.toLowerCase().includes(q) || children.length > 0) {
        out.push({ ...node, children })
      }
    } else if (node.name.toLowerCase().includes(q)) {
      out.push(node)
    }
  }
  return out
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
  node: MockNode
  level: number
  expanded: Set<string>
  selectedPath: string | null
  visibleCounts: Record<string, number>
  onToggle: (path: string) => void
  onSelect: (path: string) => void
  onShowMore: (path: string) => void
}) {
  const isDir = node.kind === "dir"
  const isOpen = expanded.has(node.path)
  const isActive = selectedPath === node.path
  const children = node.children ?? []
  const shownCount = visibleCounts[node.path] ?? PAGE_SIZE
  const visibleChildren = children.slice(0, shownCount)
  const hasMore = children.length > shownCount

  return (
    <div>
      <div
        className={cn(
          "group flex h-8 items-center gap-1 rounded-sm px-2 text-[13px] hover:bg-accent",
          isActive && "bg-accent text-accent-foreground"
        )}
        style={{ paddingLeft: 8 + level * 14 }}
        onClick={() => (isDir ? onToggle(node.path) : onSelect(node.path))}
        role="button"
        tabIndex={0}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") {
            e.preventDefault()
            if (isDir) onToggle(node.path)
            else onSelect(node.path)
          }
        }}
      >
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {isDir ? (
            isOpen ? <ChevronDown className="size-3.5" /> : <ChevronRight className="size-3.5" />
          ) : null}
        </span>
        <span className="inline-flex size-4 shrink-0 items-center justify-center text-muted-foreground">
          {isDir ? (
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

      {isDir && isOpen && children.length > 0 && (
        <div>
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
  const [query, setQuery] = useState("")
  const [expanded, setExpanded] = useState<Set<string>>(new Set(["client", "client/data", "common"]))
  const [selectedPath, setSelectedPath] = useState<string | null>(null)
  const [visibleCounts, setVisibleCounts] = useState<Record<string, number>>({})

  const visibleTree = useMemo(() => filterTree(mockTree, query), [query])
  const rootCount = visibleCounts[""] ?? PAGE_SIZE
  const visibleRoot = visibleTree.slice(0, rootCount)
  const hasMoreRoot = visibleTree.length > rootCount

  function toggle(path: string) {
    setExpanded((prev) => {
      const next = new Set(prev)
      if (next.has(path)) next.delete(path)
      else next.add(path)
      return next
    })
  }

  function showMore(path: string) {
    setVisibleCounts((prev) => ({
      ...prev,
      [path]: (prev[path] ?? PAGE_SIZE) + PAGE_SIZE,
    }))
  }

  return (
    <div className="h-screen overflow-hidden bg-background text-foreground">
      <div className="flex h-full flex-col">
        <header className="flex h-14 shrink-0 items-center justify-between border-b px-4">
          <div className="flex items-center gap-3">
            <div className="font-semibold">
              <span>RevOnline PG Viewer</span>
            </div>
            <Badge variant="secondary" className="font-normal">
              {mockArchive.name}
            </Badge>
          </div>
          <div className="flex items-center gap-2">
            <Button variant="outline" size="sm" disabled>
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
                />
              </div>
            </div>

            <ScrollArea className="min-h-0 flex-1">
              <div className="p-1">
                {visibleRoot.map((node) => (
                  <TreeRow
                    key={node.path}
                    node={node}
                    level={0}
                    expanded={expanded}
                    selectedPath={selectedPath}
                    visibleCounts={visibleCounts}
                    onToggle={toggle}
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
                {visibleTree.length === 0 && (
                  <div className="px-3 py-6 text-center text-sm text-muted-foreground">Ничего не найдено</div>
                )}
              </div>
            </ScrollArea>
          </aside>

          <section className="flex min-w-0 flex-1 flex-col">
            <div className="flex h-10 shrink-0 items-center border-b px-4 text-sm text-muted-foreground">
              {selectedPath ? (
                <span className="truncate">{selectedPath}</span>
              ) : (
                <span>Превью файла</span>
              )}
            </div>

            <div className="flex min-h-0 flex-1 items-center justify-center p-6">
              <div className="text-center text-sm text-muted-foreground">
                <div className="mb-2 text-foreground/80">Область превью</div>
                <div>Пока пусто. Просмотр файлов и реальный API не подключены.</div>
              </div>
            </div>
          </section>
        </main>
      </div>
    </div>
  )
}
