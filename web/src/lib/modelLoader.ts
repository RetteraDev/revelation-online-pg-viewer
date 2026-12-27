import { decodeDds } from "./dds"
import { parsePrimitives, type PrimitiveMesh } from "./primitives"
import {
  isPxmlNode,
  parsePxml,
  pxBool,
  pxChild,
  pxChildNode,
  pxFindNodes,
  pxFindValues,
  pxFloats,
  pxNumber,
  pxOpaqueKey,
  pxString,
  type PxmlNode,
} from "./pxml"
import { getArchiveFamilyBaseNames, listDir, readFileResolved, type ReadFileResult } from "./pg"
import { parseAnimation, type AnimationFile } from "./animation"
export type { AnimationFile } from "./animation"

export type LoadedTexture = {
  originalPath: string
  resolvedPath: string
  sourceArchive: string
  width: number
  height: number
  rgba: Uint8ClampedArray
  hasAlpha: boolean
}

export type LoadedMaterial = {
  id: number
  identifier: string
  fx: string
  diffuseTexture?: string
  normalTexture?: string
  diffuse?: LoadedTexture
  color: [number, number, number]
  doubleSided: boolean
  alphaTest: boolean
  alphaReference: number
  alphaBlend: boolean
  colorMode: number
  /** D3D11 blend factors (1=ZERO, 2=ONE, 5=SRC_ALPHA, 6=INV_SRC_ALPHA, ...). */
  srcBlend: number
  destBlend: number
  depthWrite: boolean
}

export type RenderMeshGroup = {
  start: number
  count: number
  materialIndex: number
}

export type LoadedMesh = {
  name: string
  vtype: string
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  boneIndices?: Uint16Array
  boneWeights?: Float32Array
  nodeNames?: string[] // bone palette from renderSet
  indices: Uint32Array
  groups: RenderMeshGroup[]
  vertexCount: number
  triangleCount: number
  min: [number, number, number]
  max: [number, number, number]
}

export type LoadedNode = { identifier: string; parent?: string; transform?: number[] }

export type LoadedModel = {
  name: string
  primitivesPath: string
  visualPath?: string
  modelPath?: string
  animations: string[]
  /** FPS per animation path (lowercase key) from .model XML <animation frameRate="...">. */
  animationFrameRates: Record<string, number>
  nodes: LoadedNode[]
  meshes: LoadedMesh[]
  materials: LoadedMaterial[]
  warnings: string[]
  stats: {
    meshes: number
    triangles: number
    vertices: number
    materials: number
    texturesLoaded: number
    texturesMissing: number
  }
}

export type LoadModelInput = {
  innerPath: string
  fileName: string
  bytes: Uint8Array
  sourceArchive?: string
  onProgress?: (note: string) => void
}

type VisualMaterial = {
  identifier: string
  fx: string
  textures: Record<string, string>
  unnamedTextures: string[]
  diffuseTexture?: string
  normalTexture?: string
  specularTexture?: string
  aoTexture?: string
  baseColor?: [number, number, number]
  doubleSided: boolean
  alphaTest: boolean
  alphaReference: number
  alphaBlend: boolean
  colorMode: number
  srcBlend: number
  destBlend: number
  depthWrite: boolean
  /** Raw PXML material parameters, used to override FXM defaults. */
  boolProps: Map<string, boolean>
  numProps: Map<string, number>
}

type FxmParam = { type: string; value: boolean | number | number[] | string }
type FxmDefaults = { params: Map<string, FxmParam> }

const fxmDefaultsCache = new Map<string, FxmDefaults | null>()

type VisualGeometry = {
  base: string
  verticesName: string
  indicesName: string
  nodeNames: string[] // renderSet node palette (bone palette for skinned primitives)
  materials: VisualMaterial[]
}

type VisualNode = {
  identifier: string
  parent?: string
  transform?: number[] // 16 floats
}

type VisualInfo = {
  geometries: VisualGeometry[]
  nodes: VisualNode[]
  primitivesLod?: string
  warnings: string[]
}

const COMMON_RESOURCE_PREFIXES = [
  "char",
  "item",
  "scene",
  "env",
  "system",
  "shaders",
  "textures",
  "terrain",
  "flora",
  "gui",
  "sound",
  "navmesh",
  "mi",
  "lod",
  "entities",
  "config",
  "effect",
  "intro",
]

const PALETTE: Array<[number, number, number]> = [
  [0.78, 0.8, 0.84],
  [0.62, 0.7, 0.82],
  [0.8, 0.72, 0.64],
  [0.68, 0.78, 0.7],
  [0.78, 0.68, 0.78],
  [0.82, 0.78, 0.66],
]

function normPath(p: string): string {
  return p.replace(/\\/g, "/").replace(/\/+/g, "/").replace(/^\/+/, "").replace(/\/+$/, "")
}

function dirname(p: string): string {
  const n = normPath(p)
  const i = n.lastIndexOf("/")
  return i === -1 ? "" : n.slice(0, i)
}

function basename(p: string): string {
  const n = normPath(p)
  const i = n.lastIndexOf("/")
  return i === -1 ? n : n.slice(i + 1)
}

function stripExt(p: string): string {
  const n = normPath(p)
  const b = basename(n)
  const dot = b.lastIndexOf(".")
  if (dot <= 0) return n
  return n.slice(0, n.length - (b.length - dot))
}

function stripKnownExt(p: string, ext: string): string {
  const n = normPath(p)
  const e = ext.toLowerCase()
  return n.toLowerCase().endsWith(e) ? n.slice(0, -ext.length) : stripExt(n)
}

function stripVisualExt(p: string): string {
  const n = normPath(p)
  const lower = n.toLowerCase()
  if (lower.endsWith(".static.visual")) return n.slice(0, -".static.visual".length)
  if (lower.endsWith(".visual")) return n.slice(0, -".visual".length)
  return stripExt(n)
}

function resourcePrefixes(): Set<string> {
  const set = new Set<string>(COMMON_RESOURCE_PREFIXES)
  try {
    for (const n of getArchiveFamilyBaseNames()) set.add(n.toLowerCase())
  } catch {
    // VFS may not be initialized yet; common prefixes are enough.
  }
  return set
}

/** Resource paths in .visual often start with a package prefix (char/, system/, ...). */
function prefixOrder(path: string, prefixes: Set<string>): string[] {
  const p = normPath(path)
  const segs = p.split("/").filter(Boolean)
  const out: string[] = []
  if (segs.length > 1 && prefixes.has(segs[0].toLowerCase())) out.push(segs.slice(1).join("/"))
  out.push(p)
  return out
}

function withResourceCandidates(path: string, extensions: string[]): string[] {
  const prefixes = resourcePrefixes()
  const out: string[] = []
  const add = (p: string) => {
    const n = normPath(p)
    if (n && !out.includes(n)) out.push(n)
  }
  for (const variant of prefixOrder(path, prefixes)) {
    for (const ext of extensions) add(variant + ext)
  }
  return out
}

function textureCandidates(originalPath: string, assetDir: string): string[] {
  const prefixes = resourcePrefixes()
  const out: string[] = []
  const add = (p: string) => {
    const n = normPath(p)
    if (n && !out.includes(n)) out.push(n)
  }
  const rawVariants: string[] = []
  const addRaw = (p: string) => {
    const n = normPath(p)
    if (n && !rawVariants.includes(n)) rawVariants.push(n)
  }
  const base = normPath(originalPath)
  if (/\.(tga|png|jpg|jpeg|bmp|tif|tiff|tex)$/i.test(base)) {
    addRaw(base.replace(/\.[^./]+$/, ".dds"))
    addRaw(base)
  } else {
    addRaw(base)
    if (!/\.[^./]+$/.test(basename(base))) addRaw(`${base}.dds`)
  }
  for (const raw of rawVariants) {
    for (const variant of prefixOrder(raw, prefixes)) add(variant)
  }
  // Fallback near the .primitives/.visual that references the texture.
  if (assetDir) {
    for (const raw of rawVariants) {
      const name = basename(raw)
      add(`${assetDir}/${name}`)
      add(`${assetDir}/texture/${name}`)
    }
  }
  return out
}

async function tryReadCandidates(candidates: string[]): Promise<(ReadFileResult & { triedPath: string }) | null> {
  for (const c of candidates) {
    try {
      const res = await readFileResolved(c)
      return { ...res, triedPath: c }
    } catch {
      // Try the next candidate path.
    }
  }
  return null
}

function scanVisualPath(bytes: Uint8Array): string | undefined {
  // Fallback for damaged/non-PXML .model files: pull a printable path ending in .visual.
  let cur = ""
  for (let i = 0; i < bytes.length && i < 200000; i++) {
    const c = bytes[i]
    if (c >= 0x20 && c < 0x7f) {
      cur += String.fromCharCode(c)
      if (cur.length > 512) cur = cur.slice(-256)
    } else {
      if (cur.length >= 8 && /\.(static\.)?visual$/i.test(cur)) {
        const cleaned = cur.replace(/^[^A-Za-z0-9_]+/, "")
        if (cleaned.length >= 8) return cleaned
      }
      cur = ""
    }
  }
  if (cur.length >= 8 && /\.(static\.)?visual$/i.test(cur)) {
    const cleaned = cur.replace(/^[^A-Za-z0-9_]+/, "")
    if (cleaned.length >= 8) return cleaned
  }
  return undefined
}

function parseVisualReference(bytes: Uint8Array): string | undefined {
  try {
    const root = parsePxml(bytes)
    for (const key of ["nodefullVisual", "nodelessVisual"]) {
      for (const v of pxFindValues(root, key, 16)) {
        const s = pxString(v)
        if (s && s.trim()) return s.trim()
      }
    }
  } catch {
    // Not all .model files are PXML (or may be damaged); try a string scan / sibling fallback.
  }
  return scanVisualPath(bytes)
}

function toRgb(v: number[] | undefined): [number, number, number] | undefined {
  if (!v || v.length < 3) return undefined
  const c = [v[0], v[1], v[2]]
  if (c.some((x) => !Number.isFinite(x))) return undefined
  return [Math.min(1, Math.max(0, c[0])), Math.min(1, Math.max(0, c[1])), Math.min(1, Math.max(0, c[2]))]
}

function classifyTextures(
  textures: Record<string, string>,
  unnamed: string[],
): Pick<VisualMaterial, "diffuseTexture" | "normalTexture" | "specularTexture" | "aoTexture"> {
  let diffuseTexture: string | undefined
  let normalTexture: string | undefined
  let specularTexture: string | undefined
  let aoTexture: string | undefined

  const pathLooksNormal = (p: string) => /(^|[_.\-/])n([_.\-/]|$)|normal|_nrm|bump/i.test(basename(p).toLowerCase())
  const pathLooksDiffuse = (p: string) => /(^|[_.\-/])d([_.\-/]|$)|diffuse|albedo|base_d/i.test(basename(p).toLowerCase())
  const pathLooksSpecular = (p: string) => /(^|[_.\-/])s([_.\-/]|$)|spec|_rs_/i.test(basename(p).toLowerCase())
  const pathLooksAo = (p: string) => /_ao_|ambientocclusion/i.test(basename(p).toLowerCase())

  for (const [key, path] of Object.entries(textures)) {
    const k = key.toLowerCase()
    if (!normalTexture && (k.includes("normal") || k === "bumptexmap" || k === "g_pbasenormaltexture" || pathLooksNormal(path))) {
      normalTexture = path
      continue
    }
    if (!diffuseTexture && (
      k === "diffusetexmap" ||
      k === "g_pbasetexture" ||
      k === "basetexmap" ||
      k === "basecolor" ||
      k === "albedomap" ||
      k === "diffusemap" ||
      k === "maintexture" ||
      pathLooksDiffuse(path)
    )) {
      diffuseTexture = path
      continue
    }
    if (!specularTexture && (k.includes("specular") || k === "ranseTexMap".toLowerCase() || pathLooksSpecular(path))) {
      specularTexture = path
      continue
    }
    if (!aoTexture && (k === "aomap" || pathLooksAo(path))) {
      aoTexture = path
      continue
    }
  }

  // Some materials use hashed/unknown property keys. Use texture naming heuristics for those.
  for (const path of unnamed) {
    if (!normalTexture && pathLooksNormal(path)) { normalTexture = path; continue }
    if (!diffuseTexture && pathLooksDiffuse(path)) { diffuseTexture = path; continue }
    if (!specularTexture && pathLooksSpecular(path)) { specularTexture = path; continue }
    if (!aoTexture && pathLooksAo(path)) { aoTexture = path; continue }
  }
  if (!diffuseTexture) {
    // Last resort: any named texture not clearly classified as a mask/detail map.
    for (const path of Object.values(textures)) {
      const k = path.toLowerCase()
      if (/(mask|bump|normal|_n_|_s_|_m_|_ao_|_rs_|_t_|cube|env|brdf|lut)/.test(k)) continue
      if (/\.(dds|tga|png|jpg|jpeg)$/.test(k)) { diffuseTexture = path; break }
    }
  }
  return { diffuseTexture, normalTexture, specularTexture, aoTexture }
}

function parseVisualMaterial(node: PxmlNode): VisualMaterial {
  const identifier = pxString(pxChild(node, "identifier")) ?? ""
  const fx = pxString(pxChild(node, "fx")) ?? ""
  const textures: Record<string, string> = {}
  const unnamedTextures: string[] = []
  const numProps = new Map<string, number>()
  const boolProps = new Map<string, boolean>()
  const vecProps = new Map<string, number[]>()
  let baseColor: [number, number, number] | undefined

  for (const [key, val] of node.children) {
    if (key !== "property" || !isPxmlNode(val)) continue
    const prop = val
    const propName = typeof prop.value === "string" ? prop.value : ""
    for (const [typeName, pv] of prop.children) {
      if (typeName === "Texture") {
        const path = pxString(pv)
        if (path) {
          if (propName) textures[propName] = path
          else unnamedTextures.push(path)
        }
      } else if (typeName === "Bool") {
        const b = pxBool(pv)
        if (b !== undefined && propName) boolProps.set(propName.toLowerCase(), b)
      } else if (typeName === "Int" || typeName === "Float") {
        const n = pxNumber(pv)
        if (n !== undefined && propName) numProps.set(propName.toLowerCase(), n)
      } else if (typeName === "Vector4") {
        const f = pxFloats(pv)
        if (f && propName) {
          vecProps.set(propName.toLowerCase(), f)
          if (!baseColor && /skin_color|hair_color1|whites_color|diffuse|base.?color|lip_color/.test(propName.toLowerCase())) {
            baseColor = toRgb(f)
          }
        }
      }
    }
  }

  const classified = classifyTextures(textures, unnamedTextures)
  const doubleSidedProp = numProps.get("doublesided")
  const doubleSided = doubleSidedProp !== undefined ? doubleSidedProp !== 0 : (boolProps.get("doublesided") ?? false)
  const alphaTest = boolProps.get("alphatestenable") ?? false
  const alphaReference = numProps.get("alphareference") ?? 0

  return {
    identifier,
    fx,
    textures,
    unnamedTextures,
    ...classified,
    baseColor,
    doubleSided,
    alphaTest,
    alphaReference,
    alphaBlend: false,
    colorMode: 3,
    srcBlend: 5,
    destBlend: 6,
    depthWrite: true,
    boolProps,
    numProps,
  }
}

function defaultVisualMaterial(): VisualMaterial {
  return {
    identifier: "",
    fx: "",
    textures: {},
    unnamedTextures: [],
    doubleSided: true,
    alphaTest: false,
    alphaReference: 0,
    alphaBlend: false,
    colorMode: 3,
    srcBlend: 5,
    destBlend: 6,
    depthWrite: true,
    boolProps: new Map(),
    numProps: new Map(),
  }
}

function fxmCandidates(fx: string): string[] {
  const raw = normPath(fx)
  if (!raw) return []
  const base = raw.replace(/\.fx$/i, "")
  const name = basename(base)
  const out: string[] = []
  const add = (p: string) => {
    const n = normPath(p)
    if (n && !out.includes(n)) out.push(n)
  }
  add(`${base}.11.fxm`)
  add(`core/${name}.11.fxm`)
  add(`shaders/core/${name}.11.fxm`)
  return out
}

/**
 * FXM files are XML effect metadata shipped in shaders.pg. The parameterList
 * carries the default values for material parameters (including the OPT_*
 * render states such as enableAlphaBlend/colorMode/alphaReference/doubleSided).
 */
function parseFxmText(text: string): FxmDefaults {
  const params = new Map<string, FxmParam>()
  const pl = /<parameterList>([\s\S]*?)<\/parameterList>/i.exec(text)
  if (!pl) return { params }
  const block = pl[1]
  const paramRe = /<([A-Za-z_$][\w$.:-]*)\s*>([\s\S]*?)<\/\1\s*>/g
  let m: RegExpExecArray | null
  while ((m = paramRe.exec(block))) {
    const name = m[1]
    const body = m[2].replace(/<AnnotationList>[\s\S]*?<\/AnnotationList>/gi, "")
    const field = (tag: string): string | undefined => {
      const fm = new RegExp(`<${tag}\\s*>([\\s\\S]*?)</${tag}\\s*>`, "i").exec(body)
      return fm ? fm[1].trim() : undefined
    }
    const type = field("Type") ?? ""
    const valueText = field("Value")
    if (!type && valueText === undefined) continue
    let value: boolean | number | number[] | string = valueText ?? ""
    if (type === "Bool") value = /^(true|1)$/i.test(valueText ?? "")
    else if (type === "Int" || type === "UInt") value = Number(valueText ?? 0) || 0
    else if (type === "Float") value = Number(valueText ?? 0) || 0
    else if (type === "Vector4" || type === "Vector3" || type === "Vector2") {
      value = (valueText ?? "").split(/\s+/).filter(Boolean).map((x) => Number(x) || 0)
    }
    params.set(name.toLowerCase(), { type, value })
  }
  return { params }
}

async function loadFxmDefaults(fx: string): Promise<FxmDefaults | null> {
  const key = normPath(fx).toLowerCase()
  if (!key) return null
  if (fxmDefaultsCache.has(key)) return fxmDefaultsCache.get(key) ?? null
  const res = await tryReadCandidates(fxmCandidates(fx))
  let parsed: FxmDefaults | null = null
  if (res) {
    try {
      parsed = parseFxmText(new TextDecoder("utf-8").decode(res.bytes))
    } catch {
      parsed = null
    }
  }
  fxmDefaultsCache.set(key, parsed)
  return parsed
}

function resolveMaterialRenderStates(m: VisualMaterial, fxm: FxmDefaults | null): void {
  const fxParam = (name: string): FxmParam | undefined => fxm?.params.get(name.toLowerCase())
  const matBool = (name: string): boolean | undefined => {
    const k = name.toLowerCase()
    if (m.boolProps.has(k)) return m.boolProps.get(k)
    if (m.numProps.has(k)) return (m.numProps.get(k) ?? 0) !== 0
    return undefined
  }
  const matNum = (name: string): number | undefined => {
    const k = name.toLowerCase()
    if (m.numProps.has(k)) return m.numProps.get(k)
    if (m.boolProps.has(k)) return m.boolProps.get(k) ? 1 : 0
    return undefined
  }
  const fxBool = (name: string): boolean | undefined => {
    const v = fxParam(name)?.value
    if (typeof v === "boolean") return v
    if (typeof v === "number") return v !== 0
    return undefined
  }
  const fxNum = (name: string): number | undefined => {
    const v = fxParam(name)?.value
    if (typeof v === "number") return v
    if (typeof v === "boolean") return v ? 1 : 0
    return undefined
  }

  // Material properties override effect defaults; then engine fallbacks.
  const doubleSided = matBool("doubleSided") ?? fxBool("doubleSided") ?? false
  const alphaTest = matBool("alphaTestEnable") ?? fxBool("alphaTestEnable") ?? false
  const alphaReference = matNum("alphaReference") ?? fxNum("alphaReference") ?? 0
  const depthWrite = matBool("enableWriteZ") ?? fxBool("enableWriteZ") ?? true

  const effectiveEnableAlphaBlend = matBool("enableAlphaBlend") ?? fxBool("enableAlphaBlend")
  const effectiveAlphaBlend = matBool("alphaBlend") ?? fxBool("alphaBlend")
  const alphaBlend = (effectiveEnableAlphaBlend ?? false) || (effectiveAlphaBlend ?? false)

  const colorMode = matNum("colorMode") ?? fxNum("colorMode") ?? 3
  let srcBlend = matNum("srcBlend") ?? fxNum("srcBlend") ?? 5
  let destBlend = matNum("destBlend") ?? fxNum("destBlend") ?? 6
  if (alphaBlend) {
    // Moo::EffectMaterial11 skinned-effect parameter block (sub_14036AFB0 case 2):
    // when enableAlphaBlend is on, colorMode selects D3D11 blend factors.
    const factors: Record<number, [number, number]> = {
      1: [5, 2], // SRC_ALPHA, ONE
      2: [2, 6], // ONE, INV_SRC_ALPHA
      3: [5, 6], // SRC_ALPHA, INV_SRC_ALPHA
      4: [3, 2], // SRC_COLOR, ONE
      5: [4, 3], // INV_SRC_COLOR, SRC_COLOR
      6: [2, 1], // ONE, ZERO
      7: [2, 2], // ONE, ONE
      8: [9, 1], // DEST_COLOR, ZERO
    }
    const picked = factors[colorMode]
    if (picked) {
      srcBlend = picked[0]
      destBlend = picked[1]
    }
  }

  m.doubleSided = doubleSided
  m.alphaTest = alphaTest
  m.alphaReference = alphaReference
  m.alphaBlend = alphaBlend
  m.colorMode = colorMode
  m.srcBlend = srcBlend
  m.destBlend = destBlend
  m.depthWrite = depthWrite
}

function parseVisualBytes(bytes: Uint8Array): VisualInfo {
  const warnings: string[] = []
  let root: PxmlNode
  try {
    root = parsePxml(bytes)
  } catch (e) {
    warnings.push(`Не удалось разобрать .visual как PXML: ${e instanceof Error ? e.message : String(e)}`)
    return { geometries: [], nodes: [], warnings }
  }

  let renderSets = root.children
    .filter(([k, v]) => k === "renderSet" && isPxmlNode(v))
    .map(([, v]) => v as PxmlNode)
  if (renderSets.length === 0) renderSets = pxFindNodes(root, "renderSet")

  const geometries: VisualGeometry[] = []
  for (const rs of renderSets) {
    let geometryNodes = rs.children
      .filter(([k, v]) => k === "geometry" && isPxmlNode(v))
      .map(([, v]) => v as PxmlNode)
    if (geometryNodes.length === 0) geometryNodes = pxFindNodes(rs, "geometry")
    for (const geom of geometryNodes) {
      const verticesName = pxString(pxChild(geom, "vertices")) ?? ""
      const indicesName = pxString(pxChild(geom, "primitive")) ?? ""
      const lv = verticesName.toLowerCase()
      const li = indicesName.toLowerCase()
      const base = lv.endsWith(".vertices")
        ? verticesName.slice(0, -".vertices".length)
        : li.endsWith(".indices")
          ? indicesName.slice(0, -".indices".length)
          : (verticesName || indicesName)
      const primitiveGroups = geom.children
        .filter(([k, v]) => k === "primitiveGroup" && isPxmlNode(v))
        .map(([, v]) => v as PxmlNode)
      const materials: VisualMaterial[] = []
      for (const pg of primitiveGroups) {
        const matNode = pxChildNode(pg, "material")
        materials.push(matNode ? parseVisualMaterial(matNode) : defaultVisualMaterial())
      }
      if (materials.length === 0) {
        const directMat = pxChildNode(geom, "material")
        if (directMat) materials.push(parseVisualMaterial(directMat))
      }
      const nodeNames: string[] = []
      for (const [k, v] of rs.children) {
        if (k !== "node") continue
        const nm = pxOpaqueKey(v)
        if (!nm) continue
        const key = nm.startsWith("#bin:") ? nm : nm.trim()
        if (key) nodeNames.push(key)
      }
      geometries.push({ base, verticesName, indicesName, nodeNames, materials })
    }
  }

  let primitivesLod: string | undefined
  for (const v of pxFindValues(root, "primitivesLod", 8)) {
    const s = pxString(v)
    if (s && s.trim()) { primitivesLod = s.trim(); break }
  }

  // Parse node list (for animation binding / rigid node transforms)
  const nodes: VisualNode[] = []
  const walkNodes = (node: PxmlNode, parentName?: string) => {
    for (const [k, v] of node.children) {
      if (k !== "node" || !isPxmlNode(v)) continue
      const identifier = pxOpaqueKey(pxChild(v, "identifier")) ?? pxOpaqueKey(v.value) ?? ""
      let transform: number[] | undefined
      const trRaw = pxChild(v, "transform") ?? pxChild(v, "worldTransform") ?? pxChild(v, "localTransform") ?? pxChild(v, "bindTransform")
      if (trRaw !== undefined) {
        const floats: number[] = []
        const pushFloats = (arr: number[] | undefined) => {
          if (!arr) return
          for (const x of arr) if (Number.isFinite(x)) floats.push(x)
        }
        const collect = (val: any) => {
          if (val == null) return
          if (Array.isArray(val)) { for (const x of val) if (typeof x === "number" && Number.isFinite(x)) floats.push(x); return }
          if (typeof val === "number") { if (Number.isFinite(val)) floats.push(val); return }
          if (typeof val === "string") {
            const parts = val.trim().split(/[\s,]+/).map(Number).filter((n) => Number.isFinite(n))
            if (parts.length >= 3) { floats.push(...parts); return }
          }
          if (val instanceof Uint8Array) { pushFloats(pxFloats(val)); return }
          if (isPxmlNode(val)) {
            // If this node itself is a vector/blob value, extract it.
            const vf = pxFloats(val)
            if (vf && vf.length > 0 && val.children.length === 0) { pushFloats(vf); return }
            if (typeof val.value === "string") collect(val.value)
            if (val.value instanceof Uint8Array) pushFloats(pxFloats(val.value))
            else if (Array.isArray(val.value)) collect(val.value)
            else if (typeof val.value === "number") floats.push(val.value)
            for (const [, cv] of val.children) collect(cv)
            return
          }
        }
        collect(trRaw)
        if (floats.length === 16) transform = floats
        else if (floats.length === 12) {
          // BigWorld visual node transform: row-vector 3x3 rotation (9 floats)
          // followed by translation (3 floats). Convert to a column-vector 4x4
          // matrix (row-major argument order expected by THREE.Matrix4.set):
          // transpose the 3x3 and place translation in the last column.
          transform = [
            floats[0], floats[3], floats[6], floats[9],
            floats[1], floats[4], floats[7], floats[10],
            floats[2], floats[5], floats[8], floats[11],
            0, 0, 0, 1,
          ]
        }
      }
      if (identifier) nodes.push({ identifier, transform, parent: parentName })
      walkNodes(v, identifier || parentName)
    }
  }
  walkNodes(root)
  // Fallback if nested walk found nothing (flat visuals)
  if (nodes.length === 0) {
    const nodeNodes = pxFindNodes(root, "node")
    for (const n of nodeNodes) {
      const identifier = pxOpaqueKey(pxChild(n, "identifier")) ?? pxOpaqueKey(n.value) ?? ""
      if (!identifier) continue
      nodes.push({ identifier })
    }
  }

  if (geometries.length === 0) warnings.push("В .visual не найдено renderSet/geometry.")
  return { geometries, nodes, primitivesLod, warnings }
}

async function loadTexture(
  originalPath: string,
  assetDir: string,
  cache: Map<string, LoadedTexture | null>,
  triedMissing: Map<string, string[]>,
): Promise<LoadedTexture | null> {
  const key = normPath(originalPath).toLowerCase()
  if (cache.has(key)) return cache.get(key) ?? null
  const candidates = textureCandidates(originalPath, assetDir)
  const res = await tryReadCandidates(candidates)
  if (!res) {
    cache.set(key, null)
    triedMissing.set(key, candidates.slice(0, 4))
    return null
  }
  try {
    const decoded = decodeDds(res.bytes)
    const rgba = decoded.rgba
    let hasAlpha = false
    for (let i = 3; i < rgba.length; i += 4) {
      if (rgba[i] < 250) { hasAlpha = true; break }
    }
    const texture: LoadedTexture = {
      originalPath,
      resolvedPath: normPath(res.resolvedPath),
      sourceArchive: res.sourceArchive,
      width: decoded.width,
      height: decoded.height,
      rgba,
      hasAlpha,
    }
    cache.set(key, texture)
    return texture
  } catch (e) {
    cache.set(key, null)
    triedMissing.set(key, [`ошибка DDS: ${e instanceof Error ? e.message : String(e)}`])
    return null
  }
}

type ModelAnimationEntry = { name: string; frameRate: number; nodes: string }

function parseModelAnimationEntries(bytes: Uint8Array): ModelAnimationEntry[] {
  const out: ModelAnimationEntry[] = []
  try {
    const root = parsePxml(bytes)
    for (const [k, v] of root.children) {
      if (k !== "animation" || !isPxmlNode(v)) continue
      const name = pxString(pxChild(v, "name"))?.trim() ?? ""
      const nodes = pxString(pxChild(v, "nodes"))?.trim() ?? ""
      const fr = pxFloats(pxChild(v, "frameRate"))?.[0]
      const frameRate = fr && Number.isFinite(fr) && fr > 0 ? fr : 30
      out.push({ name, frameRate, nodes })
    }
  } catch {
    // Not PXML / optional metadata.
  }
  return out
}

async function discoverAnimations(modelInnerPath: string): Promise<string[]> {
  const out: string[] = []
  const seen = new Set<string>()
  const add = (p: string) => {
    const n = normPath(p)
    const k = n.toLowerCase()
    if (!n || seen.has(k)) return
    seen.add(k)
    out.push(n)
  }

  const baseDir = dirname(modelInnerPath)
  const dirs = [baseDir, `${baseDir}/ani`, `${baseDir}/animation`, `${baseDir}/animations`]
  const parts = baseDir.split("/").filter(Boolean)
  if (parts.length > 1) {
    dirs.push(parts.slice(0, -1).join("/") + "/ani")
    dirs.push(parts.slice(0, -1).join("/") + "/animation")
  }

  for (const dir of dirs) {
    if (!dir) continue
    try {
      const entries = await listDir(dir)
      for (const e of entries) {
        if (e.is_dir) continue
        const n = e.name.toLowerCase()
        if (n.endsWith(".animation")) add(`${dir}/${e.name}`)
      }
    } catch {
      // dir may not exist
    }
  }

  out.sort((a, b) => a.localeCompare(b))
  return out
}

export async function loadModelPreview(input: LoadModelInput): Promise<LoadedModel> {
  const { innerPath, fileName, bytes } = input
  const progress = input.onProgress ?? (() => undefined)
  const warnings: string[] = []
  const inner = normPath(innerPath)
  const lowerInner = inner.toLowerCase()
  const lowerName = fileName.toLowerCase()

  let primitivesBytes: Uint8Array | null = null
  let primitivesPathResolved: string | undefined
  let visualBytes: Uint8Array | null = null
  let visualPathResolved: string | undefined
  let modelPath: string | undefined
  let modelBytes: Uint8Array | undefined
  let visualBasePath: string | undefined
  let primitivesLookupBase: string | undefined

  if (lowerName.endsWith(".primitives") || lowerInner.endsWith(".primitives")) {
    primitivesBytes = bytes
    primitivesPathResolved = inner
    const base = stripKnownExt(inner, ".primitives")
    primitivesLookupBase = base
    progress("Чтение .visual...")
    const vis = await tryReadCandidates(withResourceCandidates(base, [".visual", ".static.visual"]))
    if (vis) {
      visualBytes = vis.bytes
      visualPathResolved = normPath(vis.resolvedPath)
      visualBasePath = stripVisualExt(visualPathResolved)
    }
  } else if (lowerName.endsWith(".visual") || lowerInner.endsWith(".visual")) {
    visualBytes = bytes
    visualPathResolved = inner
    visualBasePath = stripVisualExt(inner)
    const pres = await tryReadCandidates(withResourceCandidates(visualBasePath, [".primitives"]))
    if (pres) {
      primitivesBytes = pres.bytes
      primitivesPathResolved = normPath(pres.resolvedPath)
      primitivesLookupBase = stripKnownExt(primitivesPathResolved, ".primitives")
    }
  } else if (lowerName.endsWith(".model") || lowerInner.endsWith(".model")) {
    modelPath = inner
    modelBytes = bytes
    const visualRef = parseVisualReference(bytes)
    const modelBase = stripKnownExt(inner, ".model")
    progress("Поиск .visual и .primitives...")
    const visualCandidates: string[] = []
    const addAll = (target: string[], list: string[]) => {
      for (const p of list) if (!target.includes(p)) target.push(p)
    }
    if (visualRef) {
      const vref = normPath(visualRef).replace(/\.visual$/i, "")
      addAll(visualCandidates, withResourceCandidates(vref, [".visual", ".static.visual"]))
    }
    addAll(visualCandidates, withResourceCandidates(modelBase, [".visual", ".static.visual"]))
    const vis = await tryReadCandidates(visualCandidates)
    if (vis) {
      visualBytes = vis.bytes
      visualPathResolved = normPath(vis.resolvedPath)
      visualBasePath = stripVisualExt(visualPathResolved)
    }

    const primCandidates: string[] = []
    if (visualBasePath) addAll(primCandidates, withResourceCandidates(visualBasePath, [".primitives"]))
    if (visualRef) {
      const vref = normPath(visualRef).replace(/\.visual$/i, "")
      addAll(primCandidates, withResourceCandidates(vref, [".primitives"]))
    }
    addAll(primCandidates, withResourceCandidates(modelBase, [".primitives"]))
    const pres = await tryReadCandidates(primCandidates)
    if (pres) {
      primitivesBytes = pres.bytes
      primitivesPathResolved = normPath(pres.resolvedPath)
      primitivesLookupBase = stripKnownExt(primitivesPathResolved, ".primitives")
    }
  } else {
    warnings.push(`Формат ${fileName} не поддерживается напрямую — пробуем связанные .visual/.primitives.`)
    const base = stripExt(inner)
    progress("Поиск связанных ресурсов...")
    const vis = await tryReadCandidates(withResourceCandidates(base, [".visual", ".static.visual"]))
    if (vis) {
      visualBytes = vis.bytes
      visualPathResolved = normPath(vis.resolvedPath)
      visualBasePath = stripVisualExt(visualPathResolved)
    }
    const primBase = visualBasePath ?? base
    const pres = await tryReadCandidates(withResourceCandidates(primBase, [".primitives"]))
    if (pres) {
      primitivesBytes = pres.bytes
      primitivesPathResolved = normPath(pres.resolvedPath)
      primitivesLookupBase = stripKnownExt(primitivesPathResolved, ".primitives")
    }
  }

  if (!primitivesBytes) {
    throw new Error(
      `Не удалось найти .primitives для ${inner}. ` +
      `Проверьте, что подключена папка res и нужный файл существует в VFS.`,
    )
  }

  progress("Чтение геометрии...")
  const primRes = parsePrimitives(primitivesBytes)
  warnings.push(...primRes.warnings)

  let visual: VisualInfo = { geometries: [], nodes: [], warnings: [] }
  if (visualBytes) {
    visual = parseVisualBytes(visualBytes)
    warnings.push(...visual.warnings)
  } else {
    warnings.push(`Связанный .visual не найден для ${inner} — используется материал по умолчанию.`)
  }

  const assetDir = dirname(primitivesPathResolved ?? primitivesLookupBase ?? inner)
  const visualByBase = new Map<string, VisualGeometry>()
  for (const g of visual.geometries) {
    const key = g.base.toLowerCase()
    if (g.base && !visualByBase.has(key)) visualByBase.set(key, g)
  }

  type RawMeshPlan = {
    mesh: PrimitiveMesh
    geometry?: VisualGeometry
    nodeNames?: string[]
    materialIndices: number[]
    renderGroups: RenderMeshGroup[]
  }
  const rawMaterials: VisualMaterial[] = []
  const plans: RawMeshPlan[] = []

  for (let mi = 0; mi < primRes.meshes.length; mi++) {
    const mesh = primRes.meshes[mi]
    let geom = visualByBase.get(mesh.name.toLowerCase())
    if (!geom && primRes.meshes.length === 1 && visual.geometries.length === 1) geom = visual.geometries[0]
    let mats = geom?.materials.length ? geom.materials.slice() : [defaultVisualMaterial()]

    let splitGroups = false
    if (geom && mats.length > 1 && mesh.groups.length === mats.length) {
      splitGroups = mesh.groups.every((g) => {
        const start = Math.min(mesh.indices.length, Math.max(0, g.indexStart))
        const count = Math.min(g.triangleCount * 3, mesh.indices.length - start)
        return count > 0
      })
    }
    if (!splitGroups && mats.length > 1) mats = [mats[0]]

    const materialIndices = mats.map((m) => {
      const idx = rawMaterials.length
      rawMaterials.push(m)
      return idx
    })

    let renderGroups: RenderMeshGroup[]
    if (splitGroups && geom) {
      renderGroups = mesh.groups.map((g, gi) => {
        const start = Math.min(mesh.indices.length, Math.max(0, g.indexStart))
        let count = Math.min(g.triangleCount * 3, mesh.indices.length - start)
        count -= count % 3
        return { start, count, materialIndex: materialIndices[gi] }
      }).filter((g) => g.count > 0)
    } else {
      renderGroups = [{ start: 0, count: mesh.indices.length, materialIndex: materialIndices[0] }]
    }
    plans.push({ mesh, geometry: geom, nodeNames: geom?.nodeNames, materialIndices, renderGroups })
  }

  // Resolve effect defaults (.11.fxm) and material render states.
  const fxList: string[] = []
  const fxSeen = new Set<string>()
  for (const m of rawMaterials) {
    const key = normPath(m.fx).toLowerCase()
    if (key && !fxSeen.has(key)) {
      fxSeen.add(key)
      fxList.push(m.fx)
    }
  }
  if (fxList.length > 0) progress("Чтение параметров эффектов...")
  const fxmDefaultsByFx = new Map<string, FxmDefaults | null>()
  await Promise.all(fxList.map(async (fx) => {
    fxmDefaultsByFx.set(normPath(fx).toLowerCase(), await loadFxmDefaults(fx))
  }))
  for (const m of rawMaterials) {
    resolveMaterialRenderStates(m, fxmDefaultsByFx.get(normPath(m.fx).toLowerCase()) ?? null)
  }

  // Collect unique diffuse textures before loading, so progress can show X/Y.
  const diffusePathByKey = new Map<string, string>()
  for (const m of rawMaterials) {
    if (!m.diffuseTexture) continue
    const key = normPath(m.diffuseTexture).toLowerCase()
    if (!diffusePathByKey.has(key)) diffusePathByKey.set(key, m.diffuseTexture)
  }
  const textureCache = new Map<string, LoadedTexture | null>()
  const missingTextures = new Map<string, string[]>()
  const diffuseEntries = Array.from(diffusePathByKey.entries())
  for (let i = 0; i < diffuseEntries.length; i++) {
    progress(`Загрузка текстур: ${i + 1}/${diffuseEntries.length}`)
    await loadTexture(diffuseEntries[i][1], assetDir, textureCache, missingTextures)
  }
  // Yield briefly so the progress text can paint before heavy geometry/scene setup.
  await new Promise<void>((resolve) => setTimeout(resolve, 0))

  const materials: LoadedMaterial[] = rawMaterials.map((m, i) => {
    const diffuse = m.diffuseTexture ? textureCache.get(normPath(m.diffuseTexture).toLowerCase()) ?? undefined : undefined
    const palette = PALETTE[i % PALETTE.length]
    const color: [number, number, number] = m.baseColor ?? palette
    return {
      id: i,
      identifier: m.identifier,
      fx: m.fx,
      diffuseTexture: m.diffuseTexture,
      normalTexture: m.normalTexture,
      diffuse: diffuse ?? undefined,
      color,
      doubleSided: m.doubleSided,
      alphaTest: m.alphaTest,
      alphaReference: m.alphaReference,
      alphaBlend: m.alphaBlend,
      colorMode: m.colorMode,
      srcBlend: m.srcBlend,
      destBlend: m.destBlend,
      depthWrite: m.depthWrite,
    }
  })

  for (const [key, candidates] of missingTextures) {
    const original = diffusePathByKey.get(key) ?? key
    const hint = candidates.length === 1 && candidates[0].startsWith("ошибка DDS")
      ? candidates[0]
      : `пробованы пути: ${candidates.join(", ")}`
    warnings.push(`Текстура не найдена: ${original} (${hint})`)
  }

  const meshes: LoadedMesh[] = plans.map((p) => ({
    name: p.mesh.name,
    vtype: p.mesh.vtype,
    positions: p.mesh.positions,
    normals: p.mesh.normals,
    uvs: p.mesh.uvs,
    boneIndices: p.mesh.boneIndices,
    boneWeights: p.mesh.boneWeights,
    nodeNames: p.nodeNames,
    indices: p.mesh.indices,
    groups: p.renderGroups,
    vertexCount: p.mesh.vertexCount,
    triangleCount: p.mesh.triangleCount,
    min: p.mesh.min,
    max: p.mesh.max,
  }))

  const stats = {
    meshes: meshes.length,
    triangles: meshes.reduce((s, m) => s + m.triangleCount, 0),
    vertices: meshes.reduce((s, m) => s + m.vertexCount, 0),
    materials: materials.length,
    texturesLoaded: new Set(materials.map((m) => m.diffuse?.resolvedPath).filter(Boolean)).size,
    texturesMissing: missingTextures.size,
  }

  const animations: string[] = []
  const animationFrameRates: Record<string, number> = {}
  const animationSeen = new Set<string>()
  const addAnimation = (p: string, frameRate: number) => {
    const n = normPath(p)
    const key = n.toLowerCase()
    if (!n) return
    animationFrameRates[key] = frameRate
    if (animationSeen.has(key)) return
    animationSeen.add(key)
    animations.push(n)
  }
  try {
    const discovered = await discoverAnimations(modelPath ?? visualPathResolved ?? inner)
    for (const p of discovered) addAnimation(p, 30)
  } catch {
    // optional
  }
  const modelAnimEntries = modelBytes ? parseModelAnimationEntries(modelBytes) : []
  for (const entry of modelAnimEntries) {
    // Match discovered files by animation name (basename without extension).
    const entryName = (entry.name || basename(entry.nodes || "").replace(/\.animation$/i, "")).toLowerCase()
    let matched = false
    for (const p of animations) {
      const pName = basename(p).replace(/\.animation$/i, "").toLowerCase()
      if (entryName && pName === entryName) {
        animationFrameRates[p.toLowerCase()] = entry.frameRate
        matched = true
      }
    }
    if (matched || !entry.nodes) continue
    // Model references an animation; normalize package prefix (char/22105/... -> 22105/...).
    const base = entry.nodes.replace(/\.animation$/i, "")
    const candidate = withResourceCandidates(base, [".animation"])[0] ?? `${base}.animation`
    addAnimation(candidate, entry.frameRate)
  }
  animations.sort((a, b) => a.localeCompare(b))

  return {
    name: fileName,
    primitivesPath: primitivesPathResolved ?? inner,
    visualPath: visualPathResolved,
    modelPath,
    animations,
    animationFrameRates,
    nodes: visual.nodes.map((n) => ({ identifier: n.identifier, parent: n.parent, transform: n.transform })),
    meshes,
    materials,
    warnings: Array.from(new Set(warnings)),
    stats,
  }
}


export async function loadAnimationByPath(animPath: string, frameRate = 30): Promise<{ path: string; anim: AnimationFile; sourceArchive: string }> {
  const res = await readFileResolved(animPath)
  if (!res) throw new Error(`Animation not found: ${animPath}`)
  const anim = parseAnimation(res.bytes, frameRate)
  return { path: res.resolvedPath ?? animPath, anim, sourceArchive: res.sourceArchive }
}

