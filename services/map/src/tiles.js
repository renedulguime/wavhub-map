// Serves vector tiles straight out of a single PMTiles archive on disk.
import fs from 'node:fs';
import { PMTiles, Compression } from 'pmtiles';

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
    const tile = await this.archive.getZxy(z, x, y);
    if (!tile?.data) return null;
    const data = Buffer.from(tile.data);
    // pmtiles may hand back still-compressed bytes; detect gzip magic to set headers right
    const gzip = data.length > 2 && data[0] === 0x1f && data[1] === 0x8b;
    return { data, gzip };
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
