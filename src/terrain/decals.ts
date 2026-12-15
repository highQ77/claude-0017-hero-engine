/**
 * 貼花（decal）：直接貼在地表上的圖（輪胎痕、裂縫、泥坑、燒焦、落葉），不佔一層貼圖。
 * 網格是一小片貼著地面的格子（每個頂點取地面的高度再浮起一點），地面改了跟著重新貼。
 * 內建的種類是程式畫的圖（不用圖檔）；也可以用專案裡的圖片（image）。
 */
import * as THREE from 'three';
import type { Heightmap } from './heightmap';
import type { TerrainDecalDef } from './terrainFile';

/** 內建的貼花 */
export const DECAL_KINDS = ['tracks', 'crack', 'puddle', 'scorch', 'leaves'] as const;
/** 內建的貼花種類 */
export type DecalKind = (typeof DECAL_KINDS)[number];

/** 內建的貼花：名稱、預設大小（公尺 [寬, 長]） */
export const DECALS: Record<DecalKind, { label: string; size: [number, number] }> = {
  tracks: { label: '輪胎痕', size: [2.4, 8] },
  crack: { label: '裂縫', size: [4, 4] },
  puddle: { label: '泥坑', size: [3, 3] },
  scorch: { label: '燒焦', size: [4, 4] },
  leaves: { label: '落葉', size: [4, 4] },
};

/** 簡單的亂數（同一個種子一樣） */
function rng(seed: number): () => number {
  let s = seed >>> 0 || 1;
  return () => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return s / 4294967296;
  };
}

/**
 * 畫內建的貼花（256 × 256，透明的地方是 alpha 0）；沒有 canvas 時（Node）null
 * @param kind 種類
 */
export function drawDecal(kind: DecalKind): HTMLCanvasElement | null {
  if (typeof document === 'undefined') return null;
  const n = 256;
  const canvas = document.createElement('canvas');
  canvas.width = canvas.height = n;
  const g = canvas.getContext('2d');
  if (!g) return null;
  const r = rng(kind.length * 977 + kind.charCodeAt(0));
  switch (kind) {
    case 'tracks': {
      // 兩條輪胎痕：深色的帶子、一格一格的胎紋，兩端淡出
      for (const cx of [n * 0.25, n * 0.75]) {
        for (let y = 0; y < n; y += 2) {
          const fade = Math.min(1, y / (n * 0.15), (n - y) / (n * 0.15));
          const tread = (Math.floor(y / 10) % 2) * 0.25 + 0.55;
          g.fillStyle = `rgba(40,32,24,${(fade * tread * (0.85 + r() * 0.15)).toFixed(3)})`;
          const w = n * 0.16 + (r() - 0.5) * 4;
          g.fillRect(cx - w / 2 + (r() - 0.5) * 2, y, w, 2);
        }
      }
      break;
    }
    case 'crack': {
      // 從中心長出去、會分岔的裂縫
      g.lineCap = 'round';
      const walk = (x: number, y: number, a: number, len: number, w: number, depth: number) => {
        for (let i = 0; i < len && depth < 6; i++) {
          const nx = x + Math.cos(a) * 6;
          const ny = y + Math.sin(a) * 6;
          g.strokeStyle = `rgba(25,20,16,${(0.9 - depth * 0.1).toFixed(2)})`;
          g.lineWidth = Math.max(0.6, w * (1 - i / len));
          g.beginPath();
          g.moveTo(x, y);
          g.lineTo(nx, ny);
          g.stroke();
          x = nx;
          y = ny;
          a += (r() - 0.5) * 0.9;
          if (r() < 0.08) walk(x, y, a + (r() < 0.5 ? 1 : -1) * (0.6 + r() * 0.6), len - i, w * 0.6, depth + 1);
          if (x < 0 || y < 0 || x > n || y > n) break;
        }
      };
      for (let k = 0; k < 4; k++) walk(n / 2, n / 2, (k / 4) * Math.PI * 2 + r(), 22, 4, 0);
      break;
    }
    case 'puddle': {
      // 不規則的泥巴（邊緣淡出），中間比較濕、比較暗
      const img = g.createImageData(n, n);
      const bumps = Array.from({ length: 7 }, () => [r() * Math.PI * 2, 0.05 + r() * 0.08, 2 + Math.floor(r() * 4)]);
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) {
          const dx = (x - n / 2) / (n / 2);
          const dy = (y - n / 2) / (n / 2);
          const a = Math.atan2(dy, dx);
          let edge = 0.75;
          for (const [p, amp, f] of bumps) edge += Math.sin(a * f + p) * amp;
          const d = Math.hypot(dx, dy) / edge;
          const alpha = Math.max(0, Math.min(1, (1 - d) * 5));
          const wet = Math.max(0, 1 - d * 1.4);
          const i = (y * n + x) * 4;
          img.data[i] = 70 - wet * 35;
          img.data[i + 1] = 52 - wet * 25;
          img.data[i + 2] = 36 - wet * 14;
          img.data[i + 3] = alpha * 235;
        }
      g.putImageData(img, 0, 0);
      break;
    }
    case 'scorch': {
      // 燒焦：中心黑、往外變褐色，邊緣有雜點
      const img = g.createImageData(n, n);
      for (let y = 0; y < n; y++)
        for (let x = 0; x < n; x++) {
          const d = Math.hypot(x - n / 2, y - n / 2) / (n / 2);
          const noise = r() * 0.25;
          const alpha = Math.max(0, Math.min(1, (1 - d - noise * 0.6) * 2.2));
          const i = (y * n + x) * 4;
          const c = 12 + d * 50 + noise * 30;
          img.data[i] = c;
          img.data[i + 1] = c * 0.8;
          img.data[i + 2] = c * 0.6;
          img.data[i + 3] = alpha * 240;
        }
      g.putImageData(img, 0, 0);
      break;
    }
    case 'leaves': {
      // 落葉：秋天顏色的小葉片，中間多、邊緣少
      const colors = ['#b5562a', '#d98c2b', '#8f3b1d', '#c9a23a', '#6f4a22'];
      for (let k = 0; k < 260; k++) {
        const a = r() * Math.PI * 2;
        const d = Math.sqrt(r()) * n * 0.46;
        const x = n / 2 + Math.cos(a) * d;
        const y = n / 2 + Math.sin(a) * d;
        g.save();
        g.translate(x, y);
        g.rotate(r() * Math.PI * 2);
        g.fillStyle = colors[Math.floor(r() * colors.length)];
        g.globalAlpha = 0.75 + r() * 0.25;
        g.beginPath();
        g.ellipse(0, 0, 5 + r() * 4, 2.5 + r() * 2, 0, 0, Math.PI * 2);
        g.fill();
        g.restore();
      }
      break;
    }
  }
  return canvas;
}

/** 內建貼花的貼圖（同一種只畫一次） */
const builtIn = new Map<DecalKind, THREE.Texture | null>();
/** 圖片的貼圖（同一個網址只讀一次） */
const images = new Map<string, THREE.Texture>();

/**
 * 貼花的貼圖：內建的種類或圖片（沒有 canvas 時 null）
 * @param def 貼花
 */
export function decalTexture(def: Pick<TerrainDecalDef, 'kind' | 'image'>): THREE.Texture | null {
  if (def.image) {
    let t = images.get(def.image);
    if (!t) {
      t = new THREE.TextureLoader().load(def.image.startsWith('/') ? def.image : `/${def.image}`);
      t.colorSpace = THREE.SRGBColorSpace;
      images.set(def.image, t);
    }
    return t;
  }
  const kind = (def.kind ?? 'crack') as DecalKind;
  if (!builtIn.has(kind)) {
    const canvas = drawDecal(kind);
    const t = canvas ? new THREE.CanvasTexture(canvas) : null;
    if (t) t.colorSpace = THREE.SRGBColorSpace;
    builtIn.set(kind, t);
  }
  return builtIn.get(kind) ?? null;
}

/**
 * 貼花的大小（寬、長，公尺；沒寫時用種類的預設）
 * @param def 貼花
 */
export function decalSize(def: Pick<TerrainDecalDef, 'kind' | 'size'>): [number, number] {
  return def.size ?? DECALS[(def.kind ?? 'crack') as DecalKind]?.size ?? [4, 4];
}

/**
 * 貼著地面的格子：頂點照轉向放好，高度是地面再浮起 lift 公尺
 * @param def 貼花
 * @param hm 高度圖
 * @param geometry 已經有的（重新貼的時候；格數一樣才用）
 */
export function decalGeometry(
  def: TerrainDecalDef,
  hm: Heightmap,
  geometry?: THREE.BufferGeometry,
): THREE.BufferGeometry {
  const [w, d] = decalSize(def);
  const cell = Math.min(hm.cellX, hm.cellZ);
  const sx = Math.max(2, Math.min(48, Math.ceil(w / cell)));
  const sz = Math.max(2, Math.min(48, Math.ceil(d / cell)));
  let g = geometry;
  if (!g || g.userData.segments !== `${sx}x${sz}`) {
    g = new THREE.PlaneGeometry(1, 1, sx, sz);
    g.rotateX(-Math.PI / 2);
    g.userData.segments = `${sx}x${sz}`;
    g.userData.base = (g.getAttribute('position').array as Float32Array).slice();
  }
  const base = g.userData.base as Float32Array;
  const pos = g.getAttribute('position') as THREE.BufferAttribute;
  const a = ((def.rot ?? 0) * Math.PI) / 180;
  const c = Math.cos(a);
  const s = Math.sin(a);
  for (let i = 0; i < pos.count; i++) {
    const lx = base[i * 3] * w;
    const lz = base[i * 3 + 2] * d;
    // 和物件一樣：從上往下看逆時針轉
    const x = def.x + lx * c + lz * s;
    const z = def.z - lx * s + lz * c;
    pos.setXYZ(i, x, hm.sample(x, z) + 0.04, z);
  }
  pos.needsUpdate = true;
  g.computeVertexNormals();
  g.computeBoundingSphere();
  g.computeBoundingBox();
  return g;
}

/**
 * 一個貼花的網格（透明、不寫深度、往前推一點不會和地面打架）
 * @param def 貼花
 * @param hm 高度圖
 */
export function createDecalMesh(def: TerrainDecalDef, hm: Heightmap): THREE.Mesh {
  const material = new THREE.MeshStandardMaterial({
    map: decalTexture(def),
    color: new THREE.Color(def.color ?? '#ffffff'),
    transparent: true,
    opacity: def.opacity ?? 1,
    depthWrite: false,
    polygonOffset: true,
    polygonOffsetFactor: -4,
    polygonOffsetUnits: -4,
    roughness: def.kind === 'puddle' ? 0.25 : 0.95,
    metalness: 0,
  });
  const mesh = new THREE.Mesh(decalGeometry(def, hm), material);
  mesh.name = 'decal';
  mesh.renderOrder = 1;
  mesh.receiveShadow = true;
  mesh.raycast = () => {}; // 點選穿過貼花打到地面
  return mesh;
}
