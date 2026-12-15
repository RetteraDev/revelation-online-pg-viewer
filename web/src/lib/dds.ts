export type DecodedDds = {
  width: number
  height: number
  rgba: Uint8ClampedArray
}

function readU32(bytes: Uint8Array, o: number): number {
  return (bytes[o] | (bytes[o + 1] << 8) | (bytes[o + 2] << 16) | (bytes[o + 3] << 24)) >>> 0
}

function decode565(c: number): [number, number, number] {
  const r = (((c >> 11) & 31) * 255) / 31
  const g = (((c >> 5) & 63) * 255) / 63
  const b = ((c & 31) * 255) / 31
  return [r, g, b]
}

function writePixel(
  out: Uint8ClampedArray,
  width: number,
  height: number,
  x: number,
  y: number,
  r: number,
  g: number,
  b: number,
  a: number,
) {
  if (x < 0 || y < 0 || x >= width || y >= height) return
  const di = (y * width + x) * 4
  out[di] = r
  out[di + 1] = g
  out[di + 2] = b
  out[di + 3] = a
}

function colorPalette4(c0: number, c1: number): {
  colors: Array<[number, number, number]>
} {
  const [r0, g0, b0] = decode565(c0)
  const [r1, g1, b1] = decode565(c1)
  return {
    colors: [
      [r0, g0, b0],
      [r1, g1, b1],
      [(2 * r0 + r1) / 3, (2 * g0 + g1) / 3, (2 * b0 + b1) / 3],
      [(r0 + 2 * r1) / 3, (g0 + 2 * g1) / 3, (b0 + 2 * b1) / 3],
    ],
  }
}

function decodeDXT1(src: Uint8Array, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  const blocksX = Math.max(1, Math.floor((width + 3) / 4))
  const blocksY = Math.max(1, Math.floor((height + 3) / 4))
  let off = 0
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (off + 8 > src.length) return out
      const c0 = src[off] | (src[off + 1] << 8)
      const c1 = src[off + 2] | (src[off + 3] << 8)
      const bits = readU32(src, off + 4)
      off += 8
      const [r0, g0, b0] = decode565(c0)
      const [r1, g1, b1] = decode565(c1)
      let colors: Array<[number, number, number, number]>
      if (c0 > c1) {
        colors = [
          [r0, g0, b0, 255],
          [r1, g1, b1, 255],
          [(2 * r0 + r1) / 3, (2 * g0 + g1) / 3, (2 * b0 + b1) / 3, 255],
          [(r0 + 2 * r1) / 3, (g0 + 2 * g1) / 3, (b0 + 2 * b1) / 3, 255],
        ]
      } else {
        colors = [
          [r0, g0, b0, 255],
          [r1, g1, b1, 255],
          [(r0 + r1) / 2, (g0 + g1) / 2, (b0 + b1) / 2, 255],
          [0, 0, 0, 0],
        ]
      }
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const code = (bits >>> (2 * (4 * py + px))) & 3
          const c = colors[code]
          writePixel(out, width, height, bx * 4 + px, by * 4 + py, c[0], c[1], c[2], c[3])
        }
      }
    }
  }
  return out
}

function decodeDXT3(src: Uint8Array, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  const blocksX = Math.max(1, Math.floor((width + 3) / 4))
  const blocksY = Math.max(1, Math.floor((height + 3) / 4))
  let off = 0
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (off + 16 > src.length) return out
      const alphaBitsLo = readU32(src, off)
      const alphaBitsHi = readU32(src, off + 4)
      const c0 = src[off + 8] | (src[off + 9] << 8)
      const c1 = src[off + 10] | (src[off + 11] << 8)
      const bits = readU32(src, off + 12)
      off += 16
      const { colors } = colorPalette4(c0, c1)
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const pi = 4 * py + px
          const c = colors[(bits >>> (2 * pi)) & 3]
          const nibble = pi < 8
            ? (alphaBitsLo >>> (4 * pi)) & 0xf
            : (alphaBitsHi >>> (4 * (pi - 8))) & 0xf
          const a = nibble * 17
          writePixel(out, width, height, bx * 4 + px, by * 4 + py, c[0], c[1], c[2], a)
        }
      }
    }
  }
  return out
}

function decodeDXT5(src: Uint8Array, width: number, height: number): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  const blocksX = Math.max(1, Math.floor((width + 3) / 4))
  const blocksY = Math.max(1, Math.floor((height + 3) / 4))
  let off = 0
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (off + 16 > src.length) return out
      const a0 = src[off]
      const a1 = src[off + 1]
      const alphas = new Array<number>(8)
      alphas[0] = a0
      alphas[1] = a1
      if (a0 > a1) {
        for (let i = 2; i < 8; i++) alphas[i] = ((8 - i) * a0 + (i - 1) * a1) / 7
      } else {
        for (let i = 2; i < 6; i++) alphas[i] = ((6 - i) * a0 + (i - 1) * a1) / 5
        alphas[6] = 0
        alphas[7] = 255
      }
      const blockStart = off
      const c0 = src[off + 8] | (src[off + 9] << 8)
      const c1 = src[off + 10] | (src[off + 11] << 8)
      const bits = readU32(src, off + 12)
      off += 16
      const { colors } = colorPalette4(c0, c1)
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const pi = 4 * py + px
          const c = colors[(bits >>> (2 * pi)) & 3]
          const alphaCode = read3Bits(src, blockStart, pi)
          const a = alphas[alphaCode]
          writePixel(out, width, height, bx * 4 + px, by * 4 + py, c[0], c[1], c[2], a)
        }
      }
    }
  }
  return out
}

function read3Bits(src: Uint8Array, alphaStart: number, pi: number): number {
  const bitPos = 3 * pi
  const byte = bitPos >>> 3
  const shift = bitPos & 7
  const b0 = src[alphaStart + 2 + byte] ?? 0
  const b1 = src[alphaStart + 3 + byte] ?? 0
  return ((b0 | (b1 << 8)) >>> shift) & 7
}

function bc4Palette(a0: number, a1: number): number[] {
  const out = new Array<number>(8)
  out[0] = a0
  out[1] = a1
  if (a0 > a1) {
    for (let i = 2; i < 8; i++) out[i] = ((8 - i) * a0 + (i - 1) * a1) / 7
  } else {
    for (let i = 2; i < 6; i++) out[i] = ((6 - i) * a0 + (i - 1) * a1) / 5
    out[6] = 0
    out[7] = 255
  }
  return out
}

function decodeBC5(src: Uint8Array, width: number, height: number, singleChannel: boolean): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  const blocksX = Math.max(1, Math.floor((width + 3) / 4))
  const blocksY = Math.max(1, Math.floor((height + 3) / 4))
  const blockSize = singleChannel ? 8 : 16
  let off = 0
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (off + blockSize > src.length) return out
      const rPalette = bc4Palette(src[off], src[off + 1])
      const gPalette = singleChannel ? null : bc4Palette(src[off + 8], src[off + 9])
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const pi = 4 * py + px
          const r = rPalette[read3Bits(src, off, pi)]
          const g = gPalette ? gPalette[read3Bits(src, off + 8, pi)] : r
          if (singleChannel) {
            writePixel(out, width, height, bx * 4 + px, by * 4 + py, r, r, r, 255)
          } else {
            // BC5 normal maps store X/Y; reconstruct Z for display / normalMap usage.
            const nx = r / 127.5 - 1
            const ny = g / 127.5 - 1
            const nz = Math.sqrt(Math.max(0, 1 - nx * nx - ny * ny))
            const b = (nz * 0.5 + 0.5) * 255
            writePixel(out, width, height, bx * 4 + px, by * 4 + py, r, g, b, 255)
          }
        }
      }
      off += blockSize
    }
  }
  return out
}

function rgbaFromUncompressed(
  src: Uint8Array,
  width: number,
  height: number,
  bitCount: number,
  rMask: number,
  gMask: number,
  bMask: number,
  aMask: number,
): Uint8ClampedArray {
  const out = new Uint8ClampedArray(width * height * 4)
  const bpp = Math.max(1, Math.floor(bitCount / 8))
  const shift = (mask: number) => {
    if (mask === 0) return 0
    let s = 0
    while (((mask >>> s) & 1) === 0) s++
    return s
  }
  const scale = (mask: number) => {
    if (mask === 0) return 0
    const shifted = mask >>> shift(mask)
    const bits = Math.floor(Math.log2(shifted)) + 1
    return 255 / ((1 << bits) - 1)
  }
  const rs = shift(rMask)
  const gs = shift(gMask)
  const bs = shift(bMask)
  const as = shift(aMask)
  const rk = scale(rMask)
  const gk = scale(gMask)
  const bk = scale(bMask)
  const ak = scale(aMask)
  for (let i = 0; i < width * height; i++) {
    const o = i * bpp
    if (o + bpp > src.length) break
    let px = 0
    for (let b = 0; b < bpp; b++) px |= src[o + b] << (8 * b)
    const di = i * 4
    out[di] = rMask ? ((px & rMask) >>> rs) * rk : 0
    out[di + 1] = gMask ? ((px & gMask) >>> gs) * gk : 0
    out[di + 2] = bMask ? ((px & bMask) >>> bs) * bk : 0
    out[di + 3] = aMask ? ((px & aMask) >>> as) * ak : 255
  }
  return out
}

/**
 * Decode a DDS image (DXT1/DXT3/DXT5, BC4/BC5/ATI2, uncompressed RGB(A), common DX10 formats)
 * into RGBA8 pixels. Row 0 is the top row of the stored image (not flipped vertically).
 */
export function decodeDds(bytes: Uint8Array): DecodedDds {
  if (bytes.length < 128) throw new Error("DDS: файл слишком маленький")
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3])
  if (magic !== "DDS ") throw new Error("DDS: неверная сигнатура")
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)

  const height = dv.getUint32(12, true)
  const width = dv.getUint32(16, true)
  if (width === 0 || height === 0 || width > 16384 || height > 16384) {
    throw new Error("DDS: некорректный размер изображения")
  }
  const pfFlags = dv.getUint32(80, true)
  const fourCC = String.fromCharCode(bytes[84], bytes[85], bytes[86], bytes[87])
  const bitCount = dv.getUint32(88, true)
  const rMask = dv.getUint32(92, true)
  const gMask = dv.getUint32(96, true)
  const bMask = dv.getUint32(100, true)
  const aMask = dv.getUint32(104, true)

  const headerSize = dv.getUint32(4, true)
  let dataOffset = 4 + (headerSize >= 124 ? headerSize : 124)
  const hasFourCC = (pfFlags & 0x4) !== 0
  let format = hasFourCC ? fourCC : ""
  if (dataOffset > bytes.length) dataOffset = 128
  if (hasFourCC && fourCC === "DX10") {
    if (dataOffset + 20 > bytes.length) throw new Error("DDS: обрезанный DX10 заголовок")
    const dxgi = dv.getUint32(dataOffset, true)
    dataOffset += 20
    if (dxgi === 70 || dxgi === 71 || dxgi === 72) format = "DXT1"
    else if (dxgi === 73 || dxgi === 74 || dxgi === 75) format = "DXT3"
    else if (dxgi === 76 || dxgi === 77 || dxgi === 78) format = "DXT5"
    else if (dxgi === 79 || dxgi === 80 || dxgi === 81) format = "BC4U"
    else if (dxgi === 82 || dxgi === 83 || dxgi === 84) format = "BC5U"
    else {
      // Uncompressed DX10 RGBA/BGRA/RGB formats fall through to mask decoding.
      format = ""
      if (dxgi === 28 || dxgi === 29) {
        return {
          width,
          height,
          rgba: rgbaFromUncompressed(bytes.slice(dataOffset), width, height, 32, 0x000000ff, 0x0000ff00, 0x00ff0000, 0xff000000),
        }
      }
      if (dxgi === 87 || dxgi === 91) {
        return {
          width,
          height,
          rgba: rgbaFromUncompressed(bytes.slice(dataOffset), width, height, 32, 0x00ff0000, 0x0000ff00, 0x000000ff, 0xff000000),
        }
      }
    }
  }

  const data = bytes.subarray(dataOffset)
  let rgba: Uint8ClampedArray
  if (hasFourCC || format !== "") {
    if (format === "DXT1") rgba = decodeDXT1(data, width, height)
    else if (format === "DXT3") rgba = decodeDXT3(data, width, height)
    else if (format === "DXT5") rgba = decodeDXT5(data, width, height)
    else if (format === "ATI1" || format === "BC4U" || format === "BC4S") rgba = decodeBC5(data, width, height, true)
    else if (format === "ATI2" || format === "BC5U" || format === "BC5S") rgba = decodeBC5(data, width, height, false)
    else if (format === "DXT2") rgba = decodeDXT3(data, width, height)
    else if (format === "DXT4") rgba = decodeDXT5(data, width, height)
    else if (!hasFourCC) rgba = rgbaFromUncompressed(data, width, height, bitCount || 32, rMask, gMask, bMask, aMask)
    else throw new Error(`DDS: неподдерживаемый формат ${format}`)
  } else {
    rgba = rgbaFromUncompressed(data, width, height, bitCount || 32, rMask, gMask, bMask, aMask)
  }
  return { width, height, rgba }
}

export function ddsToDataUrl(bytes: Uint8Array): string {
  const { width, height, rgba } = decodeDds(bytes)
  const canvas = document.createElement("canvas")
  canvas.width = width
  canvas.height = height
  const ctx = canvas.getContext("2d")
  if (!ctx) throw new Error("Canvas недоступен")
  const img = new ImageData(new Uint8ClampedArray(rgba), width, height)
  ctx.putImageData(img, 0, 0)
  return canvas.toDataURL("image/png")
}
