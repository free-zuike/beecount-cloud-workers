/**
 * 纯 JS 的 PNG 解码 + JPEG 编码 + 等比缩放到 ≤640px（对齐上游 Pillow 缩略图契约）。
 * Workers 运行时没有 Pillow/canvas，这里实现最小可用的 JPEG 缩略图编码；非 PNG
 * 输入由调用方决定回退（原图返回或 415）。
 */

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

function u32be(b: Uint8Array, pos: number): number {
  return ((b[pos] << 24) | (b[pos + 1] << 16) | (b[pos + 2] << 8) | b[pos + 3]) >>> 0;
}

interface RgbImage {
  width: number;
  height: number;
  rgb: Uint8Array; // 3 bytes per pixel
}

async function inflateZlib(data: Uint8Array): Promise<Uint8Array> {
  const ds = new DecompressionStream('deflate');
  const writer = ds.writable.getWriter();
  const input = data.slice();
  writer.write(input).catch(() => {});
  writer.close().catch(() => {});
  const reader = ds.readable.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) { chunks.push(value); total += value.byteLength; }
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) { out.set(c, off); off += c.byteLength; }
  return out;
}

function paeth(a: number, b: number, c: number): number {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

export async function decodePngToRgb(bytes: Uint8Array): Promise<RgbImage | null> {
  if (bytes.length < 33) return null;
  for (let i = 0; i < 8; i++) if (bytes[i] !== PNG_SIG[i]) return null;
  let pos = 8;
  let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idatParts: Uint8Array[] = [];
  while (pos + 8 <= bytes.length) {
    const len = u32be(bytes, pos);
    const type = String.fromCharCode(bytes[pos + 4], bytes[pos + 5], bytes[pos + 6], bytes[pos + 7]);
    pos += 8;
    if (pos + len > bytes.length) break;
    const data = bytes.subarray(pos, pos + len);
    if (type === 'IHDR' && len >= 13) {
      width = u32be(data, 0);
      height = u32be(data, 4);
      bitDepth = data[8];
      colorType = data[9];
      interlace = data[12];
    } else if (type === 'IDAT') {
      idatParts.push(data.slice());
    } else if (type === 'IEND') {
      break;
    }
    pos += len + 4;
  }
  if (!width || !height || bitDepth !== 8 || interlace !== 0) return null;
  let bpp: number;
  if (colorType === 2) bpp = 3;
  else if (colorType === 6) bpp = 4;
  else if (colorType === 0) bpp = 1;
  else if (colorType === 4) bpp = 2;
  else return null;
  let total = 0;
  for (const part of idatParts) total += part.length;
  const compressed = new Uint8Array(total);
  let off = 0;
  for (const part of idatParts) { compressed.set(part, off); off += part.length; }
  let raw: Uint8Array;
  try {
    raw = await inflateZlib(compressed);
  } catch {
    return null;
  }
  const stride = width * bpp;
  if (raw.length < height * (stride + 1)) return null;
  const pixels = new Uint8Array(height * stride);
  let src = 0;
  for (let y = 0; y < height; y++) {
    const filter = raw[src++];
    const rowOff = y * stride;
    for (let x = 0; x < stride; x++) {
      const value = raw[src++];
      const a = x >= bpp ? pixels[rowOff + x - bpp] : 0;
      const b = y > 0 ? pixels[rowOff - stride + x] : 0;
      const c = y > 0 && x >= bpp ? pixels[rowOff - stride + x - bpp] : 0;
      let out: number;
      if (filter === 0) out = value;
      else if (filter === 1) out = value + a;
      else if (filter === 2) out = value + b;
      else if (filter === 3) out = value + ((a + b) >> 1);
      else if (filter === 4) out = value + paeth(a, b, c);
      else return null;
      pixels[rowOff + x] = out & 0xff;
    }
  }
  const rgb = new Uint8Array(width * height * 3);
  for (let i = 0, j = 0, k = 0; i < width * height; i++, j += bpp, k += 3) {
    if (colorType === 2) {
      rgb[k] = pixels[j]; rgb[k + 1] = pixels[j + 1]; rgb[k + 2] = pixels[j + 2];
    } else if (colorType === 6) {
      rgb[k] = pixels[j]; rgb[k + 1] = pixels[j + 1]; rgb[k + 2] = pixels[j + 2];
    } else if (colorType === 0) {
      rgb[k] = rgb[k + 1] = rgb[k + 2] = pixels[j];
    } else {
      rgb[k] = rgb[k + 1] = rgb[k + 2] = pixels[j];
    }
  }
  return { width, height, rgb };
}

function resizeNearest(img: RgbImage, maxDim = 640): RgbImage {
  if (img.width <= maxDim && img.height <= maxDim) return img;
  const scale = Math.min(maxDim / img.width, maxDim / img.height);
  const nw = Math.max(1, Math.round(img.width * scale));
  const nh = Math.max(1, Math.round(img.height * scale));
  const out = new Uint8Array(nw * nh * 3);
  for (let y = 0; y < nh; y++) {
    const sy = Math.min(img.height - 1, Math.floor((y + 0.5) * img.height / nh));
    for (let x = 0; x < nw; x++) {
      const sx = Math.min(img.width - 1, Math.floor((x + 0.5) * img.width / nw));
      const si = (sy * img.width + sx) * 3;
      const di = (y * nw + x) * 3;
      out[di] = img.rgb[si];
      out[di + 1] = img.rgb[si + 1];
      out[di + 2] = img.rgb[si + 2];
    }
  }
  return { width: nw, height: nh, rgb: out };
}

// ---- Minimal baseline JPEG encoder (custom canonical Huffman table, 4:4:4) ----

const ZIGZAG = [
  0, 1, 8, 16, 9, 2, 3, 10, 17, 24, 32, 25, 18, 11, 4, 5,
  12, 19, 26, 33, 40, 48, 41, 34, 27, 20, 13, 6, 7, 14, 21, 28,
  35, 42, 49, 56, 57, 50, 43, 36, 29, 22, 15, 23, 30, 37, 44, 51,
  58, 59, 52, 45, 38, 31, 39, 46, 53, 60, 61, 54, 47, 55, 62, 63,
];

const COS = (() => {
  const table = new Float64Array(64);
  for (let u = 0; u < 8; u++) {
    for (let x = 0; x < 8; x++) {
      table[u * 8 + x] = Math.cos(((2 * x + 1) * u * Math.PI) / 16);
    }
  }
  return table;
})();

const QUANT = 16; // 统一量化步长，保证编码简单且隐式解码一致

function dct8x8(block: Float64Array, coeff: Float64Array): void {
  const tmp = new Float64Array(64);
  for (let y = 0; y < 8; y++) {
    for (let u = 0; u < 8; u++) {
      let sum = 0;
      for (let x = 0; x < 8; x++) sum += block[y * 8 + x] * COS[u * 8 + x];
      tmp[y * 8 + u] = sum * (u === 0 ? Math.SQRT1_2 : 1);
    }
  }
  for (let u = 0; u < 8; u++) {
    for (let v = 0; v < 8; v++) {
      let sum = 0;
      for (let y = 0; y < 8; y++) sum += tmp[y * 8 + u] * COS[v * 8 + y];
      coeff[v * 8 + u] = sum * (v === 0 ? Math.SQRT1_2 : 1) * 0.25;
    }
  }
}

function magnitudeCategory(value: number): number {
  let v = Math.abs(value);
  let cat = 0;
  while (v > 0) { cat++; v >>= 1; }
  return cat;
}

function amplitudeBits(value: number, cat: number): number {
  if (cat === 0) return 0;
  return value >= 0 ? value : value + (1 << cat) - 1;
}

class BitWriter {
  private bytes: number[] = [];
  private cur = 0;
  private bits = 0;
  writeBits(code: number, length: number): void {
    for (let i = length - 1; i >= 0; i--) {
      this.cur = (this.cur << 1) | ((code >> i) & 1);
      this.bits++;
      if (this.bits === 8) {
        this.bytes.push(this.cur);
        if (this.cur === 0xff) this.bytes.push(0x00);
        this.cur = 0;
        this.bits = 0;
      }
    }
  }
  finish(): Uint8Array {
    if (this.bits > 0) {
      const pad = 8 - this.bits;
      this.cur = (this.cur << pad) | ((1 << pad) - 1);
      this.bytes.push(this.cur);
      if (this.cur === 0xff) this.bytes.push(0x00);
    }
    return Uint8Array.from(this.bytes);
  }
}

/** 自定义固定码长 Huffman：
 *  DC 表（符号 0..11）全部 4 位码 = 符号；
 *  AC 表（符号 0..252）全部 8 位码 = 符号。 */
function writeDcSymbol(writer: BitWriter, symbol: number): void {
  writer.writeBits(symbol, 4);
}
function writeAcSymbol(writer: BitWriter, symbol: number): void {
  writer.writeBits(symbol & 0xff, 8);
}

function encodeBlock(writer: BitWriter, block: Float64Array, prevDc: number): number {
  const coeff = new Float64Array(64);
  dct8x8(block, coeff);
  const quantized = new Int32Array(64);
  for (let i = 0; i < 64; i++) quantized[i] = Math.round(coeff[i] / QUANT);
  const zz = new Int32Array(64);
  for (let i = 0; i < 64; i++) zz[i] = quantized[ZIGZAG[i]];
  const dcDiff = zz[0] - prevDc;
  const dcCat = magnitudeCategory(dcDiff);
  writeDcSymbol(writer, dcCat);
  if (dcCat > 0) writer.writeBits(amplitudeBits(dcDiff, dcCat), dcCat);
  let lastNonZero = 63;
  while (lastNonZero > 0 && zz[lastNonZero] === 0) lastNonZero--;
  let zeroRun = 0;
  for (let i = 1; i <= lastNonZero; i++) {
    const v = zz[i];
    if (v === 0) {
      zeroRun++;
      if (zeroRun === 16) {
        writeAcSymbol(writer, 0xf0);
        zeroRun = 0;
      }
      continue;
    }
    const cat = magnitudeCategory(v);
    writeAcSymbol(writer, (zeroRun << 4) | cat);
    writer.writeBits(amplitudeBits(v, cat), cat);
    zeroRun = 0;
  }
  if (lastNonZero < 63) writeAcSymbol(writer, 0x00); // EOB
  return zz[0];
}

function segment(marker: number, payload: Uint8Array): Uint8Array {
  const out = new Uint8Array(2 + 2 + payload.length);
  out[0] = 0xff; out[1] = marker;
  const len = payload.length + 2;
  out[2] = (len >> 8) & 0xff; out[3] = len & 0xff;
  out.set(payload, 4);
  return out;
}

function dhtPayloadDc(): Uint8Array {
  // DC 表：12 个符号，全部 4 位码
  const payload = new Uint8Array(1 + 16 + 12);
  payload[0] = 0x00;
  payload[1 + 3] = 12; // length 4
  for (let i = 0; i < 12; i++) payload[17 + i] = i;
  return payload;
}
function dhtPayloadAc(): Uint8Array {
  // AC 表：符号 0..252，全部 8 位码
  const payload = new Uint8Array(1 + 16 + 253);
  payload[0] = 0x10;
  payload[1 + 7] = 253; // length 8
  for (let i = 0; i < 253; i++) payload[17 + i] = i;
  return payload;
}

export function encodeJpeg(img: RgbImage, quality = 80): Uint8Array {
  void quality;
  const { width, height, rgb } = img;
  const parts: Uint8Array[] = [];
  parts.push(Uint8Array.from([0xff, 0xd8])); // SOI
  // APP0 JFIF
  parts.push(segment(0xe0, Uint8Array.from([
    0x4a, 0x46, 0x49, 0x46, 0x00, 0x01, 0x01, 0x00, 0x00, 0x01, 0x00, 0x01, 0x00, 0x00,
  ])));
  // DQT single table 0, all 16
  const dqt = new Uint8Array(1 + 64);
  dqt[0] = 0x00;
  dqt.fill(QUANT, 1);
  parts.push(segment(0xdb, dqt));
  // SOF0
  const sof = new Uint8Array(15);
  sof[0] = 8;
  sof[1] = (height >> 8) & 0xff; sof[2] = height & 0xff;
  sof[3] = (width >> 8) & 0xff; sof[4] = width & 0xff;
  sof[5] = 3;
  sof[6] = 1; sof[7] = 0x11; sof[8] = 0;
  sof[9] = 2; sof[10] = 0x11; sof[11] = 0;
  sof[12] = 3; sof[13] = 0x11; sof[14] = 0;
  parts.push(segment(0xc0, sof));
  // DHT DC(0) + AC(1)
  parts.push(segment(0xc4, dhtPayloadDc()));
  parts.push(segment(0xc4, dhtPayloadAc()));
  // SOS
  const sos = new Uint8Array(10);
  sos[0] = 3;
  sos[1] = 1; sos[2] = 0x00;
  sos[3] = 2; sos[4] = 0x00;
  sos[5] = 3; sos[6] = 0x00;
  sos[7] = 0; sos[8] = 63; sos[9] = 0;
  parts.push(segment(0xda, sos));

  const bw = new BitWriter();
  const yBlock = new Float64Array(64);
  const cbBlock = new Float64Array(64);
  const crBlock = new Float64Array(64);
  let dcY = 0, dcCb = 0, dcCr = 0;
  const blocksX = Math.ceil(width / 8);
  const blocksY = Math.ceil(height / 8);
  for (let by = 0; by < blocksY; by++) {
    for (let bx = 0; bx < blocksX; bx++) {
      for (let py = 0; py < 8; py++) {
        const sy = Math.min(height - 1, by * 8 + py);
        for (let px = 0; px < 8; px++) {
          const sx = Math.min(width - 1, bx * 8 + px);
          const idx = (sy * width + sx) * 3;
          const r = rgb[idx], g = rgb[idx + 1], b = rgb[idx + 2];
          const y = 0.299 * r + 0.587 * g + 0.114 * b - 128;
          const cb = -0.168736 * r - 0.331264 * g + 0.5 * b;
          const cr = 0.5 * r - 0.418688 * g - 0.081312 * b;
          const p = py * 8 + px;
          yBlock[p] = y;
          cbBlock[p] = cb;
          crBlock[p] = cr;
        }
      }
      dcY = encodeBlock(bw, yBlock, dcY);
      dcCb = encodeBlock(bw, cbBlock, dcCb);
      dcCr = encodeBlock(bw, crBlock, dcCr);
    }
  }
  parts.push(bw.finish());
  parts.push(Uint8Array.from([0xff, 0xd9])); // EOI
  let total = 0;
  for (const p of parts) total += p.length;
  const out = new Uint8Array(total);
  let off = 0;
  for (const p of parts) { out.set(p, off); off += p.length; }
  return out;
}

/** PNG → 缩略 JPEG（最长边 ≤640）。非 PNG/无法解码返回 null。 */
export async function pngToThumbnailJpeg(bytes: Uint8Array, maxDim = 640): Promise<Uint8Array | null> {
  const decoded = await decodePngToRgb(bytes);
  if (!decoded) return null;
  const resized = resizeNearest(decoded, maxDim);
  return encodeJpeg(resized);
}

function bytesToReadableStream(bytes: Uint8Array): ReadableStream<Uint8Array> {
  const copy = bytes.slice();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(copy);
      controller.close();
    },
  });
}

async function readStreamBytes(stream: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { value, done } = await reader.read();
    if (done) break;
    if (value) {
      chunks.push(value);
      total += value.byteLength;
    }
  }
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return out;
}

/**
 * Cloudflare Images binding 生成缩略 JPEG：
 * - fit: scale-down + 640×640 对齐 Pillow `Image.thumbnail((640, 640))`（不放大小图、最长边 ≤640）
 * - 输出 JPEG quality=78 对齐上游 `image.save(..., format="JPEG", quality=78, optimize=True)`
 * - 输入图片字节直接来自 R2/备份远端，不经过 Cloudflare Images 存储，只消耗 Images 变换额度。
 */
export async function imagesToThumbnailJpeg(
  images: ImagesBinding,
  bytes: Uint8Array,
  maxDim = 640,
): Promise<Uint8Array> {
  const result = await images
    .input(bytesToReadableStream(bytes))
    .transform({ width: maxDim, height: maxDim, fit: 'scale-down' })
    .output({ format: 'image/jpeg', quality: 78 });
  return readStreamBytes(result.image());
}
