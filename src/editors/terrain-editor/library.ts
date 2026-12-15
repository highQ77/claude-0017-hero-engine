/**
 * 地形編輯器右邊的「物件庫」：程式產生的樹、松樹、灌木、草、花叢、石頭、蘑菇、樹樁、倒木、水晶。
 * - 上面一格一格的縮圖（點一下選取）
 * - 選取的物件：大的預覽（慢慢轉，拖曳可以轉）、參數（滑桿、顏色）、形狀的種子（骰子換一個）
 * - 「加到植被」：變成一種植被（在植被模式畫上去）；「套用到選取的植被」：換掉那一種的形狀、參數、種子
 * 縮圖用一個不在畫面上的繪製器畫好再複製到每一格；預覽有自己的畫布。
 */
import * as THREE from 'three';
import { WebGPURenderer } from 'three/webgpu';
import { foliageShapeMaterial } from '../../terrain/foliage';
import {
  FOLIAGE_SHAPES,
  FOLIAGE_SHAPE_KINDS,
  type FoliageShapeKind,
  type FoliageShapeParams,
  foliageShapeParams,
  generateFoliageShape,
} from '../../terrain/foliageShapes';
import { VIEWPORT_BG } from '../shared/viewport';
import type { GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';

let gltfLoader: Promise<import('three/examples/jsm/loaders/GLTFLoader.js').GLTFLoader> | null = null;
/** glTF 載入器（和引擎一樣支援 meshopt 壓縮；用到時才載入） */
/** 讀 glTF（.glb、.gltf；支援 meshopt 壓縮） */
export async function loadGltf(url: string): Promise<GLTF> {
  gltfLoader ??= (async () => {
    const [{ GLTFLoader }, { MeshoptDecoder }] = await Promise.all([
      import('three/examples/jsm/loaders/GLTFLoader.js'),
      import('three/examples/jsm/libs/meshopt_decoder.module.js'),
    ]);
    return new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  })();
  return (await gltfLoader).loadAsync(url);
}

/** 物件庫選好的物件 */
export interface LibraryItem {
  kind: FoliageShapeKind;
  params: FoliageShapeParams;
  seed: number;
}

/** 物件庫的回呼 */
export interface LibraryCallbacks {
  /** 加到植被 */
  onAdd(item: LibraryItem): void;
  /** 套用到選取的植被 */
  onApply(item: LibraryItem): void;
  /** 選取的植被的名稱（不能套用時 null） */
  applyTarget(): string | null;
  /** 專案的模型加到植被 */
  onAddModel?(url: string): void;
}

const THUMB = 84;

/** 一個小場景：燈光、物件、攝影機（縮圖、預覽共用的設定） */
class Stage {
  readonly scene = new THREE.Scene();
  readonly camera = new THREE.PerspectiveCamera(32, 1, 0.01, 200);
  private mesh: THREE.Object3D | null = null;
  readonly center = new THREE.Vector3();
  radius = 1;

  constructor() {
    this.scene.background = new THREE.Color(VIEWPORT_BG);
    this.scene.add(new THREE.HemisphereLight(0xdfe9ff, 0x4a4036, 1.6));
    const sun = new THREE.DirectionalLight(0xffffff, 2.2);
    sun.position.set(3, 5, 2);
    this.scene.add(sun);
    const ground = new THREE.Mesh(
      new THREE.CircleGeometry(1, 32).rotateX(-Math.PI / 2),
      new THREE.MeshStandardMaterial({ color: 0x4a4a4e, roughness: 1 }),
    );
    ground.name = 'ground';
    this.scene.add(ground);
  }

  /** 換成這個物件（攝影機對準它） */
  show(item: LibraryItem): void {
    this.clear();
    const g = generateFoliageShape(item.kind, item.params, item.seed);
    g.computeBoundingSphere();
    const s = g.boundingSphere!;
    this.center.copy(s.center);
    this.radius = Math.max(0.05, s.radius);
    this.mesh = new THREE.Mesh(g, foliageShapeMaterial(item.kind));
    this.scene.add(this.mesh);
    const ground = this.scene.getObjectByName('ground')!;
    ground.scale.setScalar(this.radius * 1.4);
    ground.position.y = 0;
  }

  private clear(): void {
    const m = this.mesh;
    if (!m) return;
    m.removeFromParent();
    // 程式產生的形狀是自己建立的；模型的不在這裡釋放（模型自己管）
    if ((m as THREE.Mesh).isMesh && !m.userData.model) {
      (m as THREE.Mesh).geometry.dispose();
      ((m as THREE.Mesh).material as THREE.Material).dispose();
    }
    this.mesh = null;
  }

  /** 換成一個模型（攝影機對準它） */
  showObject(obj: THREE.Object3D): void {
    this.clear();
    obj.userData.model = true;
    const box = new THREE.Box3().setFromObject(obj);
    const sphere = box.getBoundingSphere(new THREE.Sphere());
    this.center.copy(sphere.center);
    this.radius = Math.max(0.05, sphere.radius);
    this.mesh = obj;
    this.scene.add(obj);
    const ground = this.scene.getObjectByName('ground')!;
    ground.scale.setScalar(this.radius * 1.4);
    ground.position.y = box.min.y;
  }

  /** 攝影機繞著物件（角度：弧度） */
  aim(angle: number): void {
    const d = (this.radius / Math.sin(THREE.MathUtils.degToRad(this.camera.fov / 2))) * 1.05;
    const el = 0.32;
    this.camera.position.set(
      this.center.x + Math.sin(angle) * Math.cos(el) * d,
      this.center.y + Math.sin(el) * d,
      this.center.z + Math.cos(angle) * Math.cos(el) * d,
    );
    this.camera.near = d / 100;
    this.camera.far = d * 10;
    this.camera.lookAt(this.center);
    this.camera.updateProjectionMatrix();
  }
}

/** 物件庫的面板 */
export class ObjectLibrary {
  private item: LibraryItem;
  private readonly thumbs = new Map<FoliageShapeKind, HTMLCanvasElement>();
  private readonly cards = new Map<FoliageShapeKind, HTMLButtonElement>();
  private thumbRenderer: Promise<{ renderer: WebGPURenderer; stage: Stage } | null> | null = null;
  private preview: { renderer: WebGPURenderer; stage: Stage; ready: boolean } | null = null;
  private readonly previewCanvas: HTMLCanvasElement;
  private readonly paramsBox: HTMLElement;
  private readonly seedInput: HTMLInputElement;
  private readonly applyBtn: HTMLButtonElement;
  private angle = 0.6;
  private dragging: { x: number; angle: number } | null = null;
  private thumbTimer = 0;
  /** 專案的模型（縮圖） */
  private readonly modelBox: HTMLElement;
  private models: string[] = [];

  constructor(
    private readonly root: HTMLElement,
    private readonly callbacks: LibraryCallbacks,
  ) {
    this.item = { kind: 'tree', params: foliageShapeParams('tree'), seed: 1 };
    const grid = el('div', { class: 'lib-grid' });
    for (const kind of FOLIAGE_SHAPE_KINDS) {
      const canvas = el('canvas', { width: String(THUMB), height: String(THUMB) }) as HTMLCanvasElement;
      const card = el(
        'button',
        { class: 'lib-card', title: FOLIAGE_SHAPES[kind].label },
        canvas,
        el('span', {}, FOLIAGE_SHAPES[kind].label),
      ) as HTMLButtonElement;
      card.onclick = () =>
        this.select({ kind, params: foliageShapeParams(kind), seed: this.item.kind === kind ? this.item.seed : 1 });
      grid.append(card);
      this.thumbs.set(kind, canvas);
      this.cards.set(kind, card);
    }
    this.previewCanvas = el('canvas', { class: 'lib-preview', title: '拖曳可以轉' }) as HTMLCanvasElement;
    this.previewCanvas.addEventListener('pointerdown', (e) => {
      this.dragging = { x: e.clientX, angle: this.angle };
      this.previewCanvas.setPointerCapture(e.pointerId);
    });
    this.previewCanvas.addEventListener('pointermove', (e) => {
      if (this.dragging) this.angle = this.dragging.angle - (e.clientX - this.dragging.x) * 0.01;
    });
    this.previewCanvas.addEventListener('pointerup', () => (this.dragging = null));
    this.paramsBox = el('div', { class: 'lib-params' });
    this.seedInput = el('input', {
      type: 'number',
      min: '0',
      step: '1',
      title: '形狀的種子：換一個數字就是另一個樣子',
    }) as HTMLInputElement;
    this.seedInput.onchange = () => this.update({ seed: Math.max(0, Math.floor(Number(this.seedInput.value) || 0)) });
    const dice = el('button', { title: '隨機換一個種子' }, '🎲') as HTMLButtonElement;
    dice.onclick = () => this.update({ seed: Math.floor(Math.random() * 100000) });
    const reset = el('button', { class: 'ghost', title: '參數回到預設值' }, '預設') as HTMLButtonElement;
    reset.onclick = () => this.update({ params: foliageShapeParams(this.item.kind) });
    const add = el(
      'button',
      { class: 'primary', title: '變成一種植被（在植被模式畫上去）' },
      '＋ 加到植被',
    ) as HTMLButtonElement;
    add.onclick = () => this.callbacks.onAdd(this.copy());
    this.applyBtn = el(
      'button',
      { title: '換掉選取的植被的形狀、參數、種子' },
      '套用到選取的植被',
    ) as HTMLButtonElement;
    this.applyBtn.onclick = () => this.callbacks.onApply(this.copy());
    this.modelBox = el('div', {});
    root.replaceChildren(
      grid,
      this.modelBox,
      this.previewCanvas,
      el(
        'div',
        { class: 'row' },
        el('label', {}, '形狀種子'),
        el('div', { class: 'pair' }, this.seedInput, dice, reset),
      ),
      this.paramsBox,
      el('div', { class: 'btns' }, add, this.applyBtn),
    );
    this.select(this.item);
    requestAnimationFrame(this.loop);
  }

  /**
   * 專案裡的模型（.glb、.gltf）：列成縮圖，點一下加到植被
   * @param urls 模型的網址（相對網站根目錄）
   */
  setModels(urls: string[]): void {
    this.models = urls;
    this.modelBox.replaceChildren();
    if (!urls.length || !this.callbacks.onAddModel) return;
    const grid = el('div', { class: 'lib-grid' });
    for (const url of urls) {
      const canvas = el('canvas', { width: String(THUMB), height: String(THUMB) }) as HTMLCanvasElement;
      const name = url
        .split('/')
        .pop()!
        .replace(/\.(glb|gltf)$/i, '');
      const card = el('button', { class: 'lib-card', title: `${url}：點一下加到植被` }, canvas, el('span', {}, name));
      card.onclick = () => this.callbacks.onAddModel?.(url);
      grid.append(card);
      void this.drawModelThumb(url, canvas);
    }
    this.modelBox.append(el('p', { class: 'hint', style: 'margin:8px 0 4px' }, '專案的模型'), grid);
  }

  private async drawModelThumb(url: string, canvas: HTMLCanvasElement): Promise<void> {
    let gltf: GLTF;
    try {
      gltf = await loadGltf(url.startsWith('/') ? url : `/${url}`);
    } catch (err) {
      console.warn(`模型 ${url} 的縮圖畫不出來`, err);
      return;
    }
    // 排隊：縮圖共用一個繪製器
    this.modelQueue = this.modelQueue.then(async () => {
      const t = await this.thumbStage();
      if (!t || !this.models.includes(url)) return;
      t.stage.showObject(gltf.scene);
      t.stage.camera.aspect = 1;
      t.stage.aim(0.7);
      t.renderer.render(t.stage.scene, t.stage.camera);
      const ctx = canvas.getContext('2d');
      ctx?.clearRect(0, 0, THUMB, THUMB);
      ctx?.drawImage(t.renderer.domElement, 0, 0, THUMB, THUMB);
      t.stage.show(this.item);
    });
  }

  private modelQueue: Promise<void> = Promise.resolve();

  /** 把目前選的物件加到植被（植被面板的「＋ 植被」） */
  add(): void {
    this.callbacks.onAdd(this.copy());
  }

  /** 選取的植被換了（更新「套用」按鈕） */
  refreshTarget(): void {
    const name = this.callbacks.applyTarget();
    this.applyBtn.disabled = !name;
    this.applyBtn.textContent = name ? `套用到「${name}」` : '套用到選取的植被';
  }

  /** 載入一種植被的外觀（植被面板的「外觀」按鈕） */
  load(item: LibraryItem): void {
    this.select({ kind: item.kind, params: foliageShapeParams(item.kind, item.params), seed: item.seed });
    this.root.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
  }

  private copy(): LibraryItem {
    return { kind: this.item.kind, params: { ...this.item.params }, seed: this.item.seed };
  }

  private select(item: LibraryItem): void {
    this.item = item;
    for (const [k, card] of this.cards) card.classList.toggle('active', k === item.kind);
    this.renderParams();
    this.showPreview();
    this.refreshTarget();
    void this.drawThumbs();
  }

  private update(patch: Partial<LibraryItem>): void {
    this.item = { ...this.item, ...patch };
    this.seedInput.value = String(this.item.seed);
    if (patch.params) this.renderParams();
    this.showPreview();
    // 選取的那一格的縮圖也跟著換（拖拉滑桿時不要每一下都畫）
    clearTimeout(this.thumbTimer);
    this.thumbTimer = window.setTimeout(() => void this.drawThumb(this.item.kind, this.item), 150);
  }

  private renderParams(): void {
    this.seedInput.value = String(this.item.seed);
    this.paramsBox.replaceChildren();
    for (const p of FOLIAGE_SHAPES[this.item.kind].params) {
      if (p.kind === 'color') {
        const input = el('input', { type: 'color', value: String(this.item.params[p.key]) }) as HTMLInputElement;
        input.oninput = () => this.update({ params: { ...this.item.params, [p.key]: input.value } });
        this.paramsBox.append(el('div', { class: 'row' }, el('label', {}, p.label), input));
        continue;
      }
      const value = Number(this.item.params[p.key]);
      const range = el('input', {
        type: 'range',
        min: String(p.min),
        max: String(p.max),
        step: String(p.step),
        value: String(value),
      }) as HTMLInputElement;
      const out = el('span', { class: 'val' }, fmt(value, p.step));
      range.oninput = () => {
        out.textContent = fmt(Number(range.value), p.step);
        this.update({ params: { ...this.item.params, [p.key]: Number(range.value) } });
      };
      this.paramsBox.append(
        el('div', { class: 'row' }, el('label', {}, p.label), el('div', { class: 'pair' }, range, out)),
      );
    }
  }

  // ───────── 繪製 ─────────

  private showPreview(): void {
    if (!this.preview) {
      const renderer = new WebGPURenderer({ canvas: this.previewCanvas, antialias: true });
      renderer.setPixelRatio(Math.min(2, devicePixelRatio));
      const preview = { renderer, stage: new Stage(), ready: false };
      this.preview = preview;
      // WebGPU 要先非同步初始化（取得 GPU）：完成前畫的每一幀都會被丟掉
      renderer.init().then(
        () => (preview.ready = true),
        (err: unknown) => console.warn('物件庫的預覽畫不出來', err),
      );
    }
    this.preview.stage.show(this.item);
  }

  private readonly loop = (t: number): void => {
    requestAnimationFrame(this.loop);
    const p = this.preview;
    if (!p?.ready || document.hidden) return;
    const r = this.previewCanvas.getBoundingClientRect();
    if (r.width <= 0 || r.bottom < 0 || r.top > innerHeight) return;
    if (this.previewCanvas.width !== Math.round(r.width * p.renderer.getPixelRatio()))
      p.renderer.setSize(r.width, r.height, false);
    p.stage.camera.aspect = r.width / Math.max(1, r.height);
    if (!this.dragging) this.angle += 0.004;
    p.stage.aim(this.angle);
    void t;
    p.renderer.render(p.stage.scene, p.stage.camera);
  };

  /** 不在畫面上的繪製器（縮圖用；第一次用到時建立） */
  private thumbStage(): Promise<{ renderer: WebGPURenderer; stage: Stage } | null> {
    this.thumbRenderer ??= (async () => {
      try {
        const canvas = document.createElement('canvas');
        const renderer = new WebGPURenderer({ canvas, antialias: true });
        renderer.setPixelRatio(1);
        renderer.setSize(THUMB * 2, THUMB * 2, false);
        await renderer.init();
        return { renderer, stage: new Stage() };
      } catch (err) {
        console.warn('物件庫的縮圖畫不出來', err);
        return null;
      }
    })();
    return this.thumbRenderer;
  }

  private async drawThumbs(): Promise<void> {
    for (const kind of FOLIAGE_SHAPE_KINDS)
      await this.drawThumb(
        kind,
        kind === this.item.kind ? this.item : { kind, params: foliageShapeParams(kind), seed: 1 },
      );
  }

  private async drawThumb(kind: FoliageShapeKind, item: LibraryItem): Promise<void> {
    const t = await this.thumbStage();
    const canvas = this.thumbs.get(kind);
    if (!t || !canvas) return;
    t.stage.show(item);
    t.stage.camera.aspect = 1;
    t.stage.aim(0.7);
    t.renderer.render(t.stage.scene, t.stage.camera);
    const ctx = canvas.getContext('2d');
    ctx?.clearRect(0, 0, THUMB, THUMB);
    ctx?.drawImage(t.renderer.domElement, 0, 0, THUMB, THUMB);
  }
}

function fmt(v: number, step: number): string {
  return step >= 1 ? String(Math.round(v)) : v.toFixed(step >= 0.1 ? 1 : 2);
}

function el(tag: string, attrs: Record<string, string> = {}, ...children: (Node | string)[]): HTMLElement {
  const e = document.createElement(tag);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v);
  e.append(...children);
  return e;
}
