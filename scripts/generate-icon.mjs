import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

/**
 * Generates a crisp Minimalist Utility "Lite Agent" 256x256 PNG icon
 * and wraps it into a valid Windows Vista+ PNG-compressed .ico file.
 * Design: Rounded squircle dark slate tile (#141518) with high-contrast
 * minimalist geometric "L" + subtle blue accent node (#3b82f6).
 */
function generatePng256() {
  const size = 256;
  const rgba = Buffer.alloc(size * size * 4);

  const setPx = (x, y, r, g, b, a) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const idx = (y * size + x) * 4;
    const srcA = a / 255;
    const dstA = rgba[idx + 3] / 255;
    const outA = srcA + dstA * (1 - srcA);
    if (outA <= 0) return;
    rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA);
    rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA);
    rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA);
    rgba[idx + 3] = Math.round(outA * 255);
  };

  // Signed distance field for rounded rectangle (squircle-like icon container)
  const margin = 18;
  const radius = 52;
  const half = size / 2 - margin;
  const cx = size / 2;
  const cy = size / 2;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const dx = Math.abs(x + 0.5 - cx) - (half - radius);
      const dy = Math.abs(y + 0.5 - cy) - (half - radius);
      const dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - radius;
      if (dist <= 1.0) {
        const cov = Math.max(0, Math.min(1, 0.5 - dist));
        // Subtle vertical elevation gradient (#1f2128 -> #121318)
        const t = y / size;
        const r = Math.round(31 * (1 - t) + 18 * t);
        const g = Math.round(33 * (1 - t) + 19 * t);
        const b = Math.round(40 * (1 - t) + 24 * t);
        setPx(x, y, r, g, b, Math.round(cov * 255));

        // 2px crisp inner hairline border
        if (dist > -2.5 && dist <= 0) {
          setPx(x, y, 255, 255, 255, Math.round(cov * 32));
        }
      }
    }
  }

  // Helper for anti-aliased rounded box
  const fillRoundedRect = (x0, y0, w, h, rad, r, g, b) => {
    const rcx = x0 + w / 2;
    const rcy = y0 + h / 2;
    const hw = w / 2;
    const hh = h / 2;
    for (let y = Math.floor(y0 - 2); y <= Math.ceil(y0 + h + 2); y++) {
      for (let x = Math.floor(x0 - 2); x <= Math.ceil(x0 + w + 2); x++) {
        const dx = Math.abs(x + 0.5 - rcx) - (hw - rad);
        const dy = Math.abs(y + 0.5 - rcy) - (hh - rad);
        const dist = Math.hypot(Math.max(dx, 0), Math.max(dy, 0)) + Math.min(Math.max(dx, dy), 0) - rad;
        if (dist < 1) {
          const cov = Math.max(0, Math.min(1, 0.5 - dist));
          setPx(x, y, r, g, b, Math.round(cov * 255));
        }
      }
    }
  };

  // Minimalist crisp white geometric "L" mark
  fillRoundedRect(74, 62, 26, 132, 11, 245, 247, 250);
  fillRoundedRect(74, 168, 108, 26, 11, 245, 247, 250);

  // Subtle agent intelligence accent dot (system blue #3b82f6) in top-right quadrant
  const dotCx = 166;
  const dotCy = 84;
  const dotR = 20;
  for (let y = dotCy - dotR - 2; y <= dotCy + dotR + 2; y++) {
    for (let x = dotCx - dotR - 2; x <= dotCx + dotR + 2; x++) {
      const dist = Math.hypot(x + 0.5 - dotCx, y + 0.5 - dotCy) - dotR;
      if (dist < 1) {
        const cov = Math.max(0, Math.min(1, 0.5 - dist));
        setPx(x, y, 59, 130, 246, Math.round(cov * 255));
      }
    }
  }

  // Encode PNG (RGBA, bit depth 8, color type 6)
  const rawScanlines = Buffer.alloc((size * 4 + 1) * size);
  for (let y = 0; y < size; y++) {
    const rowOff = y * (size * 4 + 1);
    rawScanlines[rowOff] = 0; // filter None
    rgba.copy(rawScanlines, rowOff + 1, y * size * 4, (y + 1) * size * 4);
  }
  const compressed = zlib.deflateSync(rawScanlines, { level: 9 });

  const pngChunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const typeBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])) >>> 0, 0);
    return Buffer.concat([len, typeBuf, data, crcBuf]);
  };

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  return Buffer.concat([
    sig,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function wrapPngAsIco(pngBuffer) {
  // ICONDIR (6 bytes) + ICONDIRENTRY (16 bytes) + PNG payload
  const header = Buffer.alloc(22);
  header.writeUInt16LE(0, 0); // reserved
  header.writeUInt16LE(1, 2); // type = ICO
  header.writeUInt16LE(1, 4); // count = 1 (256x256 PNG-in-ICO, native Windows Vista+)
  header[6] = 0;              // width 0 means 256
  header[7] = 0;              // height 0 means 256
  header[8] = 0;              // color palette
  header[9] = 0;              // reserved
  header.writeUInt16LE(1, 10);  // color planes
  header.writeUInt16LE(32, 12); // bits per pixel
  header.writeUInt32LE(pngBuffer.length, 14); // image data size
  header.writeUInt32LE(22, 18); // offset to image data
  return Buffer.concat([header, pngBuffer]);
}

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
  }
  return c ^ 0xffffffff;
}

const outDir = path.resolve('apps/desktop/build');
fs.mkdirSync(outDir, { recursive: true });
const png = generatePng256();
const ico = wrapPngAsIco(png);
fs.writeFileSync(path.join(outDir, 'icon.png'), png);
fs.writeFileSync(path.join(outDir, 'icon.ico'), ico);
console.log(`Generated icons: icon.png (${png.length}B), icon.ico (${ico.length}B)`);
