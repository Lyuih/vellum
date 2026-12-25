import * as THREE from 'three';
import type { PDFDocumentProxy } from 'pdfjs-dist';
import type { BookOpenPayload, BookRecord, ComicPageSpec, NovelTypo, OutlineItem, PaperType } from '../types';
import { bookAssetUrl, isTauriRuntime, loadEpubNovel, pageAssetUrl, pdfFileUrl } from '../api/bridge';
import { computeBookDims, type BookPhysicalDims } from './bookMesh';
import { ARC_POINTS, ARC_SEGMENTS, ARC_STATIONS, BookCurve, STACK_LAYERS } from './bookCurve';
import {
  decodeNovelBytes,
  NovelDocument,
  parseEpubNovelChapters,
  parseTextNovelChapters,
} from './novelEngine';
import { loadSavedNovelTypo, normalizeNovelTypo, saveNovelTypo } from './novelTypeset';
import { closePdfDocument, openPdfDocument, renderPdfPageToCanvas } from './pdfEngine';
import {
  AUTO_RELEASE_TAU,
  buildCornerCurl,
  clamp,
  createLeafShadowGrid,
  createTipSpring,
  deformTurningLeaf,
  easeInOutSine,
  grabTilt,
  LEAF_ROWS,
  LEAF_V,
  lerp,
  neutralCurl,
  PEEL,
  smoothDamp,
  smoothstep,
  spineSoft,
  stepTipSpring,
  type CurlParams,
  type LeafShadowGrid,
  type PaperTurnPhysics,
  type TipSpring,
} from './pageCurl';
import {
  createPhysicalPageMaterial,
  createSharedLightUniforms,
  getBookContactShadowTexture,
  getPageEdgeNormalMap,
  getPageEdgeTexture,
  getSurfaceNormalMap,
  PAPER_PRESETS,
  type PageMaterialBundle,
  type SharedLightUniforms,
} from './paperMaterials';
import {
  insideFrontCoverPage,
  leafSides,
  leavesCount,
  logSpread,
  logicalSpreadForPage,
  maxLogicalSpread,
  pagesAtLogical,
  physSpread,
  primaryPageAtLogical,
} from './spreadMath';

export interface ReaderViewState {
  bookId: string;
  logicalSpread: number;
  leaves: number;
  leftPage: number | null;
  rightPage: number | null;
  canLeft: boolean;
  canRight: boolean;
  rtl: boolean;
  spreadOffset: number;
  paperType: PaperType;
  zoom: number;
}

interface PeelDragState {
  gu: number;
  gv: number;
  gx: number;
  gy: number;
  dx: number;
  dy: number;
  ang: number;
  press: number;
  pv: { v: number };
  hold: boolean;
}

interface Flight {
  leafIndex: number;
  dir: 1 | -1; // +1: right -> left, -1: left -> right
  mode: 'auto' | 'drag' | 'settle';
  age: number;
  dur: number;
  t: number;
  target: number;
  goal: number;
  tv: { v: number };
  bend: number;
  curl: CurlParams;
  tip: TipSpring;
  reachR: number;
  x0: number;
  dragDist: number;
  peel: PeelDragState | null;
  from: CurlParams | null;
  done: boolean;
  frontPage: number | null;
  backPage: number | null;
  was?: number[];
}

interface HoverState {
  side: -1 | 0 | 1;
  target: number;
  amount: number;
  vel: { v: number };
  gu: number;
  gv: number;
  su: number;
  sv: number;
  leafIndex: number;
  frontPage: number | null;
  backPage: number | null;
}

interface AirSlot {
  mesh: THREE.Mesh;
  bundle: PageMaterialBundle;
  shadow: LeafShadowGrid;
}

const MAX_AIR = 4;
const APART = 0.055; // s: stagger between consecutive rapid turns
const BASE_TURN_DUR = 0.8; // s: tactile tap page-turn cadence
const SHADOW_W = 192;
const SHADOW_H = 128;
const MAX_BITMAP_CACHE = 16;
const MAX_TEX_CACHE = 28;

/** Deterministic paper-roll UV seed per physical leaf `k` so resting & turning meshes match seamlessly. */
function leafPaperSeed(k: number): [number, number] {
  const sx = (((k * 0.3713 + 0.17) % 1) + 1) % 1;
  const sy = (((k * 0.6197 + 0.29) % 1) + 1) % 1;
  return [sx, sy];
}

function createLeafGridGeometry(): THREE.BufferGeometry {
  return new THREE.PlaneGeometry(1, 1, ARC_SEGMENTS, LEAF_ROWS);
}

/** Update a resting page mesh directly from `BookCurve`'s exact top layer (side 0 = right, side 1 = left). */
function updateRestPageFromCurve(geo: THREE.BufferGeometry, curve: BookCurve, sd: 0 | 1) {
  const S = curve.side[sd];
  const topOff = STACK_LAYERS * ARC_POINTS;
  const pageH = curve.pageH;
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;

  for (let j = 0; j <= LEAF_ROWS; j++) {
    const v = 1 - LEAF_V[j]; // 1 top -> 0 bottom
    const y = (v - 0.5) * pageH;
    for (let i = 0; i < ARC_POINTS; i++) {
      const idx = j * ARC_POINTS + i;
      const stIdx = sd === 0 ? i : ARC_SEGMENTS - i;
      const u = sd === 0 ? ARC_STATIONS[stIdx] : 1 - ARC_STATIONS[stIdx];
      const wx = S.X[topOff + stIdx];
      const wz = S.Z[topOff + stIdx] + 0.0012;
      pos.setXYZ(idx, wx, y, wz);
      uv.setXY(idx, u, v);
    }
  }
  pos.needsUpdate = true;
  uv.needsUpdate = true;
  geo.computeVertexNormals();
}

/**
 * Sculpted curved multi-layer page-stack block (head +Y, tail -Y, and naturally fanned outer fore-edge)
 * built directly from `BookCurve`'s `STACK_LAYERS` x `ARC_SEGMENTS` cross-section!
 */
function createCurvedStackMesh(mat: THREE.MeshStandardMaterial): THREE.Mesh {
  const geo = new THREE.BufferGeometry();
  const quadCount = ARC_SEGMENTS * 2 + STACK_LAYERS;
  const positions = new Float32Array(quadCount * 4 * 3);
  const uvs = new Float32Array(quadCount * 4 * 2);
  const indices: number[] = [];
  for (let q = 0; q < quadCount; q++) {
    const b = q * 4;
    indices.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  geo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geo.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geo.setIndex(indices);
  const mesh = new THREE.Mesh(geo, mat);
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  return mesh;
}

function updateCurvedStackFromCurve(mesh: THREE.Mesh, curve: BookCurve, sd: 0 | 1) {
  const S = curve.side[sd];
  const geo = mesh.geometry as THREE.BufferGeometry;
  const pos = geo.attributes.position as THREE.BufferAttribute;
  const uv = geo.attributes.uv as THREE.BufferAttribute;
  const halfH = curve.pageH * 0.4995;
  const vRepeat = Math.max(0.5, S.h * 7.5);
  const topOff = STACK_LAYERS * ARC_POINTS;
  let q = 0;

  const setQuad = (
    p0: [number, number, number],
    p1: [number, number, number],
    p2: [number, number, number],
    p3: [number, number, number],
    uv0: [number, number],
    uv1: [number, number],
    uv2: [number, number],
    uv3: [number, number],
  ) => {
    const b = q * 4;
    pos.setXYZ(b, p0[0], p0[1], p0[2]);
    pos.setXYZ(b + 1, p1[0], p1[1], p1[2]);
    pos.setXYZ(b + 2, p2[0], p2[1], p2[2]);
    pos.setXYZ(b + 3, p3[0], p3[1], p3[2]);
    uv.setXY(b, uv0[0], uv0[1]);
    uv.setXY(b + 1, uv1[0], uv1[1]);
    uv.setXY(b + 2, uv2[0], uv2[1]);
    uv.setXY(b + 3, uv3[0], uv3[1]);
    q++;
  };

  // Head (+Y, outward normal +Y) & Tail (-Y, outward normal -Y) curved cross-section walls
  for (let i = 0; i < ARC_SEGMENTS; i++) {
    const u0 = ARC_STATIONS[i];
    const u1 = ARC_STATIONS[i + 1];
    const bx0 = S.X[i];
    const bz0 = S.Z[i];
    const bx1 = S.X[i + 1];
    const bz1 = S.Z[i + 1];
    const tx0 = S.X[topOff + i];
    const tz0 = Math.max(0, S.Z[topOff + i] - 0.0024);
    const tx1 = S.X[topOff + i + 1];
    const tz1 = Math.max(0, S.Z[topOff + i + 1] - 0.0024);

    if (sd === 0) {
      setQuad([bx1, halfH, bz1], [bx0, halfH, bz0], [tx0, halfH, tz0], [tx1, halfH, tz1], [u1, 0], [u0, 0], [u0, vRepeat], [u1, vRepeat]);
      setQuad([bx0, -halfH, bz0], [bx1, -halfH, bz1], [tx1, -halfH, tz1], [tx0, -halfH, tz0], [u0, 0], [u1, 0], [u1, vRepeat], [u0, vRepeat]);
    } else {
      setQuad([bx0, halfH, bz0], [bx1, halfH, bz1], [tx1, halfH, tz1], [tx0, halfH, tz0], [u0, 0], [u1, 0], [u1, vRepeat], [u0, vRepeat]);
      setQuad([bx1, -halfH, bz1], [bx0, -halfH, bz0], [tx0, -halfH, tz0], [tx1, -halfH, tz1], [u1, 0], [u0, 0], [u0, vRepeat], [u1, vRepeat]);
    }
  }

  // Naturally fanned outer fore-edge ribbon following all STACK_LAYERS from board to top sheet
  for (let l = 0; l < STACK_LAYERS; l++) {
    const o0 = l * ARC_POINTS + ARC_SEGMENTS;
    const o1 = (l + 1) * ARC_POINTS + ARC_SEGMENTS;
    const v0 = (l / STACK_LAYERS) * vRepeat;
    const v1 = ((l + 1) / STACK_LAYERS) * vRepeat;
    const x0 = S.X[o0];
    const z0 = S.Z[o0];
    const x1 = S.X[o1];
    const z1 = l === STACK_LAYERS - 1 ? Math.max(0, S.Z[o1] - 0.0024) : S.Z[o1];
    if (sd === 0) {
      setQuad([x0, -halfH, z0], [x0, halfH, z0], [x1, halfH, z1], [x1, -halfH, z1], [0, v0], [1, v0], [1, v1], [0, v1]);
    } else {
      setQuad([x0, halfH, z0], [x0, -halfH, z0], [x1, -halfH, z1], [x1, halfH, z1], [0, v0], [1, v0], [1, v1], [0, v1]);
    }
  }

  pos.needsUpdate = true;
  uv.needsUpdate = true;
  geo.computeVertexNormals();
}

export class OpenBookEngine {
  readonly group = new THREE.Group();
  readonly sharedLight: SharedLightUniforms;

  private payload: BookOpenPayload | null = null;
  private dims: BookPhysicalDims | null = null;
  private curve: BookCurve | null = null;
  private pages: ComicPageSpec[] = [];
  private physS = 0;
  private leaves = 1;
  private openness = 1;
  private openTarget = 1;
  private clockSec = 0;

  private flights: Flight[] = [];
  private hover: HoverState = {
    side: 0,
    target: 0,
    amount: 0,
    vel: { v: 0 },
    gu: 0.92,
    gv: -0.35,
    su: 0.92,
    sv: -0.35,
    leafIndex: -1,
    frontPage: null,
    backPage: null,
  };

  private contactShadowMesh: THREE.Mesh;
  private leftBoard: THREE.Mesh;
  private rightBoard: THREE.Mesh;
  private leftEndpaper: THREE.Mesh;
  private rightEndpaper: THREE.Mesh;
  private spineBridge: THREE.Mesh;
  private topHeadband: THREE.Mesh;
  private botHeadband: THREE.Mesh;
  private leftStackMesh: THREE.Mesh;
  private rightStackMesh: THREE.Mesh;
  private leftPageMesh: THREE.Mesh;
  private rightPageMesh: THREE.Mesh;
  private airSlots: AirSlot[] = [];

  private leftPageBundle: PageMaterialBundle;
  private rightPageBundle: PageMaterialBundle;
  private boardMat: THREE.MeshPhysicalMaterial;
  private endpaperMat: THREE.MeshStandardMaterial;
  private headbandMat: THREE.MeshStandardMaterial;
  private edgeMat: THREE.MeshStandardMaterial;

  // Real-time 2D projected soft shadow canvas (R = directional shadow, G = fold-pocket AO)
  private shadowCanvas: HTMLCanvasElement;
  private shadowCtx: CanvasRenderingContext2D;
  private shadowScratch: HTMLCanvasElement;
  private shadowScratchCtx: CanvasRenderingContext2D;
  private shadowTex: THREE.CanvasTexture;

  private blankTex: THREE.CanvasTexture;
  private bitmaps = new Map<number, ImageBitmap>();
  private bitmapOrder: number[] = [];
  private textures = new Map<string, THREE.CanvasTexture>();
  private textureOrder: string[] = [];
  private loadingKeys = new Set<string>();
  private sessionToken = 0;
  private pdfDoc: PDFDocumentProxy | null = null;
  private pdfDocPromise: Promise<PDFDocumentProxy | null> | null = null;
  private novelDoc: NovelDocument | null = null;
  private novelDocPromise: Promise<NovelDocument | null> | null = null;
  private novelTypo: NovelTypo = loadSavedNovelTypo();

  private onStateChange?: (st: ReaderViewState) => void;
  private onDirty?: () => void;
  private onNovelPaginated?: (bookId: string, pageCount: number, outline: OutlineItem[]) => void;

  constructor(opts: {
    onStateChange?: (st: ReaderViewState) => void;
    onDirty?: () => void;
    onNovelPaginated?: (bookId: string, pageCount: number, outline: OutlineItem[]) => void;
  }) {
    this.onStateChange = opts.onStateChange;
    this.onDirty = opts.onDirty;
    this.onNovelPaginated = opts.onNovelPaginated;
    this.group.visible = false;

    this.sharedLight = createSharedLightUniforms();
    this.blankTex = this.makeBlankTexture('#ffffff');

    // Create 2D projected soft-shadow texture (`flipY = false` so canvas row 0 aligns with top `+halfH` in shader!)
    this.shadowCanvas = document.createElement('canvas');
    this.shadowCanvas.width = SHADOW_W;
    this.shadowCanvas.height = SHADOW_H;
    this.shadowCtx = this.shadowCanvas.getContext('2d')!;
    this.shadowScratch = document.createElement('canvas');
    this.shadowScratch.width = SHADOW_W;
    this.shadowScratch.height = SHADOW_H;
    this.shadowScratchCtx = this.shadowScratch.getContext('2d')!;
    this.shadowTex = new THREE.CanvasTexture(this.shadowCanvas);
    this.shadowTex.flipY = false;
    this.shadowTex.minFilter = THREE.LinearFilter;
    this.shadowTex.magFilter = THREE.LinearFilter;
    this.shadowTex.wrapS = THREE.ClampToEdgeWrapping;
    this.shadowTex.wrapT = THREE.ClampToEdgeWrapping;
    this.sharedLight.uShadowMap.value = this.shadowTex;

    this.leftPageBundle = createPhysicalPageMaterial(this.sharedLight, { isAir: false, fixedSide: -1, seed: [0.17, 0.43] });
    this.rightPageBundle = createPhysicalPageMaterial(this.sharedLight, { isAir: false, fixedSide: 1, seed: [0.61, 0.29] });

    this.boardMat = new THREE.MeshPhysicalMaterial({
      color: '#2b3946',
      roughness: 0.8,
      metalness: 0.01,
      normalMap: getSurfaceNormalMap('cloth'),
      normalScale: new THREE.Vector2(0.36, 0.36),
      envMapIntensity: 0.45,
    });
    this.endpaperMat = new THREE.MeshStandardMaterial({
      color: '#e8e3d6',
      roughness: 0.92,
      metalness: 0,
      normalMap: getSurfaceNormalMap('paper'),
      normalScale: new THREE.Vector2(0.14, 0.14),
    });
    this.headbandMat = new THREE.MeshStandardMaterial({
      color: '#e6dbc2',
      roughness: 0.72,
      metalness: 0.02,
    });
    this.edgeMat = new THREE.MeshStandardMaterial({
      map: getPageEdgeTexture('wove'),
      normalMap: getPageEdgeNormalMap(),
      normalScale: new THREE.Vector2(0.58, 0.58),
      roughness: 0.9,
      metalness: 0,
      envMapIntensity: 0.4,
    });

    this.contactShadowMesh = new THREE.Mesh(
      new THREE.PlaneGeometry(1, 1),
      new THREE.MeshBasicMaterial({
        map: getBookContactShadowTexture(),
        transparent: true,
        opacity: 0.72,
        depthWrite: false,
      }),
    );

    const unitBox = new THREE.BoxGeometry(1, 1, 1);
    this.leftBoard = new THREE.Mesh(unitBox, this.boardMat);
    this.rightBoard = new THREE.Mesh(unitBox, this.boardMat);
    this.spineBridge = new THREE.Mesh(unitBox, this.boardMat);
    const unitPlane = new THREE.PlaneGeometry(1, 1);
    this.leftEndpaper = new THREE.Mesh(unitPlane, this.endpaperMat);
    this.rightEndpaper = new THREE.Mesh(unitPlane, this.endpaperMat);

    const bandGeo = new THREE.CylinderGeometry(0.014, 0.014, 1, 10);
    bandGeo.rotateZ(Math.PI / 2);
    this.topHeadband = new THREE.Mesh(bandGeo, this.headbandMat);
    this.botHeadband = new THREE.Mesh(bandGeo, this.headbandMat);

    for (const m of [this.leftBoard, this.rightBoard, this.spineBridge]) {
      m.castShadow = true;
      m.receiveShadow = true;
    }

    this.leftStackMesh = createCurvedStackMesh(this.edgeMat);
    this.rightStackMesh = createCurvedStackMesh(this.edgeMat);
    this.leftStackMesh.frustumCulled = false;
    this.rightStackMesh.frustumCulled = false;

    this.leftPageMesh = new THREE.Mesh(createLeafGridGeometry(), this.leftPageBundle.material);
    this.rightPageMesh = new THREE.Mesh(createLeafGridGeometry(), this.rightPageBundle.material);
    this.leftPageMesh.renderOrder = 1;
    this.rightPageMesh.renderOrder = 1;
    this.leftPageMesh.frustumCulled = false;
    this.rightPageMesh.frustumCulled = false;

    // Reusable pool of 4 airborne double-sided turning/peeling leaves
    for (let i = 0; i < MAX_AIR; i++) {
      const bundle = createPhysicalPageMaterial(this.sharedLight, { isAir: true, fixedSide: 0, seed: [0.39, 0.81] });
      bundle.material.polygonOffset = true;
      bundle.material.polygonOffsetFactor = -2;
      bundle.material.polygonOffsetUnits = -4;
      const mesh = new THREE.Mesh(createLeafGridGeometry(), bundle.material);
      mesh.renderOrder = 2 + i;
      mesh.frustumCulled = false;
      mesh.visible = false;
      this.airSlots.push({ mesh, bundle, shadow: createLeafShadowGrid(15, 11) });
    }

    this.group.add(
      this.contactShadowMesh,
      this.leftBoard,
      this.rightBoard,
      this.leftEndpaper,
      this.rightEndpaper,
      this.spineBridge,
      this.topHeadband,
      this.botHeadband,
      this.leftStackMesh,
      this.rightStackMesh,
      this.leftPageMesh,
      this.rightPageMesh,
      ...this.airSlots.map((s) => s.mesh),
    );
  }

  private makeBlankTexture(hex: string): THREE.CanvasTexture {
    const c = document.createElement('canvas');
    c.width = 64;
    c.height = 64;
    const ctx = c.getContext('2d')!;
    ctx.fillStyle = hex;
    ctx.fillRect(0, 0, 64, 64);
    const t = new THREE.CanvasTexture(c);
    t.colorSpace = THREE.SRGBColorSpace;
    t.needsUpdate = true;
    return t;
  }

  get book(): BookRecord | null {
    return this.payload?.book ?? null;
  }

  get physicalDims(): BookPhysicalDims | null {
    return this.dims;
  }

  get isActive(): boolean {
    return !!this.payload && this.group.visible;
  }

  private getPaperPhysics(): PaperTurnPhysics {
    const p = (this.payload && PAPER_PRESETS[this.payload.book.paperType]) || PAPER_PRESETS.wove;
    return { flex: p.flex, sag: p.sag, airy: p.airy, ring: p.ring };
  }

  private resetAirAndHover() {
    this.flights.length = 0;
    this.hover.side = 0;
    this.hover.target = 0;
    this.hover.amount = 0;
    this.hover.vel.v = 0;
    for (const s of this.airSlots) s.mesh.visible = false;
    this.sharedLight.uShadowBounds.value.z = 0;
  }

  private destroyPdfDoc() {
    this.pdfDocPromise = null;
    if (this.pdfDoc) {
      const old = this.pdfDoc;
      this.pdfDoc = null;
      void closePdfDocument(old);
    }
  }

  private async ensurePdfDoc(): Promise<PDFDocumentProxy | null> {
    if (!this.payload || this.payload.book.format !== 'pdf' || !isTauriRuntime()) return null;
    if (this.pdfDoc) return this.pdfDoc;
    if (this.pdfDocPromise) return this.pdfDocPromise;
    const token = this.sessionToken;
    const url = pdfFileUrl(this.payload.book.id);
    if (!url) return null;
    const p = openPdfDocument(url)
      .then((doc) => {
        if (token !== this.sessionToken) {
          void closePdfDocument(doc);
          return null;
        }
        this.pdfDoc = doc;
        return doc;
      })
      .catch((err) => {
        console.error('[Vellum] Failed to open PDF:', err);
        if (token === this.sessionToken) this.pdfDocPromise = null;
        return null;
      });
    this.pdfDocPromise = p;
    return p;
  }

  private destroyNovelDoc() {
    this.novelDocPromise = null;
    if (this.novelDoc) {
      this.novelDoc.destroy();
      this.novelDoc = null;
    }
  }

  private async ensureNovelDoc(): Promise<NovelDocument | null> {
    if (!this.payload || this.payload.book.kind !== 'novel') return null;
    if (this.novelDoc) return this.novelDoc;
    if (this.novelDocPromise) return this.novelDocPromise;
    const token = this.sessionToken;
    const book = this.payload.book;

    const loadTask = (async (): Promise<NovelDocument | null> => {
      try {
        let doc: NovelDocument;
        if (book.format === 'epub') {
          const bundle = await loadEpubNovel(book.id);
          const { chapters, toc, imageAspects } = parseEpubNovelChapters(bundle);
          doc = new NovelDocument({
            chapters,
            toc,
            bookTitle: book.title || bundle.title,
            aspect: book.aspect || 0.68,
            typo: this.novelTypo,
            imageAspects,
            assetUrlFor: (entry) => bookAssetUrl(book.id, entry),
          });
        } else {
          const url = pdfFileUrl(book.id);
          if (!url) return null;
          const res = await fetch(url);
          if (!res.ok) throw new Error(`HTTP ${res.status}`);
          const text = decodeNovelBytes(await res.arrayBuffer());
          const { chapters, toc } = parseTextNovelChapters(text, book.title, book.format === 'md');
          doc = new NovelDocument({
            chapters,
            toc,
            bookTitle: book.title,
            aspect: book.aspect || 0.68,
            typo: this.novelTypo,
          });
        }

        if (token !== this.sessionToken || !this.payload) {
          doc.destroy();
          return null;
        }
        this.novelDoc = doc;

        const b = this.payload.book;
        const pageCountChanged = b.pageCount !== doc.numPages;
        b.pageCount = doc.numPages;
        b.outline = doc.outline;
        this.leaves = leavesCount(b.pageCount, b.spreadOffset);
        const maxR = maxLogicalSpread(b.pageCount, b.spreadOffset);
        this.physS = physSpread(Math.min(maxR, Math.max(0, b.currentSpread)), this.leaves, b.rtl);

        if (pageCountChanged) {
          this.applyBookAppearance();
        }
        this.layoutStaticGeometry();
        this.refreshSpreadTextures();
        this.emitState();
        this.onNovelPaginated?.(b.id, doc.numPages, doc.outline);
        this.onDirty?.();
        return doc;
      } catch (err) {
        console.error('[Vellum] Failed to load novel:', err);
        if (token === this.sessionToken) this.novelDocPromise = null;
        return null;
      }
    })();

    this.novelDocPromise = loadTask;
    return loadTask;
  }

  /** Reflow the active novel with new typography settings while preserving exact paragraph reading position! */
  setNovelTypo(patch: Partial<NovelTypo>) {
    this.novelTypo = normalizeNovelTypo({ ...this.novelTypo, ...patch });
    saveNovelTypo(this.novelTypo);
    if (!this.payload || this.payload.book.kind !== 'novel' || !this.novelDoc) return;

    const book = this.payload.book;
    const curLogical = logSpread(this.effectivePhysS(), this.leaves, book.rtl);
    const curPage = primaryPageAtLogical(book.spreadOffset, book.pageCount, curLogical);
    const anchor = this.novelDoc.anchorOfPage(curPage);

    this.novelDoc.reflow(this.novelTypo, book.aspect || 0.68);
    const nextPage = this.novelDoc.pageOfAnchor(anchor);

    book.pageCount = this.novelDoc.numPages;
    book.outline = this.novelDoc.outline;
    this.leaves = leavesCount(book.pageCount, book.spreadOffset);
    const maxR = maxLogicalSpread(book.pageCount, book.spreadOffset);
    const nextLogical = Math.min(maxR, logicalSpreadForPage(book.spreadOffset, nextPage));
    this.physS = physSpread(nextLogical, this.leaves, book.rtl);

    this.resetAirAndHover();
    this.clearTextureCache();
    this.applyBookAppearance();
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.emitState();
    this.onNovelPaginated?.(book.id, book.pageCount, book.outline);
    this.onDirty?.();
  }

  open(payload: BookOpenPayload, animateOpen = true) {
    this.clearCaches();
    this.destroyPdfDoc();
    this.destroyNovelDoc();
    this.sessionToken++;
    this.payload = { ...payload, book: { ...payload.book } };
    this.rebuildComicPageList();
    this.applyBookAppearance();
    const { book } = this.payload;
    this.leaves = leavesCount(book.pageCount, book.spreadOffset);
    const maxR = maxLogicalSpread(book.pageCount, book.spreadOffset);
    this.physS = physSpread(Math.min(maxR, Math.max(0, book.currentSpread)), this.leaves, book.rtl);
    this.resetAirAndHover();

    this.openness = animateOpen ? 0.14 : 1.0;
    this.openTarget = 1.0;
    this.group.visible = true;
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.emitState();
    this.onDirty?.();
  }

  close() {
    this.sessionToken++;
    this.destroyPdfDoc();
    this.destroyNovelDoc();
    this.resetAirAndHover();
    this.group.visible = false;
    this.payload = null;
    this.clearCaches();
    this.onDirty?.();
  }

  private rebuildComicPageList() {
    if (!this.payload) return;
    const { book, sources } = this.payload;
    if ((book.kind === 'comic' || book.format === 'pdf') && sources.length > 0) {
      const built: ComicPageSpec[] = [];
      for (let i = 0; i < sources.length; i++) {
        const s = sources[i];
        if (i === 0 && s.coverWide) {
          built.push({ src: i, crop: book.rtl ? 'right' : 'left' });
        } else if (s.wide) {
          if (book.rtl) {
            built.push({ src: i, crop: 'right' });
            built.push({ src: i, crop: 'left' });
          } else {
            built.push({ src: i, crop: 'left' });
            built.push({ src: i, crop: 'right' });
          }
        } else {
          built.push({ src: i, crop: 'full' });
        }
      }
      this.pages = built;
      book.pageCount = built.length;
    } else if (book.format === 'pdf' && book.pageCount > 0) {
      this.pages = Array.from({ length: book.pageCount }, (_, i) => ({ src: i, crop: 'full' }));
    } else {
      this.pages = this.payload.pages;
    }
  }

  private applyBookAppearance() {
    if (!this.payload) return;
    const { book } = this.payload;
    this.dims = computeBookDims(book);
    this.curve = new BookCurve(this.dims.pageW, this.dims.pageH, this.dims.blockT, this.dims.paperback);
    const preset = PAPER_PRESETS[book.paperType] || PAPER_PRESETS.wove;

    this.boardMat.color.set(book.coverColor || '#2b3946');
    this.boardMat.roughness = this.dims.paperback ? 0.48 : 0.84;
    this.boardMat.clearcoat = this.dims.paperback ? 0.16 : 0;
    this.boardMat.normalMap = getSurfaceNormalMap(this.dims.paperback ? 'paper' : 'cloth');
    this.boardMat.normalScale.set(this.dims.paperback ? 0.12 : 0.4, this.dims.paperback ? 0.12 : 0.4);
    this.boardMat.needsUpdate = true;

    this.endpaperMat.color.set(preset.tint).multiplyScalar(0.74);
    this.edgeMat.color.set('#c4bdb0');
    this.edgeMat.map = getPageEdgeTexture(book.paperType);
    this.edgeMat.needsUpdate = true;

    this.leftPageBundle.applyPreset(book.paperType, this.dims.pageW, this.dims.pageH);
    this.rightPageBundle.applyPreset(book.paperType, this.dims.pageW, this.dims.pageH);
    for (const slot of this.airSlots) {
      slot.bundle.applyPreset(book.paperType, this.dims.pageW, this.dims.pageH);
    }
  }

  updatePrefs(patch: Partial<BookRecord>) {
    if (!this.payload) return;
    const book = this.payload.book;
    const curLogical = logSpread(this.effectivePhysS(), this.leaves, book.rtl);
    const curPage = primaryPageAtLogical(book.spreadOffset, book.pageCount, curLogical);
    const dirChanged = patch.rtl !== undefined && patch.rtl !== book.rtl;
    const offsetChanged = patch.spreadOffset !== undefined && patch.spreadOffset !== book.spreadOffset;
    Object.assign(book, patch);

    if (dirChanged) {
      this.rebuildComicPageList();
      this.clearTextureCache();
    }
    this.applyBookAppearance();
    this.leaves = leavesCount(book.pageCount, book.spreadOffset);
    const maxR = maxLogicalSpread(book.pageCount, book.spreadOffset);
    const nextLogical =
      offsetChanged && !dirChanged
        ? Math.min(maxR, curLogical)
        : Math.min(maxR, logicalSpreadForPage(book.spreadOffset, curPage));
    this.physS = physSpread(nextLogical, this.leaves, book.rtl);
    this.resetAirAndHover();
    this.openness = 1;
    this.openTarget = 1;
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.emitState();
    this.onDirty?.();
  }

  /** Effective physical spread once all currently queued auto / completing-settle flights land. */
  private effectivePhysS(): number {
    let s = this.physS;
    for (const fl of this.flights) {
      if (fl.mode === 'drag') continue;
      if (fl.goal === (fl.dir > 0 ? 1 : 0)) {
        s = fl.dir > 0 ? Math.max(s, fl.leafIndex + 1) : Math.min(s, fl.leafIndex);
      }
    }
    return clamp(s, 0, this.leaves);
  }

  private getStackThicknesses(): { hL: number; hR: number } {
    const d = this.dims!;
    // Continuous left-stack leaf count across all airborne flights (0 jump at takeoff or landing!)
    let effLeft = this.physS;
    for (const fl of this.flights) {
      effLeft += fl.dir > 0 ? fl.t : fl.t - 1;
    }
    const frac = this.leaves > 0 ? clamp(effLeft / this.leaves, 0, 1) : 0.5;
    const minH = 0.0025;
    const hL = Math.max(minH, d.blockT * frac);
    const hR = Math.max(minH, d.blockT * (1 - frac));
    return { hL, hR };
  }

  private layoutStaticGeometry() {
    if (!this.dims || !this.curve) return;
    const d = this.dims;
    const { hL, hR } = this.getStackThicknesses();
    this.curve.solve(hL, hR, this.openness);

    const open = this.openness;
    const spinePad = d.paperback ? 0.002 : 0.01;
    const maxFanReach = d.pageW + (d.paperback ? d.blockT * 0.025 : d.blockT * 0.14);
    const boardW = Math.max(d.coverW, maxFanReach + d.overhang);

    // Soft grounded contact shadow beneath the open book
    this.contactShadowMesh.scale.set(boardW * (1.18 + 1.12 * open), d.coverH * 1.18, 1);
    this.contactShadowMesh.position.set(boardW * 0.5 * (1 - open) + 0.025, -0.02, -d.boardT - 0.006);

    // Right cover board rests solidly on the desk
    this.rightBoard.scale.set(boardW, d.coverH, d.boardT);
    this.rightBoard.position.set(spinePad + boardW * 0.5, 0, -d.boardT * 0.5);
    this.rightBoard.rotation.set(0, 0, 0);

    // Inner paste-down endpapers: hidden on paperbacks unless stack is empty
    const turnIn = d.paperback ? 0.004 : 0.026;
    const epW = Math.max(0.1, boardW - turnIn);
    const epH = Math.max(0.1, d.coverH - turnIn * 2);
    this.rightEndpaper.visible = !d.paperback || hR <= 0.004;
    this.rightEndpaper.scale.set(epW, epH, 1);
    this.rightEndpaper.position.set(spinePad + epW * 0.5, 0, 0.0005);
    this.rightEndpaper.rotation.set(0, 0, 0);

    // Left cover board & endpaper swing smoothly with `BookCurve.beta`
    const [lbx, lbz] = this.curve.turnLeftPoint(spinePad + boardW * 0.5, -d.boardT * 0.5);
    this.leftBoard.scale.set(boardW, d.coverH, d.boardT);
    this.leftBoard.position.set(lbx, 0, lbz);
    this.leftBoard.rotation.set(0, Math.PI - this.curve.beta, 0);

    const [lex, lez] = this.curve.turnLeftPoint(spinePad + epW * 0.5, 0.0005);
    this.leftEndpaper.visible = !d.paperback || hL <= 0.004;
    this.leftEndpaper.scale.set(epW, epH, 1);
    this.leftEndpaper.position.set(lex, 0, lez);
    this.leftEndpaper.rotation.set(0, Math.PI - this.curve.beta, 0);

    // Spine bridge underneath the gutter arch
    const bridgeW = Math.max(0.055, spinePad * 2 + d.blockT * 0.25);
    this.spineBridge.scale.set(bridgeW, d.coverH, d.boardT * 0.92);
    this.spineBridge.position.set(0, 0, -d.boardT * 0.55);

    // Silk headbands tucked at head & tail of spine hollow on hardcovers
    const showBands = !d.paperback && open > 0.4;
    this.topHeadband.visible = showBands;
    this.botHeadband.visible = showBands;
    if (showBands) {
      const bandW = Math.max(0.06, d.blockT * 0.65);
      const bandZ = Math.max(0.012, this.curve.gutter.z * 0.52);
      this.topHeadband.scale.set(bandW, 1, 1);
      this.topHeadband.position.set(this.curve.gutter.x, d.pageH * 0.498, bandZ);
      this.botHeadband.scale.set(bandW, 1, 1);
      this.botHeadband.position.set(this.curve.gutter.x, -d.pageH * 0.498, bandZ);
    }

    this.rightStackMesh.visible = hR > 0.003;
    if (this.rightStackMesh.visible) {
      updateCurvedStackFromCurve(this.rightStackMesh, this.curve, 0);
    }
    this.leftStackMesh.visible = hL > 0.003;
    if (this.leftStackMesh.visible) {
      updateCurvedStackFromCurve(this.leftStackMesh, this.curve, 1);
    }

    updateRestPageFromCurve(this.rightPageMesh.geometry as THREE.BufferGeometry, this.curve, 0);
    updateRestPageFromCurve(this.leftPageMesh.geometry as THREE.BufferGeometry, this.curve, 1);
  }

  private canTurnFrom(basePhysS: number, dir: 1 | -1): boolean {
    if (!this.payload) return false;
    const { book } = this.payload;
    const maxR = maxLogicalSpread(book.pageCount, book.spreadOffset);
    const curR = logSpread(basePhysS, this.leaves, book.rtl);
    const nextR = book.rtl ? curR - dir : curR + dir;
    if (nextR < 0 || nextR > maxR) return false;
    const k = dir > 0 ? basePhysS : basePhysS - 1;
    return k >= 0 && k < this.leaves;
  }

  /** Render real-time 2D directional projected soft shadows (R) + ambient fold-pocket occlusion (G). */
  private updateShadowCanvas(grids: LeafShadowGrid[]) {
    if (!this.dims || grids.length === 0) {
      this.sharedLight.uShadowBounds.value.z = 0;
      return;
    }

    const halfW = this.dims.pageW * 1.15;
    const halfH = this.dims.pageH * 0.62;
    const keyDir = this.sharedLight.uKeyDir.value;
    const invZ = 1 / Math.max(0.34, keyDir.z);
    const projX = -keyDir.x * invZ;
    const projY = -keyDir.y * invZ;

    const toCX = (wx: number) => (wx / (2 * halfW) + 0.5) * SHADOW_W;
    const toCY = (wy: number) => (0.5 - wy / (2 * halfH)) * SHADOW_H;

    const ctx = this.shadowCtx;
    const sctx = this.shadowScratchCtx;
    ctx.globalCompositeOperation = 'source-over';
    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.fillStyle = '#000000';
    ctx.fillRect(0, 0, SHADOW_W, SHADOW_H);

    let anyShadow = false;
    for (const g of grids) {
      if (g.maxLift < 0.003) continue;
      anyShadow = true;
      const { cols, rows, pts } = g;

      // Pass A: Directional key-light soft projected shadow -> Red channel
      sctx.clearRect(0, 0, SHADOW_W, SHADOW_H);
      sctx.fillStyle = '#ff0000';
      sctx.strokeStyle = '#ff0000';
      sctx.lineWidth = 0.7;
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const i00 = (r * cols + c) * 3;
          const i10 = (r * cols + c + 1) * 3;
          const i11 = ((r + 1) * cols + c + 1) * 3;
          const i01 = ((r + 1) * cols + c) * 3;
          const l00 = pts[i00 + 2];
          const l10 = pts[i10 + 2];
          const l11 = pts[i11 + 2];
          const l01 = pts[i01 + 2];
          const avgL = (l00 + l10 + l11 + l01) * 0.25;
          const maxL = Math.max(l00, l10, l11, l01);
          const qLift = avgL * 0.45 + maxL * 0.55;
          if (qLift < 0.0025) continue;

          sctx.globalAlpha = smoothstep(0.0025, 0.032, qLift);
          sctx.beginPath();
          sctx.moveTo(toCX(pts[i00] + l00 * projX), toCY(pts[i00 + 1] + l00 * projY));
          sctx.lineTo(toCX(pts[i10] + l10 * projX), toCY(pts[i10 + 1] + l10 * projY));
          sctx.lineTo(toCX(pts[i11] + l11 * projX), toCY(pts[i11 + 1] + l11 * projY));
          sctx.lineTo(toCX(pts[i01] + l01 * projX), toCY(pts[i01 + 1] + l01 * projY));
          sctx.closePath();
          sctx.fill();
          sctx.stroke();
        }
      }
      const dirBlur = clamp(1.2 + g.maxLift * 6.4, 1.2, 9.2);
      const dirAlpha = clamp(
        smoothstep(0.003, 0.045, g.maxLift) * (1 - 0.14 * smoothstep(0.55, 1.35, g.maxLift)),
        0,
        1,
      );
      ctx.globalCompositeOperation = 'lighter';
      ctx.filter = `blur(${dirBlur.toFixed(1)}px)`;
      ctx.globalAlpha = dirAlpha;
      ctx.drawImage(this.shadowScratch, 0, 0);

      // Pass B: Ambient fold-pocket occlusion directly beneath lifted paper -> Green channel
      sctx.clearRect(0, 0, SHADOW_W, SHADOW_H);
      sctx.fillStyle = '#00ff00';
      sctx.strokeStyle = '#00ff00';
      sctx.lineWidth = 0.7;
      for (let r = 0; r < rows - 1; r++) {
        for (let c = 0; c < cols - 1; c++) {
          const i00 = (r * cols + c) * 3;
          const i10 = (r * cols + c + 1) * 3;
          const i11 = ((r + 1) * cols + c + 1) * 3;
          const i01 = ((r + 1) * cols + c) * 3;
          const l00 = pts[i00 + 2];
          const l10 = pts[i10 + 2];
          const l11 = pts[i11 + 2];
          const l01 = pts[i01 + 2];
          const avgL = (l00 + l10 + l11 + l01) * 0.25;
          const maxL = Math.max(l00, l10, l11, l01);
          const qLift = avgL * 0.45 + maxL * 0.55;
          if (qLift < 0.0025) continue;

          const pocket = smoothstep(0.0025, 0.032, qLift) * (1 - 0.36 * smoothstep(0.32, 1.15, qLift));
          if (pocket <= 0.01) continue;
          sctx.globalAlpha = pocket;
          sctx.beginPath();
          sctx.moveTo(toCX(pts[i00]), toCY(pts[i00 + 1]));
          sctx.lineTo(toCX(pts[i10]), toCY(pts[i10 + 1]));
          sctx.lineTo(toCX(pts[i11]), toCY(pts[i11 + 1]));
          sctx.lineTo(toCX(pts[i01]), toCY(pts[i01 + 1]));
          sctx.closePath();
          sctx.fill();
          sctx.stroke();
        }
      }
      const pktBlur = clamp(1.5 + g.maxLift * 4.8, 1.5, 7.2);
      ctx.filter = `blur(${pktBlur.toFixed(1)}px)`;
      ctx.globalAlpha = 0.96;
      ctx.drawImage(this.shadowScratch, 0, 0);
    }

    ctx.filter = 'none';
    ctx.globalAlpha = 1;
    ctx.globalCompositeOperation = 'source-over';

    if (anyShadow) {
      this.shadowTex.needsUpdate = true;
      this.sharedLight.uShadowBounds.value.set(halfW, halfH, 1, 0);
    } else {
      this.sharedLight.uShadowBounds.value.z = 0;
    }
  }

  /** Synchronize all active airborne turning/hovering meshes & real-time 2D shadows. */
  private syncAirMeshes() {
    if (!this.curve || !this.dims) {
      for (const s of this.airSlots) s.mesh.visible = false;
      this.sharedLight.uShadowBounds.value.z = 0;
      return;
    }

    const activeGrids: LeafShadowGrid[] = [];
    let used = 0;

    if (this.flights.length > 0) {
      // Sort ascending by physical leafIndex so overL & overR obey exact topological bookbinding order!
      const ordered = this.flights.slice().sort((a, b) => a.leafIndex - b.leafIndex);
      const n = ordered.length;
      for (let idx = 0; idx < n && idx < MAX_AIR; idx++) {
        const fl = ordered[idx];
        const slot = this.airSlots[idx];
        const overL = idx;
        const overR = n - 1 - idx;

        const [sx, sy] = leafPaperSeed(fl.leafIndex);
        (slot.bundle.uniforms.uPaperSeed.value as THREE.Vector2).set(sx, sy);
        this.bindBundlePages(slot.bundle, fl.frontPage, fl.backPage);

        const maxLift = deformTurningLeaf(
          slot.mesh.geometry as THREE.BufferGeometry,
          this.curve,
          fl.t,
          fl.bend,
          fl.curl,
          overR,
          overL,
          slot.shadow,
        );
        slot.bundle.uniforms.uAirLift.value = clamp(Math.max(Math.sin(Math.PI * fl.t), maxLift * 2.1), 0, 1);
        slot.mesh.renderOrder = 2 + (fl.t < 0.5 ? overR : overL);
        slot.mesh.visible = true;
        activeGrids.push(slot.shadow);
        used++;
      }
    } else if (this.hover.side !== 0 && this.hover.amount > 0.002) {
      const h = this.hover;
      const slot = this.airSlots[0];
      const t = h.side > 0 ? 0 : 1;
      const curl = buildCornerCurl(
        this.dims.pageW,
        this.dims.pageH,
        h.su,
        h.sv,
        grabTilt(h.sv),
        PEEL.lift * PEEL.hover * h.amount,
        spineSoft(h.su),
      );
      curl.cone *= 0.42;

      const [sx, sy] = leafPaperSeed(h.leafIndex);
      (slot.bundle.uniforms.uPaperSeed.value as THREE.Vector2).set(sx, sy);
      this.bindBundlePages(slot.bundle, h.frontPage, h.backPage);

      const maxLift = deformTurningLeaf(
        slot.mesh.geometry as THREE.BufferGeometry,
        this.curve,
        t,
        0,
        curl,
        0,
        0,
        slot.shadow,
      );
      slot.bundle.uniforms.uAirLift.value = clamp(maxLift * 2.5, 0, 0.55);
      slot.mesh.renderOrder = 2;
      slot.mesh.visible = true;
      activeGrids.push(slot.shadow);
      used = 1;
    }

    for (let i = used; i < MAX_AIR; i++) {
      this.airSlots[i].mesh.visible = false;
    }
    this.updateShadowCanvas(activeGrids);
  }

  /** Hover corner peel when the cursor rests near the left or right fore-edge. */
  setHover(worldX: number, worldY: number) {
    if (!this.payload || !this.dims || this.openness < 0.98 || this.flights.length > 0) {
      this.clearHover();
      return;
    }
    const d = this.dims;
    const absX = Math.abs(worldX);
    const inZone = absX >= d.pageW * 0.62 && absX <= d.pageW * 1.12 && Math.abs(worldY) <= d.pageH * 0.55;
    if (!inZone) {
      this.clearHover();
      return;
    }

    const side: 1 | -1 = worldX > 0 ? 1 : -1;
    if (!this.canTurnFrom(this.physS, side)) {
      this.clearHover();
      return;
    }

    const gu = clamp(absX / d.pageW, 0.72, 0.98);
    const gv = clamp(worldY / d.pageH, -0.48, 0.48);
    const h = this.hover;

    if (h.side !== side) {
      if (h.side !== 0 && h.amount > 0.04) {
        // Let the opposite corner settle down gently before switching
        h.target = 0;
        this.onDirty?.();
        return;
      }
      const k = side > 0 ? this.physS : this.physS - 1;
      const { book } = this.payload;
      const sides = leafSides(book.spreadOffset, book.pageCount, this.leaves, k, book.rtl);
      h.side = side;
      h.leafIndex = k;
      h.frontPage = sides.front;
      h.backPage = sides.back;
      h.su = gu;
      h.sv = gv;
      this.refreshSpreadTextures();
    }

    h.gu = gu;
    h.gv = gv;
    h.target = 1;
    this.onDirty?.();
  }

  clearHover() {
    if (this.hover.target !== 0) {
      this.hover.target = 0;
      this.onDirty?.();
    }
  }

  /** Trigger a physical tap turn (+1 = right->left, -1 = left->right). Supports rapid multi-leaf cascades (up to 4)! */
  turnPhysical(dir: 1 | -1, normY = -0.34, fromCurl?: CurlParams | null): boolean {
    if (!this.payload || !this.dims) return false;
    if (this.openness < 0.98) {
      this.openness = 1;
      this.layoutStaticGeometry();
    }

    // If flipping in the opposite direction or interrupting a drag, commit existing flights cleanly first
    if (this.flights.some((f) => f.dir !== dir || f.mode === 'drag')) {
      this.commitAllFlightsImmediately();
    }
    if (this.flights.length >= MAX_AIR) {
      this.commitOldestFlightImmediately();
    }

    // Determine next leaf index after any already-queued flights in the same direction
    const baseS =
      this.flights.length > 0
        ? dir > 0
          ? this.flights[this.flights.length - 1].leafIndex + 1
          : this.flights[this.flights.length - 1].leafIndex
        : this.physS;

    if (!this.canTurnFrom(baseS, dir)) return false;

    const k = dir > 0 ? baseS : baseS - 1;
    const { book } = this.payload;
    const sides = leafSides(book.spreadOffset, book.pageCount, this.leaves, k, book.rtl);
    const phys = this.getPaperPhysics();
    const dur = BASE_TURN_DUR * clamp(1 + 0.12 * (phys.airy - 1), 0.88, 1.2);

    // If clicking directly on a hovered corner without dragging, hand off seamlessly from the hovered peel!
    let handoff = fromCurl ?? null;
    if (!handoff && this.flights.length === 0 && this.hover.side === dir && this.hover.amount > 0.02) {
      handoff = buildCornerCurl(
        this.dims.pageW,
        this.dims.pageH,
        this.hover.su,
        this.hover.sv,
        grabTilt(this.hover.sv),
        PEEL.lift * PEEL.hover * this.hover.amount,
        spineSoft(this.hover.su),
      );
      handoff.cone = 0;
    }
    this.hover.side = 0;
    this.hover.target = 0;
    this.hover.amount = 0;
    this.hover.vel.v = 0;

    const gv = clamp(normY, -0.46, 0.46);
    const tilt = Math.abs(gv) > 0.12 ? grabTilt(gv) : -0.32;
    const startT = dir > 0 ? 0 : 1;
    const prev = this.flights[this.flights.length - 1];
    const startAge = prev ? Math.min(0, prev.age - APART) : 0;

    const fl: Flight = {
      leafIndex: k,
      dir,
      mode: 'auto',
      age: startAge,
      dur,
      t: startT,
      target: dir > 0 ? 1 : 0,
      goal: dir > 0 ? 1 : 0,
      tv: { v: 0 },
      bend: 0,
      curl: handoff ? { ...handoff } : neutralCurl(tilt, 0.62),
      tip: createTipSpring(startT),
      reachR: this.dims.pageW * 0.98,
      x0: dir * this.dims.pageW * 0.94,
      dragDist: 0,
      peel: null,
      from: handoff ? { ...handoff } : null,
      done: false,
      frontPage: sides.front,
      backPage: sides.back,
    };
    if (!handoff) {
      fl.curl.cone = PEEL.cone * Math.min(1, Math.abs(tilt) / PEEL.tilt) * 0.85;
    }

    this.flights.push(fl);
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.syncAirMeshes();
    this.emitState();
    this.onDirty?.();
    return true;
  }

  /** Begin an interactive drag/peel turn from the left or right outer edge/corner. */
  startDragTurn(dir: 1 | -1, worldX: number, worldY: number): boolean {
    if (!this.payload || !this.dims) return false;
    if (this.openness < 0.98) {
      this.openness = 1;
      this.layoutStaticGeometry();
    }
    if (this.flights.length > 0) this.commitAllFlightsImmediately();
    if (!this.canTurnFrom(this.physS, dir)) return false;

    const k = dir > 0 ? this.physS : this.physS - 1;
    const { book } = this.payload;
    const sides = leafSides(book.spreadOffset, book.pageCount, this.leaves, k, book.rtl);
    const d = this.dims;
    const gu = clamp((worldX * dir) / d.pageW, 0.52, 0.98);
    const gv = clamp(worldY / d.pageH, -0.48, 0.48);

    // Carry hover lift smoothly into the initial press so pressing down never jumps!
    const initPress = this.hover.side === dir ? PEEL.hover * this.hover.amount : 0;
    this.hover.side = 0;
    this.hover.target = 0;
    this.hover.amount = 0;
    this.hover.vel.v = 0;

    const startT = dir > 0 ? 0 : 1;
    const fl: Flight = {
      leafIndex: k,
      dir,
      mode: 'drag',
      age: 0,
      dur: BASE_TURN_DUR,
      t: startT,
      target: startT,
      goal: startT,
      tv: { v: 0 },
      bend: 0,
      curl: neutralCurl(grabTilt(gv), 0.74),
      tip: createTipSpring(startT),
      reachR: Math.max(0.6, gu) * d.pageW * 0.98,
      x0: worldX,
      dragDist: 0,
      peel: {
        gu,
        gv,
        gx: worldX,
        gy: worldY,
        dx: 0,
        dy: 0,
        ang: 0,
        press: initPress,
        pv: { v: 0 },
        hold: true,
      },
      from: null,
      done: false,
      frontPage: sides.front,
      backPage: sides.back,
    };

    this.peelFlight(fl, 0);
    this.flights.push(fl);
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.syncAirMeshes();
    this.onDirty?.();
    return true;
  }

  updateDragTurn(worldX: number, worldY: number) {
    const fl = this.flights.find((f) => f.mode === 'drag');
    if (!fl) return;
    fl.target = Math.acos(clamp(worldX / fl.reachR, -1, 1)) / Math.PI;
    fl.dragDist = Math.abs(worldX - fl.x0);
    if (fl.peel) {
      fl.peel.dx = worldX - fl.peel.gx;
      fl.peel.dy = worldY - fl.peel.gy;
    }
    this.onDirty?.();
  }

  /** Seamless handoff when the user taps a pressed page corner instead of dragging it across. */
  tapDragTurn(): boolean {
    const fl = this.flights.find((f) => f.mode === 'drag');
    if (!fl) return false;
    const dir = fl.dir;
    const normY = fl.peel ? fl.peel.gv : -0.34;
    const snapshot: CurlParams = { ...fl.curl };
    this.flights.splice(this.flights.indexOf(fl), 1);
    return this.turnPhysical(dir, normY, snapshot);
  }

  releaseDragTurn(velocityPxPerSec: number) {
    const fl = this.flights.find((f) => f.mode === 'drag');
    if (!fl) return;
    const over = fl.dir > 0 ? fl.t : 1 - fl.t;
    const flick = -velocityPxPerSec * fl.dir;
    const complete = (over > 0.36 || flick > 420) && flick > -420;
    fl.mode = 'settle';
    fl.goal = complete === (fl.dir > 0) ? 1 : 0;
    fl.target = fl.goal;
    // Carry pointer velocity into the settling arc
    fl.tv.v += clamp(-velocityPxPerSec / 2500, -1.5, 1.5);
    if (complete) this.emitState();
    this.onDirty?.();
  }

  /** Compute dynamic peel & conical curl for an actively dragged leaf. */
  private peelFlight(fl: Flight, dt: number) {
    const P = fl.peel;
    if (!P || !this.dims) return;
    const phys = this.getPaperPhysics();
    if (dt > 0) P.press = smoothDamp(P.press, P.hold ? 1 : 0, P.pv, 0.065, dt);

    // Fold angle responds dynamically to the pointer's drag vector (dm scale: 0.03 dm = 3 mm)
    const L = Math.hypot(P.dx, P.dy);
    if (L > 0.03) {
      const goal = Math.atan2(-P.dy, Math.max(0.5 * L, -fl.dir * P.dx));
      P.ang += (goal - P.ang) * (1 - Math.exp(-Math.max(dt, 0.016) * 9));
    }
    const angle = clamp(grabTilt(P.gv) + PEEL.turn * P.ang * smoothstep(0.05, 0.3, L), -PEEL.tiltMax, PEEL.tiltMax);
    const reach = smoothstep(0, this.dims.pageW * 0.3, fl.dragDist);
    const c = buildCornerCurl(this.dims.pageW, this.dims.pageH, P.gu, P.gv, angle, PEEL.lift * P.press, spineSoft(P.gu));
    const dragAmt = 6.2 * Math.pow(phys.flex, 0.7) * reach * (0.35 + 0.65 * (1 - Math.abs(2 * fl.t - 1)));

    fl.curl.power = c.power;
    fl.curl.span = c.span;
    fl.curl.angle = c.angle;
    fl.curl.amount = lerp(c.amount, dragAmt, reach);
    fl.curl.pivotU = lerp(c.pivotU, 0.74, reach);
    fl.curl.pivotV = lerp(c.pivotV, 0.5, reach);
    const way = fl.dir > 0 ? fl.t : 1 - fl.t;
    fl.curl.cone = c.cone * reach * (1 - 0.6 * smoothstep(0.35, 0.7, way));
  }

  /** Smoothly hand off from a pressed/hovered corner peel into an automatic tap turn. */
  private peelHandoff(fl: Flight, tau: number) {
    const f = fl.from;
    if (!f) return;
    const w = smoothstep(0, 0.35, tau);
    const angle = Math.abs(f.angle) > 0.2 ? f.angle : -0.3;
    const c = fl.curl;
    c.amount = lerp(f.amount, c.amount, w);
    c.angle = lerp(f.angle, angle, w);
    c.pivotU = lerp(f.pivotU, 0.6, w);
    c.pivotV = lerp(f.pivotV, 0.5, w);
    c.span = lerp(f.span, 3.24, w);
    c.cone = w * PEEL.cone * Math.min(1, Math.abs(c.angle) / PEEL.tilt);
  }

  next(): boolean {
    if (!this.payload) return false;
    return this.turnPhysical(this.payload.book.rtl ? -1 : 1);
  }

  prev(): boolean {
    if (!this.payload) return false;
    return this.turnPhysical(this.payload.book.rtl ? 1 : -1);
  }

  jumpToLogicalSpread(logicalR: number) {
    if (!this.payload) return;
    const { book } = this.payload;
    const maxR = maxLogicalSpread(book.pageCount, book.spreadOffset);
    const clamped = Math.max(0, Math.min(maxR, logicalR));
    this.resetAirAndHover();
    this.physS = physSpread(clamped, this.leaves, book.rtl);
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.emitState();
    this.onDirty?.();
  }

  jumpToPage(pageNum: number) {
    if (!this.payload) return;
    const r = logicalSpreadForPage(this.payload.book.spreadOffset, pageNum);
    this.jumpToLogicalSpread(r);
  }

  private commitOldestFlightImmediately() {
    const fl = this.flights.shift();
    if (!fl) return;
    if (fl.goal === (fl.dir > 0 ? 1 : 0)) {
      this.physS = fl.dir > 0 ? Math.max(this.physS, fl.leafIndex + 1) : Math.min(this.physS, fl.leafIndex);
    }
    this.physS = clamp(this.physS, 0, this.leaves);
  }

  private commitAllFlightsImmediately() {
    while (this.flights.length > 0) {
      this.commitOldestFlightImmediately();
    }
    this.layoutStaticGeometry();
    this.refreshSpreadTextures();
    this.syncAirMeshes();
    this.emitState();
  }

  /** Finish landed flights in strict stack order so resting pages & stacks always stay consistent. */
  private finishFlights(): boolean {
    let changed = false;
    for (let again = true; again; ) {
      again = false;
      for (let i = 0; i < this.flights.length; i++) {
        const fl = this.flights[i];
        if (!fl.done) continue;
        const back = fl.goal !== (fl.dir > 0 ? 1 : 0);
        const next = fl.dir > 0 ? fl.leafIndex === this.physS : fl.leafIndex === this.physS - 1;
        if (!back && !next) continue;
        if (!back) {
          this.physS = fl.dir > 0 ? Math.max(this.physS, fl.leafIndex + 1) : Math.min(this.physS, fl.leafIndex);
          this.physS = clamp(this.physS, 0, this.leaves);
        }
        this.flights.splice(i, 1);
        changed = true;
        again = true;
        break;
      }
    }
    if (changed) {
      this.refreshSpreadTextures();
      this.emitState();
    }
    return changed;
  }

  /** Advance opening transition, hover corner peel, multi-leaf turning kinematics & 240Hz tip spring. */
  update(dt: number): boolean {
    this.clockSec += dt;
    let active = false;

    if (Math.abs(this.openTarget - this.openness) > 0.0015) {
      const k = 1 - Math.exp(-dt * 8.2);
      this.openness += (this.openTarget - this.openness) * k;
      if (Math.abs(this.openTarget - this.openness) <= 0.002) {
        this.openness = this.openTarget;
      }
      this.layoutStaticGeometry();
      active = true;
    }

    if (!this.dims || !this.curve || !this.payload) return active;

    // 1. Update hover corner peel when no flights are in the air
    if (this.flights.length === 0) {
      const h = this.hover;
      if (h.side !== 0) {
        const prevAmt = h.amount;
        const smoothTime = h.target > 0.5 ? 0.085 : 0.105;
        h.amount = smoothDamp(h.amount, h.target, h.vel, smoothTime, dt);
        const fk = 1 - Math.exp(-dt * 14);
        const du = (h.gu - h.su) * fk;
        const dv = (h.gv - h.sv) * fk;
        h.su += du;
        h.sv += dv;

        if (h.amount < 0.003 && h.target === 0) {
          h.amount = 0;
          h.side = 0;
          h.vel.v = 0;
          this.refreshSpreadTextures();
          this.syncAirMeshes();
          return true;
        }

        const moving = Math.abs(h.amount - prevAmt) > 1e-4 || Math.abs(du) + Math.abs(dv) > 1e-4;
        if (moving) {
          this.syncAirMeshes();
          active = true;
        }
      }
      return active;
    }

    // 2. Update all airborne turning leaves
    const phys = this.getPaperPhysics();
    for (const fl of this.flights) {
      let heldBend: number | null = null;
      if (fl.mode === 'auto') {
        fl.age += dt;
        const tau = clamp(fl.age / fl.dur, 0, 1);
        const e = easeInOutSine(tau);
        fl.t = fl.dir > 0 ? e : 1 - e;
        fl.bend = fl.dir * 0.6 * Math.pow(phys.flex, 0.8) * Math.sin(2 * Math.PI * tau) * (1 - 0.4 * tau);
        fl.curl.amount = 2.4 * phys.flex * Math.pow(Math.sin(Math.PI * Math.min(1, tau * 1.5)), 0.85) * Math.pow(1 - tau, 0.7);
        if (fl.from) this.peelHandoff(fl, tau);
        if (tau < AUTO_RELEASE_TAU) heldBend = fl.bend;
        fl.done = tau >= 1;
      } else if (fl.mode === 'drag') {
        fl.t = smoothDamp(fl.t, fl.target, fl.tv, 0.07, dt);
        this.peelFlight(fl, dt);
        fl.bend = fl.dir * 0.35 * Math.sin(Math.PI * fl.t);
        heldBend = fl.bend;
        fl.done = false;
      } else {
        fl.t = smoothDamp(fl.t, fl.goal, fl.tv, 0.14 * clamp(Math.pow(phys.airy, 0.25), 0.8, 1.25), dt);
        fl.curl.amount *= Math.exp(-dt * 7);
        fl.done = Math.abs(fl.t - fl.goal) < 0.002 && fl.curl.amount < 0.025;
        if (fl.done) fl.t = fl.goal;
      }

      fl.bend = stepTipSpring(fl.tip, fl.t, dt, this.clockSec, phys, heldBend, fl.mode === 'drag');
      if (fl.done) {
        fl.tip.over += dt;
        fl.done = (Math.abs(fl.tip.b) < 0.014 && Math.abs(fl.tip.bv) < 0.35) || fl.tip.over > 0.32;
      }
    }

    const still = this.flights.every((fl) => {
      const snap = [fl.t, fl.bend, fl.curl.amount, fl.curl.angle, fl.curl.pivotU, fl.curl.cone];
      const was = fl.was;
      fl.was = snap;
      return fl.mode === 'drag' && !!was && snap.every((v, idx) => Math.abs(v - was[idx]) < 1e-5);
    });

    const landed = this.finishFlights();
    this.layoutStaticGeometry();
    this.syncAirMeshes();
    return active || landed || !still;
  }

  getState(zoom = 1): ReaderViewState | null {
    if (!this.payload) return null;
    const { book } = this.payload;
    const effS = this.effectivePhysS();
    const logicalR = logSpread(effS, this.leaves, book.rtl);
    const { left, right } = pagesAtLogical(book.spreadOffset, book.pageCount, logicalR, book.rtl);
    return {
      bookId: book.id,
      logicalSpread: logicalR,
      leaves: this.leaves,
      leftPage: left,
      rightPage: right,
      canLeft: this.canTurnFrom(effS, -1),
      canRight: this.canTurnFrom(effS, 1),
      rtl: book.rtl,
      spreadOffset: book.spreadOffset,
      paperType: book.paperType,
      zoom,
    };
  }

  private emitState() {
    const st = this.getState();
    if (st) this.onStateChange?.(st);
  }

  private refreshSpreadTextures() {
    if (!this.payload) return;
    const { book } = this.payload;

    // Determine which physical leaf is currently exposed on top of the left & right resting stacks
    let leftLeaf = this.physS - 1;
    let rightLeaf = this.physS;

    if (this.flights.length > 0) {
      let minAir = Infinity;
      let maxAir = -Infinity;
      for (const fl of this.flights) {
        if (fl.leafIndex < minAir) minAir = fl.leafIndex;
        if (fl.leafIndex > maxAir) maxAir = fl.leafIndex;
      }
      leftLeaf = Math.min(leftLeaf, minAir - 1);
      rightLeaf = Math.max(rightLeaf, maxAir + 1);
    } else if (this.hover.side !== 0) {
      if (this.hover.side > 0) rightLeaf = this.hover.leafIndex + 1;
      else leftLeaf = this.hover.leafIndex - 1;
    }

    const insideFront = insideFrontCoverPage(book.spreadOffset, book.pageCount);

    // Left resting leaf: visible side is `back`, reverse side (for show-through!) is `front`
    const leftSides = leftLeaf >= 0 ? leafSides(book.spreadOffset, book.pageCount, this.leaves, leftLeaf, book.rtl) : null;
    const leftFrontPage = leftSides ? leftSides.back : !book.rtl ? insideFront : null;
    const leftBackPage = leftSides ? leftSides.front : null;

    // Right resting leaf: visible side is `front`, reverse side (for show-through!) is `back`
    const rightSides = rightLeaf < this.leaves ? leafSides(book.spreadOffset, book.pageCount, this.leaves, rightLeaf, book.rtl) : null;
    const rightFrontPage = rightSides ? rightSides.front : book.rtl ? insideFront : null;
    const rightBackPage = rightSides ? rightSides.back : null;

    const [lSeedX, lSeedY] = leafPaperSeed(leftLeaf);
    const [rSeedX, rSeedY] = leafPaperSeed(rightLeaf);
    (this.leftPageBundle.uniforms.uPaperSeed.value as THREE.Vector2).set(lSeedX, lSeedY);
    (this.rightPageBundle.uniforms.uPaperSeed.value as THREE.Vector2).set(rSeedX, rSeedY);

    this.bindBundlePages(this.leftPageBundle, leftFrontPage, leftBackPage);
    this.bindBundlePages(this.rightPageBundle, rightFrontPage, rightBackPage);

    // Prefetch 3 spreads ahead & 2 behind around the effective spread so rapid turns never flash blank
    const curR = logSpread(this.effectivePhysS(), this.leaves, book.rtl);
    for (const dr of [1, -1, 2, -2, 3]) {
      const sp = pagesAtLogical(book.spreadOffset, book.pageCount, curR + dr, book.rtl);
      if (sp.left) this.ensurePageTexture(sp.left);
      if (sp.right) this.ensurePageTexture(sp.right);
    }
  }

  private bindBundlePages(bundle: PageMaterialBundle, frontPage: number | null, backPage: number | null) {
    bundle.uniforms.uMapFront.value = this.resolvePageTexture(frontPage);
    bundle.uniforms.uMapBack.value = this.resolvePageTexture(backPage);
  }

  private resolvePageTexture(pageNum: number | null): THREE.Texture {
    if (!pageNum || !this.payload) return this.blankTex;
    const key = this.texKey(pageNum);
    const existing = this.textures.get(key);
    if (existing) return existing;
    this.ensurePageTexture(pageNum);
    return this.blankTex;
  }

  private texKey(pageNum: number): string {
    const b = this.payload!.book;
    return `${b.id}:${pageNum}:${b.rtl ? 'r' : 'l'}`;
  }

  private ensurePageTexture(pageNum: number) {
    if (!this.payload) return;
    const { book } = this.payload;
    if (pageNum < 1 || pageNum > book.pageCount) return;
    const key = this.texKey(pageNum);
    if (this.textures.has(key) || this.loadingKeys.has(key)) return;

    this.loadingKeys.add(key);
    const token = this.sessionToken;
    this.renderPageToCanvas(pageNum)
      .then((canvas) => {
        this.loadingKeys.delete(key);
        if (token !== this.sessionToken || !canvas) return;
        const tex = new THREE.CanvasTexture(canvas);
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 16;
        tex.minFilter = THREE.LinearMipmapLinearFilter;
        tex.magFilter = THREE.LinearFilter;
        tex.generateMipmaps = true;
        tex.needsUpdate = true;
        this.textures.set(key, tex);
        this.textureOrder.push(key);
        while (this.textureOrder.length > MAX_TEX_CACHE) {
          const old = this.textureOrder.shift()!;
          if (old === key) continue;
          this.textures.get(old)?.dispose();
          this.textures.delete(old);
        }
        this.refreshSpreadTextures();
        if (this.flights.length > 0 || this.hover.side !== 0) {
          this.syncAirMeshes();
        }
        this.onDirty?.();
      })
      .catch(() => {
        this.loadingKeys.delete(key);
      });
  }

  private async getSourceBitmap(srcIdx: number): Promise<ImageBitmap | null> {
    if (!this.payload) return null;
    const cached = this.bitmaps.get(srcIdx);
    if (cached) {
      const i = this.bitmapOrder.indexOf(srcIdx);
      if (i >= 0) this.bitmapOrder.splice(i, 1);
      this.bitmapOrder.push(srcIdx);
      return cached;
    }
    const url = pageAssetUrl(this.payload.book.id, srcIdx);
    if (!url) return null;
    const res = await fetch(url);
    if (!res.ok) return null;
    const blob = await res.blob();
    const bmp = await createImageBitmap(blob);
    this.bitmaps.set(srcIdx, bmp);
    this.bitmapOrder.push(srcIdx);
    while (this.bitmapOrder.length > MAX_BITMAP_CACHE) {
      const old = this.bitmapOrder.shift()!;
      this.bitmaps.get(old)?.close();
      this.bitmaps.delete(old);
    }
    return bmp;
  }

  private async renderPageToCanvas(pageNum: number): Promise<HTMLCanvasElement | null> {
    if (!this.payload || !this.dims) return null;
    const { book } = this.payload;
    const h = 2048;
    const w = Math.round(h * (this.dims.pageW / this.dims.pageH));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d')!;

    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, w, h);

    if (book.kind === 'novel') {
      const doc = await this.ensureNovelDoc();
      if (doc) {
        return doc.renderPage(pageNum, w, h);
      }
    }

    if (book.format === 'pdf' && isTauriRuntime()) {
      const doc = await this.ensurePdfDoc();
      if (doc) {
        const spec = this.pages[pageNum - 1];
        const pdfPageNum = spec ? spec.src + 1 : pageNum;
        const crop = spec ? spec.crop : 'full';
        return renderPdfPageToCanvas(doc, pdfPageNum, crop, w, h);
      }
    }

    if (book.kind === 'comic') {
      const spec = this.pages[pageNum - 1];
      if (!spec) return canvas;
      const bmp = await this.getSourceBitmap(spec.src);
      if (!bmp) return canvas;

      let sx = 0;
      let sw = bmp.width;
      const sh = bmp.height;
      if (spec.crop === 'left') {
        sw = bmp.width / 2;
      } else if (spec.crop === 'right') {
        sx = bmp.width / 2;
        sw = bmp.width / 2;
      }

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';

      const srcAspect = sw / Math.max(1, sh);
      const boxAspect = w / h;

      if (spec.crop === 'left' || spec.crop === 'right') {
        const scale = Math.min(w / sw, h / sh);
        const dw = sw * scale;
        const dh = sh * scale;
        const dy = (h - dh) / 2;
        const dx = spec.crop === 'left' ? w - dw : 0;
        ctx.drawImage(bmp, sx, 0, sw, sh, dx, dy, dw, dh);
      } else if (Math.abs(srcAspect / boxAspect - 1) <= 0.14) {
        const scale = Math.max(w / sw, h / sh);
        const dw = sw * scale;
        const dh = sh * scale;
        ctx.drawImage(bmp, sx, 0, sw, sh, (w - dw) / 2, (h - dh) / 2, dw, dh);
      } else {
        const scale = Math.min(w / sw, h / sh);
        const dw = sw * scale;
        const dh = sh * scale;
        ctx.drawImage(bmp, sx, 0, sw, sh, (w - dw) / 2, (h - dh) / 2, dw, dh);
      }
      return canvas;
    }

    ctx.fillStyle = '#24221e';
    ctx.font = '500 68px Georgia, "Songti SC", "SimSun", serif';
    ctx.textAlign = 'center';
    ctx.fillText(book.title, w / 2, h * 0.38);
    ctx.fillStyle = 'rgba(36, 34, 30, 0.56)';
    ctx.font = '400 40px system-ui, sans-serif';
    ctx.fillText(`${book.kind.toUpperCase()} (${book.format.toUpperCase()}) · Page ${pageNum}`, w / 2, h * 0.48);
    ctx.font = '400 32px "Microsoft YaHei", sans-serif';
    ctx.fillText(book.kind === 'novel' ? '小说排版阅读引擎将在下一里程碑接入' : 'PDF 矢量渲染与批注将在后续里程碑接入', w / 2, h * 0.56);
    return canvas;
  }

  drawLoupeAt(side: 'left' | 'right', pageU: number, pageV: number, outCanvas: HTMLCanvasElement) {
    const st = this.getState();
    if (!st) return;
    const pageNum = side === 'left' ? st.leftPage : st.rightPage;
    if (!pageNum) return;
    const tex = this.textures.get(this.texKey(pageNum));
    const src = tex?.image as HTMLCanvasElement | undefined;
    if (!src) return;
    const ctx = outCanvas.getContext('2d')!;
    const W = outCanvas.width;
    const H = outCanvas.height;
    ctx.clearRect(0, 0, W, H);
    const cropSize = src.width * 0.24;
    const cx = pageU * src.width;
    const cy = pageV * src.height;
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, cx - cropSize / 2, cy - cropSize / 2, cropSize, cropSize, 0, 0, W, H);
  }

  private clearTextureCache() {
    for (const tex of this.textures.values()) tex.dispose();
    this.textures.clear();
    this.textureOrder.length = 0;
    this.loadingKeys.clear();
  }

  private clearCaches() {
    this.clearTextureCache();
    for (const bmp of this.bitmaps.values()) bmp.close();
    this.bitmaps.clear();
    this.bitmapOrder.length = 0;
  }

  dispose() {
    this.destroyPdfDoc();
    this.destroyNovelDoc();
    this.clearCaches();
    this.blankTex.dispose();
    this.shadowTex.dispose();
    this.group.traverse((o) => {
      if ((o as THREE.Mesh).geometry) (o as THREE.Mesh).geometry.dispose();
    });
  }
}
