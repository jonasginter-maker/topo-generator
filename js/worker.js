// Rechen-Worker: lädt Daten, rastert Kartenteile, berechnet Stufen und Netze
import { makeFrame, fetchDEM, sampleDEM, fetchOSM, fetchMinor, classify } from './data.js?v=13';
import { computeLevels, arrangeFeatures, buildParts, checkMesh, makeStadium } from './core.js?v=13';

const ROAD_MM = { motorway: 0.9, trunk: 0.8, primary: 0.7, secondary: 0.6, tertiary: 0.5, unclassified: 0.45, residential: 0.45, living_street: 0.45,
  runway: 1.0, taxiway: 0.4, motorway_link: 0.45, trunk_link: 0.45, primary_link: 0.45, secondary_link: 0.45, tertiary_link: 0.45 };
const ROAD_CLASS = { runway: 'main', taxiway: 'main', motorway: 'main', trunk: 'main', primary: 'main', motorway_link: 'main', trunk_link: 'main', primary_link: 'main',
  secondary: 'mid', tertiary: 'mid', secondary_link: 'mid', tertiary_link: 'mid', unclassified: 'minor', residential: 'minor', living_street: 'minor' };

let MODEL = null, STADIUM = null;   // {pos: Float32Array, idx: Uint32Array, min:[x,y,z], max:[x,y,z]}
let S = { frame: null, dem: null, feats: null, demGrid: null, demN: 0 };
const post = (type, data, transfer) => self.postMessage({ type, ...data }, transfer || []);
const prog = (msg, f) => post('progress', { msg, f });

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'model') { MODEL = m.model; return; }
    if (m.type === 'minor') {
      if (!S.frame) throw new Error('Noch keine Daten geladen');
      await fetchMinor(S.frame, msg => prog(msg + ' …', 0.5), part => { for (const x of classify(part, S.frame).roads) S.feats.roads.push(x); });
      post('minor', { roads: S.feats.roads.length }); return;
    }
    if (m.type === 'load') {
      const frame = makeFrame(m.lat, m.lon, m.sideM);
      prog('Lade Höhendaten …', 0);
      const dem = await fetchDEM(frame, m.sideM / 1000, f => prog('Lade Höhendaten …', f * 0.4));
      const feats = { roads: [], wlines: [], wareas: [], forest: [], settl: [], bld: [], rail: [], apron: [] };
      await fetchOSM(frame, { buildings: m.buildings, minor: m.minor }, msg => prog(msg + ' …', 0.5), part => {
        const c = classify(part, frame); for (const k of Object.keys(feats)) for (const x of c[k]) feats[k].push(x);
      });
      prog('Ordne Kartendaten …', 0.9);
      let zmin = Infinity, zmax = -Infinity;
      const g = sampleDEM(dem, frame, 200, 200); for (const v of g) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
      S = { frame, dem, feats, demGrid: null, demN: 0, buildings: m.buildings, relief: zmax - zmin };
      const f = S.feats;
      post('loaded', { relief: S.relief, stats: { roads: f.roads.length, water: f.wlines.length + f.wareas.length, forest: f.forest.length, settl: f.settl.length, bld: f.bld.length, rail: f.rail.length, air: f.apron.length + f.roads.filter(l => l.k === 'runway').length, zoom: dem.z } });
    } else if (m.type === 'build') {
      if (!S.frame) throw new Error('Noch keine Daten geladen');
      const p = m.p, N = Math.round(p.modelMM / p.detailMM);
      if (S.demN !== N) { prog('Höhenraster …', 0.1); S.demGrid = sampleDEM(S.dem, S.frame, N, N); S.demN = N; }
      const W = N, H = N, pxMM = p.modelMM / N, cellM = S.frame.sideM / N;
      const q = { ...p, pxMM, cellM };
      prog('Stufen …', 0.25);
      const L = computeLevels(S.demGrid, W, H, q);
      prog('Kartenteile …', 0.45);
      const masks = rasterize(S.feats, S.frame, W, H, pxMM, p);
      for (const k of ['forest', 'settl', 'water', 'road']) if (!p.show[k]) masks[k].fill(0);
      if (!p.show.road) masks.main.fill(0);
      if (!p.show.rail) masks.rail.fill(0);
      let placed = null;
      if (p.pin && p.pin.on && (p.pin.shape === 'modell' || p.pin.shape === 'stadion')) { const src = p.pin.shape === 'stadion' ? (STADIUM ||= makeStadium()) : MODEL; if (src) placed = placeModel(S.frame, W, H, pxMM, p.pin, src); if (placed) { masks.pin1 = placed.foot; masks.pin2 = new Uint8Array(W * H); } }
      else if (p.pin && p.pin.on) Object.assign(masks, drawPin(S.frame, W, H, pxMM, p.pin));
      const F = arrangeFeatures(L.lev, masks, W, H, q);
      prog('3D-Netz …', 0.65);
      const parts = buildParts(F.lev, F.role, W, H, q, F.pin2);
      if (placed) {
        let top = -Infinity; for (let i = 0; i < W * H; i++) if (F.role[i] === 6) top = Math.max(top, Math.round((q.baseMM + F.lev[i] * q.stepMM + p.pin.heightMM) * 10));
        if (top > -Infinity) {
          const z0 = top / 10 - 0.2, pos = placed.pos;
          for (let v = 2; v < pos.length; v += 3) pos[v] += z0;
          parts.model = { mesh: { pos, idx: placed.idx }, color: p.colors.pin2, roles: ['pin2'] };
        }
      }
      const out = {}, info = {}, tr = [];
      for (const [k, pt] of Object.entries(parts)) {
        info[k] = checkMesh(pt.mesh);
        out[k] = { pos: pt.mesh.pos, idx: pt.mesh.idx, color: pt.color, roles: pt.roles };
        tr.push(pt.mesh.pos.buffer, pt.mesh.idx.buffer);
      }
      const lev8 = new Uint8Array(F.lev), cls = F.cls;
      tr.push(lev8.buffer, cls.buffer);
      let nlev = 0; for (const v of F.lev) nlev = Math.max(nlev, v + 1);
      post('built', { parts: out, info, W, H, pxMM, lev: lev8, cls, zmin: L.zmin, zmax: L.zmax, th: L.th, nlev, colors: p.colors, seq: m.seq }, tr);
    }
  } catch (err) { post('error', { msg: err.message || String(err), seq: m.seq }); }
};

function rasterize(f, frame, W, H, pxMM, p) {
  const cell = frame.sideM / W, h = frame.sideM / 2, mmToPx = 1 / pxMM;
  const cv = new OffscreenCanvas(W, H), cx = cv.getContext('2d', { willReadFrequently: true });
  const X = x => (x + h) / cell, Y = y => (h - y) / cell;
  const begin = () => { cx.setTransform(1, 0, 0, 1, 0, 0); cx.fillStyle = '#000'; cx.fillRect(0, 0, W, H); cx.fillStyle = '#fff'; cx.strokeStyle = '#fff'; cx.lineCap = 'round'; cx.lineJoin = 'round'; };
  const read = () => { const d = cx.getImageData(0, 0, W, H).data, o = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) o[i] = d[i * 4] > 127 ? 1 : 0; return o; };
  const path = a => { cx.moveTo(X(a[0]), Y(a[1])); for (let i = 2; i < a.length; i += 2) cx.lineTo(X(a[i]), Y(a[i + 1])); };
  const polys = list => { for (const ps of list) { cx.beginPath(); for (const r of ps) { path(r.p); cx.closePath(); } cx.fill('evenodd'); } };
  const lines = (list, wmm) => { for (const l of list) { const w = typeof wmm === 'function' ? wmm(l) : wmm; if (!w) continue; cx.lineWidth = Math.max(1, w * mmToPx); cx.beginPath(); path(l.p); cx.stroke(); } };
  const roadW = l => { const c = ROAD_CLASS[l.k]; return p.roadClasses[c] ? ROAD_MM[l.k] : 0; };
  begin(); polys(f.forest); const forest = read();
  begin();
  if (p.useBuildings && f.bld.length) { polys(f.bld); cx.lineWidth = Math.max(1, 0.35 * mmToPx); for (const ps of f.bld) { cx.beginPath(); for (const r of ps) { path(r.p); cx.closePath(); } cx.stroke(); } }
  else polys(f.settl);
  const settl = read();
  begin(); polys(f.wareas); lines(f.wlines, l => l.k === 'river' ? 0.9 : p.streams ? 0.45 : 0); const water = read();
  begin(); lines(f.roads, roadW); if (p.roadClasses.main) polys(f.apron); const road = read();
  begin(); lines(f.roads.filter(l => ROAD_CLASS[l.k] === 'main'), roadW); if (p.roadClasses.main) polys(f.apron); const main = read();
  begin(); lines(f.rail, l => l.k === 'rail' ? 0.45 : 0.35); const rail = read();
  return { forest, settl, water, road, main, rail };
}

// ---------------------------------------------------------------- pin shapes (mm, centred, y down)
// user STL: scale (longest side = sizeMM), rotate, move to the pin; footprint mask for the plinth
function placeModel(frame, W, H, pxMM, pin, M) {
  const [x, y] = frame.toXY(pin.lat, pin.lon), cell = frame.sideM / W, h = frame.sideM / 2;
  const cx = (x + h) / cell, cy = (h - y) / cell;
  const mx = (M.min[0] + M.max[0]) / 2, my = (M.min[1] + M.max[1]) / 2;
  const s = pin.sizeMM / Math.max(M.max[0] - M.min[0], M.max[1] - M.min[1]);
  const t = -(pin.rotDeg || 0) * Math.PI / 180, co = Math.cos(t), si = Math.sin(t);
  const pos = new Float32Array(M.pos.length);
  for (let v = 0; v < pos.length; v += 3) {
    const u = (M.pos[v] - mx) * s, w = (M.pos[v + 1] - my) * s;
    pos[v] = cx * pxMM + u * co - w * si; pos[v + 1] = (H - cy) * pxMM + u * si + w * co; pos[v + 2] = (M.pos[v + 2] - M.min[2]) * s;
  }
  const c = new OffscreenCanvas(W, H), g = c.getContext('2d', { willReadFrequently: true });
  g.fillStyle = '#000'; g.fillRect(0, 0, W, H); g.fillStyle = '#fff'; g.strokeStyle = '#fff'; g.lineWidth = 1;
  const P = v => [pos[3 * v] / pxMM, H - pos[3 * v + 1] / pxMM], I = M.idx;
  for (let k = 0; k < I.length; k += 3) {
    const a = P(I[k]), b = P(I[k + 1]), d = P(I[k + 2]);
    g.beginPath(); g.moveTo(a[0], a[1]); g.lineTo(b[0], b[1]); g.lineTo(d[0], d[1]); g.closePath(); g.fill(); g.stroke();
  }
  const dd = g.getImageData(0, 0, W, H).data, foot = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) foot[i] = dd[i * 4] > 127 ? 1 : 0;
  // fill holes (stadium bowl etc.) so the plinth is one solid pad
  const out = new Uint8Array(W * H), st = [];
  for (let i = 0; i < W; i++) st.push(i, (H - 1) * W + i); for (let r = 0; r < H; r++) st.push(r * W, r * W + W - 1);
  while (st.length) { const i = st.pop(); if (out[i] || foot[i]) continue; out[i] = 1; const r = (i / W) | 0, cc = i % W;
    if (cc > 0) st.push(i - 1); if (cc < W - 1) st.push(i + 1); if (r > 0) st.push(i - W); if (r < H - 1) st.push(i + W); }
  for (let i = 0; i < W * H; i++) foot[i] = out[i] ? 0 : 1;
  return { pos, idx: new Uint32Array(M.idx), foot };
}
function drawPin(frame, W, H, pxMM, pin) {
  const [x, y] = frame.toXY(pin.lat, pin.lon), cell = frame.sideM / W, h = frame.sideM / 2;
  const cx = (x + h) / cell, cy = (h - y) / cell, k = 1 / pxMM, S = pin.sizeMM;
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
