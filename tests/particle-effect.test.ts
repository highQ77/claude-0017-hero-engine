import { afterEach, describe, expect, test, vi } from 'vitest';
import * as THREE from 'three';
import { Engine } from '../src/core';
import { EcsPlugin, type Entity } from '../src/ecs';
import { HierarchyKey, SceneCodecsKey, ScenePlugin, Transform } from '../src/scene';
import { RenderPlugin } from '../src/render';
import {
  ParticleEmitter,
  ParticleFx,
  play,
  ParticlePlugin,
  parseParticleEffect,
  spawnParticleEffect,
  stringifyParticleEffect,
} from '../src/particles';
import { TEMPLATES, effectFromFile, effectToFile } from '../src/editors/p-editor/model';
import { BUILTIN_PARTICLE_TEXTURES, builtinParticleTexture, particleTextureIfReady } from '../src/particles/textures';
import { fakeScheduler } from './helpers';

function setup() {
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
  const render = new RenderPlugin({ renderer: fakeRenderer, size: { width: 10, height: 10 } });
  const engine = new Engine({ scheduler: clock.scheduler, fixedDelta: 0.1, maxDelta: 0.1, pauseOnHidden: false });
  engine.use(ecs).use(new ScenePlugin()).use(render).use(new ParticlePlugin());
  engine.start();
  const run = (seconds: number) => {
    for (let i = 0; i < Math.round(seconds * 10); i++) clock.frame(100);
  };
  return { world: ecs.world, run, render };
}

const file = (emitters: unknown[]) => ({ format: 'hero-particles', version: 1, emitters });

describe('粒子特效檔', () => {
  test('讀取：省略的欄位用預設值，角度用度', () => {
    const fx = parseParticleEffect(
      JSON.stringify(file([{ name: '火', offset: [0, 1, 0], burst: 10, emitter: { rate: 30, spread: 90 } }])),
    );
    expect(fx.emitters).toHaveLength(1);
    expect(fx.emitters[0]).toMatchObject({ name: '火', offset: [0, 1, 0], burst: 10 });
  });

  test('格式錯誤時說是第幾個發射器的哪裡錯', () => {
    expect(() => parseParticleEffect({ format: 'x', emitters: [] })).toThrow(/不是粒子特效檔/);
    expect(() => parseParticleEffect(file([{ name: 'a', emitter: { speed: 'fast' } }]))).toThrow(
      /第 1 個發射器（a）.*speed/,
    );
    expect(() => parseParticleEffect(file([{ name: 'a', offset: [1, 2] }]))).toThrow(/offset/);
    expect(() => parseParticleEffect(file([{ name: 'a', burst: -1 }]))).toThrow(/burst/);
    expect(() => parseParticleEffect({ ...file([]), version: 99 })).toThrow(/版本/);
  });

  test('預設值、空的位置、0 的噴發不寫進檔案', () => {
    const fx = parseParticleEffect(file([{ name: 'a', offset: [0, 0, 0], burst: 0, enabled: true, emitter: {} }]));
    expect(fx.emitters[0]).toEqual({ name: 'a', emitter: {} });
    expect(stringifyParticleEffect(fx).endsWith('}\n')).toBe(true);
  });

  test('texture：內建貼圖或圖片路徑；空字串不行', () => {
    const fx = parseParticleEffect(file([{ name: 'a', texture: 'builtin:star', emitter: {} }]));
    expect(fx.emitters[0].texture).toBe('builtin:star');
    expect(() => parseParticleEffect(file([{ name: 'a', texture: '' }]))).toThrow(/texture/);
    expect(() => parseParticleEffect(file([{ name: 'a', texture: 3 }]))).toThrow(/texture/);
  });

  test('每個範本：編輯器 → 檔案 → 編輯器 不會改變內容', () => {
    for (const t of TEMPLATES) {
      const model = t.make();
      const saved = effectToFile(model);
      const text = stringifyParticleEffect(saved);
      const back = effectFromFile(parseParticleEffect(text));
      expect(back, t.label).toEqual(model);
      expect(stringifyParticleEffect(effectToFile(back)), t.label).toBe(text);
    }
  });
});

describe('spawnParticleEffect', () => {
  test('原點實體下每個開啟的發射器一個子實體，位置是 offset，開始時噴發', () => {
    const { world, run } = setup();
    const fx = parseParticleEffect(
      file([
        { name: 'a', offset: [1, 2, 3], burst: 20, emitter: { rate: 0 } },
        { name: 'b', enabled: false, emitter: {} },
        { name: 'c', emitter: { rate: 10 } },
      ]),
    );
    const root = spawnParticleEffect(world, fx, { position: { x: 5, y: 0, z: 0 } });
    const kids = world.requireResource(HierarchyKey).childrenOf(root);
    expect(kids).toHaveLength(2);
    expect(world.get(root, Transform)!.position.x).toBe(5);
    expect(world.get(kids[0], Transform)!.position.toArray()).toEqual([1, 2, 3]);
    run(0.1);
    expect(world.get(kids[0], ParticleEmitter)!.aliveCount).toBe(20);
    world.destroy(root);
    expect(world.isAlive(kids[0])).toBe(false);
  });

  test('開始噴發在產生的位置（不是原點）：世界矩陣還沒更新的第一幀也一樣', () => {
    const { world, run, render } = setup();
    const parent = world.spawn(Transform);
    world.get(parent, Transform)!.position.set(0, 0, 10);
    run(0.1); // 父實體的世界矩陣已經更新
    const fx = parseParticleEffect(file([{ name: 'a', offset: [1, 0, 0], burst: 5, emitter: { rate: 0, speed: 0 } }]));
    spawnParticleEffect(world, fx, { parent, position: { x: 3, y: 0, z: 0 } });
    run(0.1);
    const mesh = render.scene.children.find(
      (c) => (c as THREE.Mesh).geometry instanceof THREE.InstancedBufferGeometry,
    ) as THREE.Mesh;
    const offset = mesh.geometry.getAttribute('offset').array as Float32Array;
    expect([offset[0], offset[1], offset[2]].map((n) => Math.round(n))).toEqual([4, 0, 10]);
  });

  test('一次性的特效（爆炸範本）跑完後整個自動清掉', () => {
    const { world, run } = setup();
    const explosion = TEMPLATES.find((t) => t.id === 'explosion')!.make();
    const root = spawnParticleEffect(world, effectToFile(explosion));
    run(0.2);
    expect(world.isAlive(root)).toBe(true);
    run(4);
    expect(world.isAlive(root)).toBe(false);
  });

  test('循環的特效不會自動清掉；override 可以覆蓋欄位', () => {
    const { world, run } = setup();
    const fire = TEMPLATES.find((t) => t.id === 'fire')!.make();
    const root = spawnParticleEffect(world, effectToFile(fire), { override: { rate: 5 } });
    run(5);
    expect(world.isAlive(root)).toBe(true);
    const kid = world.requireResource(HierarchyKey).childrenOf(root)[0];
    expect(world.get(kid, ParticleEmitter)!.rate).toBe(5);
  });
});

describe('粒子貼圖', () => {
  test('每個內建貼圖都產生得出來，而且有看得見的形狀（不是全透明也不是全滿）', () => {
    for (const t of BUILTIN_PARTICLE_TEXTURES) {
      const tex = builtinParticleTexture(t.name)!;
      const { data } = tex.image as { data: Uint8Array };
      let visible = 0;
      for (let i = 3; i < data.length; i += 4) if (data[i] > 32) visible++;
      const ratio = visible / (data.length / 4);
      expect(ratio, t.name).toBeGreaterThan(0.02);
      expect(ratio, t.name).toBeLessThan(0.95);
    }
    expect(builtinParticleTexture('nope')).toBeNull();
    expect(particleTextureIfReady('builtin:star')).toBe(builtinParticleTexture('star'));
    expect(particleTextureIfReady('textures/never-loaded.png')).toBeNull();
  });

  test('產生特效時套用內建貼圖', () => {
    const { world } = setup();
    const fx = parseParticleEffect(
      file([
        { name: 'a', texture: 'builtin:heart', emitter: {} },
        { name: 'b', emitter: {} },
      ]),
    );
    const root = spawnParticleEffect(world, fx);
    const [a, b] = world.requireResource(HierarchyKey).childrenOf(root);
    expect(world.get(a, ParticleEmitter)!.texture).toBe(builtinParticleTexture('heart'));
    expect(world.get(b, ParticleEmitter)!.texture).toBeNull();
  });
});

describe('ParticleFx（場景裡的粒子特效）', () => {
  const files: Record<string, unknown> = {
    'particles/loop.particle.json': file([{ name: '火', emitter: { rate: 20 } }]),
    'particles/boom.particle.json': file([
      { name: '爆', burst: 30, emitter: { rate: 0, duration: 0, loop: false, autoDestroy: true, lifetime: 0.3 } },
    ]),
  };
  const fetches: string[] = [];
  vi.stubGlobal('fetch', async (url: string) => {
    fetches.push(url);
    const body = files[url];
    return { ok: body !== undefined, status: body ? 200 : 404, text: async () => JSON.stringify(body) };
  });
  afterEach(() => (fetches.length = 0));
  /** 等非同步的載入完成 */
  const settle = () => new Promise((r) => setTimeout(r, 0));
  const emittersUnder = (world: ReturnType<typeof setup>['world'], e: Entity) => {
    const h = world.requireResource(HierarchyKey);
    const out: Entity[] = [];
    h.forEachDescendant(e, (d) => {
      if (world.has(d, ParticleEmitter)) out.push(d);
    });
    return out;
  };

  test('載入特效檔，在實體底下產生發射器；換 src 換特效；移除元件就移除發射器', async () => {
    const { world, run } = setup();
    const e = world.spawn(Transform, ParticleFx.with({ src: 'particles/loop.particle.json' }));
    run(0.1);
    await settle();
    run(0.5);
    const [em] = emittersUnder(world, e);
    expect(world.get(em, ParticleEmitter)!.aliveCount).toBeGreaterThan(0);
    world.get(e, ParticleFx)!.src = 'particles/boom.particle.json';
    run(0.1);
    expect(world.isAlive(em)).toBe(false);
    await settle();
    run(0.1);
    expect(emittersUnder(world, e)).toHaveLength(1);
    world.remove(e, ParticleFx);
    expect(emittersUnder(world, e)).toHaveLength(0);
  });

  test('一次性特效：播完就停；repeat 時重播；play.particleFx 從頭再播', async () => {
    const { world, run } = setup();
    const e = world.spawn(Transform, ParticleFx.with({ src: 'particles/boom.particle.json' }));
    run(0.1);
    await settle();
    run(2);
    expect(emittersUnder(world, e)).toHaveLength(0);
    play.particleFx(world, e);
    run(0.1);
    expect(emittersUnder(world, e)).toHaveLength(1);
    run(2);
    expect(emittersUnder(world, e)).toHaveLength(0); // 沒有 repeat：播完就停
    world.get(e, ParticleFx)!.repeat = true;
    // repeat：播完、等 0.5 秒後重播（每 0.1 秒看一次，2 秒內至少重播兩次）
    let replays = 0;
    let had = false;
    for (let i = 0; i < 20; i++) {
      run(0.1);
      const has = emittersUnder(world, e).length > 0;
      if (has && !had) replays++;
      had = has;
    }
    expect(replays).toBeGreaterThanOrEqual(2);
    expect(fetches.filter((u) => u.includes('boom'))).toHaveLength(1); // 重播不用重新下載
  });

  test('沒有 Transform 的實體自動加上，特效照常播放', async () => {
    const { world, run } = setup();
    const e = world.spawn(ParticleFx.with({ src: 'particles/loop.particle.json' }));
    run(0.1);
    expect(world.has(e, Transform)).toBe(true);
    await settle();
    run(0.3);
    expect(emittersUnder(world, e)).toHaveLength(1);
  });

  test('場景檔存讀：src、repeat', () => {
    const { world } = setup();
    const codec = world.requireResource(SceneCodecsKey).get('ParticleFx')!;
    const ctx = { entity: 'e', component: 'ParticleFx', warn: () => {} };
    expect(codec.read({ src: 'particles/a.particle.json', repeat: true }, ctx)).toEqual({
      src: 'particles/a.particle.json',
      repeat: true,
    });
    expect(codec.write({ src: 'particles/a.particle.json', repeat: false } as never)).toEqual({
      src: 'particles/a.particle.json',
    });
  });
});
