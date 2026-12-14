// Datenquellen: Ortssuche (Nominatim), Höhen (AWS Terrain Tiles, Terrarium), Karte (OpenStreetMap / Overpass)
const R = 6371008.8, D2R = Math.PI / 180;

// local frame: wM x hM metres around the centre (x east, y north)
export function makeFrame(lat0, lon0, wM, hM = wM) {
  const k = Math.cos(lat0 * D2R);
  return {
    lat0, lon0, wM, hM, sideM: wM, hx: wM / 2, hy: hM / 2,
    toXY: (lat, lon) => [R * (lon - lon0) * D2R * k, R * (lat - lat0) * D2R],
    toLL: (x, y) => [lat0 + y / R / D2R, lon0 + x / (R * k) / D2R],
    bbox() { const a = wM / 2 * 1.02, b = hM / 2 * 1.02; const [s, w] = this.toLL(-a, -b), [n, e] = this.toLL(a, b); return { s, w, n, e }; }
  };
}

export async function geocode(q) {
  const u = 'https://nominatim.openstreetmap.org/search?format=json&limit=6&accept-language=de&q=' + encodeURIComponent(q);
  const r = await fetch(u, { headers: { 'Accept': 'application/json' } });
  if (!r.ok) throw new Error('Ortssuche nicht erreichbar (' + r.status + ')');
  return (await r.json()).map(x => ({ name: x.display_name, lat: +x.lat, lon: +x.lon }));
}

// ---------------------------------------------------------------- elevation
const TILE = 'https://s3.amazonaws.com/elevation-tiles-prod/terrarium/{z}/{x}/{y}.png';
const lon2tx = (lon, z) => (lon + 180) / 360 * 2 ** z;
const lat2ty = (lat, z) => (1 - Math.log(Math.tan(lat * D2R) + 1 / Math.cos(lat * D2R)) / Math.PI) / 2 * 2 ** z;

export async function fetchDEM(frame, cellM, progress) {
  // zoom: tile pixel ~ cell/1.5, clamp 9..14
  const mpp0 = 156543.03392 * Math.cos(frame.lat0 * D2R);
  let z = Math.round(Math.log2(mpp0 / (cellM / 1.5)));
  z = Math.max(9, Math.min(14, z));
  const bb = frame.bbox();
  const x0 = Math.floor(lon2tx(bb.w, z)), x1 = Math.floor(lon2tx(bb.e, z));
  const y0 = Math.floor(lat2ty(bb.n, z)), y1 = Math.floor(lat2ty(bb.s, z));
  const nx = x1 - x0 + 1, ny = y1 - y0 + 1, Wm = nx * 256, Hm = ny * 256;
  const mos = new Float32Array(Wm * Hm);
  let done = 0; const total = nx * ny;
  const jobs = [];
  for (let ty = y0; ty <= y1; ty++) for (let tx = x0; tx <= x1; tx++) jobs.push([tx, ty]);
  const one = async ([tx, ty]) => {
    const url = TILE.replace('{z}', z).replace('{x}', tx).replace('{y}', ty);
    let blob;
    for (let a = 0; a < 3; a++) {
      try { const r = await fetch(url); if (r.status === 404) { blob = null; break; } if (!r.ok) throw new Error(r.status); blob = await r.blob(); break; }
      catch (e) { if (a === 2) throw new Error('Höhendaten nicht erreichbar: ' + e.message); await new Promise(s => setTimeout(s, 800 * (a + 1))); }
    }
    if (!blob) { done++; progress && progress(done / total); return; }  // missing tile (e.g. open sea) -> 0 m
    const bmp = await createImageBitmap(blob);
    const cv = new OffscreenCanvas(256, 256), cx = cv.getContext('2d', { willReadFrequently: true });
    cx.drawImage(bmp, 0, 0); const d = cx.getImageData(0, 0, 256, 256).data;
    const ox = (tx - x0) * 256, oy = (ty - y0) * 256;
    for (let j = 0; j < 256; j++) for (let i = 0; i < 256; i++) {
      const p = (j * 256 + i) * 4;
      mos[(oy + j) * Wm + ox + i] = d[p] * 256 + d[p + 1] + d[p + 2] / 256 - 32768;
    }
    done++; progress && progress(done / total);
  };
  const pool = 6; let k = 0;
  await Promise.all(Array.from({ length: pool }, async () => { while (k < jobs.length) await one(jobs[k++]); }));
  return { z, x0, y0, Wm, Hm, mos };
}

export function sampleDEM(dem, frame, W, H) {
  const out = new Float32Array(W * H), cell = frame.wM / W;
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const [lat, lon] = frame.toLL(-frame.hx + (c + 0.5) * cell, frame.hy - (r + 0.5) * cell);
    const fx = (lon2tx(lon, dem.z) - dem.x0) * 256 - 0.5, fy = (lat2ty(lat, dem.z) - dem.y0) * 256 - 0.5;
    const ix = Math.max(0, Math.min(dem.Wm - 2, Math.floor(fx))), iy = Math.max(0, Math.min(dem.Hm - 2, Math.floor(fy)));
    const ax = Math.min(1, Math.max(0, fx - ix)), ay = Math.min(1, Math.max(0, fy - iy)), m = dem.mos, Wm = dem.Wm;
    out[r * W + c] = (m[iy * Wm + ix] * (1 - ax) + m[iy * Wm + ix + 1] * ax) * (1 - ay) + (m[(iy + 1) * Wm + ix] * (1 - ax) + m[(iy + 1) * Wm + ix + 1] * ax) * ay;
  }
  return out;
}

// ---------------------------------------------------------------- OpenStreetMap
const OVERPASS = ['https://overpass-api.de/api/interpreter', 'https://overpass.private.coffee/api/interpreter',
  'https://overpass.kumi.systems/api/interpreter', 'https://maps.mail.ru/osm/tools/overpass/api/interpreter'];
let epStart = 0;
const cache = new Map();  // survives retries within the session
// ---- persistent cache (IndexedDB): every loaded chunk is kept in the browser, so the same area loads instantly next time
const KEEP = ['bridge', 'highway', 'tunnel', 'waterway', 'name', 'natural', 'water', 'landuse', 'building', 'railway', 'service', 'aeroway', 'area', 'height', 'building:levels', 'diameter_crown'];
const slimGeom = g => { const a = new Int32Array(g.length * 2); g.forEach((p, i) => { a[2 * i] = Math.round(p.lat * 1e6); a[2 * i + 1] = Math.round(p.lon * 1e6); }); return a; };
const fatGeom = a => { const g = new Array(a.length / 2); for (let i = 0; i < g.length; i++) g[i] = { lat: a[2 * i] / 1e6, lon: a[2 * i + 1] / 1e6 }; return g; };
function slim(els) {
  return els.map(e => {
    const t = {}; if (e.tags) for (const k of KEEP) if (k in e.tags) t[k] = e.tags[k];
    const o = { type: e.type, id: e.id, tags: t };
    if (e.geometry) o.g = slimGeom(e.geometry); else if (e.lat != null) o.g = slimGeom([e]);
    if (e.members) o.m = e.members.filter(m => m.type === 'way' && m.geometry).map(m => ({ role: m.role, g: slimGeom(m.geometry) }));
    return o;
  });
}
function fat(els) {
  return els.map(e => {
    const o = { type: e.type, id: e.id, tags: e.tags };
    if (e.g) o.geometry = fatGeom(e.g);
    if (e.m) o.members = e.m.map(m => ({ type: 'way', role: m.role, geometry: fatGeom(m.g) }));
    return o;
  });
}
let dbp = null;
const db = () => dbp ||= new Promise((res, rej) => { const r = indexedDB.open('topo-osm', 1); r.onupgradeneeded = () => r.result.createObjectStore('chunks'); r.onsuccess = () => res(r.result); r.onerror = () => rej(r.error); });
async function idb(mode, fn) { try { const d = await db(); return await new Promise((res, rej) => { const tx = d.transaction('chunks', mode), st = tx.objectStore('chunks'), rq = fn(st); tx.oncomplete = () => res(rq && rq.result); tx.onerror = () => rej(tx.error); }); } catch { return undefined; } }
const idbGet = k => idb('readonly', s => s.get(k));
const idbPut = (k, v) => idb('readwrite', s => { s.put({ t: Date.now(), v }, k); });
export const tileCache = { get: async k => { loadedKeys.add(k); const r = await idbGet(k); return r && r.v; }, put: (k, v) => idbPut(k, v) };
export const loadedKeys = new Set();   // chunk keys used by the current area (for the data package)
export async function exportPackage() {
  const out = []; for (const k of loadedKeys) { const r = await idbGet(k); if (r) out.push([k, r.v]); }
  return out;
}
export async function importPackage(list) { let n = 0; for (const [k, v] of list) { await idbPut(k, v); n++; } return n; }
export async function clearCache() { cache.clear(); await idb('readwrite', s => s.clear()); }
async function overpass(q, label, progress, tries = 12, toMs = 180000) {
  loadedKeys.add(q);
  if (cache.has(q)) return cache.get(q);
  const hit = await idbGet(q);
  if (hit) { const els = fat(hit.v); cache.set(q, els); return els; }
  let last;
  for (let a = 0; a < tries; a++) {
    const ep = OVERPASS[(epStart + a) % OVERPASS.length];
    let wait = Math.min(30000, 1500 * 2 ** a);
    try {
      progress && progress(label + (a ? ` (Versuch ${a + 1})` : ''));
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), toMs);
      const r = await fetch(ep, { method: 'POST', body: 'data=' + encodeURIComponent(q), headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, signal: ctl.signal });
      const txt = await r.text(); clearTimeout(to);
      if (r.status === 429) { wait = Math.max(wait, 20000); throw new Error('zu viele Anfragen'); }
      if (!r.ok) throw new Error('Overpass ' + r.status);
      let j;
      try { j = JSON.parse(txt); }
      catch { // overloaded servers answer with an XML/HTML error page instead of JSON
        const m = txt.match(/<remark>([^<]*)<\/remark>|<p><strong[^>]*>Error<\/strong>:([^<]*)/i);
        throw new Error('Server-Antwort: ' + ((m && (m[1] || m[2])) || 'keine Daten').trim().slice(0, 80));
      }
      if (j.remark && /runtime error|timed out|out of memory/i.test(j.remark)) throw new Error('Zeitüberschreitung');
      epStart = (epStart + a) % OVERPASS.length; const els = j.elements || []; cache.set(q, els); await idbPut(q, slim(els)); return els;
    } catch (e) { last = e.name === 'AbortError' ? new Error('Zeitüberschreitung') : e; }
    await new Promise(s => setTimeout(s, wait));
  }
  if (tries < 12) throw new Error('nicht erreichbar (' + (last && last.message) + ')');
  throw new Error('Kartendaten nicht erreichbar (' + (last && last.message) + '). Der OpenStreetMap-Server ist gerade überlastet – bitte in ein paar Minuten erneut „Daten laden“ drücken. Bereits geladene Abschnitte bleiben gespeichert, solange die Seite offen bleibt – es geht dann dort weiter.');
}

// chunks on a fixed world grid (not relative to the frame), so neighbouring or repeated areas reuse cached chunks; de-duplicate by id
async function chunked(tpl, b, chunkKm, frame, label, progress, sink, seen, tries = 12, toMs = 180000) {
  const dLat = +(chunkKm / 111.32).toFixed(4), dLon = +(chunkKm / (111.32 * Math.cos(Math.round(frame.lat0) * D2R))).toFixed(4);
  const i0 = Math.floor(b.s / dLat), i1 = Math.floor(b.n / dLat), j0 = Math.floor(b.w / dLon), j1 = Math.floor(b.e / dLon);
  const n = (i1 - i0 + 1) * (j1 - j0 + 1); let k = 0;
  for (let i = i0; i <= i1; i++) for (let j = j0; j <= j1; j++) {
    k++;
    const bb = `(${(i * dLat).toFixed(5)},${(j * dLon).toFixed(5)},${((i + 1) * dLat).toFixed(5)},${((j + 1) * dLon).toFixed(5)})`;
    const part = await overpass(tpl.split('{bb}').join(bb), `${label}${n > 1 ? ` ${k}/${n}` : ''}`, progress, tries, toMs);
    const fresh = []; for (const x of part) { const k = x.type[0] + x.id; if (!seen.has(k)) { seen.add(k); fresh.push(x); } }
    sink(fresh);
  }
}

// residential streets on demand (when the box is ticked after loading)
export async function fetchMinor(frame, progress, sink) {
  await chunked('[out:json][timeout:120];way["highway"~"^(residential|living_street)$"]{bb};out geom;', frame.bbox(), 4, frame, 'Lade Wohnstraßen', progress, sink, new Set());
}
// single trees (natural=tree nodes) for the game look: [{x, y, h, d}] in frame metres; height / crown only where tagged
export async function fetchTrees(frame, progress) {
  const out = [];
  // bundled tree set for Bremen Mitte (OSM, 13.12.2026): no waiting for Overpass there
  const b = frame.bbox(), TB = { s: 53.060, n: 53.095, w: 8.770, e: 8.850 };
  if (b.s >= TB.s && b.n <= TB.n && b.w >= TB.w && b.e <= TB.e) {
    const r = await fetch(new URL('../data/trees_bremen_mitte.json.gz?v=1', import.meta.url));
    if (r.ok) { const a = JSON.parse(await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text());
      for (const [la, lo, h, d] of a) { const lat = la / 1e6, lon = lo / 1e6; if (lat < b.s || lat > b.n || lon < b.w || lon > b.e) continue; const [x, y] = frame.toXY(lat, lon); out.push({ x, y, h: h / 10, d: d / 10 }); }
      return out; }
  }
  // elsewhere one quick Overpass try (25 s); if the servers are busy the model gets random trees in green areas only
  await chunked('[out:json][timeout:25];node["natural"="tree"]{bb};out;', b, 2, frame, 'Lade Bäume', progress, els => {
    for (const e of els) { const g = e.geometry ? e.geometry[0] : e; if (!g || g.lat == null) continue; const [x, y] = frame.toXY(g.lat, g.lon), t = e.tags || {};
      out.push({ x, y, h: parseFloat(t.height) || 0, d: parseFloat(t.diameter_crown) || 0 }); }
  }, new Set(), 1, 25000);
  return out;
}
export async function fetchOSM(frame, opt, progress, sink) {
  const b = frame.bbox();
  // residential streets are most of the data in cities: only load them when wanted
  const H = `^(motorway|trunk|primary|secondary|tertiary|unclassified|${opt.minor === false ? '' : 'residential|living_street|'}motorway_link|trunk_link|primary_link|secondary_link|tertiary_link)$`;
  const LU = '^(forest|residential|commercial|industrial|retail)$';
  const qs = [
    ['Lade Straßen', opt.minor === false ? 8 : 4, `[out:json][timeout:120];way["highway"~"${H}"]{bb};out geom;`],
    ['Lade Gewässer', 10, `[out:json][timeout:120];(way["waterway"~"^(river|stream|canal)$"]{bb};way["natural"="water"]{bb};rel["natural"="water"]{bb};way["waterway"="riverbank"]{bb};);out geom;`],
    ['Lade Bahn & Flughafen', 10, `[out:json][timeout:120];(way["railway"~"^(rail|light_rail|narrow_gauge)$"][!"service"]{bb};way["aeroway"~"^(runway|taxiway|apron)$"]{bb};);out geom;`],
    ['Lade Wald & Siedlung', 6, `[out:json][timeout:120];(way["landuse"~"${LU}"]{bb};rel["landuse"~"${LU}"]{bb};way["natural"="wood"]{bb};rel["natural"="wood"]{bb};);out geom;`],
  ];
  if (opt.buildings) qs.push(['Lade Gebäude', 2, `[out:json][timeout:120];way["building"]{bb};out geom qt;`]);
  const seen = new Set();
  for (const [l, km, q] of qs) await chunked(q, b, km, frame, l, progress, sink, seen);
}

// convert Overpass elements to projected feature lists
export function classify(els, frame) {
  const P = g => { const a = new Float64Array(g.length * 2); g.forEach((p, i) => { const [x, y] = frame.toXY(p.lat, p.lon); a[2 * i] = x; a[2 * i + 1] = y; }); return a; };
  const out = { roads: [], wlines: [], wareas: [], forest: [], settl: [], bld: [], rail: [], apron: [] };
  const rings = members => assemble(members.filter(m => m.type === 'way' && m.geometry).map(m => ({ g: m.geometry, inner: m.role === 'inner' })));
  for (const e of els) {
    const t = e.tags || {};
    let polys = null;
    if (e.type === 'way' && e.geometry) {
      const g = e.geometry, closed = g.length > 3 && g[0].lat === g[g.length - 1].lat && g[0].lon === g[g.length - 1].lon;
      if (t.railway) { if (t.tunnel !== 'yes') out.rail.push({ k: t.railway, p: P(g) }); continue; }
      if (t.aeroway === 'runway' || t.aeroway === 'taxiway') { if (!closed || !t.area) { out.roads.push({ k: t.aeroway, p: P(g) }); continue; } }
      if (t.highway) { if (t.tunnel !== 'yes' && t.tunnel !== 'building_passage') out.roads.push({ k: t.highway, p: P(g), b: !!t.bridge && t.bridge !== 'no', o: t.oneway === 'yes' || t.oneway === '-1' || /motorway$/.test(t.highway) }); continue; }
      if (t.waterway && /^(river|stream|canal)$/.test(t.waterway)) {
        if (t.tunnel !== 'yes' && t.tunnel !== 'culvert' && (t.waterway === 'river' || t.name)) out.wlines.push({ k: t.waterway, p: P(g) });
        continue;
      }
      if (closed) polys = [{ outer: true, p: P(g) }];
    } else if (e.type === 'relation' && e.members) {
      polys = rings(e.members).map(r => ({ outer: !r.inner, p: P(r.g) }));
    }
    if (!polys || !polys.length) continue;
    if (t.aeroway === 'apron' || t.aeroway === 'runway' || t.aeroway === 'taxiway') out.apron.push(polys);
    else if (t.natural === 'water' || t.waterway === 'riverbank') { if (!/^(wastewater|basin)$/.test(t.water || '')) { if (t.water === 'river' || t.waterway === 'riverbank') polys.k = 'river'; out.wareas.push(polys); } }
    else if (t.landuse === 'forest' || t.natural === 'wood') out.forest.push(polys);
    else if (t.landuse) out.settl.push(polys);
    else if (t.building) { const h = parseFloat(t.height) || (parseFloat(t['building:levels']) ? parseFloat(t['building:levels']) * 3 + 2 : 0); if (h) polys.h = h; out.bld.push(polys); }
  }
  return out;
}

function assemble(ways) {
  const key = p => p.lat.toFixed(7) + ',' + p.lon.toFixed(7);
  const rs = []; const pool = ways.map(w => ({ g: w.g.slice(), inner: w.inner }));
  while (pool.length) {
    const cur = pool.shift(); let ring = cur.g; let grown = true;
    while (grown && key(ring[0]) !== key(ring[ring.length - 1])) {
      grown = false;
      for (let i = 0; i < pool.length; i++) {
        const w = pool[i].g, a = key(ring[0]), z = key(ring[ring.length - 1]);
        if (key(w[0]) === z) ring = ring.concat(w.slice(1));
        else if (key(w[w.length - 1]) === z) ring = ring.concat(w.slice().reverse().slice(1));
        else if (key(w[w.length - 1]) === a) ring = w.slice(0, -1).concat(ring);
        else if (key(w[0]) === a) ring = w.slice().reverse().slice(0, -1).concat(ring);
        else continue;
        pool.splice(i, 1); grown = true; break;
      }
    }
    if (ring.length >= 4 && key(ring[0]) === key(ring[ring.length - 1])) rs.push({ g: ring, inner: cur.inner });
  }
  return rs;
}
