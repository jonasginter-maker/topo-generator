// Kartendaten aus Vektorkacheln (OpenFreeMap, OpenMapTiles-Schema) statt Overpass-Abfragen.
// Kacheln sind vorberechnet, werden parallel geladen und im Browser gespeichert.
// Quelle: OpenFreeMap © OpenMapTiles Data from OpenStreetMap

const TILEJSON = 'https://tiles.openfreemap.org/planet';
const Z = 14;          // höchste Zoomstufe mit allen Gebäuden
const D2R = Math.PI / 180;

// ---------------------------------------------------------------- minimal protobuf / MVT decoder
function reader(buf) {
  let p = 0; const b = buf;
  const varint = () => { let r = 0, s = 0, x; do { x = b[p++]; if (s < 28) r |= (x & 0x7f) << s; else r += (x & 0x7f) * 2 ** s; s += 7; } while (x & 0x80); return r >>> 0 === r ? r : r; };
  return {
    get pos() { return p; }, set pos(v) { p = v; }, end: b.length,
    varint, tag() { const t = varint(); return [t >>> 3, t & 7]; },
    bytes() { const n = varint(); const o = b.subarray(p, p + n); p += n; return o; },
    skip(wt) { if (wt === 0) varint(); else if (wt === 1) p += 8; else if (wt === 2) p += varint(); else if (wt === 5) p += 4; else throw new Error('pbf wire type ' + wt); },
    f32() { const v = new DataView(b.buffer, b.byteOffset + p, 4).getFloat32(0, true); p += 4; return v; },
    f64() { const v = new DataView(b.buffer, b.byteOffset + p, 8).getFloat64(0, true); p += 8; return v; },
  };
}
const td = new TextDecoder();
function packed(bytes) { const r = reader(bytes), o = []; while (r.pos < r.end) o.push(r.varint()); return o; }
function value(bytes) {
  const r = reader(bytes);
  while (r.pos < r.end) {
    const [f, wt] = r.tag();
    if (f === 1) return td.decode(r.bytes());
    if (f === 2) return r.f32();
    if (f === 3) return r.f64();
    if (f === 4 || f === 5) return r.varint();
    if (f === 6) { const v = r.varint(); return (v >>> 1) ^ -(v & 1); }
    if (f === 7) return !!r.varint();
    r.skip(wt);
  }
  return null;
}
// returns {layerName: [{type, tags, geom: [[x,y,x,y,...] rings/lines], extent}]}
export function decodeMVT(buf, want) {
  const out = {}, r = reader(buf);
  while (r.pos < r.end) {
    const [f, wt] = r.tag();
    if (f !== 3) { r.skip(wt); continue; }
    const L = reader(r.bytes()); let name = '', extent = 4096; const keys = [], vals = [], feats = [];
    while (L.pos < L.end) {
      const [g, w] = L.tag();
      if (g === 1) name = td.decode(L.bytes());
      else if (g === 2) feats.push(L.bytes());
      else if (g === 3) keys.push(td.decode(L.bytes()));
      else if (g === 4) vals.push(value(L.bytes()));
      else if (g === 5) extent = L.varint();
      else L.skip(w);
    }
    if (want && !want.has(name)) continue;
    out[name] = feats.map(fb => {
      const F = reader(fb); let type = 0, tags = [], geo = [];
      while (F.pos < F.end) {
        const [h, w] = F.tag();
        if (h === 2) tags = packed(F.bytes()); else if (h === 3) type = F.varint(); else if (h === 4) geo = packed(F.bytes()); else F.skip(w);
      }
      const t = {}; for (let i = 0; i < tags.length; i += 2) t[keys[tags[i]]] = vals[tags[i + 1]];
      const rings = []; let x = 0, y = 0, cur = null;
      for (let i = 0; i < geo.length;) {
        const c = geo[i++], cmd = c & 7, n = c >> 3;
        if (cmd === 7) { if (cur && cur.length >= 2) cur.push(cur[0], cur[1]); continue; }
        for (let k = 0; k < n; k++) {
          const dx = geo[i++], dy = geo[i++]; x += (dx >>> 1) ^ -(dx & 1); y += (dy >>> 1) ^ -(dy & 1);
          if (cmd === 1) { cur = [x, y]; rings.push(cur); } else cur.push(x, y);
        }
      }
      return { type, tags: t, rings, extent };
    });
  }
  return out;
}

// ---------------------------------------------------------------- tile loading with persistent cache
let tileUrl = null;
async function tileTemplate() {
  if (tileUrl) return tileUrl;
  const r = await fetch(TILEJSON); if (!r.ok) throw new Error('Vektorkacheln nicht erreichbar (' + r.status + ')');
  const j = await r.json(); if (!j.tiles || !j.tiles[0]) throw new Error('Vektorkacheln: keine Kachel-Adresse');
  return tileUrl = j.tiles[0];
}
async function gunzipIfNeeded(u8) {
  if (u8[0] === 0x1f && u8[1] === 0x8b) return new Uint8Array(await new Response(new Blob([u8]).stream().pipeThrough(new DecompressionStream('gzip'))).arrayBuffer());
  return u8;
}

const lon2tx = (lon, z) => (lon + 180) / 360 * 2 ** z;
const lat2ty = (lat, z) => (1 - Math.log(Math.tan(lat * D2R) + 1 / Math.cos(lat * D2R)) / Math.PI) / 2 * 2 ** z;
const ty2lat = (ty, z) => { const n = Math.PI - 2 * Math.PI * ty / 2 ** z; return 180 / Math.PI * Math.atan(Math.sinh(n)); };

const WANT = new Set(['transportation', 'building', 'water', 'waterway', 'landcover', 'landuse', 'aeroway', 'park']);
const PARK = new Set(['park', 'garden', 'recreation_ground', 'golf_course', 'village_green', 'playground']);   // laser: green areas in the city
const SETTL = new Set(['residential', 'commercial', 'industrial', 'retail']);
const RAIL = new Set(['rail', 'narrow_gauge', 'light_rail']);

// cache: {get(key) -> Uint8Array|undefined, put(key, Uint8Array)}
export async function fetchVT(frame, opt, progress, cache) {
  const b = frame.bbox(), tpl = await tileTemplate();
  const x0 = Math.floor(lon2tx(b.w, Z)), x1 = Math.floor(lon2tx(b.e, Z)), y0 = Math.floor(lat2ty(b.n, Z)), y1 = Math.floor(lat2ty(b.s, Z));
  const jobs = []; for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) jobs.push([x, y]);
  const feats = { roads: [], wlines: [], wareas: [], forest: [], settl: [], bld: [], rail: [], apron: [], park: [], footbridge: [], sport: [] };
  let done = 0, fromCache = 0;
  const one = async ([tx, ty]) => {
    const key = `vt:${Z}/${tx}/${ty}`;
    let u8 = await cache.get(key);
    if (u8) fromCache++;
    else {
      const url = tpl.replace('{z}', Z).replace('{x}', tx).replace('{y}', ty);
      for (let a = 0; ; a++) {
        try { const r = await fetch(url); if (r.status === 404 || r.status === 204) { u8 = new Uint8Array(0); break; } if (!r.ok) throw new Error('HTTP ' + r.status); u8 = await gunzipIfNeeded(new Uint8Array(await r.arrayBuffer())); break; }
        catch (e) { if (a >= 4) throw new Error('Vektorkachel nicht ladbar (' + e.message + ')'); await new Promise(s => setTimeout(s, 1000 * 2 ** a)); }
      }
      await cache.put(key, u8);
    }
    if (u8.length) addTile(decodeMVT(u8, WANT), tx, ty, frame, opt, feats);
    done++; progress && progress(`Lade Kartenkacheln ${done}/${jobs.length}`, done / jobs.length);
  };
  const pool = 8; let k = 0;
  await Promise.all(Array.from({ length: pool }, async () => { while (k < jobs.length) await one(jobs[k++]); }));
  return { feats, tiles: jobs.length, fromCache };
}

function addTile(L, tx, ty, frame, opt, feats) {
  // tile pixel -> frame metres
  const proj = (ring, ext) => {
    const a = new Float64Array(ring.length);
    for (let i = 0; i < ring.length; i += 2) {
      const lon = (tx + ring[i] / ext) / 2 ** Z * 360 - 180, lat = ty2lat(ty + ring[i + 1] / ext, Z);
      const [x, y] = frame.toXY(lat, lon); a[i] = x; a[i + 1] = y;
    }
    return a;
  };
  const polys = f => f.rings.filter(r => r.length >= 6).map(r => ({ outer: true, p: proj(r, f.extent) }));
  const lines = (f, k, list) => { for (const r of f.rings) if (r.length >= 4) list.push({ k, p: proj(r, f.extent) }); };
  for (const f of L.transportation || []) {
    const t = f.tags, c = t.class; if (t.brunnel === 'tunnel' || f.type !== 2) continue;
    if ((c === 'rail' || c === 'transit') && RAIL.has(t.subclass) && !t.service) { lines(f, t.subclass === 'rail' ? 'rail' : 'light_rail', feats.rail); continue; }
    let k = null;
    if (c === 'motorway' || c === 'trunk' || c === 'primary' || c === 'secondary' || c === 'tertiary') k = t.ramp ? c + '_link' : c;
    else if (c === 'minor') k = 'residential';
    // foot/cycle bridges and paths over weirs (Weserwehr): only used by the laser as a wooden bar across the water
    else if ((c === 'path' || c === 'track' || c === 'service') && t.brunnel === 'bridge') { lines(f, 'footbridge', feats.footbridge); continue; }
    if (k) for (const r of f.rings) if (r.length >= 4) feats.roads.push({ k, p: proj(r, f.extent), b: t.brunnel === 'bridge', o: t.oneway === 1 || t.oneway === -1 });
  }
  for (const f of L.aeroway || []) {
    const c = f.tags.class;
    if (f.type === 2 && (c === 'runway' || c === 'taxiway')) lines(f, c, feats.roads);
    else if (f.type === 3 && (c === 'apron' || c === 'runway' || c === 'taxiway')) { const pp = polys(f); pp.k = c; feats.apron.push(pp); }
  }
  for (const f of L.water || []) if (f.type === 3 && f.tags.class !== 'swimming_pool' && f.tags.brunnel !== 'tunnel') { const pp = polys(f); pp.k = f.tags.class; feats.wareas.push(pp); }
  for (const f of L.waterway || []) {
    const t = f.tags; if (f.type !== 2 || t.brunnel === 'tunnel') continue;
    if (t.class === 'river' || ((t.class === 'stream' || t.class === 'canal') && t.name)) lines(f, t.class, feats.wlines);
  }
  for (const f of L.landcover || []) { if (f.type !== 3) continue; if (f.tags.class === 'wood') feats.forest.push(polys(f)); else if (PARK.has(f.tags.subclass)) feats.park.push(polys(f)); }
  for (const f of L.park || []) if (f.type === 3 && PARK.has(f.tags.class)) feats.park.push(polys(f));
  for (const f of L.landuse || []) if (f.type === 3 && f.tags.class === 'cemetery') feats.park.push(polys(f));
  // sports grounds (laser: scored outline)
  for (const f of L.landuse || []) if (f.type === 3 && (f.tags.class === 'pitch' || f.tags.class === 'stadium' || f.tags.class === 'track')) feats.sport.push(polys(f));
  for (const f of L.park || []) if (f.type === 3 && (f.tags.class === 'pitch' || f.tags.class === 'stadium' || f.tags.class === 'track' || f.tags.class === 'sports_centre')) feats.sport.push(polys(f));
  for (const f of L.landuse || []) if (f.type === 3 && SETTL.has(f.tags.class)) feats.settl.push(polys(f));
  if (opt.buildings) for (const f of L.building || []) if (f.type === 3) { const pp = polys(f), h = +f.tags.render_height; if (h > 0) pp.h = h; feats.bld.push(pp); }
}
