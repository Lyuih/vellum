import * as THREE from 'three';
import type { BookRecord } from '../types';
import {
  getBookContactShadowTexture,
  getPageEdgeTexture,
  getSurfaceNormalMap,
  makeSpineTexture,
  makeTypographicCoverTexture,
  PAPER_PRESETS,
} from './paperMaterials';

export interface BookPhysicalDims {
  pageW: number;
  pageH: number;
  blockT: number;
  boardT: number;
  overhang: number;
  coverW: number;
  coverH: number;
  totalT: number;
  paperback: boolean;
}

/**
 * Physical dimensions in decimetres (1 unit = 10 cm):
 *  - Paperback (manga tankobon): visibly shorter (1.88), flush cover, razor-thin cardstock, square glued spine
 *  - Hardcover (novels / PDFs): taller (2.26), authentic board overhang, thicker boards & rounded spine
 */
export function computeBookDims(book: BookRecord): BookPhysicalDims {
  const paperback = book.form === 'paperback';
  const aspect = Math.max(0.52, Math.min(1.15, book.aspect || 0.7));
  const preset = PAPER_PRESETS[book.paperType] || PAPER_PRESETS.wove;

  let pageH = paperback ? 1.88 : 2.26;
  let pageW = pageH * aspect;
  const maxW = paperback ? 1.56 : 1.72;
  if (pageW > maxW) {
    pageW = maxW;
    pageH = pageW / aspect;
  }

  const overhang = paperback ? 0.005 : 0.038;
  const boardT = paperback ? 0.009 : 0.024;
  const rawBlock = paperback
    ? 0.072 + book.pageCount * 0.00072 * preset.bulk
    : 0.095 + book.pageCount * 0.00084 * preset.bulk;
  const blockT = Math.max(paperback ? 0.092 : 0.12, Math.min(paperback ? 0.38 : 0.54, rawBlock));
  const coverW = pageW + overhang;
  const coverH = pageH + overhang * 2;
  const totalT = blockT + boardT * 2;

  return { pageW, pageH, blockT, boardT, overhang, coverW, coverH, totalT, paperback };
}

export interface ShelfBookRig {
  book: BookRecord;
  dims: BookPhysicalDims;
  group: THREE.Group;
  frontCoverMat: THREE.MeshPhysicalMaterial;
  disposables: Array<{ dispose(): void }>;
}

/**
 * Build a closed 3D physical book centered on X/Z with bottom resting at Y = 0.
 * When yaw = 0, the FRONT COVER faces +Z (towards camera); when yaw = +PI/2, the SPINE faces +Z!
 */
export function createShelfBookRig(book: BookRecord, coverUrl: string | null): ShelfBookRig {
  const dims = computeBookDims(book);
  const group = new THREE.Group();
  group.userData.bookId = book.id;
  const disposables: Array<{ dispose(): void }> = [];

  const surfaceNormal = getSurfaceNormalMap(dims.paperback ? 'paper' : 'cloth');
  const edgeTex = getPageEdgeTexture(book.paperType);
  const spineTex = makeSpineTexture(book, dims.totalT * 10, dims.coverH * 10);
  const fallbackCoverTex = makeTypographicCoverTexture(book);
  disposables.push(spineTex, fallbackCoverTex);

  const bindingColor = new THREE.Color(book.coverColor || '#344943');
  const nScale = dims.paperback ? new THREE.Vector2(0.14, 0.14) : new THREE.Vector2(0.45, 0.45);

  const bindingMat = new THREE.MeshPhysicalMaterial({
    color: bindingColor,
    roughness: dims.paperback ? 0.46 : 0.86,
    metalness: 0.01,
    sheen: dims.paperback ? 0.06 : 0.32,
    sheenRoughness: 0.78,
    sheenColor: new THREE.Color('#e8e0d2'),
    clearcoat: dims.paperback ? 0.16 : 0,
    clearcoatRoughness: 0.38,
    normalMap: surfaceNormal,
    normalScale: nScale,
    envMapIntensity: dims.paperback ? 0.72 : 0.48,
  });

  const spineMat = new THREE.MeshPhysicalMaterial({
    map: spineTex,
    roughness: dims.paperback ? 0.44 : 0.82,
    metalness: 0.02,
    sheen: dims.paperback ? 0.06 : 0.28,
    sheenRoughness: 0.75,
    clearcoat: dims.paperback ? 0.18 : 0,
    clearcoatRoughness: 0.36,
    normalMap: surfaceNormal,
    normalScale: nScale,
    envMapIntensity: dims.paperback ? 0.75 : 0.52,
  });

  const frontCoverMat = new THREE.MeshPhysicalMaterial({
    map: fallbackCoverTex,
    roughness: dims.paperback ? 0.4 : 0.78,
    metalness: 0.01,
    sheen: dims.paperback ? 0.05 : 0.24,
    sheenRoughness: 0.78,
    clearcoat: dims.paperback ? 0.22 : 0,
    clearcoatRoughness: 0.34,
    normalMap: surfaceNormal,
    normalScale: dims.paperback ? new THREE.Vector2(0.1, 0.1) : new THREE.Vector2(0.36, 0.36),
    envMapIntensity: dims.paperback ? 0.8 : 0.52,
  });

  const edgeMat = new THREE.MeshStandardMaterial({
    map: edgeTex,
    roughness: 0.92,
    metalness: 0,
    envMapIntensity: 0.4,
  });
  disposables.push(bindingMat, spineMat, frontCoverMat, edgeMat);

  const cy = dims.coverH / 2;

  // 1. Page block
  const blockGeo = new THREE.BoxGeometry(dims.pageW, dims.pageH, dims.blockT);
  const blockMesh = new THREE.Mesh(blockGeo, edgeMat);
  blockMesh.position.set(dims.overhang * 0.15, cy, 0);
  blockMesh.castShadow = true;
  blockMesh.receiveShadow = true;
  blockMesh.userData.bookId = book.id;
  group.add(blockMesh);
  disposables.push(blockGeo);

  // 2. Front board / cover (+Z)
  const boardGeo = new THREE.BoxGeometry(dims.coverW, dims.coverH, dims.boardT);
  const frontMesh = new THREE.Mesh(boardGeo, [bindingMat, bindingMat, bindingMat, bindingMat, frontCoverMat, bindingMat]);
  frontMesh.position.set(0, cy, (dims.blockT + dims.boardT) / 2);
  frontMesh.castShadow = true;
  frontMesh.receiveShadow = true;
  frontMesh.userData.bookId = book.id;
  group.add(frontMesh);

  // 3. Back board / cover (-Z)
  const backMesh = new THREE.Mesh(boardGeo, bindingMat);
  backMesh.position.set(0, cy, -(dims.blockT + dims.boardT) / 2);
  backMesh.castShadow = true;
  backMesh.receiveShadow = true;
  backMesh.userData.bookId = book.id;
  group.add(backMesh);
  disposables.push(boardGeo);

  // 4. Spine (-X face — faces camera when book is rotated yaw = +PI/2)
  const spineGeo = dims.paperback
    ? new THREE.BoxGeometry(dims.boardT * 1.15, dims.coverH, dims.totalT)
    : new THREE.CylinderGeometry(dims.totalT / 2, dims.totalT / 2, dims.coverH, 16, 1, false, Math.PI, Math.PI);
  const spineMesh = new THREE.Mesh(
    spineGeo,
    dims.paperback ? [bindingMat, spineMat, bindingMat, bindingMat, bindingMat, bindingMat] : spineMat,
  );
  if (dims.paperback) {
    spineMesh.position.set(-dims.coverW / 2 - dims.boardT * 0.4, cy, 0);
  } else {
    spineMesh.scale.set(0.34, 1, 1);
    spineMesh.position.set(-dims.coverW / 2, cy, 0);
  }
  spineMesh.castShadow = true;
  spineMesh.receiveShadow = true;
  spineMesh.userData.bookId = book.id;
  group.add(spineMesh);
  disposables.push(spineGeo);

  // 5. Hardcover silk headbands at top & bottom of spine hollow
  if (!dims.paperback) {
    const bandGeo = new THREE.CylinderGeometry(0.013, 0.013, dims.blockT * 0.92, 10);
    bandGeo.rotateX(Math.PI / 2);
    const bandMat = new THREE.MeshStandardMaterial({ color: '#e9dec6', roughness: 0.72 });
    const topBand = new THREE.Mesh(bandGeo, bandMat);
    topBand.position.set(-dims.coverW / 2 + 0.016, cy + dims.pageH / 2 - 0.005, 0);
    const botBand = new THREE.Mesh(bandGeo, bandMat);
    botBand.position.set(-dims.coverW / 2 + 0.016, cy - dims.pageH / 2 + 0.005, 0);
    group.add(topBand, botBand);
    disposables.push(bandGeo, bandMat);
  }

  // 6. Soft grounded contact shadow pad directly beneath each book on the oak shelf
  const aoGeo = new THREE.PlaneGeometry(dims.coverW * 1.18, dims.totalT * 1.55);
  const aoMat = new THREE.MeshBasicMaterial({
    map: getBookContactShadowTexture(),
    transparent: true,
    opacity: 0.48,
    depthWrite: false,
  });
  const aoMesh = new THREE.Mesh(aoGeo, aoMat);
  aoMesh.rotation.x = -Math.PI / 2;
  aoMesh.position.set(0, 0.002, 0);
  group.add(aoMesh);
  disposables.push(aoGeo, aoMat);

  if (coverUrl && book.hasCover) {
    const loader = new THREE.TextureLoader();
    loader.setCrossOrigin('anonymous');
    loader.load(
      coverUrl,
      (tex) => {
        tex.colorSpace = THREE.SRGBColorSpace;
        tex.anisotropy = 8;
        frontCoverMat.map = tex;
        frontCoverMat.needsUpdate = true;
        disposables.push(tex);
      },
      undefined,
      () => {},
    );
  }

  return { book, dims, group, frontCoverMat, disposables };
}
