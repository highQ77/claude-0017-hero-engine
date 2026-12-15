/**
 * 地形編輯器顯示 3D 場景編輯器的物件（唯讀的參考）：
 * 找出用到這塊地形的場景（<Terrain src="..."/>），把場景裡有模型（Model 元件）的實體換到地形的區域座標。
 * 反過來，3D 場景編輯器裝了 TerrainPlugin，地形上的物件（props）在那邊本來就看得到。
 */
import * as THREE from 'three';
import { type SceneFileData, type SceneFileEntity, parseSceneFile } from '../../scene/SceneFile';
import { normalizeTerrainUrl } from '../../terrain/terrainFile';

/** 場景裡的一個模型（地形的區域座標） */
export interface SceneModelRef {
  /** 實體的 id */
  id: string;
  /** 實體的名稱（沒有時 id） */
  name: string;
  /** 模型的網址（相對 public） */
  url: string;
  /** 地形的區域座標裡的矩陣 */
  matrix: THREE.Matrix4;
}

/** 場景檔裡的 Transform（位置、旋轉（度，XYZ）、縮放）→ 矩陣 */
function transformMatrix(t: unknown): THREE.Matrix4 {
  const o = (t ?? {}) as { position?: number[]; rotation?: number[]; scale?: number[] | number };
  const p = o.position ?? [0, 0, 0];
  const r = o.rotation ?? [0, 0, 0];
  const s = typeof o.scale === 'number' ? [o.scale, o.scale, o.scale] : (o.scale ?? [1, 1, 1]);
  const d = Math.PI / 180;
  return new THREE.Matrix4().compose(
    new THREE.Vector3(p[0] ?? 0, p[1] ?? 0, p[2] ?? 0),
    new THREE.Quaternion().setFromEuler(new THREE.Euler((r[0] ?? 0) * d, (r[1] ?? 0) * d, (r[2] ?? 0) * d, 'XYZ')),
    new THREE.Vector3(s[0] ?? 1, s[1] ?? 1, s[2] ?? 1),
  );
}

/** 實體在場景裡的矩陣（父節點的一路乘上去） */
function worldMatrix(e: SceneFileEntity, byId: Map<string, SceneFileEntity>): THREE.Matrix4 {
  const m = transformMatrix(e.components?.Transform);
  const seen = new Set([e.id]);
  let parent = e.parent ? byId.get(e.parent) : undefined;
  while (parent && !seen.has(parent.id)) {
    seen.add(parent.id);
    m.premultiply(transformMatrix(parent.components?.Transform));
    parent = parent.parent ? byId.get(parent.parent) : undefined;
  }
  return m;
}

/** 用到這塊地形的實體（Terrain 元件的 src 是這個網址）；沒有時 null */
export function terrainEntityIn(data: SceneFileData, terrainUrl: string): SceneFileEntity | null {
  const want = normalizeTerrainUrl(terrainUrl);
  return (
    data.entities.find((e) => {
      const src = (e.components?.Terrain as { src?: string } | undefined)?.src;
      return typeof src === 'string' && normalizeTerrainUrl(src) === want;
    }) ?? null
  );
}

/**
 * 場景裡有模型的實體（地形的區域座標；地形本身、預製物件的實例不算）
 * @param data 場景
 * @param terrain 地形的實體（terrainEntityIn）
 */
export function sceneModels(data: SceneFileData, terrain: SceneFileEntity): SceneModelRef[] {
  const byId = new Map(data.entities.map((e) => [e.id, e]));
  const toLocal = worldMatrix(terrain, byId).invert();
  const out: SceneModelRef[] = [];
  for (const e of data.entities) {
    if (e === terrain) continue;
    const url = (e.components?.Model as { url?: string } | undefined)?.url;
    if (typeof url !== 'string' || !url) continue;
    out.push({
      id: e.id,
      name: e.name ?? e.id,
      url: url.replace(/^\/+/, ''),
      matrix: worldMatrix(e, byId).premultiply(toLocal),
    });
  }
  return out;
}

/**
 * 專案裡用到這塊地形的場景（public/scenes 裡的每一個檔案都讀一次）
 * @param terrainUrl 地形檔案的網址（terrain/island.terrain.json）
 */
export async function scenesUsing(terrainUrl: string): Promise<{ name: string; models: SceneModelRef[] }[]> {
  const res = await fetch('/__scenes/files', { cache: 'no-store' });
  if (!res.ok) return [];
  const list = (await res.json()) as { name: string }[];
  const out: { name: string; models: SceneModelRef[] }[] = [];
  for (const f of list) {
    try {
      const r = await fetch(`/__scenes/files/${encodeURIComponent(f.name)}`, { cache: 'no-store' });
      if (!r.ok) continue;
      const data = parseSceneFile(await r.text());
      const terrain = terrainEntityIn(data, terrainUrl);
      if (terrain) out.push({ name: f.name, models: sceneModels(data, terrain) });
    } catch {
      // 讀不到、格式不對的場景：略過
    }
  }
  return out;
}

/** 元素的內容範圍（開始標籤之後、結束標籤之前） */
interface ElementBody {
  xml: string;
  start: number;
  end: number;
}

/**
 * 在 [lo, hi) 的範圍裡找 <name>（只找這一層的）；沒有時加在範圍的最後，自己結束的 <name .../> 改成有內容的
 * @param indent 這個元素的縮排
 */
function ensureElement(xml: string, lo: number, hi: number, name: string, indent: string): ElementBody {
  const re = new RegExp(`<${name}\\b[^>]*?(/?)>`, 'g');
  re.lastIndex = lo;
  const m = re.exec(xml);
  if (!m || m.index >= hi) {
    // 加在範圍的最後（去掉結尾的空白，下一行接回原本的縮排）
    let at = hi;
    while (at > lo && /\s/.test(xml[at - 1])) at--;
    const inserted = `\n${indent}<${name}>\n${indent}</${name}>`;
    const next = xml.slice(0, at) + inserted + xml.slice(at);
    const start = at + `\n${indent}<${name}>`.length;
    return { xml: next, start, end: start + `\n${indent}`.length };
  }
  if (m[1] === '/') {
    const open = m[0].replace(/\s*\/>$/, '>');
    const next = `${xml.slice(0, m.index)}${open}\n${indent}</${name}>${xml.slice(m.index + m[0].length)}`;
    const start = m.index + open.length;
    return { xml: next, start, end: start + `\n${indent}`.length };
  }
  const start = m.index + m[0].length;
  const end = xml.indexOf(`</${name}>`, start);
  if (end < 0) throw new Error(`場景檔的 <${name}> 沒有結束`);
  return { xml, start, end };
}

/**
 * 在場景檔（XML 文字）的 <Settings> 裡寫入一個設定（例如真實光影 environment、後製的 ao）：只改那一段文字，
 * 註解、排版、其他內容都保留。已經有同名的設定時換掉；沒有 <Settings> 時加在 <Scene> 裡。
 * key 是陣列時是巢狀的：['postfx', 'ao'] 寫成 <postfx><ao .../></postfx>，<postfx> 裡其他的效果保留
 * @param xml 場景檔的內容
 * @param key 設定的名稱（元素名稱），或巢狀的路徑
 * @param attrs 屬性（數字、布林、字串）
 */
export function setXmlSceneSetting(
  xml: string,
  key: string | readonly string[],
  attrs: Record<string, string | number | boolean>,
): string {
  const path = typeof key === 'string' ? [key] : [...key];
  const esc = (v: string) => v.replace(/&/g, '&amp;').replace(/"/g, '&quot;').replace(/</g, '&lt;');
  const attrText = Object.entries(attrs)
    .map(([k, v]) => ` ${k}="${esc(String(v))}"`)
    .join('');
  const scene = /<Scene\b[^>]*>/.exec(xml);
  if (!scene) throw new Error('不是場景檔（找不到 <Scene>）');
  const sceneEnd = xml.lastIndexOf('</Scene>');
  if (sceneEnd < 0) throw new Error('場景檔的 <Scene> 沒有結束');
  // <Settings> 放在 <Scene> 的最前面（沒有時）：先找，沒有就插在開始標籤後面
  let body: ElementBody;
  if (/<Settings\b/.test(xml)) body = ensureElement(xml, 0, xml.length, 'Settings', '  ');
  else {
    const at = scene.index + scene[0].length;
    const next = `${xml.slice(0, at)}\n  <Settings>\n  </Settings>${xml.slice(at)}`;
    const start = at + '\n  <Settings>'.length;
    body = { xml: next, start, end: start + '\n  '.length };
  }
  let depth = 2;
  for (const name of path.slice(0, -1)) {
    body = ensureElement(body.xml, body.start, body.end, name, ' '.repeat(depth * 2));
    depth++;
  }
  const leaf = path[path.length - 1];
  const element = `<${leaf}${attrText}/>`;
  const inner = body.xml.slice(body.start, body.end);
  // 這一層已經有：換掉（自己結束的 <key .../> 或 <key ...>...</key>）
  const existing = new RegExp(`<${leaf}\\b[^>]*?(?:/>|>[\\s\\S]*?</${leaf}>)`).exec(inner);
  const indent = ' '.repeat(depth * 2);
  const nextInner = existing
    ? inner.slice(0, existing.index) + element + inner.slice(existing.index + existing[0].length)
    : `${inner.replace(/\s*$/, '')}\n${indent}${element}\n${' '.repeat((depth - 1) * 2)}`;
  return body.xml.slice(0, body.start) + nextInner + body.xml.slice(body.end);
}
