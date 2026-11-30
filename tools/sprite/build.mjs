#!/usr/bin/env node
// Builds the WAVHub POI icon sprite: a coloured badge with a white Maki glyph (Maki icons are CC0).
// Output: services/map/public/sprite/wavhub.{json,png} and wavhub@2x.{json,png}
// Usage: cd tools/sprite && npm install && node build.mjs
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Resvg } from '@resvg/resvg-js';
import { PNG } from 'pngjs';
import { indexedPng } from './indexed-png.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const makiDir = path.join(here, 'node_modules', '@mapbox', 'maki', 'icons');
const outDir = path.join(here, '..', '..', 'services', 'map', 'public', 'sprite');

const COLORS = {
  health: '#e5484d', food: '#f08c00', shop: '#3b82f6', money: '#5b6bd6', lodging: '#d6409f',
  green: '#2f9e44', transit: '#1c7ed6', civic: '#5f6b7a', edu: '#b7791f', sight: '#0c9aa8',
  faith: '#7c6f64', car: '#475569', water: '#1098ad', default: '#6b7280',
};

// OpenMapTiles poi class / subclass (and plain OSM values) -> [maki icon, colour group]
const ICONS = {
  default: ['circle', 'default'],
  // health
  hospital: ['hospital', 'health'], clinic: ['hospital', 'health'], doctors: ['doctor', 'health'],
  dentist: ['dentist', 'health'], pharmacy: ['pharmacy', 'health'], veterinary: ['veterinary', 'health'],
  // food & drink
  restaurant: ['restaurant', 'food'], fast_food: ['fast-food', 'food'], food_court: ['restaurant', 'food'],
  cafe: ['cafe', 'food'], bar: ['bar', 'food'], pub: ['beer', 'food'], beer: ['beer', 'food'],
  biergarten: ['beer', 'food'], ice_cream: ['ice-cream', 'food'], bakery: ['bakery', 'food'],
  nightclub: ['nightclub', 'food'],
  // shopping
  shop: ['shop', 'shop'], mall: ['shop', 'shop'], department_store: ['shop', 'shop'],
  grocery: ['grocery', 'shop'], supermarket: ['grocery', 'shop'], marketplace: ['grocery', 'shop'],
  convenience: ['convenience', 'shop'], clothing_store: ['clothing-store', 'shop'], clothes: ['clothing-store', 'shop'],
  alcohol_shop: ['alcohol-shop', 'shop'], hardware: ['hardware', 'shop'], doityourself: ['hardware', 'shop'],
  furniture: ['furniture', 'shop'], mobile_phone: ['mobile-phone', 'shop'], electronics: ['mobile-phone', 'shop'],
  florist: ['florist', 'shop'], jewelry: ['jewelry-store', 'shop'], optician: ['optician', 'shop'],
  hairdresser: ['hairdresser', 'shop'], beauty: ['hairdresser', 'shop'], laundry: ['laundry', 'shop'],
  gift: ['gift', 'shop'], shoes: ['shoe', 'shop'], music: ['music', 'shop'],
  // money & services
  bank: ['bank', 'money'], atm: ['bank', 'money'], bureau_de_change: ['bank', 'money'],
  money_transfer: ['bank', 'money'], post: ['post', 'money'], post_office: ['post', 'money'],
  // lodging
  lodging: ['lodging', 'lodging'], hotel: ['lodging', 'lodging'], motel: ['lodging', 'lodging'],
  guest_house: ['lodging', 'lodging'], hostel: ['lodging', 'lodging'], resort: ['lodging', 'lodging'],
  // parks, sport, nature
  park: ['park', 'green'], garden: ['garden', 'green'], playground: ['playground', 'green'],
  pitch: ['pitch', 'green'], sports_centre: ['fitness-centre', 'green'], fitness_centre: ['fitness-centre', 'green'],
  stadium: ['stadium', 'green'], golf: ['golf', 'green'], golf_course: ['golf', 'green'],
  campsite: ['campsite', 'green'], camp_site: ['campsite', 'green'], picnic_site: ['picnic-site', 'green'],
  dog_park: ['dog-park', 'green'], zoo: ['zoo', 'green'], cemetery: ['cemetery', 'green'],
  basketball: ['basketball', 'green'], soccer: ['soccer', 'green'], tennis: ['tennis', 'green'],
  swimming: ['swimming', 'water'], swimming_pool: ['swimming', 'water'], water_park: ['swimming', 'water'],
  beach: ['beach', 'water'], harbor: ['harbor', 'water'], marina: ['harbor', 'water'],
  drinking_water: ['drinking-water', 'water'],
  // transport
  bus: ['bus', 'transit'], bus_stop: ['bus', 'transit'], bus_station: ['bus', 'transit'],
  railway: ['rail', 'transit'], station: ['rail', 'transit'], halt: ['rail', 'transit'],
  subway: ['rail-metro', 'transit'], tram_stop: ['rail-light', 'transit'],
  ferry_terminal: ['ferry', 'transit'], airport: ['airport', 'transit'], aerodrome: ['airport', 'transit'],
  aerialway: ['aerialway', 'transit'], taxi: ['taxi', 'transit'], bicycle_rental: ['bicycle-share', 'transit'],
  // cars
  fuel: ['fuel', 'car'], charging_station: ['charging-station', 'car'], parking: ['parking', 'car'],
  car: ['car', 'car'], car_repair: ['car-repair', 'car'], car_rental: ['car-rental', 'car'],
  car_wash: ['car', 'car'], motorcycle: ['scooter', 'car'], toll_booth: ['toll', 'car'],
  // civic
  police: ['police', 'civic'], fire_station: ['fire-station', 'civic'], town_hall: ['town-hall', 'civic'],
  townhall: ['town-hall', 'civic'], courthouse: ['town-hall', 'civic'], embassy: ['embassy', 'civic'],
  prison: ['prison', 'civic'], community_centre: ['residential-community', 'civic'],
  public_building: ['building-alt1', 'civic'], office: ['commercial', 'civic'], toilets: ['toilet', 'civic'],
  information: ['information', 'civic'], recycling: ['recycling', 'civic'], telephone: ['telephone', 'civic'],
  shelter: ['shelter', 'civic'], entrance: ['entrance', 'civic'],
  // education
  school: ['school', 'edu'], kindergarten: ['school', 'edu'], college: ['college', 'edu'],
  university: ['college', 'edu'], library: ['library', 'edu'],
  // sights & culture
  attraction: ['attraction', 'sight'], museum: ['museum', 'sight'], monument: ['monument', 'sight'],
  memorial: ['monument', 'sight'], castle: ['castle', 'sight'], ruins: ['historic', 'sight'],
  viewpoint: ['viewpoint', 'sight'], art_gallery: ['art-gallery', 'sight'], gallery: ['art-gallery', 'sight'],
  cinema: ['cinema', 'sight'], theatre: ['theatre', 'sight'], theme_park: ['amusement-park', 'sight'],
  casino: ['casino', 'sight'], lighthouse: ['lighthouse', 'sight'], landmark: ['landmark', 'sight'],
  // faith
  place_of_worship: ['place-of-worship', 'faith'], christian: ['religious-christian', 'faith'],
  muslim: ['religious-muslim', 'faith'], buddhist: ['religious-buddhist', 'faith'],
};

const SIZE = 22; // CSS pixels of one badge
const COLS = 12;

function badgeSvg(icon, color, ratio) {
  const src = fs.readFileSync(path.join(makiDir, `${icon}.svg`), 'utf8');
  const inner = src.slice(src.indexOf('>', src.indexOf('<svg')) + 1, src.lastIndexOf('</svg>'));
  const glyph = 13; // glyph box inside the badge
  const scale = glyph / 15;
  const pad = (SIZE - glyph) / 2;
  const px = SIZE * ratio;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 ${SIZE} ${SIZE}">
    <circle cx="${SIZE / 2}" cy="${SIZE / 2}" r="${SIZE / 2 - 1}" fill="${color}" stroke="#ffffff" stroke-width="1.5"/>
    <g transform="translate(${pad} ${pad}) scale(${scale})" fill="#ffffff">${inner}</g>
  </svg>`;
}

// Icons that are not badges. "oneway" points along +x, the direction MapLibre lays symbols along a line.
const RAW = {
  oneway: (px) => `<svg xmlns="http://www.w3.org/2000/svg" width="${px}" height="${px}" viewBox="0 0 22 22">
    <path d="M3 11h13M11.5 6l5 5-5 5" fill="none" stroke="#ffffff" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>
    <path d="M3 11h13M11.5 6l5 5-5 5" fill="none" stroke="#5f6b7a" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"/>
  </svg>`,
};

fs.mkdirSync(outDir, { recursive: true });
const names = [...Object.keys(ICONS), ...Object.keys(RAW)];
for (const ratio of [1, 2]) {
  const cell = SIZE * ratio;
  const rows = Math.ceil(names.length / COLS);
  const sheet = new PNG({ width: COLS * cell, height: rows * cell });
  const index = {};
  names.forEach((name, i) => {
    let svg;
    if (RAW[name]) svg = RAW[name](cell);
    else {
      const [icon, group] = ICONS[name];
      if (!fs.existsSync(path.join(makiDir, `${icon}.svg`))) throw new Error(`Maki icon not found: ${icon} (for ${name})`);
      svg = badgeSvg(icon, COLORS[group], ratio);
    }
    // no text in these icons: skipping system fonts makes each render milliseconds instead of ~0.7 s
    const png = PNG.sync.read(new Resvg(svg, { font: { loadSystemFonts: false } }).render().asPng());
    const x = (i % COLS) * cell;
    const y = Math.floor(i / COLS) * cell;
    PNG.bitblt(png, sheet, 0, 0, cell, cell, x, y);
    index[RAW[name] ? name : `poi-${name}`] = { x, y, width: cell, height: cell, pixelRatio: ratio };
  });
  const suffix = ratio === 1 ? '' : '@2x';
  fs.writeFileSync(path.join(outDir, `wavhub${suffix}.png`), indexedPng(sheet)); // palette PNG: same look, a fraction of the bytes
  fs.writeFileSync(path.join(outDir, `wavhub${suffix}.json`), JSON.stringify(index));
  console.log(`wavhub${suffix}: ${names.length} icons, ${sheet.width}x${sheet.height}px`);
}
