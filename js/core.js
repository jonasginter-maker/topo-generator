// Topo-Generator – Rechenkern (Raster, Stufen, Kartenteile, wasserdichte Netze)
// Grid convention: W x H cells, row 0 = north, index i = r*W + c.

// ---------------------------------------------------------------- raster helpers
export function boxBlur(src, W, H, rad) {
  if (rad < 1) return Float32Array.from(src);
  const tmp = new Float32Array(W * H), out = new Float32Array(W * H), n = 2 * rad + 1;
  for (let r = 0; r < H; r++) {
    let s = 0; const o = r * W;
    for (let k = -rad; k <= rad; k++) s += src[o + Math.min(W - 1, Math.max(0, k))];
    for (let c = 0; c < W; c++) {
      tmp[o + c] = s / n;
      s += src[o + Math.min(W - 1, c + rad + 1)] - src[o + Math.max(0, c - rad)];
    }
  }
  for (let c = 0; c < W; c++) {
    let s = 0;
    for (let k = -rad; k <= rad; k++) s += tmp[Math.min(H - 1, Math.max(0, k)) * W + c];
    for (let r = 0; r < H; r++) {
      out[r * W + c] = s / n;
      s += tmp[Math.min(H - 1, r + rad + 1) * W + c] - tmp[Math.max(0, r - rad) * W + c];
    }
  }
  return out;
}
// ~Gaussian via 3 box passes
export function gauss(src, W, H, sigma) {
  if (sigma < 0.5) return Float32Array.from(src);
  const rad = Math.max(1, Math.round(Math.sqrt(12 * sigma * sigma / 3 + 1) / 2));
  let a = boxBlur(src, W, H, rad); a = boxBlur(a, W, H, rad); return boxBlur(a, W, H, rad);
}

// binary morphology (8-neighbourhood), optional "same" grid: only cells with equal same[] count as neighbours
export function erode(m, W, H, it = 1, same = null) {
  let a = m;
  for (let t = 0; t < it; t++) {
    const b = new Uint8Array(W * H);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c; if (!a[i]) continue;
      let ok = 1;
      for (let dr = -1; dr <= 1 && ok; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (!a[j] || (same && same[j] !== same[i])) { ok = 0; break; }
      }
      b[i] = ok;
    }
    a = b;
  }
  return a;
}
export function dilate(m, W, H, it = 1, limit = null, same = null) {
  let a = m;
  for (let t = 0; t < it; t++) {
    const b = Uint8Array.from(a);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      const i = r * W + c; if (a[i]) continue;
      if (limit && !limit[i]) continue;
      for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
        const rr = r + dr, cc = c + dc;
        if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
        const j = rr * W + cc;
        if (a[j] && (!same || same[j] === same[i])) { b[i] = 1; dr = 2; break; }
      }
    }
    a = b;
  }
  return a;
}
// connected components (4-neighbourhood), keep those >= minCells; same[] restricts connectivity
export function cleanSmall(m, W, H, minCells, same = null) {
  if (minCells <= 1) return m;
  const lab = new Uint8Array(W * H), out = Uint8Array.from(m), stack = new Int32Array(W * H);
  for (let s = 0; s < W * H; s++) {
    if (!m[s] || lab[s]) continue;
    // flood fill; the visited cells stay in stack[0..n) and double as the member list
    let head = 0, n = 0; stack[n++] = s; lab[s] = 1;
    while (head < n) {
      const i = stack[head++], r = (i / W) | 0, c = i - r * W;
      if (c > 0) { const j = i - 1; if (m[j] && !lab[j] && (!same || same[j] === same[i])) { lab[j] = 1; stack[n++] = j; } }
      if (c < W - 1) { const j = i + 1; if (m[j] && !lab[j] && (!same || same[j] === same[i])) { lab[j] = 1; stack[n++] = j; } }
      if (r > 0) { const j = i - W; if (m[j] && !lab[j] && (!same || same[j] === same[i])) { lab[j] = 1; stack[n++] = j; } }
      if (r < H - 1) { const j = i + W; if (m[j] && !lab[j] && (!same || same[j] === same[i])) { lab[j] = 1; stack[n++] = j; } }
    }
    if (n < minCells) for (let k = 0; k < n; k++) out[stack[k]] = 0;
  }
  return out;
}
export function minFilter(a, W, H, rad) {
  let cur = Int32Array.from(a);
  for (let t = 0; t < rad; t++) {
    const nx = Int32Array.from(cur);
    for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
      let v = cur[r * W + c];
      if (c > 0) v = Math.min(v, cur[r * W + c - 1]); if (c < W - 1) v = Math.min(v, cur[r * W + c + 1]);
      if (r > 0) v = Math.min(v, cur[(r - 1) * W + c]); if (r < H - 1) v = Math.min(v, cur[(r + 1) * W + c]);
      nx[r * W + c] = v;
    }
    cur = nx;
  }
  return cur;
}

// raise cells so no 2x2 block is a height checkerboard (prevents non-manifold edges)
export function fixChecker(code, W, H) {
  // a pass only revisits block rows whose cells changed in the previous pass (same result as full passes)
  const c = Int32Array.from(code);
  let prev = new Uint8Array(H + 1).fill(1), cur = new Uint8Array(H + 1);
  for (let it = 0; it < 200; it++) {
    let changed = 0;
    for (let r = 0; r < H - 1; r++) {
      if (!prev[r] && !prev[r + 1]) continue;
      for (let q = 0; q < W - 1; q++) {
        const i = r * W + q, A = c[i], B = c[i + 1], C = c[i + W], D = c[i + W + 1];
        if (Math.min(A, D) > Math.max(B, C)) { c[i + 1] = Math.max(B, Math.min(A, D)); changed++; cur[r] = 1; }
        else if (Math.min(B, C) > Math.max(A, D)) { c[i] = Math.max(A, Math.min(B, C)); changed++; cur[r] = 1; }
      }
    }
    if (!changed) return c;
    const t = prev; prev = cur; cur = t; cur.fill(0);
  }
  return c;
}
// remove feature cells that touch another same-level feature cell only diagonally
export function dropDiagonals(f, lev, W, H, maxDiff = 0) {
  // two feature cells "touch" if their levels differ by <= maxDiff (their z-intervals overlap)
  // a pass only revisits block rows whose cells changed since they were last looked at (same result as full passes)
  const g = Uint8Array.from(f), T = (x, y) => (x > y ? x - y : y - x) <= maxDiff;
  let prev = new Uint8Array(H + 1).fill(1), cur = new Uint8Array(H + 1);
  for (let it = 0; it < 50; it++) {
    let ch = 0;
    for (let r = 0; r < H - 1; r++) {
      if (!prev[r] && !prev[r + 1] && !cur[r]) continue;
      for (let q = 0; q < W - 1; q++) {
        const i = r * W + q, a = g[i], b = g[i + 1], c = g[i + W], d = g[i + W + 1];
        if (a + b + c + d < 2) continue;
        const la = lev[i], lb = lev[i + 1], lc = lev[i + W], ld = lev[i + W + 1];
        if (a && d && T(la, ld) && !(b && (T(lb, la) || T(lb, ld))) && !(c && (T(lc, la) || T(lc, ld)))) { g[i + W + 1] = 0; ch++; cur[r + 1] = 1; }
        else if (b && c && T(lb, lc) && !(a && (T(la, lb) || T(la, lc))) && !(d && (T(ld, lb) || T(ld, lc)))) { g[i + W] = 0; ch++; cur[r + 1] = 1; }
      }
    }
    if (!ch) break;
    const t = prev; prev = cur; cur = t; cur.fill(0);
  }
  return g;
}

// ---------------------------------------------------------------- print rule for building footprints
// structuring element of k cells diameter as [dr, dc] offsets: odd k = disc, even k = disc + 2x2 block
export function elem(k) {
  k = Math.max(1, k | 0);
  const r = Math.floor((k - 1) / 2), disc = [];
  for (let dr = -r; dr <= r; dr++) for (let dc = -r; dc <= r; dc++) if (dr * dr + dc * dc <= r * r + 0.3) disc.push([dr, dc]);
  if (k % 2) return disc;
  const seen = new Set(), out = [];
  for (const [dr, dc] of disc) for (const [a, b] of [[0, 0], [0, 1], [1, 0], [1, 1]]) { const key = (dr + a) + ',' + (dc + b); if (!seen.has(key)) { seen.add(key); out.push([dr + a, dc + b]); } }
  return out;
}
// dilation by B (optionally only into limit[] cells) / erosion by B (cells outside the grid count as set)
export function dilateE(m, W, H, B, limit = null) {
  const o = Uint8Array.from(m);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    if (!m[r * W + c]) continue;
    for (const [dr, dc] of B) { const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue; const j = rr * W + cc; if (!limit || limit[j]) o[j] = 1; }
  }
  return o;
}
export function erodeE(m, W, H, B) {
  const o = new Uint8Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const i = r * W + c; if (!m[i]) continue;
    let ok = 1;
    for (const [dr, dc] of B) { const rr = r + dr, cc = c + dc; if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue; if (!m[rr * W + cc]) { ok = 0; break; } }
    o[i] = ok;
  }
  return o;
}
// connected components (4-neighbourhood): labels + cell count
export function components(m, W, H) {
  const lab = new Int32Array(W * H).fill(-1), stack = new Int32Array(W * H); let n = 0;
  for (let s = 0; s < W * H; s++) {
    if (!m[s] || lab[s] >= 0) continue;
    let top = 0; stack[top++] = s; lab[s] = n;
    while (top) {
      const i = stack[--top], r = (i / W) | 0, c = i - r * W;
      if (c > 0 && m[i - 1] && lab[i - 1] < 0) { lab[i - 1] = n; stack[top++] = i - 1; }
      if (c < W - 1 && m[i + 1] && lab[i + 1] < 0) { lab[i + 1] = n; stack[top++] = i + 1; }
      if (r > 0 && m[i - W] && lab[i - W] < 0) { lab[i - W] = n; stack[top++] = i - W; }
      if (r < H - 1 && m[i + W] && lab[i + W] < 0) { lab[i + W] = n; stack[top++] = i + W; }
    }
    n++;
  }
  return { lab, n };
}
// Everything the nozzle can show stays; what is finer is pulled to the nearest printable state, never just deleted:
//  1. gaps narrower than gapMM (between buildings, and between a building and a road / water edge) are filled
//  2. parts narrower than minMM (rows of houses, wings) are thickened to minMM, so lines stay lines
//  3. specks (single small houses) are dropped, or kept as one minimum-size dot with lone = 'dot'
// blocked[] = roads, rail, water: never built over, so merging stops at every drawn street.
export function printableBuildings(bld, blocked, W, H, px, o) {
  const N = W * H, raw = components(bld, W, H).n;
  const gapPx = Math.round((o.gapMM || 0) / px), minPx = Math.round((o.minMM || 0) / px);
  if (gapPx < 1 && minPx < 2) return { mask: bld, raw, out: raw };
  const free = new Uint8Array(N); for (let i = 0; i < N; i++) free[i] = blocked[i] ? 0 : 1;
  const Bg = elem(gapPx + 1), Bm = elem(Math.max(1, minPx));
  const close = x => {
    if (gapPx < 1) return x;
    const d = dilateE(x, W, H, Bg, free), u = new Uint8Array(N);
    for (let i = 0; i < N; i++) u[i] = d[i] || blocked[i] ? 1 : 0;
    const e = erodeE(u, W, H, Bg), out = new Uint8Array(N);
    for (let i = 0; i < N; i++) out[i] = x[i] || (e[i] && d[i] && free[i]) ? 1 : 0;
    return out;
  };
  const open = x => minPx < 2 ? x : dilateE(erodeE(x, W, H, Bm), W, H, Bm);
  let m = close(bld);
  if (minPx >= 2) {
    const core = open(m), thin = new Uint8Array(N);
    for (let i = 0; i < N; i++) thin[i] = m[i] && !core[i] ? 1 : 0;
    // thin remainder: pieces with enough substance are thickened, specks go (or become a dot)
    const grow = cleanSmall(thin, W, H, o.lone === 'dot' ? 2 : Math.max(3, minPx + 2));
    const fat = dilateE(grow, W, H, Bm, free);
    m = new Uint8Array(N); for (let i = 0; i < N; i++) m[i] = core[i] || fat[i] ? 1 : 0;
    // thickening narrows gaps and may leave slivers at road edges: one more pass
    m = open(close(m));
  }
  return { mask: m, raw, out: components(m, W, H).n };
}

// ---------------------------------------------------------------- terrain levels
export function computeLevels(dem, W, H, p) {
  const cell = p.cellM;
  const sm = gauss(dem, W, H, p.smoothM / cell);
  let zmin = Infinity, zmax = -Infinity;
  for (const v of sm) { if (v < zmin) zmin = v; if (v > zmax) zmax = v; }
  const N = Math.max(2, p.levels | 0);
  let th = [];
  if (p.distribution === 'area') {
    const s = Float32Array.from(sm).sort();
    for (let k = 1; k < N; k++) th.push(s[Math.min(s.length - 1, Math.floor(s.length * k / N))]);
  } else {
    for (let k = 1; k < N; k++) th.push(zmin + (zmax - zmin) * k / N);
  }
  const raw = new Int32Array(W * H);
  for (let i = 0; i < W * H; i++) { let k = 0; while (k < th.length && sm[i] >= th[k]) k++; raw[i] = k; }
  // nested cleaning of terrace islands / holes
  const minC = Math.max(1, Math.round(p.minIslandMM2 / (p.pxMM * p.pxMM)));
  let prev = new Uint8Array(W * H).fill(1); const acc = new Int32Array(W * H);
  for (let k = 1; k < N; k++) {
    let m = new Uint8Array(W * H);
    for (let i = 0; i < W * H; i++) m[i] = raw[i] >= k && prev[i] ? 1 : 0;
    m = dilate(erode(m, W, H, 1), W, H, 1, prev);
    m = cleanSmall(m, W, H, minC);
    // fill small holes inside prev
    const holes = new Uint8Array(W * H); for (let i = 0; i < W * H; i++) holes[i] = prev[i] && !m[i] ? 1 : 0;
    const bigHoles = cleanSmall(holes, W, H, minC);
    for (let i = 0; i < W * H; i++) m[i] = prev[i] && !bigHoles[i] ? 1 : 0;
    let any = 0; for (let i = 0; i < W * H; i++) if (m[i]) { any = 1; break; }
    if (!any) break;
    for (let i = 0; i < W * H; i++) acc[i] += m[i];
    prev = m;
  }
  return { lev: fixChecker(acc, W, H), sm, zmin, zmax, th };
}

// ---------------------------------------------------------------- features
// masks: {forest, settl, water, road, main} Uint8Array; returns cleaned masks + final lev
export function arrangeFeatures(lev0, masks, W, H, p) {
  let lev = Int32Array.from(lev0);
  const N = W * H, px = p.pxMM;
  const and = (a, b) => { const o = new Uint8Array(N); for (let i = 0; i < N; i++) o[i] = a[i] && b[i] ? 1 : 0; return o; };
  const not = a => { const o = new Uint8Array(N); for (let i = 0; i < N; i++) o[i] = a[i] ? 0 : 1; return o; };
  const minF = Math.max(2, Math.round((p.minLineMM / px) ** 2));
  let { forest, settl, water, road, main } = masks;
  const water0 = masks.water;   // before priorities: water under bridges
  let rail = masks.rail || new Uint8Array(W * H);
  const route = masks.route ? cleanSmall(masks.route, W, H, Math.max(2, Math.round((p.minLineMM / px) ** 2))) : null;
  // water on the valley floor
  if (p.snapWater) {
    const rad = Math.max(1, Math.round(p.snapMM / px));
    const floor = minFilter(lev, W, H, rad);
    const halo = dilate(water, W, H, 1);
    for (let i = 0; i < N; i++) if (halo[i]) lev[i] = Math.min(lev[i], floor[i]);
    // level whole water bodies: every connected water body sits on its lowest terrace
    // (limit = max levels a body may be carved down; Infinity in flat/city mode)
    const lim = p.waterFlat ?? 1;
    if (lim > 0) {
      const comp = new Int32Array(N).fill(-1), mins = [], stack = [];
      for (let s = 0; s < N; s++) {
        if (!halo[s] || comp[s] >= 0) continue;
        const id = mins.length; let mn = lev[s]; comp[s] = id; stack.push(s);
        while (stack.length) {
          const i = stack.pop(), r = (i / W) | 0, cc = i - r * W; if (lev[i] < mn) mn = lev[i];
          for (let dr = -1; dr <= 1; dr++) for (let dc = -1; dc <= 1; dc++) {
            const rr = r + dr, c2 = cc + dc; if (rr < 0 || rr >= H || c2 < 0 || c2 >= W) continue;
            const j = rr * W + c2; if (halo[j] && comp[j] < 0) { comp[j] = id; stack.push(j); }
          }
        }
        mins.push(mn);
      }
      for (let i = 0; i < N; i++) if (comp[i] >= 0 && lev[i] - mins[comp[i]] <= lim) lev[i] = mins[comp[i]];
    }
    lev = fixChecker(lev, W, H);
  }
  // priorities: road > water > settlement > forest
  rail = cleanSmall(and(rail, not(main)), W, H, minF);
  water = cleanSmall(and(water, and(not(road), not(rail))), W, H, minF);
  road = cleanSmall(road, W, H, minF);
  settl = and(settl, not(rail)); forest = and(forest, not(rail));
  settl = and(settl, and(not(road), not(water)));
  // buildings: print rule (min width, min gap, lone houses); streets, rail and water keep cutting the blocks
  let bldStats = null;
  if (p.useBuildings && p.bld) {
    const blocked = new Uint8Array(N); for (let i = 0; i < N; i++) blocked[i] = road[i] || water[i] || rail[i] ? 1 : 0;
    const r = printableBuildings(settl, blocked, W, H, px, p.bld);
    settl = r.mask; bldStats = { raw: r.raw, out: r.out };
  }
  forest = and(forest, and(not(road), and(not(water), not(settl))));
  // per-terrace sliver cleanup for area features (settlement, forest)
  const sl = Math.max(1, Math.round(p.sliverMM / px / 2));
  const minA = Math.max(minF, Math.round(p.minAreaMM2 / (px * px)));
  const terr = (m) => {
    let o = erode(m, W, H, sl, lev);
    o = dilate(o, W, H, sl, m, lev);
    return cleanSmall(o, W, H, minA, lev);
  };
  if (p.cleanAreas) { if (!p.useBuildings) settl = terr(settl); forest = terr(forest); }
  main = and(main, road);
  const minor = and(road, not(main));
  // colour groups: role -> group key; roles with the body colour get no inlay
  // role per cell (priority main > road > water > settlement > forest)
  const role = new Uint8Array(N);
  for (let i = 0; i < N; i++) role[i] = main[i] ? 5 : rail[i] ? 7 : minor[i] ? 4 : water[i] ? 3 : settl[i] ? 2 : forest[i] ? 1 : 0;
  // game look: tree crowns are forest cells (also over minor streets: street trees), never on buildings, water, main roads or rail
  if (masks.treeH && p.game) for (let i = 0; i < N; i++) if (masks.treeH[i] > 0 && (role[i] === 0 || role[i] === 1 || role[i] === 4)) role[i] = 1;
  // bridges / flyovers: road cells of bridge ways become their own raised role
  if (masks.bridge && p.colors.bridge) for (let i = 0; i < N; i++) if (masks.bridge[i] && (role[i] === 4 || role[i] === 5)) role[i] = role[i] === 4 && p.colors.bridge2 ? 11 : 10;   // 11 = bridge of a non-main road when main roads have their own colour
  if (route) for (let i = 0; i < N; i++) if (route[i]) role[i] = 8;
  const under = new Uint8Array(N);
  if (masks.pin1) for (let i = 0; i < N; i++) if (masks.pin1[i] || masks.pin2[i]) role[i] = 6;
  const RN = ['body', 'forest', 'settl', 'water', 'road', 'main', 'pin', 'rail', 'route', 'text', 'bridge', 'bridge2'];
  const u = mm => Math.round(mm * 10), inl = u(p.inlayMM), step = u(p.stepMM), base = u(p.baseMM);
  const dz = RN.map(k => u((p.dz && p.dz[k]) || 0));
  const own = RN.map(k => k === 'pin' || (k !== 'body' && !!p.colors[k] && p.colors[k] !== p.colors.body));
  const shown = RN.map(k => k === 'body' || k === 'pin' || !!p.colors[k]);
  for (let i = 0; i < N; i++) if (!shown[role[i]]) role[i] = 0;
  // free-spanning bridge decks: water continues below, the deck is printed by bridging
  // under[i] = 1 + role of what lies beneath a free deck (water, a road crossing below, or plain terrain); supports (ends, pillars) stay solid
  const ground = masks.groundRoad, mainG = masks.groundMain, sup = masks.bridgeSupport;
  const topOff = r => !r ? 0 : own[r] ? Math.min(0, dz[r]) : dz[r];
  const isBr = r => r === 10 || r === 11;
  if (p.bridgeSpan) for (let i = 0; i < N; i++) if (isBr(role[i]) && !(sup && sup[i])) {
    const ur = water0[i] && shown[3] ? 3 : ground && ground[i] ? (mainG && mainG[i] && shown[5] ? 5 : shown[4] ? 4 : 0) : 0;
    if (dz[role[i]] - topOff(ur) >= 4) under[i] = ur + 1;
  }
  const bodyTop = i => {
    const r = role[i], zt = base + lev[i] * step;
    if (under[i]) { const u = under[i] - 1; return !u ? zt : own[u] ? zt + Math.min(0, dz[u]) - inl : zt + dz[u]; }
    return !r ? zt : own[r] ? (dz[r] > 0 && p.onTop ? zt : zt + Math.min(0, dz[r]) - inl) : zt + dz[r];
  };
  // part groups: same colour AND same height offset
  const GK = RN.map((_, r) => r === 6 ? 'pin' : own[r] ? p.colors[RN[r]] + '|' + dz[r] : null), gkey = r => GK[r];   // part group per role, built once
  const GKEYS = [...new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11].map(gkey).filter(Boolean))], GI = GK.map(k => k ? GKEYS.indexOf(k) : -1);
  for (let it = 0; it < 30; it++) {
    let changed = 0;
    // diagonal-only contacts inside each part group (same level)
    for (let g = 0; g < GKEYS.length; g++) {
      const k = GKEYS[g];
      const m = new Uint8Array(N); for (let i = 0; i < N; i++) if ((role[i] && GI[role[i]] === g) || (under[i] > 1 && GI[under[i] - 1] === g)) m[i] = 1;
      // cells on different terraces touch when their intervals [zt+min(0,dz)-inl, zt+dz] overlap
      const dzk = k === 'pin' ? 0 : +k.split('|')[1], md = k === 'pin' || (masks.bldH && k === gkey(2)) || (masks.treeH && k === gkey(1)) ? 999 : Math.max(0, Math.ceil((Math.max(0, dzk) + (dzk > 0 && p.onTop ? 0 : inl)) / step) - 1);
      const d = dropDiagonals(m, lev, W, H, md);
      for (let i = 0; i < N; i++) if (m[i] && !d[i]) { if (under[i] && GI[role[i]] !== g) under[i] = 0; else { role[i] = 0; under[i] = 0; } changed++; }
      // bridge decks only cover their deck height: full-height cells of the same group must also be connected without them
      if (p.bridgeSpan && (k === gkey(10) || k === gkey(11))) {
        const m2 = new Uint8Array(N); let any = 0; for (let i = 0; i < N; i++) if (m[i] && d[i] && !(under[i] && isBr(role[i]))) m2[i] = 1; else if (under[i] && isBr(role[i])) any = 1;
        if (any) { const d2 = dropDiagonals(m2, lev, W, H, md); for (let i = 0; i < N; i++) if (m2[i] && !d2[i]) { role[i] = 0; changed++; } }
      }
    }
    // checkerboards in the terrain body tops
    const t0 = new Int32Array(N); for (let i = 0; i < N; i++) t0[i] = bodyTop(i);
    const t1 = fixChecker(t0, W, H);
    for (let i = 0; i < N; i++) if (t1[i] !== t0[i]) { if (under[i]) { under[i] = 0; changed++; } else if (role[i]) { role[i] = 0; changed++; } else if (bodyTop(i) < t1[i]) {
      // prefer taking over a neighbouring raised role (e.g. a road edge cell on a bridge) over lifting the cell a whole terrace step
      const c = i % W, nb = [c > 0 ? i - 1 : -1, c < W - 1 ? i + 1 : -1, i - W, i + W]; let took = 0;
      for (const j of nb) { if (j < 0 || j >= N || lev[j] !== lev[i]) continue; const rj = role[j]; if (rj && !own[rj] && !under[j] && base + lev[i] * step + dz[rj] === t1[i]) { role[i] = rj; took = 1; break; } }
      if (!took) lev[i]++; changed++; } }
    if (!changed) break;
  }
  // pin sub-masks (only where the pin survived)
  let pin2 = null;
  if (masks.pin2) {
    pin2 = new Uint8Array(N); for (let i = 0; i < N; i++) pin2[i] = role[i] === 6 && masks.pin2[i] ? 1 : 0;
    if (p.pin && p.pin.kind === 'side') {
      // both halves sit side by side: avoid diagonal-only contacts in each half
      for (let it = 0; it < 6; it++) {
        const a = new Uint8Array(N); for (let i = 0; i < N; i++) a[i] = role[i] === 6 && !pin2[i] ? 1 : 0;
        const da = dropDiagonals(a, lev, W, H, 999); let ch = 0;
        for (let i = 0; i < N; i++) if (a[i] && !da[i]) { pin2[i] = 1; ch++; }
        const db = dropDiagonals(pin2, lev, W, H, 999);
        for (let i = 0; i < N; i++) if (pin2[i] && !db[i]) { pin2[i] = 0; ch++; }
        if (!ch) break;
      }
    } else pin2 = dropDiagonals(pin2, lev, W, H, 999);
  }
  // game look: per-cell building height above the terrace (0.1 mm units) = real height × map scale × exaggeration
  let bh = null;
  if ((masks.bldH || masks.treeH) && p.game) {
    const k = (p.pxMM / p.cellM) * p.game.exag * 10, capU = u(p.game.maxMM || 40);
    bh = new Int32Array(N);
    for (let i = 0; i < N; i++) {
      if (role[i] === 2 && masks.bldH) bh[i] = Math.min(capU, Math.max(dz[2], 1, Math.round(masks.bldH[i] * k)));
      else if (role[i] === 1 && masks.treeH && masks.treeH[i] > 0) bh[i] = Math.min(capU, Math.max(dz[1], 1, Math.round(masks.treeH[i] * k)));
    }
    // printable sweet spot: (1) free-standing needles (antennas, chimneys) go, spires that widen downwards stay:
    // grey-value opening with a cone (L1, slope `sl` height units per cell) instead of a flat disc; (2) heights on whole layers
    const lay = Math.max(1, u(p.game.layerMM || 0.2)), R = Math.max(1, Math.round((p.game.minMM || 0.8) / p.pxMM)), sl = Math.max(4, Math.round(80 * p.pxMM));   // max taper 8:1 (height : radius)
    {
      const V = new Int32Array(N); for (let i = 0; i < N; i++) V[i] = role[i] === 2 ? bh[i] : 0;
      // 1-D passes of min_d (f + sl|d|) resp. max_d (f - sl|d|) give the L1 cone
      const pass = (A, mx, horiz) => { const o = new Int32Array(N);
        for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) { const i = r * W + c; let v = A[i];
          for (let k = 1; k <= R; k++) for (const sg of [-1, 1]) { const cc = horiz ? c + sg * k : c, rr = horiz ? r : r + sg * k;
            const w = cc < 0 || cc >= W || rr < 0 || rr >= H ? 0 : A[rr * W + cc]; v = mx ? Math.max(v, w - sl * k) : Math.min(v, w + sl * k); }
          o[i] = v; }
        return o; };
      const O = pass(pass(pass(pass(V, false, true), false, false), true, true), true, false);
      for (let i = 0; i < N; i++) if (role[i] === 2) bh[i] = Math.max(dz[2], 1, Math.min(bh[i], O[i]));
    }
    for (let i = 0; i < N; i++) if (bh[i] && bh[i] > lay) bh[i] = Math.round(bh[i] / lay) * lay;
    // no height checkerboards inside building areas (would give non-manifold edges); compared on absolute tops
    const zt = i => base + lev[i] * step;
    for (const rr of [1, 2]) {
    const T = new Int32Array(N); for (let i = 0; i < N; i++) if (role[i] === rr) T[i] = zt(i) + (bh[i] || dz[rr]);
    for (let it = 0; it < 50; it++) {
      let ch = 0;
      for (let r = 0; r < H - 1; r++) for (let q = 0; q < W - 1; q++) {
        const i = r * W + q, A = T[i], B = T[i + 1], C = T[i + W], D = T[i + W + 1];
        // two diagonal cells higher than the other two (an empty cell counts as 0): raise the lower building cells of the other pair
        if (A && D && (B || C) && Math.min(A, D) > Math.max(B, C)) { const t = Math.min(A, D); if (B) T[i + 1] = t; if (C) T[i + W] = t; ch++; }
        else if (B && C && (A || D) && Math.min(B, C) > Math.max(A, D)) { const t = Math.min(B, C); if (A) T[i] = t; if (D) T[i + W + 1] = t; ch++; }
      }
      if (!ch) break;
    }
    for (let i = 0; i < N; i++) if (T[i] && (bh[i] || T[i] - zt(i) !== dz[rr])) bh[i] = T[i] - zt(i);
    }
  }
  return { lev, role, cls: role, pin2, under, bldStats, bh };
}

// ---------------------------------------------------------------- mesh
// Watertight mesh of per-cell columns [B,T] (int z units). Cells with T<=B are empty.
// Faces of equal height are merged along rows; vertices only where needed (no T-junctions).
export function columnMesh(B, T, W, H, pxMM, zUnitMM, flatBottom = false) {
  const valid = i => T[i] > B[i];
  const ZK = 8192;
  // vertices: open-addressing hash on (corner, z) -> vertex number; positions / indices in growable typed buffers
  let cap = 1 << 16, hk = new Float64Array(cap).fill(-1), hv = new Uint32Array(cap), nv = 0;
  let pos = new Float32Array(3 << 15), idx = new Uint32Array(3 << 16), ni = 0;
  const slot = (keys, k, mask) => { let h = Math.imul(k % 4294967296 | 0, 0x9E3779B1) ^ Math.imul(k / 4294967296 | 0, 0x85EBCA6B); h ^= h >>> 15; h = Math.imul(h, 0x2C1B3C6D); h ^= h >>> 13; let i = h & mask; while (keys[i] !== -1 && keys[i] !== k) i = (i + 1) & mask; return i; };
  const V = (c, r, z) => {
    const k = (r * (W + 1) + c) * ZK + z;
    let i = slot(hk, k, cap - 1);
    if (hk[i] === k) return hv[i];
    if (nv * 5 > cap * 3) {                                  // grow at 60 % load
      const oc = cap, ok = hk, ov = hv; cap <<= 1; hk = new Float64Array(cap).fill(-1); hv = new Uint32Array(cap);
      for (let j = 0; j < oc; j++) if (ok[j] !== -1) { const q = slot(hk, ok[j], cap - 1); hk[q] = ok[j]; hv[q] = ov[j]; }
      i = slot(hk, k, cap - 1);
    }
    if (nv * 3 + 3 > pos.length) { const g = new Float32Array(pos.length * 2); g.set(pos); pos = g; }
    hk[i] = k; hv[i] = nv; pos[nv * 3] = c * pxMM; pos[nv * 3 + 1] = (H - r) * pxMM; pos[nv * 3 + 2] = z * zUnitMM;
    return nv++;
  };
  const tri = (a, b, c) => {
    if (a === b || b === c || a === c) return;
    if (ni + 3 > idx.length) { const g = new Uint32Array(idx.length * 2); g.set(idx); idx = g; }
    idx[ni++] = a; idx[ni++] = b; idx[ni++] = c;
  };
  const key = i => valid(i) ? B[i] * ZK + T[i] : -1;
  // run boundaries per row
  const bnd = new Array(H);
  for (let r = 0; r < H; r++) {
    const a = [0];
    for (let c = 1; c < W; c++) if (key(r * W + c) !== key(r * W + c - 1)) a.push(c);
    a.push(W); bnd[r] = a;
  }
  const merge = (a, b) => { const o = []; let i = 0, j = 0; while (i < a.length || j < b.length) { const v = j >= b.length || (i < a.length && a[i] <= b[j]) ? a[i++] : b[j++]; if (o[o.length - 1] !== v) o.push(v); } return o; };
  const line = new Array(H + 1);
  for (let l = 0; l <= H; l++) line[l] = l === 0 ? bnd[0] : l === H ? bnd[H - 1] : merge(bnd[l - 1], bnd[l]);
  // horizontal faces (runs go left to right, so the positions in both lines only move forward)
  for (let r = 0; r < H; r++) {
    const b = bnd[r], la = line[r], lb = line[r + 1]; let ia = 0, ib = 0;
    for (let s = 0; s < b.length - 1; s++) {
      const x0 = b[s], x1 = b[s + 1], i = r * W + x0;
      while (la[ia] < x0) ia++; while (lb[ib] < x0) ib++;
      if (!valid(i)) continue;
      let ja = ia; while (ja < la.length && la[ja] <= x1) ja++;
      let jb = ib; while (jb < lb.length && lb[jb] <= x1) jb++;
      const A = la.slice(ia, ja), Bc = lb.slice(ib, jb);
      const faces = flatBottom ? [[T[i], true]] : [[T[i], true], [B[i], false]];
      for (const [z, up] of faces) {
        let p = 0, q = 0;
        while (p < A.length - 1 || q < Bc.length - 1) {
          if (q < Bc.length - 1 && (p === A.length - 1 || Bc[q + 1] <= A[p + 1])) {
            const t = [V(Bc[q], r + 1, z), V(Bc[q + 1], r + 1, z), V(A[p], r, z)];
            up ? tri(t[0], t[1], t[2]) : tri(t[0], t[2], t[1]); q++;
          } else {
            const t = [V(A[p], r, z), V(Bc[q], r + 1, z), V(A[p + 1], r, z)];
            up ? tri(t[0], t[1], t[2]) : tri(t[0], t[2], t[1]); p++;
          }
        }
      }
    }
  }
  // corner z-sets (B and T of the up to 4 cells around a grid corner), written into reusable buffers
  const zN = new Int32Array(8), zS = new Int32Array(8), zA = new Int32Array(10), zQ = new Int32Array(10);
  const zset = (ci, cj, out) => {
    let n = 0;
    for (let k = 0; k < 4; k++) {
      const rr = ci - 1 + (k >> 1), cc = cj - 1 + (k & 1);
      if (rr < 0 || cc < 0 || rr >= H || cc >= W) continue;
      const i = rr * W + cc; if (valid(i)) { out[n++] = B[i]; out[n++] = T[i]; }
    }
    return n;
  };
  // sorted unique z values of sp within [lo, hi], always including lo and hi
  const levels = (sp, ns, lo, hi, out) => {
    let n = 0; out[n++] = lo;
    for (let k = 0; k < ns; k++) { const z = sp[k]; if (z > lo && z < hi) { let j = n; while (j > 1 && out[j - 1] > z) { out[j] = out[j - 1]; j--; } if (out[j - 1] !== z) { out[j] = z; n++; } else { for (let q = j; q < n; q++) out[q] = out[q + 1]; } } }
    out[n++] = hi; return n;
  };
  const strip = (pc, pr, qc, qr, sp, ns, sq, nq, lo, hi) => {
    const na = levels(sp, ns, lo, hi, zA), nb = levels(sq, nq, lo, hi, zQ);
    let i = 0, j = 0;
    while (i < na - 1 || j < nb - 1) {
      if (j < nb - 1 && (i === na - 1 || zQ[j + 1] <= zA[i + 1])) { tri(V(pc, pr, zA[i]), V(qc, qr, zQ[j]), V(qc, qr, zQ[j + 1])); j++; }
      else { tri(V(pc, pr, zA[i]), V(qc, qr, zQ[j]), V(pc, pr, zA[i + 1])); i++; }
    }
  };
  // a minus b (column intervals [B, T); b may be empty): up to two pieces, emitted in order
  const minus = (aB, aT, hb, bB, bT, emit) => {
    if (!hb) { emit(aB, aT); return; }
    if (aB < bB) { const t = Math.min(aT, bB); if (t > aB) emit(aB, t); }
    if (aT > bT) { const b = Math.max(aB, bT); if (aT > b) emit(b, aT); }
  };
  const cell = (r, c) => r < 0 || c < 0 || r >= H || c >= W ? -1 : valid(r * W + c) ? r * W + c : -1;
  // vertical walls x = c, per row
  for (let r = 0; r < H; r++) for (let c = 0; c <= W; c++) {
    const l = cell(r, c - 1), q = cell(r, c);
    if (l < 0 && q < 0) continue;
    if (l >= 0 && q >= 0 && B[l] === B[q] && T[l] === T[q]) continue;
    const nN = zset(r, c, zN), nS = zset(r + 1, c, zS);
    if (l >= 0) minus(B[l], T[l], q >= 0, B[q], T[q], (lo, hi) => strip(c, r + 1, c, r, zS, nS, zN, nN, lo, hi));   // faces +x
    if (q >= 0) minus(B[q], T[q], l >= 0, B[l], T[l], (lo, hi) => strip(c, r, c, r + 1, zN, nN, zS, nS, lo, hi));   // faces -x
  }
  // horizontal walls along line r, merged segments
  for (let r = 0; r <= H; r++) {
    const xs = line[r];
    for (let s = 0; s < xs.length - 1; s++) {
      const xa = xs[s], xb = xs[s + 1];
      const u = cell(r - 1, xa), d = cell(r, xa);
      if (u < 0 && d < 0) continue;
      if (u >= 0 && d >= 0 && B[u] === B[d] && T[u] === T[d]) continue;
      const nW = zset(r, xa, zN), nE = zset(r, xb, zS);
      if (u >= 0) minus(B[u], T[u], d >= 0, B[d], T[d], (lo, hi) => strip(xa, r, xb, r, zN, nW, zS, nE, lo, hi));   // faces -y
      if (d >= 0) minus(B[d], T[d], u >= 0, B[u], T[u], (lo, hi) => strip(xb, r, xa, r, zS, nE, zN, nW, lo, hi));   // faces +y
    }
  }
  if (flatBottom) {
    // perimeter vertices at z=0 in CCW order (seen from above): south edge W->E, east S->N, north E->W, west N->S
    const per = [];
    for (const x of line[H]) if (x < W) per.push([x, H]);
    for (let r = H; r > 0; r--) per.push([W, r]);
    for (const x of [...line[0]].reverse()) if (x > 0) per.push([x, 0]);
    for (let r = 0; r < H; r++) per.push([0, r]);
    if (nv * 3 + 3 > pos.length) { const g = new Float32Array(pos.length * 2); g.set(pos); pos = g; }
    const ctr = nv++; pos[ctr * 3] = W * pxMM / 2; pos[ctr * 3 + 1] = H * pxMM / 2; pos[ctr * 3 + 2] = 0;
    for (let k = 0; k < per.length; k++) {
      const a = per[k], b = per[(k + 1) % per.length];
      tri(ctr, V(b[0], b[1], 0), V(a[0], a[1], 0));
    }
  }
  return { pos: pos.slice(0, nv * 3), idx: idx.slice(0, ni) };
}

// edge check: every undirected edge used exactly twice, in opposite directions
export function checkMesh(m) {
  // out-neighbour lists per vertex (counting sort); a directed edge is fine if it occurs once and its reverse occurs once
  const I = m.idx, E = I.length, n = E / 3; let V = 0;
  for (let k = 0; k < E; k++) if (I[k] >= V) V = I[k] + 1;
  const off = new Uint32Array(V + 1);
  for (let t = 0; t < E; t += 3) { off[I[t] + 1]++; off[I[t + 1] + 1]++; off[I[t + 2] + 1]++; }
  for (let v = 0; v < V; v++) off[v + 1] += off[v];
  const nb = new Uint32Array(E), fill = off.slice(0, V);
  for (let t = 0; t < E; t += 3) { const a = I[t], b = I[t + 1], c = I[t + 2]; nb[fill[a]++] = b; nb[fill[b]++] = c; nb[fill[c]++] = a; }
  let bad = 0;
  for (let a = 0; a < V; a++) {
    const s0 = off[a], s1 = off[a + 1];
    for (let j = s0; j < s1; j++) {
      const b = nb[j]; let cnt = 1, seen = false;
      for (let k = s0; k < j; k++) if (nb[k] === b) { seen = true; break; }
      if (seen) continue;                                   // each distinct edge once
      for (let k = j + 1; k < s1; k++) if (nb[k] === b) cnt++;
      let rev = 0; for (let k = off[b], e = off[b + 1]; k < e; k++) if (nb[k] === a) rev++;
      if (cnt !== 1 || rev !== 1) { bad++; if (m.debug && m.debug.length < 400) m.debug.push([m.pos[a * 3], m.pos[a * 3 + 1], m.pos[a * 3 + 2]], [m.pos[b * 3], m.pos[b * 3 + 1], m.pos[b * 3 + 2]]); }
    }
  }
  return { tris: n, badEdges: bad };
}

// ---------------------------------------------------------------- build all parts
// body (terrain) + one part per (colour, height offset); returns {key: {mesh, color, role}}
export function buildParts(lev, role, W, H, p, pin2 = null, under = null, bh = null, keep = null) {
  if (keep) {
    // cells outside this tile are empty; an empty cell next to a diagonal pair that is higher than the fourth cell would give
    // a non-manifold edge in the body: drop one cell of that pair (it sits in the 0.2 mm seam gap anyway)
    const N = W * H, u = mm => Math.round(mm * 10), step = u(p.stepMM), base = u(p.baseMM);
    const top = i => base + lev[i] * step;
    for (let it = 0; it < 20; it++) {
      let ch = 0;
      for (let r = 0; r < H - 1; r++) for (let c = 0; c < W - 1; c++) {
        const q = [r * W + c, r * W + c + 1, (r + 1) * W + c + 1, (r + 1) * W + c];   // A B D C around the block
        let e = -1, ne = 0; for (let k = 0; k < 4; k++) if (!keep[q[k]]) { e = k; ne++; }
        if (ne === 2) { if (keep[q[0]] && keep[q[2]] || keep[q[1]] && keep[q[3]]) { keep[keep[q[0]] ? q[0] : q[1]] = 0; ch++; } continue; }
        if (ne !== 1) continue;
        const a = q[(e + 1) % 4], o = q[(e + 2) % 4], b = q[(e + 3) % 4];   // o is opposite the empty cell
        if (Math.min(top(a), top(b)) > top(o) || Math.max(top(a), top(b)) < top(o)) { keep[a] = 0; ch++; }
      }
      if (!ch) break;
    }
  }
  const N = W * H, u = mm => Math.round(mm * 10);
  const RN = ['body', 'forest', 'settl', 'water', 'road', 'main', 'pin', 'rail', 'route', 'text', 'bridge', 'bridge2'];
  const inl = u(p.inlayMM), step = u(p.stepMM), base = u(p.baseMM);
  const dz = RN.map(k => u((p.dz && p.dz[k]) || 0));
  const own = RN.map(k => k === 'pin' || (k !== 'body' && !!p.colors[k] && p.colors[k] !== p.colors.body));
  const B0 = new Int32Array(N), T0 = new Int32Array(N);
  const groups = new Map();
  const grp = (key, color, roleName) => { let g = groups.get(key); if (!g) { g = { B: new Int32Array(N), T: new Int32Array(N), color, roles: new Set() }; groups.set(key, g); } g.roles.add(roleName); return g; };
  // pin: flat top above the highest terrace under it
  let pinTop = 0; for (let i = 0; i < N; i++) if (role[i] === 6) pinTop = Math.max(pinTop, base + lev[i] * step + u(p.pin.heightMM));
  const pinG = (key, color, roleName) => { if (!groups.has(key)) groups.set(key, { B: new Int32Array(N), T: new Int32Array(N), color, roles: new Set([roleName]) }); return groups.get(key); };
  for (let i = 0; i < N; i++) {
    if (keep && !keep[i]) continue;
    const r = role[i], zt = base + lev[i] * step;
    if (!r) { T0[i] = zt; continue; }
    if (r === 6) {
      T0[i] = zt - inl;
      const side = p.pin.kind === 'side' && pin2 && pin2[i];
      const g = side ? pinG('pin2', p.colors.pin2, 'pin2') : pinG('pin', p.colors.pin, 'pin');
      g.B[i] = zt - inl; g.T[i] = pinTop;
      if (p.pin.kind === 'overlay' && pin2 && pin2[i]) { const k = pinG('pin2', p.colors.pin2, 'pin2'); k.B[i] = pinTop; k.T[i] = pinTop + u(p.pin.overlayMM || 0.6); }
      continue;
    }
    if (under && under[i]) {
      // whatever lies below (water, a crossing road, terrain) continues; the deck above is printed as a bridge over air
      const u = under[i] - 1; let wTop;
      if (u && own[u]) { const zw = zt + Math.min(0, dz[u]); T0[i] = zw - inl; wTop = zt + dz[u]; const g = grp(p.colors[RN[u]] + '|' + dz[u], p.colors[RN[u]], RN[u]); g.B[i] = zw - inl; g.T[i] = wTop; }
      else { T0[i] = wTop = zt + (u ? dz[u] : 0); }
      const bn = RN[r], top = zt + dz[r], g = grp(p.colors[bn] + '|' + dz[r], p.colors[bn], bn);
      g.B[i] = Math.max(top - 6, wTop + 2); g.T[i] = top; continue;
    }
    const dzr = bh && (r === 2 || r === 1) && bh[i] ? bh[i] : dz[r];
    if (!own[r]) { T0[i] = zt + dzr; continue; }
    // raised parts (dz > 0) can sit on top of the terrace instead of reaching into it: fewer colour layers
    const lo = dz[r] > 0 && p.onTop ? zt : zt + Math.min(0, dz[r]) - inl, hi = zt + dzr;
    T0[i] = lo;
    const key = p.colors[RN[r]] + '|' + dz[r];
    let g = groups.get(key);
    if (!g) { g = { B: new Int32Array(N), T: new Int32Array(N), color: p.colors[RN[r]], roles: new Set() }; groups.set(key, g); }
    g.B[i] = lo; g.T[i] = hi; g.roles.add(RN[r]);
  }
  const parts = { body: { mesh: columnMesh(B0, T0, W, H, p.pxMM, 0.1, !keep), color: p.colors.body, roles: ['body', ...RN.filter((k, r) => r && p.colors[k] && !own[r])] } };
  for (const [key, g] of groups) parts[key] = { mesh: columnMesh(g.B, g.T, W, H, p.pxMM, 0.1, false), color: g.color, roles: [...g.roles] };
  return parts;
}

// ---------------------------------------------------------------- built-in stadium (Weserstadion-like, terraced, watertight)
// nominal 85 x ~62 mm: rounded ring (flat roof rim) with terraces down to an open pitch, four round
// towers in a row on the south long side (-y) and four floodlight masts; the pitch is an opening so
// the plinth colour below shows as the pitch
export function makeStadium(g = 0.25) {
  const A = 42.5, Bh = 27, R = 21;                             // ring half-length / half-width / corner radius
  const TR = 6, TY = -Bh - 1.6, TXS = [-17.7, -5.9, 5.9, 17.7]; // towers: radius, centre y, centre x
  const y0 = TY - TR - 0.5, y1 = Bh + 0.5, x0 = -A - 0.5;
  const W = Math.round((2 * A + 1) / g), H = Math.round((y1 - y0) / g);
  const B = new Int32Array(W * H), T = new Int32Array(W * H);
  const sdRR = (x, y, a, b, r) => { const qx = Math.abs(x) - (a - r), qy = Math.abs(y) - (b - r); return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r; };
  const PX = 24.5, PY = 14, PR = 3;                             // pitch opening (rounded rectangle)
  const mR = R - 1.75, mx = A - R + mR * Math.SQRT1_2, my = Bh - R + mR * Math.SQRT1_2;
  const RING = 160, TOWER = 120, MAST = 300;
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) {
    const x = x0 + (c + 0.5) * g, y = y1 - (r + 0.5) * g, i = r * W + c, s = sdRR(x, y, A, Bh, R);
    let z = 0;
    if (s <= 0) {
      const p = sdRR(x, y, PX, PY, PR);
      if (p <= 0) continue;                                       // pitch opening
      z = s > -3.5 ? RING : Math.min(RING - 25, 40 + 19 * Math.floor(p / 1.7));   // roof rim, terraced stands
    } else {
      for (const tx of TXS) if (Math.hypot(x - tx, y - TY) <= TR) z = TOWER;               // round towers
    }
    T[i] = z;
  }
  const Tf = fixChecker(T, W, H);
  const m0 = columnMesh(B, Tf, W, H, g, 0.1, false);
  // floodlight masts: the four corner masts lean in towards the pitch (about 20 degrees, prints without support),
  // each with a wider lamp panel on top; separate closed solids that start inside the ring
  const pos = Array.from(m0.pos), idx = Array.from(m0.idx);
  const box = (b, t) => {   // b, t: 4 corners each [x, y, z], same winding seen from above (counter-clockwise)
    const o = pos.length / 3; for (const v of [...b, ...t]) pos.push(v[0] - x0, v[1] - (y1 - H * g), v[2]);
    idx.push(o, o + 2, o + 1, o, o + 3, o + 2, o + 4, o + 5, o + 6, o + 4, o + 6, o + 7);
    for (let k = 0; k < 4; k++) { const a = o + k, c = o + (k + 1) % 4; idx.push(a, c, c + 4, a, c + 4, a + 4); }
  };
  const MH = MAST / 10, lean = MH * Math.tan(20 * Math.PI / 180), hw = 1.7;
  for (const sx of [-1, 1]) for (const sy of [-1, 1]) {
    const bx = sx * mx, by = sy * my, ux = -sx * Math.SQRT1_2, uy = -sy * Math.SQRT1_2, vx = -uy, vy = ux;   // u: towards the pitch, v: across
    const quad = (cx, cy, z, a, b2) => { const q = [[cx - ux * a - vx * b2, cy - uy * a - vy * b2, z], [cx + ux * a - vx * b2, cy + uy * a - vy * b2, z], [cx + ux * a + vx * b2, cy + uy * a + vy * b2, z], [cx - ux * a + vx * b2, cy - uy * a + vy * b2, z]]; return ux * vy - uy * vx > 0 ? q : q.reverse(); };
    const at = z => [bx + ux * lean * z / MH, by + uy * lean * z / MH];
    const [tx, ty] = at(MH - 4), [hx, hy] = at(MH);
    box(quad(bx, by, 2, hw, hw), quad(tx, ty, MH - 4, hw, hw));                  // mast
    box(quad(tx, ty, MH - 4.5, 1.2, 3.6), quad(hx, hy, MH, 1.2, 3.6));            // lamp panel
  }
  const m = { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < m.pos.length; v += 3) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], m.pos[v + a]); max[a] = Math.max(max[a], m.pos[v + a]); }
  return { pos: m.pos, idx: m.idx, min, max };
}
