/**
 * 圖集在執行時：UIImage 的影格動畫、圖集設定的九宮格、粒子的影格（哪一格、特效檔的 frames）。
 * 打包、PNG、設定檔的檢查在 atlas.test.ts。
 */
import { afterEach, describe, expect, test } from 'vitest';
import { type AtlasData, atlasAnimationFrame, atlasSprite, registerAtlases } from '../src/core';
import { parseParticleEffect, particleFrameIndex } from '../src/particles';
import { type Context2D, UI2D, type UIImage, UIPainter, measure } from '../src/ui2d';

const ATLAS: AtlasData = {
  pages: [],
  images: {},
  sprites: { 'ui/panel.png': { slice: '8', sliceWidth: '4' } },
  animations: {
    spin: {
      frames: ['ui/a.png', 'ui/b.png', 'ui/c.png'],
      durations: [0.1, 0.1, 0.1],
      loop: false,
      mode: 'forward',
      fps: 10,
    },
    loop: { frames: ['ui/a.png', 'ui/b.png'], durations: [0.1, 0.1], loop: true, mode: 'forward', fps: 10 },
  },
};

afterEach(() => registerAtlases({ pages: [], images: {} }));

async function makeUI(handlers: Record<string, () => void> = {}) {
  const loads: string[] = [];
  const ui = await UI2D.create({
    container: null,
    width: 300,
    height: 200,
    measure: measure.fixed(0.5),
    loadImage: async (url: string) => {
      loads.push(url);
      return { width: 40, height: 20 };
    },
    handlers,
  });
  return { ui, loads };
}

/** 記下 drawImage 的次數（九宮格畫 9 塊，一般的背景圖畫 1 次） */
function countImages(ui: UI2D): number {
  let n = 0;
  const ctx = new Proxy({} as Record<string, unknown>, {
    get(target, key: string) {
      if (key in target) return target[key];
      if (key === 'drawImage') return () => n++;
      if (key === 'measureText') return (t: string) => ({ width: t.length * 8 });
      return () => {};
    },
    set(target, key: string, value) {
      target[key] = value;
      return true;
    },
  }) as unknown as Context2D;
  new UIPainter(() => ({ width: 40, height: 40 }) as unknown as CanvasImageSource).paint(
    ctx,
    ui.root!,
    ui.size.width,
    ui.size.height,
    1,
    ui.paintState,
  );
  return n;
}

const flush = () => new Promise((r) => setTimeout(r, 0));

describe('UIImage 的影格動畫（anim）', () => {
  test('照圖集的設定換格、預先載入所有影格；不重複的播完發出 onAnimEnd', async () => {
    registerAtlases(ATLAS);
    let ended = 0;
    const { ui, loads } = await makeUI({ done: () => ended++ });
    ui.loadString('<UILayout><UIImage id="img" anim="spin" onAnimEnd="done"/></UILayout>');
    await flush();
    const img = ui.require<UIImage>('img');
    expect(new Set(loads)).toEqual(
      new Set(['/ui/a.png', '/ui/b.png', '/ui/c.png'].map((p) => expect.stringContaining(p.slice(1)))),
    );
    expect(img.src).toContain('ui/a.png');
    expect(img.natural).toEqual({ width: 40, height: 20 }); // 尺寸用第一格
    ui.tick(0.15);
    expect(img.frame).toBe(1);
    expect(img.src).toContain('ui/b.png');
    ui.tick(0.2);
    expect(img.frame).toBe(2);
    expect(ended).toBe(1);
    ui.tick(0.5);
    expect(ended).toBe(1); // 只發一次
    img.play();
    expect(img.frame).toBe(0);
    ui.tick(0.35);
    expect(ended).toBe(2);
  });

  test('animSpeed、animPlaying="false"、frame 跳格', async () => {
    registerAtlases(ATLAS);
    const { ui } = await makeUI();
    ui.loadString('<UILayout><UIImage id="img" anim="loop" animSpeed="2"/></UILayout>');
    await flush();
    const img = ui.require<UIImage>('img');
    ui.tick(0.06); // ×2 = 0.12 秒
    expect(img.frame).toBe(1);
    ui.tick(0.05); // 0.22 → 重複，回到第 0 格
    expect(img.frame).toBe(0);
    img.stop();
    ui.tick(1);
    expect(img.frame).toBe(0);
    img.frame = 1;
    expect(img.frame).toBe(1);
    expect(img.src).toContain('ui/b.png');
  });

  test('圖集沒有這個動畫：照 src 顯示', async () => {
    registerAtlases(ATLAS);
    const { ui } = await makeUI();
    ui.loadString('<UILayout><UIImage id="img" anim="nope" src="x.png"/></UILayout>');
    await flush();
    expect(ui.require<UIImage>('img').src).toContain('x.png');
  });

  test('atlasAnimationFrame：用時間算第幾格', () => {
    registerAtlases(ATLAS);
    expect(atlasAnimationFrame('spin', 0)).toEqual({ image: 'ui/a.png', index: 0, done: false });
    expect(atlasAnimationFrame('spin', 0.25)?.image).toBe('ui/c.png');
    expect(atlasAnimationFrame('spin', 9)).toMatchObject({ image: 'ui/c.png', done: true }); // 播完停在最後一格
    expect(atlasAnimationFrame('loop', 0.25)?.image).toBe('ui/a.png');
    expect(atlasAnimationFrame('nope', 0)).toBeNull();
  });
});

describe('圖集設定的九宮格', () => {
  test('沒寫 bgSlice 時用圖集的；寫了的優先；bgSlice="none" 不切', async () => {
    registerAtlases(ATLAS);
    expect(atlasSprite('/ui/panel.png')?.slice).toBe('8');
    const { ui } = await makeUI();
    const draw = async (attrs: string) => {
      ui.loadString(`<UILayout><UILayout width="120" height="80" bgImage="/ui/panel.png" ${attrs}/></UILayout>`);
      await flush();
      return countImages(ui);
    };
    expect(await draw('')).toBe(9);
    expect(await draw('bgSlice="none"')).toBe(1);
    expect(await draw('bgFit="cover"')).toBe(1);
    expect(await draw('bgSlice="4"')).toBe(9);
    registerAtlases({ pages: [], images: {} });
    expect(await draw('')).toBe(1);
  });
});

describe('粒子的影格', () => {
  test('particleFrameIndex：一生播完、照速度重複、隨機', () => {
    expect([0, 0.24, 0.25, 0.99, 1].map((t) => particleFrameIndex('life', 4, t, 0, 0, 12, false))).toEqual([
      0, 0, 1, 3, 3,
    ]);
    expect([0, 0.1, 0.25, 0.34].map((age) => particleFrameIndex('fps', 4, 0, age, 0, 12, false))).toEqual([0, 1, 3, 0]);
    expect(particleFrameIndex('fps', 4, 0, 0, 0.5, 12, true)).toBe(2); // 從隨機的一格開始
    expect(particleFrameIndex('random', 4, 0.9, 3, 0.3, 12, false)).toBe(1);
    expect(particleFrameIndex('random', 4, 0, 0, 0.9999, 12, false)).toBe(3);
    expect(particleFrameIndex('life', 1, 0.7, 0, 0, 12, false)).toBe(0);
  });

  test('特效檔的 frames：{ anim } 或 { cols, rows, count }；寫錯時說明', () => {
    const effect = (frames: unknown) => ({
      format: 'hero-particles',
      version: 1,
      emitters: [{ name: 'a', texture: 'fx/boom.png', frames, emitter: { frameMode: 'fps', frameFps: 24 } }],
    });
    expect(parseParticleEffect(effect({ anim: 'explosion' })).emitters[0].frames).toEqual({ anim: 'explosion' });
    expect(parseParticleEffect(effect({ cols: 8, rows: 4, count: 30 })).emitters[0].frames).toEqual({
      cols: 8,
      rows: 4,
      count: 30,
    });
    expect(() => parseParticleEffect(effect({ cols: 8 }))).toThrow(/frames/);
    expect(() => parseParticleEffect(effect('boom'))).toThrow(/frames/);
  });
});
