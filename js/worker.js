// Rechen-Worker: lädt Daten, rastert Kartenteile, berechnet Stufen und Netze
import { makeFrame, fetchDEM, sampleDEM, fetchOSM, fetchTrees, fetchMinor, classify, loadedKeys, exportPackage, importPackage, clearCache } from './data.js?v=76';
import { fetchVT } from './vt.js?v=76';
import { tileCache } from './data.js?v=76';
import { makeWeserstadion } from './stadium.js?v=76';
import { computeLevels, arrangeFeatures, buildParts, checkMesh, makeStadium, dropDiagonals, cleanSmall, columnMesh } from './core.js?v=76';
import { edtSq, tabRing, tabRingAt, maskRings, ringsToPath, linesToPath, linesLength, ringLength, clipLine, components, openR, closeR, dilateR, erodeR, plateSVG, pngWithDPI } from './laser.js?v=76';

const ROAD_MM = { motorway: 0.9, trunk: 0.8, primary: 0.7, secondary: 0.6, tertiary: 0.5, unclassified: 0.45, residential: 0.45, living_street: 0.45,
  runway: 1.0, taxiway: 0.4, motorway_link: 0.45, trunk_link: 0.45, primary_link: 0.45, secondary_link: 0.45, tertiary_link: 0.45 };
const ROAD_CLASS = { runway: 'main', taxiway: 'main', motorway: 'main', trunk: 'main', primary: 'main', motorway_link: 'main', trunk_link: 'main', primary_link: 'main',
  secondary: 'mid', tertiary: 'mid', secondary_link: 'mid', tertiary_link: 'mid', unclassified: 'minor', residential: 'minor', living_street: 'minor' };

let MODEL = null, STADIUM = null, GPX = null;   // GPX: [[lat, lon], ...] per track segment   // {pos: Float32Array, idx: Uint32Array, min:[x,y,z], max:[x,y,z]}
let S = { frame: null, dem: null, feats: null, demGrid: null, demN: 0 };
const post = (type, data, transfer) => self.postMessage({ type, ...data }, transfer || []);
const prog = (msg, f) => post('progress', { msg, f });

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'model') { MODEL = m.model; return; }
    if (m.type === 'gpx') { GPX = m.segs; return; }
    if (m.type === 'pkg-export') { const list = await exportPackage(); post('pkg', { list }); return; }
    if (m.type === 'pkg-import') { const n = await importPackage(m.list); post('pkg-imported', { n }); return; }
    if (m.type === 'cache-clear') { await clearCache(); post('cache-cleared', {}); return; }
    if (m.type === 'laser') {
      if (!S.frame) throw new Error('Noch keine Daten geladen');
      const r = await buildLaser(m.p); const tr = r.png ? [r.png.buffer] : []; for (const g of r.mesh3d) tr.push(g.pos.buffer, g.idx.buffer); post('laser', { ...r, seq: m.seq }, tr); return;
    }
    if (m.type === 'minor') {
      if (!S.frame) throw new Error('Noch keine Daten geladen');
      await fetchMinor(S.frame, msg => prog(msg + ' …', 0.5), part => { for (const x of classify(part, S.frame).roads) S.feats.roads.push(x); });
      post('minor', { roads: S.feats.roads.length }); return;
    }
    if (m.type === 'load') {
      loadedKeys.clear();
      const frame = makeFrame(m.lat, m.lon, m.wM, m.hM);
      prog('Lade Höhendaten …', 0);
      const dem = await fetchDEM(frame, Math.max(m.wM, m.hM) / 2000, f => prog('Lade Höhendaten …', f * 0.4));
      const feats = { roads: [], wlines: [], wareas: [], forest: [], settl: [], bld: [], rail: [], apron: [], park: [], footbridge: [], sport: [] };
      let src = 'osm';
      if (m.src === 'vt') {
        try {
          const r = await fetchVT(frame, { buildings: m.buildings }, (msg, f) => prog(msg + ' …', 0.4 + 0.5 * f), tileCache);
          Object.assign(feats, r.feats); src = 'vt';
        } catch (e) { prog('Kartenkacheln nicht erreichbar – nehme Overpass …', 0.4); console.warn('[topo] vt', e.message); }
      }
      if (src === 'osm') await fetchOSM(frame, { buildings: m.buildings, minor: m.minor }, msg => prog(msg + ' …', 0.5), part => {
        const c = classify(part, frame); for (const k of Object.keys(feats)) for (const x of c[k] || []) feats[k].push(x);
      });
      feats.trees = [];
      if (m.trees) { try { feats.trees = await fetchTrees(frame, msg => prog(msg + ' …', 0.9)); } catch (e) { console.warn('[topo] trees', e.message); prog('Bäume nicht ladbar – nur Zufallsbäume in Grünflächen …', 0.9); } }
      prog('Ordne Kartendaten …', 0.9);
      let zmin = Infinity, zmax = -Infinity;
      const g = sampleDEM(dem, frame, 200, 200); for (const v of g) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
      S = { frame, dem, feats, demGrid: null, demN: 0, buildings: m.buildings, relief: zmax - zmin, src };
      const f = S.feats;
      post('loaded', { relief: S.relief, src, stats: { roads: f.roads.length, water: f.wlines.length + f.wareas.length, forest: f.forest.length, settl: f.settl.length, bld: f.bld.length, trees: (f.trees || []).length, rail: f.rail.length, air: f.apron.length + f.roads.filter(l => l.k === 'runway').length, zoom: dem.z } });
    } else if (m.type === 'build') {
      if (!S.frame) throw new Error('Noch keine Daten geladen');
      const p = m.p, TM = [], t00 = performance.now(); let tl = t00; const lap = n => { const t = performance.now(); TM.push(n + ' ' + Math.round(t - tl)); tl = t; };
      // map aspect from the loaded frame; longest printed side (incl. title strip) = modelMM
      const a = S.frame.wM / S.frame.hM, stripMM = p.title ? p.title.hMM : 0;
      let mapW = p.modelMM, mapH = mapW / a;
      if (mapH + stripMM > p.modelMM + 1e-9) { mapH = p.modelMM - stripMM; mapW = mapH * a; }
      let detail = p.detailMM, W = Math.round(mapW / detail), H = Math.round(mapH / detail);
      if (W * H > 9e6) { const f = Math.sqrt(9e6 / (W * H)); W = Math.round(W * f); H = Math.round(H * f); }
      detail = mapW / W;
      const key = W + 'x' + H;
      if (S.demN !== key) { prog('Höhenraster …', 0.1); S.demGrid = sampleDEM(S.dem, S.frame, W, H); S.demN = key; }
      const pxMM = mapW / W, cellM = S.frame.wM / W, mapMM = mapW;
      const q = { ...p, pxMM, cellM };
      prog('Stufen …', 0.2);
      lap('dem');
      const lk = JSON.stringify([key, p.levels, p.distribution, p.smoothM, p.minIslandMM2, pxMM, cellM]);
      if (S.levKey !== lk) { S.lev = computeLevels(S.demGrid, W, H, q); S.levKey = lk; }
      const L = S.lev; lap('levels');
      prog('Kartenteile …', 0.35);
      const mk = JSON.stringify([key, S.feats.roads.length, p.roadClasses, p.roadScale, p.streams, p.useBuildings, p.bridgeMM, p.show, p.game]);
      if (S.maskKey !== mk) {
        if (p.game && p.game.lod2 && LOD2.covers(S.frame) && !LOD2.data) { prog('Lade amtliches 3D-Modell (LoD2) …', 0.36); await LOD2.load(); }
        const r = rasterize(S.feats, S.frame, W, H, pxMM, p);
        for (const k of ['forest', 'settl', 'water', 'road']) if (!p.show[k]) r[k].fill(0);
        if (!p.show.road) r.main.fill(0);
        if (!p.show.rail) r.rail.fill(0);
        S.masks = r; S.maskKey = mk;
      }
      const masks = { ...S.masks }; lap('raster');   // arrangeFeatures never writes into these arrays
      if (p.route && GPX) masks.route = drawRoute(S.frame, W, H, pxMM, p.route.wMM);
      let placed = null;
      if (p.pin && p.pin.on && (p.pin.shape === 'modell' || p.pin.shape === 'stadion')) { const src = p.pin.shape === 'stadion' ? (STADIUM && STADIUM.size === p.pin.sizeMM ? STADIUM : (STADIUM = { ...makeWeserstadion(p.pin.sizeMM), size: p.pin.sizeMM })) : MODEL; if (src) placed = placeModel(S.frame, W, H, pxMM, p.pin, src); if (placed) { masks.pin1 = placed.foot; masks.pin2 = new Uint8Array(W * H); } }
      else if (p.pin && p.pin.on) Object.assign(masks, drawPin(S.frame, W, H, pxMM, p.pin));
      prog('Gebäude, Straßen & Druckprüfung …', 0.45);
      lap('pin'); const F = arrangeFeatures(L.lev, masks, W, H, q); lap('arrange');
      // title strip below the map (south), on the lowest level, raised text
      const Hs = stripMM ? Math.round(stripMM / pxMM) : 0, HT = H + Hs;
      let lev = F.lev, role = F.role, pin2 = F.pin2, under = F.under;
      { let n = 0; for (const v of under) n += v; if (n) console.info('[topo] bridge deck cells', n); }
      if (Hs) {
        lev = new Int32Array(W * HT); lev.set(F.lev);
        role = new Uint8Array(W * HT); role.set(F.role);
        if (pin2) { const t = new Uint8Array(W * HT); t.set(pin2); pin2 = t; }
        { const t = new Uint8Array(W * HT); t.set(under); under = t; }
        const txt = drawTitle(W, Hs, pxMM, p.title);
        const d = dropDiagonals(txt, new Int32Array(W * Hs), W, Hs, 0);
        if (p.colors.text) for (let k = 0; k < W * Hs; k++) if (d[k]) role[W * H + k] = 9;
      }
      // tiles: split the whole print into bed-sized pieces
      const totW = W * pxMM, totH = HT * pxMM;
      const nx = Math.max(1, Math.ceil(totW / p.tileMaxMM - 1e-6)), ny = Math.max(1, Math.ceil(totH / p.tileMaxMM - 1e-6));
      const cx = k => Math.round(W * k / nx), cy = k => Math.round(HT * k / ny);
      // model placement: global mesh coords use H (map rows); shift for the strip rows
      if (placed) for (let v = 1; v < placed.pos.length; v += 3) placed.pos[v] += Hs * pxMM;
      const tiles = [], tr = [];
      let tri = 0;
      // seams along streets and water instead of straight cuts (several tiles only); each tile is its bounding box with a keep mask
      const tid = p.seams && nx * ny > 1 ? seamTiles(role, F.bh, W, HT, nx, ny, cx, cy, pxMM) : null;
      const tbox = tid ? Array.from({ length: nx * ny }, () => [W, HT, -1, -1]) : null;
      if (tid) for (let r = 0; r < HT; r++) for (let c = 0; c < W; c++) { const b = tbox[tid[r * W + c]]; if (c < b[0]) b[0] = c; if (r < b[1]) b[1] = r; if (c > b[2]) b[2] = c; if (r > b[3]) b[3] = r; }
      for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
        prog(nx * ny > 1 ? `3D-Netz Kachel ${ty * nx + tx + 1}/${nx * ny} …` : '3D-Netz …', 0.55 + 0.4 * (ty * nx + tx) / (nx * ny));
        const T = ty * nx + tx, c0 = tid ? tbox[T][0] : cx(tx), c1 = tid ? tbox[T][2] + 1 : cx(tx + 1), r0 = tid ? tbox[T][1] : cy(ty), r1 = tid ? tbox[T][3] + 1 : cy(ty + 1), w = c1 - c0, h = r1 - r0;
        // keep mask: own cells, minus a 0.2 mm gap on the side facing a higher-numbered tile
        let sk = null;
        if (tid) { sk = new Uint8Array(w * h);
          for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) { const gr = r0 + r, gc = c0 + c, g = gr * W + gc; if (tid[g] !== T) continue;
            if ((gc + 1 < W && tid[g + 1] > T) || (gc > 0 && tid[g - 1] > T) || (gr + 1 < HT && tid[g + W] > T) || (gr > 0 && tid[g - W] > T)) continue;
            sk[r * w + c] = 1; } }
        const sl = new Int32Array(w * h), sr = new Uint8Array(w * h), sp = pin2 ? new Uint8Array(w * h) : null, su = new Uint8Array(w * h);
        for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) { const g = (r0 + r) * W + c0 + c, k = r * w + c; sl[k] = lev[g]; sr[k] = role[g]; su[k] = under[g]; if (sp) sp[k] = pin2[g]; }
        const bhG = F.bh, sb = bhG ? new Int32Array(w * h) : null;
        if (sb) for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) { const g = (r0 + r) * W + c0 + c; sb[r * w + c] = g < bhG.length ? bhG[g] : 0; }
        let parts = buildParts(sl, sr, w, h, q, sp, su, sb, sk);
        // safety net for free bridge decks: where a deck still produces non-manifold edges, make the bridge solid there and rebuild
        // safety net for the game look: building cells at a remaining non-manifold vertex become plain ground
        for (let fix = 0; (sb || sk) && fix < 6; fix++) {
          let hit = false;
          for (const pt of Object.values(parts)) {
            const dbg = { pos: pt.mesh.pos, idx: pt.mesh.idx, debug: [] }; checkMesh(dbg);
            for (const v of dbg.debug) {
              const c = Math.round(v[0] / pxMM), r = h - Math.round(v[1] / pxMM);
              for (let rr = r - 2 - fix; rr <= r + 1 + fix; rr++) for (let cc = c - 2 - fix; cc <= c + 1 + fix; cc++) { if (rr < 0 || rr >= h || cc < 0 || cc >= w) continue; const k = rr * w + cc;
                if (sb && (sr[k] === 2 || sr[k] === 1)) { sr[k] = 0; sb[k] = 0; hit = true; }
                else if (sk && fix > 0 && sk[k] && rr >= r - 1 && rr <= r && cc >= c - 1 && cc <= c) { sk[k] = 0; hit = true; } }
            }
          }
          if (!hit) break;
          parts = buildParts(sl, sr, w, h, q, sp, su, sb, sk);
        }
        let decks = false; for (let k = 0; k < su.length; k++) if (su[k]) { decks = true; break; }
        for (let fix = 0; decks && fix < 4; fix++) {
          let hit = false;
          for (const pt of Object.values(parts)) {
            const dbg = { pos: pt.mesh.pos, idx: pt.mesh.idx, debug: [] }; checkMesh(dbg);
            for (const v of dbg.debug) {
              const c = Math.round(v[0] / pxMM), r = h - Math.round(v[1] / pxMM);
              for (let rr = r - 3; rr <= r + 2; rr++) for (let cc = c - 3; cc <= c + 2; cc++) if (rr >= 0 && rr < h && cc >= 0 && cc < w && su[rr * w + cc]) { su[rr * w + cc] = 0; hit = true; }
            }
          }
          if (!hit) break;
          parts = buildParts(sl, sr, w, h, q, sp, su, sb, sk);
        }
        if (placed) {
          // the model goes to the tile holding the pin centre
          const pcx = placed.cx, pcy = placed.cy;
          if (pcx >= c0 && pcx < c1 && pcy >= r0 && pcy < r1 && (!tid || tid[Math.min(HT - 1, pcy + Hs) * W + pcx] === T)) {
            let top = -Infinity; for (let k = 0; k < w * h; k++) if (sr[k] === 6) top = Math.max(top, Math.round((q.baseMM + sl[k] * q.stepMM + p.pin.heightMM) * 10));
            if (top > -Infinity) {
              const pos = Float32Array.from(placed.pos), dx = c0 * pxMM, dy = (HT - r0 - h) * pxMM, z0 = top / 10 - 0.2;
              for (let v = 0; v < pos.length; v += 3) { pos[v] -= dx; pos[v + 1] -= dy; pos[v + 2] += z0; }
              parts.model = { mesh: { pos, idx: Uint32Array.from(placed.idx) }, color: p.colors.pin2, roles: ['pin2'] };
            }
          }
        }
        const out = {}, info = {};
        for (const [k, pt] of Object.entries(parts)) {
          info[k] = checkMesh(pt.mesh); tri += info[k].tris;
          if (info[k].badEdges) { console.warn('[topo] bad edges', k, pt.roles.join('+'), info[k].badEdges);
            const dbg = { pos: pt.mesh.pos, idx: pt.mesh.idx, debug: [] }; checkMesh(dbg);
            for (const v of dbg.debug.slice(0, 2)) { const c = Math.round(v[0] / pxMM), r = h - Math.round(v[1] / pxMM); let s = '';
              for (let rr = r - 2; rr < r + 2; rr++) { for (let cc = c - 2; cc < c + 2; cc++) { const g = (r0 + rr) * W + c0 + cc; s += ` [${role[g]}${under[g] ? 'u' : ''} L${lev[g]}${F.bh ? ' h' + F.bh[g] : ''}]`; } s += ' |'; }
              console.warn('[topo] at', v.map(x => x.toFixed(2)).join(','), 'cells', s); } }
          out[k] = { pos: pt.mesh.pos, idx: pt.mesh.idx, color: pt.color, roles: pt.roles };
          tr.push(pt.mesh.pos.buffer, pt.mesh.idx.buffer);
        }
        tiles.push({ parts: out, info, ix: tx, iy: ty, x0: c0 * pxMM, y0: (HT - r0 - h) * pxMM, w: w * pxMM, h: h * pxMM });
      }
      lap('mesh'); console.info('[topo] timing ms: ' + TM.join(', ') + ', total ' + Math.round(performance.now() - t00));
      const lev8 = new Uint8Array(lev), cls = role;
      tr.push(lev8.buffer, cls.buffer);
      let nlev = 0; for (const v of F.lev) nlev = Math.max(nlev, v + 1);
      post('built', { tiles, nx, ny, W, H: HT, mapH: H, pxMM, detail, mapMM, totW, totH, lev: lev8, cls, zmin: L.zmin, zmax: L.zmax, th: L.th, nlev, colors: p.colors, bld: F.bldStats, zTop: (() => { let z = 0; for (const t of tiles) for (const pt of Object.values(t.parts)) for (let v = 2; v < pt.pos.length; v += 3) if (pt.pos[v] > z) z = pt.pos[v]; return z; })(), seq: m.seq }, tr);
    }
  } catch (err) { post('error', { msg: err.message || String(err), seq: m.seq }); }
};

function rasterize(f, frame, W, H, pxMM, p) {
  const cell = frame.wM / W, mmToPx = 1 / pxMM;
  const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: true });
  const X = x => (x + frame.hx) / cell, Y = y => (frame.hy - y) / cell;
  const begin = () => { cx.setTransform(1, 0, 0, 1, 0, 0); cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H); cx.fillStyle = '#fff'; cx.strokeStyle = '#fff'; cx.lineCap = 'round'; cx.lineJoin = 'round'; };
  const read = () => { const d = cx.getImageData(0, 0, W, H).data, o = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) o[i] = d[i * 4] > 127 ? 1 : 0; return o; };
  const path = a => { cx.moveTo(X(a[0]), Y(a[1])); for (let i = 2; i < a.length; i += 2) cx.lineTo(X(a[i]), Y(a[i + 1])); };
  const polys = list => { for (const ps of list) { cx.beginPath(); for (const r of ps) { path(r.p); cx.closePath(); } cx.fill('evenodd'); } };
  const lines = (list, wmm) => { for (const l of list) { const w = typeof wmm === 'function' ? wmm(l) : wmm; if (!w) continue; cx.lineWidth = Math.max(1, w * mmToPx); cx.beginPath(); path(l.p); cx.stroke(); } };
  const roadW = l => { const c = ROAD_CLASS[l.k]; return p.roadClasses[c] ? Math.max(0.42, ROAD_MM[l.k] * (p.roadScale || 1)) : 0; };   // never thinner than one 0.4 mm nozzle line
  begin(); polys(f.forest); const forest = read();
  begin();
  if (p.useBuildings && f.bld.length) {
    // exact footprints; only buildings too small to print get a thin outline so they stay visible
    polys(f.bld); cx.lineWidth = 1;
    for (const ps of f.bld) { const a = ps[0] && ps[0].p; if (!a) continue; let x0 = 1e9, x1 = -1e9, y0 = 1e9, y1 = -1e9; for (let i = 0; i < a.length; i += 2) { x0 = Math.min(x0, a[i]); x1 = Math.max(x1, a[i]); y0 = Math.min(y0, a[i + 1]); y1 = Math.max(y1, a[i + 1]); }
      if (Math.max(x1 - x0, y1 - y0) < cell * 0.5 / pxMM) { cx.beginPath(); for (const r of ps) { path(r.p); cx.closePath(); } cx.stroke(); } }
  }
  else polys(f.settl);
  const settl = read();
  begin(); polys(f.wareas); lines(f.wlines, l => l.k === 'river' ? 0.9 : p.streams ? 0.45 : 0); const water = read();
  begin(); lines(f.roads, roadW); if (p.roadClasses.main) polys(f.apron); const road = read();
  begin(); lines(f.roads.filter(l => ROAD_CLASS[l.k] === 'main'), roadW); if (p.roadClasses.main) polys(f.apron); const main = read();
  begin(); lines(f.rail, l => l.k === 'rail' ? 0.45 : 0.42); const rail = read();
  let bridge = null, groundRoad = null, groundMain = null, bridgeSupport = null;
  if (p.bridgeMM > 0) {
    const br = f.roads.filter(l => l.b);
    begin(); lines(br, roadW); bridge = read();
    begin(); lines(f.roads.filter(l => !l.b), roadW); groundRoad = read();
    begin(); lines(f.roads.filter(l => !l.b && ROAD_CLASS[l.k] === 'main'), roadW); groundMain = read();
    // solid supports: both ends of every bridge way plus pillars every ~8 mm
    begin(); const pil = 8 * mmToPx;
    for (const l of br) {
      const w = roadW(l); if (!w) continue; const rad = (w * mmToPx) / 2 + 0.5 * mmToPx, a = l.p, n = a.length / 2;
      const dot = (x, y) => { cx.beginPath(); cx.arc(X(x), Y(y), rad, 0, 2 * Math.PI); cx.fill(); };
      dot(a[0], a[1]); dot(a[2 * n - 2], a[2 * n - 1]);
      let acc = 0;
      for (let i = 1; i < n; i++) {
        const x0 = X(a[2 * i - 2]), y0 = Y(a[2 * i - 1]), x1 = X(a[2 * i]), y1 = Y(a[2 * i + 1]), L = Math.hypot(x1 - x0, y1 - y0);
        let t = pil - acc; while (t < L) { cx.beginPath(); cx.arc(x0 + (x1 - x0) * t / L, y0 + (y1 - y0) * t / L, (w * mmToPx) / 2 + 1, 0, 2 * Math.PI); cx.fill(); t += pil; }
        acc = (acc + L) % pil;
      }
    }
    bridgeSupport = read();
  }
  let bldH = p.game && p.useBuildings && f.bld.length ? buildingHeights(f.bld, X, Y, W, H, cell, p.game) : null;
  // official LoD2 model (Bremer Altstadt): real roofs; inside its coverage it replaces OSM footprints and heights
  if (p.game && p.game.lod2 && p.useBuildings && LOD2.data && LOD2.covers(frame)) {
    const [x0, y0] = frame.toXY(LOD2.box.s, LOD2.box.w), [x1, y1] = frame.toXY(LOD2.box.n, LOD2.box.e);
    const c0 = Math.max(0, Math.ceil(X(x0))), c1 = Math.min(W, Math.floor(X(x1))), r0 = Math.max(0, Math.ceil(Y(y1))), r1 = Math.min(H, Math.floor(Y(y0)));
    if (!bldH) bldH = new Float32Array(W * H);
    for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) { const i = r * W + c; bldH[i] = 0; settl[i] = 0; }
    lod2Heights(LOD2.data, frame, X, Y, W, H, bldH, c0, c1, r0, r1, p.game);
    for (let r = r0; r < r1; r++) for (let c = c0; c < c1; c++) { const i = r * W + c; if (bldH[i] > 0.5) settl[i] = 1; }
  }
  let treeH = null;
  if (p.game && p.game.trees) {
    begin(); polys(f.forest); polys(f.park || []); const green = read();
    treeH = treeHeights(f.trees || [], green, water, bldH, frame, W, H, cell, pxMM, p.game);
  }
  return { forest, settl, water, road, main, rail, bridge, groundRoad, groundMain, bridgeSupport, bldH, treeH };
}

// ---------------------------------------------------------------- tile seams
// each seam is a cheapest path (dynamic programming, one cell sideways per step) within ±6 mm of the straight cut:
// cheap on streets and water, expensive through buildings; cells left/above a seam belong to the lower tile index
function seamTiles(role, bh, W, H, nx, ny, cx, cy, px) {
  const band = Math.round(6 / px), N = W * H, cost = new Float32Array(N);
  for (let i = 0; i < N; i++) { const r = role[i]; cost[i] = r === 3 || r === 4 || r === 5 || r === 7 ? 1 : r === 2 ? 40 + (bh ? bh[i] * 0.3 : 0) : r === 1 ? 8 : r === 9 ? 25 : 4; }
  const seam = (len, across, at, k0) => {   // path over `len` steps, position in [k0-band, k0+band]
    const lo = Math.max(1, k0 - band), hi = Math.min(across - 2, k0 + band), n = hi - lo + 1;
    const D = new Float32Array(len * n), P = new Int8Array(len * n);
    for (let s = 0; s < len; s++) for (let j = 0; j < n; j++) {
      const own = cost[at(s, lo + j)] + 0.05 * Math.abs(lo + j - k0);
      if (!s) { D[j] = own; continue; }
      let best = D[(s - 1) * n + j], d = 0;
      if (j > 0 && D[(s - 1) * n + j - 1] < best) { best = D[(s - 1) * n + j - 1]; d = -1; }
      if (j < n - 1 && D[(s - 1) * n + j + 1] < best) { best = D[(s - 1) * n + j + 1]; d = 1; }
      D[s * n + j] = own + best; P[s * n + j] = d;
    }
    let j = 0; for (let t = 1; t < n; t++) if (D[(len - 1) * n + t] < D[(len - 1) * n + j]) j = t;
    const out = new Int32Array(len); for (let s = len - 1; s >= 0; s--) { out[s] = lo + j; j += P[s * n + j]; }
    return out;
  };
  const vs = [], hs = [];
  for (let k = 1; k < nx; k++) vs.push(seam(H, W, (s, c) => s * W + c, cx(k)));
  for (let k = 1; k < ny; k++) hs.push(seam(W, H, (s, r) => r * W + s, cy(k)));
  const tid = new Uint8Array(N);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) { let tx = 0, ty = 0; for (const s of vs) if (c >= s[r]) tx++; for (const s of hs) if (r >= s[c]) ty++; tid[r * W + c] = ty * nx + tx; }
  // no tile may touch itself only diagonally
  for (let it = 0; it < 20; it++) {
    let ch = 0;
    for (let r = 0; r < H - 1; r++) for (let c = 0; c < W - 1; c++) {
      const i = r * W + c, A = tid[i], B = tid[i + 1], C = tid[i + W], D = tid[i + W + 1];
      if (A === D && B !== A && C !== A) { tid[i + 1] = A; ch++; } else if (B === C && A !== B && D !== B) { tid[i] = B; ch++; }
    }
    if (!ch) break;
  }
  return tid;
}

// ---------------------------------------------------------------- official LoD2 building model (Landesamt GeoInformation Bremen, CC BY 4.0)
// pre-cut for the Bremer Altstadt: one JSON line per building, roof polygons as [lat·1e6, lon·1e6, height above ground in dm, ...]
const LOD2 = {
  box: { s: 53.0701, n: 53.0880, w: 8.7927, e: 8.8224 }, data: null,
  covers(frame) { const b = frame.bbox(); return b.n > this.box.s && b.s < this.box.n && b.e > this.box.w && b.w < this.box.e; },
  async load() {
    const r = await fetch(new URL('../data/lod2_bremen_altstadt.jsonl.gz?v=1', import.meta.url)); if (!r.ok) throw new Error('LoD2-Daten nicht ladbar (' + r.status + ')');
    const txt = await new Response(r.body.pipeThrough(new DecompressionStream('gzip'))).text();
    this.data = txt.split('\n').filter(Boolean).map(l => JSON.parse(l));
  },
};
// roof polygons rasterised with their real slope (plane through the polygon), max over all roofs = the top of each building
function lod2Heights(list, frame, X, Y, W, H, h, c0, c1, r0, r1, g) {
  const xs = [];
  for (const b of list) for (const q of b.r) {
    const n = q.length / 3; if (n < 3) continue;
    const P = new Float64Array(n * 3);
    for (let k = 0; k < n; k++) { const [x, y] = frame.toXY(q[3 * k] / 1e6, q[3 * k + 1] / 1e6); P[3 * k] = X(x); P[3 * k + 1] = Y(y); P[3 * k + 2] = q[3 * k + 2] / 10; }
    // Newell normal of the polygon in (cell, cell, metre) space
    let nx = 0, ny = 0, nz = 0, mx = 0, my = 0, mz = 0, ya = 1e9, yb = -1e9;
    for (let k = 0; k < n; k++) { const j = (k + 1) % n, a = 3 * k, bb = 3 * j;
      nx += (P[a + 1] - P[bb + 1]) * (P[a + 2] + P[bb + 2]); ny += (P[a + 2] - P[bb + 2]) * (P[a] + P[bb]); nz += (P[a] - P[bb]) * (P[a + 1] + P[bb + 1]);
      mx += P[a]; my += P[a + 1]; mz += P[a + 2]; ya = Math.min(ya, P[a + 1]); yb = Math.max(yb, P[a + 1]); }
    mx /= n; my /= n; mz /= n;
    let zmax = 0; for (let k = 0; k < n; k++) zmax = Math.max(zmax, P[3 * k + 2]);
    const flat = Math.abs(nz) < 1e-9;
    const rA = Math.max(r0, Math.floor(ya - 0.5)), rB = Math.min(r1 - 1, Math.ceil(yb - 0.5));
    for (let r = rA; r <= rB; r++) {
      const yc = r + 0.5; xs.length = 0;
      for (let k = 0; k < n; k++) { const j = (k + 1) % n, y1 = P[3 * k + 1], y2 = P[3 * j + 1]; if ((y1 <= yc) !== (y2 <= yc)) xs.push(P[3 * k] + (yc - y1) / (y2 - y1) * (P[3 * j] - P[3 * k])); }
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) {
        const cA = Math.max(c0, Math.ceil(xs[k] - 0.5)), cB = Math.min(c1 - 1, Math.floor(xs[k + 1] - 0.5));
        for (let c = cA; c <= cB; c++) {
          let z = flat ? zmax : mz - (nx * (c + 0.5 - mx) + ny * (yc - my)) / nz;
          z = Math.max(0, Math.min(zmax, z)); if (z > 100) z = 100 + (z - 100) * 0.3;
          const i = r * W + c; if (z > h[i]) h[i] = z;
        }
      }
    }
  }
}

// ---------------------------------------------------------------- game look: trees (metres per cell)
// real OSM trees at their position; random trees only in green areas where OSM knows no tree within 25 m
// crown = dome on a short column, never narrower than minMM (printable), dropped in water and on buildings
function treeHeights(trees, green, water, bldH, frame, W, H, cell, pxMM, g) {
  const N = W * H, h = new Float32Array(N), list = [];
  const col = x => (x + frame.hx) / cell, row = y => (frame.hy - y) / cell;
  const G = 25, key = (x, y) => Math.floor(x / G) + ',' + Math.floor(y / G), grid = new Set();
  for (const t of trees) { list.push(t); grid.add(key(t.x, t.y)); }
  const near = (x, y) => { for (let dx = -1; dx <= 1; dx++) for (let dy = -1; dy <= 1; dy++) if (grid.has(key(x + dx * G, y + dy * G))) { /* coarse: same or next 25 m cell */ return true; } return false; };
  let seed = 12345; const rnd = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  const S = g.treeSpacingM || 14;
  for (let y = -frame.hy; y < frame.hy; y += S) for (let x = -frame.hx; x < frame.hx; x += S) {
    const tx = x + (rnd() - 0.5) * S * 0.8, ty = y + (rnd() - 0.5) * S * 0.8, c = Math.floor(col(tx)), r = Math.floor(row(ty));
    if (c < 0 || r < 0 || c >= W || r >= H || !green[r * W + c] || near(tx, ty)) continue;
    list.push({ x: tx, y: ty, h: 0, d: 0, rnd: true });
  }
  const minR = (g.treeMinMM || 1.2) / 2 / pxMM;   // cells
  for (const t of list) {
    const ht = t.h > 2 ? Math.min(t.h, 35) : (t.rnd ? 10 + rnd() * 6 : 12), cr = Math.max(minR, (t.d > 1 ? t.d : ht * 0.55) / 2 / cell);
    const cx = col(t.x), cy = row(t.y);
    const c0 = Math.max(0, Math.floor(cx - cr)), c1 = Math.min(W - 1, Math.ceil(cx + cr)), r0 = Math.max(0, Math.floor(cy - cr)), r1 = Math.min(H - 1, Math.ceil(cy + cr));
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const d = Math.hypot(c + 0.5 - cx, r + 0.5 - cy) / cr; if (d > 1) continue;
      const i = r * W + c; if (water[i] || (bldH && bldH[i] > 0)) continue;
      const z = ht * (0.45 + 0.55 * Math.sqrt(1 - d * d)); if (z > h[i]) h[i] = z;
    }
  }
  return h;
}

// ---------------------------------------------------------------- game look: real building heights (metres) per cell, with simple roofs
// scanline fill (cell centres, even-odd per building), max over overlapping buildings and parts: no coincident walls, no tile seams
function buildingHeights(list, X, Y, W, H, cell, g) {
  const N = W * H, h = new Float32Array(N), xs = [];
  for (const ps of list) {
    // very tall structures (TV tower 235 m) are compressed above 100 m, so they stay a landmark without towering over the model
    const hr = ps.h > 0 ? ps.h : g.defaultM, hm = hr > 100 ? 100 + (hr - 100) * 0.3 : hr;
    let y0 = 1e9, y1 = -1e9;
    const R = ps.map(r => { const a = new Float64Array(r.p.length); for (let i = 0; i < a.length; i += 2) { a[i] = X(r.p[i]); a[i + 1] = Y(r.p[i + 1]); y0 = Math.min(y0, a[i + 1]); y1 = Math.max(y1, a[i + 1]); } return a; });
    const r0 = Math.max(0, Math.floor(y0 - 0.5)), r1 = Math.min(H - 1, Math.ceil(y1 - 0.5));
    for (let r = r0; r <= r1; r++) {
      const yc = r + 0.5; xs.length = 0;
      for (const a of R) for (let i = 0, n = a.length; i < n; i += 2) { const j = (i + 2) % n, ya = a[i + 1], yb = a[j + 1]; if ((ya <= yc) !== (yb <= yc)) xs.push(a[i] + (yc - ya) / (yb - ya) * (a[j] - a[i])); }
      xs.sort((u, v) => u - v);
      for (let k = 0; k + 1 < xs.length; k += 2) { const c0 = Math.max(0, Math.ceil(xs[k] - 0.5)), c1 = Math.min(W - 1, Math.floor(xs[k + 1] - 0.5)); for (let c = c0; c <= c1; c++) { const i = r * W + c; if (hm > h[i]) h[i] = hm; } }
    }
  }
  if (g.roof) {
    // hip roofs: eaves at 70 % of the height, rising with the distance to the street/courtyard; tall slim bodies get a steep helm
    const m = new Uint8Array(N); for (let i = 0; i < N; i++) m[i] = h[i] > 0 ? 1 : 0;
    const D = edtSq(m, W, H, 0);
    for (let i = 0; i < N; i++) { const v = h[i]; if (!v || (v > 30 && v < 45)) continue; const d = Math.sqrt(D[i]) * cell, k = v >= 45 ? 3 : 0.8; h[i] = Math.min(v, 0.7 * v + d * k); }
  }
  return h;
}

// ---------------------------------------------------------------- pin shapes (mm, centred, y down)
// user STL: scale (longest side = sizeMM), rotate, move to the pin; footprint mask for the plinth
function placeModel(frame, W, H, pxMM, pin, M) {
  const [x, y] = frame.toXY(pin.lat, pin.lon), cell = frame.wM / W;
  const cx = (x + frame.hx) / cell, cy = (frame.hy - y) / cell;
  const mx = (M.min[0] + M.max[0]) / 2, my = (M.min[1] + M.max[1]) / 2;
  const s = pin.sizeMM / Math.max(M.max[0] - M.min[0], M.max[1] - M.min[1]);
  const t = -(pin.rotDeg || 0) * Math.PI / 180, co = Math.cos(t), si = Math.sin(t);
  const pos = new Float32Array(M.pos.length);
  for (let v = 0; v < pos.length; v += 3) {
    const u = (M.pos[v] - mx) * s, w = (M.pos[v + 1] - my) * s;
    pos[v] = cx * pxMM + u * co - w * si; pos[v + 1] = (H - cy) * pxMM + u * si + w * co; pos[v + 2] = (M.pos[v + 2] - M.min[2]) * s;
  }
  // footprint: every cell a triangle touches (edge test with half a cell of slack, like a 1 px outline)
  const foot = new Uint8Array(W * H), I = M.idx, X = v => pos[3 * v] / pxMM, Y = v => H - pos[3 * v + 1] / pxMM;
  for (let k = 0; k < I.length; k += 3) {
    const ax = X(I[k]), ay = Y(I[k]), bx = X(I[k + 1]), by = Y(I[k + 1]), dx = X(I[k + 2]), dy = Y(I[k + 2]);
    const c0 = Math.max(0, Math.floor(Math.min(ax, bx, dx) - 0.5)), c1 = Math.min(W - 1, Math.floor(Math.max(ax, bx, dx) + 0.5));
    const r0 = Math.max(0, Math.floor(Math.min(ay, by, dy) - 0.5)), r1 = Math.min(H - 1, Math.floor(Math.max(ay, by, dy) + 0.5));
    if (c1 - c0 < 2 && r1 - r0 < 2) { for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) foot[r * W + c] = 1; continue; }
    const area = (bx - ax) * (dy - ay) - (by - ay) * (dx - ax), sg = area < 0 ? -1 : 1;
    const l0 = Math.hypot(bx - ax, by - ay) || 1, l1 = Math.hypot(dx - bx, dy - by) || 1, l2 = Math.hypot(ax - dx, ay - dy) || 1;
    for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) {
      const px = c + 0.5, py = r + 0.5;
      if (sg * ((bx - ax) * (py - ay) - (by - ay) * (px - ax)) / l0 >= -0.75 && sg * ((dx - bx) * (py - by) - (dy - by) * (px - bx)) / l1 >= -0.75 && sg * ((ax - dx) * (py - dy) - (ay - dy) * (px - dx)) / l2 >= -0.75) foot[r * W + c] = 1;
    }
  }
  // fill holes (stadium bowl etc.) so the plinth is one solid pad: flood the outside inside the model's bounding box
  let bc0 = W, bc1 = -1, br0 = H, br1 = -1;
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) if (foot[r * W + c]) { if (c < bc0) bc0 = c; if (c > bc1) bc1 = c; if (r < br0) br0 = r; if (r > br1) br1 = r; }
  if (bc1 >= 0) {
    bc0 = Math.max(0, bc0 - 1); br0 = Math.max(0, br0 - 1); bc1 = Math.min(W - 1, bc1 + 1); br1 = Math.min(H - 1, br1 + 1);
    const bw = bc1 - bc0 + 1, bh = br1 - br0 + 1, out = new Uint8Array(bw * bh), st = new Int32Array(bw * bh); let n = 0;
    const seed = (c, r) => { const j = r * bw + c; if (!out[j] && !foot[(r + br0) * W + c + bc0]) { out[j] = 1; st[n++] = j; } };
    for (let c = 0; c < bw; c++) { seed(c, 0); seed(c, bh - 1); } for (let r = 0; r < bh; r++) { seed(0, r); seed(bw - 1, r); }
    while (n) { const j = st[--n], r = (j / bw) | 0, c = j - r * bw; if (c > 0) seed(c - 1, r); if (c < bw - 1) seed(c + 1, r); if (r > 0) seed(c, r - 1); if (r < bh - 1) seed(c, r + 1); }
    for (let r = 0; r < bh; r++) for (let c = 0; c < bw; c++) if (!out[r * bw + c]) foot[(r + br0) * W + c + bc0] = 1;
  }
  return { pos, idx: new Uint32Array(M.idx), foot, cx: Math.floor(cx), cy: Math.floor(cy) };
}
// GPX route as a line mask
function drawRoute(frame, W, H, pxMM, wMM) {
  const cell = frame.wM / W;
  const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H); g.strokeStyle = '#fff'; g.lineCap = 'round'; g.lineJoin = 'round'; g.lineWidth = Math.max(1, wMM / pxMM);
  for (const seg of GPX) { g.beginPath(); seg.forEach(([la, lo], k) => { const [x, y] = frame.toXY(la, lo); const X = (x + frame.hx) / cell, Y = (frame.hy - y) / cell; k ? g.lineTo(X, Y) : g.moveTo(X, Y); }); g.stroke(); }
  const d = g.getImageData(0, 0, W, H).data, o = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) o[i] = d[i * 4] > 127 ? 1 : 0; return o;
}
// title strip text: big title line + small subtitle, centred
function drawTitle(W, Hs, pxMM, t) {
  const c = new OffscreenCanvas(W, Hs), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, W, Hs); g.fillStyle = '#fff'; g.textAlign = 'center'; g.textBaseline = 'alphabetic';
  const k = 1 / pxMM, Hm = Hs * pxMM, Wm = W * pxMM, margin = Math.max(4, Hm * 0.25);
  const font = (sz, wt) => `${wt} ${Math.max(1, sz * k)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
  const fit = (text, sz, wt, maxW) => { g.font = font(sz, wt); const w = g.measureText(text).width * pxMM; return w > maxW ? sz * maxW / w : sz; };
  const hasSub = !!(t.sub && t.sub.trim());
  let s1 = fit(t.text, Hm * (hasSub ? 0.5 : 0.62), 700, Wm - 2 * margin), s2 = hasSub ? fit(t.sub, Hm * 0.2, 600, Wm - 2 * margin) : 0;
  const gap = hasSub ? Hm * 0.1 : 0, block = s1 * 0.72 + gap + s2 * 0.72, top = (Hm - block) / 2;
  g.font = font(s1, 700); g.fillText(t.text, W / 2, (top + s1 * 0.72) * k);
  if (hasSub) { g.font = font(s2, 600); g.fillText(t.sub, W / 2, (top + s1 * 0.72 + gap + s2 * 0.72) * k); }
  const d = g.getImageData(0, 0, W, Hs).data, o = new Uint8Array(W * Hs); for (let i = 0; i < W * Hs; i++) o[i] = d[i * 4] > 127 ? 1 : 0; return o;
}
function drawPin(frame, W, H, pxMM, pin) {
  const [x, y] = frame.toXY(pin.lat, pin.lon), cell = frame.wM / W;
  const cx = (x + frame.hx) / cell, cy = (frame.hy - y) / cell, k = 1 / pxMM, S = pin.sizeMM;
  const mk = () => { const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true }); g.fillStyle = '#000'; g.fillRect(0, 0, W, H); g.setTransform(k, 0, 0, k, cx, cy); g.fillStyle = '#fff'; return [c, g]; };
  const read = g => { g.setTransform(1, 0, 0, 1, 0, 0); const d = g.getImageData(0, 0, W, H).data, o = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) o[i] = d[i * 4] > 127 ? 1 : 0; return o; };
  const [, a] = mk(), [, b] = mk();
  const star = (g, n, R, r) => { g.beginPath(); for (let i = 0; i < 2 * n; i++) { const t = -Math.PI / 2 + i * Math.PI / n, q = i % 2 ? r : R; g.lineTo(Math.cos(t) * q, Math.sin(t) * q); } g.closePath(); g.fill(); };
  switch (pin.shape) {
    case 'herz': {
      const s = S / 2; a.beginPath(); a.moveTo(0, s * 0.95);
      a.bezierCurveTo(-s * 1.25, s * 0.05, -s * 0.75, -s * 1.05, 0, -s * 0.45);
      a.bezierCurveTo(s * 0.75, -s * 1.05, s * 1.25, s * 0.05, 0, s * 0.95); a.fill(); break;
    }
    case 'stern': star(a, 5, S / 2, S / 4.6); break;
    case 'raute': a.beginPath(); a.moveTo(0, -S / 2); a.lineTo(S * 0.36, 0); a.lineTo(0, S / 2); a.lineTo(-S * 0.36, 0); a.closePath(); a.fill(); break;
    case 'schluessel': {   // red disc, white key raised on top (own simple drawing of the Bremer Schlüssel motif)
      a.beginPath(); a.arc(0, 0, S / 2, 0, 2 * Math.PI); a.fill();
      const s = S;
      b.beginPath(); b.arc(0, s * 0.24, s * 0.13, 0, 2 * Math.PI); b.arc(0, s * 0.24, s * 0.06, 0, 2 * Math.PI, true); b.fill('evenodd');  // bow
      b.fillRect(-s * 0.04, -s * 0.36, s * 0.08, s * 0.5);                                   // shank
      b.fillRect(-s * 0.22, -s * 0.36, s * 0.18, s * 0.06); b.fillRect(-s * 0.22, -s * 0.26, s * 0.18, s * 0.06);  // bit with notch
      b.fillRect(-s * 0.22, -s * 0.36, s * 0.06, s * 0.16);
      break;
    }
    case 'flagge': {      // Speckflagge: red/white stripes, checkered hoist; colour 1 = red parts, colour 2 = white parts
      const w = S * 1.5, hh = S, x0 = -w / 2, y0 = -hh / 2, n = 8, sh = hh / n, cw = w * 0.14;
      a.fillRect(x0, y0, w, hh);                                 // whole flag in colour 1 …
      for (let i = 1; i < n; i += 2) b.fillRect(x0 + 2 * cw, y0 + i * sh, w - 2 * cw, sh);      // … white stripes
      for (let r = 0; r < n; r++) for (let c = 0; c < 2; c++) if ((r + c) % 2) b.fillRect(x0 + c * cw, y0 + r * sh, cw, sh);  // checkers
      break;
    }
    default: a.beginPath(); a.arc(0, 0, S / 2, 0, 2 * Math.PI); a.fill();
  }
  let pin1 = read(a), pin2 = read(b);
  if (pin.shape === 'flagge') { for (let i = 0; i < pin1.length; i++) if (pin2[i]) pin1[i] = 1; }
  return { pin1, pin2 };
}

// ================================================================ LASER (Bambu R1 & Co.): gestapelte Platten als SVG
// Logik wie bei Ebenen-Karten (LaserMapMaker): unten Wasser-Basis, darauf Land mit ausgeschnittenem Wasser,
// darauf das ausgeschnittene Straßennetz am Rahmen, optional Hauptstraßen, oben ein Rahmen mit Titel.
// Relief-Modus: eine Platte je Höhenstufe mit Passlinie der nächsten Stufe. Graustufen: ein PNG mit DPI.
// cut widths in mm (street plate). Thin enough to read as a street network at 1:20.000–1:40.000, thick enough for 1.5–3 mm plywood
const LROAD = { motorway: 1.3, trunk: 1.2, primary: 1.1, secondary: 0.95, tertiary: 0.85, unclassified: 0.7, residential: 0.7, living_street: 0.7,
  runway: 1.8, taxiway: 0.75, motorway_link: 0.75, trunk_link: 0.75, primary_link: 0.7, secondary_link: 0.7, tertiary_link: 0.7 };
const PLATE_CLS = { main: ['main'], mid: ['main', 'mid'], all: ['main', 'mid', 'minor'] };
const MAT = { water: '#5d8fb8', street: '#ead7b5', main: '#f5ead2', frame: '#7d5d40', gray: '#c9a77f' };
// material colours for preview and 3D: wood, one-colour card in tones, or hypsometric card colours
const hexRgb = h => { const v = parseInt((h || '#4a6b82').slice(1), 16); return [v >> 16 & 255, v >> 8 & 255, v & 255]; };
const mixC = (a, b, t) => a.map((v, i) => Math.round(v + (b[i] - v) * t));
const rgbS = c => `rgb(${c.join(',')})`;
const HYPS = ['#3f6b45', '#6f9a58', '#a9c27a', '#e0d99a', '#d8b47c', '#b8875a', '#8f6347', '#efe9e1'].map(hexRgb);
function matTone(k, n, L) {
  const t0 = n > 1 ? k / (n - 1) : 0, t = L.matInvert ? 1 - t0 : t0;
  if (L.matMode === 'card') { const b = hexRgb(L.matColor); return rgbS(mixC(mixC(b, [0, 0, 0], 0.45), mixC(b, [255, 255, 255], 0.62), t)); }
  if (L.matMode === 'hyps') { const x = t * (HYPS.length - 1), i = Math.min(HYPS.length - 2, Math.floor(x)); return rgbS(mixC(HYPS[i], HYPS[i + 1], x - i)); }
  return woodTone(k, n);
}
const matName = L => L.matMode === 'wood' || !L.matMode ? 'Holz' : `Karton ${String(L.thickMM).replace('.', ',')} mm` + (L.matMode === 'card' ? ' (Farbtöne)' : ' (farbig)');
const woodTone = (k, n) => { const t = n > 1 ? k / (n - 1) : 0; const a = [176, 134, 92], b = [226, 196, 150]; return `rgb(${a.map((v, i) => Math.round(v + (b[i] - v) * t)).join(',')})`; };
// preview tones = what the laser burns: dark for deep fills, lighter for shallow ones (no green on wood)
const OVER = { settl: 'rgba(60,38,20,.22)', runway: 'rgba(45,28,14,.8)', apron: 'rgba(60,38,20,.3)', bld: 'rgba(50,30,15,.8)', road: 'rgba(60,38,20,.5)', green: 'rgba(70,45,25,.32)', water: 'rgba(60,38,20,.4)', text: 'rgba(40,25,12,.88)', pin: 'rgba(45,25,12,.9)' };

function canvasMask(W, H, draw) {
  const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: true });
  cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H); cx.fillStyle = '#fff'; cx.strokeStyle = '#fff'; cx.lineCap = 'round'; cx.lineJoin = 'round';
  draw(cx);
  const d = cx.getImageData(0, 0, W, H).data, o = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) o[i] = d[i * 4] > 127 ? 1 : 0; return o;
}
function textMask(text, sizeMM, px, weight = 700) {
  const k = 1 / px, probe = new OffscreenCanvas(8, 8).getContext('2d'), font = `${weight} ${Math.max(1, sizeMM * k)}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
  probe.font = font; const w = Math.ceil(probe.measureText(text).width) + 4, h = Math.ceil(sizeMM * k * 1.1) + 4;
  const m = canvasMask(w, h, g => { g.font = font; g.textBaseline = 'middle'; g.textAlign = 'center'; g.fillText(text, w / 2, h / 2); });
  return { m, w, h };
}
function blit(dst, DW, DH, src, sw, sh, cx, cy) {
  const x0 = Math.round(cx - sw / 2), y0 = Math.round(cy - sh / 2);
  for (let r = 0; r < sh; r++) { const y = y0 + r; if (y < 0 || y >= DH) continue; for (let c = 0; c < sw; c++) { const x = x0 + c; if (x < 0 || x >= DW) continue; if (src[r * sw + c]) dst[y * DW + x] = 1; } }
}

async function buildLaser(p) {
  const L = { ...p.laser };
  // plates only: no engraving and no decorative scoring (glue guides stay, they are their own switches)
  if (L.noEngrave && L.mode !== 'gray') Object.assign(L, { bldEngrave: false, greenEngrave: false, roadEngrave: 'off', railScore: false });
  // clean style: only the relief plus a few fine scored outlines (towns, optionally main roads), no area engraving
  const CLEAN = L.style === 'clean' && L.mode !== 'gray';
  if (CLEAN) Object.assign(L, { bldEngrave: false, greenEngrave: false, roadEngrave: L.cleanRoadFill && L.cleanRoadFill !== 'off' ? 'fill' : L.cleanRoads ? 'line' : 'off', lineCls: 'main', engCls: L.cleanRoadFill, railScore: false, airEngrave: false, sportScore: false, waterThin: L.waterThin === 'engrave' ? 'drop' : L.waterThin });
  const NE = L.noEngrave && L.mode !== 'gray', fr = S.frame, f = S.feats, TM = [], t00 = performance.now(); let tl = t00; const lap = n => { const t = performance.now(); TM.push(n + ' ' + Math.round(t - tl)); tl = t; };
  const a = fr.wM / fr.hM, strip0 = p.title ? p.title.hMM : 0;
  let mapW = a >= 1 ? L.sizeMM : L.sizeMM * a, mapH = mapW / a;
  let px = L.detailMM;
  const cells0 = ((mapW + 2 * L.frameMM) / px) * ((mapH + 2 * L.frameMM + strip0) / px);
  if (cells0 > 12e6) px *= Math.sqrt(cells0 / 12e6);
  const W = Math.round(mapW / px), H = Math.round(mapH / px); px = mapW / W; mapH = H * px;
  const F = Math.round(L.frameMM / px), SX = strip0 ? Math.round(strip0 / px) : 0, PW = W + 2 * F, PH = H + 2 * F + SX, N = W * H, PN = PW * PH;
  const plateW = PW * px, plateH = PH * px, cell = fr.wM / W, mm = v => v / px;
  const X = x => (x + fr.hx) / cell, Y = y => (fr.hy - y) / cell;
  prog('Laser: Kartenteile rastern …', 0.05);
  // ---- masks on the map grid
  const path = (g, q) => { g.moveTo(X(q[0]), Y(q[1])); for (let i = 2; i < q.length; i += 2) g.lineTo(X(q[i]), Y(q[i + 1])); };
  const polys = (g, list) => { for (const ps of list) { g.beginPath(); for (const r of ps) { path(g, r.p); g.closePath(); } g.fill('evenodd'); } };
  const lines = (g, list, wmm) => { for (const l of list) { const w = wmm(l); if (!w) continue; g.lineWidth = Math.max(1, mm(w)); g.beginPath(); path(g, l.p); g.stroke(); } };
  // laser road classes are independent of the 3D print's: the street plate takes plateCls, everything else is engraved/scored
  const cls = l => ROAD_CLASS[l.k], plateSet = new Set(PLATE_CLS[L.plateCls] || PLATE_CLS.mid);
  const streetOn = L.mode === 'city' && L.streetPlate && p.show.road;
  const AIRK = new Set(['runway', 'taxiway']);   // airport: engraved on the land, never part of the street plate
  const onPlate = l => p.show.road && !AIRK.has(l.k) && plateSet.has(cls(l)), onEng = l => p.show.road && !AIRK.has(l.k) && (!streetOn || !plateSet.has(cls(l)));
  const sc = L.roadScale || 1;
  // street plate has its own minimum (thin 1.5–2 mm plywood), so the hierarchy motorway > main > side road survives
  // dual carriageways (two one-way lines) are drawn narrower each, so the pair has the real width instead of a fat bar
  const DUAL = new Set(['motorway', 'trunk', 'primary', 'secondary']);
  const roadW = l => LROAD[l.k] * sc * (l.o && DUAL.has(l.k) ? 0.62 : 1);
  const cutW = l => onPlate(l) ? Math.max(L.roadMinMM || 0.7, roadW(l)) : 0;
  const ENGSET = { main: ['main'], mid: ['main', 'mid'], all: ['main', 'mid', 'minor'] }[L.engCls] ? new Set({ main: ['main'], mid: ['main', 'mid'], all: ['main', 'mid', 'minor'] }[L.engCls]) : null;
  const engW = l => onEng(l) && (!ENGSET || ENGSET.has(cls(l))) ? Math.max(0.2, LROAD[l.k] * 0.5 * sc) : 0;
  const water0 = p.show.water ? canvasMask(W, H, g => { polys(g, f.wareas); lines(g, f.wlines, l => l.k === 'river' ? 1.2 : L.streams ? (l.k === 'canal' ? 0.5 : 0.35) : 0); }) : new Uint8Array(N);
  const roadCut = canvasMask(W, H, g => lines(g, f.roads, cutW));
  const mainCut = canvasMask(W, H, g => lines(g, f.roads.filter(l => cls(l) === 'main'), cutW));
  const roadEng = canvasMask(W, H, g => lines(g, f.roads, engW));
  // airport: runways deep, taxiways and apron light; sports grounds as scored outline
  const airOn = L.airEngrave && p.show.road && !NE;
  const runway = airOn ? canvasMask(W, H, g => { lines(g, f.roads.filter(l => l.k === 'runway'), () => Math.max(0.6, 45 * px / cell)); polys(g, f.apron.filter(a => a.k === 'runway')); }) : null;
  const apron = airOn ? canvasMask(W, H, g => { polys(g, f.apron); lines(g, f.roads.filter(l => l.k === 'taxiway'), () => 0.3); }) : null;
  const sport = L.sportScore && !NE && (f.sport || []).length ? canvasMask(W, H, g => polys(g, f.sport)) : null;
  let bld = p.show.settl ? canvasMask(W, H, g => polys(g, S.buildings && f.bld.length ? f.bld : f.settl)) : new Uint8Array(N);
  // detail level: neighbouring buildings merge into blocks, tiny ones vanish (fewer laser moves, cleaner look)
  if (L.bldCloseMM > 0) bld = closeR(bld, W, H, mm(L.bldCloseMM / 2));
  if (L.bldMinMM2 > 0) bld = cleanSmall(bld, W, H, Math.max(1, Math.round(L.bldMinMM2 / (px * px))));
  const green = p.show.forest ? canvasMask(W, H, g => { polys(g, f.forest); polys(g, f.park || []); }) : new Uint8Array(N);
  let pin = null; const pinOn = p.pin && p.pin.on && !NE && !CLEAN;
  if (pinOn) {
    if (p.pin.shape === 'stadion' || p.pin.shape === 'modell') {
      const src = p.pin.shape === 'stadion' ? (STADIUM && STADIUM.size === p.pin.sizeMM ? STADIUM : (STADIUM = { ...makeWeserstadion(p.pin.sizeMM), size: p.pin.sizeMM })) : MODEL;
      if (src) pin = placeModel(fr, W, H, px, p.pin, src).foot;
    } else { const d = drawPin(fr, W, H, px, p.pin); pin = d.pin1; for (let i = 0; i < N; i++) if (d.pin2[i]) pin[i] = 0; }
  }
  lap('raster');
  // water: no specks, no land slivers between water bodies (they would break out of the plate)
  // narrow water (Ochtum, ditches, park lakes) is only 0.3–0.6 mm wide at city scale and breaks into dashes:
  // close small gaps, widen everything thinner than the minimum width, then drop real specks
  let water = water0, wKeep = null, waterEng = null;
  if (L.waterMinMM > 0) {
    // below the cut width a slot neither drops out cleanly nor shows the acrylic: engrave it (default), widen it or drop it
    const wr = mm(L.waterMinMM / 2), mode = NE && L.waterThin === 'engrave' ? 'drop' : L.waterThin || 'engrave';
    water = closeR(water, W, H, mm(0.3));
    const wo = openR(water, W, H, wr), thin = new Uint8Array(N); for (let i = 0; i < N; i++) thin[i] = water[i] && !wo[i] ? 1 : 0;
    if (mode === 'widen') { wKeep = dilateR(thin, W, H, wr); for (let i = 0; i < N; i++) if (wKeep[i]) water[i] = 1; }
    else {
      // decide per water body, so a moat (Wallanlagen) is either cut or engraved as a whole, never patchy
      const C = components(water, W, H), tc = new Int32Array(C.n);
      for (let i = 0; i < N; i++) if (thin[i]) tc[C.lab[i]]++;
      // larger water bodies (Wallanlagen moat) are always cut: their thin stretches get widened to the cut width
      const bigMin = Math.round((L.waterBigMM2 || 0) / (px * px)), big = new Uint8Array(C.n), whole = new Uint8Array(C.n);
      for (let c = 0; c < C.n; c++) { big[c] = bigMin > 0 && C.size[c] >= bigMin ? 1 : 0; whole[c] = !big[c] && tc[c] > 0.5 * C.size[c] ? 1 : 0; }
      const bigThin = new Uint8Array(N); let anyBig = false; for (let i = 0; i < N; i++) if (thin[i] && big[C.lab[i]]) { bigThin[i] = 1; anyBig = true; }
      if (anyBig) wKeep = dilateR(bigThin, W, H, wr);
      const sel = new Uint8Array(N); for (let i = 0; i < N; i++) if (water[i] && !big[C.lab[i]] && (whole[C.lab[i]] || thin[i])) sel[i] = 1;
      const near = dilateR(wo, W, H, 2);
      for (let i = 0; i < N; i++) if (sel[i]) water[i] = 0;
      if (mode === 'engrave') { waterEng = dilateR(sel, W, H, mm(0.08)); for (let i = 0; i < N; i++) if (near[i] && !sel[i] && !whole[C.lab[i]]) waterEng[i] = 0; }
      if (wKeep) for (let i = 0; i < N; i++) if (wKeep[i]) { water[i] = 1; if (waterEng) waterEng[i] = 0; }
    }
  }
  // weirs and foot bridges stay as a wooden bar across the water (cut-able width), so they also tie islands to the shore
  if (L.footBridge && (f.footbridge || []).length) { const fb = canvasMask(W, H, g => lines(g, f.footbridge, () => Math.max(L.stegMM, 0.8))); for (let i = 0; i < N; i++) if (fb[i]) { water[i] = 0; if (wKeep) wKeep[i] = 0; } }
  { // ponds below the cut minimum are engraved instead of vanishing (a small lake like the Hollersee stays visible)
    const kept = cleanSmall(water, W, H, Math.max(2, Math.round((L.pondMinMM2 || 1.5) / (px * px))));
    if (L.waterThin !== 'drop' && !NE) { if (!waterEng) waterEng = new Uint8Array(N); for (let i = 0; i < N; i++) if (water[i] && !kept[i]) waterEng[i] = 1; }
    water = kept;
  }
  let islands = 0;
  if (L.waterCut) {
    let land = new Uint8Array(N); for (let i = 0; i < N; i++) land[i] = water[i] ? 0 : 1;
    // islands = land pieces that do not reach the map edge (the edge joins the frame)
    const edge = new Uint8Array(N); for (let c = 0; c < W; c++) { edge[c] = 1; edge[(H - 1) * W + c] = 1; } for (let r = 0; r < H; r++) { edge[r * W] = 1; edge[r * W + W - 1] = 1; }
    const minI = Math.round(L.islandMinMM2 / (px * px));
    // 1. slivers first: pontoons, jetties and quay strips inside the river (Schlachte) are small AND have no solid core
    //    -> water, never inflated land. Small compact islands stay for merging.
    const rS = mm(Math.max(0.3, L.stegMM / 2));
    { const op0 = openR(land, W, H, rS), C = components(land, W, H, edge), core = new Int32Array(C.n);
      for (let i = 0; i < N; i++) if (op0[i]) core[C.lab[i]]++;
      for (let i = 0; i < N; i++) { const c = C.lab[i]; if (land[i] && !C.touch[c] && C.size[c] < minI && core[c] === 0) land[i] = 0; } }
    // 2. thin protrusions of the shore disappear (opening); only real islands that are thin get widened
    const op = openR(land, W, H, rS), lo = Uint8Array.from(op);
    const CI = components(land, W, H, edge), isl = new Uint8Array(N); for (let i = 0; i < N; i++) if (land[i] && !CI.touch[CI.lab[i]]) isl[i] = 1;
    if (L.thinLand === 'widen') {
      const thin = new Uint8Array(N); for (let i = 0; i < N; i++) thin[i] = isl[i] && !op[i] ? 1 : 0;
      const wide = dilateR(thin, W, H, rS); for (let i = 0; i < N; i++) if (wide[i]) lo[i] = 1;
    }
    // 3. real islands closer than the merge distance become one piece (the shore stays as it is)
    if (L.islandMergeMM > 0) { const CL = components(lo, W, H, edge), isl2 = new Uint8Array(N); for (let i = 0; i < N; i++) isl2[i] = lo[i] && !CL.touch[CL.lab[i]] ? 1 : 0;
      const merged = closeR(isl2, W, H, mm(L.islandMergeMM / 2)); for (let i = 0; i < N; i++) if (merged[i]) lo[i] = 1; }
    if (wKeep) for (let i = 0; i < N; i++) if (wKeep[i]) lo[i] = 0;   // water width wins over land slivers
    for (let i = 0; i < N; i++) water[i] = lo[i] ? 0 : 1;
    // 4. count what is left as islands, drop pieces that shrank below the minimum
    const C = components(lo, W, H, edge), drop = new Uint8Array(C.n);
    for (let c = 0; c < C.n; c++) if (!C.touch[c]) { if (C.size[c] < minI) drop[c] = 1; else islands++; }
    for (let i = 0; i < N; i++) if (lo[i] && drop[C.lab[i]]) water[i] = 1;
  }
  // ---- levels
  let lev = new Int32Array(N), nlev = 1, L0 = null;
  if (L.mode !== 'city') {
    prog('Laser: Höhenstufen …', 0.2);
    const key = 'L' + W + 'x' + H; if (S.laserDemKey !== key) { S.laserDem = sampleDEM(S.dem, fr, W, H); S.laserDemKey = key; }
    L0 = computeLevels(S.laserDem, W, H, { ...p, pxMM: px, cellM: cell, minIslandMM2: Math.max(p.minIslandMM2, L.stegMM * L.stegMM * 4) });
    lev = L0.lev; for (const v of lev) nlev = Math.max(nlev, v + 1);
  }
  lap('levels');
  // ---- plate-grid helpers
  const toPlate = m => { const o = new Uint8Array(PN); for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) if (m[r * W + c]) o[(r + F) * PW + c + F] = 1; return o; };
  const ring = new Uint8Array(PN); for (let r = 0; r < PH; r++) for (let c = 0; c < PW; c++) if (r < F || c < F || c >= F + W || r >= F + H) ring[r * PW + c] = 1;
  const holes = L.holes && L.frameMM >= 6 ? (() => { const R = mm(L.holeMM / 2), q = mm(L.frameMM / 2), cs = [[q, q], [PW - q, q], [q, PH - q], [PW - q, PH - q]], o = new Uint8Array(PN);
    for (const [cx, cy] of cs) for (let r = Math.floor(cy - R - 1); r <= cy + R + 1; r++) for (let c = Math.floor(cx - R - 1); c <= cx + R + 1; c++) if (r >= 0 && c >= 0 && r < PH && c < PW && Math.hypot(c + 0.5 - cx, r + 0.5 - cy) <= R) o[r * PW + c] = 1; return o; })() : null;
  // assembly frame: map and frame are cut apart (thin gap along the map edge) and held only by tabs; the frame with
  // its pin holes aligns every layer while gluing and is broken off afterwards -> frameless map
  const BREAK = L.breakFrame && F > 0, gapC = Math.max(1, Math.round(Math.max(0.1, L.kerfMM) / px));
  // separating cut exactly along the map edge, interrupted by tabs every ~35 mm (the frame holds the map only there)
  const breakLine = BREAK ? (() => { const x0 = F * px, y0 = F * px, x1 = (F + W) * px, y1 = (F + H) * px, sites = [];
    for (let x = x0 + 15; x < x1 - 10; x += 35) sites.push([x, y0], [x, y1]); for (let y = y0 + 15; y < y1 - 10; y += 35) sites.push([x0, y], [x1, y]);
    const rect = [];
    for (let x = x0; x < x1; x += 1) rect.push(x, y0); for (let y = y0; y < y1; y += 1) rect.push(x1, y); for (let x = x1; x > x0; x -= 1) rect.push(x, y1); for (let y = y1; y > y0; y -= 1) rect.push(x0, y);
    return tabRingAt(rect, sites, 1, Math.max(L.tabMM, 0.5)) || []; })() : [];
  const finish = m => { if (holes) for (let i = 0; i < PN; i++) if (holes[i]) m[i] = 0; return m; };
  const and = (x, y) => { const o = new Uint8Array(x.length); for (let i = 0; i < x.length; i++) o[i] = x[i] && y[i] ? 1 : 0; return o; };
  const minus = (x, ...ys) => { const o = Uint8Array.from(x); for (const y of ys) if (y) for (let i = 0; i < o.length; i++) if (y[i]) o[i] = 0; return o; };
  const or = (...ms) => { const a = ms.filter(Boolean); if (!a.length) return null; const o = Uint8Array.from(a[0]); for (const y of a.slice(1)) for (let i = 0; i < o.length; i++) if (y[i]) o[i] = 1; return o; };
  const count = m => { let n = 0; for (let i = 0; i < m.length; i++) n += m[i]; return n; };
  const tol = L.tolMM || 0.035;
  const cutRings = m => maskRings(m, PW, PH, px, { grow: L.kerfMM / 2, minArea: 0.2, tol, smooth: 2 });
  const fillRings = m => maskRings(m, W, H, px, { ox: F, oy: F, minArea: Math.max(0.03, (L.bldMinMM2 || 0) / 2), tol });
  // vectors: frame metres -> plate mm, clipped to the map window
  const vx = x => ((x + fr.hx) / cell + F) * px, vy = y => ((fr.hy - y) / cell + F) * px;   // same transform as the raster masks
  const vec = q => { const o = new Array(q.length); for (let i = 0; i < q.length; i += 2) { o[i] = vx(q[i]); o[i + 1] = vy(q[i + 1]); } return o; };
  const clipMap = ls => ls.flatMap(l => clipLine(l, F * px, F * px, (F + W) * px, (F + H) * px));
  const rail = L.railScore && p.show.rail ? clipMap(f.rail.filter(l => l.k === 'rail').map(l => vec(l.p))) : [];
  const route = p.route && GPX && !NE ? clipMap(GPX.map(seg => { const o = []; for (const [la, lo] of seg) { const [x, y] = fr.toXY(la, lo); o.push(vx(x), vy(y)); } return o; })) : [];
  const roadLines = L.roadEngrave === 'line' ? clipMap(f.roads.filter(l => onEng(l) && (!L.lineCls || cls(l) === L.lineCls)).map(l => vec(l.p))) : [];
  // town outlines: built-up areas merged, small ones dropped, smoothed, scored as one fine line
  // clean style: merged built-up areas, used for the scored outline and/or a light area engraving
  const townMask = CLEAN && (L.cleanTown || L.cleanSettl) && (f.settl || []).length ? (() => { const t = canvasMask(W, H, g => polys(g, f.settl));
    return openR(cleanSmall(closeR(t, W, H, mm(0.8)), W, H, Math.round(15 / (px * px))), W, H, mm(0.5)); })() : null;
  const townLines = townMask && L.cleanTown ? clipMap(maskRings(townMask, W, H, px, { ox: F, oy: F, minArea: 10, tol: 0.06, smooth: 3 }).map(r => [...r.p, r.p[0], r.p[1]])) : [];
  // split polylines by the level they run on (relief mode)
  const levAt = (x, y) => { const c = Math.min(W - 1, Math.max(0, Math.floor(x / px - F))), r = Math.min(H - 1, Math.max(0, Math.floor(y / px - F))); return lev[r * W + c]; };
  const byLevel = ls => { const out = Array.from({ length: nlev }, () => []); for (const l of ls) { let cur = null, ck = -1;
    for (let i = 2; i < l.length; i += 2) { const k = levAt((l[i - 2] + l[i]) / 2, (l[i - 1] + l[i + 1]) / 2); if (k !== ck || !cur) { if (cur) out[ck].push(cur); cur = [l[i - 2], l[i - 1]]; ck = k; } cur.push(l[i], l[i + 1]); }
    if (cur) out[ck].push(cur); } return out; };
  const railL = byLevel(rail), routeL = byLevel(route), roadL = byLevel(roadLines), townL = byLevel(townLines);
  // ---- plates (bottom -> top)
  const plates = [];
  const add = (name, mat, matName, m, fills = {}, ls = {}) => plates.push({ name, mat, matName, m, fills, lines: ls });
  const fullPlate = () => finish(new Uint8Array(PN).fill(1));
  const water2 = L.waterCut ? water : null;
  if (L.mode === 'gray') {
    add('Relief (Graustufen)', MAT.gray, 'Holz/Acryl, Graustufen-Gravur', fullPlate());
  } else {
    // relief: water lies on the level it flows through and is cut only one plate deep ('step'), stepping down the valley;
    // 'through' cuts it down to the water base. A water base is only needed where water reaches the lowest level.
    const stepWater = L.mode !== 'city' && L.waterDepth !== 'through';
    // 'river': rivers (Wupper) are cut down to the blue base along their whole course; brooks, ponds and lakes step with the terrain
    // drawn at least 1.5 mm wide: a narrower slot through 14 plates is a dark crack, the blue base would not show
    const riverM = stepWater && L.waterDepth === 'river' && water2 ? closeR(canvasMask(W, H, g => { polys(g, (f.wareas || []).filter(a => a.k === 'river')); lines(g, f.wlines || [], l => l.k === 'river' ? Math.max(1.5, L.waterMinMM || 0) : 0); }), W, H, mm(0.3)) : null;
    // river bed level: lowest level among the water cells within ~2.5 mm, so a river spanning two levels across its width
    // gets one continuous bed that only steps down along its course (instead of fragments at different heights)
    const wlev = stepWater && water2 ? (() => { const r = Math.max(1, Math.round(2.5 / px)), BIG = 1 << 20, a = new Int32Array(N), b = new Int32Array(N);
      for (let i = 0; i < N; i++) a[i] = water2[i] ? lev[i] : BIG;
      const run = (src, dst, len, stride, count, step) => { const q = new Int32Array(len); for (let o = 0; o < count; o++) { const base = o * step; let h = 0, t = 0;
        for (let j = 0; j < len + r; j++) { if (j < len) { const v = src[base + j * stride]; while (t > h && src[base + q[t - 1] * stride] >= v) t--; q[t++] = j; }
          const c = j - r; if (c >= 0 && c < len) { while (q[h] < c - r) h++; dst[base + c * stride] = src[base + q[h] * stride]; } } } };
      run(a, b, W, 1, H, W); run(b, a, H, W, W, 1);
      for (let i = 0; i < N; i++) if (water2[i]) a[i] = Math.min(a[i], lev[i]); return a; })() : null;
    const needBase = L.waterCut && (stepWater ? (() => { for (let i = 0; i < N; i++) if (water[i] && (wlev[i] === 0 || (riverM && riverM[i]))) return true; return false; })() : count(water) > 0);
    if (needBase) add('Wasser-Basis', MAT.water, 'blaues Acryl oder blau lackiertes MDF', fullPlate());
    const streetPlate = streetOn;
    // final cut region of every level first, so the guide line on plate k is exactly the outline of plate k+1
    const regs = [];
    for (let k = 0; k < nlev; k++) {
      let reg = new Uint8Array(N); for (let i = 0; i < N; i++) reg[i] = lev[i] >= k ? 1 : 0;
      if (water2) { if (stepWater) { for (let i = 0; i < N; i++) if (water2[i] && (wlev[i] <= k || (riverM && riverM[i]))) reg[i] = 0; } else reg = minus(reg, water2); }
      if (k > 0) reg = and(cleanSmall(openR(reg, W, H, mm(L.stegMM / 2)), W, H, Math.round(2 / (px * px))), regs[k - 1]);
      regs.push(reg);
    }
    for (let k = 0; k < nlev; k++) {
      prog(`Laser: Platte ${plates.length + 1} …`, 0.3 + 0.5 * k / nlev);
      const reg = regs[k], nxt = k + 1 < nlev ? regs[k + 1] : new Uint8Array(N);
      const vis = minus(reg, nxt), zone = k + 1 < nlev ? and(reg, dilateR(vis, W, H, mm(1))) : reg;
      const pm = k === 0 ? (() => { const o = toPlate(reg); for (let i = 0; i < PN; i++) if (ring[i]) o[i] = 1; return o; })() : (() => { const o = toPlate(reg); if (F) for (let i = 0; i < PN; i++) if (ring[i]) o[i] = 1; return o; })();
      const fills = {}, ls = {};
      // with a street plate the plate covers its own classes; the smaller streets are engraved on the land underneath
      const roadF = L.roadEngrave === 'fill' ? minus(and(roadEng, zone), streetPlate ? roadCut : null) : null;
      const mB = L.bldEngrave ? minus(and(bld, zone), roadF, water2) : null, mR = roadF ? minus(roadF, water2) : null;
      const gz = L.greenEngrave ? minus(and(green, zone), roadF, bld, water2) : null, hatch = L.greenStyle === 'hatch';
      const mG = gz && !hatch ? gz : null, mW = !NE && p.show.water ? (!L.waterCut ? minus(and(water, zone), roadF) : waterEng ? minus(and(waterEng, zone), roadF) : null) : null, mP = pin ? and(pin, zone) : null;
      if (mB) fills.bld = fillRings(mB);
      if (mR) fills.road = fillRings(mR);
      if (mG) fills.green = fillRings(mG);
      if (mW) fills.water = fillRings(mW);
      if (mP) fills.pin = fillRings(mP);
      let mH = null;
      if (gz && hatch) {
        // forest/parks as scored hatching: 45° lines, spacing hatchMM, clipped to the green area
        const sp = L.hatchMM, st2 = px / 2, ls2 = [], D = (W + H) * px;
        for (let t = sp / 2; t < D; t += sp) { let cur = null;
          for (let u = 0; u <= t; u += st2) { const x = u, y = t - u, c = Math.floor(x / px), r = Math.floor(y / px), inside = c < W && r < H && gz[r * W + c];
            if (inside) { if (!cur) cur = [x + F * px, y + F * px]; else cur.length = 2, cur.push(x + F * px, y + F * px); }
            else if (cur) { if (cur.length >= 4 && Math.hypot(cur[2] - cur[0], cur[3] - cur[1]) > 0.3) ls2.push(cur); cur = null; } }
          if (cur && cur.length >= 4) ls2.push(cur); }
        ls.greenline = ls2;
        mH = new Uint8Array(N); const lw = Math.max(px, 0.25), k2 = Math.SQRT1_2;
        for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) { const i = r * W + c; if (gz[i] && (((c + r) * px * k2) % (sp * k2)) < lw) mH[i] = 1; }
      }
      const mRw = runway ? and(runway, zone) : null, mAp = apron ? minus(and(apron, zone), runway, bld) : null;
      if (mRw) fills.runway = fillRings(mRw);
      if (mAp) fills.apron = fillRings(mAp);
      if (sport) ls.sportline = maskRings(cleanSmall(and(sport, zone), W, H, Math.round(1 / (px * px))), W, H, px, { ox: F, oy: F, minArea: 0.8, tol: 0.05 }).map(r => [...r.p, r.p[0], r.p[1]]);
      const mS = townMask && L.cleanSettl ? minus(and(townMask, zone), roadF, water2) : null;
      if (mS) fills.settl = fillRings(mS);
      const eng = { deep: or(mB, mP, mRw), light: or(mR, mG, mW, mH, mAp, mS) };
      if (k + 1 < nlev && L.guides) ls.score = maskRings(nxt, W, H, px, { ox: F, oy: F, minArea: 0.5, tol: 0.03 }).map(r => [...r.p, r.p[0], r.p[1]]);
      ls.score = [...(ls.score || []), ...railL[k], ...routeL[k]];
      if (roadL[k].length) ls.roadline = roadL[k];
      if (townL[k].length) ls.townline = townL[k];
      add(L.mode === 'city' ? 'Land' : `Stufe ${k + 1} von ${nlev}`, matTone(k, nlev, L), L.mode === 'city' && (!L.matMode || L.matMode === 'wood') ? 'Holz (Pappel/Birke)' : matName(L), finish(pm), fills, ls);
      plates[plates.length - 1].eng = eng;
    }
    if (streetPlate) {
      const net = (src, name, mat) => {
        let m = toPlate(src); if (F) for (let i = 0; i < PN; i++) if (ring[i]) m[i] = 1;
        const C = components(m, PW, PH, F ? ring : null), minC = Math.round(L.minPieceMM2 / (px * px));
        for (let i = 0; i < PN; i++) if (m[i]) { const c = C.lab[i]; if (F ? !C.touch[c] && (!L.streetLoose || C.size[c] < minC) : C.size[c] < minC) m[i] = 0; }
        // small blocks enclosed by streets stay solid instead of being cut out as tiny holes
        if (L.blockMinMM2 > 0) { const inv = new Uint8Array(PN); for (let i = 0; i < PN; i++) inv[i] = m[i] ? 0 : 1;
          const edge = new Uint8Array(PN); for (let c = 0; c < PW; c++) { edge[c] = 1; edge[(PH - 1) * PW + c] = 1; } for (let r = 0; r < PH; r++) { edge[r * PW] = 1; edge[r * PW + PW - 1] = 1; }
          const C = components(inv, PW, PH, edge), minB = Math.round(L.blockMinMM2 / (px * px));
          for (let i = 0; i < PN; i++) if (inv[i] && !C.touch[C.lab[i]] && C.size[C.lab[i]] < minB) m[i] = 1; }
        add(name, mat, 'Holz, dünn (1,5–3 mm)', finish(m));
        // finish on the street plate itself: carriageway centre line on wide roads, fine edge line inside every road
        const ls = plates[plates.length - 1].lines;
        if (L.streetCenter && !NE) {
          // dashed lane line like a real road marking, ramps included; carriageways need at least the minimum width
          const sel = f.roads.filter(l => onPlate(l) && (name !== 'Hauptstraßen' || cls(l) === 'main') && Math.max(L.roadMinMM || 0.7, roadW(l)) >= 0.7);
          ls.streetline = clipMap(sel.map(l => vec(l.p))).flatMap(l => dashLine(l, 1.0, 0.7));
          // bridge heads: short cross lines at both ends of every bridge
          const heads = [];
          for (const l of sel) if (l.b) { const q = vec(l.p), w = Math.max(L.roadMinMM || 0.7, roadW(l)) / 2 + 0.35;
            for (const [a, b] of [[0, 2], [q.length - 2, q.length - 4]]) { const dx = q[b] - q[a], dy = q[b + 1] - q[a + 1], d = Math.hypot(dx, dy) || 1, nx = -dy / d, ny = dx / d;
              heads.push([q[a] + nx * w, q[a + 1] + ny * w, q[a] - nx * w, q[a + 1] - ny * w]); } }
          ls.streetline.push(...clipMap(heads));
        }
        if (L.streetEdge && !NE) { const road = new Uint8Array(PN); for (let i = 0; i < PN; i++) road[i] = m[i] && !ring[i] ? 1 : 0;
          ls.streetedge = maskRings(erodeR(road, PW, PH, mm(0.2)), PW, PH, px, { minArea: 0.05, tol: 0.04, smooth: 3 }).map(r => [...r.p, r.p[0], r.p[1]]); }
      };
      net(roadCut, 'Straßen', L.matMode && L.matMode !== 'wood' ? matTone(nlev, nlev + 1, L) : MAT.street);
      if (L.mainPlate && L.plateCls !== 'main') net(mainCut, 'Hauptstraßen', L.matMode && L.matMode !== 'wood' ? matTone(nlev + 1, nlev + 1, L) : MAT.main);
    }
    if (L.mode === 'city' && L.framePlate && F) add('Rahmen', L.matMode && L.matMode !== 'wood' ? matTone(0, 2, { ...L, matInvert: false }) : MAT.frame, L.matMode && L.matMode !== 'wood' ? matName(L) + ', dunkelster Ton' : 'Holz, dunkel', finish(Uint8Array.from(ring)));
  }
  // dowel holes stay hidden: the uppermost plate is not drilled, it covers the pins
  if (holes && plates.length > 1 && !BREAK) { const t = plates[plates.length - 1]; for (let i = 0; i < PN; i++) if (holes[i] && ring[i]) t.m[i] = 1; }
  lap('plates');
  // title on the top plate's strip, plate numbers in the frame (covered by the next plate)
  // the title goes onto the uppermost plate that still covers the title strip (without a frame the street plates don't)
  let top = plates[plates.length - 1];
  if (p.title && SX && !NE) {
    const t = drawTitle(W, SX, px, p.title), tm = new Uint8Array(PN);
    for (let r = 0; r < SX; r++) for (let c = 0; c < W; c++) if (t[r * W + c]) tm[(F + H + r) * PW + F + c] = 1;
    const need = count(tm) * 0.9;
    for (let i = plates.length - 1; i >= 0; i--) if (count(and(tm, plates[i].m)) >= need) { top = plates[i]; break; }
    top.engText = and(tm, top.m);
    top.fills.text = maskRings(top.engText, PW, PH, px, { minArea: 0.02, tol: 0.02 });
  }
  if (L.mode !== 'gray' && !NE && F * px >= 4) plates.forEach((pl, i) => { if (pl === top) return;
    const t = textMask(String(i + 1), Math.min(F * px * 0.6, 5), px), m = new Uint8Array(PN); blit(m, PW, PH, t.m, t.w, t.h, PW / 2, PH - F / 2);
    pl.fills.text = [...(pl.fills.text || []), ...maskRings(and(m, pl.m), PW, PH, px, { minArea: 0.01, tol: 0.02 })]; });
  // ---- cut contours; loose pieces (every outer ring except the plate itself) get holding tabs
  for (let i = 0; i < plates.length; i++) {
    const pl = plates[i]; prog(`Laser: Konturen Platte ${i + 1}/${plates.length} …`, 0.8 + 0.1 * i / plates.length);
    pl.cut = cutRings(pl.m);
    let big = -1, ba = 0; pl.cut.forEach((r, j) => { if (r.area > ba) { ba = r.area; big = j; } });
    pl.loose = pl.cut.filter((r, j) => r.area > 0 && j !== big);
  }
  // outline of the loose islands scored on the water base: glue them exactly onto it, the line ends up underneath
  if (L.islandGuide && plates.length > 1 && plates[0].name === 'Wasser-Basis' && plates[1].loose.length)
    plates[0].lines.score = [...(plates[0].lines.score || []), ...plates[1].loose.map(r => [...r.p, r.p[0], r.p[1]])];
  const out = [];
  for (let i = 0; i < plates.length; i++) {
    const pl = plates[i]; pl.w = plateW; pl.h = plateH;
    const C = components(pl.m, PW, PH);
    let cutSvg = pl.cut, cutOpen = [], holeOpen = [], tabs = 0;
    // assembly frame: tabs exactly across the gap along the map edge, so every piece that reaches the edge hangs on the frame
    const siteTabbed = new Set();
    if (BREAK) { holeOpen.push(...breakLine); tabs += breakLine.length; }
    if (L.tabs && pl.loose.length) {
      // the loose piece hangs on the waste around it – so the hole containing it must hold too, else both fall out together
      const holeOf = r => pl.cut.filter(h => h.area < 0 && inRing(h.p, r.p[0], r.p[1]) && -h.area > r.area).sort((x, y) => x.area - y.area).pop();
      const tabbed = new Set(pl.loose.filter(r => !siteTabbed.has(r))); for (const r of [...tabbed]) { const h = holeOf(r); if (h && !siteTabbed.has(h)) tabbed.add(h); }
      cutSvg = cutSvg.filter(r => !tabbed.has(r));
      for (const r of tabbed) { const P = ringLength(r.p), n = P < 40 ? 2 : P < 150 ? 3 : 4; (r.area < 0 ? holeOpen : cutOpen).push(...tabRing(r.p, n, L.tabMM)); tabs += n; }
    }
    let eng = 0; for (const rs of Object.values(pl.fills)) for (const r of rs) eng += r.area;
    let ln = 0; for (const l of Object.values(pl.lines)) ln += linesLength(l);
    const st = { parts: C.n, loose: pl.loose.length, tabs, rings: pl.cut.length, cutM: pl.cut.reduce((s, r) => s + ringLength(r.p), 0) / 1000, holes: pl.cut.filter(r => r.area < 0).length, engCM2: eng / 100, lineM: ln / 1000 };
    const name = `${String(i + 1).padStart(2, '0')} ${pl.name}`;
    const svg = plateSVG({ name, w: plateW, h: plateH, cut: cutSvg, cutOpen, holeOpen, fills: pl.fills, lines: pl.lines , simple: L.simple });
    // display copy: white sheet, the cut part filled in its material colour, hairlines drawn bold enough to see
    const view = svg.replace('<title>', `<rect x="-5" y="-5" width="${plateW + 10}" height="${plateH + 10}" fill="#fff"/><path fill="${pl.mat}" fill-opacity=".45" fill-rule="evenodd" d="${ringsToPath(pl.cut)}"/><title>`).replace(/stroke-width="0.1"/g, 'stroke-width="0.6"');
    out.push({ name, mat: pl.matName, color: pl.mat, svg, view, stats: st });
  }
  lap('vector');
  // ---- relief: number every piece and pack all pieces of all levels onto as few sheets as possible
  let layers = null, assembly = null, nestInfo = null;
  if (L.nest && L.mode === 'relief' && plates.length > 1) {
    prog('Laser: Teile nummerieren und auf Bögen verteilen …', 0.93);
    const r = nestRelief(plates, L, PW, PH, px);
    layers = out.map(o => ({ name: o.name, stats: o.stats })); out.length = 0; out.push(...r.sheets); assembly = r.assembly + `\n\nOhne Nummer in der Form – alle auf eigenem Bogen „Teile ohne Nummer“, Nummer direkt darunter auf dem Restmaterial:\n  Gipfelteile (nichts darüber): ${r.summit.length ? r.summit.join(', ') : '–'}\n  zu schmal für die Schrift: ${r.narrow.length ? r.narrow.join(', ') : '–'}\n  oberste Ebene: alle`; nestInfo = { summit: r.summit.length, narrow: r.narrow.length };
    lap('nest');
  }
  // ---- grayscale relief image
  let png = null;
  if (L.mode === 'gray') {
    const cv = new OffscreenCanvas(PW, PH), g = cv.getContext('2d'), img = g.createImageData(PW, PH), d = img.data;
    const sm = L0.sm, z0 = L0.zmin, z1 = L0.zmax, wv = L.grayWater && p.show.water;
    for (let r = 0; r < PH; r++) for (let c = 0; c < PW; c++) {
      let v = 1; const mr = r - F, mc = c - F;
      if (mr >= 0 && mc >= 0 && mr < H && mc < W) { const i = mr * W + mc; v = L.grayTerrace ? (nlev > 1 ? lev[i] / (nlev - 1) : 1) : (sm[i] - z0) / Math.max(1e-6, z1 - z0); v = Math.pow(Math.min(1, Math.max(0, v)), L.grayGamma || 1); if (wv && water0[i]) v = 0; if (L.grayInvert) v = 1 - v; v = L.grayMin + (1 - L.grayMin) * v; }
      const o = (r * PW + c) * 4, b = Math.round(255 * v); d[o] = d[o + 1] = d[o + 2] = b; d[o + 3] = 255;
    }
    if (top.fills.text) { const tm = new Uint8Array(PN); const t = drawTitle(W, SX, px, p.title); for (let r = 0; r < SX; r++) for (let c = 0; c < W; c++) if (t[r * W + c]) { const o = ((F + H + r) * PW + F + c) * 4; d[o] = d[o + 1] = d[o + 2] = 0; } }
    g.putImageData(img, 0, 0);
    png = pngWithDPI(new Uint8Array(await (await cv.convertToBlob({ type: 'image/png' })).arrayBuffer()), px);
    out[0].svg = plateSVG({ name: out[0].name, w: plateW, h: plateH, cut: plates[0].cut, fills: {}, lines: {} , simple: L.simple }); out[0].stats.engCM2 = 0;
  }
  // ---- 3D model of the stack for the viewer: plates in material thickness, engravings as dark pockets (preview resolution)
  prog('Laser: 3D-Vorschau …', 0.97);
  const mesh3d = [];
  {
    const f3 = Math.max(1, Math.ceil(Math.max(PW, PH) / 900)), w3 = Math.ceil(PW / f3), h3 = Math.ceil(PH / f3), ZU = 0.05, tU = Math.max(1, Math.round(L.thickMM / ZU)), eU = Math.min(tU - 1, Math.round(0.35 / ZU));
    const down = (m, ox, oy, mw, mh, thr) => { const o = new Uint8Array(w3 * h3);
      for (let r = 0; r < h3; r++) for (let c = 0; c < w3; c++) { let n = 0, t = 0;
        for (let y = r * f3; y < Math.min(PH, (r + 1) * f3); y++) for (let x = c * f3; x < Math.min(PW, (c + 1) * f3); x++) { t++; const mx = x - ox, my = y - oy; if (mx >= 0 && my >= 0 && mx < mw && my < mh && m[my * mw + mx]) n++; }
        o[r * w3 + c] = t && n / t >= thr ? 1 : 0; }
      return o; };
    if (L.mode === 'gray') {
      // relief: quantised depth, exaggerated to 2 mm so the shape is readable
      const sm = L0.sm, z0 = L0.zmin, z1 = L0.zmax, B = new Int32Array(w3 * h3), T = new Int32Array(w3 * h3), D = Math.round(2 / ZU);
      for (let r = 0; r < h3; r++) for (let c = 0; c < w3; c++) { const i = r * w3 + c, mr = Math.min(H - 1, Math.floor(r * f3 + f3 / 2) - F), mc = Math.min(W - 1, Math.floor(c * f3 + f3 / 2) - F);
        let v = 1; if (mr >= 0 && mc >= 0 && mr < H && mc < W) { const j = mr * W + mc; v = L.grayTerrace ? (nlev > 1 ? lev[j] / (nlev - 1) : 1) : (sm[j] - z0) / Math.max(1e-6, z1 - z0); v = Math.pow(Math.min(1, Math.max(0, v)), L.grayGamma || 1); if (L.grayWater && p.show.water && water0[j]) v = 0; if (L.grayInvert) v = 1 - v; v = L.grayMin + (1 - L.grayMin) * v; v = Math.round(v * 24) / 24; }
        T[i] = tU + Math.round(D * v); }
      const g = columnMesh(B, T, w3, h3, px * f3, ZU, true); mesh3d.push({ pos: g.pos, idx: g.idx, color: MAT.gray });
    } else plates.forEach((pl, k) => {
      const m3 = down(pl.m, 0, 0, PW, PH, 0.5), dp = pl.eng && pl.eng.deep ? down(pl.eng.deep, F, F, W, H, 0.3) : null, lt = pl.eng && pl.eng.light ? down(pl.eng.light, F, F, W, H, 0.3) : null, tx = pl.engText ? down(pl.engText, 0, 0, PW, PH, 0.3) : null;
      const n3 = w3 * h3, B = new Int32Array(n3), T = new Int32Array(n3), Bd = new Int32Array(n3), Td = new Int32Array(n3), Bl = new Int32Array(n3), Tl = new Int32Array(n3);
      let nd = 0, nl = 0;
      for (let i = 0; i < n3; i++) { if (!m3[i]) continue; const b = k * tU, t = (k + 1) * tU; B[i] = b;
        if ((dp && dp[i]) || (tx && tx[i])) { T[i] = t - eU; Bd[i] = t - eU; Td[i] = t - eU + 1; nd++; }
        else if (lt && lt[i]) { T[i] = t - (eU >> 1); Bl[i] = t - (eU >> 1); Tl[i] = t - (eU >> 1) + 1; nl++; }
        else T[i] = t; }
      const g = columnMesh(B, T, w3, h3, px * f3, ZU, false); mesh3d.push({ pos: g.pos, idx: g.idx, color: pl.mat });
      if (nd) { const e = columnMesh(Bd, Td, w3, h3, px * f3, ZU, false); mesh3d.push({ pos: e.pos, idx: e.idx, color: '#3b2716' }); }
      if (nl) { const e = columnMesh(Bl, Tl, w3, h3, px * f3, ZU, false); mesh3d.push({ pos: e.pos, idx: e.idx, color: '#7a5a3a' }); }
    });
    for (const g of mesh3d) { g.w = w3 * px * f3; g.h = h3 * px * f3; }
  }
  // ---- stacked preview
  let pv = `<svg xmlns="http://www.w3.org/2000/svg" width="${plateW.toFixed(1)}mm" height="${plateH.toFixed(1)}mm" viewBox="-2 -2 ${(plateW + 4).toFixed(2)} ${(plateH + 4).toFixed(2)}"><defs><filter id="sh" x="-5%" y="-5%" width="110%" height="110%"><feDropShadow dx="0.35" dy="0.55" stdDeviation="0.45" flood-color="#000" flood-opacity=".45"/></filter></defs>\n`;
  if (png) pv += `<image href="data:image/png;base64,${b64png(png)}" x="0" y="0" width="${plateW}" height="${plateH}"/>`;
  else for (const pl of plates) {
    pv += `<g filter="url(#sh)"><path fill="${pl.mat}" fill-rule="evenodd" d="${ringsToPath(pl.cut)}"/></g>`;
    for (const [k, rs] of Object.entries(pl.fills)) if (rs.length && k !== 'text' || (k === 'text' && pl === top)) pv += `<path fill="${OVER[k]}" fill-rule="evenodd" d="${ringsToPath(rs)}"/>`;
    for (const ls of Object.values(pl.lines)) if (ls.length) pv += `<path fill="none" stroke="rgba(55,35,20,.55)" stroke-width="0.15" d="${linesToPath(ls)}"/>`;
    pv += '\n';
  }
  pv += '</svg>';
  if (png) out[0].view = pv;
  lap('preview'); console.info('[topo] laser ms: ' + TM.join(', ') + ', total ' + Math.round(performance.now() - t00));
  return { plates: out, layers, assembly, nestInfo, preview: pv, png, islands, mesh3d, plateW, plateH, mapW, mapH, px, nlev, zmin: L0 ? L0.zmin : null, zmax: L0 ? L0.zmax : null, scale: fr.wM * 1000 / mapW };
}
function dashLine(a, dash, gap) {
  const out = []; let on = true, left = dash, cur = [a[0], a[1]];
  for (let i = 2; i < a.length; i += 2) { let x0 = a[i - 2], y0 = a[i - 1]; const x1 = a[i], y1 = a[i + 1]; let seg = Math.hypot(x1 - x0, y1 - y0);
    while (seg > 1e-9) { const t = Math.min(left, seg), f = t / seg, x = x0 + (x1 - x0) * f, y = y0 + (y1 - y0) * f;
      if (on) cur.push(x, y); seg -= t; left -= t; x0 = x; y0 = y;
      if (left <= 1e-9) { if (on && cur.length >= 4) out.push(cur); on = !on; left = on ? dash : gap; cur = on ? [x, y] : null; } }
  }
  if (on && cur && cur.length >= 4) out.push(cur);
  return out;
}
// ---------------------------------------------------------------- relief: piece numbers and nesting
// every connected piece of every level gets a number "level.piece"; it is engraved where the next level covers it (invisible later)
// and, as landing mark, on the level below inside the piece's footprint. Then all pieces are packed onto sheets (first fit,
// 1 mm grid, gap between pieces); small pieces may turn by 90°. Pieces may sit inside cut-outs of bigger ones: those cut-outs
// then keep holding tabs so the scrap stays in place while the inner piece is cut.
function nestRelief(plates, L, PW, PH, px) {
  const and = (x, y) => { const o = new Uint8Array(x.length); for (let i = 0; i < x.length; i++) o[i] = x[i] && y[i] ? 1 : 0; return o; };
  const PN = PW * PH, SW = L.sheetW || 600, SH = L.sheetH || 300, gap = L.nestGap ?? 2, g = 1, d = Math.max(1, Math.round(gap / g)), edge = 3;
  const labs = plates.map(pl => { const C = components(pl.m, PW, PH); const area = new Float64Array(C.n), r0 = new Int32Array(C.n).fill(PH), r1 = new Int32Array(C.n).fill(-1), c0 = new Int32Array(C.n).fill(PW), c1 = new Int32Array(C.n).fill(-1);
    for (let i = 0; i < PN; i++) { const k = C.lab[i]; if (k < 0) continue; area[k]++; const r = (i / PW) | 0, c = i - r * PW; if (r < r0[k]) r0[k] = r; if (r > r1[k]) r1[k] = r; if (c < c0[k]) c0[k] = c; if (c > c1[k]) c1[k] = c; }
    // numbering by size within the level, tiny crumbs (< 1 mm²) are dropped
    const order = [...Array(C.n).keys()].filter(k => area[k] * px * px >= 1).sort((a, b) => area[b] - area[a]), num = new Int32Array(C.n).fill(-1); order.forEach((k, j) => num[k] = j + 1);
    return { lab: C.lab, n: C.n, area, r0, r1, c0, c1, num }; });
  const id = (i, k) => `${i + 1}.${labs[i].num[k]}`;
  // ---- labels
  // best spot for a number: candidates by clearance, text horizontal or turned 90°, every text pixel must lie inside `ok`
  // (and on the same piece), 0.2 mm margin; 2.5 / 1.6 / 1.2 / 0.9 mm, one line or level over piece number
  const rot90 = t => { const m = new Uint8Array(t.w * t.h); for (let y = 0; y < t.h; y++) for (let x = 0; x < t.w; x++) if (t.m[y * t.w + x]) m[x * t.h + (t.h - 1 - y)] = 1; return { m, w: t.h, h: t.w }; };
  // landing marks get a frame: framed number = the piece that goes on top here, plain number = this piece
  const framed = t => { const pd = Math.max(2, Math.round(0.35 / px)), lw = Math.max(1, Math.round(0.15 / px)), w = t.w + 2 * pd, h = t.h + 2 * pd, m = new Uint8Array(w * h);
    for (let y = 0; y < t.h; y++) for (let x = 0; x < t.w; x++) if (t.m[y * t.w + x]) m[(y + pd) * w + x + pd] = 1;
    for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) if (x < lw || y < lw || x >= w - lw || y >= h - lw) m[y * w + x] = 1; return { m, w, h }; };
  const textAt = (mask, s, D, cells, ok, labA, k, box = false) => {
    const marg = Math.max(1, Math.round(0.2 / px)), [lv, pc] = s.split('.');
    // stacked variant: level above piece number (narrow pieces)
    const two = size => { const a = textMask(lv, size, px), c = textMask(pc, size, px), w = Math.max(a.w, c.w), gp = Math.round(size * 0.15 / px), h = a.h + gp + c.h, m = new Uint8Array(w * h);
      for (let y = 0; y < a.h; y++) for (let x = 0; x < a.w; x++) if (a.m[y * a.w + x]) m[y * w + x + ((w - a.w) >> 1)] = 1;
      for (let y = 0; y < c.h; y++) for (let x = 0; x < c.w; x++) if (c.m[y * c.w + x]) m[(y + a.h + gp) * w + x + ((w - c.w) >> 1)] = 1; return { m, w, h }; };
    for (const size of [2.5, 1.6, 1.2, 0.9]) {
      let t0 = textMask(s, size, px), t2 = two(size); if (box) { t0 = framed(t0); t2 = framed(t2); } const opts = [t0, rot90(t0), t2, rot90(t2)];
      const minD = (Math.min(t0.h, t2.w) / 2 + marg) ** 2, cand = cells.filter(q => D[q] >= minD).sort((a, b) => D[b] - D[a]).slice(0, 600);
      for (const q of cand) for (const t of opts) {
        const r = (q / PW) | 0, c = q - r * PW, x0 = c - (t.w >> 1), y0 = r - (t.h >> 1); let good = true;
        for (let y = 0; y < t.h && good; y += 2) for (let x = 0; x < t.w; x += 2) { if (!t.m[y * t.w + x]) continue; const yy = y0 + y, xx = x0 + x; if (yy < 0 || xx < 0 || yy >= PH || xx >= PW) { good = false; break; } const g = yy * PW + xx; if (!ok[g] || labA[g] !== k || D[g] < marg * marg) { good = false; break; } }
        if (good) { blit(mask, PW, PH, t.m, t.w, t.h, c, r); return true; }
      }
    }
    return false;
  };
  const cellsOf = (i, k, extra) => { const b = labs[i], o = []; for (let r = b.r0[k]; r <= b.r1[k]; r += 2) for (let c = b.c0[k]; c <= b.c1[k]; c += 2) { const q = r * PW + c; if (b.lab[q] === k && (!extra || extra[q])) o.push(q); } return o; };
  const text = plates.map(() => new Uint8Array(PN)), hidden = plates.map(() => 0), narrow = [], summit = [];
  for (let i = 1; i < plates.length; i++) {             // landing marks of level i on level i-1
    const D = edtSq(plates[i].m, PW, PH, 0), b = labs[i];
    for (let k = 0; k < b.n; k++) if (b.num[k] > 0) textAt(text[i - 1], id(i, k), D, cellsOf(i, k), plates[i].m, b.lab, k, true);
  }
  for (let i = 0; i < plates.length - 1; i++) {         // own number where level i+1 covers the piece
    const R = Uint8Array.from(plates[i + 1].m), busy = dilateR(text[i], PW, PH, Math.round(0.5 / px)); for (let q = 0; q < PN; q++) if (busy[q]) R[q] = 0;
    const D = edtSq(R, PW, PH, 0), b = labs[i];
    b.lbl = new Uint8Array(b.n);
    for (let k = 0; k < b.n; k++) if (b.num[k] > 0) { const cs = cellsOf(i, k, R); if (cs.length && textAt(text[i], id(i, k), D, cs, R, b.lab, k)) { hidden[i]++; b.lbl[k] = 1; } else if (cs.length) narrow.push(id(i, k)); else summit.push(id(i, k)); }
  }
  // ---- pieces with their geometry (assigned by the label under the first vertex, labels grown a few cells to catch boundaries)
  const pieces = [];
  plates.forEach((pl, i) => {
    const b = labs[i], lab = Int32Array.from(b.lab);
    for (let it = 0; it < 4; it++) { const nl = Int32Array.from(lab); for (let q = 0; q < PN; q++) if (lab[q] < 0) { const c = q % PW; const v = c > 0 && lab[q - 1] >= 0 ? lab[q - 1] : c < PW - 1 && lab[q + 1] >= 0 ? lab[q + 1] : q >= PW && lab[q - PW] >= 0 ? lab[q - PW] : q + PW < PN && lab[q + PW] >= 0 ? lab[q + PW] : -1; nl[q] = v; } lab.set(nl); }
    const at = (x, y) => { const c = Math.min(PW - 1, Math.max(0, Math.floor(x / px))), r = Math.min(PH - 1, Math.max(0, Math.floor(y / px))); return lab[r * PW + c]; };
    const P = new Map(); for (let k = 0; k < b.n; k++) if (b.num[k] > 0) P.set(k, { plate: i, k, id: id(i, k), num: b.num[k], lbl: !!(b.lbl && b.lbl[k]), area: b.area[k] * px * px, outer: [], holes: [], fills: {}, lines: {}, mat: pl.mat, b: [b.c0[k], b.r0[k], b.c1[k], b.r1[k]] });
    for (const r of pl.cut) { const p = P.get(at(r.p[0], r.p[1])); if (p) (r.area >= 0 ? p.outer : p.holes).push(r); }
    const fills = { ...pl.fills, text: [...(pl.fills.text || []), ...maskRings(and(text[i], pl.m), PW, PH, px, { minArea: 0.005, tol: 0.02, smooth: 0 })] };
    for (const [key, rs] of Object.entries(fills)) for (const r of rs) { const p = P.get(at(r.p[0], r.p[1])); if (p) (p.fills[key] ||= []).push(r); }
    for (const [key, ls] of Object.entries(pl.lines)) for (const l of ls) { if (l.length < 4) continue; const p = P.get(at(l[0], l[1])); if (p) (p.lines[key] ||= []).push(l); }
    // coarse occupancy (1 mm), grown by the gap; cut-outs stay free for smaller pieces
    for (const p of P.values()) {
      const [c0, r0, c1, r1] = p.b, ox = Math.floor(c0 * px / g) - d, oy = Math.floor(r0 * px / g) - d, ow = Math.ceil((c1 + 1) * px / g) - ox + d, oh = Math.ceil((r1 + 1) * px / g) - oy + d, occ = new Uint8Array(ow * oh);
      for (let r = r0; r <= r1; r++) for (let c = c0; c <= c1; c++) if (b.lab[r * PW + c] === p.k) { const X = Math.floor(c * px / g) - ox, Y = Math.floor(r * px / g) - oy; for (let dy = -d; dy <= d; dy++) for (let dx = -d; dx <= d; dx++) { const xx = X + dx, yy = Y + dy; if (xx >= 0 && yy >= 0 && xx < ow && yy < oh) occ[yy * ow + xx] = 1; } }
      Object.assign(p, { ox, oy, ow, oh, occ }); pieces.push(p);
    }
  });
  // ---- packing
  const GW = Math.floor(SW / g), GH = Math.floor(SH / g), sheets = [];
  const rot = (p, k) => { const { ow, oh, occ } = p; if (!k) return { w: ow, h: oh, cells: occ }; const w = k % 2 ? oh : ow, h = k % 2 ? ow : oh, o = new Uint8Array(w * h);
    for (let j = 0; j < oh; j++) for (let i = 0; i < ow; i++) if (occ[j * ow + i]) { const [x, y] = k === 1 ? [oh - 1 - j, i] : k === 2 ? [ow - 1 - i, oh - 1 - j] : [j, ow - 1 - i]; o[y * w + x] = 1; } return { w, h, cells: o }; };
  // nf = next free column in the row (run skipping): a collision at piece cell q lets the scan jump past the whole occupied run
  const rowNF = (s, y) => { let n = GW; for (let x = GW - 1; x >= 0; x--) { if (!s.occ[y * GW + x]) n = x; s.nf[y * GW + x] = n; } };
  const newSheet = () => { const o = new Uint8Array(GW * GH); for (let y = 0; y < GH; y++) for (let x = 0; x < GW; x++) if (x < edge || y < edge || x >= GW - edge || y >= GH - edge) o[y * GW + x] = 1;
    const s = { occ: o, nf: new Int32Array(GW * GH), items: [], free: GW * GH }; for (let y = 0; y < GH; y++) rowNF(s, y); sheets.push(s); return s; };
  // returns 0 if the piece fits at X,Y, else the next X worth trying
  const fits = (s, R, list, X, Y) => { if (Y + R.h > GH) return GW; if (X + R.w > GW) return GW;
    for (let t = 0; t < list.length; t++) { const q = list[t], qx = q % R.w, qy = (q / R.w) | 0, j = (Y + qy) * GW + X + qx; if (s.occ[j]) return Math.max(X + 1, s.nf[j] - qx); }
    return 0; };
  const tryPlace = (s, Rs) => { for (let Y = 0; Y < GH; Y++) for (const { k, R, list } of Rs) { let X = 0; while (X + R.w <= GW) { const n = fits(s, R, list, X, Y); if (!n) { place(s, it0, k, R, list, X, Y); return true; } X = n; } } return false; };
  let it0 = null;
  const mapA = (PW * px) * (PH * px);
  pieces.sort((a, b) => b.area - a.area);
  // pieces without a number on themselves (summits, too narrow, top level) go onto their own sheet(s), in id order,
  // unrotated, each with a reserved strip below for its number – small loose parts stay together and are easy to find
  const SEP = L.summitSheet !== false, lone = SEP ? pieces.filter(p => !p.lbl).sort((a, b) => a.plate - b.plate || a.num - b.num) : [];
  const TW = 14, TH = 5;
  for (const p of lone) { const w = Math.max(p.ow, TW), h = p.oh + TH, o = new Uint8Array(w * h), sx = (w - p.ow) >> 1;   // piece centred above its strip
    for (let y = 0; y < p.oh; y++) for (let x = 0; x < p.ow; x++) o[y * w + x + sx] = p.occ[y * p.ow + x];
    p.ox -= sx;
    for (let y = p.oh; y < h; y++) for (let x = 0; x < w; x++) o[y * w + x] = 1;
    p.strip = { w, from: p.oh, h: TH, ow: w, oh: p.oh }; p.ow = w; p.oh = h; p.occ = o; }
  let first = 0;
  const order = SEP ? [...pieces.filter(p => p.lbl), null, ...lone] : pieces;
  for (const p of order) {
    if (p === null) { first = sheets.length; continue; }
    const rots = p.strip ? [0] : p.area < 0.3 * mapA ? [0, 1, 2, 3] : [0], Rs = rots.map(k => { const R = rot(p, k), list = []; for (let q = 0; q < R.cells.length; q++) if (R.cells[q]) list.push(q); return { k, R, list }; });
    it0 = p; let done = false; const need = Rs[0].list.length;
    for (const s of sheets.slice(first)) { if (s.free < need) continue; if (tryPlace(s, Rs)) { done = true; break; } }
    if (!done && p.strip) { const s = newSheet(); s.summit = true; if (tryPlace(s, Rs)) continue; }
    if (!done && !tryPlace(newSheet(), Rs)) throw new Error(`Teil ${p.id} ist größer als der Bogen (${SW} × ${SH} mm)`);
  }
  function place(s, p, k, R, list, X, Y) { for (const q of list) s.occ[(Y + ((q / R.w) | 0)) * GW + X + q % R.w] = 1; s.free -= list.length; for (let y = Y; y < Y + R.h; y++) rowNF(s, y); s.items.push({ p, k, X, Y }); p.sheet = sheets.indexOf(s) + 1; }
  for (const s of sheets) for (const it of s.items) if (it.p.strip) { const { w, from, h } = it.p.strip;
    for (let y = it.Y + from; y < it.Y + from + h; y++) for (let x = it.X; x < it.X + w; x++) s.occ[y * GW + x] = 0; }
  // ---- sheet geometry
  const res = sheets.map((s, si) => {
    const T = it => { const { p, k, X, Y } = it, bx = p.ox * g, by = p.oy * g, W0 = p.ow * g, H0 = p.oh * g, tx = X * g, ty = Y * g;
      return a => { const o = new Array(a.length); for (let i = 0; i < a.length; i += 2) { const u = a[i] - bx, v = a[i + 1] - by; let x, y;
        if (k === 0) { x = u; y = v; } else if (k === 1) { x = H0 - v; y = u; } else if (k === 2) { x = W0 - u; y = H0 - v; } else { x = v; y = W0 - u; }
        o[i] = x + tx; o[i + 1] = y + ty; } return o; }; };
    const cut = [], cutOpen = [], holeOpen = [], fills = {}, lines = {}, view = [];
    const placed = s.items.map(it => { const f = T(it); return { it, f, outer: it.p.outer.map(r => ({ p: f(r.p), area: r.area })), holes: it.p.holes.map(r => ({ p: f(r.p), area: r.area })) }; });
    // which cut-outs host another piece
    const host = new Set();
    for (const a of placed) for (const o of a.outer) for (const b of placed) if (b !== a) for (const h of b.holes) if (inRing(h.p, o.p[0], o.p[1])) host.add(h);
    let tabs = 0;
    for (const a of placed) {
      for (const o of a.outer) { if (L.tabs && a.it.p.area < 1500) { const P = ringLength(o.p), n = P < 40 ? 2 : 3; cutOpen.push(...tabRing(o.p, n, L.tabMM)); tabs += n; } else cut.push(o); view.push([o, a.it.p.mat]); }
      for (const h of a.holes) { if (L.tabs && host.has(h)) { holeOpen.push(...tabRing(h.p, 3, L.tabMM)); tabs += 3; } else cut.push(h); }
      for (const [key, rs] of Object.entries(a.it.p.fills)) for (const r of rs) (fills[key] ||= []).push({ p: a.f(r.p), area: r.area });
      for (const [key, ls] of Object.entries(a.it.p.lines)) for (const l of ls) (lines[key] ||= []).push(a.f(l));
    }
    // pieces without a hidden number (summits): number engraved on the scrap right next to the piece
    for (const it of s.items) {
      if (it.p.lbl) continue;
      const t = textMask(it.p.id, 2.5, px), tw = Math.ceil(t.w * px / g) + 1, th = Math.ceil(t.h * px / g) + 1, R = it.p.strip ? [it.p.strip.ow, it.p.strip.oh] : it.k % 2 ? [it.p.oh, it.p.ow] : [it.p.ow, it.p.oh];
      const cx = it.X + R[0] / 2, cy = it.Y + R[1] / 2; let best = null;
      // own-sheet pieces: number centred in the reserved strip right under the piece
      if (it.p.strip && tw <= it.p.strip.w && th <= it.p.strip.h + 1) best = [it.X + ((it.p.strip.w - tw) >> 1), Math.min(it.Y + it.p.strip.from, GH - edge - th)];
      for (let rad = 0; rad < 60 && !best; rad++) for (let y = Math.round(cy - R[1] / 2 - rad - th); y <= cy + R[1] / 2 + rad && !best; y++) for (let x = Math.round(cx - R[0] / 2 - rad - tw); x <= cx + R[0] / 2 + rad && !best; x++) {
        if (Math.max(Math.abs(x + tw / 2 - cx) - R[0] / 2, Math.abs(y + th / 2 - cy) - R[1] / 2) < rad - 1) continue;   // only the ring at distance rad
        if (x < edge || y < edge || x + tw > GW - edge || y + th > GH - edge) continue;
        let ok = true; for (let yy = y; yy < y + th && ok; yy++) for (let xx = x; xx < x + tw; xx++) if (s.occ[yy * GW + xx]) { ok = false; break; }
        if (ok) best = [x, y];
      }
      if (!best) continue;
      for (let yy = best[1]; yy < best[1] + th; yy++) for (let xx = best[0]; xx < best[0] + tw; xx++) s.occ[yy * GW + xx] = 1;
      const ox = best[0] * g + 0.5, oy = best[1] * g + 0.5;
      for (const r of maskRings(t.m, t.w, t.h, px, { minArea: 0.005, tol: 0.02, smooth: 0 })) (fills.text ||= []).push({ p: r.p.map((v, j) => v + (j % 2 ? oy : ox)), area: r.area });
    }
    const name = `Bogen ${String(si + 1).padStart(2, '0')}` + (s.summit ? ' · Teile ohne Nummer' : '');
    const svg = plateSVG({ name, w: SW, h: SH, cut, cutOpen, holeOpen, fills, lines , simple: L.simple });
    const vfill = view.map(([o, c]) => `<path fill="${c}" fill-opacity=".45" d="${ringsToPath([o])}"/>`).join('') + placed.map(a => a.holes.map(h => `<path fill="#fff" d="${ringsToPath([h])}"/>`).join('')).join('');
    const vsvg = svg.replace('<title>', `<rect x="-5" y="-5" width="${SW + 10}" height="${SH + 10}" fill="#fff"/>${vfill}<title>`).replace(/stroke-width="0.1"/g, 'stroke-width="0.6"');
    let eng = 0; for (const rs of Object.values(fills)) for (const r of rs) eng += Math.abs(r.area);
    let ln = 0; for (const l of Object.values(lines)) ln += linesLength(l);
    const allCut = [...placed.flatMap(a => [...a.outer, ...a.holes])];
    const st = { parts: s.items.length, loose: s.items.length, tabs, rings: allCut.length, cutM: allCut.reduce((t, r) => t + ringLength(r.p), 0) / 1000, holes: placed.reduce((t, a) => t + a.holes.length, 0), engCM2: eng / 100, lineM: ln / 1000 };
    const used = s.items.reduce((t, it) => t + it.p.area, 0);
    return { name, mat: `Bogen ${SW} × ${SH} mm, ${s.items.length} Teile, ${Math.round(100 * used / (SW * SH))} % belegt`, color: '#c8b48a', svg, view: vsvg, stats: st };
  });
  const asm = plates.map((pl, i) => { const ps = pieces.filter(p => p.plate === i).sort((a, b) => a.num - b.num);
    return `  ${String(i + 1).padStart(2, '0')} ${pl.name}: ${ps.map(p => `${p.id} (Bogen ${p.sheet})`).join(', ')}`; }).join('\n');
  return { sheets: res, assembly: asm, hidden, narrow, summit };
}

function inRing(a, x, y) { let c = false; for (let i = 0, j = a.length - 2; i < a.length; j = i, i += 2) { const yi = a[i + 1], yj = a[j + 1]; if ((yi > y) !== (yj > y) && x < (a[j] - a[i]) * (y - yi) / (yj - yi) + a[i]) c = !c; } return c; }
function b64png(u8) { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); }
