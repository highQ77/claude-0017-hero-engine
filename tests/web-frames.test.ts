import { afterEach, describe, expect, test, vi } from 'vitest';
import { Engine } from '../src/core';
import { WebKeyForwarder, setFrameVisible } from '../src/ui2d';
import { fakeScheduler } from './helpers';

// Node 沒有 window、KeyboardEvent：用 EventTarget 做一個最小的
class FakeKeyboardEvent extends Event {
  key: string;
  code: string;
  ctrlKey: boolean;
  constructor(type: string, init: { key: string; code: string; ctrlKey?: boolean }) {
    super(type);
    this.key = init.key;
    this.code = init.code;
    this.ctrlKey = !!init.ctrlKey;
  }
}
class FakeMessageEvent extends Event {
  constructor(
    readonly data: unknown,
    readonly source: unknown,
  ) {
    super('message');
  }
}

function fakeWindow(parent?: object) {
  const win = new EventTarget() as EventTarget & { parent: unknown };
  win.parent = parent ?? win;
  vi.stubGlobal('window', win);
  vi.stubGlobal('KeyboardEvent', FakeKeyboardEvent);
  return win;
}
afterEach(() => vi.unstubAllGlobals());

describe('網頁元件的 iframe 工具', () => {
  test('setFrameVisible：只在改變時送 { hero: "visibility" } 給 iframe', () => {
    const sent: unknown[] = [];
    const iframe = { contentWindow: { postMessage: (m: unknown) => sent.push(m) } } as unknown as HTMLIFrameElement;
    setFrameVisible(iframe, false);
    setFrameVisible(iframe, false);
    setFrameVisible(iframe, true);
    expect(sent).toEqual([
      { hero: 'visibility', visible: false },
      { hero: 'visibility', visible: true },
    ]);
  });

  test('WebKeyForwarder：別的網域的 iframe 送來的快捷鍵，在主頁面重新觸發；一般按鍵與陌生來源不轉', () => {
    const win = fakeWindow();
    const forwarder = new WebKeyForwarder();
    const frameWindow = {};
    const iframe = { contentWindow: frameWindow, addEventListener() {} } as unknown as HTMLIFrameElement;
    forwarder.watch(iframe);
    const got: string[] = [];
    win.addEventListener('keydown', (e) => got.push((e as FakeKeyboardEvent).key));
    const send = (data: unknown, source: unknown) => win.dispatchEvent(new FakeMessageEvent(data, source));
    send({ hero: 'key', type: 'keydown', key: 'Escape', code: 'Escape' }, frameWindow);
    send({ hero: 'key', type: 'keydown', key: 'a', code: 'KeyA' }, frameWindow); // 一般按鍵：不轉（預設只轉快捷鍵）
    send({ hero: 'key', type: 'keydown', key: 's', code: 'KeyS', ctrlKey: true }, frameWindow);
    send({ hero: 'key', type: 'keydown', key: 'F1', code: 'F1' }, {}); // 不是自己建立的 iframe
    expect(got).toEqual(['Escape', 's']);
    forwarder.mode = 'all';
    send({ hero: 'key', type: 'keydown', key: 'a', code: 'KeyA' }, frameWindow);
    expect(got).toEqual(['Escape', 's', 'a']);
    forwarder.dispose();
  });
});

describe('引擎放在 iframe 裡：外層網頁說看不到時暫停', () => {
  test('收到 { hero: "visibility", visible: false } 暫停、true 繼續；別人送的不理', () => {
    const parent = {};
    const win = fakeWindow(parent);
    const engine = new Engine({ scheduler: fakeScheduler().scheduler });
    engine.start();
    const send = (data: unknown, source: unknown) => win.dispatchEvent(new FakeMessageEvent(data, source));
    send({ hero: 'visibility', visible: false }, {}); // 不是外層網頁
    expect(engine.state).toBe('running');
    send({ hero: 'visibility', visible: false }, parent);
    expect(engine.state).toBe('paused');
    send({ hero: 'visibility', visible: true }, parent);
    expect(engine.state).toBe('running');
    // 遊戲自己暫停的：外層說看得到也不會自動繼續
    engine.pause();
    send({ hero: 'visibility', visible: true }, parent);
    expect(engine.state).toBe('paused');
    engine.destroy();
  });
});
