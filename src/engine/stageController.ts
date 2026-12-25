import * as THREE from 'three';
import type { BookOpenPayload, BookRecord, LightMood, OutlineItem } from '../types';
import { coverAssetUrl } from '../api/bridge';
import { createShelfBookRig, type ShelfBookRig } from './bookMesh';
import { OpenBookEngine, type ReaderViewState } from './openBookEngine';
import {
  createStudioEnvMap,
  getDeskBackdropTexture,
  getOakTextures,
  getSurfaceNormalMap,
} from './paperMaterials';

export interface StageCallbacks {
  onSelectBook: (book: BookRecord | null) => void;
  onRequestOpenBook: (book: BookRecord) => void;
  onReaderState: (state: ReaderViewState | null) => void;
  onNovelPaginated?: (bookId: string, pageCount: number, outline: OutlineItem[]) => void;
  onLoupeSample?: (hit: { side: 'left' | 'right'; u: number; v: number; clientX: number; clientY: number } | null) => void;
}

const DEG = Math.PI / 180;
const READ_PITCH_RAD = 17.5 * DEG;
const FULL_MARGIN = { side: 14, top: 44, bottom: 18 };

interface MoodRig {
  bg: string;
  // Shelf + cover-board PBR lighting
  hemiSky: string;
  hemiGround: string;
  hemiReading: number;
  hemiShelf: number;
  keyCol: string;
  keyReading: number;
  keyShelf: number;
  fillCol: string;
  fillReading: number;
  fillShelf: number;
  spotCol: string;
  spotReading: number;
  spotShelf: number;
  // Physical page-shader lighting (calibrated so flat daylight sums cleanly to ~1.0)
  pageDome: [number, number, number];
  pageKey: [number, number, number];
  pageLampCol: [number, number, number];
  pageLampPos: [number, number, number];
  pageLampCone: [number, number];
}

const MOODS: Record<LightMood, MoodRig> = {
  day: {
    bg: '#e4ded2',
    hemiSky: '#ffffff',
    hemiGround: '#d4cab5',
    hemiReading: 0.72,
    hemiShelf: 0.74,
    keyCol: '#fffaf0',
    keyReading: 1.05,
    keyShelf: 1.15,
    fillCol: '#dce8f8',
    fillReading: 0.26,
    fillShelf: 0.3,
    spotCol: '#fff5e0',
    spotReading: 0.0,
    spotShelf: 0.0,
    pageDome: [0.485, 0.506, 0.533],
    pageKey: [0.741, 0.704, 0.643],
    pageLampCol: [0, 0, 0],
    pageLampPos: [-1.4, 2.0, 4.0],
    pageLampCone: [-3, -2],
  },
  lamp: {
    bg: '#1b1510',
    hemiSky: '#6b4f36',
    hemiGround: '#241a12',
    hemiReading: 0.26,
    hemiShelf: 0.32,
    keyCol: '#ffcf88',
    keyReading: 0.55,
    keyShelf: 1.05,
    fillCol: '#5c422f',
    fillReading: 0.14,
    fillShelf: 0.18,
    spotCol: '#ffc26a',
    spotReading: 2.2,
    spotShelf: 0.9,
    pageDome: [0.105, 0.084, 0.064],
    pageKey: [0.075, 0.062, 0.05],
    pageLampCol: [2.35, 1.62, 0.92],
    pageLampPos: [-1.35, 1.95, 3.85],
    pageLampCone: [0.34, 0.72],
  },
  night: {
    bg: '#12151c',
    hemiSky: '#43516b',
    hemiGround: '#161a24',
    hemiReading: 0.3,
    hemiShelf: 0.35,
    keyCol: '#dce8fc',
    keyReading: 0.58,
    keyShelf: 0.92,
    fillCol: '#384863',
    fillReading: 0.18,
    fillShelf: 0.22,
    spotCol: '#cfe0fa',
    spotReading: 1.4,
    spotShelf: 0.5,
    pageDome: [0.145, 0.172, 0.218],
    pageKey: [0.175, 0.205, 0.255],
    pageLampCol: [1.28, 1.42, 1.68],
    pageLampPos: [-1.25, 1.85, 4.1],
    pageLampCone: [0.28, 0.7],
  },
};

const _projCorner = new THREE.Vector3();

export class StageController {
  private canvas: HTMLCanvasElement;
  private renderer: THREE.WebGLRenderer;
  private scene: THREE.Scene;
  private camera: THREE.PerspectiveCamera;
  private cb: StageCallbacks;

  private hemiLight: THREE.HemisphereLight;
  private keyLight: THREE.DirectionalLight;
  private fillLight: THREE.DirectionalLight;
  private spotLight: THREE.SpotLight;
  private envMaps: Partial<Record<LightMood, THREE.Texture>> = {};

  private shelfGroup = new THREE.Group();
  private shelfWallMat: THREE.MeshStandardMaterial;
  private deskMesh: THREE.Mesh;
  private deskMat: THREE.MeshStandardMaterial;

  private rigs: ShelfBookRig[] = [];
  private selectedIndex = 0;
  private scrollPos = 0;
  private scrollTarget = 0;
  private bookYaws: number[] = [];

  readonly openBook: OpenBookEngine;
  private mode: 'shelf' | 'reading' = 'shelf';
  private mood: LightMood = 'day';
  private zoom = 1;
  private zoomTarget = 1;
  private pan = new THREE.Vector2();
  private panTarget = new THREE.Vector2();
  private loupeEnabled = false;

  private raycaster = new THREE.Raycaster();
  private pointerDown = false;
  private pointerStart = { x: 0, y: 0, t: 0, lastX: 0, lastT: 0, vx: 0 };
  private dragKind: 'none' | 'shelf' | 'turn' | 'pan' = 'none';
  private rafId = 0;
  private lastT = performance.now();
  private dirtyFrames = 4;

  constructor(canvas: HTMLCanvasElement, cb: StageCallbacks) {
    this.canvas = canvas;
    this.cb = cb;

    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance' });
    this.renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    // Page ShaderMaterial executes its own calibrated highlight-shoulder & sRGB curve; keep NoToneMapping so colors never double-compress!
    this.renderer.toneMapping = THREE.NoToneMapping;

    this.scene = new THREE.Scene();
    // Tight near/far plane (0.8..36) boosts 24-bit GPU depth precision by 8x across the open book!
    this.camera = new THREE.PerspectiveCamera(24, 1, 0.8, 36);

    this.hemiLight = new THREE.HemisphereLight('#ffffff', '#d4cab5', 0.72);
    this.keyLight = new THREE.DirectionalLight('#fffaf0', 1.1);
    this.keyLight.castShadow = true;
    this.keyLight.shadow.mapSize.set(2048, 2048);
    this.keyLight.shadow.bias = -0.0003;
    this.keyLight.shadow.normalBias = 0.014;
    this.keyLight.shadow.radius = 4.0;
    this.keyLight.shadow.camera.near = 0.8;
    this.keyLight.shadow.camera.far = 20;

    this.fillLight = new THREE.DirectionalLight('#dce8f8', 0.28);
    this.fillLight.position.set(4.2, -1.5, 3.2);

    this.spotLight = new THREE.SpotLight('#ffc26a', 0, 18, Math.PI * 0.34, 0.85, 1.1);
    this.spotLight.position.set(-1.3, 1.9, 4.0);
    this.spotLight.target.position.set(0, 0, 0);

    this.scene.add(this.hemiLight, this.keyLight, this.keyLight.target, this.fillLight, this.spotLight, this.spotLight.target);

    // Tactile European oak shelf plank with beveled front trim + gallery wall
    const oak = getOakTextures();
    const oakMat = new THREE.MeshStandardMaterial({
      map: oak.map,
      normalMap: oak.normalMap,
      normalScale: new THREE.Vector2(0.45, 0.45),
      roughness: 0.68,
      metalness: 0.02,
      envMapIntensity: 0.52,
    });
    const plankMesh = new THREE.Mesh(new THREE.BoxGeometry(36, 0.16, 2.9), oakMat);
    plankMesh.position.set(0, -0.08, 0.14);
    plankMesh.receiveShadow = true;
    plankMesh.castShadow = true;

    const frontTrim = new THREE.Mesh(new THREE.BoxGeometry(36, 0.04, 0.08), oakMat);
    frontTrim.position.set(0, -0.018, 1.6);
    frontTrim.rotation.x = Math.PI / 4;
    frontTrim.receiveShadow = true;

    this.shelfWallMat = new THREE.MeshStandardMaterial({
      map: getDeskBackdropTexture('day'),
      color: '#ffffff',
      roughness: 0.96,
      metalness: 0,
      envMapIntensity: 0.2,
    });
    const wallMesh = new THREE.Mesh(new THREE.PlaneGeometry(28, 14), this.shelfWallMat);
    wallMesh.position.set(0, 3.6, -1.35);
    wallMesh.receiveShadow = true;

    this.shelfGroup.add(wallMesh, plankMesh, frontTrim);
    this.scene.add(this.shelfGroup);

    // Tactile matte reading desk plane
    this.deskMat = new THREE.MeshStandardMaterial({
      map: getDeskBackdropTexture('day'),
      normalMap: getSurfaceNormalMap('desk'),
      normalScale: new THREE.Vector2(0.2, 0.2),
      color: '#ffffff',
      roughness: 0.94,
      metalness: 0.0,
      envMapIntensity: 0.26,
    });
    this.deskMesh = new THREE.Mesh(new THREE.PlaneGeometry(16, 12), this.deskMat);
    this.deskMesh.position.set(0, 0, -0.036);
    this.deskMesh.receiveShadow = true;
    this.deskMesh.visible = false;
    this.scene.add(this.deskMesh);

    this.openBook = new OpenBookEngine({
      onStateChange: (st) => this.cb.onReaderState({ ...st, zoom: this.zoomTarget }),
      onDirty: () => this.invalidate(),
      onNovelPaginated: (bookId, pageCount, outline) => this.cb.onNovelPaginated?.(bookId, pageCount, outline),
    });
    this.scene.add(this.openBook.group);

    this.setMood('day');
    this.positionShelfCamera();
    this.resize();
    this.bindEvents();
    this.loop();
  }

  invalidate(frames = 3) {
    this.dirtyFrames = Math.max(this.dirtyFrames, frames);
  }

  getMood(): LightMood {
    return this.mood;
  }

  private applyLightingRig() {
    const m = MOODS[this.mood];
    const isRead = this.mode === 'reading';

    this.scene.background = new THREE.Color(m.bg);

    let env = this.envMaps[this.mood];
    if (!env) {
      env = createStudioEnvMap(this.renderer, this.mood);
      this.envMaps[this.mood] = env;
    }
    this.scene.environment = env;

    // Shelf / cover-board / desk Three.js lights
    this.hemiLight.color.set(m.hemiSky);
    this.hemiLight.groundColor.set(m.hemiGround);
    this.hemiLight.intensity = isRead ? m.hemiReading : m.hemiShelf;

    this.keyLight.color.set(m.keyCol);
    this.keyLight.intensity = isRead ? m.keyReading : m.keyShelf;
    if (isRead) {
      this.keyLight.position.set(-3.4, 2.5, 4.9);
      this.keyLight.target.position.set(0, 0, 0.05);
      const sc = 3.2;
      this.keyLight.shadow.camera.left = -sc;
      this.keyLight.shadow.camera.right = sc;
      this.keyLight.shadow.camera.top = sc;
      this.keyLight.shadow.camera.bottom = -sc;
    } else {
      this.keyLight.position.set(-3.8, 5.2, 5.4);
      this.keyLight.target.position.set(0, 1.0, 0);
      const sc = 5.4;
      this.keyLight.shadow.camera.left = -sc;
      this.keyLight.shadow.camera.right = sc;
      this.keyLight.shadow.camera.top = sc;
      this.keyLight.shadow.camera.bottom = -sc;
    }
    this.keyLight.shadow.camera.updateProjectionMatrix();

    this.fillLight.color.set(m.fillCol);
    this.fillLight.intensity = isRead ? m.fillReading : m.fillShelf;
    this.fillLight.position.set(isRead ? 4.2 : 4.4, isRead ? -1.4 : 2.4, 3.2);

    this.spotLight.color.set(m.spotCol);
    this.spotLight.intensity = isRead ? m.spotReading : m.spotShelf;
    this.spotLight.position.set(...m.pageLampPos);

    // Synchronize physical page shader uniforms cleanly
    const u = this.openBook.sharedLight;
    u.uDome.value.set(...m.pageDome);
    u.uKey.value.set(...m.pageKey);
    u.uKeyDir.value.set(-0.58, 0.42, 0.72).normalize();
    u.uLampCol.value.set(...m.pageLampCol);
    u.uLampPos.value.set(...m.pageLampPos);
    u.uLampDir.value.set(-m.pageLampPos[0] * 0.6, -m.pageLampPos[1] * 0.65, -m.pageLampPos[2]).normalize();
    u.uLampCone.value.set(...m.pageLampCone);

    const backdrop = getDeskBackdropTexture(this.mood);
    this.deskMat.map = backdrop;
    // Calibrate desk reflectance so it stays a calm matte museum surface beneath bright sunlit paper
    this.deskMat.color.set(this.mood === 'day' ? '#b8b1a5' : this.mood === 'lamp' ? '#c8bca9' : '#b2bccb');
    this.deskMat.needsUpdate = true;
    this.shelfWallMat.map = backdrop;
    this.shelfWallMat.color.set(this.mood === 'day' ? '#c2bbb0' : '#c8c0b4');
    this.shelfWallMat.needsUpdate = true;

    this.invalidate(4);
  }

  setMood(mood: LightMood) {
    this.mood = mood;
    this.applyLightingRig();
  }

  setLoupe(on: boolean) {
    this.loupeEnabled = on;
    if (on) this.openBook.clearHover();
    if (!on) this.cb.onLoupeSample?.(null);
    this.invalidate();
  }

  setBooks(books: BookRecord[], preserveId?: string | null) {
    for (const r of this.rigs) {
      this.shelfGroup.remove(r.group);
      r.disposables.forEach((d) => d.dispose());
    }
    this.rigs = books.map((b) => {
      const rig = createShelfBookRig(b, b.hasCover ? coverAssetUrl(b.id) : null);
      this.shelfGroup.add(rig.group);
      return rig;
    });
    this.bookYaws = this.rigs.map(() => Math.PI / 2);

    let idx = 0;
    if (preserveId) {
      const found = books.findIndex((b) => b.id === preserveId);
      if (found >= 0) idx = found;
    } else if (this.selectedIndex < books.length) {
      idx = this.selectedIndex;
    }
    this.selectedIndex = Math.max(0, Math.min(Math.max(0, books.length - 1), idx));
    this.scrollTarget = this.selectedIndex;
    this.scrollPos = this.selectedIndex;
    if (this.rigs[this.selectedIndex]) this.bookYaws[this.selectedIndex] = 0;

    this.layoutShelf(0);
    this.cb.onSelectBook(this.rigs[this.selectedIndex]?.book ?? null);
    this.invalidate(6);
  }

  selectIndex(idx: number) {
    if (!this.rigs.length) return;
    const clamped = Math.max(0, Math.min(this.rigs.length - 1, idx));
    this.selectedIndex = clamped;
    this.scrollTarget = clamped;
    this.cb.onSelectBook(this.rigs[clamped].book);
    this.invalidate(10);
  }

  selectById(bookId: string) {
    const idx = this.rigs.findIndex((r) => r.book.id === bookId);
    if (idx >= 0) this.selectIndex(idx);
  }

  stepShelf(dir: -1 | 1) {
    this.selectIndex(this.selectedIndex + dir);
  }

  openReader(payload: BookOpenPayload) {
    this.mode = 'reading';
    this.shelfGroup.visible = false;
    this.deskMesh.visible = true;
    this.zoom = this.zoomTarget = 1;
    this.pan.set(0, 0);
    this.panTarget.set(0, 0);
    this.openBook.open(payload, true);
    this.applyLightingRig();
    this.positionReadingCamera();
    this.invalidate(16);
  }

  closeReader() {
    this.mode = 'shelf';
    this.openBook.close();
    this.deskMesh.visible = false;
    this.shelfGroup.visible = true;
    this.loupeEnabled = false;
    this.cb.onLoupeSample?.(null);
    this.zoom = this.zoomTarget = 1;
    this.pan.set(0, 0);
    this.panTarget.set(0, 0);
    this.applyLightingRig();
    this.positionShelfCamera();
    this.cb.onReaderState(null);
    this.invalidate(12);
  }

  adjustZoom(factor: number) {
    if (this.mode !== 'reading') return;
    this.zoomTarget = Math.max(1, Math.min(3.2, this.zoomTarget * factor));
    if (this.zoomTarget > 1.05) this.openBook.clearHover();
    if (this.zoomTarget <= 1.02) {
      this.zoomTarget = 1;
      this.panTarget.set(0, 0);
    }
    this.clampPan();
    const st = this.openBook.getState(this.zoomTarget);
    if (st) this.cb.onReaderState(st);
    this.invalidate(8);
  }

  resetZoom() {
    this.zoomTarget = 1;
    this.panTarget.set(0, 0);
    const st = this.openBook.getState(1);
    if (st) this.cb.onReaderState(st);
    this.invalidate(8);
  }

  private clampPan() {
    const d = this.openBook.physicalDims;
    if (!d) return;
    const maxX = d.coverW * (1 - 1 / this.zoomTarget) * 1.1;
    const maxY = (d.coverH / 2) * (1 - 1 / this.zoomTarget) * 1.1;
    this.panTarget.x = Math.max(-maxX, Math.min(maxX, this.panTarget.x));
    this.panTarget.y = Math.max(-maxY, Math.min(maxY, this.panTarget.y));
  }

  private positionShelfCamera() {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    const aspect = w / Math.max(1, h);
    const dist = aspect < 1.2 ? 7.6 : 6.4;
    this.camera.fov = 25;
    this.camera.zoom = 1;
    this.camera.position.set(0, 1.36, dist);
    this.camera.lookAt(0, 1.06, 0);
    this.camera.updateProjectionMatrix();
  }

  /**
   * Pixel-projected 8-corner bounding-box camera fit:
   * Tilts the view to an authentic ~17.5 deg reading angle (revealing sculpted curved head/tail stacks and
   * spine arch!), then iteratively solves camera distance & vertical centering so the open book fills the
   * viewport tightly within FULL_MARGIN (`14px` side, `26px` top, `16px` bottom).
   * Smoothly levels toward 3 deg when zoomed in so zoomed text isn't foreshortened!
   */
  private positionReadingCamera() {
    const d = this.openBook.physicalDims;
    if (!d) return;
    const W = this.canvas.clientWidth || window.innerWidth;
    const H = this.canvas.clientHeight || window.innerHeight;
    const aspect = W / Math.max(1, H);
    this.camera.fov = 22;
    this.camera.aspect = aspect;
    const tanH = Math.tan((this.camera.fov * DEG) / 2);

    const zoomFlat = Math.max(0, Math.min(1, (this.zoom - 1.02) / 0.68));
    const smoothFlat = zoomFlat * zoomFlat * (3 - 2 * zoomFlat);
    const pitch = READ_PITCH_RAD * (1 - smoothFlat) + 3 * DEG * smoothFlat;

    const availW = Math.max(120, W - 2 * FULL_MARGIN.side);
    const availH = Math.max(120, H - FULL_MARGIN.top - FULL_MARGIN.bottom);
    const targetMidY = (FULL_MARGIN.top + (H - FULL_MARGIN.bottom)) * 0.5;

    // Physical 3D bounding box of the fully open spread (matching OpenBookEngine's fixed cover board span)
    const spinePad = d.paperback ? 0.002 : 0.01;
    const boardW = Math.max(d.coverW, d.pageW + (d.paperback ? d.blockT * 0.025 : d.blockT * 0.14) + d.overhang);
    const halfW = boardW + spinePad + 0.02;
    const halfH = d.coverH * 0.5;
    const minZ = -d.boardT;
    const maxZ = d.blockT * 0.95 + 0.05;

    let dist = Math.max((halfH * 2 * Math.cos(pitch) + maxZ * 0.4) / ((2 * tanH * availH) / H), (halfW * 2) / ((2 * tanH * aspect * availW) / W));
    let centerY = 0;

    const placeCam = (dVal: number, yMid: number, zoomVal: number) => {
      this.camera.zoom = zoomVal;
      this.camera.position.set(
        this.pan.x,
        this.pan.y + yMid - Math.sin(pitch) * dVal,
        Math.cos(pitch) * dVal + maxZ * 0.35,
      );
      this.camera.lookAt(this.pan.x, this.pan.y + yMid, maxZ * 0.35);
      this.camera.updateMatrixWorld();
      this.camera.updateProjectionMatrix();
    };

    const measureScreenBox = () => {
      let left = Infinity;
      let right = -Infinity;
      let top = Infinity;
      let bottom = -Infinity;
      for (let i = 0; i < 8; i++) {
        _projCorner.set(i & 1 ? halfW : -halfW, i & 2 ? halfH : -halfH, i & 4 ? maxZ : minZ);
        _projCorner.project(this.camera);
        const sx = ((_projCorner.x + 1) * 0.5) * W;
        const sy = ((1 - _projCorner.y) * 0.5) * H;
        if (sx < left) left = sx;
        if (sx > right) right = sx;
        if (sy < top) top = sy;
        if (sy > bottom) bottom = sy;
      }
      return { left, right, top, bottom };
    };

    // Iteratively fit exact projected pixel rectangle at zoom=1, then apply live user zoom
    const savedPanX = this.pan.x;
    const savedPanY = this.pan.y;
    this.pan.set(0, 0);
    for (let iter = 0; iter < 5; iter++) {
      placeCam(dist, centerY, 1);
      const b = measureScreenBox();
      const k = Math.max((b.right - b.left) / availW, (b.bottom - b.top) / availH);
      if (Number.isFinite(k) && Math.abs(k - 1) > 0.002) {
        dist *= k;
      }
      const midY = (b.top + b.bottom) * 0.5;
      const worldPerPx = (2 * tanH * dist) / H;
      // Screen Y grows downward while world Y grows upward: subtract to move the book toward targetMidY!
      centerY -= (midY - targetMidY) * worldPerPx;
    }
    this.pan.set(savedPanX, savedPanY);
    placeCam(dist, centerY, this.zoom);

    // Keep physical page shader eye vector synced for accurate coated GGX sheen
    this.openBook.sharedLight.uEye.value.copy(this.camera.position);

    // Scale tactile desk surface cleanly across the full camera frustum
    const visH = 2 * dist * tanH * 1.6;
    const visW = visH * aspect;
    this.deskMesh.scale.set(visW / 16, visH / 12, 1);
  }

  private layoutShelf(dt: number): boolean {
    let moving = false;
    const k = dt > 0 ? 1 - Math.exp(-dt * 11) : 1;
    const prevScroll = this.scrollPos;
    this.scrollPos += (this.scrollTarget - this.scrollPos) * k;
    if (Math.abs(this.scrollPos - prevScroll) > 1e-4) moving = true;

    const n = this.rigs.length;
    if (!n) return moving;

    const widths: number[] = [];
    for (let i = 0; i < n; i++) {
      const rig = this.rigs[i];
      const wantYaw = i === this.selectedIndex ? 0 : Math.PI / 2;
      this.bookYaws[i] += (wantYaw - this.bookYaws[i]) * k;
      if (Math.abs(wantYaw - this.bookYaws[i]) > 0.002) moving = true;
      const faceFrac = 1 - this.bookYaws[i] / (Math.PI / 2);
      const w = rig.dims.totalT * (1 - faceFrac) + rig.dims.coverW * faceFrac;
      widths.push(w + 0.08 + 0.14 * faceFrac);
    }

    const xs: number[] = new Array(n).fill(0);
    for (let i = 1; i < n; i++) {
      xs[i] = xs[i - 1] + (widths[i - 1] + widths[i]) * 0.5;
    }

    const i0 = Math.max(0, Math.min(n - 1, Math.floor(this.scrollPos)));
    const i1 = Math.max(0, Math.min(n - 1, Math.ceil(this.scrollPos)));
    const frac = this.scrollPos - i0;
    const centerX = xs[i0] * (1 - frac) + xs[i1] * frac;

    for (let i = 0; i < n; i++) {
      const rig = this.rigs[i];
      const faceFrac = 1 - this.bookYaws[i] / (Math.PI / 2);
      rig.group.position.set(xs[i] - centerX, 0, faceFrac * 0.56);
      rig.group.rotation.y = this.bookYaws[i];
    }

    return moving;
  }

  resize = () => {
    const w = this.canvas.parentElement?.clientWidth || window.innerWidth;
    const h = this.canvas.parentElement?.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.camera.aspect = w / Math.max(1, h);
    if (this.mode === 'reading') this.positionReadingCamera();
    else this.positionShelfCamera();
    this.invalidate();
  };

  private ndc(clientX: number, clientY: number): THREE.Vector2 {
    const rect = this.canvas.getBoundingClientRect();
    return new THREE.Vector2(((clientX - rect.left) / rect.width) * 2 - 1, -((clientY - rect.top) / rect.height) * 2 + 1);
  }

  private pickShelfBook(clientX: number, clientY: number): number {
    this.raycaster.setFromCamera(this.ndc(clientX, clientY), this.camera);
    const hits = this.raycaster.intersectObjects(this.shelfGroup.children, true);
    for (const h of hits) {
      let cur: THREE.Object3D | null = h.object;
      while (cur) {
        if (cur.userData.bookId) {
          return this.rigs.findIndex((r) => r.book.id === cur!.userData.bookId);
        }
        cur = cur.parent;
      }
    }
    return -1;
  }

  private hitOpenBookPlane(clientX: number, clientY: number): { x: number; y: number } | null {
    this.raycaster.setFromCamera(this.ndc(clientX, clientY), this.camera);
    const plane = new THREE.Plane(new THREE.Vector3(0, 0, 1), -0.06);
    const pt = new THREE.Vector3();
    if (!this.raycaster.ray.intersectPlane(plane, pt)) return null;
    return { x: pt.x, y: pt.y };
  }

  private onPointerDown = (e: PointerEvent) => {
    if (e.button !== 0) return;
    const now = performance.now();
    this.pointerDown = true;
    this.pointerStart = { x: e.clientX, y: e.clientY, t: now, lastX: e.clientX, lastT: now, vx: 0 };
    this.dragKind = 'none';
    this.canvas.setPointerCapture?.(e.pointerId);

    if (this.mode === 'reading' && this.zoom <= 1.05 && !this.loupeEnabled) {
      const pt = this.hitOpenBookPlane(e.clientX, e.clientY);
      const d = this.openBook.physicalDims;
      if (pt && d && Math.abs(pt.y) <= d.coverH * 0.56 && Math.abs(pt.x) >= d.pageW * 0.52 && Math.abs(pt.x) <= d.coverW * 1.18) {
        const dir: 1 | -1 = pt.x > 0 ? 1 : -1;
        if (this.openBook.startDragTurn(dir, pt.x, pt.y)) {
          this.dragKind = 'turn';
        }
      }
    }
  };

  private onPointerLeave = () => {
    if (this.mode === 'reading' && !this.pointerDown) {
      this.openBook.clearHover();
    }
  };

  private onPointerMove = (e: PointerEvent) => {
    if (this.mode === 'reading' && this.loupeEnabled && this.openBook.physicalDims) {
      const pt = this.hitOpenBookPlane(e.clientX, e.clientY);
      const d = this.openBook.physicalDims;
      if (pt && Math.abs(pt.x) <= d.pageW && Math.abs(pt.y) <= d.pageH / 2) {
        const side: 'left' | 'right' = pt.x < 0 ? 'left' : 'right';
        const u = side === 'left' ? (pt.x + d.pageW) / d.pageW : pt.x / d.pageW;
        const v = 0.5 - pt.y / d.pageH;
        this.cb.onLoupeSample?.({ side, u, v, clientX: e.clientX, clientY: e.clientY });
      } else {
        this.cb.onLoupeSample?.(null);
      }
    }

    if (!this.pointerDown) {
      if (this.mode === 'reading' && !this.loupeEnabled && this.zoom <= 1.05) {
        const pt = this.hitOpenBookPlane(e.clientX, e.clientY);
        if (pt) this.openBook.setHover(pt.x, pt.y);
        else this.openBook.clearHover();
      }
      return;
    }

    const dx = e.clientX - this.pointerStart.x;
    const dy = e.clientY - this.pointerStart.y;
    const now = performance.now();
    const stepX = e.clientX - this.pointerStart.lastX;
    const stepDt = Math.max(4, now - this.pointerStart.lastT);
    const instVx = (stepX / stepDt) * 1000;
    this.pointerStart.vx = this.pointerStart.vx * 0.45 + instVx * 0.55;
    this.pointerStart.lastX = e.clientX;
    this.pointerStart.lastT = now;

    if (this.mode === 'shelf') {
      if (this.dragKind === 'none' && Math.abs(dx) > 6) this.dragKind = 'shelf';
      if (this.dragKind === 'shelf' && this.rigs.length) {
        const next = this.selectedIndex - dx / 130;
        this.scrollTarget = Math.max(-0.3, Math.min(this.rigs.length - 0.7, next));
        this.invalidate(4);
      }
      return;
    }

    if (this.dragKind === 'turn') {
      const pt = this.hitOpenBookPlane(e.clientX, e.clientY);
      if (pt) {
        this.openBook.updateDragTurn(pt.x, pt.y);
      }
      return;
    }

    if (this.zoom > 1.04) {
      if (this.dragKind === 'none' && Math.hypot(dx, dy) > 4) this.dragKind = 'pan';
      if (this.dragKind === 'pan') {
        const scale = 0.0045 / this.zoom;
        this.panTarget.x -= stepX * scale;
        this.panTarget.y += e.movementY * scale;
        this.clampPan();
        this.invalidate(4);
      }
    }
  };

  private onPointerUp = (e: PointerEvent) => {
    if (!this.pointerDown) return;
    this.pointerDown = false;
    const moved = Math.hypot(e.clientX - this.pointerStart.x, e.clientY - this.pointerStart.y);

    if (this.mode === 'shelf') {
      if (this.dragKind === 'shelf') {
        this.selectIndex(Math.round(this.scrollTarget));
      } else if (moved < 8) {
        const hitIdx = this.pickShelfBook(e.clientX, e.clientY);
        if (hitIdx >= 0) {
          if (hitIdx === this.selectedIndex) this.cb.onRequestOpenBook(this.rigs[hitIdx].book);
          else this.selectIndex(hitIdx);
        }
      }
      this.dragKind = 'none';
      return;
    }

    if (this.dragKind === 'turn') {
      if (moved < 10) {
        this.openBook.tapDragTurn();
      } else {
        this.openBook.releaseDragTurn(this.pointerStart.vx);
      }
      this.dragKind = 'none';
      return;
    }

    if (this.dragKind === 'none' && moved < 8 && !this.loupeEnabled && this.zoom <= 1.05) {
      const pt = this.hitOpenBookPlane(e.clientX, e.clientY);
      const d = this.openBook.physicalDims;
      if (pt && d) {
        const normY = Math.max(-0.46, Math.min(0.46, pt.y / d.pageH));
        if (pt.x > 0.15) this.openBook.turnPhysical(1, normY);
        else if (pt.x < -0.15) this.openBook.turnPhysical(-1, normY);
      }
    }
    this.dragKind = 'none';
  };

  private onDoubleClick = () => {
    if (this.mode !== 'reading') return;
    if (this.zoomTarget > 1.1) this.resetZoom();
    else this.adjustZoom(1.85);
  };

  private wheelCooldown = 0;
  private onWheel = (e: WheelEvent) => {
    e.preventDefault();
    if (this.mode === 'shelf') {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (Math.abs(delta) < 6) return;
      const now = performance.now();
      if (now - this.wheelCooldown < 140) return;
      this.wheelCooldown = now;
      this.stepShelf(delta > 0 ? 1 : -1);
      return;
    }
    if (e.ctrlKey || e.metaKey) {
      this.adjustZoom(e.deltaY < 0 ? 1.14 : 1 / 1.14);
      return;
    }
    if (this.zoomTarget > 1.04) {
      const scale = 0.0025 / this.zoom;
      this.panTarget.x += e.deltaX * scale;
      this.panTarget.y -= e.deltaY * scale;
      this.clampPan();
      this.invalidate(4);
      return;
    }
    const now = performance.now();
    if (now - this.wheelCooldown < 155) return;
    if (Math.abs(e.deltaY) > 12) {
      this.wheelCooldown = now;
      if (e.deltaY > 0) this.openBook.next();
      else this.openBook.prev();
    }
  };

  private bindEvents() {
    window.addEventListener('resize', this.resize);
    this.canvas.addEventListener('pointerdown', this.onPointerDown);
    this.canvas.addEventListener('pointerleave', this.onPointerLeave);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    this.canvas.addEventListener('dblclick', this.onDoubleClick);
    this.canvas.addEventListener('wheel', this.onWheel, { passive: false });
  }

  private loop = () => {
    this.rafId = requestAnimationFrame(this.loop);
    const now = performance.now();
    const dt = Math.min(0.05, Math.max(0.001, (now - this.lastT) / 1000));
    this.lastT = now;

    let busy = false;
    if (this.mode === 'shelf') {
      if (this.layoutShelf(dt)) busy = true;
    } else {
      if (this.openBook.update(dt)) busy = true;
      const zk = 1 - Math.exp(-dt * 14);
      const prevZ = this.zoom;
      this.zoom += (this.zoomTarget - this.zoom) * zk;
      this.pan.lerp(this.panTarget, zk);
      if (Math.abs(this.zoom - prevZ) > 1e-4 || this.pan.distanceToSquared(this.panTarget) > 1e-6) {
        this.positionReadingCamera();
        busy = true;
      }
    }

    if (busy) this.dirtyFrames = Math.max(this.dirtyFrames, 2);
    if (this.dirtyFrames > 0) {
      this.dirtyFrames--;
      this.renderer.render(this.scene, this.camera);
    }
  };

  dispose() {
    cancelAnimationFrame(this.rafId);
    window.removeEventListener('resize', this.resize);
    this.canvas.removeEventListener('pointerdown', this.onPointerDown);
    this.canvas.removeEventListener('pointerleave', this.onPointerLeave);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    this.canvas.removeEventListener('dblclick', this.onDoubleClick);
    this.canvas.removeEventListener('wheel', this.onWheel);
    for (const r of this.rigs) r.disposables.forEach((d) => d.dispose());
    Object.values(this.envMaps).forEach((t) => t?.dispose());
    this.openBook.dispose();
    this.renderer.dispose();
  }
}
