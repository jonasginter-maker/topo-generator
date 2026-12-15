// Laser-Kern: Masken -> glatte Vektorkonturen (Abstandsfeld + Marching Squares), Kerf-Ausgleich,
// Morphologie über Abstandsfelder, SVG-Platten mit Farbkonvention, PNG mit DPI.
// Raster: W x H Zellen, Zeile 0 = Norden, i = r*W + c, Zellmittelpunkt bei (c+0.5, r+0.5).

const INF = 1e20;

// ---------------------------------------------------------------- Euklidische Distanz (Felzenszwalb & Huttenlocher)
function edt1d(f, n, d, v, z) {
  let k = 0; v[0] = 0; z[0] = -INF; z[1] = INF;
  for (let q = 1; q < n; q++) {
    let s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) { k--; s = ((f[q] + q * q) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]); }
    k++; v[k] = q; z[k] = s; z[k + 1] = INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) { while (z[k + 1] < q) k++; const t = q - v[k]; d[q] = t * t + f[v[k]]; }
}
// squared distance (in cells) from every cell to the nearest cell with m[i] === want; outside the grid counts as "not want"
export function edtSq(m, W, H, want = 1) {
  const N = W * H, D = new Float32Array(N), n = Math.max(W, H);
  const f = new Float64Array(n), d = new Float64Array(n), v = new Int32Array(n), z = new Float64Array(n + 1);
  for (let c = 0; c < W; c++) {
    for (let r = 0; r < H; r++) f[r] = (m[r * W + c] ? 1 : 0) === want ? 0 : INF;
    edt1d(f, H, d, v, z);
    for (let r = 0; r < H; r++) D[r * W + c] = d[r];
  }
  for (let r = 0; r < H; r++) {
    const o = r * W;
    for (let c = 0; c < W; c++) f[c] = D[o + c];
    edt1d(f, W, d, v, z);
    for (let c = 0; c < W; c++) D[o + c] = d[c];
  }
  return D;
}
// signed distance in cells, negative inside, zero on the cell boundary between inside and outside
export function sdf(m, W, H) {
  const N = W * H, a = edtSq(m, W, H, 1), b = edtSq(m, W, H, 0), o = new Float32Array(N);
  let anyIn = false, anyOut = false;
  for (let i = 0; i < N; i++) if (m[i]) anyIn = true; else anyOut = true;
  for (let i = 0; i < N; i++) {
    if (m[i]) o[i] = anyOut ? 0.5 - Math.sqrt(b[i]) : -1e6;
    else o[i] = anyIn ? Math.sqrt(a[i]) - 0.5 : 1e6;
  }
  return o;
}
// morphology with round structuring elements of radius r (cells)
export function dilateR(m, W, H, r) {
  if (r <= 0) return m;
  const d = edtSq(m, W, H, 1), o = new Uint8Array(W * H), rr = r * r;
  for (let i = 0; i < o.length; i++) o[i] = d[i] <= rr ? 1 : 0;
  return o;
}
export function erodeR(m, W, H, r) {
  if (r <= 0) return m;
  const d = edtSq(m, W, H, 0), o = new Uint8Array(W * H), rr = r * r;
  for (let i = 0; i < o.length; i++) o[i] = m[i] && d[i] > rr ? 1 : 0;
  return o;
}
export const openR = (m, W, H, r) => r <= 0 ? m : dilateR(erodeR(m, W, H, r), W, H, r);
export const closeR = (m, W, H, r) => r <= 0 ? m : erodeR(dilateR(m, W, H, r), W, H, r);

// box blur (3 passes ~ gauss) for float fields
function blur(src, W, H, rad) {
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H), n = 2 * rad + 1;
  for (let r = 0; r < H; r++) {
    let s = 0; const o = r * W;
    for (let k = -rad; k <= rad; k++) s += src[o + Math.min(W - 1, Math.max(0, k))];
    for (let c = 0; c < W; c++) { tmp[o + c] = s / n; s += src[o + Math.min(W - 1, c + rad + 1)] - src[o + Math.max(0, c - rad)]; }
  }
  for (let c = 0; c < W; c++) {
    let s = 0;
    for (let k = -rad; k <= rad; k++) s += tmp[Math.min(H - 1, Math.max(0, k)) * W + c];
    for (let r = 0; r < H; r++) { out[r * W + c] = s / n; s += tmp[Math.min(H - 1, r + rad + 1) * W + c] - tmp[Math.max(0, r - rad) * W + c]; }
  }
  return out;
}
export function smoothField(f, W, H, passes = 1) { let a = f; for (let p = 0; p < passes; p++) a = blur(a, W, H, 1); return a; }

// connected components (4-neighbourhood): label per cell, size and whether the component touches seed[]
export function components(m, W, H, seed = null) {
  const lab = new Int32Array(W * H).fill(-1), stack = new Int32Array(W * H), size = [], touch = [];
  let n = 0;
  for (let s = 0; s < W * H; s++) {
    if (!m[s] || lab[s] >= 0) continue;
    let top = 0, cnt = 0, t = false; stack[top++] = s; lab[s] = n;
    while (top) {
      const i = stack[--top], r = (i / W) | 0, c = i - r * W; cnt++; if (seed && seed[i]) t = true;
      if (c > 0 && m[i - 1] && lab[i - 1] < 0) { lab[i - 1] = n; stack[top++] = i - 1; }
      if (c < W - 1 && m[i + 1] && lab[i + 1] < 0) { lab[i + 1] = n; stack[top++] = i + 1; }
      if (r > 0 && m[i - W] && lab[i - W] < 0) { lab[i - W] = n; stack[top++] = i - W; }
      if (r < H - 1 && m[i + W] && lab[i + W] < 0) { lab[i + W] = n; stack[top++] = i + W; }
    }
    size.push(cnt); touch.push(t); n++;
  }
  return { lab, n, size, touch };
}

// ---------------------------------------------------------------- Marching Squares
// field F at cell centres; inside where F < iso. Returns closed rings in mm: [{p: Float64Array [x,y,...], area}]
// area > 0: outer boundary of a solid piece, area < 0: hole. ox/oy: offset in cells, px: mm per cell.
export function contours(F, W, H, iso, px, ox = 0, oy = 0) {
  const NX = W + 2, NY = H + 2;          // corners incl. a padding ring that is always outside
  const val = (i, j) => (i < 0 || j < 0 || i >= W || j >= H) ? INF : F[j * W + i] - iso;
  const HOFF = 0, VOFF = NX * NY;
  const pts = new Map(), next = new Map();
  // edge ids: horizontal edge from corner (i,j) to (i+1,j); vertical from (i,j) to (i,j+1); corners i in -1..W
  const hId = (i, j) => HOFF + (j + 1) * NX + (i + 1), vId = (i, j) => VOFF + (j + 1) * NX + (i + 1);
  const point = (id, ax, ay, va, bx, by, vb) => {
    if (pts.has(id)) return;
    let t = va / (va - vb); if (!(t >= 0 && t <= 1)) t = 0.5;
    pts.set(id, [(ox + ax + 0.5 + (bx - ax) * t) * px, (oy + ay + 0.5 + (by - ay) * t) * px]);
  };
  const seg = (a, b) => { next.set(a, b); };
  for (let j = -1; j < H; j++) {
    for (let i = -1; i < W; i++) {
      const tl = val(i, j), tr = val(i + 1, j), br = val(i + 1, j + 1), bl = val(i, j + 1);
      const code = (tl < 0 ? 8 : 0) | (tr < 0 ? 4 : 0) | (br < 0 ? 2 : 0) | (bl < 0 ? 1 : 0);
      if (code === 0 || code === 15) continue;
      // edges: 0 top (tl-tr), 1 right (tr-br), 2 bottom (bl-br), 3 left (tl-bl)
      const E = [hId(i, j), vId(i + 1, j), hId(i, j + 1), vId(i, j)];
      const mk = e => {
        if (e === 0) point(E[0], i, j, tl, i + 1, j, tr);
        else if (e === 1) point(E[1], i + 1, j, tr, i + 1, j + 1, br);
        else if (e === 2) point(E[2], i, j + 1, bl, i + 1, j + 1, br);
        else point(E[3], i, j, tl, i, j + 1, bl);
        return E[e];
      };
      // segments oriented so that the inside lies to the right when walking in y-down coordinates
      // (= counter-clockwise outer rings in y-up mm space after flipping, sign handled by area later)
      switch (code) {
        case 1: seg(mk(3), mk(2)); break;
        case 2: seg(mk(2), mk(1)); break;
        case 3: seg(mk(3), mk(1)); break;
        case 4: seg(mk(1), mk(0)); break;
        case 6: seg(mk(2), mk(0)); break;
        case 7: seg(mk(3), mk(0)); break;
        case 8: seg(mk(0), mk(3)); break;
        case 9: seg(mk(0), mk(2)); break;
        case 11: seg(mk(0), mk(1)); break;
        case 12: seg(mk(1), mk(3)); break;
        case 13: seg(mk(1), mk(2)); break;
        case 14: seg(mk(2), mk(3)); break;
        case 5: { // tr & bl inside
          const c = (tl + tr + br + bl) / 4;
          if (c < 0) { seg(mk(3), mk(0)); seg(mk(1), mk(2)); } else { seg(mk(1), mk(0)); seg(mk(3), mk(2)); }
          break;
        }
        case 10: { // tl & br inside
          const c = (tl + tr + br + bl) / 4;
          if (c < 0) { seg(mk(0), mk(1)); seg(mk(2), mk(3)); } else { seg(mk(0), mk(3)); seg(mk(2), mk(1)); }
          break;
        }
      }
    }
  }
  const rings = [];
  for (const start of next.keys()) {
    if (!next.has(start)) continue;
    const a = []; let k = start, guard = 0;
    while (next.has(k) && guard++ < 1e8) { const p = pts.get(k); a.push(p[0], p[1]); const n = next.get(k); next.delete(k); k = n; if (k === start) break; }
    if (a.length >= 6) rings.push(a);
  }
  return rings.map(a => ({ p: a, area: ringArea(a) }));
}
export function ringArea(a) { let s = 0; const n = a.length; for (let i = 0; i < n; i += 2) { const j = (i + 2) % n; s += a[i] * a[j + 1] - a[j] * a[i + 1]; } return s / 2; }
export function ringLength(a) { let s = 0; const n = a.length; for (let i = 0; i < n; i += 2) { const j = (i + 2) % n; s += Math.hypot(a[j] - a[i], a[j + 1] - a[i + 1]); } return s; }

// Douglas-Peucker for closed rings (tolerance in mm)
export function simplifyRing(a, tol) {
  const n = a.length / 2; if (n < 8 || tol <= 0) return a;
  // split at the point farthest from point 0
  let far = 0, fd = -1; for (let i = 1; i < n; i++) { const d = (a[2 * i] - a[0]) ** 2 + (a[2 * i + 1] - a[1]) ** 2; if (d > fd) { fd = d; far = i; } }
  const keep = new Uint8Array(n + 1); keep[0] = keep[far] = keep[n] = 1;
  const X = i => a[2 * (i % n)], Y = i => a[2 * (i % n) + 1], t2 = tol * tol;
  const st = [[0, far], [far, n]];
  while (st.length) {
    const [s, e] = st.pop(); if (e - s < 2) continue;
    const ax = X(s), ay = Y(s), dx = X(e) - ax, dy = Y(e) - ay, L = dx * dx + dy * dy;
    let bi = -1, bd = t2;
    for (let i = s + 1; i < e; i++) {
      let px = X(i) - ax, py = Y(i) - ay, d;
      if (L > 0) { const t = Math.max(0, Math.min(1, (px * dx + py * dy) / L)); d = (px - t * dx) ** 2 + (py - t * dy) ** 2; } else d = px * px + py * py;
      if (d > bd) { bd = d; bi = i; }
    }
    if (bi >= 0) { keep[bi] = 1; st.push([s, bi], [bi, e]); }
  }
  const o = []; for (let i = 0; i < n; i++) if (keep[i]) o.push(a[2 * i], a[2 * i + 1]);
  return o.length >= 6 ? o : a;
}

// mask -> rings. grow: offset in mm (kerf/2 > 0 grows the solid), minArea: drop rings smaller than this (mm²)
export function maskRings(m, W, H, px, o = {}) {
  // bounding box of the set cells: sparse masks (upper relief levels, small features) only cost their own area
  let r0 = H, r1 = -1, c0 = W, c1 = -1;
  for (let r = 0; r < H; r++) { const o0 = r * W; let a = -1, b = -1; for (let c = 0; c < W; c++) if (m[o0 + c]) { if (a < 0) a = c; b = c; } if (a >= 0) { if (r < r0) r0 = r; r1 = r; if (a < c0) c0 = a; if (b > c1) c1 = b; } }
  if (r1 < 0) return [];
  const bw = c1 - c0 + 1, bh = r1 - r0 + 1;
  // margin so that a grown contour never reaches the grid border (the padding ring there is "far outside")
  const M = Math.ceil(Math.max(0, o.grow || 0) / px) + 3, W2 = bw + 2 * M, H2 = bh + 2 * M, e = new Uint8Array(W2 * H2);
  for (let r = 0; r < bh; r++) e.set(m.subarray((r + r0) * W + c0, (r + r0) * W + c0 + bw), (r + M) * W2 + M);
  let F = sdf(e, W2, H2);
  if (o.smooth !== 0) F = smoothField(F, W2, H2, o.smooth || 1);
  const rings = contours(F, W2, H2, (o.grow || 0) / px, px, (o.ox || 0) + c0 - M, (o.oy || 0) + r0 - M);
  const tol = o.tol ?? 0.03, min = o.minArea ?? 0;
  const out = [];
  for (const r of rings) { if (Math.abs(r.area) < min) continue; const p = simplifyRing(r.p, tol); out.push({ p, area: ringArea(p) }); }
  return out;
}

export function ringsToPath(rings) {
  let s = '';
  for (const r of rings) { const a = r.p; s += 'M' + a[0].toFixed(2) + ' ' + a[1].toFixed(2); for (let i = 2; i < a.length; i += 2) s += 'L' + a[i].toFixed(2) + ' ' + a[i + 1].toFixed(2); s += 'Z'; }
  return s;
}
export function linesToPath(lines) {
  let s = '';
  for (const a of lines) { if (a.length < 4) continue; s += 'M' + a[0].toFixed(2) + ' ' + a[1].toFixed(2); for (let i = 2; i < a.length; i += 2) s += 'L' + a[i].toFixed(2) + ' ' + a[i + 1].toFixed(2); }
  return s;
}
export function linesLength(lines) { let s = 0; for (const a of lines) for (let i = 2; i < a.length; i += 2) s += Math.hypot(a[i] - a[i - 2], a[i + 1] - a[i - 1]); return s; }

// holding tabs (microjoints): a closed ring becomes n open pieces with gaps of gap mm, evenly spaced
export function tabRing(a, n, gap) {
  const m = a.length / 2, d = new Float64Array(m + 1);
  for (let i = 1; i <= m; i++) { const j = i % m; d[i] = d[i - 1] + Math.hypot(a[2 * j] - a[2 * i - 2], a[2 * j + 1] - a[2 * i - 1]); }
  const P = d[m]; if (n < 1 || gap <= 0 || P < n * gap * 4) return [[...a, a[0], a[1]]];
  const at = t => { t = ((t % P) + P) % P; let lo = 0, hi = m; while (hi - lo > 1) { const md = (lo + hi) >> 1; if (d[md] <= t) lo = md; else hi = md; }
    const f = (t - d[lo]) / Math.max(1e-12, d[lo + 1] - d[lo]), j = (lo + 1) % m; return [a[2 * lo] + (a[2 * j] - a[2 * lo]) * f, a[2 * lo + 1] + (a[2 * j + 1] - a[2 * lo + 1]) * f]; };
  const out = [], step = P / n;
  for (let k = 0; k < n; k++) {
    const t0 = k * step + gap / 2, t1 = (k + 1) * step - gap / 2, o = [...at(t0)];
    // vertices strictly between t0 and t1 (walk up to two laps for the wrap-around)
    for (let i = 0; i < 2 * m; i++) { const t = d[i % m] + (i >= m ? P : 0); if (t > t0 && t < t1) o.push(a[2 * (i % m)], a[2 * (i % m) + 1]); }
    o.push(...at(t1)); out.push(o);
  }
  return out;
}

// holding tabs at given sites (points in mm): every site closer than maxD to the ring interrupts it there.
// Returns null when no site is near the ring.
export function tabRingAt(a, sites, maxD, gap) {
  const m = a.length / 2, d = new Float64Array(m + 1);
  for (let i = 1; i <= m; i++) { const j = i % m; d[i] = d[i - 1] + Math.hypot(a[2 * j] - a[2 * i - 2], a[2 * j + 1] - a[2 * i - 1]); }
  const P = d[m], ts = [];
  for (const [sx, sy] of sites) { let bi = -1, bd = maxD * maxD;
    for (let i = 0; i < m; i++) { const dd = (a[2 * i] - sx) ** 2 + (a[2 * i + 1] - sy) ** 2; if (dd < bd) { bd = dd; bi = i; } }
    if (bi >= 0) ts.push(d[bi]); }
  if (!ts.length) return null;
  ts.sort((x, y) => x - y);
  const at = t => { t = ((t % P) + P) % P; let lo = 0, hi = m; while (hi - lo > 1) { const md = (lo + hi) >> 1; if (d[md] <= t) lo = md; else hi = md; }
    const f = (t - d[lo]) / Math.max(1e-12, d[lo + 1] - d[lo]), j = (lo + 1) % m; return [a[2 * lo] + (a[2 * j] - a[2 * lo]) * f, a[2 * lo + 1] + (a[2 * j + 1] - a[2 * lo + 1]) * f]; };
  const out = [];
  for (let k = 0; k < ts.length; k++) {
    const t0 = ts[k] + gap / 2, t1 = (k + 1 < ts.length ? ts[k + 1] : ts[0] + P) - gap / 2; if (t1 <= t0) continue;
    const o = [...at(t0)];
    for (let i = 0; i < 2 * m; i++) { const t = d[i % m] + (i >= m ? P : 0); if (t > t0 && t < t1) o.push(a[2 * (i % m)], a[2 * (i % m) + 1]); }
    o.push(...at(t1)); out.push(o);
  }
  return out;
}

// clip a polyline (mm) to a rectangle; returns pieces
export function clipLine(a, x0, y0, x1, y1) {
  const out = []; let cur = null;
  const inside = (x, y) => x >= x0 && x <= x1 && y >= y0 && y <= y1;
  for (let i = 2; i < a.length; i += 2) {
    let ax = a[i - 2], ay = a[i - 1], bx = a[i], by = a[i + 1];
    // Liang-Barsky
    let t0 = 0, t1 = 1; const dx = bx - ax, dy = by - ay; let ok = true;
    for (const [p, q] of [[-dx, ax - x0], [dx, x1 - ax], [-dy, ay - y0], [dy, y1 - ay]]) {
      if (p === 0) { if (q < 0) { ok = false; break; } }
      else { const r = q / p; if (p < 0) { if (r > t1) { ok = false; break; } if (r > t0) t0 = r; } else { if (r < t0) { ok = false; break; } if (r < t1) t1 = r; } }
    }
    if (!ok) { if (cur) { out.push(cur); cur = null; } continue; }
    const cx = ax + dx * t0, cy = ay + dy * t0, ex = ax + dx * t1, ey = ay + dy * t1;
    if (!cur || t0 > 0) { if (cur) out.push(cur); cur = [cx, cy]; }
    cur.push(ex, ey);
    if (t1 < 1) { out.push(cur); cur = null; }
  }
  if (cur && cur.length >= 4) out.push(cur);
  return out.filter(l => l.length >= 4);
}

// ---------------------------------------------------------------- SVG
// colour convention (Bambu Suite / LightBurn: one colour = one process)
export const LCOL = {
  cut: { c: '#FF0000', name: 'Schnitt außen (Teil ausschneiden)' },
  hole: { c: '#8000FF', name: 'Schnitt innen (Löcher, Wasser) – zuerst' },
  score: { c: '#FF00FF', name: 'Linie ritzen (Passlinien, Bahn, Route)' },
  bld: { c: '#000000', name: 'Gravur Fläche: Gebäude' },
  road: { c: '#0000FF', name: 'Gravur Fläche: Straßen' },
  roadline: { c: '#0080FF', name: 'Linie ritzen: Straßen (Mittellinie)' },
  green: { c: '#00A000', name: 'Gravur Fläche: Grün (Wald, Parks)' },
  greenline: { c: '#00C060', name: 'Linie ritzen: Wald & Parks (Schraffur)' },
  runway: { c: '#606060', name: 'Gravur Fläche: Start- und Landebahnen' },
  apron: { c: '#A05000', name: 'Gravur Fläche: Vorfeld & Rollwege (leicht)' },
  sportline: { c: '#C080FF', name: 'Linie ritzen: Sportplätze & Stadien' },
  townline: { c: '#FF60A0', name: 'Linie ritzen: Ortsumrisse (Clean-Stil)' },
  settl: { c: '#806040', name: 'Gravur Fläche: Siedlungsfläche (leicht, Clean-Stil)' },
  streetline: { c: '#FFB000', name: 'Linie ritzen: Fahrbahn-Mittellinie (Straßenplatte)' },
  streetedge: { c: '#808000', name: 'Linie ritzen: Straßen-Randkontur (Straßenplatte)' },
  water: { c: '#00B0F0', name: 'Gravur Fläche: Wasser' },
  text: { c: '#FF8000', name: 'Gravur Fläche: Schrift' },
  pin: { c: '#C00060', name: 'Gravur Fläche: Pin' },
};
const esc = s => String(s).replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&apos;' }[c]));
// plate: {name, w, h, cut: rings, fills: {key: rings}, lines: {key: polylines}}
export function plateSVG(pl) {
  const W = pl.w.toFixed(2), H = pl.h.toFixed(2);
  let s = `<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" xmlns:inkscape="http://www.inkscape.org/namespaces/inkscape" width="${W}mm" height="${H}mm" viewBox="0 0 ${W} ${H}">\n<title>${esc(pl.name)}</title>\n`;
  const g = (key, body) => `<g id="${key}" inkscape:groupmode="layer" inkscape:label="${esc(LCOL[key].name)}">${body}</g>\n`;
  if (pl.simple) {
    // two processes only: everything that is not cut through becomes one engraved line (fills as their outline), all cuts one colour
    // with the inner cuts first in the path, so a piece is never loose before its holes are cut
    let eng = '';
    for (const rings of Object.values(pl.fills)) if (rings.length) eng += ringsToPath(rings);
    for (const ls of Object.values(pl.lines)) if (ls.length) eng += linesToPath(ls);
    if (eng) s += `<g id="ritzen" inkscape:groupmode="layer" inkscape:label="Ritzen / Gravieren (Linie)"><path fill="none" stroke="#0000FF" stroke-width="0.1" d="${eng}"/></g>\n`;
    const holes = pl.cut.filter(r => r.area < 0), outer = pl.cut.filter(r => r.area >= 0);
    const cut = ringsToPath(holes) + linesToPath(pl.holeOpen || []) + ringsToPath(outer) + linesToPath(pl.cutOpen || []);
    if (cut) s += `<g id="schneiden" inkscape:groupmode="layer" inkscape:label="Schneiden (innen zuerst)"><path fill="none" stroke="#FF0000" stroke-width="0.1" d="${cut}"/></g>\n`;
    return s + '</svg>\n';
  }
  for (const [k, rings] of Object.entries(pl.fills)) if (rings.length) s += g(k, `<path fill="${LCOL[k].c}" fill-rule="evenodd" stroke="none" d="${ringsToPath(rings)}"/>`);
  for (const [k, ls] of Object.entries(pl.lines)) if (ls.length) s += g(k, `<path fill="none" stroke="${LCOL[k].c}" stroke-width="0.1" d="${linesToPath(ls)}"/>`);
  const holes = pl.cut.filter(r => r.area < 0), outer = pl.cut.filter(r => r.area >= 0);
  const hopen = pl.holeOpen || [];
  if (holes.length || hopen.length) s += g('hole', `<path fill="none" stroke="${LCOL.hole.c}" stroke-width="0.1" d="${ringsToPath(holes)}${linesToPath(hopen)}"/>`);
  const open = pl.cutOpen || [];
  if (outer.length || open.length) s += g('cut', `<path fill="none" stroke="${LCOL.cut.c}" stroke-width="0.1" d="${ringsToPath(outer)}${linesToPath(open)}"/>`);
  return s + '</svg>\n';
}

// ---------------------------------------------------------------- PNG with pHYs (DPI), so laser software imports it at the right size
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(d) { let c = 0xFFFFFFFF; for (let i = 0; i < d.length; i++) c = CRC[(c ^ d[i]) & 255] ^ (c >>> 8); return (c ^ 0xFFFFFFFF) >>> 0; }
export function pngWithDPI(png, mmPerPx) {
  const ppm = Math.round(1000 / mmPerPx);            // pixels per metre
  const chunk = new Uint8Array(21), dv = new DataView(chunk.buffer);
  dv.setUint32(0, 9); chunk.set([0x70, 0x48, 0x59, 0x73], 4); dv.setUint32(8, ppm); dv.setUint32(12, ppm); chunk[16] = 1;
  dv.setUint32(17, crc32(chunk.subarray(4, 17)));
  // an encoder may already write pHYs: then leave the file alone
  for (let i = 8; i + 8 <= png.length;) { const len = (png[i] << 24 | png[i + 1] << 16 | png[i + 2] << 8 | png[i + 3]) >>> 0, t = String.fromCharCode(png[i + 4], png[i + 5], png[i + 6], png[i + 7]); if (t === 'pHYs') return png; if (t === 'IDAT' || t === 'IEND') break; i += 12 + len; }
  // insert after IHDR (8 byte signature + 25 byte IHDR chunk)
  const at = 33, o = new Uint8Array(png.length + 21);
  o.set(png.subarray(0, at)); o.set(chunk, at); o.set(png.subarray(at), at + 21);
  return o;
}
