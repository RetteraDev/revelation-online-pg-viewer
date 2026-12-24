// BigWorld/Moo .animation parser (RevOnline / tianyu_dx11)
// Format confirmed via IDA (sub_1403C91F0) + sample showaction.animation.

export type AnimKeyVec3 = { t: number; x: number; y: number; z: number }
export type AnimKeyQuat = { t: number; x: number; y: number; z: number; w: number }
export type AnimKeyPair = { t: number; v: number }

export type InterpolatedChannel = {
  kind: "interpolated"
  typeId: number
  name: string
  scales: AnimKeyVec3[]
  positions: AnimKeyVec3[]
  rotations: AnimKeyQuat[]
  pairs: AnimKeyPair[] // +120, used by some variants (2004/2005)
}

export type RawChannel = {
  kind: "raw"
  typeId: number
  name: string
  payloadOffset: number
  payloadEnd: number
}

export type AnimationChannel = InterpolatedChannel | RawChannel

export type AnimationFile = {
  /** Clip length in frames stored in the binary header (IDA: ModelAnimation+52; seconds = frameCount / frameRate). */
  frameCount: number
  /** Playback fps, taken from the .model XML <animation frameRate="..."> (default 30). */
  frameRate: number
  name: string
  name2: string
  channels: AnimationChannel[]
  motionCount: number
  warnings: string[]
}

class R {
  b: Uint8Array
  v: DataView
  o = 0
  constructor(b: Uint8Array) {
    this.b = b
    this.v = new DataView(b.buffer, b.byteOffset, b.byteLength)
  }
  eof() { return this.o >= this.b.length }
  left() { return this.b.length - this.o }
  u32() { if (this.o + 4 > this.b.length) throw new Error(`anim: EOF u32 @${this.o}`); const v = this.v.getUint32(this.o, true); this.o += 4; return v }
  i32() { if (this.o + 4 > this.b.length) throw new Error(`anim: EOF i32 @${this.o}`); const v = this.v.getInt32(this.o, true); this.o += 4; return v }
  f32() { if (this.o + 4 > this.b.length) throw new Error(`anim: EOF f32 @${this.o}`); const v = this.v.getFloat32(this.o, true); this.o += 4; return v }
  bytes(n: number) { if (this.o + n > this.b.length) throw new Error(`anim: EOF bytes(${n}) @${this.o}`); const s = this.b.slice(this.o, this.o + n); this.o += n; return s }
  str() { const n = this.u32(); const s = this.bytes(n); return new TextDecoder("utf-8", { fatal: false }).decode(s) }
  skip(n: number) { if (this.o + n > this.b.length) throw new Error(`anim: EOF skip(${n}) @${this.o}`); this.o += n }
}

function readVec3Keys(r: R): AnimKeyVec3[] {
  const n = r.u32()
  const out: AnimKeyVec3[] = new Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = { t: r.f32(), x: r.f32(), y: r.f32(), z: r.f32() }
  }
  return out
}

function readQuatKeys(r: R): AnimKeyQuat[] {
  const n = r.u32()
  const out: AnimKeyQuat[] = new Array(n)
  for (let i = 0; i < n; i++) {
    out[i] = { t: r.f32(), x: r.f32(), y: r.f32(), z: r.f32(), w: r.f32() }
  }
  return out
}

function readPairs(r: R): AnimKeyPair[] {
  const n = r.u32()
  const out: AnimKeyPair[] = new Array(n)
  for (let i = 0; i < n; i++) out[i] = { t: r.f32(), v: r.f32() }
  return out
}

function readF32Vec(r: R): number[] {
  const n = r.u32()
  const out: number[] = new Array(n)
  for (let i = 0; i < n; i++) out[i] = r.f32()
  return out
}

function parseInterpolated(r: R, typeId: number): InterpolatedChannel {
  // Confirmed by IDA: name string, then scale/translation/quat key vectors.
  // Derived tables (+152/+176/+200/+224) are serialized as float vectors.
  // type 2004/2005 also carry +120 pairs and +224 table.
  const name = r.str()
  const scales = readVec3Keys(r)
  const positions = readVec3Keys(r)
  const rotations = readQuatKeys(r)
  // Derived interpolation tables (present in sample as empty vectors).
  readF32Vec(r) // +152
  readF32Vec(r) // +176
  readF32Vec(r) // +200
  let pairs: AnimKeyPair[] = []
  if (typeId === 2004 || typeId === 2005) {
    // For 2004/2005 ctor sets +144=1 and uses key pairs (+120). Serialized form differs.
    // Best-effort: read pairs then an extra derived table.
    pairs = readPairs(r)
    readF32Vec(r) // +224
  }
  return { kind: "interpolated", typeId, name, scales, positions, rotations, pairs }
}

function parseType3(r: R, typeId: number): InterpolatedChannel {
  // Type 3/4 share InterpolatedAnimationChannel storage family; payload layout matches
  // the same key vectors in practice for our use-case. Kept separate for safety.
  return parseInterpolated(r, typeId)
}

export function parseAnimation(bytes: Uint8Array, frameRate = 30): AnimationFile {
  const r = new R(bytes)
  const warnings: string[] = []
  // First f32 is the clip length in frames, NOT fps. IDA sub_14046FC40:
  // ModelAnimation+52 = header value, ModelAnimation+32 (seconds) = header / XML frameRate.
  const frameCount = r.f32()
  const fps = Number.isFinite(frameRate) && frameRate > 0 ? frameRate : 30
  const name = r.str()
  const name2 = r.str()
  const channelCount = r.u32()
  const channels: AnimationChannel[] = []

  for (let i = 0; i < channelCount; i++) {
    const typeId = r.u32()
    const start = r.o
    try {
      if (typeId === 1 || typeId === 2004 || typeId === 2005) {
        channels.push(parseInterpolated(r, typeId))
      } else if (typeId === 3 || typeId === 4) {
        channels.push(parseType3(r, typeId))
      } else {
        // Unknown/unhandled type: we cannot safely consume without type-specific decoder.
        // Stop parsing channels and keep the rest as warning.
        r.o = start - 4 // rewind to typeId for diagnostics
        warnings.push(`Unsupported channel type ${typeId} at index ${i} (offset ${start - 4}); stopped channel decode.`)
        break
      }
    } catch (e) {
      warnings.push(`Channel ${i} (type ${typeId}) parse error: ${e instanceof Error ? e.message : String(e)}`)
      break
    }
  }

  // Parse TLV tail best-effort.
  let motionCount = 0
  try {
    while (r.left() >= 8) {
      const key = r.str()
      const size = r.u32()
      if (key === "MOTION") {
        const count = r.u32()
        motionCount = count
        const rest = Math.max(0, size - 4)
        r.skip(rest) // count*16B expected
      } else if (key === "END") {
        r.skip(size)
        break
      } else {
        r.skip(size)
      }
    }
  } catch (e) {
    warnings.push(`TLV parse warning: ${e instanceof Error ? e.message : String(e)}`)
  }

  return { frameCount, frameRate: fps, name, name2, channels, motionCount, warnings }
}

export type Pose = { t: [number, number, number]; q: [number, number, number, number]; s: [number, number, number] }

function lerp(a: number, b: number, t: number) { return a + (b - a) * t }

function sampleVec3(keys: AnimKeyVec3[], time: number, def: [number, number, number]): [number, number, number] {
  if (keys.length === 0) return def
  if (time <= keys[0].t) return [keys[0].x, keys[0].y, keys[0].z]
  const last = keys[keys.length - 1]
  if (time >= last.t) return [last.x, last.y, last.z]
  // linear scan is fine for MVP; channels are small.
  let lo = 0
  let hi = keys.length - 1
  while (lo + 1 < hi) {
    const mid = (lo + hi) >> 1
    if (keys[mid].t <= time) lo = mid; else hi = mid
  }
  const a = keys[lo], b = keys[hi]
  const dt = b.t - a.t
  const tt = dt > 1e-6 ? (time - a.t) / dt : 0
  return [lerp(a.x, b.x, tt), lerp(a.y, b.y, tt), lerp(a.z, b.z, tt)]
}

function quatNormalize(q: [number, number, number, number]): [number, number, number, number] {
  const l = Math.hypot(q[0], q[1], q[2], q[3]) || 1
  return [q[0] / l, q[1] / l, q[2] / l, q[3] / l]
}

function quatSlerp(a: [number, number, number, number], b: [number, number, number, number], t: number): [number, number, number, number] {
  let dot = a[0]*b[0] + a[1]*b[1] + a[2]*b[2] + a[3]*b[3]
  let bx = b[0], by = b[1], bz = b[2], bw = b[3]
  if (dot < 0) { dot = -dot; bx = -bx; by = -by; bz = -bz; bw = -bw }
  if (dot > 0.9995) {
    return quatNormalize([lerp(a[0], bx, t), lerp(a[1], by, t), lerp(a[2], bz, t), lerp(a[3], bw, t)])
  }
  const theta0 = Math.acos(Math.min(1, Math.max(-1, dot)))
  const theta = theta0 * t
  const s0 = Math.cos(theta) - dot * Math.sin(theta) / Math.sin(theta0)
  const s1 = Math.sin(theta) / Math.sin(theta0)
  return [a[0]*s0 + bx*s1, a[1]*s0 + by*s1, a[2]*s0 + bz*s1, a[3]*s0 + bw*s1]
}

function sampleQuat(keys: AnimKeyQuat[], time: number): [number, number, number, number] {
  if (keys.length === 0) return [0, 0, 0, 1]
  if (time <= keys[0].t) return quatNormalize([keys[0].x, keys[0].y, keys[0].z, keys[0].w])
  const last = keys[keys.length - 1]
  if (time >= last.t) return quatNormalize([last.x, last.y, last.z, last.w])
  let lo = 0, hi = keys.length - 1
  while (lo + 1 < hi) { const mid = (lo + hi) >> 1; if (keys[mid].t <= time) lo = mid; else hi = mid }
  const a = keys[lo], b = keys[hi]
  const dt = b.t - a.t
  const tt = dt > 1e-6 ? (time - a.t) / dt : 0
  return quatSlerp([a.x,a.y,a.z,a.w], [b.x,b.y,b.z,b.w], tt)
}

/** Sample an interpolated channel. `frameTime` is in animation frames (key times are frame indices). */
export function sampleInterpolatedChannel(ch: InterpolatedChannel, frameTime: number): Pose {
  return {
    s: sampleVec3(ch.scales, frameTime, [1, 1, 1]),
    t: sampleVec3(ch.positions, frameTime, [0, 0, 0]),
    q: sampleQuat(ch.rotations, frameTime),
  }
}

/** Clip duration in seconds (header frameCount / fps from .model XML). */
export function animationDuration(anim: AnimationFile): number {
  const fps = anim.frameRate > 0 ? anim.frameRate : 30
  if (Number.isFinite(anim.frameCount) && anim.frameCount > 0) return anim.frameCount / fps
  let maxT = 0
  for (const ch of anim.channels) {
    if (ch.kind !== "interpolated") continue
    const a = ch.scales[ch.scales.length - 1]?.t ?? 0
    const b = ch.positions[ch.positions.length - 1]?.t ?? 0
    const c = ch.rotations[ch.rotations.length - 1]?.t ?? 0
    maxT = Math.max(maxT, a, b, c)
  }
  return maxT / fps
}
