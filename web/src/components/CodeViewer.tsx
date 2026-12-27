import { useEffect, useRef } from "react"
import * as monaco from "monaco-editor"

const EXT_TO_LANG: Record<string, string> = {
  // Общие
  xml: "xml", json: "json", sql: "sql", ini: "ini", cfg: "ini", bat: "bat", cmd: "bat",
  md: "markdown", yaml: "yaml", yml: "yaml", lua: "lua", py: "python", pyw: "python",
  csv: "plaintext", tsv: "plaintext", txt: "plaintext", log: "plaintext",
  // Игровые текстовые (по PLAN.md): def/fxm/proto/pyx/tab/track/pubkey — подсветка как plaintext, если нет точного языка
  def: "plaintext", fxm: "xml", proto: "plaintext", pyx: "python", tab: "plaintext", track: "plaintext", pubkey: "plaintext",
  properties: "ini",
}
export function languageForPath(path: string): string {
  const name = path.split("/").pop()?.toLowerCase() ?? ""
  if (!name) return "plaintext"
  // exact names
  if (name === "dockerfile") return "dockerfile"
  if (name === "makefile") return "makefile"
  const ext = name.includes(".") ? name.split(".").pop()! : ""
  return EXT_TO_LANG[ext] ?? "plaintext"
}

export function CodeViewer({ value, path }: { value: string; path: string }) {
  const containerRef = useRef<HTMLDivElement | null>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)

  useEffect(() => {
    const el = containerRef.current
    if (!el) return

    const model = monaco.editor.createModel(value, languageForPath(path))
    const editor = monaco.editor.create(el, {
      model,
      readOnly: true,
      domReadOnly: true,
      automaticLayout: false,
      minimap: { enabled: false },
      scrollBeyondLastLine: false,
      lineNumbers: "on",
      glyphMargin: false,
      folding: true,
      renderLineHighlight: "line",
      fontSize: 12,
      lineHeight: 20,
      wordWrap: "on",
      stickyScroll: { enabled: false },
      overviewRulerLanes: 0,
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10 },
      padding: { top: 8, bottom: 8 },
      contextmenu: true,
      theme: "vs-dark",
    })
    editorRef.current = editor

    const ro = new ResizeObserver(() => {
      editor.layout()
    })
    ro.observe(el)
    // initial layout after mount
    editor.layout()

    return () => {
      ro.disconnect()
      editor.dispose()
      model.dispose()
      editorRef.current = null
    }
  // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  // Update content/language when file changes
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    const model = editor.getModel()
    if (!model) return
    const lang = languageForPath(path)
    monaco.editor.setModelLanguage(model, lang)
    if (model.getValue() !== value) {
      model.setValue(value)
    }
    editor.setScrollTop(0)
    editor.setScrollLeft(0)
  }, [value, path])

  return <div ref={containerRef} className="h-full min-h-0 w-full" />
}

