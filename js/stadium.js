// Stadion-Pin: Höhenfeld des Stadions + Flutlichtmasten in der Form des Modells
// (schräger Rahmen aus zwei Stielen, Riegel, Lampenfeld oben). Zu feine Teile werden auf Düsenmaß gebracht;
// passt ein Fenster nicht mehr zwischen die Stiele, wird der Mast dort massiv – nie ein dünner Stiel.
import { columnMesh, fixChecker } from './core.js?v=53';
import { WESER, MASTS, MAST } from './weserstadion.js?v=53';

const unb64 = s => { const b = atob(s), u = new Uint8Array(b.length); for (let i = 0; i < b.length; i++) u[i] = b.charCodeAt(i); return u; };
function decodeHF(hf) {
  const u8 = unb64(hf.rle), u = new Uint16Array(u8.buffer, 0, u8.length / 2);
  const z = new Int32Array(hf.W * hf.H); let k = 0;
  for (let i = 0; i < u.length; i += 2) { z.fill(u[i], k, k + u[i + 1]); k += u[i + 1]; }
  return z;   // row 0 = south (y = 0)
}

// mast in its own frame (u across, z up, v towards the pitch); s = printed mm per model mm
// minW: thinnest printable wall, minGap: smallest window that still prints open, minZ: thinnest bar (layers)
export function mastShape(s, minW = 0.5, minGap = 0.6, minZ = 0.4) {
  const M = MAST, half = z => M.edge[0] + M.edge[1] * z;
  const leg = Math.max(M.leg, minW / s), barH = Math.max(M.bar[1] - M.bar[0], minZ / s), bc = (M.bar[0] + M.bar[1]) / 2;
  const bar = [bc - barH / 2, bc + barH / 2];
  // a window stays open only if it is wide and tall enough everywhere (narrowest at its top)
  const open = (z0, z1) => (2 * half(z1) - 2 * leg) * s >= minGap && (z1 - z0) * s >= minGap;
  const lower = open(M.roof, bar[0]), upper = open(bar[1], M.panel);
  return { half, leg, bar, lower, upper,
    solid: (u, z) => {
      const h = half(z); if (Math.abs(u) > h || z > M.top) return false;
      if (z >= M.panel || (z >= bar[0] && z <= bar[1])) return true;          // lamp panel, cross bar
      if (Math.abs(u) >= h - leg) return true;                                // legs
      return z < bar[0] ? !lower : !upper;                                    // window or filled
    },
    depth: z => Math.max(z >= M.panel ? M.dPan : M.dLeg, minW / s), face: z => M.lean[0] + M.lean[1] * z };
}

function mastMesh(s) {
  const M = MAST, sh = mastShape(s), e = 0.05, zb = M.roof - 1.6;             // legs reach into the stands
  const u0 = -(M.edge[0] + M.edge[1] * zb) - 2 * e, W = Math.ceil(-2 * u0 / e), H = Math.ceil((M.top - zb) / e), N = W * H;
  const B = new Int32Array(N), T = new Int32Array(N), U = 100, OFF = 50;
  for (let r = 0; r < H; r++) {
    const z = M.top - (r + 0.5) * e, t = Math.round((sh.face(z) + OFF) * U), b = Math.round((sh.face(z) - sh.depth(z) + OFF) * U);
    for (let c = 0; c < W; c++) if (sh.solid(u0 + (c + 0.5) * e, z)) { B[r * W + c] = b; T[r * W + c] = t; }
  }
  // lean steps of neighbouring rows must overlap face to face: fixChecker is not needed, columns share full edges
  const mesh = columnMesh(B, T, W, H, e, 1 / U, false);
  return { pos: mesh.pos, idx: mesh.idx, map: (X, Y, Z) => [X + u0, Z - OFF, M.top - H * e + Y] };   // -> [u, v, z]
}

export function makeWeserstadion(sizeMM = 30, hf = WESER) {
  const { W, H, g } = hf, z0 = decodeHF(hf), B = new Int32Array(W * H), T = new Int32Array(W * H);
  for (let r = 0; r < H; r++) for (let c = 0; c < W; c++) T[r * W + c] = z0[(H - 1 - r) * W + c];   // columnMesh: row 0 = north
  const m0 = columnMesh(B, fixChecker(T, W, H), W, H, g, 0.1, false);
  const pos = Array.from(m0.pos), idx = Array.from(m0.idx), mm = mastMesh(sizeMM / (W * g));
  for (const { m, u, n } of MASTS) {
    const o = pos.length / 3;
    for (let v = 0; v < mm.pos.length; v += 3) { const [a, b, z] = mm.map(mm.pos[v], mm.pos[v + 1], mm.pos[v + 2]); pos.push(m[0] + a * u[0] + b * n[0], m[1] + a * u[1] + b * n[1], z); }
    for (let t = 0; t < mm.idx.length; t += 3) idx.push(o + mm.idx[t], o + mm.idx[t + 2], o + mm.idx[t + 1]);   // (u, z, v) is left-handed: flip
  }
  const out = { pos: new Float32Array(pos), idx: new Uint32Array(idx) };
  const min = [Infinity, Infinity, Infinity], max = [-Infinity, -Infinity, -Infinity];
  for (let v = 0; v < out.pos.length; v += 3) for (let a = 0; a < 3; a++) { min[a] = Math.min(min[a], out.pos[v + a]); max[a] = Math.max(max[a], out.pos[v + a]); }
  return { pos: out.pos, idx: out.idx, min, max };
}
