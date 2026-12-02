import { afterEach, describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { SceneCodecsKey, ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import {
  AnimationClipEvent,
  AnimationPlugin,
  AnimationStateMachine,
  Animator,
  type AnimationClipEvents,
  play,
} from '../src/animation';
import { parseAnimEventsFile, stringifyAnimEventsFile, type AnimEventsFile } from '../src/animation/eventsFile';
import { animEventsFileChanged } from '../src/animation/EventsLoader';
import { AudioKey } from '../src/audio/keys';
import { fakeScheduler } from './helpers';

const settle = () => new Promise((r) => setTimeout(r, 0));
afterEach(() => vi.unstubAllGlobals());

function setup(clipEvents: AnimationClipEvents | null = null, events = '') {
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
  const clip = (name: string, d: number) =>
    new THREE.AnimationClip(name, d, [new THREE.NumberKeyframeTrack('box.position[x]', [0, d], [0, 1])]);
  const clips = [clip('walk', 1), clip('attack', 0.5)];
  const e = world.spawn(
    Transform,
    SceneObject.with({ object: root }),
    Animator.with({ clips, clipEvents, events, fade: 0 }),
  );
  const fired: string[] = [];
  world.events.on(AnimationClipEvent, (ev) => {
    if (ev.entity === e) fired.push(`${ev.clip}:${ev.name}@${ev.time}`);
  });
  /** 這一幀觸發的事件（清掉紀錄） */
  const frame = (ms: number) => {
    clock.frame(ms);
    return fired.splice(0);
  };
  return { world, e, frame, a: world.get(e, Animator)! };
}

const WALK: AnimationClipEvents = {
  walk: [
    { time: 0, name: 'start' },
    { time: 0.5, name: 'step', string: 'right', int: 2, float: 0.5 },
  ],
  attack: [
    { time: 0.25, name: 'hit' },
    { time: 0.5, name: 'end' },
  ],
};

describe('動畫事件：觸發規則', () => {
  test('循環：剛開始包含 0 秒、跨過結尾下一圈照樣觸發、一幀跨好幾個事件依時間順序', () => {
    const { a, frame } = setup(WALK);
    play.animation(a, 'walk');
    expect(frame(250)).toEqual(['walk:start@0']);
    expect(frame(200)).toEqual([]);
    expect(frame(100)).toEqual(['walk:step@0.5']); // 0.45 → 0.55
    expect(frame(450)).toEqual(['walk:start@0']); // 0.55 → 1.0（下一圈的 0 秒）
    expect(frame(1000)).toEqual(['walk:step@0.5', 'walk:start@0']); // 整整一圈
  });

  test('速度、倒著播、暫停', () => {
    const { a, frame } = setup(WALK);
    play.animation(a, 'walk', { speed: 2 });
    expect(frame(250)).toEqual(['walk:start@0', 'walk:step@0.5']); // 0 → 0.5
    a.paused = true;
    expect(frame(500)).toEqual([]);
    a.paused = false;
    a.speed = -1;
    expect(frame(100)).toEqual([]); // 0.5 → 0.4（從 0.5 離開不算）
    expect(frame(300)).toEqual([]); // 0.4 → 0.1
    expect(frame(200)).toEqual(['walk:start@0']); // 0.1 → -0.1：倒著跨過 0
    expect(frame(400)).toEqual(['walk:step@0.5']); // 0.9 → 0.5
  });

  test('不循環：播到結尾為止，結尾的事件觸發一次；重新播放再觸發', () => {
    const { a, frame } = setup(WALK);
    play.animation(a, 'attack', { loop: false });
    expect(frame(300)).toEqual(['attack:hit@0.25']);
    expect(frame(300)).toEqual(['attack:end@0.5']);
    expect(frame(300)).toEqual([]);
    expect(a.finished).toBe(true);
    play.animation(a, 'attack', { restart: true });
    expect(frame(1000)).toEqual(['attack:hit@0.25', 'attack:end@0.5']);
  });

  test('交叉淡化：只觸發目前的片段，淡出中的片段不觸發', () => {
    const { a, frame } = setup(WALK);
    play.animation(a, 'walk', { fade: 1 });
    frame(300);
    play.animation(a, 'attack', { fade: 1, loop: false });
    // walk 還在淡出、播到 0.5 也不觸發
    expect(frame(300)).toEqual(['attack:hit@0.25']);
  });

  test('事件的資料；有音效時用 AudioPlugin 在角色的位置播放', () => {
    const sounds: unknown[] = [];
    const { world, e, a, frame } = setup({ walk: [{ time: 0.1, name: 'step', sound: 'sfx/step.wav', volume: 0.5 }] });
    world.setResource(AudioKey, { play: (url: string, o: unknown) => sounds.push([url, o]) } as never);
    world.get(e, Transform)!.position.set(3, 0, 0);
    frame(16); // 變換系統先套用一次位置
    const got: unknown[] = [];
    world.events.on(AnimationClipEvent, (ev) => got.push({ ...ev, entity: 0 }));
    play.animation(a, 'walk');
    frame(200);
    expect(got).toEqual([
      {
        entity: 0,
        clip: 'walk',
        name: 'step',
        time: 0.1,
        int: 0,
        float: 0,
        string: '',
        sound: 'sfx/step.wav',
        layer: 0,
      },
    ]);
    expect(sounds).toEqual([['sfx/step.wav', { volume: 0.5, spatial: {}, position: { x: 3, y: 0, z: 0 } }]]);
  });

  test('和狀態機一起用：狀態換片段時，新片段從 0 秒開始觸發', () => {
    const { world, e, a, frame } = setup(WALK);
    world.add(e, AnimationStateMachine, {
      definition: {
        initial: 'walk',
        inputs: { attack: { type: 'trigger' } },
        states: { walk: { clip: 'walk' }, attack: { clip: 'attack', loop: false, fade: 0 } },
        transitions: [{ from: 'walk', to: 'attack', conditions: [{ input: 'attack' }] }],
      },
    });
    expect(frame(100)).toEqual(['walk:start@0']);
    play.fireTrigger(world.get(e, AnimationStateMachine)!, 'attack');
    expect(frame(300)).toEqual(['attack:hit@0.25']);
    expect(a.current).toBe('attack');
  });
});

describe('動畫事件檔案', () => {
  const file = (): AnimEventsFile => ({
    format: 'hero-animev',
    version: 1,
    clips: {
      walk: [
        { time: 0, name: 'start' },
        { time: 0.5, name: 'step', string: 'right', int: 2, float: 0.5 },
      ],
    },
    editor: { model: 'models/Soldier.glb' },
  });

  test('存回去讀出來一樣；事件依時間排序、空的片段拿掉、未知欄位拿掉', () => {
    const f = file();
    const text = stringifyAnimEventsFile(f);
    expect(parseAnimEventsFile(text)).toEqual(f);
    expect(text).toContain('{ "time": 0.5, "name": "step", "string": "right", "int": 2, "float": 0.5 }');
    const g = parseAnimEventsFile({
      format: 'hero-animev',
      clips: {
        a: [
          { time: 2, name: 'b', junk: 1 },
          { time: 1, name: 'a', sound: '' },
        ],
        empty: [],
      },
    });
    expect(g).toEqual({
      format: 'hero-animev',
      version: 1,
      clips: {
        a: [
          { time: 1, name: 'a' },
          { time: 2, name: 'b' },
        ],
      },
    });
  });

  test('錯誤訊息', () => {
    const bad = (clips: unknown) => () => parseAnimEventsFile({ format: 'hero-animev', clips });
    expect(() => parseAnimEventsFile({ format: 'x' })).toThrow('不是動畫事件檔案');
    expect(() => parseAnimEventsFile({ format: 'hero-animev', version: 9 })).toThrow('比引擎支援的新');
    expect(bad({ a: {} })).toThrow('片段「a」的事件要是陣列');
    expect(bad({ a: [{ time: -1, name: 'x' }] })).toThrow('片段「a」的第 1 個事件的 time');
    expect(bad({ a: [{ time: 1, name: ' ' }] })).toThrow('要有名稱');
    expect(bad({ a: [{ time: 1, name: 'x', int: 1.5 }] })).toThrow('int 要是整數');
  });

  test('Animator 的 events：自動載入、同一個檔案只抓一次、存檔後重新載入、清掉時拿掉；失敗不重試', async () => {
    const files: Record<string, AnimEventsFile> = { 'anims/s.animev.json': file() };
    const fetchMock = vi.fn(async (url: string) => {
      const f = files[url];
      return f
        ? { ok: true, status: 200, text: async () => stringifyAnimEventsFile(f) }
        : { ok: false, status: 404, text: async () => '' };
    });
    vi.stubGlobal('fetch', fetchMock);
    const { world, e, a, frame } = setup(null, 'anims/s.animev.json');
    play.animation(a, 'walk');
    frame(100);
    await settle();
    expect(a.clipEvents?.walk).toHaveLength(2);
    expect(frame(500)).toEqual(['walk:step@0.5']);

    files['anims/s.animev.json'] = { ...file(), clips: { walk: [{ time: 0.8, name: 'late' }] } };
    animEventsFileChanged('anims/s.animev.json');
    await settle();
    expect(frame(200)).toEqual(['walk:late@0.8']);
    expect(fetchMock).toHaveBeenCalledTimes(2);

    a.events = '';
    frame(16);
    expect(a.clipEvents).toBeNull();

    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    a.events = 'anims/missing.animev.json';
    frame(16);
    await settle();
    frame(16);
    frame(16);
    expect(warn).toHaveBeenCalledOnce();
    expect(String(warn.mock.calls[0])).toContain('HTTP 404');
    warn.mockRestore();
    expect(fetchMock).toHaveBeenCalledTimes(3);
    // 場景檔只存 events，不存 clipEvents
    const codec = world.requireResource(SceneCodecsKey).get('Animator')!;
    a.clipEvents = { walk: [] };
    expect(codec.write(a as never)).toEqual({ play: 'walk', events: 'anims/missing.animev.json', fade: 0 });
    void e;
  });
});
