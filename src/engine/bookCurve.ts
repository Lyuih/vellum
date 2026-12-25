// Constant-arc-length physical book block cross-section solver.
//
// Coordinate frame (units = decimetres, matching Vellum's bookMesh scale):
//   x: across the open spread (+ right, - left), spine gutter near x = 0
//   z: elevation above the inner surface of the resting cover boards (z = 0)
//
// Every sheet maintains exact constant arc length `pageW` across densely packed stations near the gutter,
// producing an authentic deep binding valley, smooth convex arch, natural fanned fore-edge slope, and
// smooth continuous opening/closing interpolation `openness in [0 .. 1]`.

export const STACK_LAYERS = 12;
export const ARC_SEGMENTS = 44;
export const ARC_POINTS = ARC_SEGMENTS + 1;

const DEG = Math.PI / 180;

/** Non-uniform arc-length stations along a page [0..1], densely concentrated near the curved spine gutter. */
export const ARC_STATIONS = new Float32Array(ARC_POINTS);
for (let i = 0; i <= ARC_SEGMENTS; i++) {
  const t = i / ARC_SEGMENTS;
  ARC_STATIONS[i] = 0.24 * t + 0.76 * Math.pow(t, 1.9);
}

// Pre-tabulated smooth bending basis functions over normalized distance q = s / bendLen
const BASIS_N = 512;
const BASIS_QMAX = 24;
const BASIS_E = new Float32Array(BASIS_N + 2); // departure angle decay
const BASIS_B = new Float32Array(BASIS_N + 2); // elevation matching bump
const BASIS_D = new Float32Array(BASIS_N + 2); // gentle outer swell settling
for (let i = 0; i <= BASIS_N + 1; i++) {
  const q = (i / BASIS_N) * BASIS_QMAX;
  BASIS_E[i] = (1 + q + 0.35 * q * q) * Math.exp(-q);
  BASIS_B[i] = q * q * Math.exp(1.6 - q) * 0.5;
  BASIS_D[i] = Math.exp(-Math.pow((q - 5.2) / 2.6, 2));
}
const BASIS_SCALE = BASIS_N / BASIS_QMAX;

const clamp = (v: number, lo: number, hi: number) => (v < lo ? lo : v > hi ? hi : v);
const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
const smoothstep = (e0: number, e1: number, x: number) => {
  const t = clamp((x - e0) / Math.max(1e-6, e1 - e0), 0, 1);
  return t * t * (3 - 2 * t);
};

// Scratch integration buffers for single-layer curve solving
const SOLVE_N = 56;
const _se = new Float32Array(SOLVE_N);
const _sb = new Float32Array(SOLVE_N);
const _sh = new Float32Array(SOLVE_N);

function solveSingleLeafCurve(
  outX: Float32Array,
  outZ: Float32Array,
  outA: Float32Array,
  offset: number,
  pageW: number,
  x0: number,
  z0: number,
  a0: number,
  zTarget: number,
  bendLen: number,
  swell: number,
) {
  const rise = zTarget - z0;
  let sPrev = 0;
  for (let i = 0; i < SOLVE_N; i++) {
    const f = (i + 1) / SOLVE_N;
    const sNext = pageW * (0.12 * f + 0.88 * f * f);
    const qIdx = Math.min(BASIS_N, (((sPrev + sNext) * 0.5) / bendLen) * BASIS_SCALE);
    const j = qIdx | 0;
    const w = qIdx - j;
    _se[i] =
      a0 * (BASIS_E[j] + (BASIS_E[j + 1] - BASIS_E[j]) * w) -
      swell * (BASIS_D[j] + (BASIS_D[j + 1] - BASIS_D[j]) * w);
    _sb[i] = BASIS_B[j] + (BASIS_B[j + 1] - BASIS_B[j]) * w;
    _sh[i] = sNext - sPrev;
    sPrev = sNext;
  }

  // Newton-bisection solve for multiplier `k` so the integrated sheet lands exactly at zTarget
  let lo = -2.2;
  let hi = 2.2;
  let k = 0;
  for (let iter = 0; iter < 24; iter++) {
    let z = 0;
    let dz = 0;
    for (let i = 0; i < SOLVE_N; i++) {
      const a = _se[i] + k * _sb[i];
      if (a > 1.5) z += 0.99749 * _sh[i];
      else if (a < -1.5) z -= 0.99749 * _sh[i];
      else {
        z += Math.sin(a) * _sh[i];
        dz += Math.cos(a) * _sb[i] * _sh[i];
      }
    }
    const err = z - rise;
    if (Math.abs(err) < 1e-5) break;
    if (err > 0) hi = k;
    else lo = k;
    const nextK = dz > 1e-4 ? k - err / dz : (lo + hi) * 0.5;
    k = nextK > lo && nextK < hi ? nextK : (lo + hi) * 0.5;
  }

  const angleAt = (s: number) => {
    const qIdx = Math.min(BASIS_N, (s / bendLen) * BASIS_SCALE);
    const j = qIdx | 0;
    const w = qIdx - j;
    const a =
      a0 * (BASIS_E[j] + (BASIS_E[j + 1] - BASIS_E[j]) * w) +
      k * (BASIS_B[j] + (BASIS_B[j + 1] - BASIS_B[j]) * w) -
      swell * (BASIS_D[j] + (BASIS_D[j + 1] - BASIS_D[j]) * w);
    return clamp(a, -1.5, 1.5);
  };

  let x = x0;
  let z = z0;
  let s = 0;
  outX[offset] = x;
  outZ[offset] = z;
  outA[offset] = a0;
  for (let i = 1; i <= ARC_SEGMENTS; i++) {
    const sTarget = ARC_STATIONS[i] * pageW;
    const ds = (sTarget - s) / 3;
    for (let m = 0; m < 3; m++) {
      const a = angleAt(s + (m + 0.5) * ds);
      x += Math.cos(a) * ds;
      z += Math.sin(a) * ds;
    }
    s = sTarget;
    outX[offset + i] = x;
    outZ[offset + i] = z;
    outA[offset + i] = angleAt(s);
  }
}

export interface StackCurveSide {
  X: Float32Array;
  Z: Float32Array;
  A: Float32Array;
  h: number;
}

export interface StackTopLookup {
  tab: Float32Array;
  M: number;
  x1: number;
  xb: number;
  h: number;
}

export class BookCurve {
  readonly pageW: number;
  readonly pageH: number;
  readonly blockT: number;
  readonly spineRound: number;
  readonly diveFactor: number;

  // side[0] = right (+X), side[1] = left (-X in posed world space)
  private openSides: [StackCurveSide, StackCurveSide];
  readonly side: [StackCurveSide, StackCurveSide];
  readonly tops: [StackTopLookup, StackTopLookup];
  readonly gutter = { x: 0, z: 0 };
  readonly foot: [number, number] = [0, 0];
  openness = 1;
  beta = Math.PI;
  private cacheKey = '';

  constructor(pageW: number, pageH: number, blockT: number, paperback: boolean) {
    this.pageW = pageW;
    this.pageH = pageH;
    this.blockT = blockT;
    this.spineRound = paperback ? blockT * 0.06 : blockT * 0.24;
    this.diveFactor = paperback ? 0.92 : 1.08;

    const total = (STACK_LAYERS + 1) * ARC_POINTS;
    const makeSide = (): StackCurveSide => ({
      X: new Float32Array(total),
      Z: new Float32Array(total),
      A: new Float32Array(total),
      h: 0,
    });
    this.openSides = [makeSide(), makeSide()];
    this.side = [makeSide(), makeSide()];
    this.tops = [this.emptyLookup(), this.emptyLookup()];
  }

  private emptyLookup(): StackTopLookup {
    return { tab: new Float32Array(258), M: 256, x1: this.pageW, xb: this.pageW, h: 0.01 };
  }

  solve(hL: number, hR: number, open = 1): boolean {
    const key = `${hL.toFixed(4)}|${hR.toFixed(4)}|${open.toFixed(4)}`;
    if (key === this.cacheKey) return false;
    this.cacheKey = key;
    this.openness = clamp(open, 0, 1);
    this.solveOpenStacks(hL, hR);
    this.applyOpeningPose(hL, hR, this.openness);
    this.buildTopLookup(0);
    this.buildTopLookup(1);
    return true;
  }

  private solveOpenStacks(hL: number, hR: number) {
    // Work in decimetres (1 dm = 10 cm), scaling physical centimetre constants by 0.1
    const cm = 0.1;
    const T = Math.max(1e-4, hL + hR);
    const asym = Math.abs(hR - hL) / T;
    const hi = Math.max(hL, hR);
    const lop = smoothstep(0.25, 1, asym);

    // Authentic gutter depth beneath the higher stack
    const depth = Math.min(0.95 * cm, lerp(0.44 * hi + 0.12 * cm, 0.32 * hi + 0.14 * cm, lop)) * this.diveFactor;
    const zg = Math.max(0.012 * cm, hi - depth + 0.02 * cm);

    for (let sd = 0; sd < 2; sd++) {
      const h = sd ? hL : hR;
      const thick = h >= hi - 1e-6;
      const S = this.openSides[sd];
      const top = Math.max(h, 0.002);
      const drop = top - zg;

      // Departure angle at top leaf leaving the spine crease
      const aTop =
        drop > 0
          ? Math.acos(clamp(1 - drop / Math.max(0.62 * cm, 0.75 * drop + 0.3 * cm), 0.18, 1))
          : lerp(20, -26, smoothstep(0, 1.6 * cm, -drop)) * DEG;
      const aLow = 7 * DEG;

      // Step down along the spine arch from top sheet (STACK_LAYERS) to bottom board (0)
      const starts: Array<[number, number]> = new Array(STACK_LAYERS + 1);
      const dv = top / STACK_LAYERS;
      const angAt = (v: number) => aLow + (Math.max(aTop, thick ? 22 * DEG : 9 * DEG) - aLow) * Math.pow(v, 0.62);

      let x = 0;
      let z = zg;
      starts[STACK_LAYERS] = [x, z];
      for (let l = STACK_LAYERS - 1; l >= 0; l--) {
        const a = angAt((l + 0.5) / STACK_LAYERS);
        x += dv * Math.sin(a);
        z -= dv * Math.cos(a);
        starts[l] = [x, z];
      }

      const zFoot = starts[0][1];
      const foot = Math.max(0.012 * cm, zg - top);
      const high = smoothstep(0.012 * cm, 0.4 * cm, foot);

      for (let l = 0; l <= STACK_LAYERS; l++) {
        const v = l / STACK_LAYERS;
        const sx = starts[l][0];
        const sz = starts[l][1] - (zFoot - foot) * (1 - v);
        const zTarget = v * top + 0.012 * cm;
        const a0 = l === STACK_LAYERS ? aTop : Math.min(angAt(v), lerp(angAt(v), aTop, Math.max(v * v, high)));
        const rise = Math.abs(zTarget - sz);
        const bendLen = 0.25 * cm + 0.32 * rise + 0.09 * v * top + 0.32 * Math.max(0, sz - zTarget);
        const swell = 0.042 * v * Math.min(1, top / (1.1 * cm));
        solveSingleLeafCurve(S.X, S.Z, S.A, l * ARC_POINTS, this.pageW, sx, sz, a0, zTarget, bendLen, swell);
      }
    }
  }

  private applyOpeningPose(hL: number, hR: number, open: number) {
    const T = Math.max(1e-4, hL + hR);
    const e = smoothstep(0, 1, open);
    this.beta = Math.PI * open;
    const cosB = Math.cos(this.beta);
    const sinB = Math.sin(this.beta);

    for (let sd = 0; sd < 2; sd++) {
      const O = this.openSides[sd];
      const S = this.side[sd];
      const h = (S.h = sd ? hL : hR);
      if (open >= 0.9999) {
        S.X.set(O.X);
        S.Z.set(O.Z);
        S.A.set(O.A);
      } else {
        for (let l = 0; l <= STACK_LAYERS; l++) {
          const zs = (l / STACK_LAYERS) * h;
          const r = (2 * (sd ? T - zs : zs)) / T - 1;
          const o = l * ARC_POINTS;
          let x = lerp(-this.spineRound * (1 - r * r) * 0.9, O.X[o], e);
          let z = lerp(zs, O.Z[o], e);
          S.X[o] = x;
          S.Z[o] = z;
          S.A[o] = O.A[o] * e;

          let cx = O.X[o];
          let cz = O.Z[o];
          for (let i = 1; i <= ARC_SEGMENTS; i++) {
            const ds = (ARC_STATIONS[i] - ARC_STATIONS[i - 1]) * this.pageW;
            const m = (O.A[o + i - 1] + O.A[o + i]) * 0.5;
            x += Math.cos(m * e) * ds;
            z += Math.sin(m * e) * ds;
            cx += Math.cos(m) * ds;
            cz += Math.sin(m) * ds;
            S.X[o + i] = x + (O.X[o + i] - cx) * e;
            S.Z[o + i] = z + (O.Z[o + i] - cz) * e;
            S.A[o + i] = O.A[o + i] * e;
          }
        }
      }
      this.foot[sd] = S.X[0];
    }

    // Swing left stack about the top gutter hinge by angle `beta` (PI when fully open, 0 when closed)
    const topOff = STACK_LAYERS * ARC_POINTS;
    const R = this.side[0];
    const L = this.side[1];
    const x0 = L.X[topOff];
    const z0 = L.Z[topOff];
    const gx = (this.gutter.x = R.X[topOff]);
    const gz = (this.gutter.z = R.Z[topOff]);

    for (let i = 0; i < L.X.length; i++) {
      const lx = L.X[i] - x0;
      const lz = L.Z[i] - z0;
      L.X[i] = gx + lx * cosB + lz * sinB;
      L.Z[i] = gz + lx * sinB - lz * cosB;
      L.A[i] = this.beta - L.A[i];
    }
  }

  private buildTopLookup(sd: 0 | 1) {
    const S = this.side[sd];
    const o = STACK_LAYERS * ARC_POINTS;
    const X = new Float32Array(ARC_POINTS);
    for (let i = 0; i < ARC_POINTS; i++) {
      X[i] = sd ? -S.X[o + i] : S.X[o + i];
    }
    const Z = S.Z.subarray(o, o + ARC_POINTS);
    const M = 256;
    const x1 = Math.max(0.01, X[ARC_SEGMENTS] + 0.0005);
    const tab = this.tops[sd].tab;
    let idx = 0;
    for (let m = 0; m <= M + 1; m++) {
      const x = Math.min((m / M) * x1, x1);
      while (idx < ARC_SEGMENTS - 1 && X[idx + 1] < x) idx++;
      const w = clamp((x - X[idx]) / Math.max(1e-6, X[idx + 1] - X[idx]), 0, 1);
      tab[m] = lerp(Z[idx], Z[idx + 1], w);
    }
    const xb = Math.abs(S.X[ARC_SEGMENTS]);
    this.tops[sd].M = M;
    this.tops[sd].x1 = x1;
    this.tops[sd].xb = Math.max(xb, x1 + 0.004);
    this.tops[sd].h = S.Z[o + ARC_SEGMENTS];
  }

  /** Fast elevation lookup of resting stack surface at world coordinate `worldX` (+ right, - left). */
  topHeightAt(worldX: number): number {
    const T = this.tops[worldX < 0 ? 1 : 0];
    const ax = Math.abs(worldX);
    const f = (ax / T.x1) * T.M;
    if (f >= T.M) return 0;
    const m = f | 0;
    return T.tab[m] + (T.tab[m + 1] - T.tab[m]) * (f - m);
  }

  /** Transform a point `(x, z)` from the left board's local frame into world open-book coordinates. */
  turnLeftPoint(x: number, z: number): [number, number] {
    const topOff = STACK_LAYERS * ARC_POINTS;
    const Lopen = this.openSides[1];
    const x0 = Lopen.X[topOff];
    const z0 = Lopen.Z[topOff];
    const cosB = Math.cos(this.beta);
    const sinB = Math.sin(this.beta);
    const lx = x - x0;
    const lz = z - z0;
    return [
      this.gutter.x + lx * cosB + lz * sinB,
      this.gutter.z + lx * sinB - lz * cosB,
    ];
  }
}
