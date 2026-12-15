import * as THREE from 'three';
import { OrbitControls } from '../vendor/OrbitControls.js?v=75';
import { geocode } from './data.js?v=75';
import { stl, mergeMeshes, threeMF, traceMask, zip } from './export.js?v=75';
import { maskRings, plateSVG, pngWithDPI } from './laser.js?v=75';

const $ = id => document.getElementById(id);
const fmt = (v, d = 1) => Number(v).toFixed(d).replace('.', ',');

// ---------------------------------------------------------------- filaments & palettes (Bambu PLA Matte, offizielle Hex-Werte)
const SERIES = {
  'PLA Matte': { 'Ivory White': '#FFFFFF', 'Latte Brown': '#D3B7A7', 'Desert Tan': '#E8DBB7', 'Ash Gray': '#9B9EA0', 'Lilac Purple': '#AE96D4',
    'Sakura Pink': '#E8AFCF', 'Mandarin Orange': '#F99963', 'Lemon Yellow': '#F7D959', 'Scarlet Red': '#DE4343', 'Dark Red': '#BB3D43',
    'Dark Brown': '#7D6556', 'Dark Green': '#68724D', 'Grass Green': '#61C680', 'Ice Blue': '#A3D8E1', 'Marine Blue': '#0078BF',
    'Dark Blue': '#042F56', 'Charcoal': '#1A1A1A' },
  'PLA Basic': { 'Jade White': '#FFFFFF', 'Beige': '#F7E6DE', 'Gold': '#E4BD68', 'Silver': '#A6A9AA', 'Gray': '#8E9089', 'Bronze': '#847D48',
    'Brown': '#9D432C', 'Cocoa Brown': '#6F5034', 'Maroon Red': '#9D2235', 'Red': '#C12E1F', 'Magenta': '#EC008C', 'Pink': '#F55A74',
    'Hot Pink': '#F5547C', 'Orange': '#FF6A13', 'Pumpkin Orange': '#FF9016', 'Sunflower Yellow': '#FEC600', 'Yellow': '#F4EE2A',
    'Bright Green': '#BECF00', 'Bambu Green': '#00AE42', 'Mistletoe Green': '#3F8E43' },
  'PLA Wood': { 'White Oak': '#D6CCA3', 'Classic Birch': '#918669', 'Ochre Yellow': '#C98935', 'Clay Brown': '#995F11', 'Black Walnut': '#4F3F24', 'Rosewood': '#4C241C' },
  'Fremdmarke': { 'Pastellmint (Fremdmarke)': '#BFE6CF' },
};
const FIL = Object.assign({}, ...Object.values(SERIES));
const seriesOf = f => Object.keys(SERIES).find(s => f in SERIES[s]);
const ROLES = [['body', 'Gelände / Offenland'], ['forest', 'Wald'], ['settl', 'Siedlung'], ['water', 'Wasser'], ['road', 'Straßen'], ['main', 'Hauptstraßen'], ['rail', 'Bahngleise'], ['bridge', 'Brücken'], ['bridge2', 'Brücken (Nebenstraßen)'], ['route', 'Route (GPX)'], ['text', 'Titel-Schrift'], ['pin', 'Pin'], ['pin2', 'Pin 2. Farbe']];
// curated palettes: at most 4 filaments each (fits one AMS). Roads in the terrain colour read as white/light lanes between buildings.
// P(name, group, terrain, forest/green, buildings/settlement, water, roads)  — rail follows the roads colour (one traffic layer), title the buildings colour
const P = (n, g, body, forest, settl, water, road) => [n, g, { body, forest, settl, water, road: road || body, main: road || body, rail: road || body, text: settl }];
const GROUPS = ['Realistisch', 'Hell', 'Dunkel', 'Werder', 'Holz', 'Arty'];
const PALS = [
  P('Stadtplan', 'Realistisch', 'Desert Tan', 'Dark Green', 'Ash Gray', 'Ice Blue'),
  P('Topo-Karte', 'Realistisch', 'Ivory White', 'Grass Green', 'Latte Brown', 'Ice Blue'),
  P('Schwarzplan', 'Hell', 'Ivory White', 'Ash Gray', 'Charcoal', 'Ice Blue'),
  P('Papier', 'Hell', 'Ivory White', 'Desert Tan', 'Ash Gray', 'Ice Blue'),
  P('Nacht', 'Dunkel', 'Charcoal', 'Dark Green', 'Ivory White', 'Marine Blue'),
  P('Graphit', 'Dunkel', 'Charcoal', 'Ash Gray', 'Ivory White', 'Ice Blue'),
  P('Werder', 'Werder', 'Mistletoe Green', 'Dark Green', 'Jade White', 'Ice Blue'),
  P('Werder hell', 'Werder', 'Jade White', 'Bambu Green', 'Mistletoe Green', 'Ice Blue'),
  P('Eiche', 'Holz', 'White Oak', 'Classic Birch', 'Black Walnut', 'Ice Blue'),
  P('Nussbaum', 'Holz', 'Black Walnut', 'Rosewood', 'White Oak', 'Ice Blue'),
  P('Lavendel', 'Arty', 'Desert Tan', 'Lilac Purple', 'Sakura Pink', 'Ice Blue'),
  P('Kupfer-Nacht', 'Arty', 'Dark Blue', 'Charcoal', 'Mandarin Orange', 'Ice Blue'),
  P('Sorbet', 'Arty', 'Ivory White', 'Pastellmint (Fremdmarke)', 'Sakura Pink', 'Ice Blue'),
];
let palGroup = 'Hell';
let pal = { ...PALS[2][2], pin: 'Scarlet Red', pin2: 'Ivory White' }, palName = PALS[2][0];

// ---------------------------------------------------------------- state
const st = { lat: 51.2064, lon: 7.1420, z: 11, loaded: false, built: null, seq: 0, busy: false };
const worker = new Worker(new URL('./worker.js?v=75', import.meta.url), { type: 'module' });
const status = t => { $('status').textContent = t; };
const showProg = (t, f) => { $('prog').style.display = 'block'; $('ptxt').textContent = t; if (f != null) $('pbar').style.width = Math.round(f * 100) + '%'; };
const hideProg = () => { $('prog').style.display = 'none'; };

// ---------------------------------------------------------------- slippy map
const map = $('map'), tilesEl = $('tiles');
const TS = 256, D2R = Math.PI / 180;
const wx = (lon, z) => (lon + 180) / 360 * TS * 2 ** z;
const wy = (lat, z) => (1 - Math.log(Math.tan(lat * D2R) + 1 / Math.cos(lat * D2R)) / Math.PI) / 2 * TS * 2 ** z;
const ilon = (x, z) => x / (TS * 2 ** z) * 360 - 180;
const ilat = (y, z) => { const n = Math.PI - 2 * Math.PI * y / (TS * 2 ** z); return 180 / Math.PI * Math.atan(Math.sinh(n)); };
const imgs = new Map();
function drawMap() {
  const W = map.clientWidth, H = map.clientHeight, z = st.z;
  const cx = wx(st.lon, z), cy = wy(st.lat, z), ox = cx - W / 2, oy = cy - H / 2;
  const tx0 = Math.floor(ox / TS), tx1 = Math.floor((ox + W) / TS), ty0 = Math.floor(oy / TS), ty1 = Math.floor((oy + H) / TS);
  const need = new Set(), n = 2 ** z;
  for (let ty = ty0; ty <= ty1; ty++) for (let tx = tx0; tx <= tx1; tx++) {
    if (ty < 0 || ty >= n) continue;
    const k = `${z}/${tx}/${ty}`; need.add(k);
    let im = imgs.get(k);
    if (!im) { im = new Image(); im.alt = ''; im.src = `https://tile.openstreetmap.org/${z}/${((tx % n) + n) % n}/${ty}.png`; imgs.set(k, im); tilesEl.appendChild(im); }
    im.style.left = (tx * TS - ox) + 'px'; im.style.top = (ty * TS - oy) + 'px';
  }
  for (const [k, im] of imgs) if (!need.has(k)) { im.remove(); imgs.delete(k); }
  const mpp = 156543.03392 * Math.cos(st.lat * D2R) / 2 ** z, sw = +$('side').value * 1000 / mpp, sh = sw / ratio(), sq = $('sq');
  sq.style.width = sw + 'px'; sq.style.height = sh + 'px'; sq.style.left = (W - sw) / 2 + 'px'; sq.style.top = (H - sh) / 2 + 'px';
  const mk = $('pinmk');
  if (st.pin && $('pin_on').checked) { mk.style.display = 'block'; mk.style.left = (wx(st.pin.lon, z) - ox) + 'px'; mk.style.top = (wy(st.pin.lat, z) - oy) + 'px'; } else mk.style.display = 'none';
}
let drag = null;
map.addEventListener('pointerdown', e => { if (e.target.closest('button,a')) return; drag = { x: e.clientX, y: e.clientY, cx: wx(st.lon, st.z), cy: wy(st.lat, st.z) }; map.setPointerCapture(e.pointerId); map.style.cursor = 'grabbing'; });
map.addEventListener('pointermove', e => { if (!drag) return; const x = drag.cx - (e.clientX - drag.x), y = drag.cy - (e.clientY - drag.y); st.lon = ilon(x, st.z); st.lat = ilat(y, st.z); drawMap(); });
map.addEventListener('pointerup', e => {
  if (drag && pinClick && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5) {
    const r = map.getBoundingClientRect(), x = drag.cx + (e.clientX - r.left - map.clientWidth / 2), y = drag.cy + (e.clientY - r.top - map.clientHeight / 2);
    setPin(ilat(y, st.z), ilon(x, st.z)); pinClick = false; $('pin_click').setAttribute('aria-pressed', false);
  } else if (drag && !pinClick && Math.hypot(e.clientX - drag.x, e.clientY - drag.y) < 5 && !e.target.closest('button,a')) {
    // click (no drag): move the cut-out there; optionally load right away
    const r = map.getBoundingClientRect(), x = drag.cx + (e.clientX - r.left - map.clientWidth / 2), y = drag.cy + (e.clientY - r.top - map.clientHeight / 2);
    st.lat = ilat(y, st.z); st.lon = ilon(x, st.z); drawMap();
    if ($('clickload').checked && !st.busy) setTimeout(() => $('load').click(), 50);
  }
  drag = null; map.style.cursor = 'grab';
});
map.addEventListener('wheel', e => { e.preventDefault(); zoomBy(e.deltaY < 0 ? 1 : -1); }, { passive: false });
const zoomBy = d => { st.z = Math.max(3, Math.min(17, st.z + d)); drawMap(); };
$('zin').onclick = () => zoomBy(1); $('zout').onclick = () => zoomBy(-1);
new ResizeObserver(drawMap).observe(map);

$('sform').onsubmit = async e => {
  e.preventDefault(); const q = $('q').value.trim(); if (!q) return;
  $('res').innerHTML = '<li class="note">Suche …</li>';
  try {
    const r = await geocode(q);
    $('res').innerHTML = r.length ? '' : '<li class="note">Nichts gefunden</li>';
    r.forEach(x => { const li = document.createElement('li'), b = document.createElement('button'); b.type = 'button'; b.textContent = x.name; b.onclick = () => { st.lat = x.lat; st.lon = x.lon; st.z = 12; drawMap(); $('res').innerHTML = ''; }; li.appendChild(b); $('res').appendChild(li); });
  } catch (err) { $('res').innerHTML = ''; const li = document.createElement('li'); li.className = 'note'; li.textContent = err.message; $('res').appendChild(li); }
};

// ---------------------------------------------------------------- controls
const sliders = { side: v => +$('fmt').value === 1 ? fmt(v, 1) + ' km' : `${fmt(v, 1)} × ${fmt(v / +$('fmt').value, 1)} km`, model: v => v + ' mm', levels: v => v, step: v => fmt(v) + ' mm', base: v => fmt(v) + ' mm', smooth: v => v + ' m',
  island: v => v + ' mm²', bldh: v => '+' + fmt(v) + ' mm', wdepth: v => +v ? '−' + fmt(v) + ' mm' : 'bündig', detail: v => fmt(v, 2) + ' mm', sliver: v => +v ? fmt(v) + ' mm' : 'aus', inlay: v => fmt(v) + ' mm', pin_size: v => v + ' mm', pin_h: v => '+' + fmt(v) + ' mm', pin_rot: v => v + '°', title_h: v => v + ' mm', title_dz: v => '+' + fmt(v) + ' mm', route_w: v => fmt(v) + ' mm', bridge: v => +v ? '+' + fmt(v) + ' mm' : 'aus', roadh: v => +v ? '+' + fmt(v) + ' mm' : 'bündig', bmin: v => +v ? fmt(v) + ' mm' : 'aus', bgap: v => +v ? fmt(v) + ' mm' : 'aus', roadw: v => Math.round(v * 100) + ' %', gamex: v => fmt(v, 2) + '×' };
for (const [id, f] of Object.entries(sliders)) { const el = $(id), o = $('o_' + id); const up = () => { o.textContent = f(el.value); }; el.addEventListener('input', up); up(); }
const ratio = () => +$('fmt').value, areaKm2 = () => (+$('side').value) ** 2 / ratio();
const bldGate = () => { $('bld').disabled = areaKm2() > ($('src').value === 'vt' ? 1500 : 600); if ($('bld').disabled) $('bld').checked = false; };
$('side').addEventListener('input', () => { drawMap(); bldGate(); }); $('fmt').addEventListener('change', () => { $('side').dispatchEvent(new Event('input')); tileNote(); }); bldGate();
let dist = 'equal';
$('dist').querySelectorAll('button').forEach(b => b.onclick = () => { dist = b.dataset.v; $('dist').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b)); rebuild(); });
const geomIds = ['model', 'levels', 'step', 'base', 'smooth', 'island', 'detail', 'sliver', 'inlay', 'sh_forest', 'sh_settl', 'sh_water', 'streams', 'snap', 'sh_road', 'sh_rail', 'rc_main', 'rc_mid', 'rc_minor', 'mainsep', 'city', 'bldh', 'wdepth', 'printer', 'title_on', 'title_h', 'title_dz', 'route_on', 'route_w', 'bridge', 'roadw', 'bspan', 'ontop', 'bmin', 'bgap', 'blone', 'roadh', 'game', 'gamex', 'roof', 'trees', 'lod2', 'seams'];
['title_t', 'title_s'].forEach(id => $(id).addEventListener('change', rebuild));
const gameNote = () => { const el = $('gamenote'); if (!el) return; const m = (+$('model').value || 220) / ((+$('side').value || 1) * 1000), k = m * +$('gamex').value; el.textContent = `Maßstab ca. 1:${Math.round(1000 / m).toLocaleString('de-DE')} · Wohnhaus 10 m ≈ ${fmt(10 * k)} mm, Bürohaus 20 m ≈ ${fmt(20 * k)} mm, Dom 98 m ≈ ${fmt(98 * k)} mm hoch` + (+$('side').value > 3 ? ' · Ausschnitt groß: Häuser werden sehr flach' : '') + ($('bld').checked ? '' : ' · „Einzelgebäude laden“ muss an sein'); };
['gamex', 'model', 'side', 'bld'].forEach(id => $(id).addEventListener('input', gameNote));
$('game').addEventListener('change', () => { $('gamebox').style.display = $('game').checked ? 'block' : 'none'; gameNote(); });
const cityUI = () => { $('citybox').style.display = $('city').checked ? 'block' : 'none'; $('gamebox').style.display = $('game').checked ? 'block' : 'none'; }; $('city').addEventListener('change', cityUI); cityUI();
geomIds.forEach(id => $(id).addEventListener('change', rebuild));
const b64 = u8 => { let s = ''; for (let i = 0; i < u8.length; i += 0x8000) s += String.fromCharCode.apply(null, u8.subarray(i, i + 0x8000)); return btoa(s); };
const unb64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
$('src').addEventListener('change', bldGate);
$('pkg_x').onclick = () => { showProg('Packe Kartendaten …', null); worker.postMessage({ type: 'pkg-export' }); };
$('pkg_i').addEventListener('change', async () => {
  const f = $('pkg_i').files[0]; if (!f) return;
  try { showProg('Lese Datenpaket …', null); const txt = await new Response(f.stream().pipeThrough(new DecompressionStream('gzip'))).text(); const pk = JSON.parse(txt);
    if (!pk || pk.format !== 'topo-osm-1') throw new Error('kein Datenpaket des Generators');
    st.pkgCenter = pk.center; worker.postMessage({ type: 'pkg-import', list: pk.chunks.map(([k, v]) => [k, v.bin !== undefined ? unb64(v.bin) : v.map(e => ({ ...e, g: e.g && Int32Array.from(e.g), m: e.m && e.m.map(m => ({ role: m.role, g: Int32Array.from(m.g) })) }))]) });
  } catch (e) { hideProg(); status('Datenpaket-Fehler: ' + e.message); }
});
$('cache_c').onclick = () => { if (confirm('Alle gespeicherten Kartendaten in diesem Browser löschen? Sie werden beim nächsten Laden neu vom Server geholt.')) worker.postMessage({ type: 'cache-clear' }); };
$('rc_minor').addEventListener('change', () => {
  if (!$('rc_minor').checked || !st.loaded || st.minorLoaded || st.busy) return;
  st.busy = true; $('load').disabled = true; showProg('Lade Wohnstraßen …', 0.5); worker.postMessage({ type: 'minor' });
});
$('tab').querySelectorAll('button').forEach(b => b.onclick = () => setTab(b.dataset.v));
function setTab(v) { $('tab').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x.dataset.v === v)); $('map').style.display = v === 'map' ? 'block' : 'none'; $('view').style.display = v === 'view' ? 'block' : 'none'; $('lview').style.display = v === 'laser' ? 'block' : 'none'; if (v === 'view') { resize(); invalidate(); } else if (v === 'map') drawMap(); }

function params() {
  return {
    modelMM: +$('model').value, tileMaxMM: tileMax(), bridgeMM: bridgeDz(), roadScale: +$('roadw').value, bridgeSpan: $('bspan').checked, onTop: $('ontop').checked,
    title: $('title_on').checked ? { text: $('title_t').value.trim() || defTitle(), sub: $('title_s').value.trim() || defSub(), hMM: +$('title_h').value } : null,
    route: $('route_on').checked && st.gpx ? { wMM: +$('route_w').value } : null, detailMM: +$('detail').value, levels: +$('levels').value, distribution: dist, stepMM: +$('step').value, baseMM: +$('base').value,
    smoothM: +$('smooth').value, minIslandMM2: +$('island').value, sliverMM: +$('sliver').value, cleanAreas: +$('sliver').value > 0, minAreaMM2: 1.5,
    inlayMM: +$('inlay').value, minLineMM: 0.45, snapWater: $('snap').checked, snapMM: 0.8, streams: $('streams').checked,
    useBuildings: st.buildings, colors: colorsParam(),
    seams: $('seams') ? $('seams').checked : true,
    game: $('city').checked && $('game').checked ? { exag: +$('gamex').value, roof: $('roof').checked, lod2: $('lod2').checked, minMM: +$('bmin').value || 0.8, layerMM: 0.2, trees: $('trees').checked, treeMinMM: 1.2, treeSpacingM: 14, defaultM: 10, maxMM: 40 } : null,
    bld: { minMM: +$('bmin').value, gapMM: +$('bgap').value, lone: $('blone').checked ? 'dot' : 'drop' },
    pin: pinOn() ? { on: true, lat: st.pin.lat, lon: st.pin.lon, shape: $('pin_shape').value, sizeMM: +$('pin_size').value, heightMM: +$('pin_h').value, rotDeg: +$('pin_rot').value, overlayMM: 0.6, kind: { schluessel: 'overlay', flagge: 'side' }[$('pin_shape').value] || 'none' } : null,
    dz: { ...($('city').checked ? { water: -Math.max(0, Math.min(+$('wdepth').value, cityMax())) } : {}), ...layerDz(), text: +$('title_dz').value, bridge: bridgeDz(), bridge2: bridgeDz() },
    waterFlat: $('city').checked ? 99 : 1,
    show: { forest: $('sh_forest').checked, settl: $('sh_settl').checked, water: $('sh_water').checked, road: $('sh_road').checked, rail: $('sh_rail').checked },
    roadClasses: { main: $('rc_main').checked, mid: $('rc_mid').checked, minor: $('rc_minor').checked },
  };
}

// bridge height: must not end exactly where a neighbouring terrace interval starts (would create shared edges)
function bridgeDz() {
  let d = +$('bridge').value; if (!(d > 0)) return 0;
  const step = +$('step').value, inl = +$('inlay').value;
  const off = $('ontop').checked ? 0 : inl;
  for (let k = 1; k < 30; k++) if (Math.abs(d + off - k * step) < 1e-6) d = Math.round((d + 0.2) * 10) / 10;
  return d;
}
// stacked layers: roads (with rail, airport) are one raised layer, buildings are their own layer and always at least 0.2 mm above the roads;
// nothing gets as high as a full terrace step
const layerDz = () => {
  const mx = cityMax(), r2 = v => Math.round(v * 10) / 10;
  let road = Math.max(0, Math.min(+$('roadh').value, mx)), bld = $('city').checked ? Math.max(0, Math.min(+$('bldh').value, mx)) : 0;
  if (road > 0) { road = Math.min(road, Math.max(0.2, r2(mx - 0.2))); bld = Math.min(mx, Math.max(bld, r2(road + 0.2))); if (bld <= road) road = 0; }
  return { ...(bld > 0 ? { settl: bld } : {}), ...(road > 0 ? { road, main: road, rail: road } : {}) };
};
const cityMax = () => Math.round((+$('step').value - ($('ontop').checked ? 0 : +$('inlay').value) - 0.2) * 10) / 10;
function cityWarn() {
  const m = cityMax(), el = $('citynote'); if (!el || !$('city').checked) return;
  if (m < +$('bldh').value || m < +$('wdepth').value) el.hidden = false;
  el.textContent = m <= 0 ? `Stufenhöhe zu klein für den Stadt-Modus: Gebäude und Wasser bleiben bündig. Stufenhöhe mind. ${fmt(+$('inlay').value + 0.2 + +$('bldh').value)} mm wählen.`
    : m < +$('bldh').value || m < +$('wdepth').value ? `Bei ${fmt(+$('step').value)} mm Stufenhöhe sind Gebäude/Wasser auf ${fmt(m)} mm begrenzt (Stufe − Einlage − 0,2).` : el.textContent;
}
['step', 'inlay', 'bldh', 'wdepth', 'city'].forEach(id => $(id).addEventListener('input', cityWarn));
function colorsParam() {
  const c = { body: pal.body };
  if ($('sh_forest').checked) c.forest = pal.forest;
  if ($('sh_settl').checked) c.settl = pal.settl;
  if ($('sh_water').checked) c.water = pal.water;
  if ($('sh_road').checked) { c.road = pal.road; c.main = $('mainsep').checked ? pal.main : pal.road; }
  if ($('sh_rail').checked) c.rail = pal.rail || pal.road;
  if ($('sh_road').checked && bridgeDz() > 0) {
    // bridges always take the colour of the road they carry; with separate main-road colour, minor-road bridges get their own part
    c.bridge = $('mainsep').checked ? pal.main : pal.road;
    if ($('mainsep').checked && pal.main !== pal.road) c.bridge2 = pal.road;
  }
  if ($('route_on').checked && st.gpx) c.route = pal.route || 'Scarlet Red';
  if ($('title_on').checked) c.text = pal.text || pal.settl;
  if (pinOn()) { c.pin = pal.pin; if (['schluessel', 'flagge', 'modell', 'stadion'].includes($('pin_shape').value)) c.pin2 = pal.pin2; }
  return c;
}
// partition of roles into colour groups; same partition => recolour only
const partition = c => JSON.stringify(Object.keys(c).sort().map(k => Object.keys(c).filter(j => c[j] === c[k]).sort().join('+')));
// ---------------------------------------------------------------- bed, tiles, title, GPX
// usable tile size = bed minus room for the prime tower on one side (36 mm, as on the P1P with 220 mm tiles)
const tileMax = () => +$('printer').value - 36;
const defTitle = () => { const q = $('q').value.trim(); return (q ? q.split(',')[0] : 'Stufenkarte').toUpperCase(); };
const defSub = () => { const ns = st.lat >= 0 ? 'N' : 'S', ew = st.lon >= 0 ? 'E' : 'W'; return `${fmt(Math.abs(st.lat), 4)}° ${ns} · ${fmt(Math.abs(st.lon), 4)}° ${ew}`; };
function tileInfo() {
  const G = +$('model').value, strip = $('title_on').checked ? +$('title_h').value : 0, a = st.loaded ? st.ratio : ratio(), tm = tileMax();
  let mw = G, mh = G / a; if (mh + strip > G + 1e-9) { mh = G - strip; mw = mh * a; }
  const tw0 = mw, th0 = mh + strip, nx = Math.ceil(tw0 / tm - 1e-6), ny = Math.ceil(th0 / tm - 1e-6);
  return { W: tw0, H: th0, mw, mh, strip, nx, ny, tw: tw0 / nx, th: th0 / ny, tm };
}
function tileNote() {
  const t = tileInfo(), n = t.nx * t.ny;
  $('tilenote').innerHTML = `Druck: ${fmt(t.W, 0)} × ${fmt(t.H, 0)} mm` + (t.strip ? ` (Karte ${fmt(t.mw, 0)} × ${fmt(t.mh, 0)} mm + Titel ${t.strip} mm)` : '') +
    (n > 1 ? ` → <b>${t.nx} × ${t.ny} Kacheln</b> à ${fmt(t.tw, 0)} × ${fmt(t.th, 0)} mm, je eine eigene 3MF.` : ' → 1 Platte.') +
    ` Max. ${t.tm} mm pro Kachel, damit der Spülturm noch auf das Druckbett passt.`;
}
['model', 'printer', 'title_on', 'title_h'].forEach(id => $(id).addEventListener('input', tileNote));
$('printer').addEventListener('change', tileNote);
$('title_on').addEventListener('change', () => { $('titlebox').style.display = $('title_on').checked ? 'block' : 'none'; $('title_t').placeholder = 'Titel (leer = ' + defTitle() + ')'; $('title_s').placeholder = 'Untertitel (leer = ' + defSub() + ')'; tileNote(); drawPals(); });
$('route_on').addEventListener('change', () => { $('routebox').style.display = $('route_on').checked ? 'block' : 'none'; drawPals(); });
st.gpx = null;
$('gpx').addEventListener('change', async () => {
  const f = $('gpx').files[0]; if (!f) return;
  try {
    const doc = new DOMParser().parseFromString(await f.text(), 'application/xml');
    const segs = [];
    for (const sel of ['trkseg', 'rte']) for (const s of doc.getElementsByTagName(sel)) {
      const pts = [...s.querySelectorAll('trkpt, rtept')].map(p => [+p.getAttribute('lat'), +p.getAttribute('lon')]).filter(([a, b]) => isFinite(a) && isFinite(b));
      if (pts.length > 1) segs.push(pts);
    }
    if (!segs.length) throw new Error('keine Track- oder Routenpunkte gefunden');
    let n = 0, km = 0; for (const sg of segs) { n += sg.length; for (let i = 1; i < sg.length; i++) { const [a, b] = sg[i - 1], [c, d] = sg[i]; km += 6371 * Math.hypot((c - a) * D2R, (d - b) * D2R * Math.cos(a * D2R)); } }
    st.gpx = segs; worker.postMessage({ type: 'gpx', segs });
    $('gpxnote').textContent = `„${f.name}“: ${n} Punkte, ${fmt(km)} km. Teile außerhalb des Ausschnitts werden abgeschnitten.`;
    drawPals(); rebuild();
  } catch (e) { $('gpxnote').textContent = 'GPX-Fehler: ' + e.message; }
});
// ---------------------------------------------------------------- pin
st.pin = null; let pinClick = false;
const pinOn = () => $('pin_on').checked && !!st.pin;
const pinUI = () => { $('pinbox').style.display = $('pin_on').checked ? 'block' : 'none'; drawPals(); drawMap(); };
function setPin(lat, lon) {
  st.pin = { lat, lon }; drawMap();
  const mpp = 156543.03392 * Math.cos(st.lat * D2R) / 2 ** st.z;
  $('pinnote').textContent = `Pin bei ${lat.toFixed(5)}, ${lon.toFixed(5)}`; rebuild(); drawPals();
}
$('pin_on').addEventListener('change', () => { if ($('pin_on').checked && !st.pin) setPin(st.lat, st.lon); pinUI(); rebuild(); });
$('pin_center').onclick = () => setPin(st.lat, st.lon);
$('pin_click').onclick = () => { pinClick = !pinClick; $('pin_click').setAttribute('aria-pressed', pinClick); if (pinClick) setTab('map'); };
$('pin_shape').addEventListener('change', () => {
  const v = $('pin_shape').value;
  const is3d = v === 'modell' || v === 'stadion';
  $('modelbox').style.display = is3d ? 'block' : 'none'; $('pin_stl').parentElement.style.display = $('stlnote').style.display = v === 'modell' ? 'block' : 'none'; $('pin_h_l').textContent = is3d ? 'Sockel über der Stufe' : 'Höhe über der Stufe';
  if (v === 'stadion') $('pinnote').textContent = 'Eingebautes Weserstadion: Ränge, Dach, Türme und die vier schrägen Flutlichtmasten in der Form des Modells (zwei Stiele, Riegel, Lampenfeld). Ab ca. 30 mm Stadiongröße bleiben die Fenster im Mast offen, darunter wird der Mast massiv gedruckt. Das Spielfeld ist offen – dort sieht man den Sockel (Pin-Farbe = Rasen).';
  if (is3d) { pal.pin = 'Mistletoe Green'; pal.pin2 = 'Ivory White'; if (+$('pin_size').value < 24) { $('pin_size').value = 30; $('pin_size').dispatchEvent(new Event('input')); } if (+$('pin_h').value > 1.2) { $('pin_h').value = 0.8; $('pin_h').dispatchEvent(new Event('input')); } }
  if (v === 'schluessel' || v === 'flagge') { pal.pin = 'Scarlet Red'; pal.pin2 = 'Ivory White'; if (+$('pin_size').value < 16) { $('pin_size').value = 18; $('pin_size').dispatchEvent(new Event('input')); } }
  drawPals(); rebuild();
});
['pin_size', 'pin_h', 'pin_rot'].forEach(id => $(id).addEventListener('change', rebuild));
let modelName = '';
function parseSTL(buf) {
  const dv = new DataView(buf), n = buf.byteLength >= 84 ? dv.getUint32(80, true) : 0, tris = [];
  if (84 + 50 * n === buf.byteLength) { for (let t = 0; t < n; t++) { const o = 84 + 50 * t + 12; for (let k = 0; k < 9; k++) tris.push(dv.getFloat32(o + 4 * k, true)); } }
  else { const txt = new TextDecoder().decode(buf), re = /vertex\s+(\S+)\s+(\S+)\s+(\S+)/g; let m; while ((m = re.exec(txt))) tris.push(+m[1], +m[2], +m[3]); }
  if (!tris.length || tris.length % 9) throw new Error('STL nicht lesbar');
  const map = new Map(), pos = [], idx = [], min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let i = 0; i < tris.length; i += 3) {
    const k = tris[i].toFixed(4) + ',' + tris[i + 1].toFixed(4) + ',' + tris[i + 2].toFixed(4); let v = map.get(k);
    if (v === undefined) { v = pos.length / 3; map.set(k, v); pos.push(tris[i], tris[i + 1], tris[i + 2]); for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], tris[i + a]); max[a] = Math.max(max[a], tris[i + a]); } }
    idx.push(v);
  }
  return { pos: new Float32Array(pos), idx: new Uint32Array(idx), min, max };
}
$('pin_stl').addEventListener('change', async () => {
  const f = $('pin_stl').files[0]; if (!f) return;
  try { const M = parseSTL(await f.arrayBuffer()); worker.postMessage({ type: 'model', model: M }); modelName = f.name;
    const d = M.max.map((v, i) => v - M.min[i]);
    $('pinnote').textContent = `Modell „${f.name}“: ${M.idx.length / 3} Dreiecke, Original ${d.map(v => fmt(v)).join(' × ')} mm. Höhe wird mitskaliert.`;
    rebuild();
  } catch (e) { $('pinnote').textContent = 'Fehler: ' + e.message; }
});
$('pform').onsubmit = async e => {
  e.preventDefault(); const q = $('pq').value.trim(); if (!q) return; $('pres').innerHTML = '<li class="note">Suche …</li>';
  try { const r = await geocode(q); $('pres').innerHTML = r.length ? '' : '<li class="note">Nichts gefunden</li>';
    r.forEach(x => { const li = document.createElement('li'), b = document.createElement('button'); b.type = 'button'; b.textContent = x.name; b.onclick = () => { setPin(x.lat, x.lon); $('pres').innerHTML = ''; }; li.appendChild(b); $('pres').appendChild(li); });
  } catch (err) { $('pres').innerHTML = ''; }
};
// ---------------------------------------------------------------- worker
$('load').onclick = () => {
  if (st.busy) return;
  st.busy = true; $('load').disabled = true; st.buildings = $('bld').checked && !$('bld').disabled; st.ratio = ratio();
  showProg('Lade Daten …', 0); setTab('view');
  st.minorLoaded = $('rc_minor').checked;
  worker.postMessage({ type: 'load', lat: st.lat, lon: st.lon, wM: +$('side').value * 1000, hM: +$('side').value * 1000 / st.ratio, buildings: st.buildings, minor: st.minorLoaded, src: $('src').value, trees: $('city').checked && $('game').checked && $('trees').checked });
};
let pending = false, timer = null;
function rebuild() { if (!st.loaded) return; if (uMode() === 'laser') { laserAuto(); return; } clearTimeout(timer); timer = setTimeout(() => { if (st.busy) { pending = true; return; } st.busy = true; st.seq++; showProg('Berechne …', 0); worker.postMessage({ type: 'build', p: params(), seq: st.seq }); }, 250); }
worker.onerror = e => { console.error('[topo] worker', e.message); status('Fehler im Rechenteil: ' + (e.message || 'unbekannt')); hideProg(); st.busy = false; $('load').disabled = false; };
worker.onmessage = e => {
  const m = e.data;
  if (m.type === 'progress') showProg(m.msg, m.f);
  else if (m.type === 'minor') { st.minorLoaded = true; st.busy = false; $('load').disabled = false; hideProg(); status(`Wohnstraßen nachgeladen (${m.roads} Straßen gesamt)`); rebuild(); }
  else if (m.type === 'pkg') {
    hideProg();
    if (!m.list.length) { status('Nichts zu packen – erst „Daten laden“.'); return; }
    const pk = { format: 'topo-osm-1', created: new Date().toISOString(), center: { lat: st.lat, lon: st.lon, side: +$('side').value, fmt: st.ratio, buildings: st.buildings }, note: 'Daten © OpenStreetMap-Mitwirkende, ODbL 1.0 (https://www.openstreetmap.org/copyright)',
      chunks: m.list.map(([k, v]) => [k, v instanceof Uint8Array ? { bin: b64(v) } : v.map(e => ({ ...e, g: e.g && Array.from(e.g), m: e.m && e.m.map(x => ({ role: x.role, g: Array.from(x.g) })) }))]) };
    new Response(new Blob([JSON.stringify(pk)]).stream().pipeThrough(new CompressionStream('gzip'))).blob().then(b => { save(b, slug() + '_kartendaten.topo'); status(`Datenpaket gespeichert (${m.list.length} Abschnitte, ${fmt(b.size / 1e6)} MB).`); });
  }
  else if (m.type === 'pkg-imported') {
    hideProg(); const c = st.pkgCenter;
    if (c) { st.lat = c.lat; st.lon = c.lon; $('side').value = c.side; $('side').dispatchEvent(new Event('input')); $('fmt').value = String(c.fmt); $('fmt').dispatchEvent(new Event('change')); $('bld').checked = !!c.buildings && !$('bld').disabled; drawMap(); }
    status(`Datenpaket übernommen (${m.n} Abschnitte). Jetzt „Daten laden“ – geht ohne Server.`);
  }
  else if (m.type === 'cache-cleared') status('Kartendaten-Speicher geleert.');
  else if (m.type === 'laser') { st.busy = false; hideProg(); if (m.seq === st.lseq) laserShow(m); if (pending) { pending = false; rebuild(); } if (lpending) { lpending = false; laserCalc(); } }
  else if (m.type === 'loaded') {
    if (m.src === 'vt') st.minorLoaded = true; st.dataSrc = m.src;
    st.loaded = true; st.busy = false; $('load').disabled = false; $('pkg_x').disabled = false; $('l_calc').disabled = false; laserReset(); tileNote(); saveLast();
    status(`${m.src === 'vt' ? 'Kartenkacheln' : 'Overpass'} · Daten geladen: ${m.stats.roads} Straßen, ${m.stats.water} Gewässer, ${m.stats.forest} Waldflächen, ${m.stats.settl} Siedlungsflächen${m.stats.bld ? ', ' + m.stats.bld + ' Gebäude' : ''}${m.stats.trees ? ', ' + m.stats.trees + ' Bäume' : ''}, ${m.stats.rail} Gleise${m.stats.air ? ', Flughafen' : ''}`);
    if (m.relief < 60 && !st.hasDefaults) {
      // flat-city preset (tuned on Bremen)
      $('city').checked = true; cityUI();
      const set = { levels: 5, step: 1.2, base: 1.6, smooth: 60, island: 4, detail: 0.15, bldh: 0.6, wdepth: 0.6 };
      for (const [k, v] of Object.entries(set)) { $(k).value = v; $(k).dispatchEvent(new Event('input')); }
      dist = 'equal'; $('dist').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x.dataset.v === 'equal'));
      $('citynote').hidden = false; $('citynote').textContent = `Flaches Gelände (nur ${Math.round(m.relief)} m Höhenunterschied): Stadt-Voreinstellung gesetzt – 5 Stufen à 1,2 mm, Sockel 1,6 mm, Gebäude +0,6 mm, Wasser −0,6 mm, Glättung 60 m.`;
    } else $('citynote').hidden = true;
    if (uMode() === 'laser') { setTab('laser'); laserCalc(); } else { setTab('view'); rebuild(); }
    stepDone('s1');
  } else if (m.type === 'built') {
    const tb = performance.now();
    st.busy = false; hideProg(); st.built = m; $('empty').style.display = 'none'; if (uMode() === 'print') showModel(m); if (lpending) { lpending = false; laserCalc(); } stats(); uxSums(); console.info('[topo] timing ms: show ' + Math.round(performance.now() - tb)); ['x3mf', 'xstl', 'xsvg'].forEach(id => $(id).disabled = false);
    if (pending) { pending = false; rebuild(); }
  } else if (m.type === 'error') { lpending = false; st.busy = false; $('load').disabled = false; hideProg(); status('Fehler: ' + m.msg); console.error('[topo]', m.msg); if (!st.built) { const e = $('empty'); e.className = 'err'; e.textContent = 'Fehler: ' + m.msg; e.style.display = 'grid'; setTab('view'); } if (pending) { pending = false; rebuild(); } }
};

// ---------------------------------------------------------------- palettes
const used = () => { const c = colorsParam(); return ROLES.filter(([k]) => k in c && !k.startsWith('pin') && k !== 'bridge' && k !== 'bridge2' && (k !== 'main' || $('mainsep').checked)); };
function selFil(cur, label, onch) {
  const s = document.createElement('select'); s.setAttribute('aria-label', label);
  for (const [ser, list] of Object.entries(SERIES)) { const og = document.createElement('optgroup'); og.label = ser; for (const f of Object.keys(list)) { const o = document.createElement('option'); o.value = f; o.textContent = `${label}: ${f}`; if (f === cur) o.selected = true; og.appendChild(o); } s.appendChild(og); }
  s.onchange = () => onch(s.value); return s;
}
function drawPals() {
  // 1) palette groups as tabs, 2) palettes of the chosen group, 3) the (max. 4) colour slots, 4) fine mapping folded away
  const box = $('pals'); box.innerHTML = '';
  const tabs = document.createElement('div'); tabs.className = 'seg'; tabs.style.gridColumn = '1/-1'; tabs.style.flexWrap = 'wrap';
  for (const g of GROUPS) { const b = document.createElement('button'); b.type = 'button'; b.textContent = g; b.setAttribute('aria-pressed', g === palGroup); b.onclick = () => { palGroup = g; drawPals(); }; tabs.appendChild(b); }
  box.appendChild(tabs);
  PALS.filter(([, g]) => g === palGroup).forEach(([n, , p]) => {
    const b = document.createElement('button'); b.type = 'button'; b.className = 'pal'; b.setAttribute('aria-pressed', n === palName);
    const cols = [p.body, p.forest, p.settl, p.water];
    b.innerHTML = `<span></span><span class="sw">${cols.map(c => `<i style="background:${FIL[c]}"></i>`).join('')}</span>`;
    b.firstChild.textContent = n; b.title = cols.join(', ');
    b.onclick = () => { pal = { ...pal, ...p, pin2: p.body, ...($('pin_shape').value === 'stadion' ? { pin: p.settl } : {}) }; palName = n; drawPals(); paletteChanged(); };   // two-colour pins stay inside the palette's 4 colours
    box.appendChild(b);
  });
  // colour slots: one row per filament in use, lists which map parts use it
  const c = colorsParam(), order = slotOrder(c), names = Object.fromEntries(ROLES);
  $('roles').innerHTML = '';
  order.forEach((f, si) => {
    const roles = Object.keys(c).filter(k => c[k] === f && !k.startsWith('pin'));
    if (!roles.length) return;
    const i = document.createElement('i'); i.style.background = FIL[f];
    const wrap = document.createElement('div');
    const sel = selFil(f, `Slot ${si + 1}`, v => { for (const k of Object.keys(pal)) if (pal[k] === f && !k.startsWith('pin')) pal[k] = v; palName = ''; drawPals(); paletteChanged(); });
    const lab = document.createElement('div'); lab.className = 'note'; lab.style.margin = '2px 0 0'; lab.textContent = roles.map(k => names[k]).join(', ');
    wrap.append(sel, lab); $('roles').append(i, wrap);
  });
  // fine mapping (every map part on its own)
  const det = $('rolesfine'); const open = det.open; det.innerHTML = '<summary class="note" style="cursor:pointer">Feinzuordnung: jedes Kartenteil einzeln</summary>';
  const g = document.createElement('div'); g.className = 'roles';
  for (const [k, l] of used()) { const i = document.createElement('i'); i.style.background = FIL[pal[k]]; g.append(i, selFil(pal[k], l, v => { pal[k] = v; palName = ''; drawPals(); paletteChanged(); })); }
  det.appendChild(g); det.open = open;
  drawPinRoles();
  const cs = new Set(Object.values(c)), n = cs.size;
  const wood = [...cs].some(x => seriesOf(x) === 'PLA Wood');
  $('amsnote').textContent = `${n} Farben → ${n <= 4 ? 'passt auf 1 AMS' : n <= 8 ? 'braucht 2 AMS' : 'zu viele für AMS'}. Spulen so einlegen: ${order.map((f, i) => `${i + 1} ${f}`).join(' · ')}.` + (wood ? ' PLA Wood: vorher trocknen, Kleber auf der Platte empfohlen.' : '');
  $('amsnote').className = 'note ' + (n <= 4 ? 'ok' : 'bad');
}
function slotOrder(c) { return [...new Set(ROLES.map(([k]) => c[k]).filter(Boolean))]; }
function drawPinRoles() {
  const box = $('pinroles'); box.innerHTML = '';
  const two = ['schluessel', 'flagge', 'modell', 'stadion'].includes($('pin_shape').value), mod = ['modell', 'stadion'].includes($('pin_shape').value);
  for (const [k, l] of [['pin', mod ? 'Sockel' : two ? ($('pin_shape').value === 'flagge' ? 'Pin Rot' : 'Pin Scheibe') : 'Pin'], ['pin2', mod ? 'Modell' : $('pin_shape').value === 'flagge' ? 'Pin Weiß' : 'Pin Schlüssel']]) {
    if (k === 'pin2' && !two) continue;
    const i = document.createElement('i'); i.style.background = FIL[pal[k]];
    box.append(i, selFil(pal[k], l, v => { pal[k] = v; drawPals(); paletteChanged(); }));
  }
}

// ---------------------------------------------------------------- 3D preview
const view = $('view');
const renderer = new THREE.WebGLRenderer({ antialias: true, alpha: true, preserveDrawingBuffer: true });
renderer.setPixelRatio(Math.min(devicePixelRatio, 2)); view.prepend(renderer.domElement);
const scene = new THREE.Scene(), cam = new THREE.PerspectiveCamera(30, 1, 1, 5000);
const ctl = new OrbitControls(cam, renderer.domElement); ctl.enableDamping = true; ctl.maxPolarAngle = Math.PI * 0.49;
scene.add(new THREE.HemisphereLight(0xffffff, 0x8a8478, 1.6));
const sun = new THREE.DirectionalLight(0xffffff, 1.5); sun.position.set(-120, 220, -80); scene.add(sun);
const fill = new THREE.DirectionalLight(0xffffff, 0.35); fill.position.set(150, 60, 150); scene.add(fill);
const group = new THREE.Group(); group.rotation.x = -Math.PI / 2; scene.add(group);
// the scene is only drawn when something changed (camera, model, colours, size) – not 60 times a second
let dirty = true; const invalidate = () => { dirty = true; };
ctl.addEventListener('change', invalidate);
function resize() { const w = view.clientWidth, h = view.clientHeight; if (!w || !h) return; renderer.setSize(w, h, false); cam.aspect = w / h; cam.updateProjectionMatrix(); invalidate(); }
new ResizeObserver(resize).observe(view);
(function loop() { requestAnimationFrame(loop); if (view.style.display === 'none' || document.hidden) return; const moved = ctl.update(); if (moved || dirty) { dirty = false; renderer.render(scene, cam); } })();
const meshes = {};   // key "tileIndex|part"
const allParts = m => m.tiles.flatMap((t, ti) => Object.entries(t.parts).map(([k, p]) => [ti + '|' + k, p]));
function showModel(m) {
  const first = !group.children.length;
  for (const k of Object.keys(meshes)) { group.remove(meshes[k]); meshes[k].geometry.dispose(); delete meshes[k]; }
  const gap = m.tiles.length > 1 ? 3 : 0, TW = m.totW + gap * (m.nx - 1), TH = m.totH + gap * (m.ny - 1);
  m.tiles.forEach((t, ti) => {
    for (const [k, part] of Object.entries(t.parts)) {
      const g = new THREE.BufferGeometry();
      g.setAttribute('position', new THREE.BufferAttribute(part.pos, 3)); g.setIndex(new THREE.BufferAttribute(part.idx, 1));
      const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: FIL[part.color] || '#888', flatShading: true, roughness: 0.92, metalness: 0 }));
      mesh.position.set(t.x0 + gap * t.ix - TW / 2, t.y0 + gap * (m.ny - 1 - t.iy) - TH / 2, 0); meshes[ti + '|' + k] = mesh; group.add(mesh);
    }
  });
  const S = Math.max(TW, TH);
  if (first || Math.abs(S - (st.viewS || S)) > S * 0.2) { cam.position.set(0, S * 1.25, S * 1.45); ctl.target.set(0, 0, 0); }
  st.viewS = S;
  // very large models: fewer screen pixels per frame keep turning and zooming smooth
  let nTri = 0; for (const t of m.tiles) for (const part of Object.values(t.parts)) nTri += part.idx.length / 3;
  renderer.setPixelRatio(Math.min(devicePixelRatio, nTri > 1.5e6 ? 1.25 : 2)); resize();
  ctl.maxDistance = S * 4; drawPals(); invalidate();
}
function paletteChanged() {
  if (!st.built) return;
  const now = colorsParam(), old = st.built.colors;
  if (partition(now) !== partition(old)) { rebuild(); return; }
  for (const [, pt] of allParts(st.built)) pt.color = now[pt.roles[0]];
  st.built.colors = now; recolor(); stats();
}
function recolor() { const P = Object.fromEntries(allParts(st.built)); for (const [k, me] of Object.entries(meshes)) if (P[k]) me.material.color.set(FIL[P[k].color] || '#888'); invalidate(); }
// laser: the plate stack as 3D model in the same viewer (keys 'L|n'), colours are material colours
function clearMeshes() { for (const k of Object.keys(meshes)) { group.remove(meshes[k]); meshes[k].geometry.dispose(); delete meshes[k]; } }
function showLaser3D(list) {
  const first = !group.children.length; clearMeshes(); if (!list || !list.length) { invalidate(); return; }
  $('empty').style.display = 'none';
  const TW = list[0].w, TH = list[0].h;
  list.forEach((part, i) => {
    const g = new THREE.BufferGeometry(); g.setAttribute('position', new THREE.BufferAttribute(part.pos, 3)); g.setIndex(new THREE.BufferAttribute(part.idx, 1));
    const mesh = new THREE.Mesh(g, new THREE.MeshStandardMaterial({ color: part.color, flatShading: true, roughness: 0.85, metalness: 0 }));
    mesh.position.set(-TW / 2, -TH / 2, 0); meshes['L|' + i] = mesh; group.add(mesh);
  });
  const S = Math.max(TW, TH);
  if (first || Math.abs(S - (st.viewS || S)) > S * 0.2) { cam.position.set(0, S * 0.9, S * 1.1); ctl.target.set(0, 0, 0); }
  st.viewS = S; ctl.maxDistance = S * 4; resize(); invalidate();
}

function stats() {
  const m = st.built, p = params(); if (!m) return;
  let tris = 0, bad = 0; for (const t of m.tiles) for (const v of Object.values(t.info)) { tris += v.tris; bad += v.badEdges; }
  const scale = (+$('side').value * 1e6) / m.mapMM, exag = p.stepMM / ((m.zmax - m.zmin) / m.nlev * 1000 / scale);
  const bed = +$('printer').value, tw = Math.max(...m.tiles.map(t => t.w)), th = Math.max(...m.tiles.map(t => t.h));
  const fits = m.tiles.every(t => Math.min(t.w, t.h) <= bed - 36 + 0.5 && Math.max(t.w, t.h) <= bed - 4);
  const rows = [['Modell', `${fmt(m.totW, 0)} × ${fmt(m.totH, 0)} × ${fmt(Math.max(p.baseMM + (m.nlev - 1) * p.stepMM, m.zTop || 0))} mm`],
    ['Kacheln', m.tiles.length > 1 ? `${m.nx} × ${m.ny} à ${fmt(tw, 0)} × ${fmt(th, 0)} mm` : '1'],
    ['Druckbett', fits ? `<b class="ok">passt, Platz für Spülturm</b>` : `<b class="bad">zu groß für ${bed} mm</b>`],
    ['Maßstab', '1:' + Math.round(scale).toLocaleString('de-DE')],
    ['Höhen', `${Math.round(m.zmin)}–${Math.round(m.zmax)} m, ${m.nlev} Stufen`], ['Überhöhung', `ca. ${fmt(exag)}-fach`],
    ['Detail', fmt(m.detail, 2) + ' mm' + (m.detail > p.detailMM + 1e-6 ? ' (für die Größe automatisch vergröbert)' : '')],
    ...(m.bld ? [['Gebäudeinseln', m.bld.out.toLocaleString('de-DE') + (m.bld.raw !== m.bld.out ? ` (ohne Druckregel ${m.bld.raw.toLocaleString('de-DE')})` : '')]] : []),
    ['Dreiecke', tris.toLocaleString('de-DE')], ['Netzprüfung', bad ? `<b class="bad">${bad} Fehlerkanten</b>` : '<b class="ok">wasserdicht</b>']];
  $('stats').innerHTML = rows.map(([a, b]) => `<span>${a}</span><span>${b}</span>`).join('');
}

// ---------------------------------------------------------------- export
function groups(tile) {
  const m = st.built, c = m.colors;
  const used = new Set(m.tiles.flatMap(t => Object.values(t.parts).map(p => p.color))), cols = slotOrder(c).filter(x => used.has(x));
  const ps = Object.values(tile.parts).sort((a, b) => cols.indexOf(a.color) - cols.indexOf(b.color));
  return ps.map((pt, i) => {
    const slot = cols.indexOf(pt.color) + 1, roles = pt.roles.map(r => ROLES.find(x => x[0] === r)[1]);
    return { slot, name: `Slot ${slot} ${pt.color} (${roles.join(', ')})`, file: `slot${slot}_${pt.color.replace(/[^A-Za-z0-9]+/g, '_')}_${i + 1}`, hex: FIL[pt.color], mesh: pt };
  });
}
const tileName = t => String.fromCharCode(65 + t.iy) + (t.ix + 1);   // A1 = top left
const slug = () => ($('q').value.trim() || 'stufenkarte').toLowerCase().replace(/[^a-z0-9äöüß]+/g, '-').replace(/^-|-$/g, '').slice(0, 40) || 'stufenkarte';
function readme(gs) {
  const p = params();
  return `Stufenkarte – erzeugt mit dem Stufenkarten-Generator\n\nMittelpunkt: ${st.lat.toFixed(5)}, ${st.lon.toFixed(5)} · Kantenlänge ${$('side').value} km\nModell: ${fmt(st.built.totW, 0)} × ${fmt(st.built.totH, 0)} mm${st.built.tiles.length > 1 ? ` in ${st.built.nx} × ${st.built.ny} Kacheln (A1 = oben links, Buchstabe = Zeile, Zahl = Spalte)` : ''} · ${st.built.nlev} Stufen à ${p.stepMM} mm · Sockel ${p.baseMM} mm · Einlegetiefe ${p.inlayMM} mm\nPalette: ${palName || 'eigene'}\n\nTeile / AMS-Slots:\n${gs.map(g => '  ' + g.name + '  ' + g.hex).join('\n')}\n\nBambu Studio / Orca: AMS mit den Spulen in genau dieser Slot-Reihenfolge bestücken und synchronisieren, dann die 3MF öffnen – die Teile sind den Slots schon zugeordnet.\nSTL-Paket (Alternative): alle STL gleichzeitig importieren → "als ein Objekt mit mehreren Teilen laden" = Ja → jedem Teil den Slot zuweisen.\nSchichthöhe 0,2 mm (alle Höhen sind Vielfache von 0,2 mm, sofern Sockel/Stufe/Einlage so gewählt).\n\nQuellenangabe: Button „Quellen-Label“ im Export (lasern oder auf 62-mm-Etikett drucken und auf die Unterseite kleben; Pflicht beim Verkauf, auch auf Verpackung und im Shop).\nDaten: © OpenStreetMap-Mitwirkende (ODbL) · Kartenkacheln: OpenFreeMap © OpenMapTiles · Höhen: Mapzen Terrain Tiles, Copernicus EU-DEM, USGS\n`;
}
function save(blob, name) { const a = document.createElement('a'); a.href = URL.createObjectURL(blob); a.download = name; document.body.appendChild(a); a.click(); setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000); }
async function busyDo(label, fn) { showProg(label, null); await new Promise(r => setTimeout(r, 30)); try { await fn(); } catch (e) { status('Export-Fehler: ' + e.message); } hideProg(); }
$('x3mf').onclick = () => busyDo('Erzeuge 3MF …', async () => {
  const m = st.built;
  if (m.tiles.length === 1) { save(await threeMF(groups(m.tiles[0])), slug() + '.3mf'); return; }
  const files = [];
  for (const t of m.tiles) files.push([`${slug()}_kachel_${tileName(t)}.3mf`, new Uint8Array(await (await threeMF(groups(t))).arrayBuffer())]);
  files.push(['LIESMICH.txt', new TextEncoder().encode(readme(groups(m.tiles[0])))]);
  save(await zip(files), slug() + '_kacheln_3mf.zip');
});
$('xstl').onclick = () => busyDo('Erzeuge STL-Paket …', async () => {
  const m = st.built, files = [];
  for (const t of m.tiles) { const pre = m.tiles.length > 1 ? `kachel_${tileName(t)}/` : ''; for (const g of groups(t)) files.push([pre + g.file + '.stl', stl(g.mesh, g.name)]); }
  files.push(['LIESMICH.txt', new TextEncoder().encode(readme(groups(m.tiles[0])))]);
  save(await zip(files), slug() + '_stl.zip');
});
$('xsvg').onclick = () => busyDo('Erzeuge SVG …', async () => {
  const m = st.built, W = m.W, px = m.pxMM, S = W * px, N = W * m.H;
  let out = `<svg xmlns="http://www.w3.org/2000/svg" width="${S}mm" height="${S}mm" viewBox="0 0 ${S} ${S}">\n`;
  for (let k = 1; k < m.nlev; k++) { const mk = new Uint8Array(N); for (let i = 0; i < N; i++) mk[i] = m.lev[i] >= k; out += `<g id="stufe_${k}"><path fill="none" stroke="#000" stroke-width="0.1" d="${traceMask(mk, W, m.H, px)}"/></g>\n`; }
  const cl = [[1, 'wald', 'forest'], [2, 'siedlung', 'settl'], [3, 'wasser', 'water'], [4, 'strassen', 'road'], [5, 'hauptstrassen', 'main']];
  for (const [c, id, role] of cl) { const mk = new Uint8Array(N); let any = 0; for (let i = 0; i < N; i++) if (m.cls[i] === c) { mk[i] = 1; any = 1; } if (any) out += `<g id="${id}"><path fill="${FIL[m.colors[role] || m.colors.body]}" fill-rule="evenodd" d="${traceMask(mk, W, m.H, px)}"/></g>\n`; }
  save(new Blob([out + '</svg>'], { type: 'image/svg+xml' }), slug() + '_ebenen.svg');
});

// ---------------------------------------------------------------- product presets (sweet spot for a 0.4 mm nozzle, one 220 mm plate, 4 colours)
const PRESET_BASE = { ontop: true, fmt: '1', side: 8, src: 'vt', bld: true, printer: '256', model: 220, levels: 4, step: 0.8, base: 1.6, smooth: 150, island: 4, detail: 0.2,
  city: true, bldh: 0.6, wdepth: 0.4, inlay: 0.2, sh_forest: true, sh_settl: true, sh_water: true, streams: true, snap: true, sh_road: true, sh_rail: true,
  rc_main: true, rc_mid: true, rc_minor: false, roadw: 0.8, roadh: 0.2, bridge: 0, bspan: true, mainsep: false, title_on: true, title_h: 15, title_dz: 0.6, sliver: 0.6, bmin: 0.4, bgap: 0.2, blone: false, game: false };
function applyPreset(extra, palette, view, pin) {
  const d = { v: { ...PRESET_BASE, ...extra }, dist: 'equal', pal: { ...pal, ...PALS.find(p => p[0] === palette)[2] }, palName: palette, view, pin };
  applyDefaults(d); palGroup = PALS.find(p => p[0] === palette)[1]; $('q').value = 'Bremen';
  st.loaded = false; pinUI(); tileNote(); drawPals(); drawMap(); setTab('map');
  status('Vorlage gesetzt – Ausschnitt ggf. verschieben, dann „Daten laden“.');
}
// game look: Bremen old town as a city model with real (exaggerated) building heights and roofs
$('pre_game').onclick = () => { applyPreset({ side: 1.5, levels: 3, step: 0.8, detail: 0.2, rc_minor: true, roadw: 0.8, bmin: 0.8, bgap: 0.4, blone: false, game: true, gamex: 1.25, roof: true, lod2: true, trees: true, title_on: true, title_h: 15 }, 'Stadtplan', { lat: 53.0790, lon: 8.8075, z: 15 }, null);
  $('title_t').value = 'Bremer Altstadt'; cityUI(); gameNote(); status('Vorlage Spiel-Look gesetzt: Bremer Altstadt 1,5 km, echte Gebäudehöhen × 1,25 mit Dächern – „Daten laden“.'); };
// same, as a 2 x 2 tile model (44 cm, about 1:3,400): every house printable, seams along streets
$('pre_game2').onclick = () => { $('pre_game').onclick(); $('model').value = 428; $('model').dispatchEvent(new Event('input')); $('title_on').checked = false; $('title_on').dispatchEvent(new Event('change')); $('seams').checked = true; tileNote(); gameNote();
  status('Vorlage Altstadt XL gesetzt: 2 × 2 Kacheln, 43 × 43 cm, ca. 1:3.500, Fugen entlang Straßen (Quellen-Label separat) – „Daten laden“.'); };
$('pre_bremen').onclick = () => applyPreset({ pin_on: false }, 'Schwarzplan', { lat: 53.0775, lon: 8.8200, z: 12 }, null);
$('pre_werder').onclick = () => { applyPreset({ pin_on: true, pin_shape: 'stadion', pin_size: 30, pin_h: 0.8, pin_rot: 0 }, 'Werder', { lat: 53.0745, lon: 8.8250, z: 12 }, { lat: 53.0664, lon: 8.8376 }); pal.pin = 'Mistletoe Green'; pal.pin2 = 'Jade White'; drawPals(); };
// Rüdiger: Skutaristraße 9, Berlin-Mariendorf, 12 km section up to Mitte (Spree, Tempelhofer Feld) so Berlin is recognisable; heart pin at the house
$('pre_ruediger').onclick = () => {
  applyDefaults({ v: { umode: 'laser', fmt: '1', side: 12, src: 'vt', bld: false, sh_forest: true, sh_settl: true, sh_water: true, streams: true, sh_road: true, sh_rail: true,
    title_on: false, route_on: false, pin_on: true, pin_shape: 'herz', pin_size: 10,
    l_mode: 'city', l_dlevel: 'normal', l_mat: 'wood', l_thick: 3, l_kerf: 0.15, l_size: 270, l_frame: 12,
    l_style: 'full', l_water: true, l_tabs: true, l_holes: true, l_break: false },
    dist: 'equal', view: { lat: 52.4780, lon: 13.4050, z: 12 }, pin: { lat: 52.4459, lon: 13.4033 } });
  $('q').value = 'Skutaristraße 9, 12109 Berlin'; st.loaded = false; st.laser = null; laserReset();
  setMode('laser'); pinUI(); laserUI(); tileNote(); drawMap(); setTab('map');
  status('Vorlage Rüdiger gesetzt: Berlin 12 km (Mariendorf bis Mitte), Holzplatten, Herz-Pin Skutaristraße 9 – Pin prüfen, dann „Daten laden“.');
};
// Alina style: Wuppertal-Cronenberg as a pure relief in 1.4 mm passe-partout card, 14 levels, no engraving (laser)
$('pre_alina').onclick = () => {
  applyDefaults({ v: { umode: 'laser', fmt: '1', side: 11, src: 'vt', bld: false, levels: 14, smooth: 150, island: 4,
    sh_forest: true, sh_settl: true, sh_water: true, streams: false, sh_road: true, sh_rail: true, title_on: false, pin_on: false, route_on: false,
    l_mode: 'relief', l_dlevel: 'normal', l_mat: 'card', l_matinv: false, l_thick: 1.4, l_kerf: 0.1, l_steg: 1.1, l_size: 238, l_frame: 0,
    l_style: 'none', l_water: true, l_guides: true, l_iguide: true, l_tabs: false, l_holes: false, l_break: false, l_simple: true, l_nest: true, l_sheetw: 600, l_sheeth: 300, l_ngap: 2, l_wthin: 'widen', l_wmin: 0.8, l_streams: false, l_wdepth: 'river' },
    dist: 'equal', view: { lat: 51.211, lon: 7.111, z: 12 } });
  $('q').value = 'Wuppertal Cronenberg'; st.loaded = false; st.laser = null; laserReset();
  setMode('laser'); laserUI(); tileNote(); drawMap(); setTab('map');
  status('Vorlage Alina gesetzt: Höhenschichten, 14 × 1,4 mm Passepartout-Karton, keine Gravur, ohne Haltestege (Bambu R1) – Ausschnitt prüfen, dann „Daten laden“.');
};
// ---------------------------------------------------------------- saved defaults (this browser)
const DEF_KEY = 'topo-defaults-v1';
function collect() {
  const v = {}; document.querySelectorAll('aside input, aside select').forEach(el => { if (!el.id || el.type === 'file' || el.type === 'search' || el.id === 'q' || el.id === 'pq') return; v[el.id] = el.type === 'checkbox' ? el.checked : el.value; });
  return { ver: 68, v, dist, pal, palName, view: { lat: st.lat, lon: st.lon, z: st.z }, pin: st.pin };
}
function applyDefaults(d) {
  for (const [id, val] of Object.entries(d.v || {})) { const el = $(id); if (!el) continue; if (el.type === 'checkbox') el.checked = val; else el.value = val; }
  for (const [id, val] of Object.entries(d.v || {})) { const el = $(id); if (el) { el.dispatchEvent(new Event('input')); el.dispatchEvent(new Event('change')); } }
  if (d.dist) { dist = d.dist; $('dist').querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x.dataset.v === dist)); }
  if (d.pal) { pal = { ...pal, ...d.pal }; palName = d.palName || ''; }
  if (d.view) { st.lat = d.view.lat; st.lon = d.view.lon; st.z = d.view.z; }
  if (d.pin) st.pin = d.pin;
  st.hasDefaults = true;
}
$('def_save').onclick = () => { try { localStorage.setItem(DEF_KEY, JSON.stringify(collect())); st.hasDefaults = true; $('defnote').textContent = 'Gespeichert – gilt ab jetzt in diesem Browser beim Öffnen der Seite (inkl. Kartenposition, Farben, Pin).'; } catch (e) { $('defnote').textContent = 'Speichern nicht möglich: ' + e.message; } };
$('def_reset').onclick = () => { try { localStorage.removeItem(DEF_KEY); localStorage.removeItem(LAST_KEY); } catch {} st.hasDefaults = false; $('defnote').textContent = 'Standard entfernt – beim nächsten Öffnen gelten wieder die Grundeinstellungen.'; };
const LAST_KEY = 'topo-last-v1';
let lastTimer = null;
const saveLast = () => { clearTimeout(lastTimer); lastTimer = setTimeout(() => { try { localStorage.setItem(LAST_KEY, JSON.stringify({ ...collect(), loaded: !!st.loaded, q: $('q').value })); } catch {} }, 400); };
document.querySelector('aside').addEventListener('change', saveLast); document.querySelector('aside').addEventListener('input', saveLast);
map.addEventListener('pointerup', saveLast);
try {
  // last session wins (everything exactly as you left it); otherwise your saved standard
  // settings saved before v24: roads become one layer (no separate bridge parts, slightly raised)
  // before v25: rail tracks move from the buildings colour to the roads colour (roads, rail and airport are one traffic layer)
  const mig = x => { if (x && x.v && !('roadh' in x.v)) { x.v.bridge = 0; x.v.roadh = 0.2; } if (x && x.v && !(x.ver >= 68) && x.v.l_wdepth === 'step') x.v.l_wdepth = 'river'; if (x && !(x.ver >= 25) && x.pal) x.pal.rail = x.pal.road; return x; };
  const last = mig(JSON.parse(localStorage.getItem(LAST_KEY) || 'null')), d = mig(JSON.parse(localStorage.getItem(DEF_KEY) || 'null'));
  if (last) { applyDefaults(last); if (last.q) $('q').value = last.q; $('defnote').textContent = 'Letzte Sitzung wiederhergestellt.' + (last.loaded ? ' Kartendaten werden aus dem Speicher geladen …' : ''); if (last.loaded) setTimeout(() => $('load').click(), 300); }
  else if (d) { applyDefaults(d); $('defnote').textContent = 'Eigene Standard-Einstellungen geladen.'; }
} catch {}

// ---------------------------------------------------------------- LASER
const LSL = { l_sheetw: v => v + ' mm', l_sheeth: v => v + ' mm', l_ngap: v => fmt(v, 1) + ' mm', l_holed: v => fmt(v, 1) + ' mm', l_size: v => v + ' mm', l_frame: v => +v ? v + ' mm' : 'ohne', l_thick: v => fmt(v) + ' mm', l_kerf: v => fmt(v, 2) + ' mm', l_steg: v => fmt(v) + ' mm', l_detail: v => fmt(v, 2) + ' mm', l_minpiece: v => v + ' mm²', l_ggamma: v => fmt(v), l_wbig: v => +v ? 'ab ' + v + ' mm²' : 'nie', l_rmin: v => fmt(v, 2) + ' mm', l_wmin: v => +v ? fmt(v, 1) + ' mm' : 'aus', l_hatch: v => fmt(v, 1) + ' mm', l_roadw: v => Math.round(v * 100) + ' %', l_merge: v => +v ? 'bis ' + fmt(v) + ' mm' : 'nie', l_island: v => +v ? v + ' mm²' : 'alle behalten', l_tab: v => fmt(v, 2) + ' mm', l_gmin: v => Math.round(v * 100) + ' %' };
for (const [id, f] of Object.entries(LSL)) { const el = $(id), o = $('o_' + id); const up = () => { o.textContent = f(el.value); }; el.addEventListener('input', up); up(); }
let lpending = false, ltimer = null; st.lseq = 0; st.laser = null;
const lbed = () => $('l_bed').value === 'custom' ? [+$('l_bw').value || 600, +$('l_bh').value || 300] : $('l_bed').value.split('x').map(Number);
const fitsBed = (w, h, [bw, bh]) => (w <= bw + 1e-6 && h <= bh + 1e-6) || (h <= bw + 1e-6 && w <= bh + 1e-6);
const perSheet = (w, h, [bw, bh], gap = 3) => Math.max(Math.floor((bw + gap) / (w + gap)) * Math.floor((bh + gap) / (h + gap)), Math.floor((bw + gap) / (h + gap)) * Math.floor((bh + gap) / (w + gap)));
function laserUI() {
  const m = $('l_mode').value;
  $('l_cutbox').style.display = m === 'gray' ? 'none' : 'block'; $('l_graybox').style.display = m === 'gray' ? 'block' : 'none';
  $('l_engbox').style.display = $('l_style').value === 'full' ? 'block' : 'none'; $('l_cleanbox').style.display = $('l_style').value === 'clean' ? 'block' : 'none';
  $('l_breakbox').style.display = m !== 'gray' && +$('l_frame').value > 0 ? 'block' : 'none';
  $('l_nestbox').style.display = m === 'relief' ? 'block' : 'none'; $('l_nestsub').style.display = $('l_nest').checked ? 'block' : 'none';
  $('l_waterbox').style.display = m === 'gray' ? 'none' : 'block'; $('l_holebox').style.display = m === 'gray' ? 'none' : 'block';
  if (typeof uxRefresh === 'function') uxRefresh();
  $('l_citybox').style.display = m === 'city' ? 'block' : 'none'; $('l_reliefbox').style.display = m === 'relief' ? 'block' : 'none';
  $('l_bedc').style.display = $('l_bed').value === 'custom' ? 'block' : 'none';
  $('l_matbox').style.display = $('l_mat').value === 'wood' ? 'none' : 'block'; $('l_matcolrow').style.display = $('l_mat').value === 'card' ? '' : 'none';
  // plate size before calculating
  const a = st.loaded ? st.ratio : ratio(), L = +$('l_size').value, f = +$('l_frame').value, strip = $('title_on').checked ? +$('title_h').value : 0;
  const mw = a >= 1 ? L : L * a, mh = mw / a, pw = mw + 2 * f, ph = mh + 2 * f + strip, bed = lbed(), ok = fitsBed(pw, ph, bed);
  $('l_sizenote').innerHTML = `Platte ${fmt(pw, 0)} × ${fmt(ph, 0)} mm` + (strip ? ` (inkl. Titelleiste ${strip} mm)` : '') + ' · ' + (ok ? `<span class="ok">passt auf ${bed[0]} × ${bed[1]} mm, ${perSheet(pw, ph, bed)} je Bogen</span>` : `<b class="bad">größer als die Arbeitsfläche ${bed[0]} × ${bed[1]} mm – Kartengröße oder Rahmen verkleinern</b>`);
}
const LIDS = ['l_simple', 'l_nest', 'l_sheetw', 'l_sheeth', 'l_ngap', 'l_break', 'l_csettl', 'l_croadf', 'l_wdepth', 'l_style', 'l_ctown', 'l_croad', 'l_mat', 'l_matcol', 'l_matinv', 'l_wbig', 'l_vcut', 'l_vscore', 'l_veng', 'l_lint', 'l_scenter', 'l_sedge', 'l_air', 'l_sport', 'l_wthin', 'l_rmin', 'l_fbridge', 'l_wmin', 'l_streams', 'l_noeng', 'l_gstyle', 'l_hatch', 'l_pcls', 'l_roadw', 'l_thin', 'l_merge', 'l_island', 'l_tabs', 'l_tab', 'l_iguide', 'l_mode', 'l_bed', 'l_bw', 'l_bh', 'l_size', 'l_frame', 'l_thick', 'l_kerf', 'l_steg', 'l_detail', 'l_water', 'l_street', 'l_main', 'l_loose', 'l_minpiece', 'l_frameplate', 'l_guides', 'l_road', 'l_bld', 'l_green', 'l_rail', 'l_holes', 'l_holed', 'l_gterr', 'l_gwater', 'l_ginv', 'l_ggamma', 'l_gmin'];
LIDS.forEach(id => { $(id).addEventListener('input', laserUI); $(id).addEventListener('change', () => { laserUI(); laserAuto(); }); });
['title_on', 'title_h', 'fmt'].forEach(id => $(id).addEventListener('input', laserUI));
// geometry / map-part settings shared with the 3D print also refresh existing laser plates
// shared settings (map parts, levels, title, pin) only mark existing plates as outdated – a laser run can take half a minute
[...geomIds, 'title_t', 'title_s', 'pin_shape', 'pin_size', 'pin_rot'].forEach(id => $(id).addEventListener('change', () => uMode() === 'laser' ? laserAuto() : laserStale()));
// in laser mode quick builds (city, grayscale) refresh by themselves; relief takes ~30 s and waits for the button
function laserAuto() { if (!st.loaded || uMode() !== 'laser') return; if ($('l_mode').value === 'relief' && st.laser) { laserStale(); return; } clearTimeout(ltimer); ltimer = setTimeout(laserCalc, 700); }
function laserStale() { if (!st.laser) return; $('l_note').textContent = 'Einstellungen geändert – „Laser-Platten berechnen“ für den neuen Stand.'; $('l_note').className = 'note bad'; }
function laserReset() { st.laser = null; $('l_zip').disabled = true; $('lbig').innerHTML = ''; $('lthumbs').innerHTML = ''; $('lempty').style.display = ''; $('l_stats').innerHTML = ''; $('l_note').textContent = ''; }
laserUI();
// detail level: one switch for all thresholds that decide how fiddly the cut gets
const DETAIL = {
  coarse: { l_steg: 1.2, l_rmin: 0.9, l_wmin: 0.8, l_island: 15, l_merge: 2.5, l_minpiece: 40 },
  normal: { l_steg: 0.9, l_rmin: 0.7, l_wmin: 0.6, l_island: 6, l_merge: 1.5, l_minpiece: 20 },
  fine: { l_steg: 0.7, l_rmin: 0.55, l_wmin: 0.5, l_island: 2, l_merge: 0.75, l_minpiece: 8 },
};
const DETAIL_HIDDEN = {
  coarse: { pondMinMM2: 4, blockMinMM2: 2, bldMinMM2: 0.8, bldCloseMM: 0.4, tolMM: 0.08 },
  normal: { pondMinMM2: 2, blockMinMM2: 1, bldMinMM2: 0.3, bldCloseMM: 0.25, tolMM: 0.05 },
  fine: { pondMinMM2: 1, blockMinMM2: 0.4, bldMinMM2: 0.1, bldCloseMM: 0, tolMM: 0.03 },
};
let detailApplying = false;
$('l_dlevel').addEventListener('change', () => { const d = DETAIL[$('l_dlevel').value]; if (!d) return; detailApplying = true;
  for (const [id, v] of Object.entries(d)) { const el = $(id); el.value = v; el.dispatchEvent(new Event('input')); }
  detailApplying = false; laserUI(); laserAuto(); });
Object.keys(DETAIL.normal).forEach(id => $(id).addEventListener('change', e => { if (!detailApplying && e.isTrusted) $('l_dlevel').value = 'custom'; }));
$('l_noeng').addEventListener('change', e => { if (!e.isTrusted && $('l_noeng').checked) $('l_style').value = 'none'; });
function laserParams() {
  const p = params();
  p.laser = { mode: $('l_mode').value, sizeMM: +$('l_size').value, frameMM: +$('l_frame').value, thickMM: +$('l_thick').value, kerfMM: +$('l_kerf').value, stegMM: +$('l_steg').value, detailMM: +$('l_detail').value,
    waterCut: $('l_water').checked && $('sh_water').checked, streetPlate: $('l_street').checked, mainPlate: $('l_main').checked, streetLoose: $('l_loose').checked, minPieceMM2: +$('l_minpiece').value,
    framePlate: $('l_frameplate').checked, guides: $('l_guides').checked, roadEngrave: $('l_road').value, bldEngrave: $('l_bld').checked, waterDepth: $('l_wdepth').value, noEngrave: $('l_style').value === 'none', style: $('l_style').value, cleanTown: $('l_ctown').checked, cleanRoads: $('l_croad').checked, cleanSettl: $('l_csettl').checked, cleanRoadFill: $('l_croadf').value, matMode: $('l_mat').value, matColor: $('l_matcol').value, matInvert: $('l_matinv').checked, greenEngrave: $('l_green').checked, greenStyle: $('l_gstyle').value, airEngrave: $('l_air').checked, streetCenter: $('l_scenter').checked, streetEdge: $('l_sedge').checked, sportScore: $('l_sport').checked, hatchMM: +$('l_hatch').value, railScore: $('l_rail').checked,
    simple: $('l_simple').checked, nest: $('l_nest').checked, sheetW: +$('l_sheetw').value, sheetH: +$('l_sheeth').value, nestGap: +$('l_ngap').value, holes: $('l_holes').checked, breakFrame: $('l_break').checked, holeMM: (+$('l_holed').value || 3) + 0.1, islandMinMM2: +$('l_island').value, thinLand: $('l_thin').value, ...DETAIL_HIDDEN[$('l_dlevel').value === 'custom' ? 'normal' : $('l_dlevel').value], waterMinMM: +$('l_wmin').value, waterThin: $('l_wthin').value, waterBigMM2: +$('l_wbig').value, roadMinMM: +$('l_rmin').value, footBridge: $('l_fbridge').checked, streams: $('l_streams').checked, plateCls: $('l_pcls').value, roadScale: +$('l_roadw').value, islandMergeMM: +$('l_merge').value, tabs: $('l_tabs').checked, tabMM: +$('l_tab').value, islandGuide: $('l_iguide').checked, grayTerrace: $('l_gterr').checked, grayWater: $('l_gwater').checked, grayInvert: $('l_ginv').checked, grayGamma: +$('l_ggamma').value, grayMin: +$('l_gmin').value };
  return p;
}
function laserCalc() {
  clearTimeout(ltimer);
  if (!st.loaded) { status('Erst „Daten laden“.'); return; }
  if (st.busy) { lpending = true; return; }
  st.busy = true; st.lseq++; st.lparams = laserParams(); showProg('Laser-Platten …', 0); setTab('laser');
  worker.postMessage({ type: 'laser', p: st.lparams, seq: st.lseq });
}
$('l_calc').onclick = () => { if (!lpending) laserCalc(); };
let lurls = [];
function laserShow(m) {
  for (const u of lurls) URL.revokeObjectURL(u); lurls = [];
  const url = (txt, type = 'image/svg+xml') => { const u = URL.createObjectURL(new Blob([txt], { type })); lurls.push(u); return u; };
  st.laser = { ...m, p: st.lparams };
  $('lempty').style.display = 'none'; $('l_zip').disabled = false;
  const big = $('lbig'), th = $('lthumbs');
  const show = (src, cap) => { big.innerHTML = ''; const im = document.createElement('img'); im.src = src; im.alt = cap; const c = document.createElement('div'); c.className = 'cap'; c.textContent = cap; big.append(im, c); };
  const L = st.laser.p.laser, nL = m.layers ? m.layers.length : m.plates.length, stack = `${nL} Ebenen à ${fmt(L.thickMM)} mm = ${fmt(nL * L.thickMM)} mm hoch`;
  const pv = url(m.preview); show(pv, L.mode === 'gray' ? 'Graustufen-Relief (Weiß = keine Gravur)' : `Vorschau gestapelt · ${stack}`);
  th.innerHTML = '';
  const tb = (src, title, sub, sel) => { const b = document.createElement('button'); b.type = 'button'; b.setAttribute('aria-pressed', !!sel); const im = document.createElement('img'); im.src = src; im.alt = title; const t = document.createElement('b'); t.textContent = title; const s2 = document.createElement('span'); s2.className = 'note'; s2.style.margin = 0; s2.textContent = sub; b.append(im, t, s2);
    b.onclick = () => { th.querySelectorAll('button').forEach(x => x.setAttribute('aria-pressed', x === b)); show(src, title + ' · ' + sub); }; th.appendChild(b); };
  tb(pv, 'Gestapelt', L.mode === 'gray' ? 'Graustufen' : stack, true);
  m.plates.forEach(pl => tb(url(pl.view), pl.name, `${pl.mat} · Schnitt ${fmt(pl.stats.cutM)} m · ${pl.stats.parts} Teil${pl.stats.parts === 1 ? '' : 'e'}`));
  // stats
  const bed = lbed(), ok = fitsBed(m.plateW, m.plateH, bed), ps = perSheet(m.plateW, m.plateH, bed);
  let cut = 0, eng = 0, line = 0, loose = 0, rings = 0; for (const pl of m.plates) { rings += pl.stats.rings; cut += pl.stats.cutM; eng += pl.stats.engCM2; line += pl.stats.lineM; loose += pl.stats.loose; }
  const rows = [['Platten', String(m.plates.length)], ['Plattengröße', `${fmt(m.plateW, 0)} × ${fmt(m.plateH, 0)} mm`], ['Arbeitsfläche', ok ? `<b class="ok">passt (${ps} je Bogen ${bed[0]} × ${bed[1]})</b>` : `<b class="bad">zu groß für ${bed[0]} × ${bed[1]} mm</b>`],
    ['Maßstab', '1:' + Math.round(m.scale).toLocaleString('de-DE')], ['Material gesamt', `${fmt(m.plates.length * m.plateW * m.plateH / 1e6, 2)} m² (${Math.ceil(m.plates.length / Math.max(1, ps))} ${Math.ceil(m.plates.length / Math.max(1, ps)) === 1 ? "Bogen" : "Bögen"})`],
    ['Schnittlänge', fmt(cut) + ' m'], ['Laserzeit (Schätzung)', laserTime(cut, rings, line, eng)], ['Schnittkonturen', rings.toLocaleString('de-DE') + (rings > 400 ? ' <b class="bad">– sehr kleinteilig</b>' : rings > 150 ? ' (mittel)' : ' (überschaubar)')], ['Gravurfläche', fmt(eng, 0) + ' cm²'], ...(line ? [['Ritzlinien', fmt(line) + ' m']] : []), ['Lose Teile', loose ? `${loose.toLocaleString('de-DE')} (werden aufgeklebt)` : 'keine'], ...(L.waterCut && L.mode !== 'gray' ? [['Inseln', m.islands ? `${m.islands} (lose, ${L.islandGuide ? 'Umriss auf Wasser-Basis geritzt' : 'ohne Passlinie'})` : 'keine']] : []), ...(L.tabs ? [['Haltestege', (() => { let t = 0; for (const pl of m.plates) t += pl.stats.tabs; return t ? `${t} à ${fmt(L.tabMM, 2)} mm` : 'keine nötig'; })()]] : []),
    ...(m.nlev > 1 && L.mode !== 'gray' ? [['Höhen', `${Math.round(m.zmin)}–${Math.round(m.zmax)} m in ${m.nlev} Stufen`]] : []), ['Auflösung', fmt(m.px, 2) + ' mm' + (m.px > L.detailMM + 1e-6 ? ' (für die Größe vergröbert)' : '')]];
  $('l_stats').innerHTML = rows.map(([a, b]) => `<span>${a}</span><span>${b}</span>`).join('');
  $('l_note').className = 'note'; $('l_note').textContent = L.mode === 'city' && L.streetPlate && L.roadMinMM > 0.8 ? `Empfehlung: Straßenplatte aus 1,5–2 mm Sperrholz, Mindestbreite Straßen 0,6–0,7 mm – dann bleibt die Abstufung Autobahn > Hauptstraße > Nebenstraße sichtbar.` : '';
  status(m.layers ? `Laser: ${m.layers.length} Ebenen auf ${m.plates.length} Bögen verteilt` + (m.nestInfo ? ` · ohne Nummer in der Form (außer oberste Ebene): ${m.nestInfo.summit} Gipfel, ${m.nestInfo.narrow} zu schmal` : '') : `Laser: ${m.plates.length} Platten berechnet`); uxSums(); if (uMode() === 'laser') showLaser3D(m.mesh3d);
}
// rough laser time from the plate stats; speeds are assumptions the user can replace with Bambu Suite values
function laserTime(cutM, rings, lineM, engCM2) {
  const vc = +$('l_vcut').value, vs = +$('l_vscore').value, ve = +$('l_veng').value, li = +$('l_lint').value;
  const tCut = cutM * 1000 / vc, tScore = lineM * 1000 / vs, tEng = engCM2 * 100 / (ve * li) * 1.3, tMove = rings * 0.3;
  const t = tCut + tScore + tEng + tMove, mm = x => Math.round(x / 60);
  return `<b>ca. ${mm(t)} min</b> <span class="note" style="margin:0">(Schnitt ${mm(tCut)}, Gravur ${mm(tEng)}, Ritzen ${mm(tScore)}, Anfahren ${mm(tMove)} min)</span>`;
}
// ---------------------------------------------------------------- source label (ODbL etc.): separate small label to laser or print, not engraved on the map
function labelLines() {
  const usesDEM = uMode() === 'print' || $('l_mode').value !== 'city';
  const t = $('title_on').checked && $('title_t').value.trim() ? $('title_t').value.trim() : '';
  const head = [t, `${st.lat.toFixed(4).replace('.', ',')}° N · ${st.lon.toFixed(4).replace('.', ',')}° E`].filter(Boolean).join(' · ');
  return [
    { t: head, b: true },
    { t: 'Kartendaten © OpenStreetMap-Mitwirkende,' }, { t: 'verfügbar unter der Open Database License (ODbL),' }, { t: 'openstreetmap.org/copyright' },
    ...(st.dataSrc === 'osm' ? [] : [{ t: 'Kartenkacheln: OpenFreeMap · © OpenMapTiles (openmaptiles.org)' }]),
    ...(uMode() === 'print' && $('city').checked && $('game').checked && $('lod2').checked && st.lat > 53.06 && st.lat < 53.10 && st.lon > 8.78 && st.lon < 8.84 ? [{ t: '3D-Gebäudemodell LoD2: © Landesamt GeoInformation Bremen (CC BY 4.0)' }] : []),
    ...(usesDEM ? [{ t: 'Höhendaten: Mapzen Terrain Tiles · enthält Copernicus-Daten' }, { t: '(EU-DEM), finanziert von der Europäischen Union ·' }, { t: 'SRTM/GMTED2010: U.S. Geological Survey' }] : []),
  ];
}
// draws the label at mmPerPx into a canvas: black text on white, auto-fitted to the label width
function labelCanvas(wMM, hMM, mmPerPx) {
  const W = Math.round(wMM / mmPerPx), H = Math.round(hMM / mmPerPx), cv = document.createElement('canvas'); cv.width = W; cv.height = H;
  const g = cv.getContext('2d'), L = labelLines(), pad = 2 / mmPerPx, font = (b, s) => `${b ? 700 : 400} ${s}px "Helvetica Neue", Helvetica, Arial, sans-serif`;
  g.fillStyle = '#fff'; g.fillRect(0, 0, W, H); g.fillStyle = '#000'; g.textBaseline = 'top';
  let size = (H - 2 * pad) / (L.length * 1.32);
  for (const l of L) { g.font = font(l.b, size); const w = g.measureText(l.t).width; if (w > W - 2 * pad) size *= (W - 2 * pad) / w; }
  let y = pad + ((H - 2 * pad) - L.length * size * 1.32) / 2;
  for (const l of L) { g.font = font(l.b, size); g.fillText(l.t, pad, y); y += size * 1.32; }
  return { cv, g, W, H };
}
const LABEL = { w: 62, get h() { return Math.max(16, Math.round(labelLines().length * 3.3 + 4)); } };   // height follows the number of lines
function labelSVG() {
  const px = 0.04, LH = LABEL.h, { g, W, H } = labelCanvas(LABEL.w, LH, px), d = g.getImageData(0, 0, W, H).data, m = new Uint8Array(W * H);
  for (let i = 0; i < W * H; i++) m[i] = d[i * 4] < 128 ? 1 : 0;
  const text = maskRings(m, W, H, px, { minArea: 0.002, tol: 0.01 });
  const rect = [{ p: [0, 0, LABEL.w, 0, LABEL.w, LH, 0, LH], area: LABEL.w * LH }];
  return plateSVG({ name: 'Quellen-Label', w: LABEL.w, h: LH, cut: rect, fills: { text }, lines: {} });
}
async function labelPNG() {
  const mmpx = 25.4 / 300, { cv } = labelCanvas(LABEL.w, LABEL.h, mmpx);
  const b = await new Promise(r => cv.toBlob(r, 'image/png'));
  return pngWithDPI(new Uint8Array(await b.arrayBuffer()), mmpx);
}
for (const id of ['lbl_svg', 'lbl_svg2']) $(id).onclick = () => save(new Blob([labelSVG()], { type: 'image/svg+xml' }), slug() + '_quellen-label.svg');
for (const id of ['lbl_png', 'lbl_png2']) $(id).onclick = async () => save(new Blob([await labelPNG()], { type: 'image/png' }), slug() + '_quellen-label_62mm.png');
// Bambu Lab R1 (55 W) on passe-partout card, from Jonas' test grids of 15.12.2026
const r1Card = simple => `\n\nBambu Lab R1 55 W · Passepartout-Karton (Testraster 15.12.2026):\n  ${simple ? 'Blau          ' : 'Magenta, Blau '} Laserlinie   32,5 % · 300 mm/s · 1 Durchgang · Air Assist an\n  ${simple ? 'Rot           ' : 'Lila, Rot     '} Laserschnitt 87,5 % ·  70 mm/s · 1 Durchgang · Air Assist an (Grenze lag bei ca. 75 %)\n${simple ? '' : '  Flächenfarben  Laser-Füllung (Werte mit dem Gitter-Gravurtest ermitteln)\n'}Bambu Suite: Auswahl → Farbauswahl je Farbe den Prozess zuweisen; Reihenfolge im Fenster „Laser Auswahl“ per Ziehen: ${simple ? 'Blau vor Rot' : 'Flächen → Linien → Lila → Rot'}. Innenformen schneidet Suite automatisch zuerst, solange alle Konturen geschlossen sind (Haltestege aus).\nKarton plan auflegen (Magnete/Pins) – bei Wölbung schneidet er stellenweise nicht durch. Rauchschleier: Sichtseite vorher mit Malerkrepp abkleben.\n`;
function laserReadme(m) {
  const L = m.p.laser, col = [['#FF0000', 'Schnitt außen – Teil ausschneiden (zuletzt)'], ['#8000FF', 'Schnitt innen – Löcher, Wasser (vor dem Außenschnitt)'], ['#FF00FF', 'Linie ritzen – Passlinien, Bahn, Route, Plattennummer-Hilfen'], ['#0080FF', 'Linie ritzen – Straßen-Mittellinie'],
    ['#000000', 'Gravur Fläche – Gebäude'], ['#0000FF', 'Gravur Fläche – Straßen'], ['#00A000', 'Gravur Fläche – Wald & Parks'], ['#00C060', 'Linie ritzen – Wald & Parks (Schraffur)'], ['#606060', 'Gravur Fläche – Start- und Landebahnen'], ['#A05000', 'Gravur Fläche – Vorfeld & Rollwege (leicht)'], ['#C080FF', 'Linie ritzen – Sportplätze & Stadien'], ['#FF60A0', 'Linie ritzen – Ortsumrisse (Clean-Stil)'], ['#806040', 'Gravur Fläche – Siedlungsfläche (leicht)'], ['#FFB000', 'Linie ritzen – Fahrbahnmarkierung & Brückenköpfe (Straßenplatte)'], ['#808000', 'Linie ritzen – Straßen-Randkontur (Straßenplatte)'], ['#00B0F0', 'Gravur Fläche – Wasser'], ['#FF8000', 'Gravur Fläche – Schrift & Plattennummern'], ['#C00060', 'Gravur Fläche – Pin']];
  return `Laser-Platten – erzeugt mit dem Stufenkarten-Generator (Version 75)\n\nMittelpunkt: ${st.lat.toFixed(5)}, ${st.lon.toFixed(5)} · Ausschnitt ${$('side').value} km · Maßstab 1:${Math.round(m.scale).toLocaleString('de-DE')}\nBauart: ${$('l_mode').selectedOptions[0].textContent}\nPlattengröße: ${fmt(m.plateW, 1)} × ${fmt(m.plateH, 1)} mm · Materialstärke ${fmt(L.thickMM)} mm · Kerf-Ausgleich ${fmt(L.kerfMM, 2)} mm (Außenkonturen um die halbe Schnittbreite vergrößert)\n\n` +
    (L.mode === 'gray' ? `Graustufen-Relief:\n  relief_graustufen.png – Weiß = keine Gravur, Schwarz = tiefste Stelle. Auflösung ${fmt(m.px, 3)} mm/Pixel ist in der Datei hinterlegt (Import in Originalgröße).\n  01 ….svg – Außenkontur zum Ausschneiden, gleiche Größe und Lage wie das PNG.\n  Tiefengravur-Parameter vorher mit einer Graustufen-Testkarte auf dem Material ermitteln.\n\n`
    : `Aufbau von unten nach oben (Dateinummer = Reihenfolge, die Nummer ist im Rahmen eingraviert und wird von der nächsten Platte verdeckt):\n${m.plates.map(pl => `  ${pl.name}  –  ${pl.mat}  –  Schnitt ${fmt(pl.stats.cutM)} m, ${pl.stats.parts} Teil(e)`).join('\n')}\n\nLose Teile (Inseln, abgetrennte Straßenstücke) werden an ihrer Stelle aufgeklebt – die Lage zeigt die gestapelte Vorschau${L.guides && L.mode === 'relief' ? ' und die geritzte Passlinie auf der Platte darunter' : ''}.\n${L.tabs ? `Haltestege: lose Teile sind an ${fmt(L.tabMM, 2)} mm breiten Stellen nicht durchgeschnitten und bleiben so im Bogen (kein Wegpusten durch Air Assist). Nach dem Schnitt vorsichtig herausbrechen, Grat mit Schleifpapier glätten.\n` : ''}${L.islandGuide && m.islands ? 'Inseln: ihr Umriss ist auf der Wasser-Basis geritzt – genau darauf kleben.\n' : ''}\n${m.assembly ? `Teile auf Bögen verteilt (${m.plates.length} Bögen à ${L.sheetW} × ${L.sheetH} mm statt ${m.layers.length} Platten). Nummer OHNE Kasten = dieses Teil („Ebene.Teil“, liegt dort, wo die nächste Ebene es verdeckt). Nummer IM KASTEN = Landeplatz: dieses Teil kommt hier drauf (innerhalb der geritzten Kontur). Gipfelteile ohne Abdeckung tragen keine Nummer auf sich – ihre Nummer steht direkt daneben auf dem Restmaterial des Bogens (beim Herauslösen ablesen) und als Landeplatz auf der Ebene darunter. Schrift lesbar = Teil richtig gedreht (Norden oben).\nGestapelt von unten nach oben:\n${m.assembly}\nAusschnitte, in denen kleinere Teile liegen, haben Haltestege – erst nach dem Herauslösen der inneren Teile ausbrechen.\n\n` : ''}${L.breakFrame ? 'Montagerahmen: Karte und Rahmen sind getrennt geschnitten und nur über Haltestege verbunden. Alle Platten über die Pins in den Rahmenecken stapeln und verkleben, danach die Rahmen an den Haltestegen abbrechen – übrig bleibt die rahmenlose Karte.\n' : ''}${L.holes && !L.breakFrame ? 'Passlöcher Ø 3 mm in den Rahmenecken aller Platten außer der obersten: beim Verleimen Holzstifte einstecken (Länge höchstens Gesamthöhe minus oberste Platte), die oberste Platte deckt sie ab.\n' : ''}\n`) +
    (L.simple ? `Zwei Bearbeitungen (in Bambu Suite bzw. LightBurn je Farbe zuweisen):\n  #0000FF  Ritzen / Gravieren als Linie – Nummern, Passlinien, alle Gravuren (Flächen als Umriss)\n  #FF0000  Schneiden – innen liegende Schnitte stehen im Pfad zuerst\n\nReihenfolge: erst Blau, dann Rot.` + (L.matMode !== 'wood' ? r1Card(true) : '') : `Farben = Bearbeitungsarten (in Bambu Suite bzw. LightBurn je Farbe die Bearbeitung und Parameter zuweisen):\n${col.map(([c, t]) => '  ' + c + '  ' + t).join('\n')}\n\nReihenfolge: gravieren → ritzen → innen schneiden → außen schneiden.` + (L.matMode !== 'wood' ? r1Card(false) : '')) + `  Erst eine Platte als Test schneiden und den Kerf prüfen (Teil in eine ausgeschnittene Öffnung stecken).\nAlle Maße in mm, SVG-Einheit mm.\n\nQuellenangabe: quellen-label.svg (zusätzlich lasern oder drucken und auf die Rückseite kleben; Pflicht beim Verkauf, auch auf Verpackung und im Shop).\nDaten: © OpenStreetMap-Mitwirkende (ODbL) · Kartenkacheln: OpenFreeMap © OpenMapTiles · Höhen: Mapzen Terrain Tiles, Copernicus EU-DEM, USGS\n`;
}
const fileSafe = s => s.toLowerCase().replace(/ä/g, 'ae').replace(/ö/g, 'oe').replace(/ü/g, 'ue').replace(/ß/g, 'ss').replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
$('l_zip').onclick = () => busyDo('Packe Laser-Paket …', async () => {
  if (!st.laser) return;
  const m = st.laser, enc = new TextEncoder(), files = [];
  for (const pl of m.plates) files.push([fileSafe(pl.name) + '.svg', enc.encode(pl.svg)]);
  if (m.png) files.push(['relief_graustufen.png', m.png]);
  files.push(['quellen-label.svg', enc.encode(labelSVG())]);
  files.push(['00_vorschau_gestapelt.svg', enc.encode(m.preview)], ['LIESMICH.txt', enc.encode(laserReadme(m))]);
  save(await zip(files), slug() + '_laser.zip');
});

// ---------------------------------------------------------------- Nutzerführung: Modus 3D-Druck / Laser, einklappbare Schritte
function uMode() { return $('umode').value === 'laser' ? 'laser' : 'print'; }
var uxReady = false;   // listeners fire while the module is still initialising
// print-only controls inside shared sections
const PRINT_ONLY = ['printer', 'model', 'tilenote', 'step', 'base', 'detail', 'ontop', 'city', 'citybox', 'citynote', 'snap', 'roadw', 'rc_main', 'rc_mid', 'rc_minor', 'roadh', 'bridge', 'mainsep', 'bmin', 'bgap', 'blone', 'sliver', 'inlay', 'title_dz', 'pin_h'];
const holder = id => { const el = $(id); if (!el) return null; if (el.tagName === 'DIV' || el.tagName === 'P') return el; return el.closest('details') || el.closest('label.row, .chk, p') || el; };
const SECS = [...document.querySelectorAll('aside > section')];
for (const sec of SECS) {
  const h = sec.querySelector('h2'), body = document.createElement('div'); body.className = 'sbody';
  while (h.nextSibling) body.appendChild(h.nextSibling);
  sec.appendChild(body);
  const sum = document.createElement('span'); sum.className = 'ssum'; h.appendChild(sum);
  h.tabIndex = 0; h.setAttribute('role', 'button');
  h.onclick = () => openStep(sec, sec.classList.contains('col'));
  h.onkeydown = e => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); h.click(); } };
  const nx = document.createElement('button'); nx.type = 'button'; nx.className = 'next'; nx.textContent = 'Weiter →';
  nx.onclick = () => { stepDone(sec.id); const v = visSecs(), i = v.indexOf(sec); if (v[i + 1]) openStep(v[i + 1], true, true); };
  body.appendChild(nx);
  sec.classList.add('col');
}
const visSecs = () => SECS.filter(x => !x.hasAttribute('data-hide'));
function openStep(sec, open, scroll) {
  if (open) for (const x of SECS) x.classList.toggle('col', x !== sec); else sec.classList.add('col');
  if (open && scroll) sec.scrollIntoView({ block: 'start', behavior: 'smooth' });
  uxSums();
}
function stepDone(id) { const x = $(id); if (x) x.classList.add('done'); }
function uxRefresh() {
  if (!uxReady) return;
  const m = uMode(), lm = $('l_mode').value;
  for (const x of SECS) {
    let show = x.dataset.m === 'both' || x.dataset.m === m;
    if (x.id === 's2' && m === 'laser') show = lm !== 'city';          // terrain only for relief / grayscale
    if (x.id === 's8' && (m !== 'laser' || lm === 'gray')) show = false;
    x.toggleAttribute('data-hide', !show);
  }
  for (const id of PRINT_ONLY) { const el = holder(id); if (el) el.toggleAttribute('data-hide', m === 'laser'); }
  // step numbers in visible order, the last step has no "Weiter"
  const v = visSecs(); v.forEach((x, i) => { x.querySelector('h2 b').textContent = i + 1; x.querySelector('.next').style.display = i === v.length - 1 ? 'none' : ''; });
  $('modesw').querySelectorAll('button').forEach(b => b.setAttribute('aria-pressed', b.dataset.m === m));
  $('tab').querySelectorAll('button').forEach(b => { b.style.display = b.dataset.v === 'laser' && m === 'print' ? 'none' : ''; if (b.dataset.v === 'view') b.textContent = m === 'laser' ? '3D-Stapel' : '3D-Vorschau'; });
  document.querySelector('header p').textContent = (m === 'laser' ? 'Ort wählen → Platten einstellen → SVG-Paket für Bambu R1 / LightBurn' : 'Ort wählen → Gestaltung → druckfertige Datei für Bambu / Orca') + ' · Version 75';
  uxSums();
}
const optText = id => { const el = $(id); return el && el.selectedOptions && el.selectedOptions[0] ? el.selectedOptions[0].textContent : ''; };
function uxSums() {
  if (!uxReady) return;
  const S = {}, on = id => $(id) && $(id).checked;
  S.s1 = `${($('q').value || '').trim() || (st.lat.toFixed(3) + ', ' + st.lon.toFixed(3))} · ${$('side').value} km` + (st.loaded ? ' · geladen ✓' : '');
  S.s2 = `${$('levels').value} Stufen` + (uMode() === 'print' ? ` · ${$('model').value} mm` : '');
  S.s3 = [['sh_forest', 'Wald'], ['sh_settl', 'Siedlung'], ['sh_water', 'Wasser'], ['sh_road', 'Straßen'], ['sh_rail', 'Bahn']].filter(([i]) => on(i)).map(a => a[1]).join(', ') || 'nichts';
  S.s3b = on('pin_on') ? optText('pin_shape').split(' (')[0] : 'aus';
  S.s3c = (on('title_on') ? ($('title_t').value || 'Titel') : 'kein Titel') + (on('route_on') ? ' · Route' : '');
  S.s4 = typeof palName === 'string' && palName ? palName : '';
  S.s5 = $('x3mf').disabled ? 'noch nicht berechnet' : 'bereit';
  S.s6 = optText('l_mode').split(':')[0] + ' · ' + optText('l_dlevel').split(' (')[0];
  S.s7 = `${$('l_size').value} mm · ${fmt(+$('l_thick').value)} mm ${optText('l_mat').split(' (')[0]}`;
  S.s8 = on('l_tabs') ? `Haltestege ${fmt(+$('l_tab').value, 2)} mm` : 'ohne Haltestege';
  S.s9 = $('l_mode').value === 'gray' ? 'Graustufen' : $('l_style').value === 'none' ? 'keine – nur schneiden' : $('l_style').value === 'clean' ? 'Clean' + (on('l_ctown') ? ' · Ortsumrisse' : '') + (on('l_croad') ? ' · Hauptstraßen' : '') + (on('l_csettl') ? ' · Siedlung graviert' : '') + ($('l_croadf').value !== 'off' ? ' · Straßen graviert' : '') : [['l_bld', 'Gebäude'], ['l_green', 'Grün'], ['l_air', 'Flughafen'], ['l_sport', 'Sport'], ['l_rail', 'Bahn']].filter(([i]) => on(i)).map(a => a[1]).concat($('l_road').value !== 'off' ? ['Straßen'] : []).join(', ') || 'keine';
  S.s10 = st.laser ? (st.laser.layers ? `${st.laser.layers.length} Ebenen, ${st.laser.plates.length} Bögen ✓` : `${st.laser.plates.length} Platten ✓`) : 'noch nicht berechnet';
  for (const x of SECS) { const el = x.querySelector('.ssum'); if (el) el.textContent = x.classList.contains('col') ? (S[x.id] || '') : ''; }
}
function setMode(m) {
  $('umode').value = m; uxRefresh(); saveLast();
  if (m === 'laser') { if (st.loaded && !st.laser) laserCalc(); else if (st.laser) { showLaser3D(st.laser.mesh3d); setTab('laser'); } }
  else { if (st.built) { showModel(st.built); setTab('view'); } else { clearMeshes(); if (st.loaded) rebuild(); } }
}
$('modesw').querySelectorAll('button').forEach(b => b.onclick = () => setMode(b.dataset.m));
$('umode').addEventListener('change', uxRefresh);
document.querySelector('aside').addEventListener('input', () => uxSums());
document.querySelector('aside').addEventListener('change', () => uxSums());
uxReady = true; uxRefresh(); openStep($('s1'), true);
pinUI(); tileNote(); drawPals(); drawMap(); laserUI(); status('Ort wählen und „Daten laden“ drücken');
