// Writes an RGBA image as an 8-bit palette PNG (with transparency). The icon sheet has only a few
// hundred distinct colours, so this is a third to a tenth of the size of a truecolour PNG and looks
// the same. No dependencies beyond Node.
import zlib from 'node:zlib';

const CRC = new Uint32Array(256).map((_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
function crc32(buf) { let c = 0xffffffff; for (const b of buf) c = CRC[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function chunk(type, data) {
  const head = Buffer.alloc(8);
  head.writeUInt32BE(data.length, 0);
  head.write(type, 4, 'ascii');
  const tail = Buffer.alloc(4);
  tail.writeUInt32BE(crc32(Buffer.concat([head.subarray(4), data])), 0);
  return Buffer.concat([head, data, tail]);
}

/**
 * @param {{width:number,height:number,data:Buffer}} image RGBA pixels (4 bytes each)
 * @returns {Buffer} PNG file
 */
export function indexedPng({ width, height, data }) {
  // count colours; fully transparent pixels are one colour whatever their RGB
  const counts = new Map();
  const keyAt = (i) => (data[i + 3] === 0 ? 0 : data.readUInt32BE(i));
  for (let i = 0; i < data.length; i += 4) { const k = keyAt(i); counts.set(k, (counts.get(k) || 0) + 1); }
  // the 256 most used colours make the palette; rarer ones take the closest of those
  const ranked = [...counts.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => k);
  const palette = ranked.slice(0, 256);
  const rgba = (k) => [(k >>> 24) & 255, (k >>> 16) & 255, (k >>> 8) & 255, k & 255];
  const indexOf = new Map(palette.map((k, i) => [k, i]));
  for (const k of ranked.slice(256)) {
    const [r, g, b, a] = rgba(k);
    let best = 0, bestD = Infinity;
    palette.forEach((p, i) => {
      const [pr, pg, pb, pa] = rgba(p);
      // colour differences count for less where the pixel is nearly transparent anyway
      const w = Math.max(a, pa) / 255;
      const d = ((r - pr) ** 2 + (g - pg) ** 2 + (b - pb) ** 2) * w + (a - pa) ** 2 * 2;
      if (d < bestD) { bestD = d; best = i; }
    });
    indexOf.set(k, best);
  }
  // scanlines: filter byte 0 + one palette index per pixel
  const raw = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) {
    for (let x = 0; x < width; x++) raw[y * (width + 1) + 1 + x] = indexOf.get(keyAt((y * width + x) * 4));
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 3; // palette
  const plte = Buffer.from(palette.flatMap((k) => rgba(k).slice(0, 3)));
  const trns = Buffer.from(palette.map((k) => rgba(k)[3]));
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', ihdr), chunk('PLTE', plte), chunk('tRNS', trns),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })), chunk('IEND', Buffer.alloc(0)),
  ]);
}
