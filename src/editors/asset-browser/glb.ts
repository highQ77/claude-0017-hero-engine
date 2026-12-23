/**
 * 壓縮 .glb：幾何、骨架權重、動畫用 meshopt（EXT_meshopt_compression），貼圖交給呼叫的人換格式。
 * 引擎內建 meshopt 的解碼，遊戲不用改程式。
 *
 * - 位置、法線、UV、動畫的小數去掉看不出來的尾數（仍是一般的小數，讀頂點的程式不用改），索引、骨架編號與權重不失真
 * - 頂點依三角形的順序重新排列，沒用到的頂點拿掉（同一份頂點給好幾個索引用時不排）
 * - 節點、材質、動畫、骨架、附加資料（extras）都不動
 */

export interface MeshoptEncoderLike {
  ready: Promise<void>;
  reorderMesh(indices: Uint32Array, triangles: boolean, optsize: boolean): [Uint32Array, number];
  encodeGltfBuffer(source: Uint8Array, count: number, size: number, mode: string, version?: number): Uint8Array;
  encodeFilterExp(source: Float32Array, count: number, stride: number, bits: number, mode?: 'SharedVector'): Uint8Array;
}

/** 貼圖的用途：顏色（sRGB）、法線、資料（粗糙度、遮蔽…） */
export type ImageRole = 'color' | 'normal' | 'data';
export interface GlbImage {
  bytes: Uint8Array;
  mime: string;
  role: ImageRole;
  /** 材質用到透明度 */
  alpha: boolean;
}
/** 換過格式的貼圖；null 是不換 */
export type ConvertImage = (image: GlbImage) => Promise<{ bytes: Uint8Array; mime: string } | null>;

interface View {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
  target?: number;
  extensions?: Record<string, unknown>;
}
interface Accessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
  min?: number[];
  max?: number[];
  sparse?: { count: number; indices: SparsePart & { componentType: number }; values: SparsePart };
}
interface SparsePart {
  bufferView: number;
  byteOffset?: number;
}
interface Primitive {
  attributes: Record<string, number>;
  indices?: number;
  mode?: number;
  targets?: Record<string, number>[];
}
interface TextureInfo {
  index: number;
}
export interface GltfJson {
  buffers?: { byteLength: number; uri?: string; extensions?: Record<string, unknown> }[];
  bufferViews?: View[];
  accessors?: Accessor[];
  meshes?: { primitives: Primitive[] }[];
  animations?: { samplers: { input: number; output: number }[] }[];
  images?: { bufferView?: number; mimeType?: string; uri?: string }[];
  textures?: { source?: number; extensions?: Record<string, { source: number }> }[];
  materials?: ({ alphaMode?: string } & Record<string, unknown>)[];
  extensionsUsed?: string[];
  extensionsRequired?: string[];
  [key: string]: unknown;
}

const MESHOPT = 'EXT_meshopt_compression';
const BYTES: Record<number, number> = { 5120: 1, 5121: 1, 5122: 2, 5123: 2, 5125: 4, 5126: 4 };
const PARTS: Record<string, number> = { SCALAR: 1, VEC2: 2, VEC3: 3, VEC4: 4, MAT2: 4, MAT3: 9, MAT4: 16 };
const FLOAT = 5126;
/** 記一筆 bufferView 的 JSON 大約多大：省下的比這個少就不壓 */
const VIEW_COST = 200;

export function parseGlb(bytes: Uint8Array): { json: GltfJson; bin: Uint8Array } {
  const v = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes.length < 20 || v.getUint32(0, true) !== 0x46546c67) throw new Error('不是 .glb 檔案');
  if (v.getUint32(4, true) !== 2) throw new Error('只支援 glTF 2.0');
  let json: GltfJson | null = null;
  let bin = new Uint8Array(0);
  for (let at = 12; at + 8 <= bytes.length; ) {
    const length = v.getUint32(at, true);
    const type = v.getUint32(at + 4, true);
    const chunk = bytes.subarray(at + 8, at + 8 + length);
    if (type === 0x4e4f534a) json = JSON.parse(new TextDecoder().decode(chunk)) as GltfJson;
    else if (type === 0x004e4942) bin = new Uint8Array(chunk);
    at += 8 + length;
  }
  if (!json) throw new Error('.glb 裡沒有內容');
  return { json, bin };
}

const pad4 = (n: number) => (n + 3) & ~3;

export function writeGlb(json: GltfJson, bin: Uint8Array): Uint8Array {
  const text = new TextEncoder().encode(JSON.stringify(json));
  const jsonSize = pad4(text.length);
  const binSize = pad4(bin.length);
  const total = 12 + 8 + jsonSize + (binSize ? 8 + binSize : 0);
  const out = new Uint8Array(total);
  const v = new DataView(out.buffer);
  v.setUint32(0, 0x46546c67, true);
  v.setUint32(4, 2, true);
  v.setUint32(8, total, true);
  v.setUint32(12, jsonSize, true);
  v.setUint32(16, 0x4e4f534a, true);
  out.fill(0x20, 20, 20 + jsonSize);
  out.set(text, 20);
  if (binSize) {
    v.setUint32(20 + jsonSize, binSize, true);
    v.setUint32(24 + jsonSize, 0x004e4942, true);
    out.set(bin, 28 + jsonSize);
  }
  return out;
}

/** 每個貼圖檔的用途（材質怎麼用它） */
export function imageRoles(json: GltfJson): { role: ImageRole; alpha: boolean }[] {
  const out = (json.images ?? []).map(() => ({ role: null as ImageRole | null, alpha: false }));
  const visit = (value: unknown, alpha: boolean) => {
    if (!value || typeof value !== 'object') return;
    for (const [key, v] of Object.entries(value)) {
      const texture = /Texture$/.test(key) ? json.textures?.[(v as TextureInfo)?.index] : undefined;
      if (texture) {
        const source = texture.source ?? Object.values(texture.extensions ?? {})[0]?.source;
        const o = source === undefined ? undefined : out[source];
        if (!o) continue;
        const color = /^(baseColor|emissive|diffuse|specularColor|sheenColor|specularGlossiness)Texture$/.test(key);
        // 同一張圖有好幾種用途：顏色優先（色彩空間錯了最明顯）
        if (color) o.role = 'color';
        else if (/normal/i.test(key)) o.role ??= 'normal';
        else if (o.role !== 'color') o.role = 'data';
        if (alpha && /^(baseColor|diffuse)Texture$/.test(key)) o.alpha = true;
      } else visit(v, alpha);
    }
  };
  for (const m of json.materials ?? []) visit(m, !!m.alphaMode && m.alphaMode !== 'OPAQUE');
  // 沒有材質用到的（程式自己拿去用）：當作顏色
  return out.map((o) => ({ role: o.role ?? 'color', alpha: o.alpha }));
}

/** 解開 meshopt 的指數格式（存檔後真正的值） */
function decodeExp(data: Uint8Array): Float32Array {
  const ints = new Int32Array(data.slice().buffer);
  return Float32Array.from(ints, (v) => ((v << 8) >> 8) * 2 ** (v >> 24));
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((v, i) => v === b[i]);

type Role = { kind: 'attribute'; name: string } | { kind: 'index'; triangles: boolean } | { kind: 'time' | 'track' };

/** 每種頂點資料保留幾個位元的精度；沒列出的（權重、顏色）不失真 */
const attributeBits = (name: string): number | null =>
  /^POSITION$/.test(name) ? 16 : /^TEXCOORD_/.test(name) ? 15 : /^(NORMAL|TANGENT)$/.test(name) ? 11 : null;

export async function compressGlb(
  bytes: Uint8Array,
  encoder: MeshoptEncoderLike,
  convert: ConvertImage = async () => null,
): Promise<Uint8Array> {
  await encoder.ready;
  const { json, bin } = parseGlb(bytes);
  const done = (json.extensionsUsed ?? []).find((e) => /meshopt_compression|draco/i.test(e));
  if (done) throw new Error(`這個模型已經壓縮過（${done}）`);
  const views = json.bufferViews ?? [];
  const accessors = json.accessors ?? [];
  const primitives = (json.meshes ?? []).flatMap((m) => m.primitives);
  if ((json.buffers ?? []).some((b) => b.uri)) throw new Error('模型的資料放在別的檔案，不能壓縮');
  // 只認得 accessors 與 images 的 bufferView：別的擴充功能自己記的位置沒辦法跟著改
  const { bufferViews: _v, accessors: _a, images: _i, ...rest } = json;
  if (JSON.stringify(rest).includes('"bufferView"')) throw new Error('模型用了不認得的擴充功能，不能壓縮');

  const viewBytes = (i: number) => {
    const w = views[i];
    return bin.subarray(w.byteOffset ?? 0, (w.byteOffset ?? 0) + w.byteLength);
  };
  const sizeOf = (a: Accessor) => {
    const part = BYTES[a.componentType];
    // 矩陣的每一欄對齊 4 個位元組
    if (a.type === 'MAT2' && part === 1) return 8;
    if (a.type === 'MAT3' && part < 4) return part === 1 ? 12 : 24;
    return part * PARTS[a.type];
  };
  /** 緊密排列的內容 */
  const read = (a: Accessor): Uint8Array => {
    const size = sizeOf(a);
    const w = views[a.bufferView!];
    const src = viewBytes(a.bufferView!);
    const stride = w.byteStride || size;
    const out = new Uint8Array(size * a.count);
    for (let i = 0; i < a.count; i++) {
      const at = (a.byteOffset ?? 0) + i * stride;
      out.set(src.subarray(at, at + size), i * size);
    }
    return out;
  };

  // ── 每個 accessor 的用途 ──
  const roles = new Map<number, Role>();
  for (const p of primitives) {
    for (const set of [p.attributes, ...(p.targets ?? [])])
      for (const [name, i] of Object.entries(set)) roles.set(i, { kind: 'attribute', name });
    if (p.indices !== undefined) {
      const triangles = (p.mode ?? 4) === 4;
      const before = roles.get(p.indices);
      roles.set(p.indices, {
        kind: 'index',
        triangles: triangles && (before?.kind !== 'index' || before.triangles),
      });
    }
  }
  for (const a of json.animations ?? [])
    for (const s of a.samplers) {
      if (!roles.has(s.input)) roles.set(s.input, { kind: 'time' });
      if (!roles.has(s.output)) roles.set(s.output, { kind: 'track' });
    }
  const data = accessors.map((a) => (a.bufferView === undefined ? null : read(a)));

  // ── 索引一律用 16 或 32 位元 ──
  const indicesOf = (i: number): Uint32Array => {
    const d = data[i]!;
    const t = accessors[i].componentType;
    return t === 5121
      ? Uint32Array.from(d)
      : Uint32Array.from(t === 5123 ? new Uint16Array(d.buffer) : new Uint32Array(d.buffer));
  };
  const setIndices = (i: number, list: Uint32Array) => {
    const small = list.every((v) => v < 65535);
    accessors[i].componentType = small ? 5123 : 5125;
    data[i] = new Uint8Array((small ? Uint16Array.from(list) : list.slice()).buffer);
  };

  // ── 重新排列頂點 ──
  const groups = new Map<string, { attributes: number[]; indices: Set<number | undefined>; triangles: boolean }>();
  const sharedBy = new Map<number, Set<string>>();
  for (const p of primitives) {
    const attributes = [...new Set([p.attributes, ...(p.targets ?? [])].flatMap((s) => Object.values(s)))].sort(
      (a, b) => a - b,
    );
    const key = attributes.join();
    if (!groups.has(key)) groups.set(key, { attributes, indices: new Set(), triangles: true });
    const g = groups.get(key)!;
    g.indices.add(p.indices);
    if ((p.mode ?? 4) !== 4) g.triangles = false;
    for (const i of p.indices === undefined ? attributes : [...attributes, p.indices])
      sharedBy.set(i, (sharedBy.get(i) ?? new Set()).add(key));
  }
  for (const g of groups.values()) {
    const [index] = g.indices;
    const all = index === undefined ? [] : [...g.attributes, index];
    if (
      g.indices.size !== 1 ||
      index === undefined ||
      !g.triangles ||
      accessors[index].count % 3 !== 0 ||
      all.some((i) => !data[i] || accessors[i].sparse || sharedBy.get(i)!.size > 1) ||
      new Set(g.attributes.map((i) => accessors[i].count)).size !== 1
    )
      continue;
    const list = indicesOf(index);
    if (list.some((v) => v >= accessors[g.attributes[0]].count)) throw new Error('模型的索引超出頂點的範圍');
    const [remap, unique] = encoder.reorderMesh(list, true, true);
    setIndices(index, list);
    for (const i of g.attributes) {
      const size = sizeOf(accessors[i]);
      const out = new Uint8Array(size * unique);
      const src = data[i]!;
      for (let v = 0; v < remap.length; v++)
        if (remap[v] !== 0xffffffff) out.set(src.subarray(v * size, (v + 1) * size), remap[v] * size);
      data[i] = out;
      accessors[i].count = unique;
    }
  }

  // ── 寫出 ──
  const outViews: View[] = [];
  const chunks: Uint8Array[] = [];
  let offset = 0;
  let fallback = 0;
  const append = (b: Uint8Array) => {
    const at = offset;
    chunks.push(b);
    offset = pad4(offset + b.length);
    return at;
  };
  const plainView = (b: Uint8Array, extra: Partial<View> = {}) =>
    outViews.push({ buffer: 0, byteOffset: append(b), byteLength: b.length, ...extra }) - 1;
  /** 壓縮過的 bufferView；沒有比較小時 null */
  const packedView = (b: Uint8Array, stride: number, mode: string, filter: boolean, extra: Partial<View>) => {
    const count = b.length / stride;
    const packed = encoder.encodeGltfBuffer(b, count, stride, mode);
    if (packed.length + VIEW_COST > b.length) return null;
    const view: View = {
      buffer: 1,
      byteOffset: fallback,
      byteLength: b.length,
      ...extra,
      extensions: {
        [MESHOPT]: {
          buffer: 0,
          byteOffset: append(packed),
          byteLength: packed.length,
          byteStride: stride,
          count,
          mode,
          ...(filter ? { filter: 'EXPONENTIAL' } : {}),
        },
      },
    };
    fallback = pad4(fallback + b.length);
    return outViews.push(view) - 1;
  };
  /** 小的、不壓的資料合在同一個 bufferView（不能放頂點：頂點要各自的間隔） */
  const plain: { bytes: Uint8Array; at: number }[] = [];
  let plainSize = 0;
  const plainUsers: { bufferView?: number; byteOffset?: number }[] = [];
  const addPlain = (b: Uint8Array, user: { bufferView?: number; byteOffset?: number }) => {
    let known = plain.find((p) => sameBytes(p.bytes, b));
    if (!known) {
      plain.push((known = { bytes: b, at: plainSize }));
      plainSize = pad4(plainSize + b.length);
    }
    user.byteOffset = known.at;
    plainUsers.push(user);
  };

  /** 動畫：同樣格式的合在一起壓（一段一段分開壓，記位置的資料比內容還大） */
  const tracks = new Map<
    string,
    { stride: number; filter: boolean; parts: { raw: Uint8Array; at: number }[]; size: number; users: Accessor[] }
  >();

  for (const [i, a] of accessors.entries()) {
    const raw = data[i];
    if (a.sparse)
      for (const [part, size] of [
        [a.sparse.indices, BYTES[a.sparse.indices.componentType] * a.sparse.count],
        [a.sparse.values, sizeOf(a) * a.sparse.count],
      ] as const) {
        const at = part.byteOffset ?? 0;
        addPlain(viewBytes(part.bufferView).slice(at, at + size), part);
      }
    if (!raw) continue;
    const role = roles.get(i);
    const size = sizeOf(a);
    delete a.byteOffset;
    if (role?.kind === 'attribute') {
      // 間隔要是 4 的倍數
      const stride = pad4(size);
      let body = raw;
      if (stride !== size) {
        body = new Uint8Array(stride * a.count);
        for (let v = 0; v < a.count; v++) body.set(raw.subarray(v * size, (v + 1) * size), v * stride);
      }
      const bits = a.componentType === FLOAT ? attributeBits(role.name) : null;
      const extra = { byteStride: stride, target: 34962 };
      let packed: number | null = null;
      if (bits) {
        const filtered = encoder.encodeFilterExp(new Float32Array(body.buffer), a.count, stride, bits, 'SharedVector');
        packed = packedView(filtered, stride, 'ATTRIBUTES', true, extra);
        // 範圍要包住去掉尾數後的位置
        if (packed !== null && a.min && a.max) {
          const values = decodeExp(filtered);
          const n = PARTS[a.type];
          a.min = Array<number>(n).fill(Infinity);
          a.max = Array<number>(n).fill(-Infinity);
          for (let k = 0; k < values.length; k++) {
            a.min[k % n] = Math.min(a.min[k % n], values[k]);
            a.max[k % n] = Math.max(a.max[k % n], values[k]);
          }
        }
      }
      packed ??= packedView(body, stride, 'ATTRIBUTES', false, extra);
      a.bufferView = packed ?? plainView(body, extra);
    } else if (role?.kind === 'index') {
      setIndices(i, indicesOf(i));
      const body = data[i]!;
      const mode = role.triangles && a.count % 3 === 0 ? 'TRIANGLES' : 'INDICES';
      const extra = { target: 34963 };
      a.bufferView = packedView(body, BYTES[a.componentType], mode, false, extra) ?? plainView(body, extra);
    } else if (role && size % 4 === 0) {
      const filter = role.kind === 'track' && a.componentType === FLOAT;
      const key = `${size}|${filter}`;
      if (!tracks.has(key)) tracks.set(key, { stride: size, filter, parts: [], size: 0, users: [] });
      const t = tracks.get(key)!;
      const body = filter
        ? encoder.encodeFilterExp(new Float32Array(raw.buffer), a.count, size, 16, 'SharedVector')
        : raw;
      let known = t.parts.find((p) => sameBytes(p.raw, body));
      if (!known) {
        t.parts.push((known = { raw: body, at: t.size }));
        t.size += body.length;
      }
      a.byteOffset = known.at;
      t.users.push(a);
    } else addPlain(raw, a);
  }
  for (const t of tracks.values()) {
    const body = new Uint8Array(t.size);
    for (const p of t.parts) body.set(p.raw, p.at);
    let view = packedView(body, t.stride, 'ATTRIBUTES', t.filter, {});
    // 沒有比較小：存解開後的值
    view ??= plainView(t.filter ? new Uint8Array(decodeExp(body).buffer) : body);
    for (const a of t.users) a.bufferView = view;
  }
  if (plainUsers.length) {
    const body = new Uint8Array(plainSize);
    for (const p of plain) body.set(p.bytes, p.at);
    const view = plainView(body);
    for (const u of plainUsers) u.bufferView = view;
  }

  // ── 貼圖 ──
  const used = new Set(json.extensionsUsed);
  const required = new Set(json.extensionsRequired);
  const roleOf = imageRoles(json);
  for (const [i, image] of (json.images ?? []).entries()) {
    if (image.bufferView === undefined) continue;
    const original = viewBytes(image.bufferView).slice();
    const mime = image.mimeType ?? 'image/png';
    const next = /png|jpe?g/.test(mime) ? await convert({ bytes: original, mime, ...roleOf[i] }) : null;
    image.bufferView = plainView(next?.bytes ?? original);
    if (!next) continue;
    image.mimeType = next.mime;
    const ext = { 'image/webp': 'EXT_texture_webp', 'image/ktx2': 'KHR_texture_basisu' }[next.mime];
    if (!ext) continue;
    for (const t of json.textures ?? [])
      if (t.source === i) {
        delete t.source;
        t.extensions = { ...t.extensions, [ext]: { source: i } };
        used.add(ext);
        required.add(ext);
      }
  }

  const out = new Uint8Array(offset);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at = pad4(at + c.length);
  }
  json.buffers = [{ byteLength: out.length }];
  if (fallback) {
    json.buffers.push({ byteLength: fallback, extensions: { [MESHOPT]: { fallback: true } } });
    used.add(MESHOPT);
    required.add(MESHOPT);
  }
  json.bufferViews = outViews;
  if (used.size) json.extensionsUsed = [...used];
  if (required.size) json.extensionsRequired = [...required];
  return writeGlb(json, out);
}
