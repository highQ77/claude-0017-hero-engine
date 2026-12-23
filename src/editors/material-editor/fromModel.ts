/**
 * 從模型匯出材質：讀 glTF 模型裡的材質，轉成材質檔（hero-material）。
 * 模型裡的貼圖存成 PNG（交給呼叫的人寫到 public/textures/<模型名>/）。
 *
 * - 一樣的貼圖只存一次；AO、粗糙度、金屬度是同一張圖時寫成 ormMap
 * - glTF 的貼圖不上下翻轉（flipY = false），引擎載入圖片會翻轉：存檔時先翻過來，套回模型時方向才對
 */
import type * as THREE from 'three';
import {
  MATERIAL_FORMAT,
  MATERIAL_PARAMS,
  materialParamApplies,
  MATERIAL_VERSION,
  checkMaterialFile,
  cleanMaterialParams,
  type MaterialFile,
  type MaterialFileType,
} from '../../render/materialFile';

/** 模型裡的一個材質 */
export interface ModelMaterialInfo {
  /** glTF 的材質名稱（Model.materials 的鍵；沒有名稱時是空字串） */
  name: string;
  /** three.js 材質 */
  material: THREE.Material;
  /** 用到它的網格數 */
  meshes: number;
  /** 可以匯出（standard／physical） */
  supported: boolean;
}

/** 列出模型裡的材質（依第一次出現的順序；同名的不同材質只取第一個） */
export function collectMaterials(root: THREE.Object3D): ModelMaterialInfo[] {
  const out = new Map<string, ModelMaterialInfo>();
  root.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const name = m.name ?? '';
      const info = out.get(name);
      if (info) {
        if (info.material === m) info.meshes++;
        continue;
      }
      const std = m as THREE.MeshStandardMaterial;
      out.set(name, { name, material: m, meshes: 1, supported: std.isMeshStandardMaterial === true });
    }
  });
  return [...out.values()];
}

/** 名稱 → 檔名可以用的字（英數字、-、_） */
export function safeName(name: string, fallback = 'material'): string {
  const s = name
    .normalize('NFKD')
    .replace(/[^\w-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/-{2,}/g, '-')
    .toLowerCase();
  return s || fallback;
}

/** 貼圖存成 PNG：回傳 public 裡的路徑 */
export type SaveImage = (fileName: string, png: Uint8Array) => Promise<string>;

/** 匯出時共用的貼圖表（同一張圖只存一次） */
export class TextureExport {
  private readonly saved = new Map<unknown, Promise<string | null>>();
  private readonly used = new Set<string>();
  /** 存不起來的貼圖（例如 KTX2 壓縮貼圖） */
  readonly skipped: string[] = [];

  /**
   * @param save 寫檔
   */
  constructor(private readonly save: SaveImage) {}

  /**
   * 存一張貼圖
   * @param texture 貼圖
   * @param hint 檔名的提示（材質名稱-槽）
   */
  get(texture: THREE.Texture, hint: string): Promise<string | null> {
    const key = texture.source ?? texture.image;
    let p = this.saved.get(key);
    if (!p) {
      p = this.write(texture, hint);
      this.saved.set(key, p);
    }
    return p;
  }

  private async write(texture: THREE.Texture, hint: string): Promise<string | null> {
    const image = texture.image as CanvasImageSource & { width?: number; height?: number };
    const w = image?.width ?? 0;
    const h = image?.height ?? 0;
    if (!w || !h || typeof document === 'undefined') {
      this.skipped.push(hint);
      return null;
    }
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d');
    if (!ctx) return null;
    // glTF 的貼圖 flipY = false；引擎載入圖片時 flipY = true：先上下翻轉
    if (!texture.flipY) {
      ctx.translate(0, h);
      ctx.scale(1, -1);
    }
    try {
      ctx.drawImage(image, 0, 0);
    } catch {
      this.skipped.push(hint);
      return null;
    }
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob(r, 'image/png'));
    if (!blob) return null;
    let base = safeName(texture.name || hint, 'texture');
    for (let i = 2; this.used.has(base); i++) base = `${safeName(texture.name || hint, 'texture')}-${i}`;
    this.used.add(base);
    return this.save(`${base}.png`, new Uint8Array(await blob.arrayBuffer()));
  }
}

const SIDE: Record<number, string> = { 0: 'front', 1: 'back', 2: 'double' };
const hex = (c: THREE.Color) => `#${c.getHexString()}`;

/** 有用到 physical 才有的功能 */
function usesPhysical(m: THREE.MeshPhysicalMaterial): boolean {
  if (!m.isMeshPhysicalMaterial) return false;
  return (
    m.clearcoat > 0 ||
    m.transmission > 0 ||
    m.sheen > 0 ||
    m.iridescence > 0 ||
    m.anisotropy > 0 ||
    m.dispersion > 0 ||
    m.specularIntensity !== 1 ||
    m.specularColor.getHex() !== 0xffffff ||
    Math.abs(m.ior - 1.5) > 1e-3
  );
}

/**
 * three.js 材質 → 材質檔
 * @param m 模型裡的材質（MeshStandardMaterial／MeshPhysicalMaterial）
 * @param textures 貼圖存檔
 */
export async function exportMaterial(m: THREE.Material, textures: TextureExport): Promise<MaterialFile> {
  const std = m as THREE.MeshPhysicalMaterial;
  if (!std.isMeshStandardMaterial) throw new Error(`「${m.name}」是 ${m.type}，只能匯出 standard／physical 材質`);
  const type: MaterialFileType = usesPhysical(std) ? 'physical' : 'standard';
  const src = std as unknown as Record<string, unknown>;
  const params: Record<string, unknown> = {};
  const prefix = safeName(m.name);
  for (const info of MATERIAL_PARAMS) {
    if (!materialParamApplies(type, info)) continue;
    const v = src[info.key];
    if (info.kind === 'texture') {
      if (v && (v as THREE.Texture).isTexture) {
        const url = await textures.get(v as THREE.Texture, `${prefix}-${info.key.replace(/Map$/, '')}`);
        if (url) params[info.key] = url;
      }
    } else if (info.kind === 'color') {
      if (v && (v as THREE.Color).isColor) params[info.key] = hex(v as THREE.Color);
    } else if (info.kind === 'number') {
      if (typeof v === 'number' && Number.isFinite(v)) params[info.key] = Math.round(v * 1e4) / 1e4;
    } else if (info.kind === 'bool') {
      if (typeof v === 'boolean') params[info.key] = v;
    } else if (info.kind === 'scale2') {
      const s = v as THREE.Vector2 | undefined;
      if (s?.isVector2) params[info.key] = s.x === s.y ? s.x : [s.x, s.y];
    } else if (info.key === 'side') params.side = SIDE[std.side] ?? 'front';
    else if (info.key === 'iridescenceThicknessRange' && Array.isArray(v)) params[info.key] = [...v];
  }
  // 粗糙度、金屬度、AO 是同一張圖（glTF 常見）：寫成 ormMap
  const orm = params.metalnessMap;
  if (orm && params.roughnessMap === orm) {
    params.ormMap = orm;
    delete params.metalnessMap;
    delete params.roughnessMap;
    if (params.aoMap === orm) delete params.aoMap;
  }
  // 貼圖的重複、位移、旋轉（KHR_texture_transform）：用主要貼圖的
  const main = std.map ?? std.normalMap ?? std.roughnessMap;
  if (main) {
    if (main.repeat.x !== 1 || main.repeat.y !== 1) params.repeat = [main.repeat.x, main.repeat.y];
    if (main.offset.x !== 0 || main.offset.y !== 0) params.offset = [main.offset.x, main.offset.y];
    if (main.rotation) params.rotation = main.rotation;
  }
  if (std.transparent === false) delete params.depthWrite;
  if (params.attenuationDistance === Number.POSITIVE_INFINITY) delete params.attenuationDistance;
  const file: MaterialFile = {
    format: MATERIAL_FORMAT,
    version: MATERIAL_VERSION,
    type,
    params: cleanMaterialParams(type, params),
  };
  const problems = checkMaterialFile(file);
  if (problems.length) throw new Error(`「${m.name}」轉換後的格式不對：${problems.join('；')}`);
  return file;
}
