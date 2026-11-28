// Serves vector tiles straight out of a single PMTiles archive on disk.
import fs from 'node:fs';
import { PMTiles, Compression, findTile, zxyToTileId } from 'pmtiles';

class FileSource {
  constructor(file) {
    this.file = file;
    this.fd = fs.openSync(file, 'r');
  }
  getKey() {
    return this.file;
  }
  async getBytes(offset, length) {
    const buf = Buffer.alloc(length);
    await new Promise((resolve, reject) =>
      fs.read(this.fd, buf, 0, length, offset, (err) => (err ? reject(err) : resolve())),
    );
    return { data: buf.buffer.slice(buf.byteOffset, buf.byteOffset + length) };
  }
  close() {
    try { fs.closeSync(this.fd); } catch { /* already closed */ }
  }
}

export class TileStore {
  constructor(file) {
    this.file = file;
    this.source = null;
    this.archive = null;
    this.header = null;
    this.metadata = null;
  }

  async open() {
    if (!fs.existsSync(this.file)) return false;
    this.close();
    this.source = new FileSource(this.file);
    this.archive = new PMTiles(this.source);
    this.header = await this.archive.getHeader();
    this.metadata = await this.archive.getMetadata();
    return true;
  }

  close() {
    this.source?.close();
    this.source = this.archive = this.header = this.metadata = null;
  }

  get ready() {
    return !!this.archive;
  }

  /** Returns { data: Buffer, gzip: boolean } or null when the tile is empty. */
  async get(z, x, y) {
    if (!this.archive) return null;
    if (z < this.header.minZoom || z > this.header.maxZoom) return null;
    // Walk the PMTiles directories ourselves and return the tile bytes exactly as stored (gzip).
    // PMTiles.getZxy() would gunzip every tile, making responses ~50% bigger on the wire.
    const h = this.header;
    const tileId = zxyToTileId(z, x, y);
    let offset = h.rootDirectoryOffset;
    let length = h.rootDirectoryLength;
    for (let depth = 0; depth <= 3; depth++) {
      const directory = await this.archive.cache.getDirectory(this.source, offset, length, h);
      const entry = findTile(directory, tileId);
      if (!entry) return null;
      if (entry.runLength > 0) {
        const res = await this.source.getBytes(h.tileDataOffset + entry.offset, entry.length);
        const data = Buffer.from(res.data);
        const gzip = data.length > 2 && data[0] === 0x1f && data[1] === 0x8b;
        return { data, gzip };
      }
      offset = h.leafDirectoryOffset + entry.offset;
      length = entry.length;
    }
    return null;
  }

  tilejson(baseUrl) {
    const h = this.header;
    const m = this.metadata || {};
    return {
      tilejson: '3.0.0',
      name: m.name || 'WAVHub Philippines',
      description: m.description || 'OpenStreetMap Philippines vector tiles (OpenMapTiles schema)',
      attribution: '© WAVHub · © OpenStreetMap contributors',
      scheme: 'xyz',
      tiles: [`${baseUrl}/tiles/{z}/{x}/{y}.pbf`],
      minzoom: h?.minZoom ?? 0,
      maxzoom: h?.maxZoom ?? 14,
      bounds: h ? [h.minLon, h.minLat, h.maxLon, h.maxLat] : undefined,
      center: h ? [h.centerLon, h.centerLat, h.centerZoom] : undefined,
      vector_layers: m.vector_layers || [],
    };
  }
}

export { Compression };
