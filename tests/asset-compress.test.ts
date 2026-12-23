/** 資源瀏覽器的壓縮：.glb 來回一致、設定的規則、改引用、換檔與復原 */
import { MeshoptEncoder } from 'meshoptimizer';
import type * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { MeshoptDecoder } from 'three/examples/jsm/libs/meshopt_decoder.module.js';
import { afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';
import {
  DEFAULTS,
  canCompress,
  guessRole,
  targetPath,
  targetSize,
} from '../src/editors/asset-browser/compressSettings';
import { type GltfJson, compressGlb, imageRoles, parseGlb, writeGlb } from '../src/editors/asset-browser/glb';
import type { AssetFile, CompressPlan, TrashEntry } from '../src/editors/asset-browser/model';

// ───────── 模型 ─────────

/** 起伏的格子（每個三角形各自的頂點，順序打亂）、兩段動畫、一張假的貼圖、附加資料 */
function sample(edit: (json: GltfJson) => void = () => {}): Uint8Array {
  const n = 24;
  const position: number[] = [];
  const normal: number[] = [];
  const uv: number[] = [];
  for (let y = 0; y <= n; y++)
    for (let x = 0; x <= n; x++) {
      position.push(x * 0.37 - 4, Math.sin(x * 0.5) * Math.cos(y * 0.4), y * 0.41);
      normal.push(0, 1, 0);
      uv.push(x / n, y / n);
    }
  position.push(99, 99, 99); // 沒用到的頂點
  normal.push(0, 1, 0);
  uv.push(0, 0);
  const index: number[] = [];
  for (let i = 0; i < n * n; i++) {
    const k = (i * 101) % (n * n);
    const a = Math.floor(k / n) * (n + 1) + (k % n);
    index.push(a, a + n + 1, a + 1, a + 1, a + n + 1, a + n + 2);
  }
  const times = Array.from({ length: 60 }, (_, i) => i / 30);
  const move = times.flatMap((t) => [Math.sin(t), t, 0]);
  const parts = [position, normal, uv].map((x) => new Uint8Array(new Float32Array(x).buffer));
  parts.push(new Uint8Array(new Uint16Array(index).buffer));
  parts.push(...[times, move, move.map((v) => v * 2)].map((x) => new Uint8Array(new Float32Array(x).buffer)));
  parts.push(new Uint8Array([1, 2, 3, 4, 5]));
  const bin = new Uint8Array(parts.reduce((s, p) => s + Math.ceil(p.length / 4) * 4, 0));
  let at = 0;
  const bufferViews = parts.map((p) => {
    bin.set(p, at);
    const v = { buffer: 0, byteOffset: at, byteLength: p.length };
    at += Math.ceil(p.length / 4) * 4;
    return v;
  });
  const count = position.length / 3;
  const accessor = (bufferView: number, type: string, c: number, componentType = 5126) => ({
    bufferView,
    type,
    count: c,
    componentType,
  });
  const json: GltfJson = {
    asset: { version: '2.0' },
    scene: 0,
    scenes: [{ nodes: [0] }],
    nodes: [{ mesh: 0, name: '山丘', extras: { hp: 3 } }],
    buffers: [{ byteLength: bin.length }],
    bufferViews,
    accessors: [
      { ...accessor(0, 'VEC3', count), min: [-4, -1, 0], max: [99, 99, 99] },
      accessor(1, 'VEC3', count),
      accessor(2, 'VEC2', count),
      accessor(3, 'SCALAR', index.length, 5123),
      accessor(4, 'SCALAR', times.length),
      accessor(5, 'VEC3', times.length),
      accessor(6, 'VEC3', times.length),
    ],
    meshes: [{ primitives: [{ attributes: { POSITION: 0, NORMAL: 1, TEXCOORD_0: 2 }, indices: 3 }] }],
    animations: [5, 6].map((output) => ({
      samplers: [{ input: 4, output }],
      channels: [{ sampler: 0, target: { node: 0, path: 'translation' } }],
    })),
  };
  edit(json);
  return writeGlb(json, bin);
}
const withTexture = (material: Record<string, unknown>) => (json: GltfJson) => {
  json.images = [{ bufferView: 7, mimeType: 'image/png' }];
  json.textures = [{ source: 0 }];
  json.materials = [material];
};

const load = async (bytes: Uint8Array) => {
  const loader = new GLTFLoader().setMeshoptDecoder(MeshoptDecoder);
  return loader.parseAsync(bytes.slice().buffer, '');
};
/** 每個三角形的三個角（用 UV 認出是格子的哪一點）與每一點的位置：順序可以變，形狀與繞的方向不能變 */
const shape = (scene: THREE.Object3D) => {
  const { geometry } = scene.children[0] as THREE.Mesh;
  const { position, uv } = geometry.attributes;
  const points = new Map<number, number[]>();
  const corner = (i: number) => {
    const id = Math.round(uv.getY(i) * 24) * 100 + Math.round(uv.getX(i) * 24);
    points.set(id, [position.getX(i), position.getY(i), position.getZ(i)]);
    return id;
  };
  const idx = [...geometry.index!.array].map(corner);
  const triangles: string[] = [];
  for (let i = 0; i < idx.length; i += 3) {
    const c = idx.slice(i, i + 3);
    const first = c.indexOf(Math.min(...c));
    triangles.push([c[first], c[(first + 1) % 3], c[(first + 2) % 3]].join());
  }
  return { triangles: triangles.sort(), points };
};

describe('壓縮 .glb', () => {
  test('變小、形狀與繞的方向一樣、沒用到的頂點拿掉；名稱、附加資料、動畫都在', async () => {
    const before = sample();
    const after = await compressGlb(before, MeshoptEncoder);
    expect(after.length).toBeLessThan(before.length * 0.6);
    const [a, b] = [await load(before), await load(after)];
    const [was, now] = [shape(a.scene), shape(b.scene)];
    expect(now.triangles).toEqual(was.triangles);
    for (const [id, p] of was.points)
      p.forEach((v, k) => {
        expect(now.points.get(id)![k]).toBeCloseTo(v, 3);
      });
    const mesh = b.scene.children[0] as THREE.Mesh;
    expect(mesh.name).toBe('山丘');
    expect(mesh.userData.hp).toBe(3);
    expect(mesh.geometry.attributes.position.count).toBe(25 * 25);
    // 頂點還是一般的小數（讀 .array 的程式不用改）
    expect(mesh.geometry.attributes.position.array).toBeInstanceOf(Float32Array);
    expect(b.animations).toHaveLength(2);
    for (const [i, clip] of b.animations.entries()) {
      const was = a.animations[i].tracks[0];
      expect([...clip.tracks[0].times]).toEqual([...was.times]);
      clip.tracks[0].values.forEach((v, k) => {
        expect(v).toBeCloseTo(was.values[k], 3);
      });
    }
  });

  test('位置的範圍剛好包住新的頂點', async () => {
    const { json } = parseGlb(await compressGlb(sample(), MeshoptEncoder));
    const p = json.accessors![0];
    expect(p.min![0]).toBeCloseTo(-4, 3);
    expect(p.max![0]).toBeCloseTo(24 * 0.37 - 4, 3); // 不含拿掉的 99
  });

  test('同一份頂點給兩個索引用：不重新排列，形狀一樣', async () => {
    const before = sample((json) => {
      json.accessors!.push({ ...json.accessors![3], count: 30 });
      json.meshes![0].primitives.push({ attributes: json.meshes![0].primitives[0].attributes, indices: 7 });
    });
    const after = await load(await compressGlb(before, MeshoptEncoder));
    const parts = after.scene.children[0].children as THREE.Mesh[];
    expect(parts.map((m) => m.geometry.index!.count)).toEqual([24 * 24 * 6, 30]);
    expect(parts[0].geometry.attributes.position.count).toBe(25 * 25 + 1);
  });

  test('morph target、sparse 資料照樣讀得到', async () => {
    const before = sample((json) => {
      // 形變：第 0 個頂點往上 1（只記有變的）
      json.accessors!.push({
        type: 'VEC3',
        componentType: 5126,
        count: json.accessors![0].count,
        sparse: { count: 1, indices: { bufferView: 7, componentType: 5121 }, values: { bufferView: 1 } },
      });
      json.meshes![0].primitives[0].targets = [{ POSITION: 7 }];
    });
    const mesh = (await load(await compressGlb(before, MeshoptEncoder))).scene.children[0] as THREE.Mesh;
    const morph = mesh.geometry.morphAttributes.position![0];
    // 第 1 個頂點（索引檔的內容是 1）的值是第一個法線 (0, 1, 0)
    expect([morph.getY(0), morph.getY(1), morph.getY(2)]).toEqual([0, 1, 0]);
  });

  test('貼圖換格式：依材質判斷用途，改成對應的擴充功能', async () => {
    const seen: unknown[] = [];
    const glb = sample(withTexture({ alphaMode: 'BLEND', pbrMetallicRoughness: { baseColorTexture: { index: 0 } } }));
    const out = await compressGlb(glb, MeshoptEncoder, async ({ bytes, ...rest }) => {
      seen.push([...bytes], rest);
      return { bytes: new Uint8Array([9, 9]), mime: 'image/ktx2' };
    });
    expect(seen).toEqual([[1, 2, 3, 4, 5], { mime: 'image/png', role: 'color', alpha: true }]);
    const { json, bin } = parseGlb(out);
    expect(json.textures).toEqual([{ extensions: { KHR_texture_basisu: { source: 0 } } }]);
    expect(json.extensionsRequired).toContain('KHR_texture_basisu');
    const v = json.bufferViews![json.images![0].bufferView!];
    expect([...bin.subarray(v.byteOffset!, v.byteOffset! + v.byteLength)]).toEqual([9, 9]);
  });

  test('貼圖的用途：法線、資料、有一種是顏色就算顏色', () => {
    const role = (material: Record<string, unknown>) =>
      imageRoles({ images: [{}], textures: [{ source: 0 }], materials: [material] })[0].role;
    expect(role({ normalTexture: { index: 0 } })).toBe('normal');
    expect(role({ occlusionTexture: { index: 0 } })).toBe('data');
    expect(role({ extensions: { KHR_materials_clearcoat: { clearcoatNormalTexture: { index: 0 } } } })).toBe('normal');
    expect(role({ occlusionTexture: { index: 0 }, emissiveTexture: { index: 0 } })).toBe('color');
    expect(role({})).toBe('color');
  });

  test('不能壓的說明原因：壓縮過的、不認得的擴充功能、不是 glb', async () => {
    const once = await compressGlb(sample(), MeshoptEncoder);
    await expect(compressGlb(once, MeshoptEncoder)).rejects.toThrow('已經壓縮過');
    const odd = sample((json) => {
      json.nodes = [{ mesh: 0, extensions: { X_point_cloud: { bufferView: 0 } } }];
    });
    await expect(compressGlb(odd, MeshoptEncoder)).rejects.toThrow('不認得的擴充功能');
    await expect(compressGlb(new Uint8Array(40), MeshoptEncoder)).rejects.toThrow('不是 .glb');
  });
});

test('設定：檔名、用途、尺寸', () => {
  expect(targetPath('a/b.min.png', 'webp')).toBe('a/b.min.webp');
  expect(targetPath('a/b.JPG', 'etc1s')).toBe('a/b.ktx2');
  expect([targetPath('a.glb', 'uastc'), targetPath('a.png', 'keep')]).toEqual(['a.glb', 'a.png']);
  expect(
    ['wall_normal.png', 'wall-n.png', 'wall_ORM.jpg', 'abnormal-man.png', 'WoodNormal.png'].map(guessRole),
  ).toEqual(['normal', 'normal', 'data', 'color', 'normal']);
  expect(targetSize(3000, 1001, { ...DEFAULTS, maxSize: 1024 })).toEqual([1024, 342]);
  // KTX2 要是 4 的倍數
  expect(targetSize(3000, 1001, { ...DEFAULTS, format: 'etc1s' })).toEqual([3000, 1000]);
  const file = (path: string, kind: AssetFile['kind']): AssetFile => ({ path, kind, size: 1, mtime: 0 });
  expect(canCompress(file('a.glb', 'model'))).toBe(true);
  expect(canCompress(file('a.gltf', 'model'))).toBe(false);
  expect(canCompress(file('a.height.png', 'terrain'))).toBe(false);
});

// ───────── 改引用、換檔 ─────────

/** 掃描的來源（和 tools/asset-usage.ts 的 TextSource 一樣） */
interface TextSource {
  file: string;
  asset: string | null;
  text: string;
}
type Bytes = Uint8Array & { toString(encoding: string): string };
interface FsApi {
  existsSync(path: string): boolean;
  mkdirSync(path: string, options: { recursive: boolean }): void;
  mkdtempSync(prefix: string): string;
  readFileSync(path: string, encoding: string): string;
  readdirSync(path: string): string[];
  rmSync(path: string, options?: { recursive?: boolean; force?: boolean }): void;
  statSync(path: string): { mtimeMs: number };
  writeFileSync(path: string, text: string, encoding?: string): void;
}
/** Node 的模組與 tools/ 用變數載入：型別檢查不包含它們（專案沒有裝 Node 的型別） */
const node = async <T>(id: string): Promise<T> => (await import(/* @vite-ignore */ id)) as T;
let fs: FsApi;
let tmp = '';
let toBytes: (text: string) => Bytes;
let planRenames: (
  paths: string[],
  sources: TextSource[],
  items: { path: string; to: string }[],
) => CompressPlan & { texts: Map<string, string> };
let enableKtx2: (text: string) => string | null | undefined;
type Items = { path: string; to: string; token: string; mtime: number }[];
let applyCompress: (
  dir: string,
  pub: string,
  items: Items,
  ktx2: boolean,
  take: (token: string) => Bytes | undefined,
) => Promise<TrashEntry>;
let restoreAssets: (dir: string, pub: string, id: string) => Promise<void>;

beforeAll(async () => {
  fs = await node<FsApi>('node:fs');
  tmp = (await node<{ tmpdir(): string }>('node:os')).tmpdir();
  const { Buffer } = await node<{ Buffer: { from(text: string, encoding: string): Bytes } }>('node:buffer');
  toBytes = (text) => Buffer.from(text, 'latin1');
  ({ planRenames, enableKtx2 } = await node<{ planRenames: typeof planRenames; enableKtx2: typeof enableKtx2 }>(
    '../tools/asset-rename',
  ));
  ({ applyCompress, restoreAssets } = await node<{
    applyCompress: typeof applyCompress;
    restoreAssets: typeof restoreAssets;
  }>('../tools/asset-trash'));
});

describe('換副檔名時改引用', () => {
  const code = (text: string, file = 'src/main.ts'): TextSource => ({ file, asset: null, text });
  const asset = (path: string, text: string): TextSource => ({ file: `public/${path}`, asset: path, text });
  const plan = (paths: string[], sources: TextSource[], path = 'works/a.png', to = 'works/a.webp') => {
    const p = planRenames(paths, sources, [{ path, to }]);
    return { ...p.items[0], texts: Object.fromEntries(p.texts) };
  };

  test('完整路徑、相對路徑、編碼過的都改；同名的別的檔案不改', () => {
    const r = plan(
      ['works/a b.png', 'other/a b.png'],
      [
        code("load('works/a b.png');\nload('other/a b.png'); // xa b.png"),
        asset('works/list.json', '["a%20b.png", "../other/a b.png"]'),
      ],
      'works/a b.png',
      'works/a b.webp',
    );
    expect(r.blocked).toBeNull();
    expect(r.texts).toEqual({
      'src/main.ts': "load('works/a b.webp');\nload('other/a b.png'); // xa b.png",
      'public/works/list.json': '["a%20b.webp", "../other/a b.png"]',
    });
    expect(r.edits).toEqual([
      { file: 'src/main.ts', line: 1 },
      { file: 'public/works/list.json', line: 1 },
    ]);
  });

  test('檔名列在程式裡、路徑用組的：改檔名就好；寫死副檔名的不能換', () => {
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    const open = code("const W = ['a.png', 'b.png'];\nload(`works/${file}`);");
    expect(plan(['works/a.png', 'works/b.png'], [open]).texts['src/main.ts']).toContain("['a.webp', 'b.png']");
    // biome-ignore lint/suspicious/noTemplateCurlyInString: 測試掃描程式碼文字裡的樣板字串
    const fixed = plan(['works/a.png'], [code('\nload(`works/${name}.png`);')]);
    expect(fixed.blocked).toBe('src/main.ts:2 組出的路徑寫死了 .png');
    expect(fixed.texts).toEqual({});
  });

  test('只寫檔名、又有同名的檔案：不知道是哪一個，不換', () => {
    const r = plan(['works/a.png', 'other/a.png'], [code("const FILES = ['a.png'];")]);
    expect(r.blocked).toContain('有同名的檔案');
  });

  test('KTX2：場景檔可以，介面與材質檔不行；.glb 裡的引用改不了', () => {
    const to = 'works/a.ktx2';
    const at = (path: string) => plan(['works/a.png', path], [asset(path, '"works/a.png"')], 'works/a.png', to).blocked;
    expect(at('scenes/main.xml')).toBeNull();
    expect(at('ui/hud.xml')).toContain('不能用 KTX2');
    expect(at('materials/x.material.json')).toContain('不能用 KTX2');
    expect(plan(['works/a.png', 'm.glb'], [asset('m.glb', '"works/a.png"')]).blocked).toContain('改不了');
  });

  test('一次換好幾個：同一個檔案的引用一起改', () => {
    const r = planRenames(
      ['a.png', 'b.png'],
      [code("['a.png', 'b.png']")],
      [
        { path: 'a.png', to: 'a.webp' },
        { path: 'b.png', to: 'b.webp' },
      ],
    );
    expect(r.texts.get('src/main.ts')).toBe("['a.webp', 'b.webp']");
  });

  test('幫遊戲開啟 KTX2：加 import 與設定；已經有的、看不懂的不動', () => {
    const src = "import { AssetPlugin } from '@engine/assets';\n// use(new AssetPlugin());\nuse(new AssetPlugin());\n";
    const on = enableKtx2(src)!;
    expect(on).toBe(
      "import { AssetPlugin } from '@engine/assets';\nimport ktx2 from '@engine/assets/ktx2';\n// use(new AssetPlugin());\nuse(new AssetPlugin({ ktx2 }));\n",
    );
    expect(enableKtx2(on)).toBeNull();
    expect(enableKtx2(src.replace('new AssetPlugin());\n', "new AssetPlugin({ baseUrl: '/x' }));\n"))).toContain(
      'new AssetPlugin(',
    );
    expect(
      enableKtx2(src.replace(/use\(new AssetPlugin\(\)\);\n$/, 'use(new AssetPlugin(options));\n')),
    ).toBeUndefined();
  });
});

describe('換掉原檔、復原', () => {
  let dir = '';
  let pub = '';
  const write = (path: string, text: string) => {
    fs.mkdirSync(`${dir}/${path}`.replace(/\/[^/]*$/, ''), { recursive: true });
    fs.writeFileSync(`${dir}/${path}`, text, 'latin1');
  };
  const read = (path: string) => fs.readFileSync(`${dir}/${path}`, 'latin1');
  const item = (path: string, to = path) => ({
    path,
    to,
    token: to,
    mtime: fs.statSync(`${pub}/${path}`).mtimeMs,
  });
  const results: Record<string, string> = {
    't/a.webp': 'RIFF0000WEBPnew',
    't/a.ktx2': '\xabKTX 20\xbbnew',
    'm.glb': 'glTFnew',
  };
  const take = (token: string) => (results[token] ? toBytes(results[token]) : undefined);
  const MAIN =
    "import { AssetPlugin } from '@engine/assets';\nuse(new AssetPlugin());\nload('t/a.png'); load('m.glb');\n";
  beforeEach(() => {
    dir = fs.mkdtempSync(`${tmp}/hero-compress-`);
    pub = `${dir}/public`;
    write('src/main.ts', MAIN);
    write('public/t/a.png', 'png');
    write('public/m.glb', 'glb');
  });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  test('換檔、改引用、復原後和原本一模一樣', async () => {
    const entry = await applyCompress(dir, pub, [item('t/a.png', 't/a.webp'), item('m.glb')], false, take);
    expect(fs.existsSync(`${pub}/t/a.png`)).toBe(false);
    expect([read('public/t/a.webp'), read('public/m.glb')]).toEqual([results['t/a.webp'], 'glTFnew']);
    expect(read('src/main.ts')).toBe(MAIN.replace('a.png', 'a.webp'));
    await restoreAssets(dir, pub, entry.id);
    expect([read('public/t/a.png'), read('public/m.glb'), read('src/main.ts')]).toEqual(['png', 'glb', MAIN]);
    expect(fs.existsSync(`${pub}/t/a.webp`)).toBe(false);
    expect(fs.existsSync(`${dir}/.asset-trash`)).toBe(false);
  });

  test('KTX2：順便開啟遊戲的支援；復原時只改回檔名', async () => {
    const entry = await applyCompress(dir, pub, [item('t/a.png', 't/a.ktx2')], true, take);
    expect(read('src/main.ts')).toContain("new AssetPlugin({ ktx2 }));\nload('t/a.ktx2')");
    await restoreAssets(dir, pub, entry.id);
    expect(read('src/main.ts')).toContain("new AssetPlugin({ ktx2 }));\nload('t/a.png')");
  });

  test('壓縮後又改過：不復原，什麼都不動', async () => {
    const entry = await applyCompress(dir, pub, [item('m.glb')], false, take);
    write('public/m.glb', 'glTFedited');
    await expect(restoreAssets(dir, pub, entry.id)).rejects.toThrow('又改過');
    expect(read('public/m.glb')).toBe('glTFedited');
  });

  test('不能換的整批不動：結果過期、內容不對、原檔改過、目標已存在、換到別的位置', async () => {
    const all = () => [item('t/a.png', 't/a.webp')];
    const go = (items: Items, get = take) => applyCompress(dir, pub, items, false, get);
    await expect(go(all(), () => undefined)).rejects.toThrow('過期');
    await expect(go(all(), () => toBytes('<html>'))).rejects.toThrow('內容不對');
    await expect(go([{ ...all()[0], mtime: 1 }])).rejects.toThrow('改過');
    await expect(go([{ ...all()[0], to: '../a.webp' }])).rejects.toThrow('不能存成');
    await expect(go([{ ...all()[0], to: 't/a.ts' }])).rejects.toThrow('不能存成');
    write('public/t/a.webp', 'mine');
    await expect(go(all())).rejects.toThrow('已經有 t/a.webp');
    expect([read('public/t/a.png'), read('public/t/a.webp'), read('src/main.ts')]).toEqual(['png', 'mine', MAIN]);
    expect(fs.readdirSync(dir).sort()).toEqual(['public', 'src']);
  });
});
