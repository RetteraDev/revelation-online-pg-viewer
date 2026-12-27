// BigWorld .primitives container reader (bind-pose meshes).
// Layout mirrored from tools/view_model_dx11.py (load_primitives).

export type PrimitiveGroupInfo = {
  indexStart: number
  triangleCount: number
  vertexStart: number
  vertexCount: number
}

export type PrimitiveMesh = {
  name: string
  vtype: string
  positions: Float32Array
  normals: Float32Array
  uvs: Float32Array
  boneIndices?: Uint16Array // 3 per vertex
  boneWeights?: Float32Array // 3 per vertex
  indices: Uint32Array
  groups: PrimitiveGroupInfo[]
  vertexCount: number
  triangleCount: number
  min: [number, number, number]
  max: [number, number, number]
}

export type PrimitiveParseResult = {
  meshes: PrimitiveMesh[]
  warnings: string[]
}

const PRIMITIVES_MAGIC = 0x42a14e65 // bytes 65 4E A1 42

type Section = { name: string; offset: number; length: number }

function readFixedString(bytes: Uint8Array, start: number, length: number): string {
  const end = Math.min(bytes.length, start + length)
  let out = ""
  for (let i = start; i < end; i++) {
    const c = bytes[i]
    if (c === 0) break
    out += String.fromCharCode(c)
  }
  return out
}

function parseSections(bytes: Uint8Array, view: DataView): Section[] {
  if (bytes.length < 8) throw new Error("Primitives: файл слишком маленький")
  const magic = view.getUint32(0, true)
  if (magic !== PRIMITIVES_MAGIC) {
    throw new Error(`Primitives: неверная сигнатура (0x${magic.toString(16)})`)
  }
  const tableLen = view.getUint32(bytes.length - 4, true)
  let pos = bytes.length - 4 - tableLen
  if (pos < 4 || pos > bytes.length - 4) throw new Error("Primitives: некорректная таблица секций")
  let sectionOffset = 4
  let remaining = tableLen
  const sections: Section[] = []
  let guard = 0
  while (remaining > 0 && pos + 24 <= bytes.length - 4 && guard++ < 100000) {
    const sectionLen = view.getUint32(pos, true)
    pos += 4
    pos += 16
    const nameLen = view.getUint32(pos, true)
    pos += 4
    if (pos + nameLen > bytes.length - 4) break
    const name = readFixedString(bytes, pos, nameLen)
    pos += nameLen
    sections.push({ name, offset: sectionOffset, length: sectionLen })
    sectionOffset += sectionLen
    if (sectionLen % 4 !== 0) sectionOffset += 4 - (sectionLen % 4)
    remaining -= 24 + nameLen
    if (nameLen % 4 !== 0) {
      const pad = 4 - (nameLen % 4)
      pos += pad
      remaining -= pad
    }
  }
  return sections
}

function unpack1010102Snorm(v: number): [number, number, number] {
  const s = v | 0
  const x = ((s << 21) >> 21) / 1023
  const y = ((s << 10) >> 21) / 1023
  const z = (s >> 22) / 511
  return [x, y, z]
}

function p2fNew(n: number): number {
  return n > 0x7f ? -((n & 0x7f) / 127) : ((n ^ 0x7f) / 127)
}

function p2fOld(n: number, a: number): number {
  return n > a ? -((((n & a) ^ a) + 1) / a) : n / a
}

function unpackPackedNormalOld(packed: number): [number, number, number] {
  const pkz = (packed >>> 22) & 0x3ff
  const pky = (packed >>> 11) & 0x7ff
  const pkx = packed & 0x7ff
  return [p2fOld(pkx, 0x3ff), p2fOld(pky, 0x3ff), p2fOld(pkz, 0x1ff)]
}

function unpackPackedNormalNew(packed: number): [number, number, number] {
  const pkz = ((packed >>> 16) & 0xff) ^ 0xff
  const pky = ((packed >>> 8) & 0xff) ^ 0xff
  const pkx = (packed & 0xff) ^ 0xff
  return [p2fNew(pkx), p2fNew(pky), p2fNew(pkz)]
}

function parseVertexSection(
  bytes: Uint8Array,
  view: DataView,
  sec: Section,
  warnings: string[],
): Omit<PrimitiveMesh, "name" | "indices" | "groups" | "triangleCount"> {
  const end = sec.offset + sec.length
  if (sec.offset < 0 || end > bytes.length || sec.length < 68) {
    throw new Error("Primitives: некорректная секция вершин")
  }
  let p = sec.offset
  let typeName = readFixedString(bytes, p, 64)
  p += 64
  let count = view.getUint32(p, true)
  p += 4
  if (typeName.startsWith("BPVT")) {
    if (p + 68 > end) throw new Error("Primitives: обрезанный BPVT-заголовок")
    typeName = readFixedString(bytes, p, 64)
    p += 64
    count = view.getUint32(p, true)
    p += 4
  }
  if (count === 857716563 || count > 50_000_000) {
    throw new Error(`Primitives: некорректное число вершин (${count})`)
  }
  const dataLen = end - p
  if (count === 0) {
    return {
      vtype: typeName,
      positions: new Float32Array(0),
      normals: new Float32Array(0),
      uvs: new Float32Array(0),
      vertexCount: 0,
      min: [0, 0, 0],
      max: [0, 0, 0],
    }
  }
  const stride = Math.floor(dataLen / count)
  const ty = typeName.toLowerCase()
  const isPlain = ty === "xyznuv" || ty === "set3/xyznuv"
  const isPacked1010102 = ty === "xyznuvtb" || ty === "set3/xyznuvtb"
  const isNewPacked = ty === "set3/xyznuvtbpc" || ty === "set3/xyznuvpc" || ty === "set3/xyznuviiiwwtbpc"
  const looksSupported = ty.startsWith("xyznuv") || ty.startsWith("set3/xyznuv")
  if (!looksSupported) {
    warnings.push(`Формат вершин ${typeName} не проверен — показано приблизительное чтение.`)
  }

  const normalOffset = 12
  const uvOffset = isPlain ? 24 : 16
  const minStride = isPlain ? 32 : 24
  let safeStride = stride
  if (safeStride < minStride) {
    // Some sections are BPVT/wrapped; fall back to the known minimum layout.
    safeStride = minStride
    warnings.push(`Странный размер вершины ${stride} для ${typeName}; используется ${safeStride}.`)
  }

  const positions = new Float32Array(count * 3)
  const normals = new Float32Array(count * 3)
  const uvs = new Float32Array(count * 2)
  const isSkinned = ty.includes("iiiww") || ty.includes("nuvi")
  let boneIndices: Uint16Array | undefined
  let boneWeights: Float32Array | undefined
  if (isSkinned) {
    boneIndices = new Uint16Array(count * 3)
    boneWeights = new Float32Array(count * 3)
  }
  let minX = Infinity
  let minY = Infinity
  let minZ = Infinity
  let maxX = -Infinity
  let maxY = -Infinity
  let maxZ = -Infinity

  let iiiww32Variant = { ii: [24,25,26], ww: [27,28] } // default for 29/32B
  if (ty === "xyznuviiiww" && (safeStride === 32 || safeStride === 29)) {
    const variants = [
      { ii: [24,25,26], ww: [27,28] }, // 3 indices + 2 weights (w2 implicit)
      { ii: [24,25,26], ww: [27,28,29] },
      { ii: [26,27,28], ww: [24,25] },
      { ii: [24,26,28], ww: [25,27] },
    ]
    outer: for (const v of variants) {
      for (let k = 0; k < Math.min(count, 400); k++) {
        const o2 = p + k * safeStride
        const a = bytes[o2+v.ii[0]] ?? 0, b = bytes[o2+v.ii[1]] ?? 0, c = bytes[o2+v.ii[2]] ?? 0
        if ((a|b|c) !== 0) { iiiww32Variant = v as any; break outer }
      }
    }
  }

  for (let i = 0; i < count; i++) {
    const o = p + i * safeStride
    const x = view.getFloat32(o, true)
    const y = view.getFloat32(o + 4, true)
    const z = view.getFloat32(o + 8, true)
    positions[i * 3] = x
    positions[i * 3 + 1] = y
    positions[i * 3 + 2] = z
    if (x < minX) minX = x
    if (y < minY) minY = y
    if (z < minZ) minZ = z
    if (x > maxX) maxX = x
    if (y > maxY) maxY = y
    if (z > maxZ) maxZ = z

    if (isPlain) {
      normals[i * 3] = view.getFloat32(o + normalOffset, true)
      normals[i * 3 + 1] = view.getFloat32(o + normalOffset + 4, true)
      normals[i * 3 + 2] = view.getFloat32(o + normalOffset + 8, true)
    } else if (o + normalOffset + 4 <= end) {
      const packed = view.getUint32(o + normalOffset, true)
      const n = isPacked1010102
        ? unpack1010102Snorm(packed)
        : isNewPacked
          ? unpackPackedNormalNew(packed)
          : unpackPackedNormalOld(packed)
      normals[i * 3] = n[0]
      normals[i * 3 + 1] = n[1]
      normals[i * 3 + 2] = n[2]
    }

    if (o + uvOffset + 8 <= end) {
      uvs[i * 2] = view.getFloat32(o + uvOffset, true)
      uvs[i * 2 + 1] = view.getFloat32(o + uvOffset + 4, true)
    }

    if (isSkinned && boneIndices && boneWeights) {
      // Best-effort layouts. Real layouts vary by format/packing; this is MVP.
      let i0 = 0, i1 = 0, i2 = 0, w0 = 1, w1 = 0, w2 = 0
      if (ty.includes("iiiww") && safeStride >= 68) {
        // 68B source (xyznuviiiwwtb / ...tb): indices at 32,33,34 divided by 3; weights at 37,38
        i0 = ((bytes[o + 32] ?? 0) / 3) | 0
        i1 = ((bytes[o + 33] ?? 0) / 3) | 0
        i2 = ((bytes[o + 34] ?? 0) / 3) | 0
        w1 = (bytes[o + 37] ?? 0) / 255
        w0 = (bytes[o + 38] ?? 0) / 255
        w2 = Math.max(0, 1 - w0 - w1)
      } else if (ty === "xyznuviiiww" && (safeStride === 32 || safeStride === 29)) {
        const picked = iiiww32Variant
        i0 = bytes[o + picked.ii[0]] ?? 0
        i1 = bytes[o + picked.ii[1]] ?? 0
        i2 = bytes[o + picked.ii[2]] ?? 0
        if (picked.ww.length === 2) {
          w0 = (bytes[o + picked.ww[0]] ?? 0) / 255
          w1 = (bytes[o + picked.ww[1]] ?? 0) / 255
          w2 = Math.max(0, 1 - w0 - w1)
        } else {
          w0 = (bytes[o + picked.ww[0]] ?? 0) / 255
          w1 = (bytes[o + picked.ww[1]] ?? 0) / 255
          w2 = (bytes[o + picked.ww[2]] ?? 0) / 255
          const ws = w0 + w1 + w2
          if (ws > 0.001) { w0 /= ws; w1 /= ws; w2 /= ws; } else { w0 = 1; w1 = 0; w2 = 0; }
        }
        if (i0 % 3 === 0 && i1 % 3 === 0 && i2 % 3 === 0 && (i0|i1|i2) !== 0) { i0/=3; i1/=3; i2/=3; }
      } else if (ty.includes("xyznuv2") && ty.includes("iiiww") && safeStride >= 45) {
        // Two-UV skinned format (45B): pos(12)+packedNormal(4)+uv(8)+uv2(8)
        // + i0,i1,i2(3)+w0,w1(2)+tb(8). Indices are stored as boneIndex*3.
        i0 = bytes[o + 32] ?? 0
        i1 = bytes[o + 33] ?? 0
        i2 = bytes[o + 34] ?? 0
        if (i0 % 3 === 0 && i1 % 3 === 0 && i2 % 3 === 0 && (i0 | i1 | i2) !== 0) { i0 /= 3; i1 /= 3; i2 /= 3; }
        const bw0 = (bytes[o + 35] ?? 0) / 255
        const bw1 = (bytes[o + 36] ?? 0) / 255
        w0 = bw0
        w1 = bw1
        w2 = Math.max(0, 1 - bw0 - bw1)
      } else if (ty.includes("xyznuviiiwwtb") && safeStride === 37) {
        // BW skinned format (37B): pos(12)+packedNormal(4)+uv(8)+i0,i1,i2,w1,w2 + tb(8)
        // In this game's files indices are stored as boneIndex*3 (same convention seen in 68B path).
        i0 = bytes[o + 24] ?? 0
        i1 = bytes[o + 25] ?? 0
        i2 = bytes[o + 26] ?? 0
        if (i0 % 3 === 0 && i1 % 3 === 0 && i2 % 3 === 0 && (i0 | i1 | i2) !== 0) { i0 /= 3; i1 /= 3; i2 /= 3; }
        const bw0 = (bytes[o + 27] ?? 0) / 255
        const bw1 = (bytes[o + 28] ?? 0) / 255
        w0 = bw0
        w1 = bw1
        w2 = Math.max(0, 1 - bw0 - bw1)
      } else if (ty.includes("iiiww") && safeStride >= 40) {
        // Common 40B packed skinned layout guess.
        const base = safeStride - 8
        i0 = bytes[o + base] ?? 0
        i1 = bytes[o + base + 1] ?? 0
        i2 = bytes[o + base + 2] ?? 0
        w1 = (bytes[o + base + 5] ?? 0) / 255
        w0 = (bytes[o + base + 6] ?? 0) / 255
        w2 = Math.max(0, 1 - w0 - w1)
      } else if (ty.endsWith("nuvi") || ty.includes("xyznuvitb")) {
        const idxOff = 32
        if (o + idxOff + 4 <= end) {
          const raw = view.getUint32(o + idxOff, true)
          i0 = raw & 0xff; i1 = 0; i2 = 0; w0 = 1; w1 = 0; w2 = 0
        }
      }
      boneIndices[i * 3] = i0
      boneIndices[i * 3 + 1] = i1
      boneIndices[i * 3 + 2] = i2
      boneWeights[i * 3] = w0
      boneWeights[i * 3 + 1] = w1
      boneWeights[i * 3 + 2] = w2
    }
  }

  if (!Number.isFinite(minX)) {
    minX = minY = minZ = 0
    maxX = maxY = maxZ = 0
  }

  return {
    vtype: `${typeName}#${safeStride}`,
    positions,
    normals,
    uvs,
    boneIndices,
    boneWeights,
    vertexCount: count,
    min: [minX, minY, minZ],
    max: [maxX, maxY, maxZ],
  }
}

function parseIndexSection(
  bytes: Uint8Array,
  view: DataView,
  sec: Section,
  vertexCount: number,
  warnings: string[],
): { indices: Uint32Array; groups: PrimitiveGroupInfo[] } {
  const end = sec.offset + sec.length
  if (sec.offset < 0 || end > bytes.length || sec.length < 72) {
    throw new Error("Primitives: некорректная секция индексов")
  }
  let p = sec.offset
  const typeName = readFixedString(bytes, p, 64).toLowerCase()
  p += 64
  const rawCount = view.getUint32(p, true)
  p += 4
  const groupCount = view.getUint32(p, true)
  p += 4
  const is32 = typeName === "list32"
  const indexStride = is32 ? 4 : 2
  const available = Math.max(0, Math.floor((end - p) / indexStride))
  let count = Math.min(rawCount, available)
  if (count !== rawCount) {
    warnings.push(`Секция индексов обрезана: ожидалось ${rawCount}, доступно ${available}.`)
  }
  count -= count % 3
  const indices = new Uint32Array(count)
  for (let i = 0; i < count; i++) {
    const idx = is32 ? view.getUint32(p + i * 4, true) : view.getUint16(p + i * 2, true)
    indices[i] = idx < vertexCount ? idx : 0
  }
  const groups: PrimitiveGroupInfo[] = []
  const groupOffset = p + rawCount * indexStride
  for (let g = 0; g < groupCount; g++) {
    const go = groupOffset + g * 16
    if (go + 16 > end) break
    groups.push({
      indexStart: view.getUint32(go, true),
      triangleCount: view.getUint32(go + 4, true),
      vertexStart: view.getUint32(go + 8, true),
      vertexCount: view.getUint32(go + 12, true),
    })
  }
  return { indices, groups }
}

export function parsePrimitives(bytes: Uint8Array): PrimitiveParseResult {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const sections = parseSections(bytes, view)
  const warnings: string[] = []
  const vertexSections = new Map<string, Section>()
  const indexSections = new Map<string, Section>()

  for (const sec of sections) {
    if (sec.name.endsWith(".vertices")) {
      vertexSections.set(sec.name.slice(0, -".vertices".length), sec)
    } else if (sec.name === "vertices") {
      vertexSections.set("", sec)
    }
    if (sec.name.endsWith(".indices")) {
      indexSections.set(sec.name.slice(0, -".indices".length), sec)
    } else if (sec.name === "indices") {
      indexSections.set("", sec)
    }
  }

  const bases = Array.from(vertexSections.keys())
    .filter((b) => indexSections.has(b))
    .sort()

  const meshes: PrimitiveMesh[] = []
  for (const base of bases) {
    const vs = vertexSections.get(base)!
    const is = indexSections.get(base)!
    try {
      const v = parseVertexSection(bytes, view, vs, warnings)
      const idx = parseIndexSection(bytes, view, is, v.vertexCount, warnings)
      if (idx.indices.length === 0 || v.vertexCount === 0) {
        warnings.push(`Меш ${base || "(без имени)"} пуст и пропущен.`)
        continue
      }
      meshes.push({
        name: base,
        vtype: v.vtype,
        positions: v.positions,
        normals: v.normals,
        uvs: v.uvs,
        boneIndices: v.boneIndices,
        boneWeights: v.boneWeights,
        indices: idx.indices,
        groups: idx.groups,
        vertexCount: v.vertexCount,
        triangleCount: Math.floor(idx.indices.length / 3),
        min: v.min,
        max: v.max,
      })
    } catch (e) {
      warnings.push(`Не удалось прочитать меш ${base || "(без имени)"}: ${e instanceof Error ? e.message : String(e)}`)
    }
  }
  if (meshes.length === 0) {
    const names = sections.map((s) => s.name).slice(0, 8).join(", ")
    throw new Error(`В .primitives не найдено поддерживаемых мешей (секции: ${names || "нет"}).`)
  }
  return { meshes, warnings }
}
