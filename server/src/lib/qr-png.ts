import zlib from 'node:zlib';
import vendorQrcode from './vendor/qrcode.js';

// the vendored library is untyped JavaScript: the four calls used here
type QrCode = { addData(text: string): void; make(): void; getModuleCount(): number; isDark(row: number, col: number): boolean };
const qrcode = vendorQrcode as unknown as (typeNumber: number, level: 'L' | 'M' | 'Q' | 'H') => QrCode;

/*
 * A QR code as a PNG, for invitation emails (mail apps show PNG, not SVG) and the pass page. Black modules on white,
 * `scale` pixels each, inside the 4-module quiet zone scanners need. Greyscale, written by hand (no image package).
 */

const CRC_TABLE = (() => {
  const t = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    t[n] = c >>> 0;
  }
  return t;
})();

function crc32(buf: Buffer) {
  let c = 0xffffffff;
  for (const b of buf) c = CRC_TABLE[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}

function chunk(type: string, data: Buffer) {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
}

export function qrPng(text: string, scale = 8): Buffer {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n: number = qr.getModuleCount();
  const quiet = 4;
  const size = (n + quiet * 2) * scale;
  const row = size + 1; // a filter byte, then the pixels
  const raw = Buffer.alloc(row * size, 255);
  for (let y = 0; y < size; y++) {
    raw[y * row] = 0; // filter: none
    const my = Math.floor(y / scale) - quiet;
    if (my < 0 || my >= n) continue;
    for (let x = 0; x < size; x++) {
      const mx = Math.floor(x / scale) - quiet;
      if (mx >= 0 && mx < n && qr.isDark(my, mx)) raw[y * row + 1 + x] = 0;
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(size, 0);
  ihdr.writeUInt32BE(size, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 0; // greyscale
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}
