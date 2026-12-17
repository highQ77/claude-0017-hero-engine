/**
 * 程序生成配合地形（src/procgen/ground.ts、賽道的 terrain 參數）：
 * 整平的權重與套用、清植被；賽道「平的（地形讓路）」與「跟著地形起伏」；烘焙的地形實體；中心線的高度。
 */
import { describe, expect, test } from 'vitest';
import {
  type GroundEdit,
  type TrackLayout,
  TrackPath,
  applyGroundEdit,
  bakeProcgen,
  clearGroundEdit,
  createProcgenLevel,
  generateLayout,
  generatorOf,
  groundEditDistance,
  groundFromHeights,
  groundWeight,
  parseProcgenFile,
  resolveParams,
  terrainParam,
} from '../src/procgen';
import { parseSceneFile } from '../src/scene';
import { sceneXmlToData } from '../src/scene/SceneXml';
import { ChannelMap, Heightmap } from '../src/terrain';

/** 起伏的地形：400 × 400 公尺、201 × 201 格點，高度 5～35 公尺 */
function hills(): Heightmap {
  const hm = new Heightmap(201, 201, 400, 400);
  for (let r = 0; r < hm.rows; r++)
    for (let c = 0; c < hm.cols; c++) {
      const x = hm.xOf(c);
      const z = hm.zOf(r);
      hm.data[r * hm.cols + c] = 20 + 10 * Math.sin(x / 37) + 5 * Math.cos(z / 23);
    }
  return hm;
}

const SRC = 'terrain/hills.terrain.json';

const trackFile = (params: Record<string, unknown> = {}) =>
  parseProcgenFile({
    format: 'hero-procgen',
    version: 1,
    generator: 'track',
    seed: 1,
    params: { radius: 80, trees: 40, terrain: SRC, ...params },
  });

describe('整平', () => {
  test('權重：範圍內 1、漸變的中間 0.5、範圍外 0', () => {
    expect(groundWeight(3, 5, 10)).toBe(1);
    expect(groundWeight(10, 5, 10)).toBeCloseTo(0.5, 5);
    expect(groundWeight(15, 5, 10)).toBe(0);
    expect(groundWeight(40, 5, 0)).toBe(0);
  });

  test('沿著線壓到目標高度，漸變的地方在中間，遠的地方不變', () => {
    const hm = new Heightmap(101, 101, 100, 100);
    hm.data.fill(10);
    const edit: GroundEdit = {
      src: SRC,
      offset: [0, 0, 0],
      px: [-30, 30],
      pz: [0, 0],
      py: [2, 2],
      closed: false,
      flat: 4,
      falloff: 10,
      clear: 6,
    };
    const changed = applyGroundEdit(hm, edit);
    expect(changed).toBeGreaterThan(0);
    expect(hm.sample(0, 0)).toBeCloseTo(2, 5);
    expect(hm.sample(0, 3)).toBeCloseTo(2, 5);
    expect(hm.sample(0, 9)).toBeCloseTo(6, 1); // 漸變的中間：一半
    expect(hm.sample(0, 20)).toBe(10);
    // 地形放在別的地方：生成器的座標換成地形的座標，高度也扣掉地形的 y
    const moved = new Heightmap(101, 101, 100, 100);
    moved.data.fill(10);
    applyGroundEdit(moved, { ...edit, offset: [20, -5, 0] });
    expect(moved.sample(-20, 0)).toBeCloseTo(7, 5); // 生成器的 (0, 0)、高度 2 → 地形自己的高度 7
  });

  test('清掉線附近的植被；一點離線多遠', () => {
    const map = new ChannelMap(51, 51, 100, 100);
    map.data.fill(200);
    const edit: GroundEdit = {
      src: SRC,
      offset: [0, 0, 0],
      px: [-40, 40],
      pz: [0, 0],
      py: [0, 0],
      closed: false,
      flat: 4,
      falloff: 10,
      clear: 6,
    };
    expect(clearGroundEdit(map, edit)).toBeGreaterThan(0);
    expect(map.sample(0, 0, 0)).toBe(0);
    expect(map.sample(0, 30, 2)).toBeCloseTo(200 / 255, 3);
    expect(groundEditDistance(edit, 0, 7)).toBeCloseTo(7, 5);
    expect(groundEditDistance(edit, 50, 0)).toBeCloseTo(10, 5);
  });
});

describe('賽道配合地形', () => {
  const hm = hills();
  const ground = groundFromHeights(hm, SRC);

  test('參數裡的地形檔案；沒有載入地形時當成平地並提醒', () => {
    const gen = generatorOf('track')!;
    expect(terrainParam(gen.params, resolveParams(gen.params, { terrain: SRC }))).toBe(SRC);
    expect(terrainParam(gen.params, resolveParams(gen.params, {}))).toBeNull();
    const g = generateLayout({ generator: 'track', seed: 1, params: { terrain: SRC } });
    expect((g.layout as TrackLayout).terrain).toBeNull();
    expect(g.issues.some((i) => i.message.includes('還沒有載入地形'))).toBe(true);
    // 沒有 terrain 參數：和以前一樣（沒有整平、有圓形地面）
    const plain = bakeProcgen(
      parseProcgenFile({ format: 'hero-procgen', version: 1, generator: 'track', seed: 1 }),
      'p',
    );
    expect(plain.ground).toBeUndefined();
    expect(plain.prefab.entities.some((e) => e.id === 'ground')).toBe(true);
  });

  test('平的：賽道在 0，地形往下移、沿著賽道整平；樹在讓路後的地面上', () => {
    const file = trackFile();
    const g = generateLayout({ ...file, ground });
    const layout = g.layout as TrackLayout;
    expect(g.issues.filter((i) => i.level === 'error')).toEqual([]);
    expect(layout.path.hasHeights).toBe(false);
    const t = layout.terrain!;
    expect(t.src).toBe(SRC);
    expect(t.offset[1]).toBeLessThan(-10); // 地面平均 20 公尺左右：地形往下移
    expect(t.outside).toBe(0);
    for (const tree of layout.trees) expect(tree.y).toBeCloseTo(t.groundAt(tree.x, tree.z), 2);

    const bake = bakeProcgen(file, 'hills', { ground });
    expect(bake.groundOut).toBe('procgen/hills/terrain.terrain.json');
    const prefab = parseSceneFile(sceneXmlToData(bake.files[0].data as string));
    const terrain = prefab.entities.find((e) => e.id === 'terrain')!;
    expect(terrain.components?.Terrain).toEqual({ src: 'procgen/hills/terrain.terrain.json' });
    expect(terrain.components?.Transform).toEqual({ position: t.offset });
    expect(prefab.entities.some((e) => e.id === 'ground')).toBe(false);

    // 套用到高度圖：賽道上的地面在 0（地形的 y 加回去）
    const edited = hm.clone();
    applyGroundEdit(edited, bake.ground!);
    const p = layout.path;
    for (const i of [0, 40, 120, 200]) {
      const right = p.rightOf(i);
      for (const lateral of [0, p.wall * 0.9, -p.wall]) {
        const x = p.px[i] + right[0] * lateral;
        const z = p.pz[i] + right[1] * lateral;
        expect(edited.sample(x - t.offset[0], z - t.offset[2]) + t.offset[1]).toBeCloseTo(0, 1);
      }
    }
  });

  test('跟著地形起伏：路面有高度、不超過最大坡度；track.json 存高度；查詢回傳高度與坡度', () => {
    const file = trackFile({ elevation: 'follow', maxGrade: 6 });
    const g = generateLayout({ ...file, ground });
    const layout = g.layout as TrackLayout;
    const path = layout.path;
    expect(path.hasHeights).toBe(true);
    let lo = Infinity;
    let hi = -Infinity;
    for (const v of path.py) {
      lo = Math.min(lo, v);
      hi = Math.max(hi, v);
    }
    expect(hi - lo).toBeGreaterThan(2);
    expect(path.maxGrade()).toBeLessThanOrEqual(0.06 + 0.002);
    expect(g.issues.filter((i) => i.level === 'error')).toEqual([]);

    // 存成 JSON 再讀回來，高度一樣
    const json = path.toJSON();
    expect(json.py?.length).toBe(path.count);
    const back = TrackPath.fromJSON(JSON.parse(JSON.stringify(json)));
    expect(back.heightAt(123)).toBeCloseTo(path.heightAt(123), 2);
    // 投影：中心線上的點高度一樣，坡度和前後的高度差一致
    const at = path.pointAt(200, 2);
    const q = path.project(at.x, at.z);
    expect(q.y).toBeCloseTo(path.heightAt(q.s), 1);
    const slope = (path.heightAt(q.s + 1) - path.heightAt(q.s - 1)) / 2;
    expect(q.grade).toBeCloseTo(slope, 2);

    // 烘焙：整平的高度跟著路面；發車格、門架在路面上
    const bake = bakeProcgen(file, 'hills', { ground });
    expect(bake.ground!.py).toEqual(Array.from(path.py));
    const gantry = bake.prefab.entities.find((e) => e.id === 'gantry')!;
    const pos = (gantry.components!.Transform as { position: number[] }).position;
    expect(pos[1]).toBeCloseTo(path.py[0], 1);

    // 沒有高度的舊檔案：讀回來都是 0
    const flat = TrackPath.fromJSON({ ...json, py: undefined });
    expect(flat.hasHeights).toBe(false);
    expect(flat.project(at.x, at.z).y).toBe(0);
  });

  test('執行時生成也有整平的要求', () => {
    const level = createProcgenLevel(trackFile(), { ground });
    expect(level.ground?.closed).toBe(true);
    expect(level.ground?.src).toBe(SRC);
    level.dispose();
  });
});
