import { describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin, World } from '../src/ecs';
import { ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin, SceneObject } from '../src/render';
import {
  AnimationPlugin,
  AnimationStateChanged,
  AnimationStateMachine,
  Animator,
  checkAnimationStateMachine,
  Easing,
  Timeline,
  TweenManager,
  play,
  type AnimationStateMachineDef,
} from '../src/animation';
import { fakeScheduler } from './helpers';

const close = (a: number, b: number) => expect(a).toBeCloseTo(b, 5);

describe('緩動曲線', () => {
  test('起點 0、終點 1', () => {
    for (const [name, fn] of Object.entries(Easing)) {
      expect(fn(0), name).toBeCloseTo(0, 5);
      expect(fn(1), name).toBeCloseTo(1, 5);
    }
    close(Easing.quadIn(0.5), 0.25);
  });
});

describe('補間', () => {
  test('基本補間、完成回呼、finished 為 true', async () => {
    const m = new TweenManager();
    const pos = new THREE.Vector3();
    const done = vi.fn();
    const t = m.to(pos, { x: 10 }, { duration: 1, easing: 'linear', onComplete: done });
    m.update(0.25);
    close(pos.x, 2.5);
    m.update(1);
    expect(pos.x).toBe(10);
    expect(done).toHaveBeenCalledOnce();
    expect(m.count).toBe(0);
    await expect(t.finished).resolves.toBe(true);
  });

  test('延遲期間不碰目標；停止時 finished 為 false', async () => {
    const m = new TweenManager();
    const o = { v: 0 };
    const t = m.to(o, { v: 1 }, { duration: 1, delay: 1, easing: 'linear' });
    o.v = 5; // 延遲期間外部修改
    m.update(0.5);
    expect(o.v).toBe(5);
    m.update(1); // 從 5 開始補間
    close(o.v, 5 + (1 - 5) * 0.5);
    t.stop();
    await expect(t.finished).resolves.toBe(false);
  });

  test('來回重複（yoyo）與跳到結尾', () => {
    const m = new TweenManager();
    const o = { v: 0 };
    m.to(o, { v: 10 }, { duration: 1, easing: 'linear', repeat: 1, yoyo: true });
    m.update(1.25); // 第二輪倒播 0.25
    close(o.v, 7.5);
    m.update(5);
    expect(o.v).toBe(0);
    expect(m.count).toBe(0);

    const p = { v: 0 };
    const t = m.to(p, { v: 4 }, { duration: 1, repeat: Infinity });
    m.update(0.1);
    t.stop(true);
    expect(p.v).toBe(4);
  });

  test('實體銷毀時自動停止、killTweensOf、不受時間縮放', () => {
    const w = new World();
    const m = new TweenManager(w);
    const e = w.create();
    const a = { v: 0 },
      b = { v: 0 },
      c = { v: 0 };
    m.to(a, { v: 1 }, { duration: 1, entity: e });
    m.to(b, { v: 1 }, { duration: 1 });
    m.to(c, { v: 10 }, { duration: 1, easing: 'linear', unscaled: true });
    w.destroy(e);
    m.killTweensOf(b);
    m.update(0, 0.5); // 遊戲時間暫停（縮放 0），真實時間 0.5 秒
    expect([a.v, b.v]).toEqual([0, 0]);
    close(c.v, 5);
    expect(m.count).toBe(1);
  });

  test('不是數字的屬性報錯', () => {
    const m = new TweenManager();
    expect(() => m.to({ name: 'x' } as Record<string, unknown>, { name: 'y' } as never, { duration: 1 })).toThrow(
      /不是數字/,
    );
  });
});

describe('時間軸', () => {
  test('同一屬性的連續步驟、同時開始、呼叫順序', () => {
    const m = new TweenManager();
    const s = { x: 1 };
    const o = { a: 0 };
    const log: string[] = [];
    const tl = new Timeline()
      .to(s, { x: 2 }, { duration: 1, easing: 'linear' })
      .to(o, { a: 1 }, { duration: 1, easing: 'linear', at: '<' })
      .call(() => log.push('mid'))
      .to(s, { x: 0 }, { duration: 1, easing: 'linear' })
      .wait(0.5)
      .call(() => log.push('end'));
    expect(tl.duration).toBe(2.5);
    m.play(tl);
    m.update(0.5);
    close(s.x, 1.5);
    close(o.a, 0.5);
    expect(log).toEqual([]);
    m.update(1); // t = 1.5：第二段走了一半，起點接續第一段的終點 2
    close(s.x, 1);
    expect(log).toEqual(['mid']);
    m.update(5);
    expect(s.x).toBe(0);
    expect(log).toEqual(['mid', 'end']);
  });

  test('一次跳過多段也會得到正確數值；重複時回到初始值', () => {
    const m = new TweenManager();
    const s = { x: 0 };
    const tl = new Timeline()
      .to(s, { x: 10 }, { duration: 1, easing: 'linear' })
      .to(s, { x: 20 }, { duration: 1, easing: 'linear' });
    m.play(tl, { repeat: 1 });
    m.update(1.5); // 直接跳進第二段
    close(s.x, 15);
    m.update(0.75); // 進入第二輪 0.25
    close(s.x, 2.5);
  });

  test('fromTo 與 delay 等待', async () => {
    const m = new TweenManager();
    const o = { v: 100 };
    m.fromTo(o, { v: 0 }, { v: 1 }, { duration: 1, easing: 'linear' });
    m.update(0.5);
    close(o.v, 0.5);
    let waited = false;
    m.delay(1).finished.then(() => (waited = true));
    m.update(0.6);
    await Promise.resolve();
    expect(waited).toBe(false);
    m.update(0.5);
    await Promise.resolve();
    expect(waited).toBe(true);
  });
});

// ───────── Animator 與狀態機 ─────────

/** 建立一個有子節點 'box' 的模型，以及兩個片段 */
function makeRig() {
  const root = new THREE.Group();
  const box = new THREE.Object3D();
  box.name = 'box';
  root.add(box);
  const track = (name: string, to: number, duration = 1) =>
    new THREE.AnimationClip(name, duration, [new THREE.NumberKeyframeTrack('box.position[x]', [0, duration], [0, to])]);
  return { root, box, clips: [track('walk', 10), track('jump', -10, 0.5)] };
}

function setupEngine() {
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
  const anim = new AnimationPlugin();
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 0.1, maxDelta: 1, pauseOnHidden: false });
  engine
    .use(ecs)
    .use(new ScenePlugin())
    .use(new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } }))
    .use(anim);
  engine.start();
  return { clock, world: ecs.world, anim };
}

describe('Animator', () => {
  test('播放、交叉淡入淡出、播放速度、暫停', () => {
    const { clock, world, anim } = setupEngine();
    const { root, box, clips } = makeRig();
    const e = world.spawn(
      Transform,
      SceneObject.with({ object: root }),
      Animator.with({ clips, play: 'walk', fade: 0.5 }),
    );
    clock.frame(250);
    const a = world.get(e, Animator)!;
    expect(a.current).toBe('walk');
    close(a.time, 0.25);
    close(box.position.x, 2.5);

    play.animation(a, 'jump');
    clock.frame(250); // 淡入淡出中：兩個動作都有權重
    const mixer = anim.animators.mixerOf(e)!;
    const walk = mixer.existingAction(clips[0])!;
    const jump = mixer.existingAction(clips[1])!;
    expect(walk.getEffectiveWeight()).toBeGreaterThan(0);
    expect(jump.getEffectiveWeight()).toBeGreaterThan(0);
    clock.frame(500);
    expect(walk.getEffectiveWeight()).toBe(0);
    expect(a.current).toBe('jump');

    a.speed = 2;
    const before = a.time;
    clock.frame(100);
    close(a.time - before, 0.2);
    a.paused = true;
    clock.frame(100);
    close(a.time - before, 0.2);
  });

  test('不循環片段播完會停在最後一格並標記 finished；restart 從頭播', () => {
    const { clock, world } = setupEngine();
    const { root, box, clips } = makeRig();
    const e = world.spawn(Transform, SceneObject.with({ object: root }), Animator.with({ clips, fade: 0 }));
    const a = world.get(e, Animator)!;
    play.animation(a, 'jump', { loop: false });
    clock.frame(300);
    expect(a.finished).toBe(false);
    clock.frame(300);
    expect(a.finished).toBe(true);
    close(box.position.x, -10);
    play.animation(a, 'jump', { restart: true });
    clock.frame(100);
    expect(a.finished).toBe(false);
    close(a.time, 0.1);
  });

  test('找不到片段會警告一次；根物件晚到也能開始；移除元件會清理', () => {
    const { clock, world, anim } = setupEngine();
    const { root, clips } = makeRig();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const e = world.spawn(Transform, Animator.with({ clips, play: 'nope' }));
    clock.frame(16);
    expect(world.get(e, Animator)!.current).toBeNull(); // 還沒有根物件
    world.add(e, SceneObject, { object: root });
    clock.frame(16);
    clock.frame(16);
    expect(warn).toHaveBeenCalledOnce();
    warn.mockRestore();

    play.animation(world.get(e, Animator)!, 'walk');
    clock.frame(16);
    expect(world.get(e, Animator)!.current).toBe('walk');
    world.remove(e, Animator);
    expect(anim.animators.mixerOf(e)).toBeUndefined();
  });
});

describe('動畫狀態機', () => {
  const def: AnimationStateMachineDef = {
    initial: 'walk',
    states: { walk: { clip: 'walk' }, jump: { clip: 'jump', loop: false }, idle: { clip: 'walk', speed: 0 } },
    transitions: [
      { from: '*', to: 'jump', trigger: 'jump', fade: 0 },
      { from: 'jump', to: 'walk', onFinish: true },
      { from: 'walk', to: 'idle', when: (p) => p.tired === true },
    ],
  };

  test('初始狀態、觸發器、播完自動返回、條件轉換', () => {
    const { clock, world } = setupEngine();
    const { root, clips } = makeRig();
    const e = world.spawn(
      Transform,
      SceneObject.with({ object: root }),
      Animator.with({ clips }),
      AnimationStateMachine.with({ definition: def }),
    );
    const sm = world.get(e, AnimationStateMachine)!;
    const a = world.get(e, Animator)!;
    clock.frame(100);
    expect([sm.state, a.current]).toEqual(['walk', 'walk']);

    play.trigger(sm, 'jump');
    clock.frame(100);
    expect([sm.state, sm.previous, a.current, a.loop]).toEqual(['jump', 'walk', 'jump', false]);
    expect(sm.triggers.size).toBe(0);

    clock.frame(300);
    expect(sm.state).toBe('jump');
    clock.frame(300); // 片段播完
    clock.frame(16); // 狀態機下一幀看到 finished
    expect(sm.state).toBe('walk');

    sm.params.tired = true;
    clock.frame(16);
    expect([sm.state, a.speed]).toEqual(['idle', 0]);
  });

  test('定義錯誤時提早報錯', () => {
    const { clock, world } = setupEngine();
    world.spawn(
      Animator,
      AnimationStateMachine.with({
        definition: { initial: 'a', states: { a: { clip: 'x' } }, transitions: [{ from: 'a', to: 'missing' }] },
      }),
    );
    expect(() => clock.frame(16)).toThrow(/目標狀態「missing」不存在/);
  });
});

describe('動畫狀態機：輸入、條件、離開時間（可以存成檔案的寫法）', () => {
  /** walk 1 秒、run 0.5 秒（循環）、attack 0.5 秒（不循環） */
  function rig() {
    const root = new THREE.Group();
    const box = new THREE.Object3D();
    box.name = 'box';
    root.add(box);
    const clip = (name: string, duration: number) =>
      new THREE.AnimationClip(name, duration, [
        new THREE.NumberKeyframeTrack('box.position[x]', [0, duration], [0, 1]),
      ]);
    return { root, clips: [clip('idle', 1), clip('walk', 1), clip('run', 0.5), clip('attack', 0.5)] };
  }
  function spawn(def: AnimationStateMachineDef) {
    const { clock, world } = setupEngine();
    const { root, clips } = rig();
    const e = world.spawn(
      Transform,
      SceneObject.with({ object: root }),
      Animator.with({ clips }),
      AnimationStateMachine.with({ definition: def }),
    );
    return { clock, world, e, sm: world.get(e, AnimationStateMachine)!, a: world.get(e, Animator)! };
  }
  const locomotion: AnimationStateMachineDef = {
    initial: 'idle',
    inputs: {
      speed: { type: 'number' },
      grounded: { type: 'bool', default: true },
      attack: { type: 'trigger' },
    },
    states: {
      idle: { clip: 'idle' },
      walk: { clip: 'walk' },
      run: { clip: 'run', speedInput: 'speed', speed: 0.5 },
      attack: { clip: 'attack', loop: false },
    },
    transitions: [
      { from: '*', to: 'attack', conditions: [{ input: 'attack' }, { input: 'grounded' }], fade: 0 },
      { from: 'attack', to: 'idle', exitTime: 1 },
      { from: 'idle', to: 'walk', conditions: [{ input: 'speed', op: '>', value: 0.1 }] },
      { from: 'walk', to: 'run', conditions: [{ input: 'speed', op: '>=', value: 3 }] },
      { from: 'run', to: 'walk', conditions: [{ input: 'speed', op: '<', value: 3 }] },
      { from: 'walk', to: 'idle', conditions: [{ input: 'speed', op: '<=', value: 0.1 }] },
    ],
  };

  test('輸入的預設值；數字條件依序轉換；狀態變化發出事件', () => {
    const { clock, world, e, sm } = spawn(locomotion);
    const changes: string[] = [];
    world.events.on(AnimationStateChanged, (ev) =>
      changes.push(`${ev.from}→${ev.to}#${ev.transition}${ev.entity === e ? '' : '?'}`),
    );
    clock.frame(16);
    expect(sm.state).toBe('idle');
    expect(play.getInput(sm, 'speed')).toBe(0);
    expect(play.getInput(sm, 'grounded')).toBe(true);
    expect(play.getInput(sm, 'attack')).toBe(false);

    play.setInput(sm, 'speed', 1);
    clock.frame(16);
    expect(sm.state).toBe('walk');
    play.setInput(sm, 'speed', 4);
    clock.frame(16);
    expect(sm.state).toBe('run');
    play.setInput(sm, 'speed', 0);
    clock.frame(16);
    clock.frame(16);
    expect(sm.state).toBe('idle');
    expect(changes).toEqual(['null→idle#null', 'idle→walk#2', 'walk→run#3', 'run→walk#4', 'walk→idle#5']);
  });

  test('觸發器輸入：所有條件成立才轉換、用掉就消失、只保留一幀；任何狀態可以用觸發器重新進入自己', () => {
    const { clock, sm, a } = spawn(locomotion);
    clock.frame(16);
    play.setInput(sm, 'grounded', false);
    play.fireTrigger(sm, 'attack');
    clock.frame(16);
    expect(sm.state).toBe('idle'); // grounded 不成立
    clock.frame(16);
    play.setInput(sm, 'grounded', true);
    clock.frame(16);
    expect(sm.state).toBe('idle'); // 觸發器只保留一幀
    play.setInput(sm, 'attack', true); // trigger 型別用 setInput 也是觸發
    clock.frame(16);
    expect([sm.state, a.current, a.loop]).toEqual(['attack', 'attack', false]);
    expect(sm.triggers.size).toBe(0);
    clock.frame(100);
    const token = a.token;
    play.fireTrigger(sm, 'attack');
    clock.frame(16);
    expect(sm.state).toBe('attack');
    expect(a.token).toBe(token + 1); // 從頭播放
  });

  test('離開時間：不循環的片段播完才離開；循環的片段可以等播兩次', () => {
    const { clock, sm } = spawn(locomotion);
    clock.frame(16);
    play.fireTrigger(sm, 'attack');
    clock.frame(16);
    expect(sm.state).toBe('attack');
    clock.frame(200);
    clock.frame(200);
    expect(sm.state).toBe('attack'); // 0.4 秒，片段 0.5 秒
    clock.frame(200);
    expect(sm.state).toBe('idle');

    const twice = spawn({
      initial: 'walk',
      states: { walk: { clip: 'walk' }, idle: { clip: 'idle' } },
      transitions: [{ from: 'walk', to: 'idle', exitTime: 2 }],
    });
    twice.clock.frame(16);
    for (let i = 0; i < 9; i++) twice.clock.frame(200); // 約 1.8 秒
    expect(twice.sm.state).toBe('walk');
    twice.clock.frame(200);
    twice.clock.frame(200);
    expect(twice.sm.state).toBe('idle');
  });

  test('速度輸入：每幀更新播放速度，離開時間照實際播放的時間算', () => {
    const { clock, sm, a } = spawn({
      initial: 'run',
      inputs: { speed: { type: 'number', default: 2 } },
      states: { run: { clip: 'run', speedInput: 'speed', speed: 0.5 }, idle: { clip: 'idle' } },
      transitions: [{ from: 'run', to: 'idle', exitTime: 1 }],
    });
    clock.frame(16);
    expect(a.speed).toBe(1); // 0.5 × 2
    play.setInput(sm, 'speed', 4);
    clock.frame(100);
    expect(a.speed).toBe(2);
    clock.frame(100);
    clock.frame(100); // 約 0.1 + 0.2 + 0.2 秒的片段時間 ≥ 0.5 秒
    clock.frame(16);
    expect(sm.state).toBe('idle');
  });

  test('任何狀態：預設不重新進入自己，allowSelf 時可以', () => {
    const def = (allowSelf: boolean): AnimationStateMachineDef => ({
      initial: 'idle',
      inputs: { hurt: { type: 'bool' } },
      states: { idle: { clip: 'idle' }, hurt: { clip: 'attack', loop: false } },
      transitions: [{ from: '*', to: 'hurt', conditions: [{ input: 'hurt' }], allowSelf }],
    });
    for (const allow of [false, true]) {
      const { clock, sm, a } = spawn(def(allow));
      clock.frame(16);
      play.setInput(sm, 'hurt', true);
      clock.frame(16);
      const token = a.token;
      clock.frame(16);
      expect(a.token - token, String(allow)).toBe(allow ? 1 : 0);
    }
  });

  test('程式寫的條件（when、trigger、params）照樣可以用，也可以和資料條件一起用', () => {
    const { clock, sm } = spawn({
      initial: 'idle',
      states: { idle: { clip: 'idle' }, walk: { clip: 'walk' } },
      transitions: [
        { from: 'idle', to: 'walk', conditions: [{ input: 'speed', op: '>', value: 1 }], when: (p) => p.ok === true },
      ],
    });
    clock.frame(16);
    sm.params.speed = 2;
    clock.frame(16);
    expect(sm.state).toBe('idle');
    sm.params.ok = true;
    clock.frame(16);
    expect(sm.state).toBe('walk');
  });

  test('檢查定義：列出所有錯誤', () => {
    expect(checkAnimationStateMachine(locomotion)).toEqual([]);
    const errors = checkAnimationStateMachine({
      initial: 'nope',
      inputs: { speed: { type: 'number', default: true as never }, x: { type: 'float' as never } },
      states: { a: { clip: 'a', speedInput: 'missing' } },
      transitions: [
        { from: 'a', to: 'b' },
        {
          from: 'a',
          to: 'a',
          exitTime: -1,
          conditions: [{ input: 'jump' }, { input: 'speed', op: '=>' as never, value: false }],
        },
      ],
    });
    for (const text of [
      '初始狀態「nope」不存在',
      '輸入「speed」的預設值要是數字',
      '輸入「x」的型別「float」不對',
      '速度輸入「missing」不是 number 輸入',
      '目標狀態「b」不存在',
      '離開時間要是 0 以上的數字',
      '不存在的輸入「jump」',
      '比較方式「=>」不對',
      '「speed」要和數字比較',
    ])
      expect(errors.join('\n')).toContain(text);
    expect(errors).toHaveLength(9);
  });
});
