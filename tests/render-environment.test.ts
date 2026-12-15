import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_ENVIRONMENT,
  environmentSettings,
  getEnvironment,
  horizonColor,
  setEnvironment,
  sunDirection,
  sunLight,
} from '../src/render/environment';
import type { RenderPlugin } from '../src/render/RenderPlugin';
import { renderSettings } from '../src/render/sceneSettings';
import { parseSceneFile } from '../src/scene';
import { setXmlSceneSetting } from '../src/editors/terrain-editor/sceneRefs';

/** 只有真實光影會用到的部分（不需要 GPU） */
function fakeRender() {
  const listeners: (() => void)[] = [];
  const renderer = {
    toneMapping: THREE.NoToneMapping as THREE.ToneMapping,
    toneMappingExposure: 1,
    _initialized: false,
  };
  const render = {
    scene: new THREE.Scene(),
    renderer,
    activeCameraObject: new THREE.PerspectiveCamera(),
    onBeforeDraw(l: () => void) {
      listeners.push(l);
      return () => listeners.splice(listeners.indexOf(l), 1);
    },
  };
  return { render: render as unknown as RenderPlugin, renderer, listeners, draw: () => listeners.forEach((l) => l()) };
}

const tick = () => new Promise<void>((r) => queueMicrotask(r));

describe('真實光影（environment）', () => {
  it('設定：補上預設值、檢查欄位', () => {
    expect(environmentSettings(undefined)).toEqual(DEFAULT_ENVIRONMENT);
    expect(environmentSettings({ hour: 17, clouds: 0.5 })).toMatchObject({ hour: 17, clouds: 0.5, sky: true });
    expect(() => environmentSettings({ hour: 30 })).toThrow(/hour/);
    expect(() => environmentSettings({ sky: 1 })).toThrow(/sky/);
    expect(() => environmentSettings({ toneMapping: 'filmic' })).toThrow(/toneMapping/);
    expect(() => environmentSettings({ sunny: true })).toThrow(/sunny/);
    expect(() => environmentSettings('noon')).toThrow();
  });

  it('太陽：6 點在東、12 點最高、18 點在西；方位轉動路徑', () => {
    const morning = sunDirection(6);
    expect(morning.elevation).toBeCloseTo(0);
    expect(morning.direction.x).toBeGreaterThan(0.99);
    const noon = sunDirection(12);
    expect(noon.elevation).toBeCloseTo(70);
    expect(noon.direction.y).toBeCloseTo(Math.sin((70 * Math.PI) / 180));
    expect(sunDirection(18).direction.x).toBeLessThan(-0.99);
    expect(sunDirection(0).elevation).toBeLessThan(0);
    const turned = sunDirection(6, 90).direction;
    expect(Math.abs(turned.x)).toBeLessThan(1e-6);
    expect(Math.abs(turned.z)).toBeCloseTo(1);
  });

  it('光的顏色：低角度偏橘、夜裡很暗', () => {
    const noon = sunLight(60);
    const dusk = sunLight(3);
    const night = sunLight(-20);
    expect(noon.strength).toBe(1);
    expect(dusk.color.b).toBeLessThan(noon.color.b);
    expect(night.strength).toBeLessThan(0.1);
    expect(horizonColor(-20).r).toBeLessThan(horizonColor(30).r);
  });

  it('開、改、關：加天空與太陽、色調映射，關掉後恢復', async () => {
    const f = fakeRender();
    const scene = f.render.scene;
    const own = new THREE.AmbientLight(0xffffff, 0.8);
    scene.add(own);
    setEnvironment(f.render, { hour: 9, exposure: 0.7 });
    const sun = scene.getObjectByName('environment-sun') as THREE.DirectionalLight;
    expect(scene.getObjectByName('environment-sky')).toBeTruthy();
    expect(sun.castShadow).toBe(true);
    expect(f.renderer.toneMapping).toBe(THREE.ACESFilmicToneMapping);
    expect(f.renderer.toneMappingExposure).toBe(0.7);
    expect(getEnvironment(f.render)?.hour).toBe(9);
    // 太陽照的方向（燈的 -z）朝向地面
    sun.updateMatrixWorld();
    const dir = new THREE.Vector3(0, 0, -1).transformDirection(sun.matrixWorld);
    expect(dir.y).toBeLessThan(0);
    // 場景自己的環境光在繪製時不發光
    f.draw();
    expect(own.intensity).toBe(0);
    // 改設定沿用同一個太陽
    setEnvironment(f.render, { hour: 9, shadows: false });
    expect(scene.getObjectByName('environment-sun')).toBe(sun);
    expect(sun.castShadow).toBe(false);
    setEnvironment(f.render, null);
    expect(getEnvironment(f.render)).toBeNull();
    await tick();
    expect(scene.getObjectByName('environment-sky')).toBeUndefined();
    expect(scene.getObjectByName('environment-sun')).toBeUndefined();
    expect(f.renderer.toneMapping).toBe(THREE.NoToneMapping);
    expect(own.intensity).toBe(0.8);
    expect(f.listeners).toHaveLength(0);
  });

  it('關掉後馬上又開：沿用同一個天空（場景設定改值時）', async () => {
    const f = fakeRender();
    setEnvironment(f.render, {});
    const sky = f.render.scene.getObjectByName('environment-sky');
    setEnvironment(f.render, null);
    setEnvironment(f.render, { clouds: 0.8 });
    await tick();
    expect(f.render.scene.getObjectByName('environment-sky')).toBe(sky);
    expect(getEnvironment(f.render)?.clouds).toBe(0.8);
    setEnvironment(f.render, null);
    await tick();
  });

  it('後製：開著真實光影時用它的色調映射，曝光相乘；關掉後回到後製自己的', async () => {
    const { PostProcessingPlugin } = await import('../src/postfx');
    const f = fakeRender();
    const fx = new PostProcessingPlugin({ toneMapping: 'none', exposure: 2 });
    const tone = () => fx as unknown as { render: unknown; toneMapping(): { name: string; exposure: number } };
    tone().render = f.render;
    expect(tone().toneMapping()).toEqual({ name: 'none', exposure: 2 });
    setEnvironment(f.render, { toneMapping: 'agx', exposure: 0.5 });
    expect(tone().toneMapping()).toEqual({ name: 'agx', exposure: 1 });
    setEnvironment(f.render, null);
    await tick();
    expect(tone().toneMapping()).toEqual({ name: 'none', exposure: 2 });
  });

  it('場景設定 environment：套用、恢復', async () => {
    const f = fakeRender();
    const handler = renderSettings(() => f.render.scene, {
      get: () => getEnvironment(f.render),
      set: (s) => setEnvironment(f.render, s),
    }).find((h) => h.key === 'environment');
    const ctx = {} as Parameters<NonNullable<typeof handler>['apply']>[1];
    expect(handler).toBeTruthy();
    const undo = handler?.apply({ hour: 16 }, ctx) as () => void;
    expect(getEnvironment(f.render)?.hour).toBe(16);
    expect(() => handler?.apply({ hour: 'noon' }, ctx)).toThrow(/hour/);
    undo();
    await tick();
    expect(getEnvironment(f.render)).toBeNull();
    expect(f.render.scene.getObjectByName('environment-sky')).toBeUndefined();
  });
});

describe('寫進場景檔的設定（setXmlSceneSetting）', () => {
  const scene = `<Scene format="hero-scene" version="1">
  <!-- 註解要保留 -->
  <Settings background="#9fc4e8">
    <fog color="#9fc4e8" near="120" far="300"/>
  </Settings>
  <Entity id="a"><Transform/></Entity>
</Scene>`;

  it('加在 <Settings> 裡、保留註解與其他設定', () => {
    const out = setXmlSceneSetting(scene, 'environment', { hour: 16.5, sky: true });
    expect(out).toContain('<!-- 註解要保留 -->');
    const data = parseSceneFile(out);
    expect(data.settings?.environment).toEqual({ hour: 16.5, sky: true });
    expect(data.settings?.fog).toMatchObject({ near: 120 });
    expect(data.settings?.background).toBe('#9fc4e8');
  });

  it('已經有時換掉、不會重複', () => {
    const once = setXmlSceneSetting(scene, 'environment', { hour: 9 });
    const twice = setXmlSceneSetting(once, 'environment', { hour: 18, clouds: 0.5 });
    expect(twice.match(/<environment/g)).toHaveLength(1);
    expect(parseSceneFile(twice).settings?.environment).toEqual({ hour: 18, clouds: 0.5 });
  });

  it('沒有 <Settings>、或是自己結束的 <Settings/>', () => {
    const none = setXmlSceneSetting('<Scene format="hero-scene" version="1">\n</Scene>', 'environment', { hour: 7 });
    expect(parseSceneFile(none).settings?.environment).toEqual({ hour: 7 });
    const empty = setXmlSceneSetting(
      '<Scene format="hero-scene" version="1">\n  <Settings background="#000000"/>\n</Scene>',
      'environment',
      { hour: 8 },
    );
    const data = parseSceneFile(empty);
    expect(data.settings).toEqual({ background: '#000000', environment: { hour: 8 } });
    expect(() => setXmlSceneSetting('<Other/>', 'environment', {})).toThrow();
  });

  it('巢狀的設定：<postfx> 裡只換 <ao>，其他效果保留；沒有 <postfx> 時建立', () => {
    const withPostfx = scene.replace(
      '  </Settings>',
      '    <postfx toneMapping="aces">\n      <bloom enabled="true" strength="0.3"/>\n    </postfx>\n  </Settings>',
    );
    const out = setXmlSceneSetting(withPostfx, ['postfx', 'ao'], { enabled: true, radius: 2, intensity: 1.2 });
    const data = parseSceneFile(out);
    expect(data.settings?.postfx).toEqual({
      toneMapping: 'aces',
      bloom: { enabled: true, strength: 0.3 },
      ao: { enabled: true, radius: 2, intensity: 1.2 },
    });
    expect(out).toContain('<!-- 註解要保留 -->');
    // 再寫一次：換掉，不重複
    const again = setXmlSceneSetting(out, ['postfx', 'ao'], { enabled: true, radius: 3, intensity: 1 });
    expect(again.match(/<ao /g)).toHaveLength(1);
    expect((parseSceneFile(again).settings?.postfx as { ao: unknown } | undefined)?.ao).toEqual({
      enabled: true,
      radius: 3,
      intensity: 1,
    });
    // 沒有 <postfx>、自己結束的 <postfx/>
    const created = setXmlSceneSetting(scene, ['postfx', 'ao'], { enabled: true });
    expect(parseSceneFile(created).settings?.postfx).toEqual({ ao: { enabled: true } });
    expect(parseSceneFile(created).settings?.fog).toMatchObject({ near: 120 });
    const selfClosing = scene.replace('  </Settings>', '    <postfx exposure="0.8"/>\n  </Settings>');
    expect(
      parseSceneFile(setXmlSceneSetting(selfClosing, ['postfx', 'ao'], { enabled: true })).settings?.postfx,
    ).toEqual({
      exposure: 0.8,
      ao: { enabled: true },
    });
  });
});
