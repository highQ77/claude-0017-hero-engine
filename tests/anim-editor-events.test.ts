import { describe, expect, test } from 'vitest';
import {
  addEvent,
  checkEvents,
  eventLabel,
  eventsUsageCode,
  newEventsFile,
  pruneEmpty,
  snapTime,
  sortEvents,
} from '../src/editors/anim-editor/events';
import { parseAnimEventsFile, stringifyAnimEventsFile } from '../src/animation/eventsFile';

describe('動畫編輯器：事件模式', () => {
  test('加事件：對齊、依時間排序、名稱沿用上一個', () => {
    const f = newEventsFile();
    expect(addEvent(f, 'Walk', 0.6, 'step')).toBe(0);
    expect(addEvent(f, 'Walk', 0.1)).toBe(0);
    expect(f.clips.Walk.map((e) => [e.time, e.name])).toEqual([
      [0.1, 'step'],
      [0.6, 'step'],
    ]);
    expect(addEvent(f, 'Run', 0)).toBe(0);
    expect(f.clips.Run[0].name).toBe('event');
    expect(snapTime(0.517)).toBeCloseTo(0.5333, 4);
    expect(snapTime(-1)).toBe(0);
  });

  test('排序：同時間保持原本順序、回傳追蹤的事件索引', () => {
    const a = { time: 0.5, name: 'a' };
    const b = { time: 0.5, name: 'b' };
    const c = { time: 0.1, name: 'c' };
    const list = [a, b, c];
    expect(sortEvents(list, b)).toBe(2);
    expect(list.map((e) => e.name)).toEqual(['c', 'a', 'b']);
  });

  test('存檔前拿掉空片段，存回去讀得到', () => {
    const f = newEventsFile();
    addEvent(f, 'Walk', 0.2, 'step');
    f.clips.Idle = [];
    pruneEmpty(f);
    expect(Object.keys(f.clips)).toEqual(['Walk']);
    expect(parseAnimEventsFile(stringifyAnimEventsFile(f))).toEqual(f);
  });

  test('檢查：沒有名稱、超過片段長度、模型裡沒有的片段、找不到音效', () => {
    const f = newEventsFile();
    f.clips = {
      Walk: [
        { time: 0.1, name: '' },
        { time: 2, name: 'late', sound: '/sounds/none.wav' },
        { time: 0.5, name: 'ok', sound: 'sounds/step.wav' },
      ],
      Gone: [{ time: 0, name: 'x' }],
    };
    const issues = checkEvents(f, [{ name: 'Walk', duration: 1 }], ['sounds/step.wav']);
    expect(issues.map((i) => [i.level, i.clip, i.event, i.message.slice(0, 8)])).toEqual([
      ['error', 'Walk', 0, '事件沒有名稱'],
      ['warn', 'Walk', 1, '時間 2 秒超過'],
      ['warn', 'Walk', 1, '找不到音效 /s'],
      ['warn', 'Gone', undefined, '預覽的模型裡沒有'],
    ]);
    // 模型、音效還沒載入：不檢查那些
    expect(checkEvents(f, null, null).map((i) => i.message)).toEqual(['事件沒有名稱']);
  });

  test('顯示文字與在遊戲裡使用的程式', () => {
    expect(eventLabel({ time: 0, name: 'step', string: 'left', sound: 's.wav' })).toBe('♪ step（left）');
    expect(eventLabel({ time: 0, name: 'hit', int: 10 })).toBe('hit（10）');
    const f = newEventsFile();
    addEvent(f, 'Walk', 0.1, 'step');
    addEvent(f, 'Attack', 0.4, 'hit');
    const code = eventsUsageCode(f, 'anims/soldier.animev.json');
    expect(code).toContain('<Animator events="anims/soldier.animev.json"/>');
    expect(code).toContain("if (name === 'step')");
    expect(code).toContain("if (name === 'hit')");
  });
});
