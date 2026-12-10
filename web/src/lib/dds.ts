function readU32(d: DataView, o: number) {
  return d.getUint32(o, true);
}

function decode565(c: number) {
  const r = ((c >> 11) & 31) * 255 / 31;
  const g = ((c >> 5) & 63) * 255 / 63;
  const b = (c & 31) * 255 / 31;
  return [r, g, b] as const;
}

function decodeDXT1(src: Uint8Array, width: number, height: number, hasAlphaHint: boolean) {
  const out = new Uint8ClampedArray(width * height * 4);
  const blocksX = Math.max(1, Math.floor((width + 3) / 4));
  const blocksY = Math.max(1, Math.floor((height + 3) / 4));
  let off = 0;
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (off + 8 > src.length) return out;
      const c0 = src[off] | (src[off + 1] << 8);
      const c1 = src[off + 2] | (src[off + 3] << 8);
      const bits = readU32(new DataView(src.buffer, src.byteOffset, src.byteLength), off + 4);
      off += 8;
      const [r0, g0, b0] = decode565(c0);
      const [r1, g1, b1] = decode565(c1);
      const colors: Array<[number, number, number, number]> = [
        [r0, g0, b0, 255],
        [r1, g1, b1, 255],
        [0, 0, 0, 255],
        [0, 0, 0, 255],
      ];
      if (c0 > c1 || !hasAlphaHint) {
        colors[2] = [(2 * r0 + r1) / 3, (2 * g0 + g1) / 3, (2 * b0 + b1) / 3, 255];
        colors[3] = [(r0 + 2 * r1) / 3, (g0 + 2 * g1) / 3, (b0 + 2 * b1) / 3, 255];
      } else {
        colors[2] = [(r0 + r1) / 2, (g0 + g1) / 2, (b0 + b1) / 2, 255];
        colors[3] = [0, 0, 0, 0];
      }
      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const code = (bits >> (2 * (4 * py + px))) & 3;
          const x = bx * 4 + px;
          const y = by * 4 + py;
          if (x >= width || y >= height) continue;
          const i = (y * width + x) * 4;
          const c = colors[code];
          out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = c[3];
        }
      }
    }
  }
  return out;
}

function decodeDXT5(src: Uint8Array, width: number, height: number) {
  const out = new Uint8ClampedArray(width * height * 4);
  const blocksX = Math.max(1, Math.floor((width + 3) / 4));
  const blocksY = Math.max(1, Math.floor((height + 3) / 4));
  let off = 0;
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      if (off + 16 > src.length) return out;
      const a0 = src[off];
      const a1 = src[off + 1];
      const alphaBits = src.slice(off + 2, off + 8);
      let alpha = 0n;
      for (let i = 0; i < 6; i++) alpha |= BigInt(alphaBits[i]) << BigInt(8 * i);
      const c0 = src[off + 8] | (src[off + 9] << 8);
      const c1 = src[off + 10] | (src[off + 11] << 8);
      const bits = readU32(new DataView(src.buffer, src.byteOffset, src.byteLength), off + 12);
      off += 16;

      const alphas = new Array<number>(8);
      alphas[0] = a0; alphas[1] = a1;
      if (a0 > a1) {
        for (let i = 2; i < 8; i++) alphas[i] = ((8 - i) * a0 + (i - 1) * a1) / 7;
      } else {
        for (let i = 2; i < 6; i++) alphas[i] = ((6 - i) * a0 + (i - 1) * a1) / 5;
        alphas[6] = 0; alphas[7] = 255;
      }

      const [r0, g0, b0] = decode565(c0);
      const [r1, g1, b1] = decode565(c1);
      const colors: Array<[number, number, number]> = [
        [r0, g0, b0],
        [r1, g1, b1],
        [(2 * r0 + r1) / 3, (2 * g0 + g1) / 3, (2 * b0 + b1) / 3],
        [(r0 + 2 * r1) / 3, (g0 + 2 * g1) / 3, (b0 + 2 * b1) / 3],
      ];

      for (let py = 0; py < 4; py++) {
        for (let px = 0; px < 4; px++) {
          const pi = 4 * py + px;
          const colorCode = (bits >> (2 * pi)) & 3;
          const aCode = Number((alpha >> BigInt(3 * pi)) & 7n);
          const x = bx * 4 + px;
          const y = by * 4 + py;
          if (x >= width || y >= height) continue;
          const i = (y * width + x) * 4;
          const c = colors[colorCode];
          out[i] = c[0]; out[i + 1] = c[1]; out[i + 2] = c[2]; out[i + 3] = alphas[aCode];
        }
      }
    }
  }
  return out;
}

function rgbaFromUncompressed(src: Uint8Array, width: number, height: number, bitCount: number, rMask: number, gMask: number, bMask: number, aMask: number) {
  const out = new Uint8ClampedArray(width * height * 4);
  const bpp = Math.max(1, Math.floor(bitCount / 8));
  const shift = (mask: number) => { if (mask === 0) return 0; let s = 0; while (((mask >>> s) & 1) === 0) s++; return s; };
  const scale = (mask: number) => { if (mask === 0) return 0; const bits = (mask >>> shift(mask)).toString(2).length; return 255 / ((1 << bits) - 1); };
  const rs = shift(rMask), gs = shift(gMask), bs = shift(bMask), as = shift(aMask);
  const rk = scale(rMask), gk = scale(gMask), bk = scale(bMask), ak = scale(aMask);
  for (let i = 0; i < width * height; i++) {
    const o = i * bpp;
    if (o + bpp > src.length) break;
    let px = 0;
    for (let b = 0; b < bpp; b++) px |= src[o + b] << (8 * b);
    const di = i * 4;
    out[di] = rMask ? ((px & rMask) >>> rs) * rk : 0;
    out[di + 1] = gMask ? ((px & gMask) >>> gs) * gk : 0;
    out[di + 2] = bMask ? ((px & bMask) >>> bs) * bk : 0;
    out[di + 3] = aMask ? ((px & aMask) >>> as) * ak : 255;
  }
  return out;
}

export function ddsToDataUrl(bytes: Uint8Array): string {
  if (bytes.length < 128) throw new Error("DDS: файл слишком маленький");
  const dv = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const magic = String.fromCharCode(bytes[0], bytes[1], bytes[2], bytes[3]);
  if (magic !== "DDS ") throw new Error("DDS: неверная сигнатура");

  const height = readU32(dv, 12);
  const width = readU32(dv, 16);
  const pfFlags = readU32(dv, 80);
  const fourCC = String.fromCharCode(bytes[84], bytes[85], bytes[86], bytes[87]);
  const bitCount = readU32(dv, 88);
  const rMask = readU32(dv, 92);
  const gMask = readU32(dv, 96);
  const bMask = readU32(dv, 100);
  const aMask = readU32(dv, 104);
  const data = bytes.slice(128);

  let rgba: Uint8ClampedArray;
  if (pfFlags & 0x4) {
    if (fourCC === "DXT1") rgba = decodeDXT1(data, width, height, true);
    else if (fourCC === "DXT3" || fourCC === "DXT5") rgba = decodeDXT5(data, width, height); // DXT3 упрощённо как DXT5-альфа путь
    else throw new Error(`DDS: неподдерживаемый формат ${fourCC}`);
  } else if (pfFlags & 0x40 || pfFlags & 0x41) {
    rgba = rgbaFromUncompressed(data, width, height, bitCount || 32, rMask, gMask, bMask, aMask);
  } else {
    throw new Error("DDS: неподдерживаемый pixel format");
  }

  const canvas = document.createElement("canvas");
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext("2d");
  if (!ctx) throw new Error("Canvas недоступен");
  const img = new ImageData(new Uint8ClampedArray(rgba), width, height);
  ctx.putImageData(img, 0, 0);
  return canvas.toDataURL("image/png");
}
