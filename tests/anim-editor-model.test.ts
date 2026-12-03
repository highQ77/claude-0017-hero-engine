import { describe, expect, it } from 'vitest';
import { checkAnimationStateMachine } from '../src/animation/StateMachine';
import { type AnimSMFile, parseAnimSMFile, stringifyAnimSMFile } from '../src/animation/smFile';
import {
  ANY,
  blendText,
  checkFile,
  checkLayer,
  conditionText,
  deleteInput,
  deleteState,
  inputUsage,
  newFile,
  nodePositions,
  renameInput,
  renameState,
  setInputType,
  stateClips,
  transitionText,
  uniqueName,
  usageCode,
} from '../src/editors/anim-editor/model';

function soldier(): AnimSMFile {
  return {
    format: 'hero-animsm',
    version: 1,
    initial: 'idle',
    inputs: {
      speed: { type: 'number', default: 0 },
      grounded: { type: 'bool', default: true },
      attack: { type: 'trigger' },
    },
    states: {
      idle: { clip: 'Idle' },
      walk: { clip: 'Walk' },
      run: { clip: 'Run', speedInput: 'speed' },
      punch: { clip: 'Punch', loop: false },
    },
    transitions: [
      { from: 'idle', to: 'walk', conditions: [{ input: 'speed', op: '>', value: 0.1 }] },
      { from: 'walk', to: 'idle', conditions: [{ input: 'speed', op: '<=', value: 0.1 }] },
      { from: 'walk', to: 'run', conditions: [{ input: 'speed', op: '>=', value: 2.5 }, { input: 'grounded' }] },
      { from: 'run', to: 'walk', conditions: [{ input: 'speed', op: '<', value: 2.5 }] },
      { from: ANY, to: 'punch', conditions: [{ input: 'attack' }] },
      { from: 'punch', to: 'idle', exitTime: 1 },
    ],
    editor: { model: 'models/Soldier.glb', positions: { idle: [0, 0], walk: [240, 0] } },
  };
}

describe('動畫編輯器：資料處理', () => {
  it('新檔案沒有問題、可以存讀', () => {
    const f = newFile('Idle');
    expect(checkFile(f, ['Idle'])).toEqual([]);
    expect(parseAnimSMFile(stringifyAnimSMFile(f))).toEqual(f);
  });

  it('完整的檔案沒有問題；片段不在模型裡時提醒', () => {
    const f = soldier();
    expect(checkFile(f, null)).toEqual([]);
    expect(checkFile(f, ['Idle', 'Walk', 'Run', 'Punch'])).toEqual([]);
    const issues = checkFile(f, ['Idle', 'Walk', 'Run']);
    expect(issues).toEqual([{ level: 'warn', message: '預覽的模型裡沒有片段「Punch」', state: 'punch' }]);
  });

  it('錯誤和引擎的檢查一致（有錯誤時引擎也有錯誤）', () => {
    const f = soldier();
    f.transitions.push({ from: 'idle', to: 'gone', conditions: [{ input: 'nope' }] });
    f.states.run.speedInput = 'grounded';
    const errors = checkFile(f, null).filter((i) => i.level === 'error');
    expect(errors.map((e) => e.message)).toEqual([
      '速度輸入「grounded」不是數字（number）輸入',
      '目標狀態「gone」不存在',
      '條件用了不存在的輸入「nope」',
    ]);
    expect(errors[1].transition).toBe(6);
    expect(checkAnimationStateMachine(f).length).toBeGreaterThan(0);
  });

  it('提醒：沒有條件、永遠不會發生、走不到、出不去、沒用到的輸入', () => {
    const f = soldier();
    f.transitions.splice(1, 0, { from: 'walk', to: 'idle' }); // 沒有條件：後面 walk 的轉換永遠不會發生
    f.states.lonely = { clip: 'Idle' };
    f.inputs.unused = { type: 'bool' };
    const warns = checkFile(f, null).filter((i) => i.level === 'warn');
    expect(warns).toEqual([
      { level: 'warn', message: '沒有任何條件：一進入就馬上轉換', transition: 1 },
      { level: 'warn', message: '前面的第 2 個轉換沒有條件，這個轉換永遠不會發生', transition: 2 },
      { level: 'warn', message: '前面的第 2 個轉換沒有條件，這個轉換永遠不會發生', transition: 3 },
      { level: 'warn', message: '從一開始的狀態走不到這裡', state: 'lonely' },
      { level: 'warn', message: '沒有任何轉換用到這個輸入', input: 'unused' },
    ]);
    // 任何狀態 → X 沒有條件：在 X 裡不會檢查（沒有 allowSelf），不會擋住 X 自己的轉換
    const g = soldier();
    g.transitions[4] = { from: ANY, to: 'punch' };
    expect(checkFile(g, null).map((i) => i.message)).toEqual([
      '沒有任何條件：所有狀態都會馬上轉到這裡',
      '沒有任何轉換用到這個輸入', // attack（punch → idle 不受影響：在 punch 裡不檢查任何狀態 → punch）
    ]);
    g.transitions[4].allowSelf = true;
    expect(
      checkFile(g, null)
        .filter((i) => i.level === 'error')
        .map((i) => i.message),
    ).toEqual(['沒有任何條件又允許重新進入自己：每一幀都會重新開始']);
  });

  it('條件與轉換的摘要文字', () => {
    const { inputs, transitions } = soldier();
    expect(conditionText({ input: 'speed', op: '>', value: 0.1 }, inputs)).toBe('speed > 0.1');
    expect(conditionText({ input: 'grounded' }, inputs)).toBe('grounded');
    expect(conditionText({ input: 'grounded', value: false }, inputs)).toBe('!grounded');
    expect(conditionText({ input: 'grounded', op: '!=', value: false }, inputs)).toBe('grounded');
    expect(conditionText({ input: 'attack' }, inputs)).toBe('⚡attack');
    expect(transitionText(transitions[2], inputs)).toBe('speed >= 2.5 且 grounded');
    expect(transitionText(transitions[5], inputs)).toBe('播到 100%');
    expect(transitionText({ from: 'a', to: 'b', onFinish: true, trigger: 'x' }, inputs)).toBe('⚡x 且 播完');
    expect(transitionText({ from: 'a', to: 'b' }, inputs)).toBe('（馬上）');
  });

  it('狀態改名、刪除：轉換、一開始的狀態、位置跟著改', () => {
    const f = soldier();
    expect(renameState(f, 'idle', 'run')).toBe('已經有狀態「run」');
    expect(renameState(f, 'idle', '*')).not.toBeNull();
    expect(renameState(f, 'idle', 'stand')).toBeNull();
    expect(Object.keys(f.states)).toEqual(['stand', 'walk', 'run', 'punch']);
    expect(f.initial).toBe('stand');
    expect(f.transitions[0].from).toBe('stand');
    expect(f.transitions[1].to).toBe('stand');
    expect(f.editor?.positions).toEqual({ stand: [0, 0], walk: [240, 0] });
    deleteState(f, 'stand');
    expect(f.initial).toBe('walk');
    expect(f.transitions.some((t) => t.from === 'stand' || t.to === 'stand')).toBe(false);
    expect(f.editor?.positions).toEqual({ walk: [240, 0] });
  });

  it('輸入改名、刪除、換型別', () => {
    const f = soldier();
    expect(renameInput(f, 'speed', 'grounded')).toBe('已經有輸入「grounded」');
    expect(renameInput(f, 'speed', 'velocity')).toBeNull();
    expect(Object.keys(f.inputs)).toEqual(['velocity', 'grounded', 'attack']);
    expect(f.states.run.speedInput).toBe('velocity');
    expect(inputUsage(f, 'velocity')).toEqual({ transitions: [0, 1, 2, 3], states: ['run'], layers: [] });
    setInputType(f, 'velocity', 'bool');
    expect(f.inputs.velocity).toEqual({ type: 'bool', default: false });
    expect(f.transitions[0].conditions).toEqual([{ input: 'velocity' }]);
    expect(f.states.run.speedInput).toBeUndefined();
    deleteInput(f, 'velocity');
    expect(f.transitions[0].conditions).toBeUndefined();
    expect(f.transitions[2].conditions).toEqual([{ input: 'grounded' }]);
    expect(checkFile(f, null).filter((i) => i.level === 'error')).toEqual([]);
  });

  it('節點位置：沒有存的依序排開，不和存的重疊', () => {
    const f = soldier();
    const pos = nodePositions(f);
    expect(pos.get('idle')).toEqual([0, 0]);
    expect(pos.get('walk')).toEqual([240, 0]);
    expect([...pos.keys()]).toEqual(['idle', 'walk', ANY, 'run', 'punch']);
    const all = [...pos.values()];
    for (let i = 0; i < all.length; i++)
      for (let j = i + 1; j < all.length; j++)
        expect(Math.abs(all[i][0] - all[j][0]) >= 168 || Math.abs(all[i][1] - all[j][1]) >= 58).toBe(true);
  });

  it('不重複的名稱、在遊戲裡使用的程式', () => {
    expect(uniqueName('state', ['state', 'state2'])).toBe('state3');
    expect(uniqueName('idle', [])).toBe('idle');
    const code = usageCode(soldier(), 'anims/soldier.animsm.json', 'models/Soldier.glb');
    expect(code).toContain('<AnimationStateMachine src="anims/soldier.animsm.json"/>');
    expect(code).toContain("play.setInput(sm, 'speed', 3)");
    expect(code).toContain("play.setInput(sm, 'grounded', true)");
    expect(code).toContain("play.fireTrigger(sm, 'attack')");
    expect(code).toContain('rootMotion="apply"');
    expect(code).not.toContain('sm.layers');
    const f = soldier();
    f.layers = [{ name: 'upper', initial: 'none', states: { none: {} }, transitions: [] }];
    expect(usageCode(f, 'a', 'b')).toContain('console.log(sm.layers[0].state); // upper');
  });

  it('混合樹：檢查、輸入改名與刪除、用到的地方、節點文字', () => {
    const f = newFile('Idle');
    f.inputs = { speed: { type: 'number' }, x: { type: 'number' }, on: { type: 'bool' } };
    f.states.move = {
      blend: {
        input: 'speed',
        clips: [
          { clip: 'Walk', at: 1 },
          { clip: 'Run', at: 4 },
        ],
      },
    };
    f.transitions.push({ from: 'idle', to: 'move', conditions: [{ input: 'on' }] });
    f.transitions.push({ from: 'move', to: 'idle', conditions: [{ input: 'on', value: false }] });
    expect(checkFile(f, ['Idle', 'Walk', 'Run']).filter((i) => i.state === 'move')).toEqual([]);
    expect(blendText(f.states.move.blend!)).toBe('一維混合：Walk、Run');
    expect(stateClips(f.states.move)).toEqual(['Walk', 'Run']);
    expect(inputUsage(f, 'speed').states).toEqual(['move']);
    // 沒用到的輸入不包含混合用的
    expect(checkFile(f, null).some((i) => i.input === 'speed')).toBe(false);

    renameInput(f, 'speed', 'velocity');
    expect(f.states.move.blend!.input).toBe('velocity');
    const msgs = (clips: string[] | null) =>
      checkFile(f, clips)
        .filter((i) => i.state === 'move')
        .map((i) => `${i.level}:${i.message}`);
    f.states.move.blend!.clips.push({ clip: 'Jog', at: 4 });
    expect(msgs(['Walk', 'Run'])).toEqual(['warn:預覽的模型裡沒有片段「Jog」', 'error:兩個片段在同一個位置（4）']);
    deleteInput(f, 'velocity');
    expect(f.states.move.blend!.input).toBe('');
    f.states.move.blend!.clips = [{ clip: 'Walk', at: 1 }];
    f.states.move.blend!.inputY = 'on';
    expect(msgs(null)).toEqual([
      'error:混合還沒選橫軸輸入',
      'error:混合的縱軸輸入「on」不是數字（number）輸入',
      'warn:混合只有一個片段，不會混合',
      'error:「Walk」的位置要是 [x, y]',
    ]);
    expect(blendText(f.states.move.blend!)).toBe('二維混合：Walk');
    f.states.move.clip = 'Walk';
    expect(msgs(null)).toContain('error:片段和混合只能有一個');
  });
});

describe('圖層', () => {
  const withLayer = (): AnimSMFile => ({
    format: 'hero-animsm',
    version: 1,
    initial: 'run',
    inputs: { aim: { type: 'number' }, fire: { type: 'trigger' } },
    states: { run: { clip: 'Run' } },
    transitions: [],
    layers: [
      {
        name: 'upper',
        mask: ['Spine', 'Tail'],
        weightInput: 'aim',
        initial: 'none',
        states: { none: {}, shoot: { clip: 'Shoot', speedInput: 'aim' } },
        transitions: [
          { from: 'none', to: 'shoot', conditions: [{ input: 'fire' }] },
          { from: 'shoot', to: 'none', exitTime: 1 },
        ],
      },
    ],
  });

  it('圖層的狀態可以不播；輸入有被圖層用到就不提醒', () => {
    const f = withLayer();
    expect(checkFile(f, ['Run', 'Shoot'])).toEqual([]);
    const layerView = { ...f, ...f.layers![0] } as unknown as AnimSMFile;
    expect(checkFile(layerView, ['Run', 'Shoot'], { layer: true })).toEqual([]);
  });

  it('checkLayer：名稱重複、權重、權重輸入的型別、遮罩', () => {
    const f = withLayer();
    expect(checkLayer(f, 0, ['Spine', 'Head'])).toEqual([
      { level: 'warn', message: '預覽的模型裡沒有骨骼「Tail」', layer: 1 },
    ]);
    f.layers!.push({ name: 'upper', weight: 0, weightInput: 'fire', initial: 'a', states: { a: {} }, transitions: [] });
    expect(checkLayer(f, 1, null).map((i) => i.message)).toEqual([
      '有兩個圖層都叫「upper」',
      '權重輸入「fire」不是數字（number）輸入',
      '沒有遮罩：這層會蓋過全身的動作',
    ]);
  });

  it('輸入改名、刪除、換型別時圖層一起改', () => {
    const f = withLayer();
    expect(inputUsage(f, 'aim').layers).toEqual(['upper']);
    renameInput(f, 'aim', 'aiming');
    renameInput(f, 'fire', 'shoot');
    const l = f.layers![0];
    expect(l.weightInput).toBe('aiming');
    expect(l.states.shoot.speedInput).toBe('aiming');
    expect(l.transitions[0].conditions).toEqual([{ input: 'shoot' }]);
    setInputType(f, 'aiming', 'bool');
    expect(l.weightInput).toBeUndefined();
    expect(l.states.shoot.speedInput).toBeUndefined();
    deleteInput(f, 'shoot');
    expect(l.transitions[0].conditions).toBeUndefined();
  });
});
