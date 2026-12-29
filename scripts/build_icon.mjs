import fs from "node:fs";
import path from "node:path";
import zlib from "node:zlib";
import { fileURLToPath } from "node:url";

const SIZE = 64;
const rgba = Buffer.alloc(SIZE * SIZE * 4);

function blendPixel(x, y, r, g, b, a) {
  if (x < 0 || y < 0 || x >= SIZE || y >= SIZE || a <= 0) return;
  const idx = (y * SIZE + x) * 4;
  const srcA = Math.min(1, a);
  const dstA = rgba[idx + 3] / 255;
  const outA = srcA + dstA * (1 - srcA);
  if (outA <= 0) return;
  rgba[idx] = Math.round((r * srcA + rgba[idx] * dstA * (1 - srcA)) / outA);
  rgba[idx + 1] = Math.round((g * srcA + rgba[idx + 1] * dstA * (1 - srcA)) / outA);
  rgba[idx + 2] = Math.round((b * srcA + rgba[idx + 2] * dstA * (1 - srcA)) / outA);
  rgba[idx + 3] = Math.round(outA * 255);
}

// 1. Rounded dark slate card background (#0F172A -> #1E293B gradient) with subtle cyan border
const radius = 14;
for (let y = 0; y < SIZE; y++) {
  for (let x = 0; x < SIZE; x++) {
    const cx = Math.max(radius, Math.min(SIZE - 1 - radius, x));
    const cy = Math.max(radius, Math.min(SIZE - 1 - radius, y));
    const dist = Math.hypot(x - cx, y - cy);
    const alpha = Math.max(0, Math.min(1, radius + 0.6 - dist));
    if (alpha <= 0) continue;
    const t = (x + y) / (2 * SIZE);
    const bgR = Math.round(14 + t * 18);
    const bgG = Math.round(22 + t * 22);
    const bgB = Math.round(40 + t * 32);
    blendPixel(x, y, bgR, bgG, bgB, alpha);
    if (dist > radius - 1.6 && dist < radius + 0.3) {
      blendPixel(x, y, 56, 189, 248, 0.38 * alpha);
    }
  }
}

// 2. Three glowing P2P triangle edges (Neon cyan, Sol amber, Fable coral)
const nodes = [
  { x: 32, y: 17, r: 56, g: 189, b: 248 },  // top: cyan (Neon)
  { x: 17, y: 45, r: 245, g: 158, b: 11 },  // bottom-left: amber (Sol)
  { x: 47, y: 45, r: 244, g: 114, b: 182 }, // bottom-right: rose/coral (Fable)
];

function drawLine(a, b, width) {
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const dx = b.x - a.x;
      const dy = b.y - a.y;
      const len2 = dx * dx + dy * dy;
      const u = Math.max(0, Math.min(1, ((x - a.x) * dx + (y - a.y) * dy) / len2));
      const px = a.x + u * dx;
      const py = a.y + u * dy;
      const d = Math.hypot(x - px, y - py);
      if (d < width + 1.2) {
        const edgeA = Math.max(0, Math.min(1, (width + 0.8 - d) / 1.6));
        const r = Math.round(a.r + (b.r - a.r) * u);
        const g = Math.round(a.g + (b.g - a.g) * u);
        const bl = Math.round(a.b + (b.b - a.b) * u);
        blendPixel(x, y, r, g, bl, edgeA * 0.72);
      }
    }
  }
}

drawLine(nodes[0], nodes[1], 2.2);
drawLine(nodes[1], nodes[2], 2.2);
drawLine(nodes[2], nodes[0], 2.2);

// 3. Three crisp nodes with outer halo + bright core
for (const n of nodes) {
  for (let y = 0; y < SIZE; y++) {
    for (let x = 0; x < SIZE; x++) {
      const d = Math.hypot(x - n.x, y - n.y);
      if (d < 13) {
        const glow = Math.max(0, 1 - d / 13);
        blendPixel(x, y, n.r, n.g, n.b, glow * glow * 0.35);
      }
      if (d < 8.4) {
        const solid = Math.max(0, Math.min(1, 8.2 - d));
        blendPixel(x, y, n.r, n.g, n.b, solid);
      }
      if (d < 4.2) {
        const core = Math.max(0, Math.min(1, 4.0 - d));
        blendPixel(x, y, 255, 255, 255, core * 0.65);
      }
    }
  }
}

// Encode PNG
function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeBuf = Buffer.from(type, "ascii");
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(Buffer.concat([typeBuf, data])), 0);
  return Buffer.concat([len, typeBuf, data, crcBuf]);
}

const rawRows = Buffer.alloc(SIZE * (1 + SIZE * 4));
for (let y = 0; y < SIZE; y++) {
  rawRows[y * (1 + SIZE * 4)] = 0; // filter None
  rgba.copy(rawRows, y * (1 + SIZE * 4) + 1, y * SIZE * 4, (y + 1) * SIZE * 4);
}
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
ihdr[10] = 0;
ihdr[11] = 0;
ihdr[12] = 0;

const png = Buffer.concat([
  Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
  pngChunk("IHDR", ihdr),
  pngChunk("IDAT", zlib.deflateSync(rawRows)),
  pngChunk("IEND", Buffer.alloc(0)),
]);

// Wrap PNG in Windows ICO header (Vista+ PNG-in-ICO)
const icoHeader = Buffer.alloc(6 + 16);
icoHeader.writeUInt16LE(0, 0);      // reserved
icoHeader.writeUInt16LE(1, 2);      // type = icon
icoHeader.writeUInt16LE(1, 4);      // image count = 1
icoHeader[6] = SIZE;                // width
icoHeader[7] = SIZE;                // height
icoHeader[8] = 0;                   // color count
icoHeader[9] = 0;                   // reserved
icoHeader.writeUInt16LE(1, 10);     // planes
icoHeader.writeUInt16LE(32, 12);    // bpp
icoHeader.writeUInt32LE(png.length, 14); // bytes in res
icoHeader.writeUInt32LE(22, 18);    // offset

const ico = Buffer.concat([icoHeader, png]);
const outDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "ui");
const outPath = path.join(outDir, "cross-swarm.ico");
fs.writeFileSync(outPath, ico);
console.log(`Wrote ${outPath} (${ico.length} bytes)`);
