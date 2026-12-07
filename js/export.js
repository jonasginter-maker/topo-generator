// Export: STL, 3MF (mehrteiliges Objekt mit Farben), SVG-Ebenen, ZIP
const enc = new TextEncoder();

export function stl(mesh, name = 'teil') {
  const n = mesh.idx.length / 3, buf = new ArrayBuffer(84 + n * 50), dv = new DataView(buf);
  const hdr = enc.encode(('topo-generator ' + name).slice(0, 79)); new Uint8Array(buf, 0, hdr.length).set(hdr);
  dv.setUint32(80, n, true);
  const P = mesh.pos, I = mesh.idx;
  for (let t = 0, o = 84; t < n; t++, o += 50) {
    const a = I[t * 3] * 3, b = I[t * 3 + 1] * 3, c = I[t * 3 + 2] * 3;
    const ux = P[b] - P[a], uy = P[b + 1] - P[a + 1], uz = P[b + 2] - P[a + 2];
    const vx = P[c] - P[a], vy = P[c + 1] - P[a + 1], vz = P[c + 2] - P[a + 2];
    let nx = uy * vz - uz * vy, ny = uz * vx - ux * vz, nz = ux * vy - uy * vx; const l = Math.hypot(nx, ny, nz) || 1;
    dv.setFloat32(o, nx / l, true); dv.setFloat32(o + 4, ny / l, true); dv.setFloat32(o + 8, nz / l, true);
    for (const [k, v] of [[12, a], [24, b], [36, c]]) { dv.setFloat32(o + k, P[v], true); dv.setFloat32(o + k + 4, P[v + 1], true); dv.setFloat32(o + k + 8, P[v + 2], true); }
  }
  return new Uint8Array(buf);
}

export function mergeMeshes(list) {
  let np = 0, ni = 0; for (const m of list) { np += m.pos.length; ni += m.idx.length; }
  const pos = new Float32Array(np), idx = new Uint32Array(ni); let po = 0, io = 0;
  for (const m of list) { pos.set(m.pos, po); for (let k = 0; k < m.idx.length; k++) idx[io + k] = m.idx[k] + po / 3; po += m.pos.length; io += m.idx.length; }
  return { pos, idx };
}

// 3MF core: one build item = object made of components (one per colour group); colours as basematerials
export function threeMF(groups) {
  const chunks = [];
  const w = s => chunks.push(enc.encode(s));
  w('<?xml version="1.0" encoding="UTF-8"?>\n<model unit="millimeter" xml:lang="de-DE" xmlns="http://schemas.microsoft.com/3dmanufacturing/core/2015/02">\n');
  w('<metadata name="Title">Topo-Generator Stufenkarte</metadata>\n<metadata name="Application">Topo-Generator</metadata>\n<resources>\n');
  groups.forEach((g, gi) => {
    const id = gi + 2, P = g.mesh.pos, I = g.mesh.idx;
    w(`<object id="${id}" type="model" name="${esc(g.name)}"><mesh><vertices>\n`);
    let s = '';
    for (let v = 0; v < P.length; v += 3) { s += `<vertex x="${f(P[v])}" y="${f(P[v + 1])}" z="${f(P[v + 2])}"/>\n`; if (s.length > 1 << 20) { w(s); s = ''; } }
    w(s); s = ''; w('</vertices><triangles>\n');
    for (let t = 0; t < I.length; t += 3) { s += `<triangle v1="${I[t]}" v2="${I[t + 1]}" v3="${I[t + 2]}"/>\n`; if (s.length > 1 << 20) { w(s); s = ''; } }
    w(s); w('</triangles></mesh></object>\n');
  });
  const top = groups.length + 2;
  w(`<object id="${top}" type="model" name="Stufenkarte"><components>\n`);
  groups.forEach((g, gi) => w(`<component objectid="${gi + 2}"/>\n`));
  w(`</components></object>\n</resources>\n<build><item objectid="${top}"/></build>\n</model>\n`);
  const model = concat(chunks);
  return zip([
    ['[Content_Types].xml', enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="model" ContentType="application/vnd.ms-package.3dmanufacturing-3dmodel+xml"/></Types>')],
    ['_rels/.rels', enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Target="/3D/3dmodel.model" Id="rel0" Type="http://schemas.microsoft.com/3dmanufacturing/2013/01/3dmodel"/></Relationships>')],
    ['3D/3dmodel.model', model],
    // Bambu Studio / Orca: one object, one part per colour, part -> filament slot (AMS)
    ['Metadata/model_settings.config', enc.encode('<?xml version="1.0" encoding="UTF-8"?>\n<config>\n' +
      `  <object id="${top}">\n    <metadata key="name" value="Stufenkarte"/>\n    <metadata key="extruder" value="1"/>\n` +
      groups.map((g, gi) => `    <part id="${gi + 2}" subtype="normal_part">\n      <metadata key="name" value="${esc(g.name)}"/>\n      <metadata key="extruder" value="${g.slot}"/>\n    </part>\n`).join('') +
      '  </object>\n</config>\n')]]);
}
const f = v => (Math.round(v * 1000) / 1000).toString();
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
function concat(chunks) { let n = 0; for (const c of chunks) n += c.length; const o = new Uint8Array(n); let p = 0; for (const c of chunks) { o.set(c, p); p += c.length; } return o; }

// ---------------------------------------------------------------- SVG: trace binary masks into pixel-edge polygons
export function traceMask(m, W, H, px) {
  // directed boundary edges with the filled cell on the left (y down image coords)
  const next = new Map(); const K = (x, y) => y * (W + 1) + x;
  const add = (x0, y0, x1, y1) => { const k = K(x0, y0); (next.get(k) || next.set(k, []).get(k)).push(K(x1, y1)); };
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (!m[r * W + c]) continue;
    if (r === 0 || !m[(r - 1) * W + c]) add(c + 1, r, c, r);
    if (r === H - 1 || !m[(r + 1) * W + c]) add(c, r + 1, c + 1, r + 1);
    if (c === 0 || !m[r * W + c - 1]) add(c, r, c, r + 1);
    if (c === W - 1 || !m[r * W + c + 1]) add(c + 1, r + 1, c + 1, r);
  }
  let d = '';
  for (const [start] of next) {
    while (next.get(start) && next.get(start).length) {
      const pts = []; let k = start;
      do { const l = next.get(k); const n = l.pop(); if (!l.length) next.delete(k); pts.push(k); k = n; } while (k !== start && next.get(k));
      // drop collinear points
      const xy = pts.map(k => [k % (W + 1), Math.floor(k / (W + 1))]);
      const keep = xy.filter((p, i) => { const a = xy[(i - 1 + xy.length) % xy.length], b = xy[(i + 1) % xy.length]; return !((a[0] === p[0] && p[0] === b[0]) || (a[1] === p[1] && p[1] === b[1])); });
      if (keep.length > 2) d += 'M' + keep.map(p => (p[0] * px).toFixed(2) + ',' + (p[1] * px).toFixed(2)).join('L') + 'Z';
    }
  }
  return d;
}

// ---------------------------------------------------------------- ZIP (deflate via CompressionStream, else store)
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(d) { let c = 0xFFFFFFFF; for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
async function deflate(d) {
  if (typeof CompressionStream === 'undefined') return null;
  try { const s = new Blob([d]).stream().pipeThrough(new CompressionStream('deflate-raw')); return new Uint8Array(await new Response(s).arrayBuffer()); } catch { return null; }
}
export async function zip(files) {
  const parts = [], central = []; let off = 0;
  for (const [name, data] of files) {
    const nb = enc.encode(name), crc = crc32(data), comp = await deflate(data), useC = comp && comp.length < data.length;
    const body = useC ? comp : data;
    const h = new DataView(new ArrayBuffer(30));
    h.setUint32(0, 0x04034b50, true); h.setUint16(4, 20, true); h.setUint16(6, 0x0800, true); h.setUint16(8, useC ? 8 : 0, true);
    h.setUint32(14, crc, true); h.setUint32(18, body.length, true); h.setUint32(22, data.length, true); h.setUint16(26, nb.length, true);
    parts.push(new Uint8Array(h.buffer), nb, body);
    const c = new DataView(new ArrayBuffer(46));
    c.setUint32(0, 0x02014b50, true); c.setUint16(4, 20, true); c.setUint16(6, 20, true); c.setUint16(8, 0x0800, true); c.setUint16(10, useC ? 8 : 0, true);
    c.setUint32(16, crc, true); c.setUint32(20, body.length, true); c.setUint32(24, data.length, true); c.setUint16(28, nb.length, true); c.setUint32(42, off, true);
    central.push(new Uint8Array(c.buffer), nb);
    off += 30 + nb.length + body.length;
  }
  let cl = 0; for (const c of central) cl += c.length;
  const e = new DataView(new ArrayBuffer(22));
  e.setUint32(0, 0x06054b50, true); e.setUint16(8, files.length, true); e.setUint16(10, files.length, true); e.setUint32(12, cl, true); e.setUint32(16, off, true);
  return new Blob([...parts, ...central, new Uint8Array(e.buffer)], { type: 'application/zip' });
}
