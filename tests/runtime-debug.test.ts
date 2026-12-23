/** 執行期檢查器：遊戲端回答的內容、改元件的值，以及檢查器的實體清單 */
import { describe, expect, test } from 'vitest';
import { Color, Matrix4, Quaternion, Vector2, Vector3 } from 'three';
import { Engine } from '../src/core';
import { EcsPlugin, define } from '../src/ecs';
import { Name, ScenePlugin, Transform } from '../src/scene';
import { createRuntimeDebug, encodeDebugValue, setDebugValue } from '../src/scene/runtimeDebug';
import { isGamePage } from '../src/editors/runtime-inspector/link';
import { treeRows } from '../src/editors/runtime-inspector/tree';
import { fakeScheduler } from './helpers';

const Health = define.component('Health', () => ({ hp: 100, target: -1, tint: new Color('#ff0000') }));
const Player = define.tag('Player');

function setup() {
  const engine = new Engine({ scheduler: fakeScheduler().scheduler, pauseOnHidden: false });
  const ecs = new EcsPlugin();
  const scene = new ScenePlugin();
  engine.use(ecs).use(scene);
  return {
    engine,
    ecs,
    world: ecs.world,
    scene,
    debug: createRuntimeDebug(engine, ecs, scene.hierarchy, scene.scenes),
  };
}

describe('元件的值 → 送給檢查器的樣子', () => {
  test('數字、文字、向量、旋轉（度）、顏色、巢狀物件；其他只有說明', () => {
    expect(encodeDebugValue(new Vector2(1, 2))).toEqual({ t: 'vec', v: [1, 2] });
    const q = encodeDebugValue(new Quaternion().setFromAxisAngle(new Vector3(0, 1, 0), Math.PI / 2));
    expect(q.t).toBe('rotation');
    expect((q as { v: number[] }).v[1]).toBeCloseTo(90);
    expect(encodeDebugValue(new Color('#3366ff'))).toEqual({ t: 'color', v: '#3366ff' });
    expect(encodeDebugValue({ a: [1, 'x'], m: new Matrix4(), f: () => 1, n: null, s: new Set([1]) })).toEqual({
      t: 'object',
      more: 0,
      fields: [
        [
          'a',
          {
            t: 'array',
            more: 0,
            items: [
              { t: 'number', v: 1 },
              { t: 'string', v: 'x' },
            ],
          },
        ],
        ['m', { t: 'other', v: 'Matrix4' }],
        ['f', { t: 'other', v: '函式' }],
        ['n', { t: 'other', v: 'null' }],
        ['s', { t: 'other', v: 'Set（1 項）' }],
      ],
    });
  });

  test('很長的陣列只送前面的；互相指來指去的物件不會無限遞迴，結果都能複製', () => {
    const long = encodeDebugValue(Array.from({ length: 1000 }, (_, i) => i));
    expect(long).toMatchObject({ t: 'array', more: 940 });
    const loop: Record<string, unknown> = { f: () => 0 };
    loop.self = loop;
    expect(() => structuredClone(encodeDebugValue(loop))).not.toThrow();
  });
});

describe('改元件的值', () => {
  test('向量、旋轉、顏色改原本的物件；一般的值直接換', () => {
    const position = new Vector3(1, 2, 3);
    const data = { position, rotation: new Quaternion(), color: new Color(), hp: 1, on: false };
    setDebugValue(data, ['position'], [4, 5, 6]);
    setDebugValue(data, ['rotation'], [0, 90, 0]);
    setDebugValue(data, ['color'], '#00ff00');
    setDebugValue(data, ['hp'], 7);
    setDebugValue(data, ['on'], true);
    expect(data.position).toBe(position);
    expect(position.toArray()).toEqual([4, 5, 6]);
    expect(data.rotation.y).toBeCloseTo(Math.SQRT1_2);
    expect(data.color.getHexString()).toBe('00ff00');
    expect([data.hp, data.on]).toEqual([7, true]);
  });

  test('共用的材質描述換成新的一份，別的實體不受影響', () => {
    const shared = { standard: { color: '#fff', roughness: 1 } };
    const a = { material: shared };
    const b = { material: shared };
    setDebugValue(a, ['material', 'standard', 'roughness'], 0.2);
    expect(a.material).toEqual({ standard: { color: '#fff', roughness: 0.2 } });
    expect(b.material).toBe(shared);
    expect(shared.standard.roughness).toBe(1);
  });

  test('種類不對、沒有的欄位、不能改的欄位都拒絕，不會改到', () => {
    const data = { hp: 1, p: new Vector3(), f: null as unknown };
    expect(() => setDebugValue(data, ['hp'], 'x')).toThrow('不能改');
    expect(() => setDebugValue(data, ['hp'], Number.NaN)).toThrow('有限');
    expect(() => setDebugValue(data, ['p'], [1, 2])).toThrow('3 個數字');
    expect(() => setDebugValue(data, ['nope'], 1)).toThrow('沒有「nope」');
    expect(() => setDebugValue(data, ['constructor', 'name'], 'x')).toThrow('沒有');
    expect(() => setDebugValue(data, ['f'], 1)).toThrow('不能改');
    expect(data).toEqual({ hp: 1, p: new Vector3(), f: null });
  });
});

describe('回答檢查器', () => {
  test('實體清單：名稱、父子、元件；沒變時回 null', () => {
    const { world, scene, debug } = setup();
    const a = world.spawn([Name, { value: '玩家' }], Transform, Player);
    const b = world.spawn(Transform);
    scene.hierarchy.setParent(b, a);
    const tree = debug.tree({})!;
    const row = tree.entities.find((x) => x.e === a)!;
    expect(row).toMatchObject({ name: '玩家', parent: null });
    expect(row.c.map((i) => tree.types[i]).sort()).toEqual(['Name', 'Player', 'Transform']);
    expect(tree.entities.find((x) => x.e === b)!.parent).toBe(a);
    expect(debug.tree({ hash: tree.hash })).toBeNull();
    // 數值變了不用重送，實體變了才要
    world.get(b, Transform)!.position.x = 5;
    expect(debug.tree({ hash: tree.hash })).toBeNull();
    world.destroy(b);
    expect(debug.tree({ hash: tree.hash })!.entities).toHaveLength(1);
  });

  test('看、改元件；指向別的實體的欄位會標出來', () => {
    const { world, debug } = setup();
    const other = world.create();
    const e = world.spawn(Health.with({ target: other }), Player);
    const list = debug.entity({ e })!.components;
    expect(list.map((c) => c.name).sort()).toEqual(['Health', 'Player']);
    const health = list.find((c) => c.name === 'Health')!.value as { fields: [string, unknown][] };
    expect(Object.fromEntries(health.fields).target).toEqual({ t: 'number', v: other, entity: true });
    expect(debug.set({ e, component: 'Health', path: ['hp'], value: 5 })).toEqual({
      value: { t: 'number', v: 5 },
      file: null,
    });
    expect(world.get(e, Health)!.hp).toBe(5);
    expect(() => debug.set({ e, component: 'SceneMember', path: ['scene'], value: 'x' })).toThrow('不能在這裡改');
    expect(() => debug.set({ e, component: 'Nope', path: ['x'], value: 1 })).toThrow('沒有元件「Nope」');
    world.destroy(e);
    expect(debug.entity({ e })).toBeNull();
    expect(() => debug.set({ e, component: 'Health', path: ['hp'], value: 5 })).toThrow('已經銷毀');
  });

  test('暫停、逐幀、時間縮放、系統開關、外掛與資源', () => {
    const { engine, debug } = setup();
    engine.start();
    debug.control({ action: 'pause' });
    const { frame } = debug.info({});
    debug.control({ action: 'step' });
    debug.control({ action: 'timeScale', value: 0.5 });
    debug.system({ name: 'transform', enabled: false });
    const info = debug.info({});
    expect(info).toMatchObject({ state: 'paused', frame: frame + 1, timeScale: 0.5 });
    expect(info.systems.find((s) => s.name === 'transform')).toMatchObject({ enabled: false, phase: 'lateUpdate' });
    expect(info.plugins).toEqual([
      { name: 'ecs', dependencies: [] },
      { name: 'scene', dependencies: ['ecs'] },
    ]);
    expect(info.resources.length).toBeGreaterThan(0);
    for (const r of info.resources) expect(() => structuredClone(debug.resource({ name: r.name }))).not.toThrow();
    expect(() => debug.resource({ name: 'nope' })).toThrow('沒有資源');
  });
});

describe('檢查器的實體清單', () => {
  const tree = {
    hash: '',
    types: ['Name', 'Transform', 'Camera', 'Light'],
    entities: [
      { e: 1, parent: null, name: '舞台', scene: 'a', c: [0, 1] },
      { e: 2, parent: 1, name: '', scene: 'a', c: [1, 2] },
      { e: 3, parent: 2, name: '燈', scene: 'a', c: [0, 1, 3] },
      { e: 4, parent: 99, name: '孤兒', scene: '', c: [0] },
    ],
  };
  const show = (filter: string, collapsed: number[] = []) =>
    treeRows(tree, filter, new Set(collapsed)).map((r) => `${'-'.repeat(r.depth)}${r.label}${r.dim ? '?' : ''}`);

  test('父子、沒有名稱時用元件、父節點不在時當作最上層', () => {
    expect(show('')).toEqual(['舞台', '-Camera', '--燈', '孤兒']);
    expect(show('', [1])).toEqual(['舞台', '孤兒']);
  });

  test('搜尋名稱、元件、編號：留下上層；收起來的也找得到', () => {
    expect(show('light', [1])).toEqual(['舞台?', '-Camera?', '--燈']);
    expect(show('#4')).toEqual(['孤兒']);
    expect(show('camera light')).toEqual([]);
  });

  test('編輯器、手冊的頁面不算遊戲', () => {
    expect(isGamePage('/')).toBe(true);
    expect(isGamePage('/?scene=orbit')).toBe(true);
    expect(isGamePage('/s3d-editor.html?file=a')).toBe(false);
    expect(isGamePage('/doc/index.html')).toBe(false);
  });
});
