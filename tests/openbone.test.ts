/**
 * OpenBone：.obonb 解碼、骨架（世界變換、IK、網格）、動畫取樣、狀態機（混合、trigger、離開時間、點擊監聽、腳本）。
 * 用 OpenBone 預覽器的預設檔案 walker.obonb（WebGPU 繪製不在這裡測）。
 */
import { describe, expect, test } from 'vitest';
import { decodeOBone, OBoneFormatError } from '../src/openbone/format';
import { OBoneSkeleton } from '../src/openbone/skeleton';
import { OBoneStateMachine } from '../src/openbone/stateMachine';

// 專案沒有 Node 的型別定義：動態引用 node:fs，自己寫用到的那一個函式的型別
const fs = (await import('node:fs' as string)) as { readFileSync(path: URL): Uint8Array };
const bytes = new Uint8Array(fs.readFileSync(new URL('../src/editors/obone-viewer/walker.obonb', import.meta.url)));

describe('decodeOBone', () => {
  test('解碼 walker.obonb', () => {
    const doc = decodeOBone(bytes);
    expect(doc.format).toBe('openbone');
    expect(doc.name).toBe('Walker');
    expect([doc.width, doc.height, doc.originX, doc.originY, doc.fps]).toEqual([360, 360, 180, 360, 30]);
    expect(doc.skeleton.bones).toHaveLength(19);
    expect(doc.skeleton.slots).toHaveLength(14);
    expect(doc.animations.map((a) => a.name)).toEqual(['idle', 'walk', 'jump']);
    expect(doc.stateMachines[0].name).toBe('character');
    // 內嵌的圖集與音效
    const page = doc.atlas!.pages[0].src as { mime: string; bytes: Uint8Array };
    expect(page.mime).toBe('image/png');
    expect([...page.bytes.subarray(1, 4)].map((c) => String.fromCharCode(c)).join('')).toBe('PNG');
    expect(doc.audio!.assets).toHaveLength(3);
  });

  test('JSON 與已解析的物件', () => {
    const doc = decodeOBone(bytes);
    const json = JSON.stringify({ ...doc, atlas: undefined, audio: undefined });
    expect(decodeOBone(json).skeleton.bones).toHaveLength(19);
    expect(decodeOBone(JSON.parse(json)).name).toBe('Walker');
  });

  test('格式錯誤', () => {
    expect(() => decodeOBone('{"format":"x"}')).toThrow(OBoneFormatError);
    expect(() => decodeOBone(bytes.subarray(0, 200))).toThrow(/提早結束/);
    const bad = bytes.slice();
    bad[4] = 9;
    expect(() => decodeOBone(bad)).toThrow(/版本/);
  });
});

describe('OBoneSkeleton', () => {
  const doc = decodeOBone(bytes);

  test('設定姿勢：骨頭的世界變換、附件的頂點', () => {
    const sk = new OBoneSkeleton(doc);
    const hip = sk.findBone('hip')!;
    expect(hip.worldX).toBeCloseTo(0);
    expect(hip.worldY).toBeCloseTo(129);
    const torso = sk.findBone('torso')!;
    expect(torso.worldRotation).toBeCloseTo(90);
    // 頭在軀幹末端附近（往上）
    const head = sk.findBone('head')!;
    expect(head.worldY).toBeGreaterThan(200);
    for (const s of sk.slots) {
      const g = sk.geometry(s);
      if (!g) continue;
      for (const v of g.positions) expect(Number.isFinite(v)).toBe(true);
    }
    // 披風是有權重的網格
    const drape = sk.geometry(sk.findSlot('drape')!)!;
    expect(drape.attachment.type).toBe('mesh');
    expect(drape.positions.length).toBe(42);
  });

  test('IK：腳踝跟著目標（雙骨 IK 讓小腿末端碰到腳的骨頭）', () => {
    const sk = new OBoneSkeleton(doc);
    const walk = doc.animations.find((a) => a.name === 'walk')!;
    for (const t of [0, 0.13, 0.37, 0.5, 0.81]) {
      sk.reset();
      sk.applyAnimation(walk, t);
      sk.update();
      for (const [shinName, footName] of [
        ['front-shin', 'front-foot'],
        ['back-shin', 'back-foot'],
      ]) {
        const shin = sk.findBone(shinName)!;
        const foot = sk.findBone(footName)!;
        const tip = shin.localToWorld(shin.data.length, 0, { x: 0, y: 0 });
        // 夠得到時末端就在目標上（walker 的腳都在範圍內）
        expect(Math.hypot(tip.x - foot.worldX, tip.y - foot.worldY)).toBeLessThan(1.5);
      }
    }
  });

  test('動畫取樣與混合', () => {
    const sk = new OBoneSkeleton(doc);
    const idle = doc.animations.find((a) => a.name === 'idle')!;
    sk.reset();
    sk.applyAnimation(idle, 1);
    expect(sk.findBone('hip')!.y).toBeCloseTo(126);
    sk.reset();
    sk.applyAnimation(idle, 0.5);
    // 貝茲曲線（ease-in-out）在中點也是一半
    expect(sk.findBone('hip')!.y).toBeCloseTo(127.5, 1);
    sk.reset();
    sk.applyAnimation(idle, 1, 0.5);
    expect(sk.findBone('hip')!.y).toBeCloseTo(127.5);
  });
});

describe('OBoneStateMachine', () => {
  const doc = decodeOBone(bytes);
  const make = () => {
    const sk = new OBoneSkeleton(doc);
    const logs: string[] = [];
    const sm = new OBoneStateMachine(doc, sk, doc.stateMachines[0]);
    sm.onLog = (_level, m) => logs.push(m);
    const step = (seconds: number, dt = 1 / 60) => {
      const events: string[] = [];
      for (let t = 0; t < seconds - 1e-9; t += dt) {
        for (const e of sm.update(dt)) events.push(`${e.name}:${e.string}`);
        sk.reset();
        sm.apply();
        sk.update();
      }
      return events;
    };
    return { sk, sm, step, logs };
  };

  test('輸入與腳本：walk 打開後 speed 慢慢變成 1，走路時觸發腳步事件', () => {
    const { sm, step, logs } = make();
    expect(sm.stateNames).toEqual(['locomotion']);
    expect(sm.input('speed')).toBe(0);
    expect(step(1)).toEqual([]);
    sm.setInput('walk', true);
    step(0.25);
    const mid = Number(sm.input('speed'));
    expect(mid).toBeGreaterThan(0.3);
    expect(mid).toBeLessThan(1);
    step(3);
    expect(sm.input('speed')).toBe(1);
    const events = step(2);
    expect(events.filter((e) => e.startsWith('footstep'))).toHaveLength(4);
    expect(events).toContain('footstep:front');
    expect(events).toContain('footstep:back');
    // scroll 腳本找不到背景骨頭也不會出錯
    expect(logs).toEqual([]);
  });

  test('trigger：跳躍播完回到移動狀態，落地事件只觸發一次', () => {
    const { sm, step } = make();
    sm.fireTrigger('jump');
    step(1 / 60);
    expect(sm.stateNames).toEqual(['jump']);
    expect(sm.input('jump')).toBe(false);
    const events = step(1.0);
    expect(events).toEqual(['land:']);
    expect(sm.stateNames).toEqual(['jump']);
    step(0.2);
    expect(sm.stateNames).toEqual(['locomotion']);
  });

  test('點擊監聽：點軀幹跳躍、點地面切換走路', () => {
    const { sk, sm, step } = make();
    step(1 / 60);
    const torso = sk.findBone('torso')!;
    const p = torso.localToWorld(40, 0, { x: 0, y: 0 });
    expect(sm.hitsListener(p.x, p.y)).toBe(true);
    expect(sm.pointer('click', p.x, p.y)).toBe(true);
    step(1 / 60);
    expect(sm.stateNames).toEqual(['jump']);
    expect(sm.pointer('click', 0, -20)).toBe(true);
    expect(sm.input('walk')).toBe(true);
    expect(sm.pointer('click', 300, 300)).toBe(false);
  });
});

describe('UIOpenBone', () => {
  /** 假的播放器：記錄切換動作的呼叫（不需要 GPU） */
  function fakePlayer() {
    const calls: string[] = [];
    const p = {
      speed: 1,
      paused: false,
      fit: 'contain',
      showBones: false,
      showHitAreas: false,
      background: null as string | null,
      audio: { muted: false },
      doc: { background: null },
      track: null as { anim: { name: string; id: string }; loop: boolean } | null,
      stateMachine: { name: 'character', data: { id: 'sm1' } } as { name: string; data: { id: string } } | null,
      stateMachineNames: ['character'],
      animationNames: ['idle', 'walk', 'jump'],
      play(name: string, loop = true) {
        calls.push(`play ${name}`);
        p.track = { anim: { name, id: name }, loop };
        p.stateMachine = null;
        return true;
      },
      useStateMachine(name: string) {
        calls.push(`sm ${name}`);
        p.track = null;
        p.stateMachine = { name, data: { id: name } };
        return true;
      },
      update() {},
      render() {},
      dispose() {},
    };
    return { p, calls };
  }

  test('程式直接切換的動作，重新排版時不會被屬性換回去；屬性改了才切換', async () => {
    const { registerUIOpenBone } = await import('../src/openbone/UIOpenBone');
    const { UI2D, measure } = await import('../src/ui2d');
    registerUIOpenBone();
    const ui = await UI2D.create({ container: null, width: 300, height: 300, measure: measure.fixed(0.5) });
    ui.loadString('<UI><UIOpenBone id="ob" stateMachine="character"/></UI>');
    const el = ui.require<import('../src/openbone/UIOpenBone').UIOpenBone>('ob');
    const { p, calls } = fakePlayer();
    el.player = p as unknown as NonNullable<typeof el.player>;
    // 第一次套用屬性：已經在播 character，不用切換
    el.set('speed', 1);
    ui.layout();
    expect(calls).toEqual([]);
    // 程式直接播 jump，之後改了別的屬性（重新排版）：維持 jump
    p.play('jump', false);
    el.set('speed', 2);
    ui.layout();
    expect(p.track?.anim.name).toBe('jump');
    expect(p.speed).toBe(2);
    // animation 屬性改了：切換
    el.set('animation', 'walk');
    ui.layout();
    expect(p.track?.anim.name).toBe('walk');
    // 拿掉 animation：回到狀態機
    el.set('animation', null);
    ui.layout();
    expect(p.stateMachine?.name).toBe('character');
    expect(calls).toEqual(['play jump', 'play walk', 'sm character']);
    ui.destroy();
  });
});

describe('GPU 蒙皮', () => {
  /** 和頂點著色器一樣的算法：4 根骨頭的變換套到骨頭空間座標，依權重加起來 */
  function skinned(sk: OBoneSkeleton, slot: Parameters<OBoneSkeleton['skinOf']>[0]): number[] {
    const s = sk.skinOf(slot)!;
    const out: number[] = [];
    for (let i = 0; i < s.uvs.length / 2; i++) {
      let x = 0;
      let y = 0;
      for (let k = 0; k < 4; k++) {
        const w = s.weights[i * 4 + k];
        if (!w) continue;
        const b = sk.bones[s.bones[i * 4 + k]];
        x += (b.a * s.x[i * 4 + k] + b.b * s.y[i * 4 + k] + b.worldX) * w;
        y += (b.c * s.x[i * 4 + k] + b.d * s.y[i * 4 + k] + b.worldY) * w;
      }
      out.push(x, y);
    }
    return out;
  }

  test('骨頭空間座標＋權重算出的位置和 CPU 的 geometry() 一樣（區域附件、有權重的網格；動畫中）', () => {
    const doc = decodeOBone(bytes);
    const sk = new OBoneSkeleton(doc);
    const walk = doc.animations.find((a) => a.name === 'walk')!;
    for (const t of [0, 0.21, 0.66]) {
      sk.reset();
      sk.applyAnimation(walk, t);
      sk.update();
      let checked = 0;
      for (const slot of sk.slots) {
        const g = sk.geometry(slot);
        if (!g) continue;
        const p = skinned(sk, slot);
        expect(p.length).toBe(g.positions.length);
        for (let i = 0; i < p.length; i++) expect(p[i]).toBeCloseTo(g.positions[i], 3);
        checked++;
      }
      expect(checked).toBeGreaterThan(5);
    }
    // 披風（有權重的網格）也有比到
    expect(sk.skinOf(sk.findSlot('drape')!)!.attachment.type).toBe('mesh');
  });

  test('蒙皮資料不隨姿勢變：同一個附件重複使用', () => {
    const sk = new OBoneSkeleton(decodeOBone(bytes));
    const slot = sk.findSlot('drape')!;
    const a = sk.skinOf(slot);
    sk.update();
    expect(sk.skinOf(slot)).toBe(a);
  });
});
