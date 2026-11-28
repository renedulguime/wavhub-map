#!/usr/bin/env node
// Extracts the map label fonts (Noto Sans Regular/Bold/Italic glyph PBFs) to dist/fonts and packs dist/fonts.tar.gz.
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { root, download, FONTS_URL } from './common.mjs';

const FONTS = ['Noto Sans Regular', 'Noto Sans Bold', 'Noto Sans Italic'];
const sources = path.join(root, 'data', 'sources');
const dist = path.join(root, 'data', 'dist');
const zip = path.join(sources, 'fonts.zip');
const tmp = path.join(root, 'data', 'tmp', 'fonts');

await download(FONTS_URL, zip);
fs.rmSync(tmp, { recursive: true, force: true });
fs.mkdirSync(tmp, { recursive: true });
execFileSync('unzip', ['-q', '-o', zip, ...FONTS.map((f) => `${f}/*`), '-d', tmp], { stdio: 'inherit' });

const out = path.join(dist, 'fonts');
fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(out, { recursive: true });
for (const f of FONTS) fs.cpSync(path.join(tmp, f), path.join(out, f), { recursive: true });
execFileSync('tar', ['-czf', 'fonts.tar.gz', 'fonts'], { cwd: dist, stdio: 'inherit' });
console.log(`Fonts ready: ${out} and ${path.join(dist, 'fonts.tar.gz')}`);
