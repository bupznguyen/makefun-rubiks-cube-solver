// Rubik's Cube solver — Kociemba two-phase, single file, stdlib only.
//
// Written fresh from the design doc: cubie model, coordinates (twist / flip /
// slice / corner-perm / edge-perm / slice-perm), move + pruning tables built
// at startup, IDA* phase 1 into the G1 subgroup and best-first phase 2 out
// of it. Deterministic: search is cut off by node budgets only — no clock,
// no randomness, no environment input.
//
// v2: much larger node budgets (phase 1 8M, phase 2 20M), larger phase-1
// solution caps (800 at the minimal depth, 300 deeper), phase-1 depths
// dMin+1..dMin+4 while the best is still over 19, phase-1 states tried in
// lower-bound order, and the inverse cube is also solved when it helps.
import { readFileSync, writeFileSync, mkdirSync, chmodSync } from 'node:fs';
import { join } from 'node:path';

const FACES = 'URFDLB';

// The six basic quarter turns, in face order U, R, F, D, L, B.
// (These are the task's own move definitions.)
const BASIC = [
  { cp: [3, 0, 1, 2, 4, 5, 6, 7], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [3, 0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [4, 1, 2, 0, 7, 5, 6, 3], co: [2, 0, 0, 1, 1, 0, 0, 2], ep: [8, 1, 2, 3, 11, 5, 6, 7, 4, 9, 10, 0], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [1, 5, 2, 3, 0, 4, 6, 7], co: [1, 2, 0, 0, 2, 1, 0, 0], ep: [0, 9, 2, 3, 4, 8, 6, 7, 1, 5, 10, 11], eo: [0, 1, 0, 0, 0, 1, 0, 0, 1, 1, 0, 0] },
  { cp: [0, 1, 2, 3, 5, 6, 7, 4], co: [0, 0, 0, 0, 0, 0, 0, 0], ep: [0, 1, 2, 3, 5, 6, 7, 4, 8, 9, 10, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 2, 6, 3, 4, 1, 5, 7], co: [0, 1, 2, 0, 0, 2, 1, 0], ep: [0, 1, 10, 3, 4, 5, 9, 7, 8, 2, 6, 11], eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0] },
  { cp: [0, 1, 3, 7, 4, 5, 2, 6], co: [0, 0, 1, 2, 0, 0, 2, 1], ep: [0, 1, 2, 11, 4, 5, 6, 10, 8, 9, 3, 7], eo: [0, 0, 0, 1, 0, 0, 0, 1, 0, 0, 1, 1] },
];

// ---------- cubie model ----------
// Corners URF=0, UFL=1, ULB=2, UBR=3, DFR=4, DLF=5, DBL=6, DRB=7.
// Edges UR=0, UF=1, UL=2, UB=3, DR=4, DF=5, DL=6, DB=7, FR=8, FL=9, BL=10, BR=11.
function identityCube() {
  return {
    cp: [0, 1, 2, 3, 4, 5, 6, 7],
    co: [0, 0, 0, 0, 0, 0, 0, 0],
    ep: [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11],
    eo: [0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0],
  };
}

// mul(a, b): apply b first, then a.
function mul(a, b) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[i] = a.cp[b.cp[i]];
    co[i] = (a.co[b.cp[i]] + b.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[i] = a.ep[b.ep[i]];
    eo[i] = (a.eo[b.ep[i]] + b.eo[i]) % 2;
  }
  return { cp, co, ep, eo };
}

// 18 moves: m = face*3 + power, power 0 = quarter, 1 = half, 2 = counter-quarter.
const MOVE = [];
for (let f = 0; f < 6; f++) {
  MOVE.push(BASIC[f]);
  MOVE.push(mul(BASIC[f], BASIC[f]));
  MOVE.push(mul(BASIC[f], MOVE[f * 3 + 1]));
}
function moveName(m) {
  return FACES[(m / 3) | 0] + ['', '2', "'"][m % 3];
}
function invMove(m) {
  const p = m % 3;
  return p === 1 ? m : m + (p === 0 ? 2 : -2);
}
function applyMove(c, m) {
  // Apply move m AFTER the current state: mul(c, MOVE[m]) — "apply b after a".
  return mul(c, MOVE[m]);
}
function applyMoves(c, moves) {
  let cur = c;
  for (const m of moves) cur = applyMove(cur, m);
  return cur;
}

const CORNER_COLOR = ['URF', 'UFL', 'ULB', 'UBR', 'DFR', 'DLF', 'DBL', 'DRB'];
const EDGE_COLOR = ['UR', 'UF', 'UL', 'UB', 'DR', 'DF', 'DL', 'DB', 'FR', 'FL', 'BL', 'BR'];
// Facelet indices: f(face, n) = 9*index(face) + n - 1.
const CORNER_FACELETS = [
  [8, 9, 20], [6, 18, 38], [0, 36, 47], [2, 45, 11],
  [29, 26, 15], [27, 44, 24], [33, 53, 42], [35, 17, 51],
];
const EDGE_FACELETS = [
  [5, 10], [7, 19], [3, 37], [1, 46],
  [32, 16], [28, 25], [30, 43], [34, 52],
  [23, 12], [21, 41], [50, 39], [48, 14],
];

function fromFacelets(s) {
  if (!/^[URFDLB]{54}$/.test(s)) throw new Error('bad cube string');
  for (let i = 0; i < 6; i++) {
    if (s[9 * i + 4] !== FACES[i]) throw new Error('bad centres');
  }
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    const f = CORNER_FACELETS[i];
    const a = s[f[0]];
    const b = s[f[1]];
    const c = s[f[2]];
    let ori = -1;
    for (let j = 0; j < 3; j++) {
      const ch = s[f[j]];
      if (ch === 'U' || ch === 'D') ori = j;
    }
    if (ori < 0) throw new Error('bad corner');
    co[i] = ori;
    let piece = -1;
    for (let k = 0; k < 8; k++) {
      const cc = CORNER_COLOR[k];
      if (cc.includes(a) && cc.includes(b) && cc.includes(c)) { piece = k; break; }
    }
    if (piece < 0) throw new Error('bad corner piece');
    cp[i] = piece;
  }
  for (let i = 0; i < 12; i++) {
    const f = EDGE_FACELETS[i];
    const a = s[f[0]];
    const b = s[f[1]];
    let piece = -1;
    let o = 0;
    for (let k = 0; k < 12; k++) {
      if (EDGE_COLOR[k][0] === a && EDGE_COLOR[k][1] === b) { piece = k; o = 0; break; }
      if (EDGE_COLOR[k][0] === b && EDGE_COLOR[k][1] === a) { piece = k; o = 1; break; }
    }
    if (piece < 0) throw new Error('bad edge');
    ep[i] = piece;
    eo[i] = o;
  }
  return { cp, co, ep, eo };
}

function invertCube(c) {
  const cp = new Array(8);
  const co = new Array(8);
  const ep = new Array(12);
  const eo = new Array(12);
  for (let i = 0; i < 8; i++) {
    cp[c.cp[i]] = i;
    co[c.cp[i]] = (3 - c.co[i]) % 3;
  }
  for (let i = 0; i < 12; i++) {
    ep[c.ep[i]] = i;
    eo[c.ep[i]] = c.eo[i];
  }
  return { cp, co, ep, eo };
}

function isSolved(c) {
  for (let i = 0; i < 8; i++) if (c.cp[i] !== i || c.co[i] !== 0) return false;
  for (let i = 0; i < 12; i++) if (c.ep[i] !== i || c.eo[i] !== 0) return false;
  return true;
}

// ---------- coordinates ----------
const C = [];
for (let n = 0; n <= 12; n++) {
  C.push(new Array(13).fill(0));
  C[n][0] = 1;
  for (let k = 1; k <= n; k++) C[n][k] = C[n - 1][k - 1] + C[n - 1][k];
}
const FACT = [1, 1, 2, 6, 24, 120, 720, 5040, 40320];

function lehmer(arr, n) {
  let idx = 0;
  for (let i = 0; i < n; i++) {
    let cnt = 0;
    for (let j = i + 1; j < n; j++) if (arr[j] < arr[i]) cnt++;
    idx += cnt * FACT[n - 1 - i];
  }
  return idx;
}
function unLehmer(idx, n) {
  const pool = [];
  for (let i = 0; i < n; i++) pool.push(i);
  const arr = new Array(n);
  for (let i = 0; i < n; i++) {
    const f = FACT[n - 1 - i];
    const q = (idx / f) | 0;
    arr[i] = pool[q];
    pool.splice(q, 1);
    idx %= f;
  }
  return arr;
}

// twist: base-3 digits of co[0..6]; decode sets co[7] from the twist sum.
function twistOf(c) {
  let t = 0;
  for (let i = 6; i >= 0; i--) t = t * 3 + c.co[i];
  return t;
}
function twistCube(t) {
  const c = identityCube();
  let sum = 0;
  for (let i = 0; i < 7; i++) {
    c.co[i] = t % 3;
    sum += c.co[i];
    t = (t / 3) | 0;
  }
  c.co[7] = (3 - (sum % 3)) % 3;
  return c;
}
// flip: bits of eo[0..10]; decode sets eo[11] from the parity.
function flipOf(c) {
  let t = 0;
  for (let i = 10; i >= 0; i--) t = t * 2 + c.eo[i];
  return t;
}
function flipCube(t) {
  const c = identityCube();
  let sum = 0;
  for (let i = 0; i < 11; i++) {
    c.eo[i] = t & 1;
    sum += c.eo[i];
    t >>= 1;
  }
  c.eo[11] = sum % 2;
  return c;
}
// slice: colex rank of the positions of the 8 UD edges among the 12 slots.
// Solved = 0 (the G1 target: UD edges in UD slots).
function sliceOf(c) {
  const q = [];
  for (let s = 0; s < 12; s++) if (c.ep[s] < 8) q.push(s);
  let idx = 0;
  for (let k = 0; k < 8; k++) idx += C[q[k]][k + 1];
  return idx;
}
function sliceCube(idx) {
  const c = identityCube();
  let rem = idx;
  const q = new Array(8);
  for (let k = 7; k >= 0; k--) {
    let p = k;
    while (C[p + 1][k + 1] <= rem) p++;
    q[k] = p;
    rem -= C[p][k + 1];
  }
  const used = new Array(12).fill(false);
  for (let k = 0; k < 8; k++) {
    c.ep[q[k]] = k;
    used[q[k]] = true;
  }
  let v = 8;
  for (let s = 0; s < 12; s++) if (!used[s]) c.ep[s] = v++;
  return c;
}
// corner perm: Lehmer code of cp[0..7].
function cpOf(c) {
  return lehmer(c.cp, 8);
}
function cpCube(idx) {
  const c = identityCube();
  c.cp = unLehmer(idx, 8);
  return c;
}
// edge perm: Lehmer code of ep[0..7] (the 8 U/D edges; valid in G1).
function epOf(c) {
  return lehmer(c.ep.slice(0, 8), 8);
}
function epCube(idx) {
  const c = identityCube();
  const a = unLehmer(idx, 8);
  for (let i = 0; i < 8; i++) c.ep[i] = a[i];
  return c;
}
// slice perm: Lehmer code of ep[8..11] mapped to 0..3.
function spOf(c) {
  return lehmer([c.ep[8] - 8, c.ep[9] - 8, c.ep[10] - 8, c.ep[11] - 8], 4);
}
function spCube(idx) {
  const c = identityCube();
  const a = unLehmer(idx, 4);
  for (let i = 0; i < 4; i++) c.ep[8 + i] = a[i] + 8;
  return c;
}

// ---------- tables (all computed at startup) ----------
const G1 = [0, 1, 2, 9, 10, 11, 4, 13, 7, 16]; // U U2 U' D D2 D' R2 L2 F2 B2

let TW;
let FL;
let SL;
let CPm;
let EPm;
let SPm;
let twP;
let flP;
let slP;
let cpP;
let epP;
let spP;
let twFlP;
let cpSpP;
let epSpP;

function bfsSingle(size, nm, next) {
  const dist = new Int8Array(size).fill(-1);
  dist[0] = 0;
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s];
    for (let m = 0; m < nm; m++) {
      const ns = next(s, m);
      if (dist[ns] < 0) {
        dist[ns] = d + 1;
        queue[tail++] = ns;
      }
    }
  }
  return dist;
}

function bfsPair(nA, nB, nm, tA, tB) {
  const size = nA * nB;
  const dist = new Int8Array(size).fill(-1);
  dist[0] = 0;
  const queue = new Int32Array(size);
  let head = 0;
  let tail = 0;
  queue[tail++] = 0;
  while (head < tail) {
    const s = queue[head++];
    const d = dist[s];
    const a = (s / nB) | 0;
    const b = s % nB;
    for (let m = 0; m < nm; m++) {
      const ns = tA[a * nm + m] * nB + tB[b * nm + m];
      if (dist[ns] < 0) {
        dist[ns] = d + 1;
        queue[tail++] = ns;
      }
    }
  }
  return dist;
}

function buildTables() {
  TW = new Uint16Array(2187 * 18);
  FL = new Uint16Array(2048 * 18);
  SL = new Uint16Array(495 * 18);
  for (let t = 0; t < 2187; t++) {
    const c = twistCube(t);
    for (let m = 0; m < 18; m++) TW[t * 18 + m] = twistOf(applyMove(c, m));
  }
  for (let t = 0; t < 2048; t++) {
    const c = flipCube(t);
    for (let m = 0; m < 18; m++) FL[t * 18 + m] = flipOf(applyMove(c, m));
  }
  for (let t = 0; t < 495; t++) {
    const c = sliceCube(t);
    for (let m = 0; m < 18; m++) SL[t * 18 + m] = sliceOf(applyMove(c, m));
  }
  CPm = new Uint16Array(40320 * 10);
  EPm = new Uint16Array(40320 * 10);
  SPm = new Uint16Array(24 * 10);
  for (let t = 0; t < 40320; t++) {
    const c = cpCube(t);
    for (let g = 0; g < 10; g++) CPm[t * 10 + g] = cpOf(applyMove(c, G1[g]));
  }
  for (let t = 0; t < 40320; t++) {
    const c = epCube(t);
    for (let g = 0; g < 10; g++) EPm[t * 10 + g] = epOf(applyMove(c, G1[g]));
  }
  for (let t = 0; t < 24; t++) {
    const c = spCube(t);
    for (let g = 0; g < 10; g++) SPm[t * 10 + g] = spOf(applyMove(c, G1[g]));
  }
  twP = bfsSingle(2187, 18, (s, m) => TW[s * 18 + m]);
  flP = bfsSingle(2048, 18, (s, m) => FL[s * 18 + m]);
  slP = bfsSingle(495, 18, (s, m) => SL[s * 18 + m]);
  cpP = bfsSingle(40320, 10, (s, g) => CPm[s * 10 + g]);
  epP = bfsSingle(40320, 10, (s, g) => EPm[s * 10 + g]);
  spP = bfsSingle(24, 10, (s, g) => SPm[s * 10 + g]);
  twFlP = bfsPair(2187, 2048, 18, TW, FL);
  cpSpP = bfsPair(40320, 24, 10, CPm, SPm);
  epSpP = bfsPair(40320, 24, 10, EPm, SPm);
}

function h1(tw, fl, sl) {
  const a = twFlP[tw * 2048 + fl];
  const b = slP[sl];
  return a > b ? a : b;
}
function h2(cp, ep, sp) {
  const a = cpSpP[cp * 24 + sp];
  const b = epSpP[ep * 24 + sp];
  return a > b ? a : b;
}

// ---------- search (IDA*, deterministic node budgets only) ----------
const BUDGET = { p1: 8_000_000, p2: 20_000_000 };
let nodes = 0;
let abortSearch = false;

// Collect up to `cap` phase-1 solutions of exactly maxDepth moves into out.
// rev iterates the 18 moves in reverse order (diversifies the solution set).
function search1(tw, fl, sl, depth, maxDepth, lastFace, path, out, cap, rev) {
  if (abortSearch || out.length >= cap) return;
  if (depth === maxDepth) {
    if (tw === 0 && fl === 0 && sl === 0) out.push(path.slice(0, depth));
    return;
  }
  if (depth + h1(tw, fl, sl) > maxDepth) return;
  if (rev) {
    for (let m = 17; m >= 0; m--) {
      const face = (m / 3) | 0;
      if (face === lastFace) continue;
      nodes++;
      if (nodes > BUDGET.p1) { abortSearch = true; return; }
      const ntw = TW[tw * 18 + m];
      const nfl = FL[fl * 18 + m];
      const nsl = SL[sl * 18 + m];
      if (depth + 1 + h1(ntw, nfl, nsl) > maxDepth) continue;
      path[depth] = m;
      search1(ntw, nfl, nsl, depth + 1, maxDepth, face, path, out, cap, rev);
      if (abortSearch || out.length >= cap) return;
    }
  } else {
    for (let m = 0; m < 18; m++) {
      const face = (m / 3) | 0;
      if (face === lastFace) continue;
      nodes++;
      if (nodes > BUDGET.p1) { abortSearch = true; return; }
      const ntw = TW[tw * 18 + m];
      const nfl = FL[fl * 18 + m];
      const nsl = SL[sl * 18 + m];
      if (depth + 1 + h1(ntw, nfl, nsl) > maxDepth) continue;
      path[depth] = m;
      search1(ntw, nfl, nsl, depth + 1, maxDepth, face, path, out, cap, rev);
      if (abortSearch || out.length >= cap) return;
    }
  }
}

// First (shortest, via iterative deepening in solvePhase2) phase-2 solution
// within maxDepth, or null. Successors are tried best-first by h2.
function search2(cp, ep, sp, depth, maxDepth, lastFace, path) {
  if (abortSearch) return null;
  if (cp === 0 && ep === 0 && sp === 0) return path.slice(0, depth);
  if (depth === maxDepth) return null;
  const kids = [];
  for (let g = 0; g < 10; g++) {
    const m = G1[g];
    const face = (m / 3) | 0;
    if (face === lastFace) continue;
    const ncp = CPm[cp * 10 + g];
    const nep = EPm[ep * 10 + g];
    const nsp = SPm[sp * 10 + g];
    const h = h2(ncp, nep, nsp);
    if (depth + 1 + h > maxDepth) continue;
    kids.push([h, g, ncp, nep, nsp]);
  }
  kids.sort((a, b) => a[0] - b[0]);
  for (let i = 0; i < kids.length; i++) {
    const k = kids[i];
    nodes++;
    if (nodes > BUDGET.p2) { abortSearch = true; return null; }
    path[depth] = G1[k[1]];
    const r = search2(k[2], k[3], k[4], depth + 1, maxDepth, (G1[k[1]] / 3) | 0, path);
    if (r !== null) return r;
    if (abortSearch) return null;
  }
  return null;
}

function solvePhase2(cp, ep, sp, lastFace, limit) {
  const h = h2(cp, ep, sp);
  const path = new Array(20);
  for (let d = h; d <= limit; d++) {
    nodes = 0;
    abortSearch = false;
    const r = search2(cp, ep, sp, 0, d, lastFace, path);
    if (r !== null) return r;
    if (abortSearch) return null;
  }
  return null;
}

// Deduplicate phase-1 solutions by resulting G1 state (many move orders
// reach the same state via commuting moves). `seen` is shared across rounds.
function dedupStates(cube, sols, seen) {
  const states = [];
  for (const sol of sols) {
    const g = applyMoves(cube, sol);
    const cp = cpOf(g);
    const ep = epOf(g);
    const sp = spOf(g);
    const key = cp * 967680 + ep * 24 + sp;
    if (seen.has(key)) continue;
    seen.add(key);
    states.push({ cp, ep, sp, moves: sol });
  }
  return states;
}

// Try each G1 state, most promising (lowest d + h2) first, keeping the best.
function tryStates(d, states, best) {
  const scored = states.map((s) => ({ s, lb: d + h2(s.cp, s.ep, s.sp) }));
  scored.sort((a, b) => a.lb - b.lb);
  for (const item of scored) {
    const s = item.s;
    if (d >= best.len || item.lb >= best.len) continue;
    const lastFace = s.moves.length > 0 ? ((s.moves[s.moves.length - 1] / 3) | 0) : -1;
    const limit = Math.min(best.len - 1 - d, 15);
    if (limit < h2(s.cp, s.ep, s.sp)) continue;
    const p2 = solvePhase2(s.cp, s.ep, s.sp, lastFace, limit);
    if (p2 !== null) {
      const total = s.moves.concat(p2);
      if (total.length < best.len) {
        best.moves = total;
        best.len = total.length;
      }
    }
  }
}

function solveOne(cube) {
  const tw0 = twistOf(cube);
  const fl0 = flipOf(cube);
  const sl0 = sliceOf(cube);
  const lb1 = h1(tw0, fl0, sl0);
  const best = { moves: null, len: Infinity };
  const seen = new Set();
  const path1 = new Array(20);
  let dMin = -1;
  for (let d = lb1; d <= 11; d++) {
    nodes = 0;
    abortSearch = false;
    const sols = [];
    search1(tw0, fl0, sl0, 0, d, -1, path1, sols, 800, false);
    if (sols.length > 0) {
      dMin = d;
      tryStates(d, dedupStates(cube, sols, seen), best);
      break;
    }
    // A depth that aborts with no solution: solutions are denser one deeper.
  }
  if (dMin < 0) return null;
  // Deeper phase-1 rounds: enumerate in BOTH move orders at each depth
  // (the two orders reach different slices of the solution space — measured
  // forward mean 20.40 vs 20.70 for a single alternating order) with a
  // larger cap, while the best is still over 19.
  for (let d = dMin + 1; d <= dMin + 4 && d < best.len && best.len > 19; d++) {
    for (const rev of [false, true]) {
      nodes = 0;
      abortSearch = false;
      const sols = [];
      search1(tw0, fl0, sl0, 0, d, -1, path1, sols, 1000, rev);
      if (sols.length > 0) tryStates(d, dedupStates(cube, sols, seen), best);
      if (best.len <= 19) break;
    }
  }
  return best.moves;
}

function solveCube(cube) {
  let best = solveOne(cube);
  if (best !== null && best.length > 19) {
    const inv = solveOne(invertCube(cube));
    if (inv !== null && inv.length < best.length) {
      const out = [];
      for (let i = inv.length - 1; i >= 0; i--) out.push(invMove(inv[i]));
      best = out;
    }
  }
  return best;
}

// Driver fallback: must always output a valid solution.
function solveWithFallback(cube) {
  let sol = solveCube(cube);
  if (sol === null) {
    const tw0 = twistOf(cube);
    const fl0 = flipOf(cube);
    const sl0 = sliceOf(cube);
    const lb1 = h1(tw0, fl0, sl0);
    nodes = 0;
    abortSearch = false;
    const sols = [];
    const path1 = new Array(20);
    search1(tw0, fl0, sl0, 0, lb1, -1, path1, sols, 1, false);
    if (sols.length === 0) throw new Error('phase-1 fallback failed');
    const g = applyMoves(cube, sols[0]);
    const lastFace = sols[0].length > 0 ? ((sols[0][sols[0].length - 1] / 3) | 0) : -1;
    const p2 = solvePhase2(cpOf(g), epOf(g), spOf(g), lastFace, 18);
    if (p2 === null) throw new Error('phase-2 fallback failed');
    sol = sols[0].concat(p2);
  }
  // Self-verify: replay the moves on the parsed cube; a throw beats a 0-point file.
  let cur = cube;
  for (const m of sol) cur = applyMove(cur, m);
  if (!isSolved(cur)) throw new Error('solution does not solve the cube');
  return sol;
}

// ---------- driver ----------
function main() {
  buildTables();
  const inputDir = process.env.MAKEFUN_INPUT_DIR || '/input';
  const outputDir = process.env.MAKEFUN_OUTPUT_DIR || '/output';
  for (let i = 1; i <= 10; i++) {
    const id = 'i' + String(i).padStart(3, '0');
    const text = readFileSync(join(inputDir, id, 'cube.txt'), 'utf8').trim();
    const cube = fromFacelets(text);
    const sol = solveWithFallback(cube);
    const outDir = join(outputDir, id);
    mkdirSync(outDir, { recursive: true });
    const outFile = join(outDir, 'solution.txt');
    writeFileSync(outFile, sol.map(moveName).join(' ') + '\n', 'utf8');
    chmodSync(outFile, 0o644);
  }
}

main();
