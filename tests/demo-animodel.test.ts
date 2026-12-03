/// <reference types="vite/client" />
/**
 * 範例專案 official-demo-011-animodel：狀態機、事件、行為樹檔案格式正確、沒有錯誤，
 * 用到的片段都是 Soldier.glb 附帶的，遊戲程式與介面檔用到的檔案、id 都在。
 */
import { describe, expect, test } from 'vitest';
import { checkAnimationStateMachine, type AnimationStateMachineDef } from '../src/animation';
import { parseAnimEventsFile } from '../src/animation/eventsFile';
import { parseAnimSMFile } from '../src/animation/smFile';
import { buildBehaviorTree, parseBTFile, validateBTFile } from '../src/ai/btFile';

const ROOT = '../projects/official-demo-011-animodel/';
const files = import.meta.glob(
  '../projects/official-demo-011-animodel/{public/**/*.json,public/ui/*.xml,src/main.ts}',
  {
    query: '?raw',
    import: 'default',
    eager: true,
  },
) as Record<string, string>;
const file = (path: string) => {
  const text = files[ROOT + path];
  expect(text, path).toBeDefined();
  return text;
};
/** Soldier.glb 附帶的片段 */
const CLIPS = ['Idle', 'Walk', 'Run', 'TPose'];

/** 狀態機（含圖層）用到的片段 */
function clipsOf(def: AnimationStateMachineDef): string[] {
  const states = [def.states, ...(def.layers ?? []).map((l) => l.states)].flatMap((s) => Object.values(s));
  return states.flatMap((s) => [...(s.clip ? [s.clip] : []), ...(s.blend?.clips.map((c) => c.clip) ?? [])]);
}

describe('official-demo-011-animodel', () => {
  test('狀態機檔案沒有錯誤，片段都在模型裡', () => {
    for (const name of ['soldier', 'soldier-upper']) {
      const sm = parseAnimSMFile(file(`public/anims/${name}.animsm.json`));
      expect(checkAnimationStateMachine(sm), name).toEqual([]);
      for (const c of clipsOf(sm)) expect(CLIPS, `${name}：${c}`).toContain(c);
    }
    const upper = parseAnimSMFile(file('public/anims/soldier-upper.animsm.json'));
    expect(upper.layers?.[0]).toMatchObject({ name: 'upper', mask: ['mixamorigSpine1'], weightInput: 'arms' });
  });

  test('事件檔案：Walk、Run 每圈左右各一步，時間在片段長度內', () => {
    const ev = parseAnimEventsFile(file('public/anims/soldier.animev.json'));
    const duration: Record<string, number> = { Walk: 1.033, Run: 0.7 };
    for (const [clip, list] of Object.entries(ev.clips)) {
      expect(list.map((e) => e.string).sort(), clip).toEqual(['left', 'right']);
      for (const e of list) {
        expect(e.time, clip).toBeLessThan(duration[clip]);
        expect(e.sound).toBe('sounds/step.wav');
      }
    }
  });

  test('行為樹檔案沒有錯誤，可以建立', () => {
    const bt = parseBTFile(file('public/ai/soldier.bt.json'));
    expect(validateBTFile(bt).filter((i) => i.level === 'error')).toEqual([]);
    expect(() => buildBehaviorTree(bt)).not.toThrow();
  });

  test('遊戲程式用到的檔案與介面的 id 都在', () => {
    const main = file('src/main.ts');
    const xml = file('public/ui/scene.xml');
    for (const [, path] of main.matchAll(/'((?:anims|ai)\/[^']+\.json)'/g)) file(`public/${path}`);
    const ids = new Set([...xml.matchAll(/\bid="([^"]+)"/g)].map((m) => m[1]));
    const used = [...main.matchAll(/(?:require|get)<\w+>\('([^']+)'\)|(?:num|checked|text|bar)\('([^']+)'/g)].map(
      (m) => m[1] ?? m[2],
    );
    expect(used.length).toBeGreaterThan(10);
    for (const id of used) expect(ids.has(id), id).toBe(true);
    for (const page of ['clip', 'blend', 'layer', 'root', 'bt']) expect(ids.has(page), page).toBe(true);
  });
});
