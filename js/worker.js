// Rechen-Worker: lädt Daten, rastert Kartenteile, berechnet Stufen und Netze
import { makeFrame, fetchDEM, sampleDEM, fetchOSM, fetchMinor, classify, loadedKeys, exportPackage, importPackage, clearCache } from './data.js?v=27';
import { fetchVT } from './vt.js?v=27';
import { tileCache } from './data.js?v=27';
import { makeWeserstadion } from './stadium.js?v=27';
import { computeLevels, arrangeFeatures, buildParts, checkMesh, makeStadium, dropDiagonals } from './core.js?v=27';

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
      const feats = { roads: [], wlines: [], wareas: [], forest: [], settl: [], bld: [], rail: [], apron: [] };
      let src = 'osm';
      if (m.src === 'vt') {
        try {
          const r = await fetchVT(frame, { buildings: m.buildings }, (msg, f) => prog(msg + ' …', 0.4 + 0.5 * f), tileCache);
          Object.assign(feats, r.feats); src = 'vt';
        } catch (e) { prog('Kartenkacheln nicht erreichbar – nehme Overpass …', 0.4); console.warn('[topo] vt', e.message); }
      }
      if (src === 'osm') await fetchOSM(frame, { buildings: m.buildings, minor: m.minor }, msg => prog(msg + ' …', 0.5), part => {
        const c = classify(part, frame); for (const k of Object.keys(feats)) for (const x of c[k]) feats[k].push(x);
      });
      prog('Ordne Kartendaten …', 0.9);
      let zmin = Infinity, zmax = -Infinity;
      const g = sampleDEM(dem, frame, 200, 200); for (const v of g) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
      S = { frame, dem, feats, demGrid: null, demN: 0, buildings: m.buildings, relief: zmax - zmin, src };
      const f = S.feats;
      post('loaded', { relief: S.relief, src, stats: { roads: f.roads.length, water: f.wlines.length + f.wareas.length, forest: f.forest.length, settl: f.settl.length, bld: f.bld.length, rail: f.rail.length, air: f.apron.length + f.roads.filter(l => l.k === 'runway').length, zoom: dem.z } });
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
      const mk = JSON.stringify([key, S.feats.roads.length, p.roadClasses, p.roadScale, p.streams, p.useBuildings, p.bridgeMM, p.show]);
      if (S.maskKey !== mk) {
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
      for (let ty = 0; ty < ny; ty++) for (let tx = 0; tx < nx; tx++) {
        prog(nx * ny > 1 ? `3D-Netz Kachel ${ty * nx + tx + 1}/${nx * ny} …` : '3D-Netz …', 0.55 + 0.4 * (ty * nx + tx) / (nx * ny));
        const c0 = cx(tx), c1 = cx(tx + 1), r0 = cy(ty), r1 = cy(ty + 1), w = c1 - c0, h = r1 - r0;
        const sl = new Int32Array(w * h), sr = new Uint8Array(w * h), sp = pin2 ? new Uint8Array(w * h) : null, su = new Uint8Array(w * h);
        for (let r = 0; r < h; r++) for (let c = 0; c < w; c++) { const g = (r0 + r) * W + c0 + c, k = r * w + c; sl[k] = lev[g]; sr[k] = role[g]; su[k] = under[g]; if (sp) sp[k] = pin2[g]; }
        let parts = buildParts(sl, sr, w, h, q, sp, su);
        // safety net for free bridge decks: where a deck still produces non-manifold edges, make the bridge solid there and rebuild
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
          parts = buildParts(sl, sr, w, h, q, sp, su);
        }
        if (placed) {
          // the model goes to the tile holding the pin centre
          const pcx = placed.cx, pcy = placed.cy;
          if (pcx >= c0 && pcx < c1 && pcy >= r0 && pcy < r1) {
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
              for (let rr = r - 2; rr < r + 2; rr++) { for (let cc = c - 2; cc < c + 2; cc++) { const g = (r0 + rr) * W + c0 + cc; s += ` [${role[g]}${under[g] ? 'u' : ''} L${lev[g]}]`; } s += ' |'; }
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
      post('built', { tiles, nx, ny, W, H: HT, mapH: H, pxMM, detail, mapMM, totW, totH, lev: lev8, cls, zmin: L.zmin, zmax: L.zmax, th: L.th, nlev, colors: p.colors, bld: F.bldStats, seq: m.seq }, tr);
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
  return { forest, settl, water, road, main, rail, bridge, groundRoad, groundMain, bridgeSupport };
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
