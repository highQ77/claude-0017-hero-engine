/**
 * 網格檔（.mesh.bin）：程式產生的大網格（程序生成的賽道、地城、城市）存成二進位檔，
 * 場景檔用幾何描述 { mesh: 'procgen/track/road.mesh.bin' } 引用。
 *
 * 好處：場景檔很小（不用把幾萬個頂點寫進 XML）、讀取不用解析（直接是 Float32Array）、碰撞（Collider trimesh）也能用。
 * 載入場景檔時會先下載用到的網格檔（RenderPlugin 登記的預先載入）；自己用程式建立時先 await loadMeshFile(網址)。
 *
 * 格式（小端序）：
 *   'HMSH'、版本（u32）、頂點數（u32）、索引數（u32）、旗標（u32：1 法線、2 貼圖座標、4 頂點顏色、8 索引是 32 位元）
 *   位置 Float32 × 3n、法線 × 3n、貼圖座標 × 2n、顏色 × 3n、索引（Uint16 或 Uint32）
 *
 * 這個檔案不依賴 three 與 DOM（node、Worker 都能用）。
 */

/** 網格資料（和幾何描述 { vertices, indices, normals, uvs, colors } 一樣） */
export interface MeshData {
  /** 頂點位置 [x, y, z, …]；沒有 indices 時每三個頂點一個三角形（逆時針是正面） */
  vertices: ArrayLike<number>;
  /** 頂點編號，三個一組一個三角形 */
  indices?: ArrayLike<number>;
  /** 法線 [x, y, z, …]；沒給時載入後自動計算 */
  normals?: ArrayLike<number>;
  /** 貼圖座標 [u, v, …] */
  uvs?: ArrayLike<number>;
  /** 頂點顏色 [r, g, b, …]（0~1，線性色彩），搭配材質 vertexColors: true */
  colors?: ArrayLike<number>;
}

/** 讀出來的網格（每個欄位都是型別陣列） */
export interface MeshArrays {
  /** 頂點位置 */
  vertices: Float32Array;
  /** 頂點編號（沒有時是三角形清單） */
  indices?: Uint16Array | Uint32Array;
  /** 法線 */
  normals?: Float32Array;
  /** 貼圖座標 */
  uvs?: Float32Array;
  /** 頂點顏色 */
  colors?: Float32Array;
}

const MAGIC = 0x48534d48; // 'HMSH'
const VERSION = 1;
const HAS_NORMALS = 1;
const HAS_UVS = 2;
const HAS_COLORS = 4;
const INDEX32 = 8;

/**
 * 網格資料編碼成 .mesh.bin
 * @param data 網格資料
 */
export function encodeMeshFile(data: MeshData): Uint8Array<ArrayBuffer> {
  const n = Math.floor(data.vertices.length / 3);
  if (n * 3 !== data.vertices.length) throw new Error('vertices 的數量要是 3 的倍數');
  const check = (list: ArrayLike<number> | undefined, size: number, name: string) => {
    if (list && list.length !== n * size)
      throw new Error(`${name} 的數量要是頂點數 × ${size}（${n * size}），收到 ${list.length}`);
  };
  check(data.normals, 3, 'normals');
  check(data.uvs, 2, 'uvs');
  check(data.colors, 3, 'colors');
  const indexCount = data.indices?.length ?? 0;
  const index32 = n > 65535;
  let flags = 0;
  if (data.normals) flags |= HAS_NORMALS;
  if (data.uvs) flags |= HAS_UVS;
  if (data.colors) flags |= HAS_COLORS;
  if (index32) flags |= INDEX32;
  const floats = n * 3 + (data.normals ? n * 3 : 0) + (data.uvs ? n * 2 : 0) + (data.colors ? n * 3 : 0);
  const size = 20 + floats * 4 + indexCount * (index32 ? 4 : 2);
  const buffer = new ArrayBuffer(size);
  const view = new DataView(buffer);
  view.setUint32(0, MAGIC, true);
  view.setUint32(4, VERSION, true);
  view.setUint32(8, n, true);
  view.setUint32(12, indexCount, true);
  view.setUint32(16, flags, true);
  let offset = 20;
  for (const list of [data.vertices, data.normals, data.uvs, data.colors]) {
    if (!list) continue;
    for (let i = 0; i < list.length; i++, offset += 4) view.setFloat32(offset, list[i], true);
  }
  if (data.indices) {
    for (let i = 0; i < indexCount; i++) {
      const v = data.indices[i];
      if (!(v >= 0 && v < n)) throw new Error(`indices[${i}] = ${v} 超出頂點數 ${n}`);
      if (index32) view.setUint32(offset, v, true);
      else view.setUint16(offset, v, true);
      offset += index32 ? 4 : 2;
    }
  }
  return new Uint8Array(buffer);
}

/**
 * 讀 .mesh.bin
 * @param bytes 檔案內容
 */
export function decodeMeshFile(bytes: ArrayBuffer | Uint8Array): MeshArrays {
  const u8 = bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes);
  // 複製到新的、對齊的緩衝區（Float32Array 需要 4 位元組對齊）
  const buffer = u8.byteOffset % 4 === 0 ? u8.buffer : u8.slice().buffer;
  const base = u8.byteOffset % 4 === 0 ? u8.byteOffset : 0;
  if (u8.length < 20) throw new Error('不是網格檔（太短）');
  const view = new DataView(buffer, base, u8.length);
  if (view.getUint32(0, true) !== MAGIC) throw new Error('不是網格檔（開頭不是 HMSH）');
  const version = view.getUint32(4, true);
  if (version !== VERSION) throw new Error(`不支援的網格檔版本 ${version}`);
  const n = view.getUint32(8, true);
  const indexCount = view.getUint32(12, true);
  const flags = view.getUint32(16, true);
  const floats =
    n * 3 + (flags & HAS_NORMALS ? n * 3 : 0) + (flags & HAS_UVS ? n * 2 : 0) + (flags & HAS_COLORS ? n * 3 : 0);
  const need = 20 + floats * 4 + indexCount * (flags & INDEX32 ? 4 : 2);
  if (u8.length < need) throw new Error(`網格檔不完整（需要 ${need} 位元組，只有 ${u8.length}）`);
  // 檔案是小端序；幾乎所有裝置也是，直接用同一塊記憶體（複製一份，避免檔案緩衝區被其他人改）
  let offset = base + 20;
  const take = (count: number) => {
    const out = new Float32Array(buffer.slice(offset, offset + count * 4));
    offset += count * 4;
    return out;
  };
  const out: MeshArrays = { vertices: take(n * 3) };
  if (flags & HAS_NORMALS) out.normals = take(n * 3);
  if (flags & HAS_UVS) out.uvs = take(n * 2);
  if (flags & HAS_COLORS) out.colors = take(n * 3);
  if (indexCount) {
    const end = offset + indexCount * (flags & INDEX32 ? 4 : 2);
    out.indices =
      flags & INDEX32 ? new Uint32Array(buffer.slice(offset, end)) : new Uint16Array(buffer.slice(offset, end));
  }
  return out;
}

// ───────── 快取：網址 → 網格 ─────────

const cache = new Map<string, MeshArrays>();
const pending = new Map<string, Promise<MeshArrays>>();

/** 網格資料轉成型別陣列（已經是的不複製） */
function toArrays(data: MeshData): MeshArrays {
  const f = (v: ArrayLike<number> | undefined) =>
    v === undefined || v instanceof Float32Array ? v : Float32Array.from(v);
  const n = data.vertices.length / 3;
  const indices = data.indices
    ? data.indices instanceof Uint16Array || data.indices instanceof Uint32Array
      ? data.indices
      : n > 65535
        ? Uint32Array.from(data.indices)
        : Uint16Array.from(data.indices)
    : undefined;
  const out: MeshArrays = { vertices: f(data.vertices)! };
  if (indices) out.indices = indices;
  if (data.normals) out.normals = f(data.normals);
  if (data.uvs) out.uvs = f(data.uvs);
  if (data.colors) out.colors = f(data.colors);
  return out;
}

/**
 * 下載網格檔（同一個網址只下載一次）
 * @param url 網址（相對於頁面，例如 'procgen/track/road.mesh.bin'）
 */
export function loadMeshFile(url: string): Promise<MeshArrays> {
  const ready = cache.get(url);
  if (ready) return Promise.resolve(ready);
  let p = pending.get(url);
  if (!p) {
    p = fetch(url)
      .then((r) => {
        if (!r.ok) throw new Error(`下載網格檔 ${url} 失敗（${r.status}）`);
        return r.arrayBuffer();
      })
      .then((buf) => {
        const mesh = decodeMeshFile(buf);
        cache.set(url, mesh);
        return mesh;
      })
      .finally(() => pending.delete(url));
    pending.set(url, p);
  }
  return p;
}

/**
 * 直接登記網格（不用下載）：執行時生成的關卡用，幾何描述 { mesh: 名稱 } 就拿得到
 * @param url 名稱（例如 'procgen:crypt#42/floor'）
 * @param data 網格資料
 */
export function registerMeshData(url: string, data: MeshData): void {
  cache.set(url, toArrays(data));
}

/**
 * 已經載入（或登記）的網格；還沒有時是 undefined
 * @param url 網址或登記的名稱
 */
export function meshFileData(url: string): MeshArrays | undefined {
  return cache.get(url);
}

/**
 * 從快取移除（網格檔重新產生了、或執行時生成的關卡不用了）
 * @param prefix 網址或開頭（例如 'procgen:crypt#42/' 移除那一關的全部網格）
 */
export function forgetMeshFile(prefix: string): void {
  for (const key of [...cache.keys()]) if (key === prefix || key.startsWith(prefix)) cache.delete(key);
}

/**
 * 場景檔（含 prefabs）用到的網格檔網址：MeshRenderer 的 geometry.mesh
 * @param data 場景檔的資料（parseSceneFile 之後或原始的 JSON 都可以）
 */
export function meshFilesOf(data: {
  /** 實體 */
  entities?: readonly {
    components?: Record<string, unknown>;
    overrides?: Record<string, { components?: Record<string, unknown> }>;
  }[];
  /** 預製物件（路徑 → 內容） */
  prefabs?: Record<string, unknown>;
}): string[] {
  const out = new Set<string>();
  const visit = (components: Record<string, unknown> | undefined) => {
    const mr = components?.MeshRenderer as { geometry?: { mesh?: unknown } } | undefined;
    const url = mr?.geometry?.mesh;
    if (typeof url === 'string' && url) out.add(url);
  };
  const walk = (d: typeof data) => {
    for (const e of d.entities ?? []) {
      visit(e.components);
      for (const o of Object.values(e.overrides ?? {})) visit(o?.components);
    }
    for (const p of Object.values(d.prefabs ?? {})) if (p && typeof p === 'object') walk(p as typeof data);
  };
  walk(data);
  return [...out];
}
