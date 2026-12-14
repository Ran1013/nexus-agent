#!/usr/bin/env node
/**
 * 生成桌面端应用图标源图（1024×1024 PNG）。
 *
 * 为什么自带生成器：仓库不引入任何图形处理依赖（sharp / canvas 之类），
 * 用纯 Node 的 zlib 手写一张 PNG 即可，图标完全可复现、无外部素材依赖。
 *
 * 用法：`node apps/desktop/scripts/generate-icon.mjs`
 */
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const outFile = path.join(here, '..', 'icon-source.png');

const SIZE = 1024;

/** CRC32（PNG 分块校验）。 */
const CRC_TABLE = (() => {
  const table = new Int32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    table[n] = c;
  }
  return table;
})();

function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = CRC_TABLE[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type, data) {
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length, 0);
  const typeBuffer = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(Buffer.concat([typeBuffer, data])), 0);
  return Buffer.concat([length, typeBuffer, data, crc]);
}

function mix(a, b, t) {
  return [
    Math.round(a[0] + (b[0] - a[0]) * t),
    Math.round(a[1] + (b[1] - a[1]) * t),
    Math.round(a[2] + (b[2] - a[2]) * t),
  ];
}

/** 主色：深蓝底 + 天蓝「N」 + 琥珀色圆点（与 Web 端配色一致）。 */
const BG_TOP = [30, 41, 59];
const BG_BOTTOM = [11, 18, 32];
const ACCENT = [56, 189, 248];
const WARM = [245, 158, 11];

function inRoundedRect(x, y, left, top, right, bottom, radius) {
  if (x < left || x > right || y < top || y > bottom) return false;
  const cx = Math.min(Math.max(x, left + radius), right - radius);
  const cy = Math.min(Math.max(y, top + radius), bottom - radius);
  const dx = x - cx;
  const dy = y - cy;
  return dx * dx + dy * dy <= radius * radius;
}

function pixel(x, y) {
  // 背景：自上而下的深蓝渐变。
  let color = mix(BG_TOP, BG_BOTTOM, y / SIZE);

  // 「N」字形：左右两根竖杠 + 中间斜杠（自左上竖杠顶端连到右下竖杠底端）。
  const barWidth = 96;
  const top = 250;
  const bottom = 774;
  const left = 236;
  const right = 692;
  const leftBar = inRoundedRect(x, y, left, top, left + barWidth, bottom, 26);
  const rightBar = inRoundedRect(x, y, right, top, right + barWidth, bottom, 26);
  const diagonal =
    x >= left + barWidth &&
    x <= right &&
    Math.abs(y - (top + ((x - (left + barWidth)) / (right - (left + barWidth))) * (bottom - top))) <=
      barWidth / 2;

  if (leftBar || rightBar || diagonal) {
    color = mix(ACCENT, [14, 165, 233], (x + y) / (SIZE * 2));
  }

  // 右上角暖色圆点：代表「本地引擎在线」。
  if (inRoundedRect(x, y, 700, 190, 828, 318, 64)) {
    color = WARM;
  }

  return [color[0], color[1], color[2], 255];
}

function buildPng() {
  const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
  let offset = 0;
  for (let y = 0; y < SIZE; y += 1) {
    raw[offset] = 0; // filter: None
    offset += 1;
    for (let x = 0; x < SIZE; x += 1) {
      const [r, g, b, a] = pixel(x, y);
      raw[offset] = r;
      raw[offset + 1] = g;
      raw[offset + 2] = b;
      raw[offset + 3] = a;
      offset += 4;
    }
  }

  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(SIZE, 0);
  ihdr.writeUInt32BE(SIZE, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // color type: RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

fs.writeFileSync(outFile, buildPng());
console.log(`[generate-icon] 已生成 ${path.relative(process.cwd(), outFile)}`);
