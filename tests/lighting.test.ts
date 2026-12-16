/**
 * 燈光與環境：天空模式、月光與星星、漸變、場景的兩層、外觀預設檔的光線、後製範圍的光線、日夜循環、
 * 陰影品質、光照探針、烘焙的光影
 */
import * as THREE from 'three';
import { afterEach, describe, expect, test } from 'vitest';
import { Engine } from '../src/core';
import { EcsPlugin } from '../src/ecs';
import { ScenePlugin, Transform, applySceneSettings } from '../src/scene';
import { Camera, Light, RenderPlugin } from '../src/render';
import {
  getEnvironment,
  getEnvironmentView,
  getSceneEnvironmentLayer,
  setEnvironment,
  setEnvironmentView,
  setSceneEnvironmentLayer,
  transitionEnvironment,
} from '../src/render/environment';
import {
  DEFAULT_ENVIRONMENT,
  blendEnvironment,
  checkEnvironmentSettings,
  environmentDiff,
  environmentSettings,
  lerpHour,
} from '../src/render/environmentSettings';
import { limitShadowMapSize, setShadowQuality, shadowAllowed } from '../src/render/shadowQuality';
import { setXmlSceneAttribute } from '../src/editors/shared/sceneXml';
import {
  LightProbeGrid,
  type LightProbeFile,
  checkLightProbeFile,
  probeGridWeight,
  probePosition,
  sampleLightProbes,
  setCachedLightProbeFile,
} from '../src/render/lightProbes';
import { BakedLighting, bakedMaterial } from '../src/render/bakedLighting';
import type { RenderPlugin as RenderPluginType } from '../src/render/RenderPlugin';
import { PostProcessingPlugin } from '../src/postfx';
import { PostFxVolume } from '../src/postfx/PostFxVolume';
import {
  checkPostFxFile,
  parsePostFxFile,
  presetEnvironment,
  setCachedPostFxPreset,
  stringifyPostFxFile,
} from '../src/postfx/postfxFile';
import { dayCycleSpan, parseDayCycleKeys } from '../src/postfx/dayCycle';
import { dayCycleSetting } from '../src/postfx/sceneSettings';
import { fakeRenderer, fakeScheduler } from './helpers';

/** 只有真實光影會用到的部分（不需要 GPU）；frameDelta 是每次繪製經過的秒數 */
function fakeRender(frameDelta = 0.25) {
  const listeners: (() => void)[] = [];
  const render = {
    scene: new THREE.Scene(),
    renderer: { toneMapping: THREE.NoToneMapping, toneMappingExposure: 1, _initialized: false },
    activeCameraObject: new THREE.PerspectiveCamera(),
    frameDelta,
    onBeforeDraw(l: () => void) {
      listeners.push(l);
      return () => listeners.splice(listeners.indexOf(l), 1);
    },
  };
  return { render: render as unknown as RenderPluginType, draw: () => listeners.forEach((l) => l()) };
}

const tick = () => new Promise<void>((r) => queueMicrotask(r));

function engineSetup() {
  const clock = fakeScheduler();
  const fake = fakeRenderer();
  const ecs = new EcsPlugin();
  const render = new RenderPlugin({ renderer: fake.renderer, size: { width: 200, height: 100 }, shadows: true });
  const postfx = new PostProcessingPlugin();
  const engine = new Engine({ scheduler: clock.scheduler, pauseOnHidden: false });
  engine.use(ecs).use(new ScenePlugin()).use(render).use(postfx);
  const world = ecs.world;
  const cam = world.spawn(Transform, Camera);
  engine.start();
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
  const frames = (n: number) => {
    for (let i = 0; i < n; i++) clock.frame(16);
  };
  return { world, render, postfx, engine, cam, run, frames };
}

const preset = (extra: Record<string, unknown>) => ({
  format: 'hero-postfx' as const,
  version: 1,
  settings: {},
  ...extra,
});

afterEach(() => {
  setShadowQuality('high');
  for (const u of ['postfx/night.postfx.json', 'postfx/day.postfx.json', 'postfx/cave.postfx.json'])
    setCachedPostFxPreset(u, null);
});

describe('真實光影的設定', () => {
  test('新的欄位：天空的種類、全景圖、漸層、月光、星星、霧的顏色', () => {
    expect(environmentSettings({ skyMode: 'hdr', hdr: 'textures/sky.hdr', hdrRotation: 90 })).toMatchObject({
      skyMode: 'hdr',
      hdr: 'textures/sky.hdr',
      hdrRotation: 90,
      hour: 15,
    });
    expect(checkEnvironmentSettings({ skyMode: 'cube' })[0]).toMatch(/skyMode/);
    expect(checkEnvironmentSettings({ skyTop: 'blue' })[0]).toMatch(/skyTop/);
    expect(checkEnvironmentSettings({ sunColor: '' })).toEqual([]);
    expect(checkEnvironmentSettings({ moonColor: '' })[0]).toMatch(/moonColor/);
    expect(checkEnvironmentSettings({ stars: -1, hdrBlur: 2 })).toHaveLength(2);
    // 沒寫的欄位用 base
    expect(environmentSettings({ fog: 0.01 }, { ...DEFAULT_ENVIRONMENT, hour: 20 }).hour).toBe(20);
  });

  test('只留下有改的欄位', () => {
    expect(environmentDiff({ ...DEFAULT_ENVIRONMENT, hour: 18, moonColor: '#8FA6D6' })).toEqual({ hour: 18 });
  });

  test('漸變：數字、顏色內插，時間走最短的路，不能內插的到一半切換', () => {
    expect(lerpHour(23, 1, 0.5)).toBeCloseTo(0);
    expect(lerpHour(1, 23, 0.25)).toBeCloseTo(0.5);
    expect(lerpHour(6, 18, 0.5)).toBe(12);
    const a = environmentSettings({ hour: 22, sun: 2, skyTop: '#000000', skyMode: 'physical' });
    const b = environmentSettings({ hour: 2, sun: 4, skyTop: '#ffffff', skyMode: 'gradient' });
    const mid = blendEnvironment(a, b, 0.5);
    expect(mid.hour).toBeCloseTo(0);
    expect(mid.sun).toBe(3);
    expect(mid.skyTop).toBe('#808080');
    expect(blendEnvironment(a, b, 0.4).skyMode).toBe('physical');
    expect(blendEnvironment(a, b, 0.6).skyMode).toBe('gradient');
    // 自動的顏色（''）不能內插：到一半切換
    expect(blendEnvironment({ ...a, sunColor: '' }, { ...b, sunColor: '#ff0000' }, 0.4).sunColor).toBe('');
  });
});

describe('真實光影：天空、月光、夜晚', () => {
  test('漸層天空：物理天空藏起來；夜裡有星星與月光、夜間環境光', async () => {
    const f = fakeRender();
    setEnvironment(f.render, { skyMode: 'gradient', hour: 12, stars: 1, nightAmbient: 0.4, moon: 0.5 });
    const scene = f.render.scene;
    const skies = scene.children.filter((o) => o.name === 'environment-sky');
    expect(skies.filter((s) => s.visible)).toHaveLength(1);
    const stars = scene.getObjectByName('environment-stars')!;
    const sun = scene.getObjectByName('environment-sun') as THREE.DirectionalLight;
    const night = scene.getObjectByName('environment-night') as THREE.HemisphereLight;
    expect(stars.visible).toBe(false);
    expect(night.intensity).toBe(0);
    expect(sun.intensity).toBeCloseTo(5);
    setEnvironment(f.render, { skyMode: 'gradient', hour: 0, stars: 1, nightAmbient: 0.4, moon: 0.5 });
    expect(stars.visible).toBe(true);
    expect(sun.intensity).toBeCloseTo(0.5);
    expect(sun.color.getHexString()).toBe(new THREE.Color('#8fa6d6').getHexString());
    expect(night.intensity).toBeCloseTo(0.4);
    // 太陽的顏色、霧的顏色可以指定
    setEnvironment(f.render, { hour: 12, sunColor: '#ff0000', fog: 0.01, fogColor: '#00ff00' });
    expect(sun.color.getHexString()).toBe('ff0000');
    expect((scene.fog as THREE.FogExp2).color.getHexString()).toBe('00ff00');
    setEnvironment(f.render, null);
    await tick();
    expect(scene.getObjectByName('environment-stars')).toBeUndefined();
  });

  test('漸變：每次繪製前進，結束時 Promise 完成；沒開時直接打開', async () => {
    const f = fakeRender(0.25);
    await transitionEnvironment(f.render, { hour: 10 }, { duration: 5 });
    expect(getEnvironment(f.render)?.hour).toBe(10);
    let done = false;
    const p = transitionEnvironment(f.render, { hour: 14, exposure: 1 }, { duration: 1, easing: (t) => t }).then(() => {
      done = true;
    });
    f.draw();
    f.draw();
    expect(getEnvironment(f.render)?.hour).toBeCloseTo(12);
    expect(getEnvironment(f.render)?.exposure).toBeCloseTo(0.75);
    f.draw();
    f.draw();
    await p;
    expect(done).toBe(true);
    expect(getEnvironment(f.render)?.hour).toBe(14);
    // base current：沒寫的欄位沿用
    await transitionEnvironment(f.render, { clouds: 0.9 }, { base: 'current' });
    expect(getEnvironment(f.render)).toMatchObject({ hour: 14, exposure: 1, clouds: 0.9 });
    setEnvironment(f.render, null);
    await tick();
  });

  test('顯示用的設定（後製範圍）：不改 getEnvironment，畫面用它', async () => {
    const f = fakeRender();
    setEnvironment(f.render, { exposure: 0.5 });
    setEnvironmentView(f.render, { ...DEFAULT_ENVIRONMENT, exposure: 2 });
    f.draw();
    expect(getEnvironment(f.render)?.exposure).toBe(0.5);
    expect(getEnvironmentView(f.render)?.exposure).toBe(2);
    expect((f.render.renderer as unknown as { toneMappingExposure: number }).toneMappingExposure).toBe(2);
    setEnvironmentView(f.render, null);
    f.draw();
    expect((f.render.renderer as unknown as { toneMappingExposure: number }).toneMappingExposure).toBe(0.5);
    setEnvironment(f.render, null);
    await tick();
  });

  test('場景的兩層：場景設定蓋在外觀預設檔上面（和順序無關），都拿掉時回到原本的', async () => {
    const f = fakeRender();
    setEnvironment(f.render, { hour: 8 });
    setSceneEnvironmentLayer(f.render, 'scene', { clouds: 0.9 });
    setSceneEnvironmentLayer(f.render, 'preset', { hour: 20, clouds: 0.1 });
    expect(getEnvironment(f.render)).toMatchObject({ hour: 20, clouds: 0.9 });
    expect(getSceneEnvironmentLayer(f.render, 'preset')).toEqual({ hour: 20, clouds: 0.1 });
    setSceneEnvironmentLayer(f.render, 'preset', undefined);
    expect(getEnvironment(f.render)).toMatchObject({ hour: 15, clouds: 0.9 });
    setSceneEnvironmentLayer(f.render, 'scene', false);
    expect(getEnvironment(f.render)).toBeNull();
    setSceneEnvironmentLayer(f.render, 'scene', undefined);
    expect(getEnvironment(f.render)?.hour).toBe(8);
    setEnvironment(f.render, null);
    await tick();
  });
});

describe('陰影品質', () => {
  test('上限與點光源', () => {
    expect(limitShadowMapSize(4096)).toBe(4096);
    setShadowQuality('low');
    expect(limitShadowMapSize(4096)).toBe(1024);
    expect(limitShadowMapSize(512)).toBe(512);
    expect(shadowAllowed('point')).toBe(false);
    expect(shadowAllowed('spot')).toBe(true);
    setShadowQuality('off');
    expect(shadowAllowed('directional')).toBe(false);
    expect(() => setShadowQuality('best' as never)).toThrow(/off/);
  });

  test('燈跟著品質改；場景設定 lighting', () => {
    const { world, render, frames, engine } = engineSetup();
    const lamp = world.spawn(Transform, Light);
    Object.assign(world.get(lamp, Light)!, { kind: 'directional', castShadow: true, shadowMapSize: 4096 });
    frames(1);
    const light = render.getObject(lamp, 'light') as THREE.DirectionalLight;
    expect(light.shadow.mapSize.x).toBe(4096);
    const undo = applySceneSettings(world, { lighting: { quality: 'medium' } });
    frames(1);
    expect(render.shadowQuality).toBe('medium');
    expect(light.shadow.mapSize.x).toBe(2048);
    render.shadowQuality = 'off';
    frames(1);
    expect(light.castShadow).toBe(false);
    undo.undo();
    expect(render.shadowQuality).toBe('high');
    expect(() => applySceneSettings(world, { lighting: { quality: 'max' } })).toThrow(/quality/);
    engine.stop();
  });
});

describe('外觀預設檔的光線（environment）', () => {
  test('檢查、存檔的寫法', () => {
    expect(checkPostFxFile(preset({ environment: { hour: 30 } }))[0]).toMatch(/hour/);
    expect(checkPostFxFile(preset({ environment: 'night' }))[0]).toMatch(/environment/);
    expect(checkPostFxFile(preset({ environment: false }))).toEqual([]);
    const text = stringifyPostFxFile(preset({ environment: { stars: 1, hour: 21 } }) as never);
    expect(text.indexOf('"hour"')).toBeLessThan(text.indexOf('"stars"'));
    expect(parsePostFxFile(text).environment).toEqual({ hour: 21, stars: 1 });
    expect(presetEnvironment({ environment: undefined }, null)).toBeUndefined();
    expect(presetEnvironment({ environment: false }, null)).toBeNull();
    const cur = { ...DEFAULT_ENVIRONMENT, hour: 9 };
    expect(presetEnvironment({ environment: { fog: 0.1 } }, cur)?.hour).toBe(15);
    expect(presetEnvironment({ environment: { fog: 0.1 }, base: 'current' }, cur)?.hour).toBe(9);
  });

  test('apply：後製與光線一起漸變；沒有 environment 的不改光線', async () => {
    const { render, postfx, run, engine } = engineSetup();
    setEnvironment(render, { hour: 12 });
    setCachedPostFxPreset(
      'postfx/night.postfx.json',
      preset({ settings: { exposure: 0.8 }, environment: { hour: 22, stars: 1 } }) as never,
    );
    setCachedPostFxPreset('postfx/day.postfx.json', preset({ settings: { exposure: 1.2 } }) as never);
    await run(postfx.apply('postfx/night.postfx.json', { duration: 0.3 }));
    expect(postfx.settings.exposure).toBe(0.8);
    expect(getEnvironment(render)).toMatchObject({ hour: 22, stars: 1 });
    await run(postfx.apply('postfx/day.postfx.json'));
    expect(getEnvironment(render)?.hour).toBe(22);
    engine.stop();
  });

  test('後製範圍：在範圍裡光線換成預設檔寫的欄位（以目前的光線為基準）', async () => {
    const { world, render, frames, engine } = engineSetup();
    setEnvironment(render, { hour: 12, fog: 0 });
    setCachedPostFxPreset('postfx/cave.postfx.json', preset({ environment: { fog: 0.05, ambient: 0.2 } }) as never);
    const v = world.spawn(Transform, PostFxVolume);
    Object.assign(world.get(v, PostFxVolume)!, { preset: 'postfx/cave.postfx.json', shape: 'global' });
    frames(2);
    expect(getEnvironmentView(render)).toMatchObject({ hour: 12, fog: 0.05, ambient: 0.2 });
    expect(getEnvironment(render)?.fog).toBe(0);
    world.destroy(v);
    frames(2);
    expect(getEnvironmentView(render)?.fog).toBe(0);
    engine.stop();
  });

  test('場景設定：postfx src 的光線在下、environment 蓋在上面；卸載時恢復', async () => {
    const { world, render, engine } = engineSetup();
    setCachedPostFxPreset('postfx/night.postfx.json', preset({ environment: { hour: 22, stars: 1 } }) as never);
    const undo = applySceneSettings(world, {
      environment: { clouds: 0.8 },
      postfx: { src: 'postfx/night.postfx.json' },
    });
    expect(getEnvironment(render)).toMatchObject({ hour: 22, stars: 1, clouds: 0.8 });
    undo.undo();
    await tick();
    expect(getEnvironment(render)).toBeNull();
    engine.stop();
  });
});

describe('日夜循環', () => {
  test('時間落在哪兩個時間點之間（跨過午夜）', () => {
    expect(dayCycleSpan([6, 12, 18], 9)).toEqual({ a: 0, b: 1, k: 0.5 });
    expect(dayCycleSpan([6, 12, 18], 0)).toEqual({ a: 2, b: 0, k: 0.5 });
    expect(dayCycleSpan([6, 12, 18], 20).a).toBe(2);
    expect(dayCycleSpan([10], 3)).toEqual({ a: 0, b: 0, k: 0 });
  });

  test('場景檔的寫法', () => {
    expect(parseDayCycleKeys('6 postfx/a.postfx.json, 18.5 postfx/b.postfx.json')).toEqual([
      { hour: 6, preset: 'postfx/a.postfx.json' },
      { hour: 18.5, preset: 'postfx/b.postfx.json' },
    ]);
    expect(() => parseDayCycleKeys('dawn')).toThrow(/時間/);
    expect(dayCycleSetting({ keys: '6 a.json', hour: 8, secondsPerHour: 10 })).toMatchObject({ hour: 8 });
    expect(() => dayCycleSetting({ keys: '6 a.json', speed: 3 })).toThrow(/speed/);
  });

  test('時間走、後製與光線在兩個預設檔之間；太陽照實際的時間', async () => {
    const { render, postfx, run, frames, engine } = engineSetup();
    setCachedPostFxPreset(
      'postfx/day.postfx.json',
      preset({ settings: { exposure: 1 }, environment: { hour: 12, ambient: 1 } }) as never,
    );
    setCachedPostFxPreset(
      'postfx/night.postfx.json',
      preset({ settings: { exposure: 2 }, environment: { hour: 0, ambient: 0 } }) as never,
    );
    await run(
      postfx.startDayCycle({
        keys: [
          { hour: 12, preset: 'postfx/day.postfx.json' },
          { hour: 0, preset: 'postfx/night.postfx.json' },
        ],
        hour: 6,
        paused: true,
      }),
    );
    expect(postfx.settings.exposure).toBeCloseTo(1.5);
    expect(getEnvironment(render)).toMatchObject({ hour: 6, ambient: 0.5 });
    postfx.dayCycle!.hour = 18;
    frames(1);
    expect(getEnvironment(render)?.hour).toBe(18);
    postfx.dayCycle!.paused = false;
    postfx.dayCycle!.secondsPerHour = 0.016;
    frames(1);
    expect(postfx.dayCycle!.hour).toBeGreaterThan(18.5);
    postfx.stopDayCycle();
    expect(postfx.dayCycle).toBeNull();
    engine.stop();
  });
});

describe('光照探針', () => {
  const file: LightProbeFile = {
    format: 'hero-probes',
    version: 1,
    counts: [2, 1, 1],
    sh: [new Array(27).fill(0), new Array(27).fill(1)],
  };

  test('檢查、位置、內插', () => {
    expect(checkLightProbeFile(file)).toEqual([]);
    expect(checkLightProbeFile({ ...file, sh: [[1]] })[0]).toMatch(/2 個探針/);
    const grid = { size: { x: 10, y: 4, z: 2 }, counts: { x: 2, y: 1, z: 1 } };
    expect(probePosition(grid, 1, 0, 0).toArray()).toEqual([5, 0, 0]);
    expect(sampleLightProbes(file, grid.size, { x: 0, y: 0, z: 0 })[0]).toBeCloseTo(0.5);
    expect(sampleLightProbes(file, grid.size, { x: 99, y: 0, z: 0 })[0]).toBe(1);
    const m = new THREE.Matrix4().makeTranslation(100, 0, 0);
    expect(probeGridWeight({ size: grid.size, blend: 2 }, m, new THREE.Vector3(100, 0, 0)).weight).toBe(1);
    expect(probeGridWeight({ size: grid.size, blend: 2 }, m, new THREE.Vector3(106, 0, 0)).weight).toBeCloseTo(0.5);
  });

  test('攝影機在範圍裡：探針發光、天空光變弱', async () => {
    const { world, render, frames, engine, cam } = engineSetup();
    setEnvironment(render, { ambient: 1 });
    setCachedLightProbeFile('probes/test.probes.json', file);
    const g = world.spawn(Transform, LightProbeGrid);
    Object.assign(world.get(g, LightProbeGrid)!, {
      file: 'probes/test.probes.json',
      size: { x: 10, y: 4, z: 2 },
      counts: { x: 2, y: 1, z: 1 },
      replaceAmbient: 0.75,
    });
    world.get(cam, Transform)!.position.set(0, 0, 0);
    frames(2);
    const probe = render.scene.getObjectByName('light-probe-grid') as THREE.LightProbe;
    expect(probe.intensity).toBe(1);
    expect(probe.sh.coefficients[0].x).toBeCloseTo(0.5);
    expect(render.scene.environmentIntensity).toBeCloseTo(0.25);
    world.get(cam, Transform)!.position.set(0, 50, 0);
    frames(2);
    expect(probe.intensity).toBe(0);
    expect(render.scene.environmentIntensity).toBeCloseTo(1);
    setCachedLightProbeFile('probes/test.probes.json', null);
    engine.stop();
  });
});

describe('烘焙的光影', () => {
  test('不受燈光影響的材質：底色 × 光照貼圖 × AO（光照貼圖乘回 π）；保留原本的材質', () => {
    const base = new THREE.Texture();
    const light = new THREE.Texture();
    const old = new THREE.MeshStandardMaterial({ emissiveMap: base, side: THREE.DoubleSide });
    const unlit = bakedMaterial(old, { lightMap: light, intensity: 2, uv: 1 }) as THREE.MeshBasicMaterial;
    expect(unlit).toBeInstanceOf(THREE.MeshBasicMaterial);
    expect(unlit.map).toBe(base);
    expect(unlit.lightMapIntensity).toBeCloseTo(Math.PI * 2);
    expect(unlit.side).toBe(THREE.DoubleSide);
    expect(light.channel).toBe(1);
    const lit = bakedMaterial(old, { lightMap: light, unlit: false }) as THREE.MeshStandardMaterial;
    expect(lit).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(lit).not.toBe(old);
    expect(lit.lightMap).toBe(light);
    expect(old.lightMap).toBeNull();
  });

  test('元件的預設值', () => {
    expect(BakedLighting.create()).toMatchObject({ unlit: true, intensity: 1, uv: 0 });
  });
});

describe('場景檔（XML）的外觀預設檔', () => {
  test('<postfx src> 換掉時，裡面的效果與其他屬性保留', () => {
    const xml =
      '<Scene>\n  <Settings>\n    <postfx src="postfx/a.postfx.json" duration="1">\n      <bloom intensity="2"/>\n    </postfx>\n  </Settings>\n</Scene>\n';
    const next = setXmlSceneAttribute(xml, 'postfx', 'src', 'postfx/b.postfx.json');
    expect(next).toContain('<postfx duration="1" src="postfx/b.postfx.json">');
    expect(next).toContain('<bloom intensity="2"/>');
    expect(setXmlSceneAttribute(next, 'postfx', 'src', undefined)).toContain('<postfx duration="1">');
  });

  test('沒有 <postfx> 時建立；沒有 <Settings> 時也建立', () => {
    const next = setXmlSceneAttribute('<Scene>\n</Scene>\n', 'postfx', 'src', 'postfx/dusk.postfx.json');
    expect(next).toMatch(/<Settings>\s*<postfx src="postfx\/dusk\.postfx\.json"\/>\s*<\/Settings>/);
    expect(setXmlSceneAttribute('<Scene>\n</Scene>\n', 'postfx', 'src', undefined)).toBe('<Scene>\n</Scene>\n');
  });
});
