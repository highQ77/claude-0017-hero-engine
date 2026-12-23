import { afterEach, describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin, type Entity } from '../src/ecs';
import { Name, SceneCodecsKey, ScenePlugin, Transform, parseSceneFile, stringifySceneXml } from '../src/scene';
import {
  AIPlugin,
  BTEvent,
  Brain,
  NavGrid,
  PathFollower,
  SteeringAgent,
  behaviorTreeAsset,
  btNodeDefs,
  buildBehaviorTree,
  createBlackboard,
  loadBehaviorTree,
  parseBTFile,
  registerBTNode,
  stringifyBTFile,
  validateBTFile,
  type BTFile,
  type BTNodeData,
} from '../src/ai';
import { EXAMPLES, newFile } from '../src/editors/bt-editor/model';
import { fakeScheduler } from './helpers';

function setup() {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const ai = new AIPlugin();
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 1 / 30, maxDelta: 0.1, pauseOnHidden: false });
  engine.use(ecs).use(new ScenePlugin()).use(ai);
  engine.start();
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 30); i++) clock.frame(1000 / 30);
  };
  return { world: ecs.world, ai, run };
}

const file = (root: BTNodeData | null, blackboard: BTFile['blackboard'] = {}): BTFile => ({
  format: 'hero-bt',
  version: 1,
  blackboard,
  root,
});

const settle = () => new Promise((r) => setTimeout(r, 0));

afterEach(() => vi.unstubAllGlobals());

describe('行為樹檔案：格式', () => {
  test('讀取、存回：省略的欄位不寫、缺少或重複的 id 自動補上', () => {
    const warn = vi.fn();
    const f = parseBTFile(
      JSON.stringify({
        format: 'hero-bt',
        version: 1,
        blackboard: { n: { type: 'number' }, p: { type: 'vec3', default: [1, 2, 3] } },
        root: {
          type: 'sequence',
          id: 'a',
          children: [
            { type: 'wait', id: 'a', params: { seconds: 2 } },
            { type: 'log', label: '', params: {} },
          ],
        },
      }),
      warn,
    );
    expect(f.blackboard).toEqual({ n: { type: 'number', default: 0 }, p: { type: 'vec3', default: [1, 2, 3] } });
    const ids = [f.root!.id, ...f.root!.children!.map((c) => c.id)];
    expect(new Set(ids).size).toBe(3);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('重複'));
    expect(f.root!.children![1]).toEqual({ type: 'log', id: ids[2] });
    expect(parseBTFile(stringifyBTFile(f))).toEqual(f);
  });

  test('格式錯誤時說明哪裡錯', () => {
    expect(() => parseBTFile({ format: 'x' })).toThrow('不是行為樹檔案');
    expect(() => parseBTFile({ format: 'hero-bt', version: 99 })).toThrow('請更新引擎');
    expect(() => parseBTFile({ format: 'hero-bt', blackboard: { '1a': { type: 'number' } } })).toThrow('不合法');
    expect(() => parseBTFile({ format: 'hero-bt', blackboard: { a: { type: 'vec3', default: 3 } } })).toThrow(
      '[x, y, z]',
    );
    expect(() => parseBTFile({ format: 'hero-bt', root: { type: 'sequence', children: [{ id: 'x' }] } })).toThrow(
      '第 1 個子節點缺少 type',
    );
  });

  test('檢查：未知節點、子節點數量、參數、黑板欄位', () => {
    const issues = validateBTFile(
      file(
        {
          type: 'sequence',
          id: 'r',
          children: [
            { type: 'invert', id: 'inv' },
            { type: 'nope', id: 'u' },
            { type: 'wait', id: 'w', children: [{ type: 'log', id: 'l' }] },
            { type: 'patrol', id: 'p', params: { points: 'missing' } },
            { type: 'moveTo', id: 'm', params: { target: '$where' } },
            { type: 'wait', id: 'off', disabled: true, params: { seconds: 'x' } },
          ],
        },
        { n: { type: 'number', default: 0 } },
      ),
    );
    const byId = (id: string) => issues.filter((i) => i.id === id).map((i) => `${i.level}:${i.message}`);
    expect(byId('inv')).toEqual(['error:需要一個子節點']);
    expect(byId('u')[0]).toContain('沒有「nope」');
    expect(byId('w')).toEqual(['error:條件、動作節點不能有子節點']);
    expect(byId('p')[0]).toContain('黑板沒有「missing」');
    expect(byId('m')).toEqual(['warn:目的地：黑板沒有「where」欄位']);
    expect(byId('off')).toEqual([]);
    expect(validateBTFile(file(null))[0].message).toBe('還沒有任何節點');
  });

  test('黑板：初始值轉成執行時的值、覆蓋', () => {
    const f = file(null, {
      p: { type: 'vec3', default: [1, 0, 2] },
      list: { type: 'vec3[]', default: [[0, 0, 0]] },
      e: { type: 'entity', default: null },
      n: { type: 'number', default: 3 },
    });
    const bb = createBlackboard(f, {
      n: 5,
      list: [
        [1, 1, 1],
        [2, 2, 2],
      ],
      extra: 'x',
    });
    expect(bb.p).toBeInstanceOf(THREE.Vector3);
    expect((bb.list as THREE.Vector3[]).map((v) => v.x)).toEqual([1, 2]);
    expect(bb).toMatchObject({ e: null, n: 5, extra: 'x' });
    // 每次是新的一份
    expect(createBlackboard(f).p).not.toBe(createBlackboard(f).p);
  });

  test('編輯器的範例都是正確的行為樹', () => {
    for (const ex of [{ make: newFile }, ...EXAMPLES]) {
      const f = parseBTFile(stringifyBTFile(ex.make()));
      expect(validateBTFile(f).filter((i) => i.level === 'error')).toEqual([]);
      expect(() => buildBehaviorTree(f)).not.toThrow();
    }
  });
});

describe('行為樹檔案：執行', () => {
  test('建立：節點 id、名稱、disabled 的不產生；每次建立是獨立的一棵', () => {
    const f = file({
      type: 'sequence',
      id: 'root',
      label: '主線',
      children: [
        { type: 'wait', id: 'w', params: { seconds: 1 } },
        { type: 'log', id: 'off', disabled: true },
      ],
    });
    const t1 = buildBehaviorTree(f);
    const t2 = buildBehaviorTree(f);
    expect(t1.root.id).toBe('root');
    expect(t1.root.label).toBe('主線');
    expect(t1.root.children.map((c) => [c.id, c.label])).toEqual([['w', '等待']]);
    const ctx = { entity: 0 as Entity, world: null as never, dt: 0.6, blackboard: {} };
    expect(t1.tick(ctx)).toBe('running');
    expect(t1.tick(ctx)).toBe('success');
    expect(t2.tick(ctx)).toBe('running');
  });

  test('有錯誤時建立失敗；stub 可以代替沒有註冊的節點', () => {
    const f = file({ type: 'secret', id: 's' });
    expect(() => buildBehaviorTree(f)).toThrow('沒有「secret」');
    const tree = buildBehaviorTree(f, { stub: () => () => 'running' });
    expect(tree.tick({ entity: 0 as Entity, world: null as never, dt: 0.1, blackboard: {} })).toBe('running');
  });

  test('registerBTNode：參數的 $名稱 讀黑板；中斷時呼叫 interrupt', () => {
    const seen: unknown[] = [];
    const stopped = vi.fn();
    const off = registerBTNode({
      type: 'testHit',
      category: 'action',
      title: '測試',
      params: { amount: { type: 'number', label: '量', default: 1 } },
      tick: (ctx) => {
        seen.push(ctx.params.amount);
        return 'running';
      },
      interrupt: stopped,
    });
    try {
      expect(btNodeDefs().some((d) => d.type === 'testHit' && !d.builtin)).toBe(true);
      expect(() => registerBTNode({ type: 'wait', category: 'action', title: 'x', tick: () => {} })).toThrow('內建');
      const f = file(
        {
          type: 'selector',
          id: 'r',
          children: [
            { type: 'check', id: 'c', params: { key: 'stop', op: '==', value: true } },
            { type: 'testHit', id: 'h', params: { amount: '$dmg' } },
          ],
        },
        { dmg: { type: 'number', default: 7 }, stop: { type: 'boolean', default: false } },
      );
      const tree = buildBehaviorTree(f);
      const bb = createBlackboard(f);
      const ctx = { entity: 0 as Entity, world: null as never, dt: 0.1, blackboard: bb };
      tree.tick(ctx);
      bb.dmg = 9;
      tree.tick(ctx);
      expect(seen).toEqual([7, 9]);
      bb.stop = true;
      expect(tree.tick(ctx)).toBe('success');
      expect(stopped).toHaveBeenCalledTimes(1);
    } finally {
      off();
    }
  });

  test('守衛：巡邏 → 看到玩家就追（記住位置）→ 看不到時去最後看到的地方 → 回去巡邏', () => {
    const { world, run } = setup();
    const player = world.spawn(Transform, Name.with({ value: 'Player' }));
    world.get(player, Transform)!.position.set(30, 0, 0);
    const guard = world.spawn(Transform, SteeringAgent.with({ maxSpeed: 3, maxForce: 30 }));
    const f = file(
      {
        type: 'selector',
        id: 'root',
        children: [
          {
            type: 'reactive',
            id: 'chase',
            children: [
              { type: 'canSee', id: 'see', params: { target: 'Player', range: 6, fov: 360, occlusion: 'none' } },
              { type: 'chase', id: 'go', params: { target: 'Player', remember: 'lastSeen' } },
            ],
          },
          {
            type: 'sequence',
            id: 'search',
            children: [
              { type: 'check', id: 'has', params: { key: 'lastSeen', op: 'set' } },
              { type: 'moveTo', id: 'to', params: { target: '$lastSeen' } },
              { type: 'set', id: 'clr', params: { key: 'lastSeen', value: null } },
            ],
          },
          { type: 'patrol', id: 'pat', params: { points: 'points', index: 'i', pause: 0 } },
        ],
      },
      {
        points: {
          type: 'vec3[]',
          default: [
            [0, 0, 0],
            [4, 0, 0],
          ],
        },
        i: { type: 'number', default: 0 },
        lastSeen: { type: 'vec3', default: null },
      },
    );
    const asset = behaviorTreeAsset(f);
    world.add(guard, Brain, { tree: asset.create(), blackboard: asset.blackboard() });
    const brain = world.get(guard, Brain)!;
    const pos = world.get(guard, Transform)!.position;

    run(4);
    expect(brain.blackboard.i).toBe(1); // 走到第一點後往第二點
    expect(pos.x).toBeGreaterThan(0.5);

    // 玩家出現在附近：追過去，持續記住位置
    world.get(player, Transform)!.position.set(pos.x + 3, 0, 3);
    run(0.2);
    expect(world.get(guard, SteeringAgent)!.mode).toBe('pursue');
    expect(brain.blackboard.lastSeen).toBeInstanceOf(THREE.Vector3);

    // 玩家瞬間跑遠：去最後看到的地方，到了之後清掉線索、回去巡邏
    const last = (brain.blackboard.lastSeen as THREE.Vector3).clone();
    world.get(player, Transform)!.position.set(100, 0, 100);
    run(0.2);
    expect(world.get(guard, SteeringAgent)!.mode).toBe('arrive');
    run(6);
    expect(brain.blackboard.lastSeen).toBe(null);
    expect(pos.distanceTo(last)).toBeLessThan(4.5); // 有走到過那附近（之後回去巡邏）
  });

  test('有導航網格時用 PathFollower 找路；emit 發出 BTEvent', () => {
    const { world, ai, run } = setup();
    ai.navGrid = new NavGrid({ min: { x: -10, z: -10 }, max: { x: 10, z: 10 }, cellSize: 0.5 });
    const e = world.spawn(Transform, SteeringAgent.with({ maxSpeed: 4, maxForce: 30 }), PathFollower);
    const events: unknown[] = [];
    world.events.on(BTEvent, (ev) => events.push(ev));
    const asset = behaviorTreeAsset(
      file({
        type: 'sequence',
        id: 'r',
        children: [
          { type: 'moveTo', id: 'm', params: { target: [5, 0, 0] } },
          { type: 'emit', id: 'e', params: { event: 'arrived', value: 1 } },
        ],
      }),
    );
    world.add(e, Brain, { tree: asset.create(), blackboard: asset.blackboard() });
    run(0.1);
    expect(world.get(e, PathFollower)!.destination).toEqual({ x: 5, y: 0, z: 0 });
    run(4);
    // 到了之後：依序執行成功 → 每次都從頭（已經在目的地，馬上成功）→ 每幀發出一次
    expect(events[0]).toEqual({ entity: e, name: 'arrived', value: 1 });
    expect(world.get(e, Transform)!.position.x).toBeCloseTo(5, 0);
  });

  test('Brain.src：自動載入檔案，vars 覆蓋黑板；場景檔存讀', async () => {
    const f = file({ type: 'wait', id: 'w', params: { seconds: 100 } }, { n: { type: 'number', default: 1 } });
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: true, status: 200, text: async () => stringifyBTFile(f) })),
    );
    const { world, run } = setup();
    const e = world.spawn(Brain.with({ src: 'ai/test-a.bt.json', vars: { n: 5 } }));
    world.get(e, Brain)!.blackboard.mine = 'keep';
    run(0.1);
    await settle();
    run(0.1);
    const brain = world.get(e, Brain)!;
    expect(brain.tree?.root.id).toBe('w');
    expect(brain.blackboard).toEqual({ n: 5, mine: 'keep' });
    expect(brain.status).toBe('running');

    const codec = world.requireResource(SceneCodecsKey).get('Brain')!;
    const ctx = { entity: 'e', component: 'Brain', warn: () => {} };
    expect(codec.read({ src: 'ai/a.bt.json', tickRate: 10, vars: { n: 2 } }, ctx)).toEqual({
      src: 'ai/a.bt.json',
      tickRate: 10,
      vars: { n: 2 },
    });
    expect(codec.write({ ...Brain.create(), src: 'ai/a.bt.json', vars: { n: 2 } } as never)).toEqual({
      src: 'ai/a.bt.json',
      vars: { n: 2 },
    });
    expect(() => codec.read({ vars: 3 }, ctx)).toThrow('vars');
  });
});

describe('行為樹編輯器：掃描自訂節點', async () => {
  const scanPath = '../tools/bt-scan';
  const { scanBTNodes } = (await import(/* @vite-ignore */ scanPath)) as typeof import('../tools/bt-scan');

  test('找出 registerBTNode 的 type、分類、名稱與參數（略過方法、註解、算式）', () => {
    const src = `
import { registerBTNode } from '@engine/ai';
const LIMIT = 3;
registerBTNode({
  type: 'attack', // 攻擊
  category: 'action',
  title: '攻擊',
  description: "對目標造成傷害, 會播動畫",
  params: {
    damage: { type: 'number', label: '傷害', default: 10, min: 0, unit: '點' },
    target: { type: 'target', label: '目標', default: '$target' },
    mode: { type: 'select', label: '方式', default: 'melee', options: [['melee', '近戰'], ['range', '遠程']] },
    times: { type: 'number', label: '次數', default: LIMIT },
  },
  tick(ctx) { if (ctx.params.damage > 0) { hurt({ a: 1, b: [1, 2] }); } },
  interrupt: () => {},
});
registerBTNode({ type: 'bad', category: 'composite', title: 'x', tick() {} });
registerBTNode({ type: 'isNight', category: 'condition', tick: () => true });
`;
    const found = scanBTNodes(src, 'src/ai.ts');
    expect(found.map((n) => n.type)).toEqual(['attack', 'isNight']);
    const [atk, night] = found;
    expect(atk).toMatchObject({ category: 'action', title: '攻擊', description: '對目標造成傷害, 會播動畫', line: 4 });
    expect(atk.params.damage).toEqual({ type: 'number', label: '傷害', default: 10, min: 0, unit: '點' });
    expect(atk.params.target.default).toBe('$target');
    expect(atk.params.mode.options).toEqual([
      ['melee', '近戰'],
      ['range', '遠程'],
    ]);
    expect(atk.params.times.default).toBe(null); // 變數：看不到
    expect(night).toMatchObject({ title: 'isNight', params: {} });
  });
});

describe('行為樹檔案：子樹', () => {
  const sub = (root: BTNodeData, blackboard: BTFile['blackboard'] = {}) => file(root, blackboard);

  test('子樹和主樹共用黑板；子樹節點的 id 加上前綴；子樹的黑板欄位加進來', () => {
    const files: Record<string, BTFile> = {
      'ai/count.bt.json': sub(
        { type: 'add', id: 'n1', params: { key: 'hits', amount: 1 } },
        { hits: { type: 'number', default: 10 } },
      ),
    };
    const main = file({
      type: 'sequence',
      id: 'r',
      children: [
        { type: 'subtree', id: 's', params: { src: './ai/count.bt.json' } },
        { type: 'add', id: 'a', params: { key: 'hits', amount: 100 } },
      ],
    });
    const subtrees = (src: string) => files[src];
    expect(validateBTFile(main, { subtrees })).toEqual([]);
    const tree = buildBehaviorTree(main, { subtrees });
    const bb = createBlackboard(main, {}, subtrees);
    expect(bb).toEqual({ hits: 10 });
    tree.tick({ entity: 0 as Entity, world: null as never, dt: 0.1, blackboard: bb });
    expect(bb.hits).toBe(111);
    expect([...tree.nodeStates().keys()]).toEqual(['r', 's', 's/n1', 'a']);
  });

  test('找不到子樹、引用自己、循環引用', () => {
    const a = file({ type: 'subtree', id: 's', params: { src: 'ai/b.bt.json' } });
    const b = file({ type: 'subtree', id: 's', params: { src: 'ai/a.bt.json' } });
    const files: Record<string, BTFile> = { 'ai/a.bt.json': a, 'ai/b.bt.json': b };
    const subtrees = (src: string) => files[src];
    expect(validateBTFile(a, { subtrees: () => undefined })[0].message).toContain('找不到子樹');
    expect(validateBTFile(a, { subtrees, self: 'ai/b.bt.json' })[0].message).toContain('引用自己');
    expect(validateBTFile(a, { subtrees, self: 'ai/a.bt.json' })[0].message).toContain('循環引用');
    expect(() => buildBehaviorTree(a, { subtrees })).toThrow('循環引用');
    expect(validateBTFile(file({ type: 'subtree', id: 's' }))[0].message).toBe('請選擇子樹的行為樹檔案');
  });

  test('loadBehaviorTree 一起載入子樹（一層一層往下），dependencies 列出用到的檔案', async () => {
    const texts: Record<string, BTFile> = {
      'ai/main.bt.json': file({ type: 'subtree', id: 's', params: { src: 'ai/mid.bt.json' } }),
      'ai/mid.bt.json': file({ type: 'subtree', id: 's', params: { src: 'ai/leaf.bt.json' } }),
      'ai/leaf.bt.json': file({ type: 'wait', id: 'w', params: { seconds: 5 } }),
    };
    const fetchMock = vi.fn(async (url: string) => {
      const f = texts[url.replace(/^\//, '')];
      return { ok: !!f, status: f ? 200 : 404, text: async () => stringifyBTFile(f) };
    });
    vi.stubGlobal('fetch', fetchMock);
    const asset = await loadBehaviorTree('ai/main.bt.json');
    expect(asset.dependencies).toEqual(['ai/mid.bt.json', 'ai/leaf.bt.json']);
    expect(fetchMock).toHaveBeenCalledTimes(3);
    const tree = asset.create();
    expect(tree.tick({ entity: 0 as Entity, world: null as never, dt: 0.1, blackboard: {} })).toBe('running');
    expect(tree.activePath).toEqual(['子樹', '子樹', '等待']);
  });
});

describe('Brain：場景檔與重新載入', () => {
  test('vars 改了（或元件被換掉、樹不見了）重新建立；reloadBrains 重試載入失敗的', async () => {
    const f = file({ type: 'wait', id: 'w', params: { seconds: 100 } }, { n: { type: 'number', default: 1 } });
    let fail = true;
    vi.stubGlobal(
      'fetch',
      vi.fn(async () => ({ ok: !fail, status: fail ? 500 : 200, text: async () => stringifyBTFile(f) })),
    );
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { world, ai, run } = setup();
    const e = world.spawn(Brain.with({ src: 'ai/vars-test.bt.json' }));
    run(0.1);
    await settle();
    run(0.1);
    expect(world.get(e, Brain)!.tree).toBe(null);
    expect(warn).toHaveBeenCalledWith(expect.stringContaining('載入行為樹'));
    // 失敗後不會每幀重試；reloadBrains 才重試
    fail = false;
    run(0.2);
    await settle();
    expect(world.get(e, Brain)!.tree).toBe(null);
    ai.reloadBrains();
    await settle();
    run(0.1);
    expect(world.get(e, Brain)!.blackboard.n).toBe(1);
    // vars 改了：黑板重新建立
    world.get(e, Brain)!.vars = { n: 7 };
    run(0.1);
    await settle();
    expect(world.get(e, Brain)!.blackboard.n).toBe(7);
    // 元件被換掉（樹不見了）：重新建立
    world.remove(e, Brain);
    world.add(e, Brain, { src: 'ai/vars-test.bt.json', vars: { n: 3 } });
    run(0.1);
    await settle();
    run(0.1);
    expect(world.get(e, Brain)!.tree?.root.id).toBe('w');
    expect(world.get(e, Brain)!.blackboard.n).toBe(3);
    warn.mockRestore();
  });

  test('場景檔（XML）存讀：Brain 的 vars（巡邏點）、SteeringAgent、PathFollower', () => {
    const data = {
      format: 'hero-scene' as const,
      version: 1,
      entities: [
        {
          id: 'guard',
          components: {
            Brain: {
              src: 'ai/guard.bt.json',
              vars: {
                points: [
                  [1, 0, 2],
                  [3, 0, -4.5],
                ],
                index: 1,
                alert: false,
              },
            },
            SteeringAgent: { maxSpeed: 4, mode: 'wander' },
            PathFollower: { repathInterval: 0.3 },
          },
        },
      ],
    };
    const back = parseSceneFile(stringifySceneXml(data as never));
    expect(back.entities[0].components).toEqual(data.entities[0].components);
    const { world } = setup();
    const codecs = world.requireResource(SceneCodecsKey);
    const ctx = { entity: 'guard', component: '', warn: () => {} };
    expect(codecs.get('SteeringAgent')!.read({ maxSpeed: 4, mode: 'wander' }, ctx)).toEqual({
      maxSpeed: 4,
      mode: 'wander',
    });
    expect(() => codecs.get('SteeringAgent')!.read({ mode: 'fly' }, ctx)).toThrow();
    expect(
      codecs.get('PathFollower')!.write({ ...PathFollower.create(), destination: { x: 1, y: 0, z: 0 } } as never),
    ).toEqual({});
  });
});

describe('即時除錯（BroadcastChannel）', () => {
  test('回報大腦清單；被看的大腦送出每個節點這一次的結果與黑板', async () => {
    const { BTDebugBridge, BT_DEBUG_CHANNEL } = await import('../src/ai/btDebug');
    const { world, run } = setup();
    const bridge = new BTDebugBridge(world);
    const editor = new BroadcastChannel(BT_DEBUG_CHANNEL);
    const got: { type: string; [k: string]: unknown }[] = [];
    editor.onmessage = (ev) => got.push(ev.data);
    const asset = behaviorTreeAsset(
      file(
        {
          type: 'selector',
          id: 'r',
          children: [
            { type: 'check', id: 'c', params: { key: 'p', op: 'empty' } },
            { type: 'wait', id: 'w' },
          ],
        },
        { p: { type: 'vec3', default: [1, 2, 3] } },
      ),
    );
    const e = world.spawn(
      Name.with({ value: '守衛' }),
      Brain.with({ tree: asset.create(), blackboard: asset.blackboard() }),
    );
    editor.postMessage({ type: 'hello' });
    await new Promise((r) => setTimeout(r, 20));
    const brains = got.filter((m) => m.type === 'brains').at(-1) as unknown as { game: string; list: unknown[] };
    expect(brains.list).toEqual([{ entity: e, name: '守衛', src: '' }]);
    editor.postMessage({ type: 'watch', game: brains.game, entity: e });
    await new Promise((r) => setTimeout(r, 20));
    // 開始看時馬上送一次（遊戲暫停時也看得到）；這時樹還沒執行過
    expect(got.filter((m) => m.type === 'state')).toMatchObject([{ states: [], blackboard: { p: [1, 2, 3] } }]);
    run(0.2);
    bridge.update(0.2);
    // 每秒最多 10 次：太快的那次晚一點補送
    await vi.waitFor(() => expect(got.filter((m) => m.type === 'state')).toHaveLength(2));
    const state = got.filter((m) => m.type === 'state').at(-1) as unknown as {
      states: [string, string, boolean][];
      blackboard: Record<string, unknown>;
      path: string[];
    };
    expect(state.states).toEqual([
      ['r', 'running', true],
      ['c', 'failure', true],
      ['w', 'running', true],
    ]);
    expect(state.blackboard).toEqual({ p: [1, 2, 3] });
    bridge.dispose();
    editor.close();
  });
});
