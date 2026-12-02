import { afterEach, describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, SceneCodecsKey, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import { AnimationPlugin, AnimationStateMachine, Animator } from '../src/animation';
import { parseAnimSMFile, stringifyAnimSMFile, type AnimSMFile } from '../src/animation/smFile';
import { animSMFileChanged } from '../src/animation/StateMachineLoader';
import { fakeScheduler } from './helpers';

const settle = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => vi.unstubAllGlobals());

const soldier = (): AnimSMFile => ({
  format: 'hero-animsm',
  version: 1,
  initial: 'idle',
  inputs: { speed: { type: 'number', default: 0 }, wave: { type: 'trigger' } },
  states: {
    idle: { clip: 'idle' },
    walk: { clip: 'walk' },
    run: { clip: 'run', speed: 0.5, speedInput: 'speed' },
  },
  transitions: [
    { from: 'idle', to: 'walk', conditions: [{ input: 'speed', op: '>', value: 0.1 }], fade: 0.2 },
    { from: 'walk', to: 'run', conditions: [{ input: 'speed', op: '>=', value: 3 }] },
    { from: '*', to: 'idle', conditions: [{ input: 'wave' }] },
  ],
  editor: { model: 'models/Soldier.glb', positions: { idle: [0, 0], walk: [200, 0] } },
});

describe('動畫狀態機檔案：格式', () => {
  test('存回去讀出來一樣；檔案就是可以直接用的定義', () => {
    const f = soldier();
    const text = stringifyAnimSMFile(f);
    expect(text.endsWith('\n')).toBe(true);
    expect(parseAnimSMFile(text)).toEqual(f);
  });

  test('短的物件、陣列寫成一行（手改、看 git diff 比較清楚）', () => {
    const text = stringifyAnimSMFile(soldier());
    expect(text.startsWith('{\n  "format": "hero-animsm",\n')).toBe(true);
    expect(text).toContain('\n    "run": { "clip": "run", "speed": 0.5, "speedInput": "speed" }\n');
    expect(text).toContain('"positions": { "idle": [0, 0], "walk": [200, 0] } }\n');
    expect(text.split('\n').every((l) => l.length <= 110)).toBe(true);
    expect(JSON.parse(text)).toEqual(JSON.parse(JSON.stringify(soldier())));
  });

  test('多餘的欄位拿掉、空的欄位不寫；editor 只留存在的狀態的位置', () => {
    const f = parseAnimSMFile({
      format: 'hero-animsm',
      initial: 'a',
      states: { a: { clip: 'A', junk: 1 } },
      transitions: [{ from: 'a', to: 'a', conditions: [], trigger: '', onFinish: false, exitTime: null, extra: true }],
      editor: { model: '', positions: { a: [1, 2], gone: [3, 4], bad: 'x', '*': [5, 6] } },
      other: 1,
    });
    expect(f).toEqual({
      format: 'hero-animsm',
      version: 1,
      initial: 'a',
      inputs: {},
      states: { a: { clip: 'A' } },
      transitions: [{ from: 'a', to: 'a' }],
      editor: { positions: { a: [1, 2], '*': [5, 6] } },
    });
  });

  test('格式錯誤：說出是哪裡', () => {
    const bad = (patch: Record<string, unknown>) => () => parseAnimSMFile({ ...soldier(), ...patch });
    expect(bad({ format: 'hero-bt' })).toThrow('不是動畫狀態機檔案');
    expect(bad({ version: 2 })).toThrow('比引擎支援的新');
    expect(bad({ inputs: { speed: { type: 'float' } } })).toThrow('輸入「speed」的 type');
    expect(bad({ inputs: { ' x': { type: 'bool' } } })).toThrow('前後不能有空白');
    expect(bad({ states: { '*': { clip: 'A' } } })).toThrow('不能是 *');
    expect(bad({ states: { a: { clip: 1 } } })).toThrow('狀態「a」的 clip');
    expect(bad({ transitions: [{ from: 'idle', to: 'walk', when: 'x' }] })).toThrow('不能有 when');
    expect(bad({ transitions: [{ from: 'idle', to: 'walk', conditions: [{ input: 'speed', op: '=>' }] }] })).toThrow(
      '第 1 個轉換的第 1 個條件的 op',
    );
    expect(bad({ transitions: [{ from: 'idle', to: 'walk', exitTime: -1 }] })).toThrow('exitTime');
  });

  test('內容錯誤：預設會報錯；check: false 時可以先存（編輯器存還沒做完的檔案）', () => {
    const f = { ...soldier(), transitions: [{ from: 'idle', to: 'jump' }] };
    expect(() => parseAnimSMFile(f)).toThrow('目標狀態「jump」不存在');
    expect(parseAnimSMFile(f, { check: false }).transitions).toEqual([{ from: 'idle', to: 'jump' }]);
  });
});

/** idle、walk、run 三個片段（各 1 秒），作用在 box 的 x 位置 */
function setup() {
  const clock = fakeScheduler();
  const ecs = new EcsPlugin();
  const fakeRenderer = {
    domElement: { parentElement: null, remove() {} },
    shadowMap: {},
    setPixelRatio() {},
    setSize() {},
    render() {},
    clear() {},
    dispose() {},
  } as unknown as import('three/webgpu').WebGPURenderer;
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 0.1, maxDelta: 1, pauseOnHidden: false });
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(new AnimationPlugin());
  engine.start();
  const world = ecs.world;
  const root = new THREE.Group();
  const box = new THREE.Object3D();
  box.name = 'box';
  root.add(box);
  const clip = (name: string) =>
    new THREE.AnimationClip(name, 1, [new THREE.NumberKeyframeTrack('box.position[x]', [0, 1], [0, 1])]);
  const clips = [clip('idle'), clip('walk'), clip('run')];
  const spawn = (src: string) =>
    world.spawn(
      Transform,
      SceneObject.with({ object: root }),
      Animator.with({ clips }),
      AnimationStateMachine.with({ src }),
    );
  return { clock, world, spawn };
}

/** 模擬伺服器上的檔案（files 可以改，再呼叫 animSMFileChanged） */
function serve(files: Record<string, AnimSMFile>) {
  const fetchMock = vi.fn(async (url: string) => {
    const f = files[url];
    return f
      ? { ok: true, status: 200, text: async () => stringifyAnimSMFile(f) }
      : { ok: false, status: 404, text: async () => '' };
  });
  vi.stubGlobal('fetch', fetchMock);
  return fetchMock;
}

describe('AnimationStateMachine 的 src：自動載入檔案', () => {
  test('載入後從一開始的狀態開始；同一個檔案只抓一次', async () => {
    const fetchMock = serve({ 'anims/a.animsm.json': soldier() });
    const { clock, world, spawn } = setup();
    const e1 = spawn('anims/a.animsm.json');
    const e2 = spawn('anims/a.animsm.json');
    clock.frame(16);
    await settle();
    clock.frame(16);
    for (const e of [e1, e2]) {
      const sm = world.get(e, AnimationStateMachine)!;
      expect([sm.state, sm.params.speed]).toEqual(['idle', 0]);
    }
    expect(fetchMock).toHaveBeenCalledTimes(1);
    world.get(e1, AnimationStateMachine)!.params.speed = 1;
    clock.frame(16);
    expect(world.get(e1, AnimationStateMachine)!.state).toBe('walk');
  });

  test('存檔後重新載入：狀態還在就保留、目前狀態的片段改了馬上換；狀態被刪掉時回到一開始', async () => {
    const files = { 'anims/b.animsm.json': soldier() };
    serve(files);
    const { clock, world, spawn } = setup();
    const e = spawn('anims/b.animsm.json');
    clock.frame(16);
    await settle();
    clock.frame(16);
    const sm = world.get(e, AnimationStateMachine)!;
    const a = world.get(e, Animator)!;
    sm.params.speed = 1;
    clock.frame(16);
    expect([sm.state, a.current]).toEqual(['walk', 'walk']);

    // walk 改成播 run 的片段、加一個新的輸入
    const edited = soldier();
    edited.states.walk = { clip: 'run' };
    edited.inputs.crouch = { type: 'bool', default: true };
    files['anims/b.animsm.json'] = edited;
    animSMFileChanged('anims/b.animsm.json');
    await settle();
    clock.frame(16);
    expect([sm.state, a.current, sm.params.speed, sm.params.crouch]).toEqual(['walk', 'run', 1, true]);

    // walk 被刪掉：回到一開始的狀態
    const removed = soldier();
    delete (removed.states as Record<string, unknown>).walk;
    removed.transitions = removed.transitions.filter((t) => t.from !== 'walk' && t.to !== 'walk');
    files['anims/b.animsm.json'] = removed;
    animSMFileChanged('./anims/b.animsm.json');
    await settle();
    clock.frame(16);
    expect(sm.state).toBe('idle');
  });

  test('換 src、清掉 src；載入失敗記錄警告，不會每幀重試', async () => {
    const other = soldier();
    other.initial = 'run';
    const fetchMock = serve({ 'anims/a.animsm.json': soldier(), 'anims/c.animsm.json': other });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { clock, world, spawn } = setup();
    const e = spawn('anims/a.animsm.json');
    clock.frame(16);
    await settle();
    clock.frame(16);
    const sm = world.get(e, AnimationStateMachine)!;
    sm.src = 'anims/c.animsm.json';
    clock.frame(16);
    await settle();
    clock.frame(16);
    expect(sm.state).toBe('run');

    sm.src = '';
    clock.frame(16);
    expect([sm.definition, sm.state]).toEqual([null, null]);

    sm.src = 'anims/missing.animsm.json';
    clock.frame(16);
    await settle();
    for (let i = 0; i < 5; i++) clock.frame(16);
    expect(warn.mock.calls.flat().join(' ')).toContain('HTTP 404');
    expect(fetchMock.mock.calls.filter(([u]) => u === 'anims/missing.animsm.json')).toHaveLength(1);
    warn.mockRestore();
  });

  test('模型裡沒有的片段：一次列出全部', async () => {
    const f = soldier();
    f.states.run.clip = 'Sprint';
    f.states.walk.clip = 'Jog';
    serve({ 'anims/d.animsm.json': f });
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { clock, spawn } = setup();
    spawn('anims/d.animsm.json');
    clock.frame(16);
    await settle();
    clock.frame(16);
    clock.frame(16);
    const text = warn.mock.calls.flat().join(' ');
    expect(text).toContain('anims/d.animsm.json');
    expect(text).toContain('「Jog」、「Sprint」');
    expect(text.match(/模型裡沒有片段/g)).toHaveLength(1);
    warn.mockRestore();
  });

  test('場景檔：只存 src', () => {
    const { world } = setup();
    const codec = world.requireResource(SceneCodecsKey).get('AnimationStateMachine')!;
    const ctx = { entity: 'e', component: 'AnimationStateMachine', warn: () => {} };
    expect(codec.read({ src: 'anims/a.animsm.json' }, ctx)).toEqual({ src: 'anims/a.animsm.json' });
    const value = { ...AnimationStateMachine.create(), src: 'anims/a.animsm.json', state: 'run', params: { speed: 2 } };
    expect(codec.write(value as never)).toEqual({ src: 'anims/a.animsm.json' });
    expect(() => codec.read({ state: 'run' }, ctx)).toThrow('不認識的欄位');
  });
});
