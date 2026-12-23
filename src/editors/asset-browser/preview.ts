/** 資源瀏覽器的縮圖與預覽：圖片、模型、HDR、聲音、文字 */
import * as THREE from 'three';
import { OrbitControls } from 'three/examples/jsm/controls/OrbitControls.js';
import { RoomEnvironment } from 'three/examples/jsm/environments/RoomEnvironment.js';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { WebGPURenderer } from 'three/webgpu';
import { loadGltf } from '../s3d-editor/assetPreview';
import { h } from '../shared/dom';
import { VIEWPORT_BG } from '../shared/viewport';
import type { AssetFile } from './model';

/** 檔案的網址（加上修改時間：檔案換了就重新讀） */
export const urlOf = (f: Pick<AssetFile, 'path' | 'mtime'>) =>
  `/${f.path.split('/').map(encodeURIComponent).join('/')}?v=${Math.round(f.mtime)}`;

const IMAGE = /\.(png|jpe?g|webp|gif|avif|bmp|svg)$/i;
const MODEL = /\.(glb|gltf)$/i;
const AUDIO = /\.(mp3|ogg|wav|m4a|aac|flac)$/i;
const TEXT = /\.(json|xml|txt|csv|md|html|css|js|glsl|wgsl|cube|svg|bms|bme|bml)$/i;
/** 超過這個大小不做縮圖（要整個下載、解碼） */
const THUMB_MAX = 24 * 1048576;
const AUDIO_THUMB_MAX = 4 * 1048576;
const THUMB = 160;

export const isImage = (path: string) => IMAGE.test(path);

function release(root: THREE.Object3D): void {
  root.traverse((o) => {
    const m = o as THREE.Mesh;
    m.geometry?.dispose();
    for (const mat of [m.material].flat()) {
      if (!mat) continue;
      for (const v of Object.values(mat)) if ((v as THREE.Texture | null)?.isTexture) (v as THREE.Texture).dispose();
      mat.dispose();
    }
  });
}

/** 看模型用的場景：室內的環境光加一盞主光，攝影機剛好看到整個模型 */
class ModelStage {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(35, 1, 0.01, 1000);
  readonly renderer: WebGPURenderer;
  readonly ready: Promise<void>;
  readonly target = new THREE.Vector3();

  constructor() {
    this.renderer = new WebGPURenderer({ antialias: true });
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.scene.background = new THREE.Color(VIEWPORT_BG);
    const sun = new THREE.DirectionalLight(0xffffff, 2);
    sun.position.set(2, 4, 3);
    this.scene.add(sun);
    this.ready = this.renderer.init().then(() => {
      const room = new RoomEnvironment();
      const pmrem = new THREE.PMREMGenerator(this.renderer as never);
      this.scene.environment = pmrem.fromScene(room as unknown as THREE.Scene, 0.04).texture;
      release(room as unknown as THREE.Object3D);
      pmrem.dispose();
    });
  }

  frame(root: THREE.Object3D): void {
    const sphere = new THREE.Box3().setFromObject(root).getBoundingSphere(new THREE.Sphere());
    const r = Math.max(sphere.radius, 1e-3);
    const d = r / Math.sin((this.camera.fov * Math.PI) / 360);
    this.target.copy(sphere.center);
    this.camera.position.copy(sphere.center).add(new THREE.Vector3(0.6, 0.4, 1).normalize().multiplyScalar(d));
    this.camera.near = d / 100;
    this.camera.far = d * 20;
    this.camera.updateProjectionMatrix();
    this.camera.lookAt(sphere.center);
  }

  dispose(): void {
    this.renderer.dispose();
  }
}

/** HDR → 畫在 canvas 上（曝光後轉成一般顏色），長邊最多 max */
async function drawHdr(url: string, canvas: HTMLCanvasElement, max: number) {
  const { HDRLoader } = await import('three/examples/jsm/loaders/HDRLoader.js');
  const texture = (await new HDRLoader().loadAsync(url)) as THREE.DataTexture;
  const { width, height, data } = texture.image as { width: number; height: number; data: Uint16Array };
  const scale = Math.min(1, max / Math.max(width, height));
  canvas.width = Math.max(1, Math.round(width * scale));
  canvas.height = Math.max(1, Math.round(height * scale));
  const c = canvas.getContext('2d')!;
  const paint = (exposure: number) => {
    const out = c.createImageData(canvas.width, canvas.height);
    for (let y = 0; y < canvas.height; y++)
      for (let x = 0; x < canvas.width; x++) {
        const from = (Math.floor(y / scale) * width + Math.floor(x / scale)) * 4;
        const to = (y * canvas.width + x) * 4;
        for (let k = 0; k < 3; k++) {
          const v = THREE.DataUtils.fromHalfFloat(data[from + k]) * exposure;
          out.data[to + k] = 255 * (v / (1 + v)) ** (1 / 2.2);
        }
        out.data[to + 3] = 255;
      }
    c.putImageData(out, 0, 0);
  };
  paint(1);
  texture.dispose();
  return { width, height, paint };
}

async function decodeAudio(url: string): Promise<AudioBuffer> {
  const bytes = await (await fetch(url)).arrayBuffer();
  return new OfflineAudioContext(1, 1, 44100).decodeAudioData(bytes);
}

function drawWave(canvas: HTMLCanvasElement, audio: AudioBuffer, color: string): void {
  const c = canvas.getContext('2d')!;
  const data = audio.getChannelData(0);
  const mid = canvas.height / 2;
  const bars = Math.floor(canvas.width / 4);
  const step = Math.max(1, Math.floor(data.length / bars));
  c.fillStyle = color;
  for (let i = 0; i < bars; i++) {
    let peak = 0;
    for (let j = i * step; j < Math.min(data.length, (i + 1) * step); j += Math.max(1, step >> 6))
      peak = Math.max(peak, Math.abs(data[j]));
    const half = Math.max(1, peak * mid * 0.9);
    c.fillRect(i * 4, mid - half, 3, half * 2);
  }
}

// ───────── 縮圖（一次做一個；做過的記住） ─────────

const cache = new Map<string, string>();
let stage: ModelStage | null = null;
let last: Promise<unknown> = Promise.resolve();

/** 需要花時間產生縮圖的種類 */
export const makesThumb = (f: AssetFile): boolean =>
  (MODEL.test(f.path) && f.size <= THUMB_MAX) ||
  (/\.hdr$/i.test(f.path) && f.size <= THUMB_MAX) ||
  (AUDIO.test(f.path) && f.size <= AUDIO_THUMB_MAX);

async function makeThumb(f: AssetFile, color: string): Promise<string> {
  const canvas = h('canvas');
  canvas.width = canvas.height = THUMB;
  if (AUDIO.test(f.path)) {
    canvas.height = THUMB / 2;
    drawWave(canvas, await decodeAudio(urlOf(f)), color);
  } else if (MODEL.test(f.path)) {
    stage ??= new ModelStage();
    await stage.ready;
    const { scene: root } = await loadGltf(urlOf(f));
    stage.renderer.setSize(THUMB, THUMB, false);
    stage.scene.add(root);
    stage.frame(root);
    stage.renderer.render(stage.scene, stage.camera);
    canvas.getContext('2d')!.drawImage(stage.renderer.domElement, 0, 0, THUMB, THUMB);
    stage.scene.remove(root);
    release(root);
  } else await drawHdr(urlOf(f), canvas, THUMB);
  return canvas.toDataURL('image/webp', 0.85);
}

/** 產生縮圖；輪到時已經看不到（wanted 回傳 false）就跳過，回傳 null */
export function thumbnail(f: AssetFile, color: string, wanted: () => boolean): Promise<string | null> {
  const key = `${urlOf(f)}|${AUDIO.test(f.path) ? color : ''}`;
  const known = cache.get(key);
  if (known) return Promise.resolve(known);
  const run = last.then(async () => {
    if (!wanted()) return null;
    const url = cache.get(key) ?? (await makeThumb(f, color));
    cache.set(key, url);
    return url;
  });
  last = run.catch(() => {});
  return run;
}

// ───────── 右邊的預覽 ─────────

export interface Preview {
  el: HTMLElement;
  /** 補充資訊（模型的三角形、聲音的長度…），載入後才有 */
  info: Promise<[string, string][]>;
  dispose(): void;
}

export function preview(f: AssetFile, color: string): Preview {
  const el = h('div', 'pv');
  let stopped = false;
  let cleanup = () => {};
  const alive = () => !stopped;
  const load = async (): Promise<[string, string][]> => {
    const url = urlOf(f);
    if (IMAGE.test(f.path)) {
      const img = h('img', 'checker');
      img.src = url;
      img.alt = f.path;
      el.append(img);
      await img.decode();
      return f.width ? [] : [['尺寸', `${img.naturalWidth}×${img.naturalHeight}`]];
    }
    if (AUDIO.test(f.path)) {
      const wave = h('canvas', 'wave');
      wave.width = 640;
      wave.height = 160;
      const player = h('audio');
      player.controls = true;
      player.src = url;
      el.append(wave, player);
      cleanup = () => player.pause();
      const audio = await decodeAudio(url);
      drawWave(wave, audio, color);
      return [
        ['長度', `${audio.duration.toFixed(2)} 秒`],
        ['聲道', audio.numberOfChannels === 1 ? '單聲道' : `${audio.numberOfChannels} 聲道`],
        ['解碼後的記憶體', `${((audio.length * audio.numberOfChannels * 4) / 1048576).toFixed(1)} MB`],
      ];
    }
    if (/\.hdr$/i.test(f.path)) {
      const canvas = h('canvas');
      const exposure = h('input');
      exposure.type = 'range';
      exposure.min = '-5';
      exposure.max = '5';
      exposure.step = '0.25';
      exposure.value = '0';
      exposure.title = '曝光';
      const { width, height, paint } = await drawHdr(url, canvas, 512);
      exposure.oninput = () => paint(2 ** Number(exposure.value));
      const row = h('label', 'pv-row', '曝光');
      row.append(exposure);
      el.append(canvas, row);
      return [['尺寸', `${width}×${height}`]];
    }
    if (MODEL.test(f.path)) return showModel(await loadGltf(url));
    if (TEXT.test(f.path)) {
      const text = await (await fetch(url)).text();
      if (!alive()) return [];
      el.append(h('pre', '', text.length > 20000 ? `${text.slice(0, 20000)}\n…（只顯示前面 20,000 個字）` : text));
      return [['行數', text.split('\n').length.toLocaleString('en-US')]];
    }
    el.append(h('div', 'empty', '這種檔案沒有預覽'));
    return [];
  };

  const showModel = async (gltf: GLTF): Promise<[string, string][]> => {
    const root = gltf.scene;
    if (!alive()) {
      release(root);
      return [];
    }
    const view = new ModelStage();
    cleanup = () => {
      release(root);
      view.dispose();
    };
    await view.ready;
    if (!alive()) return [];
    const canvas = view.renderer.domElement;
    el.append(canvas);
    view.scene.add(root);
    view.frame(root);
    const controls = new OrbitControls(view.camera, canvas);
    controls.target.copy(view.target);
    const mixer = new THREE.AnimationMixer(root);
    if (gltf.animations.length) {
      const pick = h('select');
      pick.title = '播放動畫';
      const none = h('option', '', '（不播放動畫）');
      none.value = '-1';
      pick.append(
        none,
        ...gltf.animations.map((a, i) => {
          const o = h('option', '', `${a.name || `動畫 ${i + 1}`}（${a.duration.toFixed(1)} 秒）`);
          o.value = String(i);
          return o;
        }),
      );
      pick.onchange = () => {
        mixer.stopAllAction();
        const clip = gltf.animations[Number(pick.value)];
        if (clip) mixer.clipAction(clip).play();
      };
      el.append(pick);
    }
    const resize = () => {
      const w = Math.max(1, el.clientWidth);
      const height = Math.round(w * 0.75);
      view.renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
      view.renderer.setSize(w, height);
      view.camera.aspect = w / height;
      view.camera.updateProjectionMatrix();
    };
    const observer = new ResizeObserver(resize);
    observer.observe(el);
    resize();
    let before = performance.now();
    view.renderer.setAnimationLoop(() => {
      const now = performance.now();
      mixer.update((now - before) / 1000);
      before = now;
      controls.update();
      view.renderer.render(view.scene, view.camera);
    });
    cleanup = () => {
      observer.disconnect();
      void view.renderer.setAnimationLoop(null);
      controls.dispose();
      release(root);
      view.dispose();
    };
    let triangles = 0;
    let meshes = 0;
    const materials = new Set<THREE.Material>();
    const textures = new Map<THREE.Texture, number>();
    root.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      meshes++;
      triangles += (m.geometry.index?.count ?? m.geometry.attributes.position.count) / 3;
      for (const mat of [m.material].flat()) {
        materials.add(mat);
        for (const v of Object.values(mat)) {
          const t = v as THREE.Texture | null;
          if (!t?.isTexture) continue;
          const image = t.image as { width?: number; height?: number } | undefined;
          textures.set(t, Math.max(image?.width ?? 0, image?.height ?? 0));
        }
      }
    });
    const size = new THREE.Box3().setFromObject(root).getSize(new THREE.Vector3());
    return [
      ['三角形', Math.round(triangles).toLocaleString('en-US')],
      ['網格、材質', `${meshes}、${materials.size}`],
      ['貼圖', textures.size ? `${textures.size} 張，最大 ${Math.max(...textures.values())}` : '沒有'],
      ['大小', `${size.x.toFixed(2)} × ${size.y.toFixed(2)} × ${size.z.toFixed(2)} 公尺`],
      ...(gltf.animations.length ? [['動畫', `${gltf.animations.length} 段`] as [string, string]] : []),
    ];
  };

  const info = load().catch((error: Error): [string, string][] => {
    if (alive()) el.append(h('div', 'pv-error', `無法預覽：${error.message || '檔案壞了或格式不支援'}`));
    return [];
  });
  return {
    el,
    info,
    dispose() {
      stopped = true;
      cleanup();
    },
  };
}
