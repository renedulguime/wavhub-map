// Downloads the weekly WAVHub data build (tiles, search index, fonts) into DATA_DIR if missing.
// Runs at Docker build time (baked into the image) and again at startup as a fallback.
import fs from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { Readable } from 'node:stream';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const FILES = ['ph.pmtiles', 'search.db', 'fonts.tar.gz', 'transit.db', 'admin.db'];
const OPTIONAL = new Set(['transit.db', 'admin.db']); // not every data release has these

async function fetchTo(url, dest) {
  const res = await fetch(url, { redirect: 'follow', headers: { 'user-agent': 'wavhub-map/1.0' } });
  if (!res.ok) throw new Error(`${res.status} ${url}`);
  const tmp = `${dest}.part`;
  await pipeline(Readable.fromWeb(res.body), fs.createWriteStream(tmp));
  fs.renameSync(tmp, dest);
}

export async function ensureData({ dataDir, dataBaseUrl }, { force = false } = {}) {
  fs.mkdirSync(dataDir, { recursive: true });
  const fontsReady = fs.existsSync(path.join(dataDir, 'fonts', 'Noto Sans Regular', '0-255.pbf'));
  const missing = FILES.filter((f) => force || (f === 'fonts.tar.gz' ? !fontsReady : !fs.existsSync(path.join(dataDir, f))));
  if (!missing.length) return;
  if (!dataBaseUrl) {
    console.warn(`Missing data (${missing.join(', ')}) and DATA_BASE_URL is not set. Build it with scripts/ or set DATA_BASE_URL.`);
    return;
  }
  const base = dataBaseUrl.replace(/\/$/, '');
  for (const f of missing) {
    const dest = path.join(dataDir, f);
    console.log(`Downloading ${base}/${f}`);
    try {
      await fetchTo(`${base}/${f}`, dest);
    } catch (e) {
      if (!OPTIONAL.has(f)) throw e;
      console.warn(`Optional data file ${f} not available (${e.message}) - continuing without it`);
      continue;
    }
    if (f === 'fonts.tar.gz') {
      execFileSync('tar', ['-xzf', dest, '-C', dataDir]);
      fs.rmSync(dest);
    }
  }
  console.log('Data ready.');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { config } = await import('./config.js');
  await ensureData(config, { force: process.argv.includes('--force') });
}
