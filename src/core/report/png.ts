import zlib from 'node:zlib';

// Minimal PNG decode/crop/encode for 8-bit RGB/RGBA, non-interlaced images (what Playwright and Figma emit).
// Used to cut focused evidence crops and outline the finding location for the Word report.

export interface Bitmap { width: number; height: number; data: Buffer /* RGBA */ }

const SIG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export function decodePng(buf: Buffer): Bitmap {
  if (!buf.subarray(0, 8).equals(SIG)) throw new Error('Not a PNG');
  let pos = 8; let width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
  const idat: Buffer[] = [];
  let palette: Buffer | null = null;
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos); const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.subarray(pos + 8, pos + 8 + len);
    if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]; }
    else if (type === 'PLTE') palette = Buffer.from(data);
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  if (bitDepth !== 8 || interlace !== 0 || ![2, 6, 3, 0, 4].includes(colorType)) throw new Error(`Unsupported PNG (depth ${bitDepth}, color ${colorType}, interlace ${interlace})`);
  const channels = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 }[colorType as 0 | 2 | 3 | 4 | 6];
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = width * channels;
  const out = Buffer.alloc(width * height * 4);
  let prev = Buffer.alloc(stride);
  for (let y = 0; y < height; y++) {
    const f = raw[y * (stride + 1)];
    const line = Buffer.from(raw.subarray(y * (stride + 1) + 1, (y + 1) * (stride + 1)));
    for (let x = 0; x < stride; x++) {
      const a = x >= channels ? line[x - channels] : 0; const b = prev[x]; const c = x >= channels ? prev[x - channels] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const p = a + b - c; const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      line[x] = v & 0xff;
    }
    for (let x = 0; x < width; x++) {
      const o = (y * width + x) * 4; const i = x * channels;
      if (colorType === 6) { out[o] = line[i]; out[o + 1] = line[i + 1]; out[o + 2] = line[i + 2]; out[o + 3] = line[i + 3]; }
      else if (colorType === 2) { out[o] = line[i]; out[o + 1] = line[i + 1]; out[o + 2] = line[i + 2]; out[o + 3] = 255; }
      else if (colorType === 3 && palette) { const pi = line[i] * 3; out[o] = palette[pi]; out[o + 1] = palette[pi + 1]; out[o + 2] = palette[pi + 2]; out[o + 3] = 255; }
      else if (colorType === 0) { out[o] = out[o + 1] = out[o + 2] = line[i]; out[o + 3] = 255; }
      else if (colorType === 4) { out[o] = out[o + 1] = out[o + 2] = line[i]; out[o + 3] = line[i + 1]; }
    }
    prev = line;
  }
  return { width, height, data: out };
}

const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c; } return t; })();
function crc32(buf: Buffer) { let c = -1; for (let i = 0; i < buf.length; i++) c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8); return (c ^ -1) >>> 0; }
function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
}

export function encodePng(bmp: Bitmap): Buffer {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(bmp.width, 0); ihdr.writeUInt32BE(bmp.height, 4); ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const stride = bmp.width * 4;
  const raw = Buffer.alloc((stride + 1) * bmp.height);
  for (let y = 0; y < bmp.height; y++) { raw[y * (stride + 1)] = 0; bmp.data.copy(raw, y * (stride + 1) + 1, y * stride, (y + 1) * stride); }
  return Buffer.concat([SIG, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(raw, { level: 6 })), chunk('IEND', Buffer.alloc(0))]);
}

export function crop(bmp: Bitmap, x: number, y: number, w: number, h: number): Bitmap {
  x = Math.max(0, Math.floor(x)); y = Math.max(0, Math.floor(y));
  w = Math.max(1, Math.min(Math.floor(w), bmp.width - x)); h = Math.max(1, Math.min(Math.floor(h), bmp.height - y));
  const out = Buffer.alloc(w * h * 4);
  for (let r = 0; r < h; r++) bmp.data.copy(out, r * w * 4, ((y + r) * bmp.width + x) * 4, ((y + r) * bmp.width + x + w) * 4);
  return { width: w, height: h, data: out };
}

export function outline(bmp: Bitmap, x: number, y: number, w: number, h: number, thickness = 3, rgb: [number, number, number] = [220, 38, 38]) {
  const set = (px: number, py: number) => {
    if (px < 0 || py < 0 || px >= bmp.width || py >= bmp.height) return;
    const o = (py * bmp.width + px) * 4; bmp.data[o] = rgb[0]; bmp.data[o + 1] = rgb[1]; bmp.data[o + 2] = rgb[2]; bmp.data[o + 3] = 255;
  };
  for (let t = 0; t < thickness; t++) {
    for (let i = Math.floor(x) - t; i <= Math.ceil(x + w) + t; i++) { set(i, Math.floor(y) - t); set(i, Math.ceil(y + h) + t); }
    for (let j = Math.floor(y) - t; j <= Math.ceil(y + h) + t; j++) { set(Math.floor(x) - t, j); set(Math.ceil(x + w) + t, j); }
  }
}

/** Crop a window around a region (CSS px; image may be at a different scale) and outline the region. */
export function focusCrop(png: Buffer, cssSize: { width: number; height: number }, region: { x: number; y: number; width: number; height: number } | null, maxCssHeight = 700): Buffer {
  const bmp = decodePng(png);
  const scale = bmp.width / (cssSize.width || bmp.width);
  if (!region) {
    if (bmp.height <= maxCssHeight * scale) return png;
    return encodePng(crop(bmp, 0, 0, bmp.width, maxCssHeight * scale));
  }
  const cy = (region.y + region.height / 2) * scale;
  const h = Math.min(bmp.height, maxCssHeight * scale);
  const top = Math.max(0, Math.min(bmp.height - h, cy - h / 2));
  const c = crop(bmp, 0, top, bmp.width, h);
  outline(c, region.x * scale - 4, region.y * scale - top - 4, region.width * scale + 8, region.height * scale + 8, Math.max(2, Math.round(3 * scale)));
  return encodePng(c);
}
