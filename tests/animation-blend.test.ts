import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import {
  AnimationClipEvent,
  AnimationPlugin,
  AnimationStateMachine,
  Animator,
  type AnimationBlendDef,
  blendWeights,
  checkAnimationStateMachine,
  play,
} from '../src/animation';
import { parseAnimSMFile, stringifyAnimSMFile } from '../src/animation/smFile';
import { fakeScheduler } from './helpers';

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
  const animation = new AnimationPlugin();
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(animation);
  engine.start();
  const world = ecs.world;
  const root = new THREE.Group();
  const box = new THREE.Object3D();
  box.name = 'box';
  root.add(box);
  // 每個片段把 box.position.x 從 0 移到 value（看得出混合的結果）
  const clip = (name: string, d: number, value: number) =>
    new THREE.AnimationClip(name, d, [new THREE.NumberKeyframeTrack('box.position[x]', [0, d], [value, value])]);
  const clips = [clip('idle', 2, 0), clip('walk', 1, 1), clip('run', 0.5, 3), clip('attack', 0.5, 10)];
  const e = world.spawn(Transform, SceneObject.with({ object: root }), Animator.with({ clips, fade: 0 }));
  const a = world.get(e, Animator)!;
  const fired: string[] = [];
  world.events.on(AnimationClipEvent, (ev) => fired.push(`${ev.clip}:${ev.name}`));
  const frame = (ms: number) => {
    clock.frame(ms);
    return fired.splice(0);
  };
  const actionOf = (name: string) => {
    const mixer = animation.animators.mixerOf(e)!;
    return mixer.existingAction(clips.find((c) => c.name === name)!)!;
  };
  return { world, e, a, box, frame, actionOf };
}

const MOVE: AnimationBlendDef = {
  input: 'speed',
  clips: [
    { clip: 'run', at: 4 },
    { clip: 'idle', at: 0 },
    { clip: 'walk', at: 1 },
  ],
};

describe('blendWeights', () => {
  test('一維：依位置排序、相鄰兩個內插、超出兩端用最近的', () => {
    expect(blendWeights(MOVE, -1)).toEqual({ run: 0, idle: 1, walk: 0 });
    expect(blendWeights(MOVE, 0.25)).toEqual({ run: 0, idle: 0.75, walk: 0.25 });
    expect(blendWeights(MOVE, 2.5)).toEqual({ run: 0.5, idle: 0, walk: 0.5 });
    expect(blendWeights(MOVE, 99)).toEqual({ run: 1, idle: 0, walk: 0 });
  });

  test('二維：在片段的位置只有那個片段；中間平均分配；加起來是 1', () => {
    const dirs: AnimationBlendDef = {
      input: 'x',
      inputY: 'y',
      clips: [
        { clip: 'idle', at: [0, 0] },
        { clip: 'fwd', at: [0, 1] },
        { clip: 'right', at: [1, 0] },
        { clip: 'left', at: [-1, 0] },
        { clip: 'back', at: [0, -1] },
      ],
    };
    expect(blendWeights(dirs, 0, 1)).toEqual({ idle: 0, fwd: 1, right: 0, left: 0, back: 0 });
    expect(blendWeights(dirs, 0, 0).idle).toBe(1);
    const diag = blendWeights(dirs, 0.5, 0.5);
    expect(diag.fwd).toBeCloseTo(diag.right, 6);
    expect(diag.left).toBe(0);
    expect(diag.back).toBe(0);
    const sum = Object.values(blendWeights(dirs, 0.3, -0.7)).reduce((x, y) => x + y, 0);
    expect(sum).toBeCloseTo(1, 6);
  });
});

describe('Animator 的混合', () => {
  test('權重、同步速度（共用進度）、加權平均長度、權重最大的片段', () => {
    const { a, box, frame, actionOf } = setup();
    play.animation(a, 'move', { blend: { walk: 1, run: 1 } });
    frame(100);
    // 長度 1 和 0.5、各一半：平均長度 0.75，walk 以 1/0.75 倍、run 以 0.5/0.75 倍播放
    expect(a.current).toBe('move');
    expect(a.duration).toBeCloseTo(0.75, 6);
    expect(actionOf('walk').timeScale).toBeCloseTo(1 / 0.75, 6);
    expect(actionOf('run').timeScale).toBeCloseTo(0.5 / 0.75, 6);
    expect(box.position.x).toBeCloseTo(2, 5); // 1 × 0.5 + 3 × 0.5
    frame(200);
    // 進度一樣
    expect(actionOf('walk').time / 1).toBeCloseTo(actionOf('run').time / 0.5, 5);
    // 改權重不會重新開始
    const t = actionOf('walk').time;
    a.blend = { walk: 0, run: 3 };
    frame(100);
    expect(actionOf('walk').time).toBeGreaterThan(t);
    expect(box.position.x).toBeCloseTo(3, 5);
    expect(a.clip).toBe('run');
    expect(a.duration).toBeCloseTo(0.5, 6);
  });

  test('片段組合改了：新的片段接在目前的進度；換回單一片段時混合的片段停止', () => {
    const { a, box, frame, actionOf } = setup();
    play.animation(a, 'move', { blend: { walk: 1 } });
    frame(500);
    a.blend = { walk: 1, run: 1 };
    frame(16);
    expect(actionOf('run').time / 0.5).toBeCloseTo(actionOf('walk').time / 1, 1);
    play.animation(a, 'attack');
    frame(16);
    expect(a.current).toBe('attack');
    expect(a.clip).toBe('attack');
    expect(actionOf('walk').isRunning()).toBe(false);
    expect(box.position.x).toBeCloseTo(10, 5);
  });

  test('動畫事件只從權重最大的片段觸發', () => {
    const { a, frame } = setup();
    a.clipEvents = { walk: [{ time: 0.5, name: 'step' }], run: [{ time: 0.25, name: 'step' }] };
    play.animation(a, 'move', { blend: { walk: 0.7, run: 0.3 } });
    // 平均長度 0.85，進度 0.5 在 0.425 秒
    expect(frame(400)).toEqual([]);
    expect(frame(100)).toEqual(['walk:step']);
    a.blend = { walk: 0.2, run: 0.8 };
    // 平均長度 0.6；下一圈的 0.5 進度在 0.6 + 0.3
    expect(frame(600)).toEqual(['run:step']);
  });
});

describe('狀態機的混合樹', () => {
  const def = () => ({
    initial: 'move',
    inputs: { speed: { type: 'number' as const }, attack: { type: 'trigger' as const } },
    states: {
      move: { blend: MOVE },
      attack: { clip: 'attack', loop: false },
    },
    transitions: [
      { from: 'move', to: 'attack', conditions: [{ input: 'attack' }] },
      { from: 'attack', to: 'move', exitTime: 1 },
    ],
  });

  test('依輸入每幀更新權重；轉換到單一片段、播完回到混合', () => {
    const { world, e, a, box, frame } = setup();
    world.add(e, AnimationStateMachine, { definition: def() });
    const sm = world.get(e, AnimationStateMachine)!;
    frame(16);
    expect(a.current).toBe('move');
    expect(box.position.x).toBeCloseTo(0, 5);
    play.setInput(sm, 'speed', 2.5);
    frame(16);
    frame(16);
    expect(a.blend).toEqual({ run: 0.5, idle: 0, walk: 0.5 });
    expect(box.position.x).toBeCloseTo(2, 5);
    play.fireTrigger(sm, 'attack');
    frame(16);
    expect(sm.state).toBe('attack');
    expect(a.blend).toBeNull();
    frame(600);
    frame(16);
    expect(sm.state).toBe('move');
    expect(a.current).toBe('move');
  });

  test('離開時間用混合的長度', () => {
    const { world, e, frame } = setup();
    const d = def();
    d.transitions = [{ from: 'move', to: 'attack', exitTime: 1 } as never];
    world.add(e, AnimationStateMachine, { definition: d });
    const sm = world.get(e, AnimationStateMachine)!;
    play.setInput(sm, 'speed', 1); // 只有 walk（長度 1）
    frame(16);
    frame(800);
    expect(sm.state).toBe('move');
    frame(300);
    expect(sm.state).toBe('attack');
  });

  test('檢查與檔案', () => {
    const bad = checkAnimationStateMachine({
      initial: 'a',
      inputs: { on: { type: 'bool' }, x: { type: 'number' } },
      states: {
        a: { blend: { input: 'on', clips: [] } },
        b: { clip: 'x', blend: { input: 'x', clips: [{ clip: 'p', at: 1 }] } },
        c: { blend: { input: 'x', inputY: 'x', clips: [{ clip: 'p', at: 1 }] } },
        d: {
          blend: {
            input: 'x',
            clips: [
              { clip: 'p', at: 1 },
              { clip: 'q', at: 1 },
            ],
          },
        },
        e: {},
      },
      transitions: [],
    });
    expect(bad).toEqual([
      '狀態「a」的混合的輸入「on」不是 number 輸入',
      '狀態「a」的混合至少要有一個片段',
      '狀態「b」的 clip 和 blend 只能有一個',
      '狀態「c」的混合的「p」位置要是 [x, y]',
      '狀態「d」的混合有兩個片段在同一個位置（1）',
      '狀態「e」沒有片段',
    ]);
    const file = parseAnimSMFile({
      format: 'hero-animsm',
      initial: 'move',
      inputs: { x: { type: 'number' }, y: { type: 'number' } },
      states: {
        move: {
          blend: {
            input: 'x',
            inputY: 'y',
            clips: [
              { clip: 'idle', at: [0, 0] },
              { clip: 'walk', at: [0, 1] },
            ],
          },
        },
      },
      transitions: [],
    });
    expect(file.states.move).toEqual({
      blend: {
        input: 'x',
        inputY: 'y',
        clips: [
          { clip: 'idle', at: [0, 0] },
          { clip: 'walk', at: [0, 1] },
        ],
      },
    });
    expect(parseAnimSMFile(stringifyAnimSMFile(file))).toEqual(file);
    expect(() =>
      parseAnimSMFile({
        format: 'hero-animsm',
        initial: 'm',
        states: { m: { blend: { input: 'x', clips: [{ clip: 'a', at: 'x' }] } } },
        transitions: [],
      }),
    ).toThrow('at 要是數字或 [x, y]');
  });
});
