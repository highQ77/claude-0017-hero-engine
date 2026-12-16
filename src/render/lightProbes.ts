/**
 * 光照探針（LightProbeGrid）：在一塊範圍裡排成格子的探針，各記錄那個位置四面八方來的光（球諧函數，9 × RGB）。
 * 攝影機在範圍裡時，物體的環境光改用探針的光（內插攝影機所在的位置），天空光變弱（replaceAmbient）：
 * 洞穴、室內不會被天空照亮，靠近發光的牆時物體也帶到它的顏色。
 *
 * - 烘焙在 3D 場景編輯器（後製範圍旁邊的「烘焙探針」按鈕，或 bakeLightProbes），結果存成 public 裡的 .probes.json
 * - 只影響環境光（漫反射），不影響反射；整個畫面用同一組（攝影機的位置），不是每個物體各自取樣
 * - 範圍是方塊（size，跟著實體的位置、旋轉、縮放），blend 是範圍外面多遠開始漸變
 *
 * 場景檔：<Entity id="cave-probes"><Transform position="0 2 -30"/>
 *           <LightProbeGrid file="probes/cave.probes.json" size="20 6 30" counts="4 2 5" replaceAmbient="0.9"/></Entity>
 */
import * as THREE from 'three';
import { CubeRenderTarget } from 'three/webgpu';
import { defineComponent } from '../ecs/Component';
import type { World } from '../ecs/World';
import { Transform } from '../scene';
import { type ComponentCodec, plainCodec } from '../scene/SceneFile';
import { hasEnvironment, setEnvironmentAmbientScale } from './environment';
import type { RenderPlugin } from './RenderPlugin';
import { type LightProbeFile, checkLightProbeFile } from './lightProbeFile';

/** 光照探針格子的欄位 */
export interface LightProbeGridData {
  /** 烘焙結果（相對於 public 的 .probes.json；'' 還沒烘焙） */
  file: string;
  /** 範圍的長寬高（實體自己的座標，會跟著縮放） */
  size: { x: number; y: number; z: number };
  /** 每個方向幾個探針（1～16） */
  counts: { x: number; y: number; z: number };
  /** 探針的光的亮度倍率 */
  intensity: number;
  /** 在範圍裡時天空光減少多少（0 不減少～1 完全換成探針的光） */
  replaceAmbient: number;
  /** 範圍外面多遠開始漸變（公尺） */
  blend: number;
  /** false：暫時不用 */
  enabled: boolean;
}

/** 光照探針格子元件 */
export const LightProbeGrid = defineComponent<LightProbeGridData>('LightProbeGrid', () => ({
  file: '',
  size: { x: 10, y: 4, z: 10 },
  counts: { x: 3, y: 2, z: 3 },
  intensity: 1,
  replaceAmbient: 1,
  blend: 2,
  enabled: true,
}));

/** LightProbeGrid 的場景檔存讀規則 */
export const lightProbeGridCodec: ComponentCodec<LightProbeGridData> = plainCodec(LightProbeGrid, {
  triples: ['size', 'counts'],
});

export { type LightProbeFile, checkLightProbeFile } from './lightProbeFile';

const files = new Map<string, { promise: Promise<LightProbeFile>; file: LightProbeFile | null }>();

/**
 * 載入探針檔（同一個檔案只下載一次；開發時存檔後自動重新下載）
 * @param url 相對於 public 的路徑
 */
export function loadLightProbeFile(url: string): Promise<LightProbeFile> {
  const key = url.replace(/^\.?\//, '');
  const hit = files.get(key);
  if (hit) return hit.promise;
  const entry: { promise: Promise<LightProbeFile>; file: LightProbeFile | null } = {
    promise: Promise.resolve(null as never),
    file: null,
  };
  entry.promise = (async () => {
    const res = await fetch(key, { cache: 'no-store' });
    if (!res.ok) throw new Error(`讀取探針檔 ${key} 失敗（${res.status}）`);
    const data = (await res.json()) as LightProbeFile;
    const errors = checkLightProbeFile(data);
    if (errors.length) throw new Error(`探針檔 ${key}：${errors.join('；')}`);
    entry.file = data;
    return data;
  })();
  entry.promise.catch(() => {
    if (files.get(key) === entry) files.delete(key);
  });
  files.set(key, entry);
  return entry.promise;
}

/**
 * 直接放進快取（編輯器烘焙後、測試用）；null 清掉（下次重新下載）
 * @param url 探針檔的路徑
 * @param file 內容
 */
export function setCachedLightProbeFile(url: string, file: LightProbeFile | null): void {
  const key = url.replace(/^\.?\//, '');
  if (file) files.set(key, { promise: Promise.resolve(file), file });
  else files.delete(key);
}

if (import.meta.hot)
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.probes.json')) setCachedLightProbeFile(data.path, null);
  });

/**
 * 格子裡第 i 個探針在實體座標裡的位置（範圍的中心是原點）
 * @param grid 範圍與數量
 * @param ix x 方向第幾個
 * @param iy y 方向第幾個
 * @param iz z 方向第幾個
 */
export function probePosition(
  grid: Pick<LightProbeGridData, 'size' | 'counts'>,
  ix: number,
  iy: number,
  iz: number,
  out = new THREE.Vector3(),
): THREE.Vector3 {
  const at = (i: number, n: number, s: number) => (n <= 1 ? 0 : -s / 2 + (s * i) / (n - 1));
  return out.set(
    at(ix, grid.counts.x, grid.size.x),
    at(iy, grid.counts.y, grid.size.y),
    at(iz, grid.counts.z, grid.size.z),
  );
}

/**
 * 在格子裡的一個位置內插球諧係數（三線性；範圍外夾到邊上）
 * @param file 探針檔
 * @param size 範圍的長寬高
 * @param local 實體座標裡的位置
 * @param out 結果（27 個數字）
 */
export function sampleLightProbes(
  file: LightProbeFile,
  size: { x: number; y: number; z: number },
  local: { x: number; y: number; z: number },
  out: number[] = new Array(27).fill(0),
): number[] {
  const [cx, cy, cz] = file.counts;
  const axis = (v: number, s: number, n: number): [number, number, number] => {
    if (n <= 1) return [0, 0, 0];
    const t = Math.min(1, Math.max(0, s > 0 ? v / s + 0.5 : 0.5)) * (n - 1);
    const i = Math.min(n - 2, Math.floor(t));
    return [i, i + 1, t - i];
  };
  const [x0, x1, tx] = axis(local.x, size.x, cx);
  const [y0, y1, ty] = axis(local.y, size.y, cy);
  const [z0, z1, tz] = axis(local.z, size.z, cz);
  out.fill(0);
  const add = (x: number, y: number, z: number, w: number) => {
    if (w === 0) return;
    const p = file.sh[x + cx * (y + cy * z)];
    for (let i = 0; i < 27; i++) out[i] += p[i] * w;
  };
  for (const [z, wz] of [
    [z0, 1 - tz],
    [z1, tz],
  ])
    for (const [y, wy] of [
      [y0, 1 - ty],
      [y1, ty],
    ])
      for (const [x, wx] of [
        [x0, 1 - tx],
        [x1, tx],
      ])
        add(x, y, z, wx * wy * wz);
  return out;
}

const _inv = new THREE.Matrix4();
const _local = new THREE.Vector3();
const _scale = new THREE.Vector3();
const _cam = new THREE.Vector3();

/**
 * 一個點在範圍裡的程度（1 在裡面、範圍外 blend 公尺內漸變到 0），以及它在實體座標裡的位置
 * @param grid 範圍
 * @param worldMatrix 實體的世界矩陣
 * @param point 世界座標
 */
export function probeGridWeight(
  grid: Pick<LightProbeGridData, 'size' | 'blend'>,
  worldMatrix: THREE.Matrix4,
  point: THREE.Vector3,
): { weight: number; local: THREE.Vector3 } {
  const local = _local.copy(point).applyMatrix4(_inv.copy(worldMatrix).invert());
  _scale.setFromMatrixScale(worldMatrix);
  const scale = (Math.abs(_scale.x) + Math.abs(_scale.y) + Math.abs(_scale.z)) / 3;
  const qx = Math.max(Math.abs(local.x) - grid.size.x / 2, 0);
  const qy = Math.max(Math.abs(local.y) - grid.size.y / 2, 0);
  const qz = Math.max(Math.abs(local.z) - grid.size.z / 2, 0);
  const outside = Math.hypot(qx, qy, qz) * scale;
  const weight = outside <= 0 ? 1 : grid.blend > 0 ? Math.max(0, 1 - outside / grid.blend) : 0;
  return { weight, local };
}

/**
 * 每幀依攝影機的位置更新探針的光（RenderPlugin 安裝時建立）；回傳每幀呼叫的函式
 * @param world 世界
 * @param render 繪製外掛
 */
export function lightProbeSystem(world: World, render: RenderPlugin): () => void {
  let probe: THREE.LightProbe | null = null;
  /** 沒開真實光影時，場景原本的天空光亮度（我們改過時） */
  let ownBase: number | null = null;
  const sh = new Array(27).fill(0);
  return () => {
    const camera = render.activeCameraObject;
    let best: { weight: number; grid: LightProbeGridData; file: LightProbeFile } | null = null;
    if (camera) {
      camera.getWorldPosition(_cam);
      world.query([LightProbeGrid, Transform]).each((_e, grid, t) => {
        if (!grid.enabled || !grid.file) return;
        const key = grid.file.replace(/^\.?\//, '');
        const file = files.get(key)?.file;
        if (!file) {
          void loadLightProbeFile(key).catch((error: Error) => console.warn(`LightProbeGrid：${error.message}`));
          return;
        }
        const { weight, local } = probeGridWeight(grid, t.worldMatrix, _cam);
        if (weight <= 0 || (best && best.weight >= weight)) return;
        sampleLightProbes(file, grid.size, local, sh);
        best = { weight, grid, file };
      });
    }
    const hit = best as { weight: number; grid: LightProbeGridData } | null;
    if (!hit && !probe) return;
    if (!probe) {
      probe = new THREE.LightProbe();
      probe.name = 'light-probe-grid';
      probe.userData.environment = true;
      render.scene.add(probe);
    }
    if (probe.parent !== render.scene) render.scene.add(probe);
    if (hit) probe.sh.fromArray(sh);
    probe.intensity = hit ? hit.weight * hit.grid.intensity : 0;
    const scale = hit ? 1 - hit.weight * hit.grid.replaceAmbient : 1;
    if (hasEnvironment(render)) {
      setEnvironmentAmbientScale(render, scale);
      ownBase = null;
    } else if (scale < 1) {
      ownBase ??= render.scene.environmentIntensity;
      render.scene.environmentIntensity = ownBase * scale;
    } else if (ownBase !== null) {
      render.scene.environmentIntensity = ownBase;
      ownBase = null;
    }
  };
}

/**
 * 烘焙一個格子的探針：在每個探針的位置拍一張六面的環境圖，轉成球諧係數（編輯器用，需要 GPU）
 * @param render 繪製外掛
 * @param grid 範圍與數量
 * @param worldMatrix 實體的世界矩陣
 * @param options resolution：每面的解析度（預設 32）；onProgress：進度；signal：中斷；
 *   hidden：烘焙時藏起來的物件（編輯器的輔助線）
 */
export async function bakeLightProbes(
  render: RenderPlugin,
  grid: Pick<LightProbeGridData, 'size' | 'counts'>,
  worldMatrix: THREE.Matrix4,
  options: {
    /** 每面的解析度（預設 32） */
    resolution?: number;
    /** 進度 */
    onProgress?: (done: number, total: number) => void;
    /** 中斷 */
    signal?: AbortSignal;
    /** 烘焙時藏起來的物件 */
    hidden?: THREE.Object3D[];
  } = {},
): Promise<LightProbeFile> {
  // 只有烘焙用到（編輯器）：遊戲打包時不包含
  const { LightProbeGenerator } = await import('three/examples/jsm/lights/LightProbeGenerator.js');
  const renderer = render.renderer as never;
  const scene = render.scene;
  const counts: [number, number, number] = [
    Math.max(1, Math.min(16, Math.round(grid.counts.x))),
    Math.max(1, Math.min(16, Math.round(grid.counts.y))),
    Math.max(1, Math.min(16, Math.round(grid.counts.z))),
  ];
  const target = new CubeRenderTarget(options.resolution ?? 32, { type: THREE.HalfFloatType });
  const cube = new THREE.CubeCamera(0.05, 2000, target as never);
  // 天空跟著攝影機（environment.ts）：拍每個探針時搬到探針的位置
  const skies: THREE.Object3D[] = [];
  scene.traverse((o) => {
    if (o.name === 'environment-sky' || o.name === 'environment-stars') skies.push(o);
  });
  const own = scene.getObjectByName('light-probe-grid') as THREE.LightProbe | undefined;
  const restore: [THREE.Object3D, boolean][] = (options.hidden ?? []).map((o) => [o, o.visible]);
  const ownIntensity = own?.intensity ?? 0;
  if (own) own.intensity = 0;
  for (const [o] of restore) o.visible = false;
  const skyPos = skies.map((s) => s.position.clone());
  const sh: number[][] = [];
  const total = counts[0] * counts[1] * counts[2];
  const p = new THREE.Vector3();
  try {
    for (let z = 0; z < counts[2]; z++)
      for (let y = 0; y < counts[1]; y++)
        for (let x = 0; x < counts[0]; x++) {
          if (options.signal?.aborted) throw new Error('中斷了');
          probePosition({ size: grid.size, counts: { x: counts[0], y: counts[1], z: counts[2] } }, x, y, z, p);
          p.applyMatrix4(worldMatrix);
          cube.position.copy(p);
          cube.updateMatrixWorld();
          for (const s of skies) {
            s.position.copy(p);
            s.updateMatrixWorld();
          }
          cube.update(renderer, scene);
          const probe = await LightProbeGenerator.fromCubeRenderTarget(renderer, target as never);
          sh.push(probe.sh.toArray().map((n) => Math.round(n * 1e5) / 1e5));
          options.onProgress?.(sh.length, total);
        }
  } finally {
    skies.forEach((s, i) => s.position.copy(skyPos[i]));
    for (const [o, v] of restore) o.visible = v;
    if (own) own.intensity = ownIntensity;
    target.dispose();
  }
  return { format: 'hero-probes', version: 1, counts, sh };
}
