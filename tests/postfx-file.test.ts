import { describe, expect, test } from 'vitest';
import {
  checkPostFxFile,
  checkPostFxSettings,
  parsePostFxFile,
  presetSettings,
  settingsDiff,
  stringifyPostFxFile,
} from '../src/postfx/postfxFile';
import { defaultPostFxSettings, mergeSettings } from '../src/postfx/settings';
import { postfxSettings } from '../src/postfx/sceneSettings';
import { EcsPlugin } from '../src/ecs';

const file = (settings: unknown, extra: Record<string, unknown> = {}) => ({
  format: 'hero-postfx',
  version: 1,
  settings,
  ...extra,
});

describe('後製預設檔', () => {
  test('正確的檔案沒有錯誤；讀寫來回一樣', () => {
    const f = file(
      {
        exposure: 0.8,
        bloom: { enabled: true, strength: 0.5 },
        color: { enabled: true, temperature: -0.3, tint: '#c8d4ff', lift: [0.02, 0, -0.01] },
        lut: { enabled: true, src: 'postfx/luts/moon.cube', intensity: 0.7 },
        effects: ['pixelate', { graph: 'shaders/crt.shader.json', uniforms: { uMouse: [0.5, 0.5] } }],
      },
      { name: '夜晚', editor: { preview: 'builtin:chart' } },
    );
    expect(checkPostFxFile(f)).toEqual([]);
    const text = stringifyPostFxFile(parsePostFxFile(f));
    expect(parsePostFxFile(text)).toEqual(parsePostFxFile(f));
    // 數字陣列寫在同一行
    expect(text).toContain('"lift": [0.02, 0, -0.01]');
    // 欄位順序固定（依預設值）：toneMapping/exposure 在前、effects 在最後
    expect(text.indexOf('"exposure"')).toBeLessThan(text.indexOf('"bloom"'));
    expect(text.indexOf('"lut"')).toBeLessThan(text.indexOf('"effects"'));
  });

  test('列出所有錯誤：不認識的欄位、型別、focusOn、色調映射、顏色、三個數字', () => {
    const errors = checkPostFxFile(
      file({
        speed: 1,
        exposure: 'x',
        toneMapping: 'filmic',
        dof: { focusOn: 3 },
        color: { tint: 'not a color!', lift: [1, 2] },
        bloom: { strength: Number.NaN },
      }),
    );
    expect(errors.join('\n')).toMatch(/不認識的欄位「speed」/);
    expect(errors.join('\n')).toMatch(/exposure 的型別不對/);
    expect(errors.join('\n')).toMatch(/toneMapping 要是/);
    expect(errors.join('\n')).toMatch(/不能寫 dof\.focusOn/);
    expect(errors.join('\n')).toMatch(/color\.tint 要是顏色/);
    expect(errors.join('\n')).toMatch(/color\.lift 要是三個數字/);
    expect(errors.join('\n')).toMatch(/bloom\.strength 要是有限的數字/);
    expect(checkPostFxFile({ format: 'x', version: 9, settings: {} }).join('\n')).toMatch(/format.*\n.*版本 9/);
    expect(() => parsePostFxFile('{')).toThrow(/不是正確的 JSON/);
  });

  test('src 只有場景設定能寫', () => {
    expect(checkPostFxSettings({ src: 'postfx/a.postfx.json' })).toEqual(['不認識的欄位「src」']);
    expect(checkPostFxSettings({ src: 'postfx/a.postfx.json' }, { allowSrc: true })).toEqual([]);
    expect(checkPostFxSettings({ src: 3 }, { allowSrc: true })[0]).toMatch(/src 要是預設檔的路徑/);
  });

  test('base：defaults 從預設值開始（保留反鋸齒與對焦的實體），current 疊在目前的設定上', () => {
    const current = mergeSettings(defaultPostFxSettings(), {
      exposure: 2,
      antialias: 'smaa',
      vignette: { enabled: true },
    });
    current.dof.focusOn = 7 as never;
    const a = presetSettings({ settings: { bloom: { enabled: true } } }, current);
    expect(a.exposure).toBe(1);
    expect(a.vignette.enabled).toBe(false);
    expect(a.bloom.enabled).toBe(true);
    expect(a.antialias).toBe('smaa');
    expect(a.dof.focusOn).toBe(7);
    const b = presetSettings({ settings: { bloom: { enabled: true } }, base: 'current' }, current);
    expect(b.exposure).toBe(2);
    expect(b.vignette.enabled).toBe(true);
    expect(current.bloom.enabled).toBe(false); // 不改原本的
  });

  test('settingsDiff 只留下改過的欄位（顏色比較實際的值）', () => {
    const s = defaultPostFxSettings();
    expect(settingsDiff(s)).toEqual({});
    s.color.tint = '#ffffff';
    s.color.lift = [0, 0, 0];
    expect(settingsDiff(s)).toEqual({});
    s.bloom.enabled = true;
    s.color.tint = 0xff8800;
    s.dof.focusOn = 3 as never;
    s.effects = ['pixelate'];
    expect(settingsDiff(s)).toEqual({
      bloom: { enabled: true },
      color: { tint: '#ff8800' },
      effects: ['pixelate'],
    });
  });

  test('場景設定的檢查和預設檔一樣；src 交給後製外掛', () => {
    const settings = defaultPostFxSettings();
    const calls: unknown[] = [];
    const [handler] = postfxSettings(() => settings, undefined, {
      applySceneSrc(src, overrides) {
        calls.push([src, overrides]);
        return () => calls.push('undo');
      },
    });
    const ctx = { world: new EcsPlugin().world, warn: () => {} };
    const undo = handler.apply({ src: 'postfx/night.postfx.json', exposure: 0.5 }, ctx) as () => void;
    expect(calls).toEqual([['postfx/night.postfx.json', { exposure: 0.5 }]]);
    undo();
    expect(calls.at(-1)).toBe('undo');
    expect(() => handler.apply({ color: { lift: 1 } }, ctx)).toThrow(/color\.lift 要是三個數字/);
    // 三個數字直接寫進設定（複製一份）
    const lift: [number, number, number] = [0.1, 0, 0];
    const undo2 = handler.apply({ color: { lift } }, ctx) as () => void;
    expect(settings.color.lift).toEqual([0.1, 0, 0]);
    expect(settings.color.lift).not.toBe(lift);
    undo2();
    expect(settings.color.lift).toEqual([0, 0, 0]);
  });
});

/** 所有專案的預設檔（路徑 → 內容） */
const PROJECT_PRESETS = import.meta.glob<string>('../projects/*/public/postfx/*.postfx.json', {
  query: '?raw',
  import: 'default',
  eager: true,
});

describe('專案裡的預設檔', () => {
  test('每個 public/postfx/*.postfx.json 都正確，而且是編輯器存檔的寫法（存檔不會產生差異）', () => {
    const entries = Object.entries(PROJECT_PRESETS);
    expect(entries.length).toBeGreaterThan(0);
    for (const [path, text] of entries) {
      const f = parsePostFxFile(text);
      expect(checkPostFxFile(f), path).toEqual([]);
      expect(stringifyPostFxFile(f), path).toBe(text);
    }
  });
});
