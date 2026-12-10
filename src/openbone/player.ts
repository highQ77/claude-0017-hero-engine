/**
 * OpenBone 播放器：載入 .obonb／.obon，播放動畫或狀態機，用 three.js 的 WebGPURenderer 繪製
 * （WebGPU；瀏覽器不支援時自動改用 WebGL2）。
 *
 * 介面裡用 <UIOpenBone>（UI2D 與 UI3D 面板都可以）。單獨使用時給它一張自己的畫布：
 *
 * @example
 * const canvas = document.querySelector('canvas')!;
 * const player = await OBonePlayer.load('anim/walker.obonb', { canvas });
 * player.setInput('walk', true);
 * function frame(dt: number) {
 *   player.update(dt);
 *   player.render(canvas.clientWidth, canvas.clientHeight);
 * }
 */
import type { Mesh } from 'three/webgpu';
import { decodeOBone, loadOBone } from './format';
import { OBoneAudio } from './audio';
import {
  FLOATS_PER_VERTEX,
  type OBoneBackend,
  type OBoneBatch,
  type OBoneBlend,
  OBoneDrawList,
  OBoneRenderer,
  VERTEX,
} from './gpu';
import { OBoneSkeleton, type OBoneSlot, type SlotSkin, parseColor } from './skeleton';
import { OBoneStateMachine, OBoneTrack, type OBoneFiredEvent, type OBoneInputValue } from './stateMachine';
import type { OBoneBlob, OBoneDocument } from './types';

/** 舞台怎麼放進畫布：contain 完整顯示（預設）、cover 填滿裁切、fill 拉伸、none 原尺寸置中 */
export type OBoneFit = 'contain' | 'cover' | 'fill' | 'none';

/** 播放器設定 */
export interface OBonePlayerOptions {
  /** 一開始用的狀態機名稱；沒指定時用第一個狀態機（沒有狀態機時播第一段動畫） */
  stateMachine?: string | null;
  /** 一開始播的動畫名稱（指定時不使用狀態機） */
  animation?: string | null;
  /** 動畫是否循環（預設 true） */
  loop?: boolean;
  /** 執行檔案裡的腳本（預設 true；腳本是檔案內嵌的 JavaScript） */
  scripts?: boolean;
  /** 事件的音效（預設 true） */
  audio?: boolean;
  /** 檔案的網址（相對路徑的圖片、音效以它為準；load 傳網址時自動設定） */
  baseUrl?: string;
  /**
   * 畫在這張畫布上（單獨使用時；畫布大小跟著 render 的寬高）。
   * 沒給時用所有播放器共用的繪製器：畫在共用畫布的左上角，畫完要馬上 drawImage（UIOpenBone 就是這樣用）
   */
  canvas?: HTMLCanvasElement | OffscreenCanvas;
  /** 自己的畫布強制用 WebGL2（共用的繪製器用 OBoneRenderer.forceWebGL） */
  forceWebGL?: boolean;
}

/** 一個像素範圍與舞台的對應 */
interface ViewFit {
  /** 舞台像素 → 畫布像素的倍率（X、Y） */
  sx: number;
  sy: number;
  /** 舞台左上角在畫布上的位置 */
  ox: number;
  oy: number;
}

/** 圖片在哪一張貼圖、哪個位置 */
interface ImageRef {
  texture: number;
  /** 圖片（未裁切的原尺寸）在貼圖上的範圍（UV） */
  u0: number;
  v0: number;
  du: number;
  dv: number;
}

const BLENDS: readonly OBoneBlend[] = ['normal', 'additive', 'multiply', 'screen'];

async function blobImage(src: string | OBoneBlob, baseUrl: string): Promise<ImageBitmap | null> {
  try {
    let blob: Blob;
    if (typeof src === 'string') {
      if (!src) return null;
      const res = await fetch(new URL(src, new URL(baseUrl || '.', location.href)).href);
      blob = await res.blob();
    } else blob = new Blob([src.bytes as BlobPart], { type: src.mime });
    return await createImageBitmap(blob, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' });
  } catch {
    return null;
  }
}

/** OpenBone 動畫播放器 */
export class OBonePlayer {
  /** 動畫文件 */
  readonly doc: OBoneDocument;
  /** 骨架（目前的姿勢） */
  readonly skeleton: OBoneSkeleton;
  /** 繪製器（three.js 的 WebGPURenderer；可能是所有播放器共用的） */
  readonly renderer: OBoneRenderer;
  /** 音效 */
  readonly audio: OBoneAudio;
  /** 目前的狀態機（播單一動畫時是 null） */
  stateMachine: OBoneStateMachine | null = null;
  /** 直接播放的動畫（使用狀態機時是 null） */
  track: OBoneTrack | null = null;
  /** 播放速度倍率 */
  speed = 1;
  /** 暫停 */
  paused = false;
  /** 顯示骨頭 */
  showBones = false;
  /** 顯示點擊範圍（監聽的插槽） */
  showHitAreas = false;
  /** 背景色（null：透明；預設用檔案的 background） */
  background: string | null;
  /** 舞台怎麼放進畫布 */
  fit: OBoneFit = 'contain';
  /** 動畫事件（含狀態機裡的） */
  readonly onEvent = new Set<(e: OBoneFiredEvent) => void>();
  /** 腳本的 log 與錯誤 */
  readonly onLog = new Set<(level: 'log' | 'error', message: string) => void>();
  private readonly options: OBonePlayerOptions;
  private readonly images = new Map<string, ImageRef>();
  private readonly drawList = new OBoneDrawList();
  private bitmaps: ImageBitmap[] = [];
  private lastWidth = 1;
  private lastHeight = 1;
  private vertices = new Float32Array(4096);
  private indices = new Uint32Array(4096);
  /** 上一次建立頂點時的「繪製順序＋附件＋混合模式」：沒變就只更新骨頭、插槽顏色（GPU 蒙皮） */
  private structure: unknown[] = [];
  /** 骨頭變換、插槽顏色（每幀給 GPU） */
  private boneData = new Float32Array(0);
  private slotData = new Float32Array(0);
  private disposed = false;

  private constructor(doc: OBoneDocument, renderer: OBoneRenderer, options: OBonePlayerOptions) {
    this.doc = doc;
    this.options = options;
    this.renderer = renderer;
    this.skeleton = new OBoneSkeleton(doc);
    this.background = doc.background ?? null;
    this.audio = new OBoneAudio(doc.audio, options.baseUrl);
    this.audio.muted = options.audio === false;
    if (!this.audio.muted) this.audio.preload();
    if (options.animation) this.play(options.animation, options.loop ?? true);
    else if (!this.useStateMachine(options.stateMachine ?? doc.stateMachines[0]?.name ?? null) && doc.animations[0])
      this.play(doc.animations[0].name, options.loop ?? true);
    this.update(0);
  }

  /**
   * 載入並建立播放器
   * @param source 網址、檔案內容（.obonb 位元組或 JSON 文字），或已解析的文件
   * @param options 一開始播什麼、是否執行腳本、音效
   * @returns 播放器（貼圖已上傳）
   */
  static async load(
    source: string | ArrayBuffer | Uint8Array | OBoneDocument,
    options: OBonePlayerOptions = {},
  ): Promise<OBonePlayer> {
    const isUrl = typeof source === 'string' && !source.trimStart().startsWith('{');
    const doc = isUrl ? await loadOBone(source) : decodeOBone(source as ArrayBuffer | string | object);
    const opts = { ...options, baseUrl: options.baseUrl ?? (isUrl ? (source as string) : '') };
    const renderer = options.canvas
      ? await OBoneRenderer.create(options.canvas, options.forceWebGL)
      : await OBoneRenderer.shared();
    const player = new OBonePlayer(doc, renderer, opts);
    await player.loadTextures();
    return player;
  }

  /**
   * 繪製用的畫布。共用的繪製器時，render 之後畫面在左上角 renderedWidth × renderedHeight 的範圍，
   * 而且只在下一個播放器繪製前有效：要馬上 drawImage
   */
  get canvas(): HTMLCanvasElement | OffscreenCanvas {
    return this.renderer.canvas;
  }

  /** 最後一次 render 的寬（實體像素） */
  get renderedWidth(): number {
    return this.lastWidth;
  }

  /** 最後一次 render 的高（實體像素） */
  get renderedHeight(): number {
    return this.lastHeight;
  }

  /** 實際使用的繪圖 API：webgpu，或瀏覽器不支援 WebGPU 時的 webgl2 */
  get backend(): OBoneBackend {
    return this.renderer.backend;
  }

  /** 所有動畫的名稱 */
  get animationNames(): string[] {
    return this.doc.animations.map((a) => a.name);
  }

  /** 所有狀態機的名稱 */
  get stateMachineNames(): string[] {
    return this.doc.stateMachines.map((s) => s.name);
  }

  private async loadTextures(): Promise<void> {
    const doc = this.doc;
    const base = this.options.baseUrl ?? '';
    const sources: { id: string; src: string | OBoneBlob }[] = [];
    for (const p of doc.atlas?.pages ?? []) sources.push({ id: `page:${p.id}`, src: p.src });
    // 不在圖集裡的獨立圖片
    const inAtlas = new Set((doc.atlas?.regions ?? []).map((r) => r.image));
    for (const img of doc.images)
      if (!inAtlas.has(img.id) && img.src) sources.push({ id: `img:${img.id}`, src: img.src });
    const bitmaps = await Promise.all(sources.map((s) => blobImage(s.src, base)));
    const textureOf = new Map<string, { index: number; w: number; h: number }>();
    const list: ImageBitmap[] = [];
    sources.forEach((s, i) => {
      const b = bitmaps[i];
      if (!b) return;
      textureOf.set(s.id, { index: list.length, w: b.width, h: b.height });
      list.push(b);
    });
    for (const r of doc.atlas?.regions ?? []) {
      const t = textureOf.get(`page:${r.page}`);
      if (!t) continue;
      const ow = r.originalWidth || r.width;
      const oh = r.originalHeight || r.height;
      // 裁掉的空白：offsetX 從左、offsetY 從下（和 Spine 相同）
      const left = r.x - (r.offsetX ?? 0);
      const top = r.y - (oh - r.height - (r.offsetY ?? 0));
      this.images.set(r.image, { texture: t.index, u0: left / t.w, v0: top / t.h, du: ow / t.w, dv: oh / t.h });
    }
    for (const img of doc.images) {
      const t = textureOf.get(`img:${img.id}`);
      if (t) this.images.set(img.id, { texture: t.index, u0: 0, v0: 0, du: 1, dv: 1 });
    }
    // 貼圖第一次繪製時才上傳：圖片留到釋放時再關掉
    this.bitmaps = list;
    this.drawList.setTextures(list);
  }

  // ───────── 播放控制 ─────────

  /**
   * 直接播放一段動畫（不使用狀態機）
   * @param name 動畫名稱或 id
   * @param loop 是否循環
   * @returns 找不到動畫時是 false
   */
  play(name: string, loop = true): boolean {
    const anim = this.doc.animations.find((a) => a.name === name || a.id === name);
    if (!anim) return false;
    this.stateMachine = null;
    this.track = new OBoneTrack(anim, loop);
    return true;
  }

  /**
   * 改用狀態機播放（輸入回到預設值）
   * @param name 狀態機名稱或 id；null 停用狀態機
   * @returns 找不到狀態機時是 false
   */
  useStateMachine(name: string | null): boolean {
    const data = name ? this.doc.stateMachines.find((s) => s.name === name || s.id === name) : undefined;
    if (!data) return false;
    this.track = null;
    const sm = new OBoneStateMachine(this.doc, this.skeleton, data, this.options.scripts !== false);
    sm.onLog = (level, message) => {
      for (const fn of this.onLog) fn(level, message);
      if (!this.onLog.size) (level === 'error' ? console.warn : console.log)(`[OpenBone] ${message}`);
    };
    this.stateMachine = sm;
    return true;
  }

  /**
   * 設定狀態機的輸入
   * @param name 輸入名稱
   * @param value 值
   */
  setInput(name: string, value: OBoneInputValue): void {
    this.stateMachine?.setInput(name, value);
  }

  /**
   * 觸發狀態機的 trigger 輸入
   * @param name 輸入名稱
   */
  fireTrigger(name: string): void {
    this.stateMachine?.fireTrigger(name);
  }

  /** 從頭播放（狀態機回到一開始的狀態） */
  restart(): void {
    if (this.track) this.track = new OBoneTrack(this.track.anim, this.track.loop);
    else if (this.stateMachine) this.useStateMachine(this.stateMachine.data.id);
    this.update(0);
  }

  /**
   * 推進時間並算出姿勢
   * @param dt 經過的秒數（暫停時不推進，但仍會算姿勢）
   */
  update(dt: number): void {
    if (this.disposed) return;
    const step = this.paused ? 0 : Math.max(0, dt) * this.speed;
    const sk = this.skeleton;
    let fired: OBoneFiredEvent[] = [];
    if (this.stateMachine) fired = this.stateMachine.update(step);
    else if (this.track && step > 0) {
      this.track.advance(step);
      const evs: { time: number; index: number }[] = [];
      this.track.events(evs);
      const anim = this.track.anim;
      for (const e of evs) {
        const ae = anim.events[e.index];
        const data = this.doc.events.find((d) => d.id === ae.event || d.name === ae.event);
        fired.push({
          name: data?.name ?? ae.event,
          id: data?.id ?? ae.event,
          animation: anim.name,
          time: ae.time,
          int: ae.int ?? data?.int ?? 0,
          float: ae.float ?? data?.float ?? 0,
          string: ae.string ?? data?.string ?? '',
          audio: data?.audio ?? null,
        });
      }
    }
    sk.reset();
    if (this.stateMachine) this.stateMachine.apply();
    else if (this.track) sk.applyAnimation(this.track.anim, this.track.sampleTime, 1);
    sk.update();
    for (const e of fired) {
      if (e.audio) this.audio.play(e.audio);
      for (const fn of this.onEvent) fn(e);
    }
  }

  // ───────── 座標 ─────────

  /** 舞台放進 width × height 的方式 */
  private viewFit(width: number, height: number): ViewFit {
    const { width: sw, height: sh } = this.doc;
    let sx = width / sw;
    let sy = height / sh;
    if (this.fit === 'contain') sx = sy = Math.min(sx, sy);
    else if (this.fit === 'cover') sx = sy = Math.max(sx, sy);
    else if (this.fit === 'none') sx = sy = 1;
    return { sx, sy, ox: (width - sw * sx) / 2, oy: (height - sh * sy) / 2 };
  }

  /**
   * 畫面上的點（在 width × height 的範圍裡）→ 骨架的世界座標
   * @param x 範圍裡的 X（像素）
   * @param y 範圍裡的 Y（像素，向下）
   * @param width 範圍寬
   * @param height 範圍高
   */
  viewToWorld(x: number, y: number, width: number, height: number): { x: number; y: number } {
    const f = this.viewFit(width, height);
    const stageX = (x - f.ox) / f.sx;
    const stageY = (y - f.oy) / f.sy;
    return { x: stageX - this.doc.originX, y: this.doc.originY - stageY };
  }

  /**
   * 指標事件（座標同 viewToWorld）：觸發狀態機的點擊監聽。回傳有沒有點到監聽的範圍
   * @param type down、up、click
   * @param x 範圍裡的 X
   * @param y 範圍裡的 Y
   * @param width 範圍寬
   * @param height 範圍高
   */
  pointer(type: 'down' | 'up' | 'click', x: number, y: number, width: number, height: number): boolean {
    if (!this.stateMachine) return false;
    const w = this.viewToWorld(x, y, width, height);
    return this.stateMachine.pointer(type, w.x, w.y);
  }

  /**
   * 這一點有沒有可以點的東西（游標用）
   * @param x 範圍裡的 X
   * @param y 範圍裡的 Y
   * @param width 範圍寬
   * @param height 範圍高
   */
  hitsListener(x: number, y: number, width: number, height: number): boolean {
    if (!this.stateMachine) return false;
    const w = this.viewToWorld(x, y, width, height);
    return this.stateMachine.hitsListener(w.x, w.y);
  }

  // ───────── 繪製 ─────────

  private grow(vertexFloats: number, indexCount: number): void {
    if (vertexFloats > this.vertices.length) {
      const v = new Float32Array(Math.max(vertexFloats, this.vertices.length * 2));
      v.set(this.vertices);
      this.vertices = v;
    }
    if (indexCount > this.indices.length) {
      const i = new Uint32Array(Math.max(indexCount, this.indices.length * 2));
      i.set(this.indices);
      this.indices = i;
    }
  }

  /**
   * 畫目前的姿勢
   * @param width 畫布寬（實體像素）
   * @param height 畫布高（實體像素）
   */
  render(width: number, height: number): void {
    if (this.disposed) return;
    const f = this.viewFit(width, height);
    this.buildFrame(f.sx);
    // 世界 → 畫布像素（畫在畫布左上角 width × height）→ 整張畫布的裁切座標
    const canvasSize = this.renderer.prepare(width, height);
    const cw = canvasSize.width;
    const ch = canvasSize.height;
    this.lastWidth = Math.min(cw, Math.max(1, Math.round(width)));
    this.lastHeight = Math.min(ch, Math.max(1, Math.round(height)));
    const { originX, originY } = this.doc;
    this.drawList.renderTo(this.renderer, {
      scaleX: (2 * f.sx) / cw,
      scaleY: (2 * f.sy) / ch,
      offsetX: ((f.ox + originX * f.sx) / cw) * 2 - 1,
      offsetY: 1 - ((f.oy + originY * f.sy) / ch) * 2,
    });
  }

  /**
   * 舞台放進畫面上一塊範圍時，骨架的世界原點在哪裡、放大多少（Y 向下的像素座標；scaleY 是負的，世界的 Y 向上）。
   * 疊在畫面上的圖層（OpenBonePlugin）用它擺放網格
   * @param x 範圍的左邊
   * @param y 範圍的上邊
   * @param width 範圍寬
   * @param height 範圍高
   */
  placement(
    x: number,
    y: number,
    width: number,
    height: number,
  ): { x: number; y: number; scaleX: number; scaleY: number } {
    const f = this.viewFit(width, height);
    return {
      x: x + f.ox + this.doc.originX * f.sx,
      y: y + f.oy + this.doc.originY * f.sy,
      scaleX: f.sx,
      scaleY: -f.sy,
    };
  }

  /** 繪製用的網格（世界座標；疊在畫面上的圖層用，要先呼叫 buildFrame） */
  get mesh(): Mesh {
    return this.drawList.mesh;
  }

  /**
   * 把目前的姿勢做成三角形（render 會自動呼叫；疊在畫面上的圖層自己呼叫，再擺放 mesh）
   * @param pixelsPerUnit 世界的 1 單位是幾個像素（骨頭、點擊範圍的線寬用）
   */
  buildFrame(pixelsPerUnit: number): void {
    if (this.disposed) return;
    const sk = this.skeleton;
    this.updateSkin();
    // 顯示骨頭、點擊範圍（開發用）：每幀在 CPU 上組三角形；平常用 GPU 蒙皮，頂點只在附件、繪製順序改變時重建
    const overlays = this.showBones || (this.showHitAreas && !!this.stateMachine);
    if (!overlays && !this.structureChanged()) {
      this.drawList.setSkin(this.boneData, this.slotData);
      return;
    }
    const batches: OBoneBatch[] = [];
    let vf = 0; // 已用的 float 數
    let ic = 0; // 已用的索引數
    const slotIndex = new Map(sk.slots.map((s, i) => [s, i + 1] as const));
    const batch = (texture: number, blend: OBoneBlend, count: number) => {
      const last = batches[batches.length - 1];
      if (last && last.texture === texture && last.blend === blend) last.count += count;
      else batches.push({ texture, blend, start: ic, count });
    };
    /** 世界座標的東西（背景、骨頭、點擊範圍）：骨頭 0（單位變換）、插槽 0（白色） */
    const push = (
      texture: number,
      blend: OBoneBlend,
      positions: ArrayLike<number>,
      uvs: ArrayLike<number> | null,
      img: ImageRef | null,
      triangles: ArrayLike<number>,
      color: readonly number[],
    ): void => {
      const n = positions.length / 2;
      this.grow(vf + n * FLOATS_PER_VERTEX, ic + triangles.length);
      const base = vf / FLOATS_PER_VERTEX;
      const v = this.vertices;
      v.fill(0, vf, vf + n * FLOATS_PER_VERTEX);
      for (let i = 0; i < n; i++) {
        const o = vf + i * FLOATS_PER_VERTEX;
        v[o + VERTEX.x] = positions[i * 2];
        v[o + VERTEX.y] = positions[i * 2 + 1];
        v[o + VERTEX.weights] = 1;
        v[o + VERTEX.uv] = uvs && img ? img.u0 + uvs[i * 2] * img.du : 0.5;
        v[o + VERTEX.uv + 1] = uvs && img ? img.v0 + uvs[i * 2 + 1] * img.dv : 0.5;
        v.set(color.slice(0, 4), o + VERTEX.color);
      }
      for (let i = 0; i < triangles.length; i++) this.indices[ic + i] = base + triangles[i];
      batch(texture, blend, triangles.length);
      vf += n * FLOATS_PER_VERTEX;
      ic += triangles.length;
    };
    /** 附件：骨頭空間的座標，GPU 依骨頭的變換算出位置 */
    const pushSkin = (slot: OBoneSlot, skin: SlotSkin, img: ImageRef, blend: OBoneBlend): void => {
      const n = skin.uvs.length / 2;
      this.grow(vf + n * FLOATS_PER_VERTEX, ic + skin.triangles.length);
      const base = vf / FLOATS_PER_VERTEX;
      const v = this.vertices;
      const s = slotIndex.get(slot) ?? 0;
      for (let i = 0; i < n; i++) {
        const o = vf + i * FLOATS_PER_VERTEX;
        for (let k = 0; k < 4; k++) {
          // 骨頭 0 是單位變換：骨架的骨頭從 1 開始
          v[o + VERTEX.bones + k] = skin.weights[i * 4 + k] > 0 ? skin.bones[i * 4 + k] + 1 : 0;
          v[o + VERTEX.x + k] = skin.x[i * 4 + k];
          v[o + VERTEX.y + k] = skin.y[i * 4 + k];
          v[o + VERTEX.weights + k] = skin.weights[i * 4 + k];
        }
        v[o + VERTEX.uv] = img.u0 + skin.uvs[i * 2] * img.du;
        v[o + VERTEX.uv + 1] = img.v0 + skin.uvs[i * 2 + 1] * img.dv;
        v.set(skin.color, o + VERTEX.color);
        v[o + VERTEX.slot] = s;
      }
      for (let i = 0; i < skin.triangles.length; i++) this.indices[ic + i] = base + skin.triangles[i];
      batch(img.texture, blend, skin.triangles.length);
      vf += n * FLOATS_PER_VERTEX;
      ic += skin.triangles.length;
    };

    // 舞台背景（不清除畫布：疊在畫面上時也一樣）
    const bg = this.background ? parseColor(this.background) : null;
    if (bg && bg[3] > 0) {
      const { width: sw, height: sh, originX, originY } = this.doc;
      const l = -originX;
      const r = sw - originX;
      const t = originY;
      const b = originY - sh;
      push(-1, 'normal', [l, b, r, b, r, t, l, t], null, null, [0, 1, 2, 0, 2, 3], bg);
    }

    for (const slot of sk.slots) {
      const skin = sk.skinOf(slot);
      if (!skin) continue;
      const img = this.images.get(skin.attachment.image);
      if (!img) continue;
      const blend = (BLENDS as readonly string[]).includes(slot.data.blend ?? '')
        ? (slot.data.blend as OBoneBlend)
        : 'normal';
      // 透明的插槽也放進去（顏色是 0，畫了沒有效果）：之後變不透明時不用重建頂點
      pushSkin(slot, skin, img, blend);
    }

    // 世界的 1 單位是幾個畫布像素（骨頭、點擊範圍的線寬用）
    const px = 1 / Math.max(1e-6, pixelsPerUnit);
    if (this.showHitAreas && this.stateMachine) {
      for (const l of this.stateMachine.data.listeners ?? []) {
        const slot = sk.findSlot(l.slot);
        if (!slot) continue;
        for (const poly of sk.hitPolygons(slot)) {
          // 半透明的面＋外框
          const tris: number[] = [];
          for (let i = 1; i + 1 < poly.length / 2; i++) tris.push(0, i, i + 1);
          push(-1, 'normal', poly, null, null, tris, [0.35, 0.75, 1, 0.18]);
          outline(poly, 1.5 * px, (p, t) => push(-1, 'normal', p, null, null, t, [0.35, 0.75, 1, 0.9]));
        }
      }
    }
    if (this.showBones) {
      for (const b of sk.bones) {
        const c = parseColor(b.data.color ?? '#9acd32');
        const len = b.data.length;
        const w = Math.max(2 * px, Math.min(len * 0.12, 6 * px));
        if (len > 0) {
          // 細長的菱形：從關節指向骨頭末端
          const pts = [0, 0, len * 0.18, w, len, 0, len * 0.18, -w];
          const world: number[] = [];
          const tmp = { x: 0, y: 0 };
          for (let i = 0; i < 8; i += 2) {
            b.localToWorld(pts[i], pts[i + 1], tmp);
            world.push(tmp.x, tmp.y);
          }
          push(-1, 'normal', world, null, null, [0, 1, 2, 0, 2, 3], [c[0], c[1], c[2], 0.85]);
        }
        // 關節：小圓點
        const r = 3 * px;
        const circle: number[] = [b.worldX, b.worldY];
        const tris: number[] = [];
        const seg = 12;
        for (let i = 0; i <= seg; i++) {
          const a = (i / seg) * Math.PI * 2;
          circle.push(b.worldX + Math.cos(a) * r, b.worldY + Math.sin(a) * r);
          if (i < seg) tris.push(0, i + 1, i + 2);
        }
        push(-1, 'normal', circle, null, null, tris, [1, 1, 1, 0.95]);
      }
    }

    this.drawList.update(this.vertices.subarray(0, vf), this.indices.subarray(0, ic), batches);
    this.drawList.setSkin(this.boneData, this.slotData);
    // 顯示骨頭、點擊範圍時下一幀一定重建
    this.structure = overlays ? [] : this.currentStructure();
  }

  /** 這一幀的骨頭變換、插槽顏色（給 GPU） */
  private updateSkin(): void {
    const sk = this.skeleton;
    if (this.boneData.length !== sk.bones.length * 6) this.boneData = new Float32Array(sk.bones.length * 6);
    sk.bones.forEach((b, i) => {
      this.boneData.set([b.a, b.b, b.c, b.d, b.worldX, b.worldY], i * 6);
    });
    const slots = sk.slots;
    if (this.slotData.length !== slots.length * 4) this.slotData = new Float32Array(slots.length * 4);
    slots.forEach((s, i) => {
      this.slotData.set(s.color, i * 4);
    });
  }

  /** 繪製順序、附件、混合模式、圖片（決定頂點緩衝的東西） */
  private currentStructure(): unknown[] {
    const out: unknown[] = [this.background];
    for (const slot of this.skeleton.slots) {
      const skin = this.skeleton.skinOf(slot);
      out.push(slot, skin, skin && this.images.get(skin.attachment.image), slot.data.blend);
    }
    return out;
  }

  private structureChanged(): boolean {
    const now = this.currentStructure();
    const prev = this.structure;
    return now.length !== prev.length || now.some((v, i) => v !== prev[i]);
  }

  /** 停止並釋放 GPU 資源 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.drawList.dispose();
    for (const b of this.bitmaps) b.close();
    this.bitmaps = [];
    // 自己的繪製器才釋放（共用的留給其他播放器）
    this.renderer.dispose();
    this.onEvent.clear();
    this.onLog.clear();
  }
}

/** 多邊形的外框（每條邊一個細長四邊形） */
function outline(
  poly: ArrayLike<number>,
  width: number,
  emit: (positions: number[], triangles: number[]) => void,
): void {
  const n = poly.length / 2;
  const pos: number[] = [];
  const tris: number[] = [];
  for (let i = 0; i < n; i++) {
    const x0 = poly[i * 2];
    const y0 = poly[i * 2 + 1];
    const x1 = poly[((i + 1) % n) * 2];
    const y1 = poly[((i + 1) % n) * 2 + 1];
    const len = Math.hypot(x1 - x0, y1 - y0) || 1;
    const nx = (-(y1 - y0) / len) * (width / 2);
    const ny = ((x1 - x0) / len) * (width / 2);
    const b = pos.length / 2;
    pos.push(x0 + nx, y0 + ny, x1 + nx, y1 + ny, x1 - nx, y1 - ny, x0 - nx, y0 - ny);
    tris.push(b, b + 1, b + 2, b, b + 2, b + 3);
  }
  emit(pos, tris);
}
