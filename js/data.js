// Datenquellen: Ortssuche (Nominatim), Höhen (AWS Terrain Tiles, Terrarium), Karte (OpenStreetMap / Overpass)
const R = 6371008.8, D2R = Math.PI / 180;

export function makeFrame(lat0, lon0, sideM) {
  const k = Math.cos(lat0 * D2R);
  return {
    lat0, lon0, sideM,
    toXY: (lat, lon) => [R * (lon - lon0) * D2R * k, R * (lat - lat0) * D2R],
    toLL: (x, y) => [lat0 + y / R / D2R, lon0 + x / (R * k) / D2R],
    bbox() { const h = sideM / 2 * 1.02; const [s, w] = this.toLL(-h, -h), [n, e] = this.toLL(h, h); return { s, w, n, e }; }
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
  const out = new Float32Array(W * H), cell = frame.sideM / W, h = frame.sideM / 2;
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const [lat, lon] = frame.toLL(-h + (c + 0.5) * cell, h - (r + 0.5) * cell);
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
async function overpass(q, label, progress) {
  if (cache.has(q)) return cache.get(q);
  let last;
  for (let a = 0; a < 12; a++) {
    const ep = OVERPASS[(epStart + a) % OVERPASS.length];
    let wait = Math.min(30000, 1500 * 2 ** a);
    try {
      progress && progress(label + (a ? ` (Versuch ${a + 1})` : ''));
      const ctl = new AbortController(), to = setTimeout(() => ctl.abort(), 180000);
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
      epStart = (epStart + a) % OVERPASS.length; cache.set(q, j.elements || []); return j.elements || [];
    } catch (e) { last = e.name === 'AbortError' ? new Error('Zeitüberschreitung') : e; }
    await new Promise(s => setTimeout(s, wait));
  }
  throw new Error('Kartendaten nicht erreichbar (' + (last && last.message) + '). Der OpenStreetMap-Server ist gerade überlastet – bitte in ein paar Minuten erneut „Daten laden“ drücken. Bereits geladene Abschnitte bleiben gespeichert, solange die Seite offen bleibt – es geht dann dort weiter.');
}

// split bbox into n x n chunks so each Overpass request stays small; de-duplicate by id
async function chunked(tpl, b, chunkKm, frame, label, progress, sink, seen) {
  const n = Math.max(1, Math.ceil(frame.sideM / 1000 / chunkKm));
  for (let iy = 0; iy < n; iy++) for (let ix = 0; ix < n; ix++) {
    const s = b.s + (b.n - b.s) * iy / n, nn = b.s + (b.n - b.s) * (iy + 1) / n, w = b.w + (b.e - b.w) * ix / n, e = b.w + (b.e - b.w) * (ix + 1) / n;
    const bb = `(${s.toFixed(5)},${w.toFixed(5)},${nn.toFixed(5)},${e.toFixed(5)})`;
    const part = await overpass(tpl.split('{bb}').join(bb), `${label}${n > 1 ? ` ${iy * n + ix + 1}/${n * n}` : ''}`, progress);
    const fresh = []; for (const x of part) { const k = x.type[0] + x.id; if (!seen.has(k)) { seen.add(k); fresh.push(x); } }
    sink(fresh);
  }
}

// residential streets on demand (when the box is ticked after loading)
export async function fetchMinor(frame, progress, sink) {
  await chunked('[out:json][timeout:120];way["highway"~"^(residential|living_street)$"]{bb};out geom;', frame.bbox(), 4, frame, 'Lade Wohnstraßen', progress, sink, new Set());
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
      if (t.highway) { if (t.tunnel !== 'yes' && t.tunnel !== 'building_passage') out.roads.push({ k: t.highway, p: P(g) }); continue; }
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
    else if (t.natural === 'water' || t.waterway === 'riverbank') { if (!/^(wastewater|basin)$/.test(t.water || '')) out.wareas.push(polys); }
    else if (t.landuse === 'forest' || t.natural === 'wood') out.forest.push(polys);
    else if (t.landuse) out.settl.push(polys);
    else if (t.building) out.bld.push(polys);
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
