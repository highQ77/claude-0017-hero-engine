import { afterEach, describe, expect, test } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform, applySceneSettings, loadSceneFile } from '../src/scene';
import { Camera, RenderPlugin } from '../src/render';
import { PostProcessingPlugin } from '../src/postfx';
import { PostFxVolume, volumeWeight } from '../src/postfx/PostFxVolume';
import { setCachedPostFxPreset } from '../src/postfx/postfxFile';
import { identityLut } from '../src/postfx/lut';
import { blendSettings } from '../src/postfx/blend';
import { cloneSettings, defaultPostFxSettings, mergeSettings } from '../src/postfx/settings';
import type { CustomEffect } from '../src/shaders';
import { fakeRenderer, fakeScheduler } from './helpers';

function setup(settings: ConstructorParameters<typeof PostProcessingPlugin>[0] = {}) {
  const clock = fakeScheduler();
  const fake = fakeRenderer();
  const ecs = new EcsPlugin();
  const render = new RenderPlugin({ renderer: fake.renderer, size: { width: 200, height: 100 } });
  const postfx = new PostProcessingPlugin(settings);
  const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
  engine.use(ecs).use(new ScenePlugin()).use(render).use(postfx);
  const world = ecs.world;
  const cam = world.spawn(Transform, Camera);
  engine.start();
  /** 一邊跑幀一邊等 Promise（預先編譯在繪製時進行） */
  const run = async <T>(p: Promise<T>, maxFrames = 400): Promise<T> => {
    let done = false;
    const out = p.then((v) => {
      done = true;
      return v;
    });
    for (let i = 0; i < maxFrames && !done; i++) {
      clock.frame(16);
      await new Promise((r) => setTimeout(r, 0));
    }
    if (!done) throw new Error('沒有完成');
    return out;
  };
  return { clock, fake, world, render, postfx, engine, cam, run };
}

type TestChain = { grade: CustomEffect | null; signature: string };
const chainOf = (postfx: PostProcessingPlugin) => (postfx as unknown as { chain: TestChain }).chain;

const preset = (settings: unknown, extra: Record<string, unknown> = {}) => ({
  format: 'hero-postfx' as const,
  version: 1,
  settings: settings as never,
  ...extra,
});

afterEach(() => {
  for (const u of ['postfx/night.postfx.json', 'postfx/water.postfx.json']) setCachedPostFxPreset(u, null);
});

describe('漸變（blendSettings）', () => {
  test('數字、顏色內插；效果從關到開一開始就打開、強度從 0 開始', () => {
    const from = defaultPostFxSettings();
    const to = mergeSettings(from, {
      exposure: 2,
      bloom: { enabled: true, strength: 1 },
      color: { enabled: true, tint: '#000000', lift: [0.2, 0, 0] },
      toneMapping: 'agx',
    });
    const out = blendSettings(cloneSettings(from), from, to, 0.5);
    expect(out.exposure).toBe(1.5);
    expect(out.bloom.enabled).toBe(true);
    expect(out.bloom.strength).toBeCloseTo(0.5);
    expect(out.color.lift[0]).toBeCloseTo(0.1);
    expect(new THREE.Color(out.color.tint as number).getHex()).not.toBe(0xffffff);
    expect(out.toneMapping).toBe('agx'); // 一半時切換
    expect(blendSettings(cloneSettings(from), from, to, 0.4).toneMapping).toBe('aces');
    // 從開到關：快結束時還開著、強度接近 0；結束時才關
    const back = blendSettings(cloneSettings(to), to, from, 0.9);
    expect(back.bloom.enabled).toBe(true);
    expect(back.bloom.strength).toBeCloseTo(0.1);
    expect(blendSettings(cloneSettings(to), to, from, 1).bloom.enabled).toBe(false);
  });

  test('換 LUT：前半淡出舊的、後半淡入新的', () => {
    const a = mergeSettings(defaultPostFxSettings(), { lut: { enabled: true, src: 'a.cube', intensity: 1 } });
    const b = mergeSettings(defaultPostFxSettings(), { lut: { enabled: true, src: 'b.cube', intensity: 1 } });
    const q = blendSettings(cloneSettings(a), a, b, 0.25);
    expect(q.lut.src).toBe('a.cube');
    expect(q.lut.intensity).toBeCloseTo(0.5);
    const h = blendSettings(cloneSettings(a), a, b, 0.75);
    expect(h.lut.src).toBe('b.cube');
    expect(h.lut.intensity).toBeCloseTo(0.5);
  });

  test('效果清單結構一樣時內插 uniform，不一樣時一半時換', () => {
    const a = mergeSettings(defaultPostFxSettings(), { effects: [{ name: 'x', uniforms: { amount: 0 } }] });
    const b = mergeSettings(defaultPostFxSettings(), { effects: [{ name: 'x', uniforms: { amount: 1 } }] });
    const m = blendSettings(cloneSettings(a), a, b, 0.5);
    expect((m.effects[0] as { uniforms: { amount: number } }).uniforms.amount).toBeCloseTo(0.5);
    const c = mergeSettings(defaultPostFxSettings(), { effects: ['pixelate'] });
    expect(blendSettings(cloneSettings(a), a, c, 0.4).effects).toEqual(a.effects);
    expect(blendSettings(cloneSettings(a), a, c, 0.6).effects).toEqual(['pixelate']);
  });
});

describe('postfx.apply', () => {
  test('立刻套用預設檔：沒寫的回到預設值，設定物件本身不換（遊戲拿著的參照有效）', async () => {
    const { postfx, run } = setup({ vignette: { enabled: true }, exposure: 3 });
    const settings = postfx.settings;
    const bloom = postfx.settings.bloom;
    setCachedPostFxPreset('postfx/night.postfx.json', preset({ exposure: 0.7, bloom: { enabled: true } }));
    await run(postfx.apply('postfx/night.postfx.json'));
    expect(postfx.settings).toBe(settings);
    expect(postfx.settings.bloom).toBe(bloom);
    expect(postfx.settings.exposure).toBe(0.7);
    expect(postfx.settings.bloom.enabled).toBe(true);
    expect(postfx.settings.vignette.enabled).toBe(false);
    expect(postfx.preset).toBe('postfx/night.postfx.json');
  });

  test('設定物件：疊在目前的設定上', async () => {
    const { postfx, run } = setup({ vignette: { enabled: true } });
    await run(postfx.apply({ bloom: { enabled: true } }));
    expect(postfx.settings.vignette.enabled).toBe(true);
    expect(postfx.settings.bloom.enabled).toBe(true);
    expect(postfx.preset).toBeNull();
  });

  test('漸變：先預先編譯，中間是內插的值，結束時完全等於目標；對焦的實體不動', async () => {
    const { postfx, run, clock, cam } = setup({ exposure: 1 });
    postfx.settings.dof.focusOn = cam;
    const p = postfx.apply({ exposure: 3, bloom: { enabled: true, strength: 1 } }, { duration: 1, easing: (t) => t });
    // 預先編譯完才開始（每幀一個）
    let started = false;
    for (let i = 0; i < 50 && !started; i++) {
      clock.frame(16);
      await new Promise((r) => setTimeout(r, 0));
      started = postfx.transitioning;
    }
    expect(started).toBe(true);
    for (let i = 0; i < 31; i++) clock.frame(16);
    expect(postfx.settings.exposure).toBeGreaterThan(1.5);
    expect(postfx.settings.exposure).toBeLessThan(3);
    expect(postfx.settings.bloom.enabled).toBe(true);
    await run(p);
    expect(postfx.settings.exposure).toBe(3);
    expect(postfx.settings.bloom.strength).toBe(1);
    expect(postfx.settings.dof.focusOn).toBe(cam);
    expect(postfx.transitioning).toBe(false);
  });

  test('中途再 apply：先前的 Promise 結束，從目前的值接著漸變', async () => {
    const { postfx, run } = setup();
    const first = postfx.apply({ exposure: 5 }, { duration: 10, prewarm: false });
    await run(new Promise((r) => setTimeout(r, 0)));
    for (let i = 0; i < 3; i++) await run(new Promise((r) => setTimeout(r, 0)));
    const mid = postfx.settings.exposure;
    expect(mid).toBeGreaterThan(1);
    const second = postfx.apply({ exposure: 0.5 });
    await run(first);
    await run(second);
    expect(postfx.settings.exposure).toBe(0.5);
  });
});

describe('引擎還沒開始', () => {
  test('apply 的漸變、預先編譯不會卡住（直接套用；預先編譯等開始繪製後才做）', async () => {
    const clock = fakeScheduler();
    const fake = fakeRenderer();
    const ecs = new EcsPlugin();
    const postfx = new PostProcessingPlugin();
    const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
    engine
      .use(ecs)
      .use(new ScenePlugin())
      .use(new RenderPlugin({ renderer: fake.renderer, size: { width: 200, height: 100 } }));
    engine.use(postfx);
    ecs.world.spawn(Transform, Camera);
    const timeout = new Promise<string>((r) => setTimeout(() => r('卡住了'), 200));
    const prewarm = postfx.prewarm([{ bloom: { enabled: true } }]).then(() => 'ok');
    expect(await Promise.race([prewarm, timeout])).toBe('ok');
    const apply = postfx.apply({ exposure: 2 }, { duration: 1 }).then(() => 'ok');
    expect(await Promise.race([apply, timeout])).toBe('ok');
    expect(postfx.settings.exposure).toBe(2);
    expect(postfx.transitioning).toBe(false);
    // 開始之後才編譯排著的組合
    engine.start();
    for (let i = 0; i < 5; i++) clock.frame(16);
    expect(fake.calls.length).toBeGreaterThan(0);
    engine.stop();
  });
});

describe('調色的效果組合', () => {
  test('用到的部分才加進著色器（名稱帶旗標），只改數值不重建', () => {
    const { clock, postfx } = setup({ color: { enabled: true } });
    clock.frame(16);
    expect(postfx.passNames).toEqual(['render', 'output', 'grade']);
    postfx.settings.color.temperature = 0.3;
    postfx.settings.color.gain = [1.2, 1, 1];
    clock.frame(16);
    expect(postfx.passNames).toEqual(['render', 'output', 'grade.wl']);
    const chain = chainOf(postfx);
    postfx.settings.color.temperature = 0.5;
    clock.frame(16);
    expect(chainOf(postfx)).toBe(chain);
    const u = chain.grade!.uniforms as Record<string, { value: unknown }>;
    expect((u.wb.value as THREE.Vector3).x).not.toBe(1);
    expect((u.gain.value as THREE.Vector3).x).toBeCloseTo(1.2);
  });

  test('gradeHold：經過中性值也不換著色器（編輯器拖曳用）', () => {
    const { clock, postfx } = setup({ color: { enabled: true } });
    postfx.gradeHold = 'wlsh';
    clock.frame(16);
    expect(postfx.passNames).toEqual(['render', 'output', 'grade.wlsh']);
    const chain = chainOf(postfx);
    postfx.settings.color.temperature = 0.4;
    clock.frame(16);
    postfx.settings.color.temperature = 0;
    clock.frame(16);
    expect(chainOf(postfx)).toBe(chain);
  });

  test('LUT：載入好之後才加進管線；強度每幀寫入；換同樣大小的 LUT 不重建', async () => {
    const { clock, postfx } = setup();
    postfx.setLut('postfx/luts/a.cube', identityLut(4));
    postfx.settings.lut = { enabled: true, src: 'postfx/luts/a.cube', intensity: 0.4 };
    clock.frame(16);
    expect(postfx.passNames).toEqual(['render', 'output', 'grade.t']);
    const u = chainOf(postfx).grade!.uniforms as Record<string, { value: unknown }>;
    expect(u.lutIntensity.value).toBe(0.4);
    expect(u.lutSize.value).toBe(4);
    const chain = chainOf(postfx);
    postfx.setLut('postfx/luts/b.cube', identityLut(8));
    postfx.settings.lut.src = 'postfx/luts/b.cube';
    clock.frame(16);
    expect(chainOf(postfx)).toBe(chain);
    expect(u.lutSize.value).toBe(8);
  });

  test('比較模式：有效果時最後加上 compare；沒有效果時照樣直接繪製', () => {
    const { clock, postfx } = setup();
    postfx.compare.mode = 'split';
    clock.frame(16);
    expect(postfx.passNames).toEqual([]);
    postfx.settings.vignette.enabled = true;
    clock.frame(16);
    expect(postfx.passNames).toEqual(['render', 'output', 'grade', 'compare']);
  });
});

describe('場景設定 src、後製範圍', () => {
  test('<postfx src> 套用預設檔再套覆寫的欄位；卸載時恢復', () => {
    const { postfx, world } = setup({ exposure: 1.3 });
    setCachedPostFxPreset('postfx/night.postfx.json', preset({ exposure: 0.7, bloom: { enabled: true, strength: 2 } }));
    const r = applySceneSettings(world, { postfx: { src: 'postfx/night.postfx.json', bloom: { strength: 0.5 } } });
    expect(postfx.settings.exposure).toBe(0.7);
    expect(postfx.settings.bloom.enabled).toBe(true);
    expect(postfx.settings.bloom.strength).toBe(0.5);
    expect(postfx.preset).toBe('postfx/night.postfx.json');
    r.undo();
    expect(postfx.settings.exposure).toBe(1.3);
    expect(postfx.settings.bloom.enabled).toBe(false);
    expect(postfx.preset).toBeNull();
  });

  test('loadSceneFile 先下載場景引用的預設檔', async () => {
    setup();
    const realFetch = globalThis.fetch;
    const urls: string[] = [];
    globalThis.fetch = (async (url: string) => {
      urls.push(url);
      const body = url.endsWith('.xml')
        ? '<Scene format="hero-scene" version="1"><Settings><postfx src="postfx/water.postfx.json"/></Settings></Scene>'
        : JSON.stringify(preset({ exposure: 0.4 }));
      return new Response(body, { status: 200 });
    }) as typeof fetch;
    try {
      await loadSceneFile('scenes/sea.xml');
      expect(urls).toContain('postfx/water.postfx.json');
    } finally {
      globalThis.fetch = realFetch;
    }
  });

  test('範圍的權重：裡面是 1，邊緣外 blend 距離內漸變，跟著縮放', () => {
    const v = PostFxVolume.create();
    v.size = { x: 4, y: 4, z: 4 };
    v.blend = 2;
    const m = new THREE.Matrix4();
    expect(volumeWeight(v, m, new THREE.Vector3(1, 0, 0))).toBe(1);
    expect(volumeWeight(v, m, new THREE.Vector3(3, 0, 0))).toBeCloseTo(0.5);
    expect(volumeWeight(v, m, new THREE.Vector3(5, 0, 0))).toBe(0);
    m.makeScale(2, 2, 2);
    expect(volumeWeight(v, m, new THREE.Vector3(3, 0, 0))).toBe(1);
    v.shape = 'sphere';
    v.radius = 1;
    expect(volumeWeight(v, new THREE.Matrix4(), new THREE.Vector3(2, 0, 0))).toBeCloseTo(0.5);
    v.shape = 'global';
    v.weight = 0.3;
    expect(volumeWeight(v, m, new THREE.Vector3(100, 0, 0))).toBeCloseTo(0.3);
  });

  test('攝影機在範圍裡：畫面套用範圍的預設檔，postfx.settings 不變', () => {
    const { clock, postfx, world } = setup();
    setCachedPostFxPreset('postfx/water.postfx.json', preset({ color: { enabled: true, tint: '#3080ff' } }));
    world.spawn(Transform, PostFxVolume.with({ preset: 'postfx/water.postfx.json', size: { x: 10, y: 10, z: 10 } }));
    clock.frame(16);
    expect(postfx.passNames).toEqual(['render', 'output', 'grade']);
    expect(postfx.settings.color.enabled).toBe(false);
    postfx.volumesEnabled = false;
    clock.frame(16);
    expect(postfx.passNames).toEqual([]);
  });
});
