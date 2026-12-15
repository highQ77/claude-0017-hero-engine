/**
 * 遠處的植被換成假的（impostor）：把模型從正面、側面各畫一張到貼圖，遠處用兩片交叉的四邊形貼這張圖，
 * 一棵樹從幾千個三角形變成 4 個。近處還是真的模型（Terrain.ts 依距離切換）。
 */
import * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import type { FoliagePart } from './foliage';

/** 假植被：交叉的四邊形與貼圖 */
export interface FoliageImpostor {
  /** 交叉的兩片四邊形 */
  geometry: THREE.BufferGeometry;
  /** 貼著畫好的圖的材質（alphaTest 去背） */
  material: THREE.Material;
  /** 貼圖（兩個角度並排：左半是正面、右半是側面） */
  texture: THREE.Texture;
  /** 釋放幾何、材質、貼圖 */
  dispose(): void;
}

/** 能畫到繪製目標的繪製器（WebGPU 或 WebGL 都可以） */
export interface ImpostorRenderer {
  /**
   * 換繪製目標
   * @param target 繪製目標（null：畫面）
   */
  setRenderTarget(target: THREE.RenderTarget | null): void;
  /** 目前的繪製目標 */
  getRenderTarget(): THREE.RenderTarget | null;
  /**
   * 畫一次
   * @param scene 場景
   * @param camera 攝影機
   */
  render(scene: THREE.Object3D, camera: THREE.Camera): unknown;
  /**
   * 清除的顏色
   * @param color 顏色
   * @param alpha 不透明度
   */
  setClearColor(color: THREE.ColorRepresentation, alpha?: number): void;
  /**
   * 目前清除的顏色
   * @param target 寫到這裡
   */
  getClearColor(target: THREE.Color): THREE.Color;
  /** 目前清除的不透明度 */
  getClearAlpha(): number;
  /** 座標系統（WebGPU 時繪製目標的貼圖上下顛倒） */
  coordinateSystem?: number;
}

/**
 * 零件的範圍（單位大小的一棵）
 * @param parts 零件
 */
export function partsBounds(parts: readonly FoliagePart[]): THREE.Box3 {
  const box = new THREE.Box3();
  for (const p of parts) {
    p.geometry.computeBoundingBox();
    box.union(p.geometry.boundingBox!);
  }
  return box;
}

/**
 * 交叉的兩片四邊形（底部在 y = box.min.y）：第一片朝 +z、用貼圖的左半；第二片朝 +x、用右半
 * @param box 模型的範圍
 */
export function impostorGeometry(box: THREE.Box3): THREE.BufferGeometry {
  const size = box.getSize(new THREE.Vector3());
  const c = box.getCenter(new THREE.Vector3());
  const w = Math.max(size.x, size.z) / 2;
  const y0 = box.min.y;
  const y1 = box.max.y;
  // 正面：x 方向展開；側面：z 方向展開
  const pos = [
    c.x - w,
    y0,
    c.z,
    c.x + w,
    y0,
    c.z,
    c.x + w,
    y1,
    c.z,
    c.x - w,
    y1,
    c.z,
    c.x,
    y0,
    c.z + w,
    c.x,
    y0,
    c.z - w,
    c.x,
    y1,
    c.z - w,
    c.x,
    y1,
    c.z + w,
  ];
  const uv = [0, 0, 0.5, 0, 0.5, 1, 0, 1, 0.5, 0, 1, 0, 1, 1, 0.5, 1];
  const normal = [0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 1, 0, 0, 1, 0, 0, 1, 0, 0, 1, 0, 0];
  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uv, 2));
  g.setAttribute('normal', new THREE.Float32BufferAttribute(normal, 3));
  g.setIndex([0, 1, 2, 0, 2, 3, 4, 5, 6, 4, 6, 7]);
  g.computeBoundingSphere();
  return g;
}

/**
 * 把零件畫成假植被（要有繪製器；畫的時候會暫時換掉繪製目標）
 * @param renderer 繪製器
 * @param parts 零件（單位大小的一棵）
 * @param resolution 每個角度的解析度（預設 256）
 */
export function createFoliageImpostor(
  renderer: ImpostorRenderer,
  parts: readonly FoliagePart[],
  resolution = 256,
): FoliageImpostor {
  const box = partsBounds(parts);
  const size = box.getSize(new THREE.Vector3());
  const center = box.getCenter(new THREE.Vector3());
  const w = Math.max(size.x, size.z) / 2;
  const h = size.y / 2;
  const target = new THREE.RenderTarget(resolution * 2, resolution, {
    type: THREE.UnsignedByteType,
    format: THREE.RGBAFormat,
    colorSpace: THREE.SRGBColorSpace,
  });
  target.texture.generateMipmaps = true;
  target.texture.minFilter = THREE.LinearMipmapLinearFilter;
  const scene = new THREE.Scene();
  scene.add(new THREE.HemisphereLight(0xffffff, 0x445533, 1.6));
  const sun = new THREE.DirectionalLight(0xffffff, 1.8);
  sun.position.set(1, 2, 1.5);
  scene.add(sun);
  for (const p of parts) scene.add(new THREE.Mesh(p.geometry, p.material));
  const camera = new THREE.OrthographicCamera(-w, w, h, -h, 0.01, w * 4 + 10);
  const prevTarget = renderer.getRenderTarget();
  const prevColor = renderer.getClearColor(new THREE.Color());
  const prevAlpha = renderer.getClearAlpha();
  renderer.setClearColor(0x000000, 0);
  renderer.setRenderTarget(target);
  // 左半：從 +z 看；右半：從 +x 看（用 viewport 分成兩半）
  const views: [THREE.Vector3, number][] = [
    [new THREE.Vector3(0, 0, 1), 0],
    [new THREE.Vector3(1, 0, 0), resolution],
  ];
  for (const [dir, x] of views) {
    camera.position.copy(center).addScaledVector(dir, w * 2 + 5);
    camera.lookAt(center);
    camera.updateMatrixWorld();
    target.viewport.set(x, 0, resolution, resolution);
    target.scissor.set(x, 0, resolution, resolution);
    target.scissorTest = true;
    renderer.render(scene, camera);
  }
  renderer.setRenderTarget(prevTarget);
  renderer.setClearColor(prevColor, prevAlpha);
  const material = new MeshStandardNodeMaterial({
    map: target.texture,
    alphaTest: 0.5,
    side: THREE.DoubleSide,
    roughness: 0.9,
  });
  material.name = 'foliage-impostor';
  const geometry = impostorGeometry(box);
  // WebGPU 畫到繪製目標的圖，第 0 列在上面：貼圖座標上下翻過來
  if (renderer.coordinateSystem === THREE.WebGPUCoordinateSystem) {
    const uv = geometry.getAttribute('uv');
    for (let i = 0; i < uv.count; i++) uv.setY(i, 1 - uv.getY(i));
  }
  return {
    geometry,
    material,
    texture: target.texture,
    dispose() {
      geometry.dispose();
      material.dispose();
      target.dispose();
    },
  };
}

/**
 * 一塊區塊要畫什麼：真的模型、假的、都不畫
 * @param distance 攝影機到區塊的距離（公尺，已經扣掉區塊的半徑）
 * @param impostor 多遠以外換成假的（0 或省略：不換）
 * @param max 多遠以外不畫（0 或省略：一直畫）
 */
export function foliageLod(distance: number, impostor = 0, max = 0): 'mesh' | 'impostor' | 'none' {
  if (max && distance >= max) return 'none';
  if (impostor && distance >= impostor) return 'impostor';
  return 'mesh';
}
