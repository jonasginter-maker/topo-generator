// Rechen-Worker: lädt Daten, rastert Kartenteile, berechnet Stufen und Netze
import { makeFrame, fetchDEM, sampleDEM, fetchOSM, classify } from './data.js?v=6';
import { computeLevels, arrangeFeatures, buildParts, checkMesh } from './core.js?v=6';

const ROAD_MM = { motorway: 0.9, trunk: 0.8, primary: 0.7, secondary: 0.6, tertiary: 0.5, unclassified: 0.45, residential: 0.45, living_street: 0.45,
  motorway_link: 0.45, trunk_link: 0.45, primary_link: 0.45, secondary_link: 0.45, tertiary_link: 0.45 };
const ROAD_CLASS = { motorway: 'main', trunk: 'main', primary: 'main', motorway_link: 'main', trunk_link: 'main', primary_link: 'main',
  secondary: 'mid', tertiary: 'mid', secondary_link: 'mid', tertiary_link: 'mid', unclassified: 'minor', residential: 'minor', living_street: 'minor' };

let S = { frame: null, dem: null, feats: null, demGrid: null, demN: 0 };
const post = (type, data, transfer) => self.postMessage({ type, ...data }, transfer || []);
const prog = (msg, f) => post('progress', { msg, f });

self.onmessage = async e => {
  const m = e.data;
  try {
    if (m.type === 'load') {
      const frame = makeFrame(m.lat, m.lon, m.sideM);
      prog('Lade Höhendaten …', 0);
      const dem = await fetchDEM(frame, m.sideM / 1000, f => prog('Lade Höhendaten …', f * 0.4));
      const feats = { roads: [], wlines: [], wareas: [], forest: [], settl: [], bld: [] };
      await fetchOSM(frame, { buildings: m.buildings }, msg => prog(msg + ' …', 0.5), part => {
        const c = classify(part, frame); for (const k of Object.keys(feats)) for (const x of c[k]) feats[k].push(x);
      });
      prog('Ordne Kartendaten …', 0.9);
      let zmin = Infinity, zmax = -Infinity;
      const g = sampleDEM(dem, frame, 200, 200); for (const v of g) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
      S = { frame, dem, feats, demGrid: null, demN: 0, buildings: m.buildings, relief: zmax - zmin };
      const f = S.feats;
      post('loaded', { relief: S.relief, stats: { roads: f.roads.length, water: f.wlines.length + f.wareas.length, forest: f.forest.length, settl: f.settl.length, bld: f.bld.length, zoom: dem.z } });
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
      const F = arrangeFeatures(L.lev, masks, W, H, q);
      prog('3D-Netz …', 0.65);
      const parts = buildParts(F.lev, F.role, W, H, q);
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
  begin(); lines(f.roads, roadW); const road = read();
  begin(); lines(f.roads.filter(l => ROAD_CLASS[l.k] === 'main'), roadW); const main = read();
  return { forest, settl, water, road, main };
}
