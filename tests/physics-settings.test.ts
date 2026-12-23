/**
 * 物理設定檔（碰撞層、物理材質、重力）：格式檢查、換算、套用到碰撞體（主執行緒與 Worker 一樣）、
 * 設定改了不重建碰撞體、射線的 layers、場景檔讀寫。
 */
import { afterEach, beforeAll, describe, expect, test, vi } from 'vitest';
import {
  Collider,
  type CollisionEvent,
  type PhysicsSettings,
  RigidBody,
  collision,
  load,
  registerPhysicsSettings,
} from '../src/physics';
import {
  checkPhysicsSettings,
  createPhysicsSettings,
  parsePhysicsSettings,
  resolvePhysicsSettings,
  stringifyPhysicsSettings,
} from '../src/physics/physicsSettings';
import { colliderCodec } from '../src/physics/sceneCodecs';
import { Transform, parseSceneFile, stringifySceneXml } from '../src/scene';
import { FakeWorker, fake, setupPhysics } from './fakePhysicsWorker';

beforeAll(async () => {
  await load.rapier();
});
afterEach(() => {
  vi.unstubAllGlobals();
  fake.workers = [];
  registerPhysicsSettings(null);
});

const make = (over: Partial<PhysicsSettings> = {}): PhysicsSettings => ({
  format: 'hero-physics',
  version: 1,
  layers: ['default', 'player', 'enemy', 'ghost'],
  ...over,
});

describe('格式', () => {
  test('新的設定、寫出再讀回來一樣；collide 不寫、左右順序整理過', () => {
    expect(checkPhysicsSettings(createPhysicsSettings())).toEqual([]);
    const file = make({
      pairs: { 'enemy|player': 'overlap', 'ghost|ghost': 'ignore', 'default|player': 'collide' },
      materials: { ice: { friction: 0.02, frictionCombine: 'min', restitutionCombine: 'average' } },
    });
    const text = stringifyPhysicsSettings(file);
    const back = parsePhysicsSettings(text);
    expect(back.pairs).toEqual({ 'player|enemy': 'overlap', 'ghost|ghost': 'ignore' });
    expect(back.materials).toEqual({ ice: { friction: 0.02, restitution: 0, frictionCombine: 'min' } });
    expect(stringifyPhysicsSettings(back)).toBe(text);
    expect(text).toContain('"gravity": [0, -9.81, 0]');
  });

  test('一次列出全部錯誤', () => {
    const errors = checkPhysicsSettings({
      format: 'x',
      version: 1,
      gravity: [0, 1],
      layers: ['player', 'player', '1a'],
      pairs: { 'player|nobody': 'collide', a: 'ignore', 'player|player': 'maybe' },
      materials: { ice: { friction: -1, bounce: 1, frictionCombine: 'sum' } },
      defaults: { layer: 'zzz', material: 'nope' },
      extra: 1,
    });
    for (const part of [
      'extra',
      'format',
      'gravity',
      '"default"',
      '「player」重複',
      '"1a"',
      'nobody',
      'pairs「a」',
      'maybe',
      'friction 要是',
      'bounce',
      'frictionCombine',
      'zzz',
      'nope',
    ])
      expect(errors.join('\n')).toContain(part);
    expect(checkPhysicsSettings(make({ pairs: { 'player|enemy': 'ignore', 'enemy|player': 'overlap' } }))).toHaveLength(
      1,
    );
    const many = ['default', ...Array.from({ length: 16 }, (_, i) => `l${i}`)];
    expect(checkPhysicsSettings(make({ layers: many })).join()).toContain('最多 16');
    expect(() => parsePhysicsSettings('{')).toThrow('JSON');
  });

  test('換算成群組：對稱、三種狀態', () => {
    const r = resolvePhysicsSettings(make({ pairs: { 'player|enemy': 'overlap', 'ghost|player': 'ignore' } }));
    const hits = (a: string, b: string, k: 'collision' | 'solver') => {
      const x = r.layers.get(a)![k];
      const y = r.layers.get(b)![k];
      return ((x >>> 16) & y & 0xffff) !== 0 && ((y >>> 16) & x & 0xffff) !== 0;
    };
    for (const [a, b, c, s] of [
      ['player', 'enemy', true, false],
      ['player', 'ghost', false, false],
      ['enemy', 'ghost', true, true],
      ['player', 'player', true, true],
    ] as const)
      for (const [x, y] of [
        [a, b],
        [b, a],
      ]) {
        expect(hits(x, y, 'collision'), `${x}|${y}`).toBe(c);
        expect(hits(x, y, 'solver'), `${x}|${y}`).toBe(s);
      }
  });
});

describe.each([
  ['主執行緒', false],
  ['Worker', true],
])('套用到碰撞體（%s）', (_name, worker) => {
  const setup = async (file: PhysicsSettings | null, options = {}) => {
    if (worker) vi.stubGlobal('Worker', FakeWorker);
    registerPhysicsSettings(file);
    const s = await setupPhysics(worker, options);
    expect(s.physics.inWorker).toBe(worker);
    const ball = (x: number, extra: Parameters<typeof Collider.with>[0] = {}) =>
      s.spawnAt(x, 1, 0, RigidBody.with({}), Collider.with({ shape: 'sphere', radius: 0.3, ...extra }));
    const y = (e: ReturnType<typeof ball>) => s.world.require(e, Transform).position.y;
    return { ...s, ball, y };
  };

  test('碰撞、只偵測（穿過去但有事件）、不碰撞（沒有事件）；程式給的 groups 優先', async () => {
    const s = await setup(make({ pairs: { 'default|enemy': 'overlap', 'default|ghost': 'ignore' } }));
    s.floor();
    const events: CollisionEvent[] = [];
    s.physics.onCollision((e) => events.push(e));
    const player = s.ball(0, { layer: 'player' });
    const enemy = s.ball(2, { layer: 'enemy' });
    const ghost = s.ball(4, { layer: 'ghost' });
    const manual = s.ball(6, { layer: 'ghost', groups: collision.groups([3], [0]) });
    await s.run(1);
    expect(s.y(player)).toBeCloseTo(0.3, 1);
    expect(s.y(enemy)).toBeLessThan(-1);
    expect(s.y(ghost)).toBeLessThan(-1);
    const touched = (e: number) => events.some((v) => v.started && (v.a === e || v.b === e));
    expect([player, enemy, ghost].map(touched)).toEqual([true, true, false]);
    // 地板（default）的群組不收 3 號：兩邊都要允許才會碰
    expect(s.y(manual)).toBeLessThan(-1);
  });

  test('改設定：既有的碰撞體直接更新，不重建；睡著的也會掉下去', async () => {
    const s = await setup(make());
    s.floor();
    const b = s.ball(0, { layer: 'enemy' });
    await s.run(2.5);
    const before = s.physics.colliderOf(b);
    expect(s.y(b)).toBeCloseTo(0.3, 1);
    registerPhysicsSettings(make({ pairs: { 'default|enemy': 'ignore' } }));
    await s.run(1);
    expect(s.physics.colliderOf(b)).toBe(before);
    expect(s.y(b)).toBeLessThan(-1);
  });

  test('改地板的物理材質：上面睡著的箱子會醒來滑下去', async () => {
    const file = (friction: number) => make({ materials: { ground: { friction, frictionCombine: 'min' } } });
    const s = await setup(file(1));
    const slope = s.spawnAt(0, 0, 0, Collider.with({ halfExtents: { x: 20, y: 0.5, z: 5 }, material: 'ground' }));
    s.world.require(slope, Transform).rotation.set(0, 0, Math.sin(-Math.PI / 24), Math.cos(Math.PI / 24));
    const box = s.spawnAt(
      0,
      0.95,
      0,
      RigidBody.with({}),
      Collider.with({ halfExtents: { x: 0.4, y: 0.4, z: 0.4 }, friction: 1 }),
    );
    const x = () => s.world.require(box, Transform).position.x;
    await s.run(4);
    const rest = x();
    await s.run(0.5);
    expect(x()).toBeCloseTo(rest, 3);
    registerPhysicsSettings(file(0));
    await s.run(1);
    expect(x()).toBeGreaterThan(rest + 0.5);
  });

  test('物理材質：蓋過自己的彈性、摩擦；合併規則', async () => {
    const s = await setup(
      make({
        materials: {
          rubber: { friction: 1, restitution: 0.9, restitutionCombine: 'max' },
          ice: { friction: 0, frictionCombine: 'min' },
        },
      }),
    );
    s.floor();
    const rubber = s.ball(0, { material: 'rubber', restitution: 0 });
    const plain = s.ball(2);
    // 滑動：同樣的初速，冰的不減速
    const box = (x: number, material: string) =>
      s.spawnAt(
        x,
        0.25,
        3,
        RigidBody.with({}),
        Collider.with({ halfExtents: { x: 0.25, y: 0.25, z: 0.25 }, material }),
      );
    const ice = box(0, 'ice');
    const wood = box(3, '');
    await s.run(1 / 30);
    for (const e of [ice, wood]) s.physics.setLinearVelocity(e, { x: 0, y: 0, z: 3 });
    let top = 0;
    let plainTop = 0;
    for (let i = 0; i < 12; i++) {
      await s.run(0.1);
      if (i > 4) {
        top = Math.max(top, s.y(rubber));
        plainTop = Math.max(plainTop, s.y(plain));
      }
    }
    expect(top).toBeGreaterThan(0.7);
    expect(plainTop).toBeLessThan(0.4);
    const z = (e: typeof ice) => s.world.require(e, Transform).position.z;
    expect(z(ice)).toBeGreaterThan(6);
    expect(z(wood)).toBeLessThan(4.5);
  });

  test('重力：設定檔、改了更新；建立時給的 gravity 優先', async () => {
    const s = await setup(make({ gravity: [0, -1, 0] }));
    const b = s.ball(0);
    await s.run(1);
    expect(s.y(b)).toBeGreaterThan(0.3);
    expect(s.y(b)).toBeLessThan(0.7);
    registerPhysicsSettings(make({ gravity: [0, 5, 0] }));
    await s.run(1);
    expect(s.y(b)).toBeGreaterThan(1);
    // 遊戲自己改的重力：設定檔改別的東西時不蓋掉
    s.physics.gravity = { x: 0, y: 0, z: 0 };
    registerPhysicsSettings(make({ gravity: [0, 5, 0], layers: ['default'] }));
    expect(s.physics.gravity.y).toBe(0);
    const own = await setup(make({ gravity: [0, 5, 0] }), { gravity: { x: 0, y: -3, z: 0 } });
    expect(own.physics.gravity.y).toBe(-3);
  });
});

describe('相容與查詢', () => {
  test('沒有設定檔：和以前一樣（全部碰撞、用自己的摩擦與彈性）；settings: false 不看登記的設定', async () => {
    const s = await setupPhysics(false);
    expect(s.physics.settings).toBeNull();
    const e = s.spawnAt(0, 0, 0, Collider.with({ friction: 0.7, restitution: 0.2 }));
    s.physics.flush();
    const c = s.physics.colliderOf(e)!;
    expect([c.collisionGroups(), c.solverGroups()]).toEqual([0xffffffff, 0xffffffff]);
    expect(c.friction()).toBeCloseTo(0.7);
    expect(c.restitution()).toBeCloseTo(0.2);
    registerPhysicsSettings(make());
    expect((await setupPhysics(false, { settings: false })).physics.settings).toBeNull();
  });

  test('raycast、overlapSphere 的 layers；沒有的名稱警告一次', async () => {
    registerPhysicsSettings(make({ pairs: { 'player|player': 'ignore' } }));
    const s = await setupPhysics(false);
    const enemy = s.spawnAt(0, 0, -2, Collider.with({ layer: 'enemy' }));
    const player = s.spawnAt(0, 0, -5, Collider.with({ layer: 'player' }));
    s.physics.flush();
    const cast = (layers?: string[]) =>
      s.physics.raycast({ x: 0, y: 0, z: 0 }, { x: 0, y: 0, z: -1 }, 100, { layers })?.entity;
    expect(cast()).toBe(enemy);
    expect(cast(['player'])).toBe(player);
    expect(cast(['ghost'])).toBeUndefined();
    expect(s.physics.overlapSphere({ x: 0, y: 0, z: -3 }, 10, { layers: ['player'] })).toEqual([player]);
    expect(s.physics.layerMask(['player', 'ghost'])).toBe(0xffff000a);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    cast(['typo']);
    cast(['typo']);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  test('場景檔：layer、material 讀寫（JSON、XML）', () => {
    const data = colliderCodec.write({ ...Collider.create(), layer: 'enemy', material: 'ice' });
    expect(data).toEqual({ layer: 'enemy', material: 'ice' });
    const scene = parseSceneFile({
      format: 'hero-scene',
      version: 1,
      entities: [{ id: 'a', components: { Collider: data } }],
    });
    const xml = stringifySceneXml(scene);
    expect(xml).toContain('layer="enemy"');
    expect(parseSceneFile(xml).entities[0].components!.Collider).toEqual(data);
  });
});
