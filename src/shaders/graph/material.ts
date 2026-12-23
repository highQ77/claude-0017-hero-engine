/**
 * 材質描述 { shaderGraph: 'shaders/lava.shader.json' }：場景檔、MeshRenderer 直接用節點圖檔當材質
 * （ShaderPlugin 安裝時向繪製模組登記）。
 *
 * - 材質立刻建立（先不顯示），節點圖載入後才填入著色器並顯示
 * - 同一個網址的描述共用同一個材質（繪製模組依描述共用）
 * - 開發時在著色器編輯器存檔：開著的遊戲、3D 場景編輯器裡用到那個檔案的材質會自動更新
 */
import { Color } from 'three';
import type * as THREE from 'three';
import { MeshStandardNodeMaterial } from 'three/webgpu';
import { createLogger } from '../../core/Logger';
import type { ShaderLibrary } from '../ShaderLibrary';
import { GRAPH_UNIFORMS } from './compile';
import { loadShaderGraph } from './file';

const log = createLogger('shaders');

interface GraphMaterialState {
  library: ShaderLibrary;
  url: string;
  /** 目前填進來的材質（ShaderLibrary 建立的；換內容時釋放） */
  inner: THREE.Material | null;
  /** 改過的開放參數（沒寫的用節點圖裡的值） */
  params: Readonly<Record<string, unknown>>;
  /** 節點圖裡的值（拿掉參數時恢復） */
  defaults: Map<string, number | THREE.Color>;
  /** 第幾次載入（舊的載入晚到時不套用） */
  version: number;
}

/**
 * 節點圖材質（節點材質；載入完成前不顯示）。
 * 一律是標準材質：節點圖不受光時關掉 lights（和 unlit 一樣，顏色就是最後的顏色），受光時打開
 */
type GraphMaterial = MeshStandardNodeMaterial & {
  uniforms?: Record<string, unknown>;
  /** 換一組開放參數（沒寫的恢復成節點圖裡的值；不用重新編譯） */
  setGraphParams?(params: Readonly<Record<string, unknown>>): void;
};

const states = new WeakMap<GraphMaterial, GraphMaterialState>();
/** 網址 → 用到它的材質（存檔後重新載入） */
const byUrl = new Map<string, Set<GraphMaterial>>();

/** 網址整理成相對於 public 的寫法（shaders/lava.shader.json） */
const normalize = (url: string) => url.replace(/^\.?\//, '');

/** 把開放參數寫進 uniform；節點圖沒有這個參數、種類不對的忽略 */
function applyParams(material: GraphMaterial, st: GraphMaterialState): void {
  const uniforms = material.uniforms as Record<string, { value: unknown }> | undefined;
  if (!uniforms) return;
  for (const [name, def] of st.defaults) {
    const u = uniforms[name];
    const given = st.params[name];
    if (typeof def === 'number') u.value = typeof given === 'number' ? given : def;
    else {
      const color = u.value as THREE.Color;
      if (typeof given === 'string') color.set(given);
      else color.copy(def);
    }
  }
}

async function fill(material: GraphMaterial): Promise<void> {
  const st = states.get(material);
  if (!st) return;
  const version = ++st.version;
  try {
    const def = await loadShaderGraph(st.url);
    if (version !== st.version || !states.has(material)) return; // 已經有更新的載入，或材質已釋放
    const inner = st.library.createFromDefinition(def) as unknown as GraphMaterial;
    const lit = def.base !== 'unlit';
    // 換成節點圖的節點（uniform 節點是同一份：改 material.uniforms 一樣有效）
    material.positionNode = inner.positionNode;
    material.colorNode = inner.colorNode;
    material.emissiveNode = lit ? inner.emissiveNode : null;
    material.outputNode = inner.outputNode;
    material.lights = lit;
    material.roughness = lit ? inner.roughness : 1;
    material.metalness = lit ? inner.metalness : 0;
    material.blending = inner.blending;
    material.alphaTest = inner.alphaTest;
    material.uniforms = inner.uniforms;
    st.defaults.clear();
    for (const [name, value] of Object.entries(def.uniforms ?? {})) {
      if ((GRAPH_UNIFORMS as readonly string[]).includes(name)) continue;
      if (typeof value === 'number') st.defaults.set(name, value);
      else if (value instanceof Color) st.defaults.set(name, value.clone());
    }
    applyParams(material, st);
    material.transparent = inner.transparent;
    material.depthWrite = inner.depthWrite;
    material.side = inner.side;
    material.toneMapped = inner.toneMapped;
    material.visible = true;
    material.needsUpdate = true;
    st.inner?.dispose();
    st.inner = inner;
  } catch (error) {
    log.warn(`節點圖材質 ${st.url} 載入失敗：${(error as Error).message}`);
  }
}

/**
 * 用節點圖檔建立材質（材質描述 { shaderGraph: 網址 } 用這個；一般程式用 loadShaderGraph + shaders.createMaterial）。
 * 回傳的材質立刻可以用，節點圖載入完成前不顯示。
 * @param library 著色器庫
 * @param url 節點圖檔的網址
 * @param params 改過的開放參數（Parameter、Color Parameter 節點的名稱 → 數字、'#rrggbb'）
 */
export function shaderGraphMaterial(
  library: ShaderLibrary,
  url: string,
  params: Readonly<Record<string, unknown>> = {},
): THREE.Material {
  const path = normalize(url);
  const material: GraphMaterial = new MeshStandardNodeMaterial({ visible: false });
  material.lights = false;
  Object.assign(material, { shaderName: path });
  states.set(material, { library, url: path, inner: null, params, defaults: new Map(), version: 0 });
  material.setGraphParams = (next) => {
    const st = states.get(material);
    if (!st) return;
    st.params = next;
    applyParams(material, st);
  };
  let set = byUrl.get(path);
  if (!set) byUrl.set(path, (set = new Set()));
  set.add(material);
  material.addEventListener('dispose', () => {
    const st = states.get(material);
    st?.inner?.dispose();
    states.delete(material);
    byUrl.get(path)?.delete(material);
  });
  void fill(material);
  return material;
}

/** 重新載入用到這個節點圖檔的材質（開發時存檔後自動呼叫） */
export function reloadShaderGraphMaterials(url: string): void {
  for (const m of byUrl.get(normalize(url)) ?? []) void fill(m);
}

// Vite 開發伺服器：tools/shader-files-plugin.ts 在節點圖檔存檔時送出（打包後整段會被去掉）
if (import.meta.hot) {
  import.meta.hot.on('hero:file-changed', (data: { path: string }) => {
    if (data.path.endsWith('.shader.json')) reloadShaderGraphMaterials(data.path);
  });
}
