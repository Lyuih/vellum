// Inextensible constant-arc-length page-turning kinematics + diagonal conical corner curl +
// 240Hz damped free-edge harmonic spring (air drag, inertia, gravity droop, stack restitution, thin-paper flutter).

import * as THREE from 'three';
import { ARC_POINTS, ARC_SEGMENTS, ARC_STATIONS, BookCurve, STACK_LAYERS } from './bookCurve';

export const LEAF_ROWS = 22;
export const LEAF_V = new Float32Array(LEAF_ROWS + 1);
for (let j = 0; j <= LEAF_ROWS; j++) {
  LEAF_V[j] = j / LEAF_ROWS;
}

const SWAP_BAND = 0.16;
const CONE_MIN = 0.6;
const CONE_MAX = 1.8;
const FREE_STATION = ARC_STATIONS.findIndex((s) => s > 0.1);

// Corner peel ergonomics (in decimetres: 1 dm = 10 cm)
export const PEEL = {
  tilt: 0.58,
  tiltMax: 0.68,
  turn: 0.45,
  depth: 0.36, // 3.6 cm behind cursor to fold line (inviting tactile dog-ear)
  lift: 0.86, // rad pressed corner lift (~49 deg)
  hover: 0.72, // hover lift ratio (~35 deg unmistakable corner peel)
  cone: 0.9,
  spine: 2.15,
};

// Free-edge harmonic spring constants
const TIP = {
  w0: 21, // rad/s natural frequency
  zeta: 0.28, // damping ratio
  inertia: 0.012,
  drag: 0.044,
  grav: 0.125,
  rest: 0.24, // bounce restitution on stack contact
  most: 0.62, // max tip deflection (rad)
  release: 0.42, // tap turn releases corner grip at 42%
  flutter: 0.042,
};

// Inverse lookup: normalized arc-length s in [0..1] -> fractional station index in [0..ARC_SEGMENTS]
const INV_TAB_N = 1024;
const STATION_FROM_S = new Float32Array(INV_TAB_N + 2);
for (let m = 0, i = 0; m <= INV_TAB_N + 1; m++) {
  const s = Math.min(1, m / INV_TAB_N);
  while (i < ARC_SEGMENTS - 1 && ARC_STATIONS[i + 1] < s) i++;
  const denom = Math.max(1e-6, ARC_STATIONS[i + 1] - ARC_STATIONS[i]);
  STATION_FROM_S[m] = i + Math.max(0, Math.min(1, (s - ARC_STATIONS[i]) / denom));
}
const TIP_WEIGHT = new Float32Array(ARC_POINTS);
for (let i = 0; i < ARC_POINTS; i++) {
  TIP_WEIGHT[i] = Math.pow(ARC_STATIONS[i], 1.6);
}

export const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
export const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
export const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};
export const easeInOutSine = (t: number) => 0.5 - 0.5 * Math.cos(Math.PI * clamp(t, 0, 1));

/** Critically damped spring tracker (Game Programming Gems 4) for silky drag, hover, and settle motion. */
export function smoothDamp(cur: number, target: number, vel: { v: number }, smoothTime: number, dt: number): number {
  const st = Math.max(1e-4, smoothTime);
  const omega = 2 / st;
  const x = omega * dt;
  const exp = 1 / (1 + x + 0.48 * x * x + 0.235 * x * x * x);
  const diff = cur - target;
  const temp = (vel.v + omega * diff) * dt;
  vel.v = (vel.v - omega * temp) * exp;
  return target + (diff + temp) * exp;
}

export interface PaperTurnPhysics {
  flex: number;
  sag: number;
  airy: number;
  ring: number;
}

export interface CurlParams {
  amount: number;
  power: number;
  span: number; // dm (~3.24 dm = 32.4 cm)
  angle: number; // rad diagonal fold tilt
  pivotU: number; // 0..1 across width
  pivotV: number; // 0..1 across height
  cone: number;
}

export function neutralCurl(angle = -0.3, pivotU = 0.62): CurlParams {
  return { amount: 0, power: 0.86, span: 3.24, angle, pivotU, pivotV: 0.5, cone: 0 };
}

export const grabTilt = (gv: number) => PEEL.tilt * Math.sign(gv) * smoothstep(0.12, 0.5, Math.abs(gv));
export const spineSoft = (gu: number) => lerp(PEEL.spine, 1, smoothstep(0.2, 0.85, gu));

/** Build a corner-peel curl profile for hovering, pressing, or dragging at (gu in [0..1], gv in [-0.5..0.5]). */
export function buildCornerCurl(
  pageW: number,
  pageH: number,
  gu: number,
  gv: number,
  tiltAngle: number,
  liftRad: number,
  spanScale = 1,
): CurlParams {
  const span = 3.24 * spanScale;
  const dx = Math.cos(tiltAngle);
  const dy = Math.sin(tiltAngle);
  const px = Math.min(gu, 0.97) * pageW - PEEL.depth * dx;
  const py = clamp(gv, -0.5, 0.5) * pageH - PEEL.depth * dy;
  let far = 0.05;
  for (const cy of [-0.5, 0.5]) {
    far = Math.max(far, (pageW - px) * dx + (cy * pageH - py) * dy);
  }
  return {
    amount: liftRad * Math.pow(span / far, 0.86),
    power: 0.86,
    span,
    angle: tiltAngle,
    pivotU: px / pageW,
    pivotV: py / pageH + 0.5,
    cone: PEEL.cone * Math.min(1, Math.abs(tiltAngle) / PEEL.tilt),
  };
}

export interface TipSpring {
  b: number;
  bv: number;
  a: number;
  w: number;
  al: number;
  over: number;
  fl: number;
  phase: number;
}

export function createTipSpring(initialT: number): TipSpring {
  return { b: 0, bv: 0, a: Math.PI * initialT, w: 0, al: 0, over: 0, fl: 0, phase: Math.random() * 6.283 };
}

/**
 * 240Hz sub-stepped free-edge spring integration:
 *  - While `heldBend !== null` (drag or initial tap lift), tracks the hand's corner lift smoothly.
 *  - Once released, responds dynamically to inertia, air drag, gravity droop, thin-paper flutter, and stack bounce!
 */
export function stepTipSpring(
  T: TipSpring,
  t: number,
  dt: number,
  clockSec: number,
  phys: PaperTurnPhysics,
  heldBend: number | null,
  isDrag: boolean,
): number {
  const a = Math.PI * clamp(t, 0, 1);
  if (dt <= 0) return T.b + T.fl;

  const w = (a - T.a) / dt;
  T.al += ((w - T.w) / dt - T.al) * 0.6;
  T.a = a;
  T.w = w;

  if (heldBend !== null) {
    const b = isDrag ? T.b + (heldBend - T.b) * (1 - Math.exp(-dt / 0.045)) : heldBend;
    T.bv = (b - T.b) / dt;
    T.b = b;
    T.fl = 0;
    return T.b;
  }

  const w0 = TIP.w0 * phys.ring;
  const most = TIP.most * clamp(Math.pow(phys.sag, 0.5), 0.6, 1.7);
  const push = most * Math.tanh((TIP.inertia * Math.pow(phys.sag, 0.5) * T.al + TIP.drag * Math.pow(phys.airy, 0.6) * w) / most);
  const inAir = Math.sin(a);
  const droop = TIP.grav * phys.sag * inAir;

  // Delicate high-frequency flutter on supple light papers (newsprint) moving rapidly through air
  T.fl =
    TIP.flutter *
    Math.max(0, phys.airy - 0.8) *
    Math.min(1, Math.abs(w) / 5.5) *
    inAir *
    (Math.sin(58.4 * clockSec + T.phase) + 0.6 * Math.sin(88.6 * clockSec + 1.7 * T.phase));

  const K = w0 * w0;
  const C = 2 * TIP.zeta * w0;
  const steps = Math.max(1, Math.ceil(dt / (1 / 240)));
  const h = dt / steps;
  for (let i = 0; i < steps; i++) {
    T.bv += (-K * T.b - C * T.bv - K * push - K * droop * Math.cos(a)) * h;
    T.b += T.bv * h;
    // Physical stack limits with subtle elastic restitution bounce
    if (a + T.b < 0) {
      T.b = -a;
      if (T.bv < 0) T.bv = -TIP.rest * T.bv;
    } else if (a + T.b > Math.PI) {
      T.b = Math.PI - a;
      if (T.bv > 0) T.bv = -TIP.rest * T.bv;
    }
  }
  return T.b + T.fl;
}

export const AUTO_RELEASE_TAU = TIP.release;

interface RestingChain {
  x0: number;
  z0: number;
  A: Float32Array;
  dx: Float32Array;
  dz: Float32Array;
}

const _restChains: [RestingChain, RestingChain] = [0, 1].map(() => ({
  x0: 0,
  z0: 0,
  A: new Float32Array(ARC_POINTS),
  dx: new Float32Array(ARC_POINTS),
  dz: new Float32Array(ARC_POINTS),
})) as [RestingChain, RestingChain];

const _bx = new Float32Array(ARC_POINTS);
const _bz = new Float32Array(ARC_POINTS);
const _tx = new Float32Array(ARC_POINTS);
const _tz = new Float32Array(ARC_POINTS);
let _along = new Float32Array(512);
let _out = new Float32Array(512);

function extractRestingChains(curve: BookCurve) {
  const o = STACK_LAYERS * ARC_POINTS;
  for (let sd = 0; sd < 2; sd++) {
    const S = curve.side[sd];
    const C = _restChains[sd];
    let x = (C.x0 = S.X[o]);
    let z = (C.z0 = S.Z[o]);
    C.A[0] = S.A[o];
    C.dx[0] = 0;
    C.dz[0] = 0;
    for (let i = 1; i < ARC_POINTS; i++) {
      C.A[i] = S.A[o + i];
      const ds = (ARC_STATIONS[i] - ARC_STATIONS[i - 1]) * curve.pageW;
      const a = (C.A[i - 1] + C.A[i]) * 0.5;
      x += Math.cos(a) * ds;
      z += Math.sin(a) * ds;
      C.dx[i] = S.X[o + i] - x;
      C.dz[i] = S.Z[o + i] - z;
    }
  }
}

/** Compact 2D-projected shadow sample strip for fast real-time soft shadow rendering. */
export interface LeafShadowGrid {
  cols: number;
  rows: number;
  /** Packed (x, y, zLift) per sample vertex in world book coordinates */
  pts: Float32Array;
  maxLift: number;
}

export function createLeafShadowGrid(cols = 15, rows = 11): LeafShadowGrid {
  return { cols, rows, pts: new Float32Array(cols * rows * 3), maxLift: 0 };
}

/**
 * Deform a double-sided turning/hovering leaf geometry (`ARC_SEGMENTS x LEAF_ROWS`) along a strictly
 * inextensible constant-arc-length hinged chain + conical corner roll, guaranteeing zero clipping over
 * resting stacks and stacked multi-leaf clearance via `overR` / `overL`.
 */
export function deformTurningLeaf(
  geo: THREE.BufferGeometry,
  curve: BookCurve,
  t: number,
  bend: number,
  curl: CurlParams,
  overR = 0,
  overL = 0,
  shadowOut?: LeafShadowGrid,
): number {
  extractRestingChains(curve);
  const [R, L] = _restChains;
  const pageW = curve.pageW;
  const pageH = curve.pageH;
  const clampedT = clamp(t, 0, 1);

  // Layer-aware vertical clearance so stacked airborne leaves & resting pages never intersect or z-fight
  const layerOrder = clampedT < 0.5 ? overR : overL;
  const eps = 0.0068 + 0.0042 * layerOrder;

  let x = lerp(R.x0, L.x0, clampedT);
  let z = lerp(R.z0, L.z0, clampedT) + eps;
  let a0 = lerp(R.A[0], L.A[0], clampedT);
  _bx[0] = x;
  _bz[0] = z;

  for (let i = 1; i < ARC_POINTS; i++) {
    const a1 = lerp(R.A[i], L.A[i], clampedT) + bend * TIP_WEIGHT[i];
    const ds = (ARC_STATIONS[i] - ARC_STATIONS[i - 1]) * pageW;
    const a = (a0 + a1) * 0.5;
    x += Math.cos(a) * ds;
    z += Math.sin(a) * ds;
    a0 = a1;
    _bx[i] = x + lerp(R.dx[i], L.dx[i], clampedT);
    _bz[i] = z + lerp(R.dz[i], L.dz[i], clampedT);

    const floorZ = curve.topHeightAt(_bx[i]) + eps;
    if (_bz[i] < floorZ) {
      if (i >= FREE_STATION) z += floorZ - _bz[i];
      _bz[i] = floorZ;
    }
  }

  for (let i = 0; i < ARC_POINTS; i++) {
    const ia = Math.max(0, i - 1);
    const ib = Math.min(ARC_SEGMENTS, i + 1);
    const len = Math.hypot(_bx[ib] - _bx[ia], _bz[ib] - _bz[ia]) || 1;
    _tx[i] = (_bx[ib] - _bx[ia]) / len;
    _tz[i] = (_bz[ib] - _bz[ia]) / len;
  }

  // Conical corner roll (unrolls smoothly across upright t = 0.5 so fold always curls away from underlying stack)
  const up = clampedT < 0.5 ? 1 : -1;
  const swap = Math.min(1, Math.abs(clampedT - 0.5) / SWAP_BAND);
  const amount = curl.amount * swap * swap * (3 - 2 * swap);
  const hasCurl = amount > 0.002;
  const cone = curl.cone || 0;
  let step = 0.05;
  let dx = 1;
  let dy = 0;
  let px = 0;
  let py = 0;
  let ex = 0;
  let ey = 0;

  if (hasCurl) {
    step = curl.span / 64;
    const stepsN = Math.ceil((Math.hypot(pageW, pageH) + step * 2) / (step * (cone ? CONE_MIN : 1))) + 2;
    if (_along.length < stepsN + 1) {
      _along = new Float32Array(stepsN + 1);
      _out = new Float32Array(stepsN + 1);
    }
    _along[0] = 0;
    _out[0] = 0;
    for (let k = 1; k <= stepsN; k++) {
      const ang = Math.min(amount * Math.pow(((k - 0.5) * step) / curl.span, curl.power), Math.PI);
      _along[k] = _along[k - 1] + Math.cos(ang) * step;
      _out[k] = _out[k - 1] + Math.sin(ang) * step;
    }
    dx = Math.cos(curl.angle);
    dy = Math.sin(curl.angle);
    px = curl.pivotU * pageW;
    py = (curl.pivotV - 0.5) * pageH;
    ex = (Math.abs(dy) * cone) / pageH;
    ey = (-dx * Math.sign(dy || 1) * cone) / pageH;
  }

  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  let maxLift = 0;

  for (let j = 0; j <= LEAF_ROWS; j++) {
    const v = 1 - LEAF_V[j]; // 1 at top (+H/2), 0 at bottom (-H/2)
    const y0 = (v - 0.5) * pageH;
    for (let i = 0; i < ARC_POINTS; i++) {
      const idx = j * ARC_POINTS + i;
      const u = ARC_STATIONS[i];
      const x0 = u * pageW;
      const xi = hasCurl ? (x0 - px) * dx + (y0 - py) * dy : 0;

      let wx: number;
      let wy: number;
      let wz: number;
      if (xi <= 0) {
        wx = _bx[i];
        wy = y0;
        wz = _bz[i];
      } else {
        const g = cone ? clamp(Math.exp((x0 - px) * ex + (y0 - py) * ey), CONE_MIN, CONE_MAX) : 1;
        const f = xi / (step * g);
        const k = Math.min(_along.length - 2, Math.floor(f));
        const frac = f - k;
        const way = g * lerp(_along[k], _along[k + 1], frac) - xi;
        const o = g * lerp(_out[k], _out[k + 1], frac) * up;
        const sIdx = clamp((x0 + dx * way) / pageW, 0, 1) * INV_TAB_N;
        const m = sIdx | 0;
        const stFrac = Math.min(lerp(STATION_FROM_S[m], STATION_FROM_S[m + 1], sIdx - m), ARC_SEGMENTS - 1e-4);
        const b = stFrac | 0;
        const h = stFrac - b;
        wx = lerp(_bx[b], _bx[b + 1], h) - lerp(_tz[b], _tz[b + 1], h) * o;
        wy = y0 + dy * way;
        wz = lerp(_bz[b], _bz[b + 1], h) + lerp(_tx[b], _tx[b + 1], h) * o;
        const floorZ = curve.topHeightAt(wx) + eps;
        if (wz < floorZ) wz = floorZ;
      }

      const lift = Math.max(0, wz - curve.topHeightAt(wx) - eps);
      if (lift > maxLift) maxLift = lift;

      pos.setXYZ(idx, wx, wy, wz);
      uv.setXY(idx, u, v);
    }
  }

  pos.needsUpdate = true;
  uv.needsUpdate = true;
  geo.computeVertexNormals();

  // Subsample the deformed 3D sheet into the compact 2D shadow grid (denser toward outer fore-edge for crisp corner shadows!)
  if (shadowOut) {
    shadowOut.maxLift = maxLift;
    const { cols, rows, pts } = shadowOut;
    for (let r = 0; r < rows; r++) {
      const j = Math.round((r / (rows - 1)) * LEAF_ROWS);
      for (let c = 0; c < cols; c++) {
        // Mild bias toward outer fore-edge (i -> ARC_SEGMENTS) so hover corner peels have high spatial fidelity
        const cf = c / (cols - 1);
        const biased = 1 - Math.pow(1 - cf, 1.35);
        const i = Math.round(biased * ARC_SEGMENTS);
        const vIdx = j * ARC_POINTS + i;
        const pxW = pos.getX(vIdx);
        const pyW = pos.getY(vIdx);
        const pzW = pos.getZ(vIdx);
        const lift = Math.max(0, pzW - curve.topHeightAt(pxW) - eps * 0.5);
        const outIdx = (r * cols + c) * 3;
        pts[outIdx] = pxW;
        pts[outIdx + 1] = pyW;
        pts[outIdx + 2] = lift;
      }
    }
  }

  return maxLift;
}
