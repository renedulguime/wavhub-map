import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';

export const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const PBF_URL = 'https://download.geofabrik.de/asia/philippines/philippines-latest.osm.pbf';
export const PHOTON_DUMP_URL =
  'https://download1.graphhopper.com/public/asia/philippines/photon-dump-philippines-1.0-latest.jsonl.zst';
export const FONTS_URL = 'https://github.com/openmaptiles/fonts/releases/download/v2.0/v2.0.zip';

/** --name=value command line flags; a bare --name returns true. */
export function arg(name, fallback) {
  const hit = process.argv.find((a) => a === `--${name}` || a.startsWith(`--${name}=`));
  if (!hit) return fallback;
  return hit.includes('=') ? hit.slice(hit.indexOf('=') + 1) : true;
}

export async function download(url, dest, { force = false } = {}) {
  if (!force && fs.existsSync(dest) && fs.statSync(dest).size > 0) return dest;
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  console.log(`Downloading ${url}`);
  const res = await fetch(url, { headers: { 'user-agent': 'wavhub-map-builder/1.0' } });
  if (!res.ok) throw new Error(`Download failed ${res.status} ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
  return dest;
}
