// Minimal Packed XML (PXML) reader for BigWorld .visual / .model resources.
// Layout is mirrored from tools/view_model_dx11.py (parse_pxml).

export type PxmlPrimitive = string | number | boolean | Uint8Array | number[]
export type PxmlNode = {
  value: PxmlValue
  children: Array<[string, PxmlValue]>
}
export type PxmlValue = PxmlNode | PxmlPrimitive

const PXML_MAGIC = [0x45, 0x4e, 0xa1, 0x62] // "EN\xa1b"

function latin1(data: Uint8Array, start: number, end: number): string {
  const s = Math.max(0, start)
  const e = Math.min(data.length, end)
  let out = ""
  for (let i = s; i < e; i++) out += String.fromCharCode(data[i])
  return out
}

function readCString(data: Uint8Array, p: number): { value: string; next: number } {
  let end = p
  while (end < data.length && data[end] !== 0) end++
  return { value: latin1(data, p, end), next: Math.min(data.length, end + 1) }
}

function readDescriptor(view: DataView, p: number): { type: number; end: number; next: number } {
  if (p + 4 > dataLen(view)) throw new Error("PXML: descriptor out of range")
  const v = view.getUint32(p, true)
  return { type: (v >>> 28) & 0xf, end: v & 0x0fffffff, next: p + 4 }
}

function dataLen(view: DataView): number {
  return view.byteLength
}

function readString(data: Uint8Array, p: number, length: number): { value: string; next: number } {
  if (length === 0) return { value: "", next: p }
  const end = Math.min(data.length, p + length)
  let value = latin1(data, p, end)
  // Trim trailing NULs like the reference parser.
  let last = value.length
  while (last > 0 && value.charCodeAt(last - 1) === 0) last--
  value = value.slice(0, last)
  return { value, next: p + length }
}

function readInteger(view: DataView, p: number, length: number): { value: number; next: number } {
  if (length === 0) return { value: 0, next: p }
  if (length === 1) return { value: view.getInt8(p), next: p + 1 }
  if (length === 2) return { value: view.getInt16(p, true), next: p + 2 }
  if (length === 4) return { value: view.getInt32(p, true), next: p + 4 }
  if (length === 8) return { value: Number(view.getBigInt64(p, true)), next: p + 8 }
  // Fallback for unusual widths.
  let value = 0
  for (let i = 0; i < Math.min(length, 4); i++) value |= view.getUint8(p + i) << (8 * i)
  return { value, next: p + length }
}

function readVector(view: DataView, p: number, length: number): { value: number[]; next: number } {
  const n = Math.floor(length / 4)
  const value: number[] = new Array(n)
  for (let i = 0; i < n; i++) value[i] = view.getFloat32(p + i * 4, true)
  return { value, next: p + length }
}

// PXML type 5 stores strings as 6-bit packed characters from the standard
// base64 alphabet (3 bytes -> 4 characters, no padding). E.g. the bytes
// 72 16 ab ff 7d f4 db af f7 df 4d ba decode to "char/33026/33026".
const PACKED_STRING_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/"

function readPackedString(data: Uint8Array, p: number, length: number): string {
  const end = Math.min(data.length, p + length)
  let out = ""
  let acc = 0
  let bits = 0
  for (let i = p; i < end; i++) {
    acc = (acc << 8) | data[i]
    bits += 8
    while (bits >= 6) {
      bits -= 6
      out += PACKED_STRING_ALPHABET[(acc >>> bits) & 0x3f]
    }
    acc &= (1 << bits) - 1
  }
  return out
}

function readData(
  data: Uint8Array,
  view: DataView,
  p: number,
  dt: number,
  endOffset: number,
  startOffset: number,
  table: string[],
  depth: number,
): { value: PxmlValue; next: number } {
  const length = endOffset - startOffset
  if (dt === 0) {
    return readElement(data, view, p, table, depth + 1)
  }
  if (dt === 1) {
    const r = readString(data, p, length)
    return { value: r.value, next: r.next }
  }
  if (dt === 2) {
    const r = readInteger(view, p, length)
    return { value: r.value, next: r.next }
  }
  if (dt === 4) {
    if (length === 0) return { value: false, next: p }
    return { value: view.getUint8(p) === 1, next: p + length }
  }
  if (dt === 5) {
    return { value: readPackedString(data, p, length), next: p + length }
  }
  if (dt === 6) {
    const r = readVector(view, p, length)
    return { value: r.value, next: r.next }
  }
  const value = data.slice(p, p + length)
  return { value, next: p + length }
}

function readElement(
  data: Uint8Array,
  view: DataView,
  p: number,
  table: string[],
  depth: number,
): { value: PxmlNode; next: number } {
  if (depth > 80) throw new Error("PXML: nesting too deep")
  if (p + 2 > data.length) throw new Error("PXML: element out of range")
  const childrenCount = view.getUint16(p, true)
  p += 2
  const selfDesc = readDescriptor(view, p)
  p = selfDesc.next
  const childDescriptors: Array<{ nameIndex: number; dt: number; de: number }> = []
  for (let i = 0; i < childrenCount; i++) {
    if (p + 2 > data.length) throw new Error("PXML: child descriptor out of range")
    const nameIndex = view.getUint16(p, true)
    p += 2
    const desc = readDescriptor(view, p)
    p = desc.next
    childDescriptors.push({ nameIndex, dt: desc.type, de: desc.end })
  }
  const selfData = readData(data, view, p, selfDesc.type, selfDesc.end, 0, table, depth)
  p = selfData.next
  const node: PxmlNode = { value: selfData.value, children: [] }
  let offset = selfDesc.end
  for (const cd of childDescriptors) {
    const child = readData(data, view, p, cd.dt, cd.de, offset, table, depth)
    p = child.next
    offset = cd.de
    const name = cd.nameIndex < table.length ? table[cd.nameIndex] : `#${cd.nameIndex}`
    node.children.push([name, child.value])
  }
  return { value: node, next: p }
}

export function parsePxml(data: Uint8Array): PxmlNode {
  if (data.length < 8) throw new Error("PXML: файл слишком маленький")
  for (let i = 0; i < 4; i++) {
    if (data[i] !== PXML_MAGIC[i]) throw new Error("PXML: неверная сигнатура")
  }
  const view = new DataView(data.buffer, data.byteOffset, data.byteLength)
  let p = 5
  const table: string[] = []
  // Any malformed/oversized table is bounded by the file length.
  while (p < data.length && table.length < 100000) {
    const r = readCString(data, p)
    p = r.next
    if (r.value === "") break
    table.push(r.value)
  }
  const root = readElement(data, view, p, table, 0)
  return root.value
}

export function isPxmlNode(v: PxmlValue | undefined): v is PxmlNode {
  return typeof v === "object" && v !== null && "children" in v && "value" in v && !(v instanceof Uint8Array) && !Array.isArray(v)
}

export function pxChildren(node: PxmlNode, name?: string): Array<[string, PxmlValue]> {
  if (!name) return node.children
  return node.children.filter(([k]) => k === name)
}

export function pxChild(node: PxmlNode, name: string): PxmlValue | undefined {
  for (const [k, v] of node.children) {
    if (k === name) return v
  }
  return undefined
}

export function pxChildNode(node: PxmlNode, name: string): PxmlNode | undefined {
  const v = pxChild(node, name)
  return isPxmlNode(v) ? v : undefined
}

export function pxChildNodes(node: PxmlNode, name: string): PxmlNode[] {
  const out: PxmlNode[] = []
  for (const [k, v] of node.children) {
    if (k === name && isPxmlNode(v)) out.push(v)
  }
  return out
}

/** Find all descendant nodes with a given child key; returned values include primitives too. */
export function pxFindValues(node: PxmlNode, name: string, limit = 2000): PxmlValue[] {
  const out: PxmlValue[] = []
  const walk = (n: PxmlNode) => {
    if (out.length >= limit) return
    for (const [k, v] of n.children) {
      if (out.length >= limit) return
      if (k === name) out.push(v)
      if (isPxmlNode(v)) walk(v)
    }
  }
  walk(node)
  return out
}

export function pxFindNodes(node: PxmlNode, name: string, limit = 2000): PxmlNode[] {
  const out: PxmlNode[] = []
  const walk = (n: PxmlNode) => {
    if (out.length >= limit) return
    for (const [k, v] of n.children) {
      if (out.length >= limit) return
      if (k === name && isPxmlNode(v)) out.push(v)
      if (isPxmlNode(v)) walk(v)
    }
  }
  walk(node)
  return out
}

export function pxString(v: PxmlValue | undefined): string | undefined {
  if (typeof v === "string") return v
  if (isPxmlNode(v) && typeof v.value === "string") return v.value
  return undefined
}

/**
 * Opaque identifier/reference key for PXML values.
 * Most identifiers are strings, but some exports store a node identifier (and
 * matching renderSet node reference) as a binary blob (PXML data type 5).
 * Preserve such blobs as a stable key instead of dropping the entry, so palette
 * indices stay aligned with the renderSet node list.
 */
export function pxOpaqueKey(v: PxmlValue | undefined): string | undefined {
  const raw = isPxmlNode(v) ? v.value : v
  if (typeof raw === "string") return raw
  if (raw instanceof Uint8Array) {
    let hex = "#bin:"
    for (let i = 0; i < raw.length; i++) hex += raw[i].toString(16).padStart(2, "0")
    return hex
  }
  return undefined
}

export function pxNumber(v: PxmlValue | undefined): number | undefined {
  if (typeof v === "number") return v
  if (typeof v === "boolean") return v ? 1 : 0
  if (isPxmlNode(v) && typeof v.value === "number") return v.value
  if (isPxmlNode(v) && typeof v.value === "boolean") return v.value ? 1 : 0
  return undefined
}

export function pxBool(v: PxmlValue | undefined): boolean | undefined {
  if (typeof v === "boolean") return v
  if (typeof v === "number") return v !== 0
  if (isPxmlNode(v) && typeof v.value === "boolean") return v.value
  if (isPxmlNode(v) && typeof v.value === "number") return v.value !== 0
  return undefined
}

/** Decode a PXML vector value that may be stored as raw float bytes or an array of numbers. */
export function pxFloats(v: PxmlValue | undefined): number[] | undefined {
  const raw = isPxmlNode(v) ? v.value : v
  if (Array.isArray(raw)) return raw.slice()
  if (raw instanceof Uint8Array) {
    const view = new DataView(raw.buffer, raw.byteOffset, raw.byteLength)
    const n = Math.floor(raw.byteLength / 4)
    const out: number[] = new Array(n)
    for (let i = 0; i < n; i++) out[i] = view.getFloat32(i * 4, true)
    return out
  }
  return undefined
}
