import { describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import { AIPlugin, Brain, behaviorTreeAsset, type BTFile, type BTNodeData } from '../src/ai';
import { AnimationControlKey, AnimationPlugin, AnimationStateMachine, Animator } from '../src/animation';
import { fakeScheduler } from './helpers';

function setup(withAnimation = true) {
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
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 1 / 30, maxDelta: 0.1, pauseOnHidden: false });
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(new AIPlugin());
  if (withAnimation) engine.use(new AnimationPlugin());
  engine.start();
  const world = ecs.world;
  const root = new THREE.Group();
  const box = new THREE.Object3D();
  box.name = 'box';
  root.add(box);
  const clip = (name: string, d: number) =>
    new THREE.AnimationClip(name, d, [new THREE.NumberKeyframeTrack('box.position[x]', [0, d], [0, 1])]);
  const e = world.spawn(
    Transform,
    SceneObject.with({ object: root }),
    Animator.with({ clips: [clip('idle', 1), clip('run', 1), clip('attack', 0.5)], fade: 0 }),
  );
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 30); i++) clock.frame(1000 / 30);
  };
  const brain = (root: BTNodeData, blackboard: BTFile['blackboard'] = {}) => {
    const asset = behaviorTreeAsset({ format: 'hero-bt', version: 1, blackboard, root });
    world.add(e, Brain, { tree: asset.create(), blackboard: asset.blackboard() });
    return world.get(e, Brain)!;
  };
  return { world, e, run, brain };
}

const smDef = () => ({
  initial: 'idle',
  inputs: { speed: { type: 'number' as const }, attack: { type: 'trigger' as const } },
  states: { idle: { clip: 'idle' }, run: { clip: 'run' }, attack: { clip: 'attack', loop: false } },
  transitions: [
    { from: 'idle', to: 'run', conditions: [{ input: 'speed', op: '>' as const, value: 1 }] },
    { from: 'run', to: 'idle', conditions: [{ input: 'speed', op: '<=' as const, value: 1 }] },
    { from: '*', to: 'attack', conditions: [{ input: 'attack' }] },
    { from: 'attack', to: 'idle', exitTime: 1 },
  ],
});

describe('行為樹的動畫節點', () => {
  test('觸發動畫 → 等待動畫（播完一次）：攻擊做完才往下', () => {
    const { world, e, run, brain } = setup();
    world.add(e, AnimationStateMachine, { definition: smDef() });
    const sm = world.get(e, AnimationStateMachine)!;
    const b = brain(
      {
        type: 'sequence',
        id: 'r',
        children: [
          { type: 'animTrigger', id: 't', params: { input: 'attack' } },
          { type: 'animWait', id: 'w', params: { until: 'finish' } },
          { type: 'add', id: 'a', params: { key: 'n', amount: 1 } },
          { type: 'wait', id: 'z', params: { seconds: 10 } },
        ],
      },
      { n: { type: 'number', default: 0 } },
    );
    run(0.2);
    expect(sm.state).toBe('attack');
    expect(b.blackboard.n).toBe(0);
    run(0.4);
    expect(b.blackboard.n).toBe(1);
  });

  test('設定動畫輸入（黑板的值）與「動畫狀態是」；等待進入、離開狀態', () => {
    const { world, e, run, brain } = setup();
    world.add(e, AnimationStateMachine, { definition: smDef() });
    const sm = world.get(e, AnimationStateMachine)!;
    const b = brain(
      {
        type: 'sequence',
        id: 'r',
        children: [
          { type: 'animInput', id: 'i', params: { input: 'speed', value: '$spd' } },
          { type: 'animWait', id: 'w', params: { state: 'run', until: 'enter' } },
          { type: 'set', id: 's', params: { key: 'running', value: true } },
          {
            type: 'selector',
            id: 'q',
            children: [
              { type: 'animState', id: 'c', params: { state: 'run' } },
              { type: 'set', id: 's2', params: { key: 'running', value: false } },
            ],
          },
        ],
      },
      { spd: { type: 'number', default: 3 }, running: { type: 'boolean', default: false } },
    );
    run(0.3);
    expect(sm.params.speed).toBe(3);
    expect(sm.state).toBe('run');
    expect(b.blackboard.running).toBe(true);

    // 等待離開：速度降下來之後才成功
    const b2 = brain(
      {
        type: 'sequence',
        id: 'r',
        children: [
          { type: 'animWait', id: 'w', params: { state: 'run', until: 'leave', timeout: 0 } },
          { type: 'set', id: 's', params: { key: 'left', value: true } },
        ],
      },
      { left: { type: 'boolean', default: false } },
    );
    run(0.5);
    expect(b2.blackboard.left).toBe(false);
    sm.params.speed = 0;
    run(0.2);
    expect(b2.blackboard.left).toBe(true);
  });

  test('等待動畫的時間限制：沒等到就失敗', () => {
    const { world, e, run, brain } = setup();
    world.add(e, AnimationStateMachine, { definition: smDef() });
    const b = brain(
      {
        type: 'selector',
        id: 'r',
        children: [
          { type: 'animWait', id: 'w', params: { state: 'run', until: 'enter', timeout: 0.5 } },
          { type: 'set', id: 's', params: { key: 'gaveUp', value: true } },
        ],
      },
      { gaveUp: { type: 'boolean', default: false } },
    );
    run(0.3);
    expect(b.blackboard.gaveUp).toBe(false);
    run(0.4);
    expect(b.blackboard.gaveUp).toBe(true);
  });

  test('播放動畫（沒有狀態機）：不循環時等播完', () => {
    const { world, e, run, brain } = setup();
    const a = world.get(e, Animator)!;
    const b = brain(
      {
        type: 'sequence',
        id: 'r',
        children: [
          { type: 'animPlay', id: 'p', params: { clip: 'attack', fade: 0 } },
          { type: 'add', id: 'a', params: { key: 'n', amount: 1 } },
          { type: 'animPlay', id: 'p2', params: { clip: 'idle', loop: true } },
          { type: 'wait', id: 'z', params: { seconds: 10 } },
        ],
      },
      { n: { type: 'number', default: 0 } },
    );
    run(0.2);
    expect(a.current).toBe('attack');
    expect(b.blackboard.n).toBe(0);
    run(0.5);
    expect(b.blackboard.n).toBe(1);
    expect(a.current).toBe('idle');
    expect(a.loop).toBe(true);
  });

  test('沒有 AnimationPlugin、沒有狀態機時失敗並警告一次', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const { world, run, brain } = setup(false);
    expect(world.getResource(AnimationControlKey)).toBeUndefined();
    const b = brain(
      {
        type: 'selector',
        id: 'r',
        children: [
          { type: 'animTrigger', id: 't', params: { input: 'attack' } },
          { type: 'add', id: 'a', params: { key: 'n', amount: 1 } },
        ],
      },
      { n: { type: 'number', default: 0 } },
    );
    run(0.2);
    expect(b.blackboard.n).toBeGreaterThan(1);
    expect(warn.mock.calls.filter((c) => String(c[0]).includes('AnimationPlugin'))).toHaveLength(1);

    const s2 = setup();
    const b2 = s2.brain(
      {
        type: 'selector',
        id: 'r',
        children: [
          { type: 'animInput', id: 'i', params: { input: 'speed', value: 2 } },
          { type: 'set', id: 's', params: { key: 'failed', value: true } },
        ],
      },
      { failed: { type: 'boolean', default: false } },
    );
    s2.run(0.1);
    expect(b2.blackboard.failed).toBe(true);
    expect(warn.mock.calls.some((c) => String(c[0]).includes('沒有 AnimationStateMachine'))).toBe(true);
    warn.mockRestore();
  });
});
