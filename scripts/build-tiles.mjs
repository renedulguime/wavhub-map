#!/usr/bin/env node
// Builds dist/ph.pmtiles (OpenMapTiles schema, z0-14) from the Philippines OSM extract with Planetiler.
// Usage: node scripts/build-tiles.mjs [--java=path/to/java] [--xmx=3g]
// Requires Java 21+. Downloads Planetiler, the OSM extract and the Natural Earth / water polygon helpers if missing.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { root, arg, download, PBF_URL } from './common.mjs';

const PLANETILER_URL = 'https://github.com/onthegomap/planetiler/releases/download/v0.10.2/planetiler.jar';

const dataDir = path.join(root, 'data');
const sources = path.join(dataDir, 'sources');
const dist = path.join(dataDir, 'dist');
const jar = path.join(dataDir, 'tools', 'planetiler.jar');
const pbf = path.join(sources, 'philippines-latest.osm.pbf');
const out = path.join(dist, 'ph.pmtiles');
const tmpOut = path.join(dist, 'ph.building.pmtiles');

fs.mkdirSync(sources, { recursive: true });
fs.mkdirSync(dist, { recursive: true });
await download(PLANETILER_URL, jar);
if (!fs.existsSync(pbf) || arg('refresh')) await download(PBF_URL, pbf, { force: true });

const java = arg('java', 'java');
const args = [
  `-Xmx${arg('xmx', '3g')}`,
  '-jar', jar,
  `--osm-path=${pbf}`,
  '--download',
  `--download-dir=${sources}`,
  `--tmpdir=${path.join(dataDir, 'tmp')}`,
  `--output=${tmpOut}`,
  '--force',
  '--maxzoom=14',
  '--render-maxzoom=14',
  // English + Filipino + Cebuano names alongside local names
  '--languages=en,tl,fil,ceb',
  '--name=WAVHub Philippines',
  '--description=WAVHub OpenStreetMap Philippines (OpenMapTiles schema)',
  '--attribution=© WAVHub · © OpenStreetMap contributors',
  '--bounds=114.0,4.2,127.2,21.4',
  // keep small details like footpaths, building parts and house numbers
  '--transportation_z13_paths=true',
  '--building_merge_z13=true',
];

console.log(`> ${java} ${args.join(' ')}`);
const code = await new Promise((resolve) => {
  const p = spawn(java, args, { cwd: dataDir, stdio: 'inherit' });
  p.on('exit', resolve);
});
if (code !== 0) {
  console.error(`Planetiler failed with exit code ${code}`);
  process.exit(code || 1);
}
fs.renameSync(tmpOut, out);
console.log(`Tiles ready: ${out} (${(fs.statSync(out).size / 1e6).toFixed(1)} MB)`);
