// Coarse grid cells (~22 km) stored as a term in the full-text index, so "near me" searches are a
// cheap term intersection instead of a spatial join over every text match.
const SIZE = 0.2; // degrees

const ix = (lon) => Math.floor((lon - 100) / SIZE);
const iy = (lat) => Math.floor((lat + 10) / SIZE);
const name = (x, y) => `gc${x}x${y}`;

export const cellOf = (lon, lat) => name(ix(lon), iy(lat));

/** The cell containing the point plus its 8 neighbours. */
export function cellsAround(lon, lat) {
  const x = ix(lon);
  const y = iy(lat);
  const out = [];
  for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) out.push(name(x + dx, y + dy));
  return out;
}
