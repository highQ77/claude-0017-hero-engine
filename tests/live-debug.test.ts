/** 行為樹、動畫狀態機的即時除錯：遊戲那端的連線（真的 BroadcastChannel）、網址參數 */
import { afterEach, describe, expect, test, vi } from 'vitest';
import { AnimationStateMachine, type AnimationStateMachineDef, Animator } from '../src/animation';
import {
  ANIM_DEBUG_CHANNEL,
  AnimDebugBridge,
  type AnimDebugMessage,
  portableDefinition,
} from '../src/animation/animDebug';
import { updateStateMachines } from '../src/animation/StateMachine';
import { Brain, behaviorTreeAsset } from '../src/ai';
import { BTDebugBridge, type BTDebugMessage, BT_DEBUG_CHANNEL } from '../src/ai/btDebug';
import { World } from '../src/ecs';
import { Name } from '../src/scene';
import { debugIdOf } from '../src/scene/debugBridge';
import { liveUrl, parseLive } from '../src/editors/shared/liveEditor';

const DEF: AnimationStateMachineDef = {
  initial: 'idle',
  inputs: { speed: { type: 'number' }, hit: { type: 'trigger' } },
  states: { idle: { clip: 'Idle' }, run: { clip: 'Run' } },
  transitions: [
    { from: 'idle', to: 'run', conditions: [{ input: 'speed', op: '>', value: 1 }] },
    { from: 'run', to: 'idle', conditions: [{ input: 'hit' }] },
  ],
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  for (const f of cleanups.splice(0)) f();
});

/** 編輯器這一端 */
function editor<M extends { type: string }>(name: string) {
  const channel = new BroadcastChannel(name);
  const got: M[] = [];
  channel.onmessage = (e) => got.push((e as MessageEvent<M>).data);
  cleanups.push(() => channel.close());
  return {
    got,
    send: (m: M) => channel.postMessage(m),
    wait: <T extends M['type']>(type: T, n = 1) =>
      vi.waitFor(() => {
        const list = got.filter((m) => m.type === type);
        if (list.length < n) throw new Error(`沒有收到 ${type}`);
        return list.at(-1) as Extract<M, { type: T }>;
      }),
  };
}

describe('動畫狀態機', () => {
  function setup(src = '') {
    const world = new World();
    const e = world.spawn(Name.with({ value: '士兵' }), Animator, AnimationStateMachine.with({ src, definition: DEF }));
    const ed = editor<AnimDebugMessage>(ANIM_DEBUG_CHANNEL);
    const bridge = new AnimDebugBridge(world);
    cleanups.push(() => bridge.dispose());
    const frame = (dt = 0.1) => {
      updateStateMachines(world, dt);
      bridge.update(dt);
    };
    return { world, e, ed, bridge, frame, game: debugIdOf(world) };
  }

  test('清單；開始看時馬上送一次（遊戲暫停也看得到）；換狀態、改輸入、觸發', async () => {
    const { world, e, ed, frame, game } = setup();
    expect((await ed.wait('machines')).list).toEqual([{ entity: e, name: '士兵', src: '' }]);
    ed.send({ type: 'watch', game, entity: e });
    const first = await ed.wait('state');
    expect(first.frame.state).toBeNull();
    // 不是檔案：定義也送過來
    expect((await ed.wait('definition')).definition.states.run.clip).toBe('Run');

    ed.send({ type: 'input', game, entity: e, name: 'speed', value: 3 });
    await vi.waitFor(() => expect(world.get(e, AnimationStateMachine)!.params.speed).toBe(3));
    frame();
    const change = await ed.wait('change', 2);
    expect(change.change).toMatchObject({ from: 'idle', to: 'run', transition: 0, layer: 0 });
    // 太快的那次會補送：最後看到的一定是最新的
    await vi.waitFor(() => {
      const last = ed.got.filter((m) => m.type === 'state').at(-1) as { frame: { state: string; params: object } };
      expect(last.frame.state).toBe('run');
      expect(last.frame.params).toEqual({ speed: 3 });
    });
    ed.send({ type: 'input', game, entity: e, name: 'speed', value: 0 });
    ed.send({ type: 'trigger', game, entity: e, name: 'hit' });
    await vi.waitFor(() => expect(world.get(e, AnimationStateMachine)!.triggers.has('hit')).toBe(true));
    frame();
    expect(world.get(e, AnimationStateMachine)!.state).toBe('idle');
  });

  test('停止看之後不再送；別的遊戲的訊息不理會；用檔案的不送定義；銷毀不會出錯', async () => {
    const { world, e, ed, frame, game } = setup('anims/a.animsm.json');
    ed.send({ type: 'input', game: 'other', entity: e, name: 'speed', value: 9 });
    ed.send({ type: 'watch', game, entity: e });
    await ed.wait('state');
    expect(world.get(e, AnimationStateMachine)!.params.speed).toBeUndefined();
    ed.send({ type: 'unwatch' });
    await new Promise((r) => setTimeout(r, 30));
    const n = ed.got.filter((m) => m.type === 'state').length;
    frame();
    await new Promise((r) => setTimeout(r, 150));
    expect(ed.got.filter((m) => m.type === 'state').length).toBe(n);
    expect(ed.got.some((m) => m.type === 'definition')).toBe(false);
    ed.send({ type: 'watch', game, entity: e });
    await ed.wait('state', n + 1);
    world.destroy(e);
    frame(1);
    expect((await ed.wait('machines', 2)).list).toEqual([]);
  });

  test('程式寫的定義：拿掉函式、補上沒宣告的輸入，不改原本的', () => {
    const world = new World();
    const definition: AnimationStateMachineDef = {
      initial: 'a',
      states: { a: { clip: 'A' }, b: { clip: 'B' } },
      transitions: [
        { from: 'a', to: 'b', when: (p) => Number(p.speed) > 1 },
        { from: 'b', to: 'a', trigger: 'jump' },
        { from: '*', to: 'a', conditions: [{ input: 'dead', value: true }] },
      ],
    };
    const e = world.spawn(AnimationStateMachine.with({ definition, params: { speed: 1 } }));
    const def = portableDefinition(world.get(e, AnimationStateMachine)!)!;
    expect(def.inputs).toEqual({ speed: { type: 'number' }, jump: { type: 'trigger' }, dead: { type: 'bool' } });
    expect(def.transitions[0]).toEqual({ from: 'a', to: 'b' });
    expect(definition.inputs).toBeUndefined();
  });
});

test('行為樹：清單、節點的結果與黑板；代號和動畫的連線相同', async () => {
  const world = new World();
  const asset = behaviorTreeAsset({
    format: 'hero-bt',
    version: 1,
    blackboard: { hp: { type: 'number', default: 5 } },
    root: { id: 'r', type: 'wait', params: { seconds: 10 } },
  });
  const e = world.spawn(
    Name.with({ value: '守衛' }),
    Brain.with({ tree: asset.create(), blackboard: asset.blackboard() }),
  );
  const ed = editor<BTDebugMessage>(BT_DEBUG_CHANNEL);
  const bridge = new BTDebugBridge(world);
  cleanups.push(() => bridge.dispose());
  const { game, list } = await ed.wait('brains');
  expect(game).toBe(debugIdOf(world));
  expect(list).toEqual([{ entity: e, name: '守衛', src: '' }]);
  ed.send({ type: 'watch', game, entity: e });
  expect((await ed.wait('state')).blackboard).toEqual({ hp: 5 });
  bridge.dispose();
  await ed.wait('bye');
});

test('網址參數', () => {
  const target = { game: 'ab12', entity: 1048577 };
  const url = new URL(liveUrl('bt-editor', target, true), 'http://x');
  expect(url.pathname).toBe('/bt-editor.html');
  expect(url.searchParams.get('embed')).toBe('1');
  expect(parseLive(url.searchParams.get('live'))).toEqual(target);
  for (const bad of [null, '', 'a', 'a|', '|1', 'a|b']) expect(parseLive(bad)).toBeNull();
});
