/**
 * OpenBone 的繪製器：用 three.js 的 WebGPURenderer 畫骨架的三角形（區域附件、網格）。
 * 瀏覽器支援 WebGPU 時用 WebGPU，不支援時（例如舊版 Safari）WebGPURenderer 自動改用 WebGL2，兩邊畫出來一樣。
 *
 * - 預設所有播放器共用一個繪製器（OBoneRenderer.shared）：輪流畫在同一張畫布的左上角，
 *   畫完馬上 drawImage 到介面的 2D 畫布（UIOpenBone 就是這樣用）。整個網頁只多一個 GPU context
 * - 播放器也可以有自己的畫布（OBonePlayerOptions.canvas）：畫布的大小就是畫出來的大小，直接放在網頁上
 * - 顏色照 three.js 的色彩管理：貼圖、頂點顏色是 sRGB，著色器裡轉成線性，輸出時再轉回 sRGB
 *   （畫在自己的畫布、引擎的疊加圖層、3D 場景的背景都一樣準確）；著色器輸出預乘 alpha 的顏色
 * - 依「貼圖 + 混合模式」分批：一個網格、每批一個群組（材質），維持插槽的繪製順序
 */
import {
  type Blending,
  type BlendingDstFactor,
  type BlendingSrcFactor,
  BufferAttribute,
  BufferGeometry,
  CanvasTexture,
  Color,
  CustomBlending,
  DoubleSide,
  DstColorFactor,
  DynamicDrawUsage,
  InterleavedBuffer,
  InterleavedBufferAttribute,
  LinearFilter,
  LinearMipmapLinearFilter,
  Mesh,
  MeshBasicNodeMaterial,
  NoColorSpace,
  NoToneMapping,
  OneFactor,
  OneMinusSrcAlphaFactor,
  OneMinusSrcColorFactor,
  OrthographicCamera,
  SRGBColorSpace,
  Scene,
  Texture,
  Vector2,
  WebGPURenderer,
} from 'three/webgpu';
import { tsl } from '../render/tsl';

/** 混合模式 */
export type OBoneBlend = 'normal' | 'additive' | 'multiply' | 'screen';

/** 實際使用的繪圖 API */
export type OBoneBackend = 'webgpu' | 'webgl2';

/** 一批三角形 */
export interface OBoneBatch {
  /** 貼圖編號（setTextures 的順序）；-1 是純白（畫骨頭、純色） */
  texture: number;
  /** 混合模式 */
  blend: OBoneBlend;
  /** 在索引緩衝的起點 */
  start: number;
  /** 索引的個數 */
  count: number;
}

/** 世界座標 → 裁切座標（-1~1）：clip = world × scale + offset */
export interface OBoneView {
  /** X 的倍率 */
  scaleX: number;
  /** Y 的倍率 */
  scaleY: number;
  /** X 的位移 */
  offsetX: number;
  /** Y 的位移 */
  offsetY: number;
}

/** 頂點：位置 3（z 是 0）+ UV 2 + 顏色 4（未預乘）= 9 個 float */
export const FLOATS_PER_VERTEX = 9;

/** 共用畫布的最大邊長（實體像素） */
const MAX_SHARED_SIZE = 4096;

/** 每種混合模式的係數（顏色是預乘 alpha 的） */
const BLEND_FACTORS: Record<OBoneBlend, [BlendingSrcFactor, BlendingDstFactor]> = {
  normal: [OneFactor, OneMinusSrcAlphaFactor],
  additive: [OneFactor, OneFactor],
  multiply: [DstColorFactor, OneMinusSrcAlphaFactor],
  screen: [OneFactor, OneMinusSrcColorFactor],
};

/**
 * 這個瀏覽器有沒有 WebGPU 的 API（沒有時 OpenBone 用 WebGL2 繪製）。
 * 有 API 不保證有可用的顯示卡（那時一樣改用 WebGL2）：實際用哪一個看 player.backend 或 OBoneRenderer 的 backend
 */
export function hasWebGPU(): boolean {
  return typeof navigator !== 'undefined' && !!(navigator as { gpu?: unknown }).gpu;
}

/** 繪製器：一個 WebGPURenderer（WebGPU；不支援時 WebGL2）與它的畫布 */
export class OBoneRenderer {
  /**
   * 共用繪製器強制用 WebGL2（即使瀏覽器支援 WebGPU；相容性、測試用）。
   * 在第一個播放器建立前設定；之後才改要呼叫 OBoneRenderer.resetShared()，新的播放器才會用新的設定
   */
  static forceWebGL = false;
  private static sharedPromise: Promise<OBoneRenderer> | null = null;

  /** three.js 的繪製器 */
  readonly renderer: WebGPURenderer;
  /** 繪製的畫布 */
  readonly canvas: HTMLCanvasElement | OffscreenCanvas;
  /** 共用的繪製器：畫在畫布左上角的一塊，畫布只會變大 */
  readonly isShared: boolean;
  private readonly size = new Vector2();
  private disposed = false;

  private constructor(renderer: WebGPURenderer, canvas: HTMLCanvasElement | OffscreenCanvas, isShared: boolean) {
    this.renderer = renderer;
    this.canvas = canvas;
    this.isShared = isShared;
  }

  /**
   * 建立繪製器（WebGPU；不支援時 WebGL2）
   * @param canvas 畫在這張畫布上（沒給時建立一張不在網頁上的畫布，當成共用的繪製器）
   * @param forceWebGL 強制用 WebGL2
   * @returns 初始化完成的繪製器
   */
  static async create(canvas?: HTMLCanvasElement | OffscreenCanvas, forceWebGL = false): Promise<OBoneRenderer> {
    const isShared = !canvas;
    const el =
      canvas ?? (typeof document !== 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(1, 1));
    const renderer = new WebGPURenderer({
      canvas: el as HTMLCanvasElement,
      antialias: true,
      // 透明背景（畫布是預乘 alpha，和著色器的輸出一致）
      alpha: true,
      forceWebGL,
    });
    // 輸出 sRGB（three.js 預設）、不做色調映射
    renderer.toneMapping = NoToneMapping;
    renderer.setPixelRatio(1);
    await renderer.init();
    return new OBoneRenderer(renderer, el, isShared);
  }

  /** 所有播放器共用的繪製器（第一次呼叫時建立） */
  static shared(): Promise<OBoneRenderer> {
    if (!OBoneRenderer.sharedPromise) {
      const p = OBoneRenderer.create(undefined, OBoneRenderer.forceWebGL);
      OBoneRenderer.sharedPromise = p;
      p.catch(() => {
        if (OBoneRenderer.sharedPromise === p) OBoneRenderer.sharedPromise = null;
      });
    }
    return OBoneRenderer.sharedPromise;
  }

  /** 之後的播放器建立新的共用繪製器（改了 forceWebGL 時用；已經在播的播放器繼續用舊的） */
  static resetShared(): void {
    OBoneRenderer.sharedPromise = null;
  }

  /** 實際使用的繪圖 API */
  get backend(): OBoneBackend {
    return (this.renderer.backend as { isWebGPUBackend?: boolean }).isWebGPUBackend ? 'webgpu' : 'webgl2';
  }

  /**
   * 準備畫一塊 width × height 的畫面，回傳畫布的大小（共用時可能比要畫的大：畫在左上角）
   * @param width 要畫的寬（實體像素）
   * @param height 要畫的高
   */
  prepare(width: number, height: number): { width: number; height: number } {
    const w = Math.max(1, Math.round(width));
    const h = Math.max(1, Math.round(height));
    const size = this.renderer.getSize(this.size);
    let cw = size.x;
    let ch = size.y;
    if (this.isShared) {
      // 共用：只會變大（每個播放器大小不同，每次都改大小會一直重新配置畫布）
      if (cw < w || ch < h) {
        cw = Math.min(MAX_SHARED_SIZE, Math.max(cw, w));
        ch = Math.min(MAX_SHARED_SIZE, Math.max(ch, h));
        this.renderer.setSize(cw, ch, false);
      }
    } else if (cw !== w || ch !== h) {
      cw = w;
      ch = h;
      this.renderer.setSize(cw, ch, false);
    }
    return { width: cw, height: ch };
  }

  /** 釋放（共用的繪製器不會釋放） */
  dispose(): void {
    if (this.disposed || this.isShared) return;
    this.disposed = true;
    this.renderer.dispose();
  }
}

/** 一個播放器的繪製資料：場景、攝影機、網格、貼圖、材質 */
export class OBoneDrawList {
  private readonly scene = new Scene();
  private readonly camera = new OrthographicCamera(-1, 1, 1, -1, -10, 10);
  private readonly _mesh: Mesh;
  private geometry = new BufferGeometry();
  private interleaved: InterleavedBuffer | null = null;
  private index: BufferAttribute | null = null;
  private textures: Texture[] = [];
  private readonly white: Texture;
  /** 「貼圖:混合模式」→ 材質 */
  private readonly materials = new Map<string, MeshBasicNodeMaterial>();
  private readonly materialList: MeshBasicNodeMaterial[] = [];
  private readonly clearColor = new Color();
  private disposed = false;

  constructor() {
    const px = typeof document !== 'undefined' ? document.createElement('canvas') : new OffscreenCanvas(1, 1);
    px.width = 1;
    px.height = 1;
    const ctx = px.getContext('2d') as CanvasRenderingContext2D | null;
    if (ctx) {
      ctx.fillStyle = '#fff';
      ctx.fillRect(0, 0, 1, 1);
    }
    this.white = new CanvasTexture(px as HTMLCanvasElement);
    this.white.colorSpace = NoColorSpace;
    this._mesh = new Mesh(this.geometry, this.materialList);
    this._mesh.frustumCulled = false;
    this.scene.add(this._mesh);
  }

  /**
   * 設定貼圖（圖集頁、獨立圖片）；圖片要保留到播放器釋放（第一次繪製時才上傳）
   * @param images 圖片；順序就是 OBoneBatch.texture 的編號
   */
  setTextures(images: (ImageBitmap | HTMLImageElement | HTMLCanvasElement | OffscreenCanvas)[]): void {
    for (const t of this.textures) t.dispose();
    for (const m of this.materials.values()) m.dispose();
    this.materials.clear();
    this.textures = images.map((img) => {
      const t = new Texture(img as HTMLImageElement);
      // 圖片的第一列在上面，UV 的 V 也是向下：不翻轉
      t.flipY = false;
      t.colorSpace = SRGBColorSpace;
      t.premultiplyAlpha = false;
      t.generateMipmaps = true;
      t.minFilter = LinearMipmapLinearFilter;
      t.magFilter = LinearFilter;
      t.needsUpdate = true;
      return t;
    });
  }

  private material(texture: number, blend: OBoneBlend): MeshBasicNodeMaterial {
    const key = `${texture}:${blend}`;
    let m = this.materials.get(key);
    if (m) return m;
    // 頂點顏色是 sRGB 值：轉成線性再乘上貼圖（貼圖讀取時已經轉成線性）
    const { attribute, sRGBTransferEOTF, texture: textureNode, vec4 } = tsl;
    const color = attribute('obColor', 'vec4');
    const rgba = textureNode(this.textures[texture] ?? this.white).mul(vec4(sRGBTransferEOTF(color.rgb), color.a));
    // 兩面都畫：網格、翻轉（scaleX 為負）的附件的三角形方向不一定
    m = new MeshBasicNodeMaterial({ transparent: true, depthTest: false, depthWrite: false, side: DoubleSide });
    m.toneMapped = false;
    // 輸出預乘 alpha 的顏色（貼圖本身是一般的 alpha）
    m.colorNode = vec4(rgba.rgb.mul(rgba.a), rgba.a);
    const [src, dst] = BLEND_FACTORS[blend];
    m.blending = CustomBlending as Blending;
    m.blendSrc = src;
    m.blendDst = dst;
    m.blendSrcAlpha = OneFactor;
    m.blendDstAlpha = OneMinusSrcAlphaFactor;
    this.materials.set(key, m);
    return m;
  }

  /** 頂點、索引緩衝的容量不夠時重建網格 */
  private ensureCapacity(vertexFloats: number, indexCount: number): void {
    const vCap = this.interleaved?.array.length ?? 0;
    const iCap = this.index?.array.length ?? 0;
    if (vertexFloats <= vCap && indexCount <= iCap) return;
    const grow = (need: number, cap: number) => {
      let n = Math.max(1024, cap);
      while (n < need) n *= 2;
      return n;
    };
    this.geometry.dispose();
    const geometry = new BufferGeometry();
    // 頂點數要是 FLOATS_PER_VERTEX 的整數倍
    const floats = Math.ceil(grow(vertexFloats, vCap) / FLOATS_PER_VERTEX) * FLOATS_PER_VERTEX;
    const buffer = new InterleavedBuffer(new Float32Array(floats), FLOATS_PER_VERTEX);
    buffer.setUsage(DynamicDrawUsage);
    geometry.setAttribute('position', new InterleavedBufferAttribute(buffer, 3, 0));
    geometry.setAttribute('uv', new InterleavedBufferAttribute(buffer, 2, 3));
    geometry.setAttribute('obColor', new InterleavedBufferAttribute(buffer, 4, 5));
    const index = new BufferAttribute(new Uint32Array(grow(indexCount, iCap)), 1);
    index.setUsage(DynamicDrawUsage);
    geometry.setIndex(index);
    this.geometry = geometry;
    this.interleaved = buffer;
    this.index = index;
    this._mesh.geometry = geometry;
  }

  /**
   * 網格（世界座標，Y 向上）。疊在畫面上的圖層（OpenBonePlugin）把它移到自己的場景、設定位置與縮放；
   * renderTo 會把它放回來
   */
  get mesh(): Mesh {
    return this._mesh;
  }

  /**
   * 換成這一幀的三角形
   * @param vertices 頂點（每個 FLOATS_PER_VERTEX 個 float）
   * @param indices 索引
   * @param batches 分批
   */
  update(vertices: Float32Array, indices: Uint32Array, batches: OBoneBatch[]): void {
    if (this.disposed) return;
    this.ensureCapacity(Math.max(1, vertices.length), Math.max(1, indices.length));
    const buffer = this.interleaved!;
    (buffer.array as Float32Array).set(vertices);
    buffer.needsUpdate = true;
    (this.index!.array as Uint32Array).set(indices);
    this.index!.needsUpdate = true;
    // 每批一個群組（材質），依序繪製
    const geometry = this.geometry;
    geometry.clearGroups();
    this.materialList.length = 0;
    const indexOf = new Map<MeshBasicNodeMaterial, number>();
    for (const b of batches) {
      if (!b.count) continue;
      const m = this.material(b.texture, b.blend);
      let i = indexOf.get(m);
      if (i === undefined) {
        i = this.materialList.length;
        this.materialList.push(m);
        indexOf.set(m, i);
      }
      geometry.addGroup(b.start, b.count, i);
    }
    this._mesh.visible = this.materialList.length > 0;
  }

  /**
   * 用繪製器畫出來（畫布清成透明）
   * @param target 繪製器
   * @param view 世界座標 → 整張畫布的裁切座標
   */
  renderTo(target: OBoneRenderer, view: OBoneView): void {
    if (this.disposed) return;
    const mesh = this._mesh;
    if (mesh.parent !== this.scene) {
      this.scene.add(mesh);
      mesh.position.set(0, 0, 0);
      mesh.scale.set(1, 1, 1);
      mesh.renderOrder = 0;
      mesh.updateMatrix();
    }
    // 裁切座標 = world × scale + offset → 正交攝影機的範圍
    const cam = this.camera;
    cam.left = (-1 - view.offsetX) / view.scaleX;
    cam.right = (1 - view.offsetX) / view.scaleX;
    cam.bottom = (-1 - view.offsetY) / view.scaleY;
    cam.top = (1 - view.offsetY) / view.scaleY;
    cam.updateProjectionMatrix();
    const r = target.renderer;
    r.setClearColor(this.clearColor, 0);
    r.render(this.scene, cam);
  }

  /** 釋放貼圖、材質、網格 */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    for (const t of this.textures) t.dispose();
    this.white.dispose();
    for (const m of this.materials.values()) m.dispose();
    this.geometry.dispose();
    this._mesh.removeFromParent();
  }
}
