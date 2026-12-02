import { describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import {
  AnimationClipEvent,
  AnimationPlugin,
  AnimationStateChanged,
  AnimationStateMachine,
  type AnimationStateMachineDef,
  Animator,
  animatorLayer,
  checkAnimationStateMachine,
  play,
} from '../src/animation';
import { parseAnimSMFile, stringifyAnimSMFile } from '../src/animation/smFile';
import { fakeScheduler } from './helpers';

/**
 * 骨架：root → body → arm → hand，root → leg
 * 片段：
 * - run：body、arm、hand、leg 的 x 都是 1
 * - wave：arm、hand、leg 的 x 都是 5
 * - lift：hand 的 x 從 0 到 2（疊加用：第一格是 0，加上去的是差值）
 */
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
  const node = (name: string, parent: THREE.Object3D) => {
    const o = new THREE.Object3D();
    o.name = name;
    parent.add(o);
    return o;
  };
  const root = new THREE.Group();
  const body = node('body', root);
  const arm = node('arm', body);
  const hand = node('hand', arm);
  const leg = node('leg', root);
  const track = (n: string, times: number[], values: number[]) =>
    new THREE.NumberKeyframeTrack(`${n}.position[x]`, times, values);
  const hold = (name: string, d: number, value: number, nodes: string[]) =>
    new THREE.AnimationClip(
      name,
      d,
      nodes.map((n) => track(n, [0, d], [value, value])),
    );
  const clips = [
    hold('run', 1, 1, ['body', 'arm', 'hand', 'leg']),
    hold('wave', 0.5, 5, ['arm', 'hand', 'leg']),
    new THREE.AnimationClip('lift', 1, [track('hand', [0, 1], [0, 2])]),
  ];
  const e = world.spawn(Transform, SceneObject.with({ object: root }), Animator.with({ clips, fade: 0 }));
  const a = world.get(e, Animator)!;
  const x = () => ({ body: body.position.x, arm: arm.position.x, hand: hand.position.x, leg: leg.position.x });
  return { world, e, a, x, frame: (ms: number) => clock.frame(ms) };
}

describe('Animator 的圖層', () => {
  test('遮罩：只影響選的骨骼與子骨骼；權重 0.5 時一半一半；不含子骨骼時只有那一根', () => {
    const { a, x, frame } = setup();
    play.animation(a, 'run');
    a.layers.push(animatorLayer({ play: 'wave', mask: ['arm'], fade: 0 }));
    frame(100);
    expect(x()).toEqual({ body: 1, arm: 5, hand: 5, leg: 1 });
    a.layers[0].weight = 0.5;
    frame(16);
    expect(x()).toEqual({ body: 1, arm: 3, hand: 3, leg: 1 });
    a.layers[0].weight = 1;
    a.layers[0].maskChildren = false;
    frame(16);
    expect(x()).toEqual({ body: 1, arm: 5, hand: 1, leg: 1 });
  });

  test('圖層不播時下面的動作照常；拿掉圖層時還原', () => {
    const { a, x, frame } = setup();
    play.animation(a, 'run');
    a.layers.push(animatorLayer({ mask: ['arm'], fade: 0 }));
    frame(100);
    expect(x().arm).toBe(1);
    play.animation(a.layers[0], 'wave');
    frame(16);
    expect(x().arm).toBe(5);
    a.layers.length = 0;
    frame(16);
    expect(x()).toEqual({ body: 1, arm: 1, hand: 1, leg: 1 });
  });

  test('不循環的片段播完停在最後一格：靜止的姿勢也一直蓋在下面的動作上', () => {
    const { a, x, frame } = setup();
    play.animation(a, 'run');
    a.layers.push(animatorLayer({ play: 'wave', loop: false, mask: ['arm'], fade: 0 }));
    frame(600);
    expect(a.layers[0].finished).toBe(true);
    frame(16);
    frame(16);
    expect(x().arm).toBe(5);
  });

  test('疊加：加上片段和第一格的差值', () => {
    const { a, x, frame } = setup();
    play.animation(a, 'run');
    a.layers.push(animatorLayer({ play: 'lift', mode: 'additive', fade: 0 }));
    frame(16);
    frame(484); // lift 播到 0.5 秒：差值 1
    expect(x().hand).toBeCloseTo(2, 1);
    expect(x().arm).toBe(1);
  });

  test('圖層的動畫事件標上第幾層', () => {
    const { world, a, frame } = setup();
    const got: string[] = [];
    world.events.on(AnimationClipEvent, (ev) => got.push(`${ev.layer}:${ev.clip}:${ev.name}`));
    a.clipEvents = { wave: [{ time: 0.1, name: 'hi' }], run: [{ time: 0.1, name: 'step' }] };
    play.animation(a, 'run');
    a.layers.push(animatorLayer({ play: 'wave', mask: ['arm'], fade: 0 }));
    frame(200);
    expect(got.sort()).toEqual(['0:run:step', '1:wave:hi']);
  });
});

describe('狀態機的圖層', () => {
  const def = (): AnimationStateMachineDef => ({
    initial: 'run',
    inputs: { attack: { type: 'trigger' }, aim: { type: 'number' } },
    states: { run: { clip: 'run' } },
    transitions: [],
    layers: [
      {
        name: 'upper',
        mask: ['arm'],
        weightInput: 'aim',
        initial: 'none',
        states: { none: {}, wave: { clip: 'wave', loop: false, fade: 0 } },
        transitions: [
          { from: 'none', to: 'wave', conditions: [{ input: 'attack' }] },
          { from: 'wave', to: 'none', exitTime: 1, fade: 0 },
        ],
      },
    ],
  });

  test('上半身播攻擊、下半身繼續跑；權重跟著輸入；播完回到不播；狀態變化標上圖層', () => {
    const { world, e, x, frame } = setup();
    const changes: string[] = [];
    world.events.on(AnimationStateChanged, (ev) => changes.push(`${ev.layer}:${ev.from}→${ev.to}`));
    world.add(e, AnimationStateMachine, { definition: def() });
    const sm = world.get(e, AnimationStateMachine)!;
    frame(16);
    expect(changes).toEqual(['0:null→run', '1:null→none']);
    expect(sm.layers.map((l) => [l.name, l.state])).toEqual([['upper', 'none']]);
    play.setInput(sm, 'aim', 1);
    play.fireTrigger(sm, 'attack');
    frame(16);
    frame(16);
    expect(sm.layers[0].state).toBe('wave');
    expect(x()).toEqual({ body: 1, arm: 5, hand: 5, leg: 1 });
    play.setInput(sm, 'aim', 0.5);
    frame(16);
    expect(sm.layers[0].weight).toBe(0.5);
    expect(x().arm).toBe(3);
    expect(sm.state).toBe('run');
    frame(600);
    expect(sm.layers[0].state).toBe('none');
    frame(16);
    expect(x()).toEqual({ body: 1, arm: 1, hand: 1, leg: 1 });
    expect(changes.slice(2)).toEqual(['1:none→wave', '1:wave→none']);
  });

  test('檢查與檔案（圖層的節點位置存在 editor.layers）', () => {
    const bad = def();
    bad.layers!.push({ name: 'upper', mode: 'mix' as never, weight: 2, initial: 'x', states: {}, transitions: [] });
    bad.states.run = {};
    expect(checkAnimationStateMachine(bad)).toEqual([
      '狀態「run」沒有片段',
      '有兩個圖層都叫「upper」',
      '圖層「upper」的 mode 要是 override 或 additive',
      '圖層「upper」的權重要在 0～1 之間',
      '圖層「upper」的初始狀態「x」不存在',
    ]);
    const file = parseAnimSMFile({
      format: 'hero-animsm',
      ...def(),
      editor: { layers: { upper: { none: [0, 0], wave: [200, 0], gone: [1, 1] }, nope: { a: [0, 0] } } },
    });
    expect(file.layers![0].states.none).toEqual({});
    expect(file.editor).toEqual({ layers: { upper: { none: [0, 0], wave: [200, 0] } } });
    expect(parseAnimSMFile(stringifyAnimSMFile(file))).toEqual(file);
    expect(() =>
      parseAnimSMFile({
        format: 'hero-animsm',
        ...def(),
        layers: [{ name: 'u', initial: 'a', states: { a: { clip: 3 } } }],
      }),
    ).toThrow('圖層「u」的狀態「a」的 clip');
  });
});
