/**
 * 真實光影（環境光影）：一個設定就有接近真實的光線，地形編輯器、3D 場景編輯器、遊戲都用同一套。
 * - 天空（skyMode）：physical 物理天空（three.js 的 SkyMesh：大氣散射、太陽、雲）、hdr 全景圖、gradient 三色漸層
 * - 天空光：用天空產生環境貼圖（PMREM），物體的暗面、反光是天空的顏色（取代平平的半球光）
 * - 太陽：平行光，方向依時間（hour）與方位（azimuth），顏色、亮度跟著高度變；下山後換成月光（moon）
 * - 夜晚：星星（stars）、夜裡最少的環境光（nightAmbient）
 * - 大氣的霧：顏色是地平線的天空顏色（或 fogColor）；色調映射（ACES 等）與曝光
 *
 * 場景檔：
 *   <Settings><environment hour="16.5" clouds="0.3" fog="0.004"/></Settings>
 * 程式：
 *   setEnvironment(world, { hour: 16.5 });                               // null 關掉
 *   await transitionEnvironment(world, { hour: 19 }, { duration: 5 });   // 慢慢變過去
 * 外觀預設檔（public/postfx/*.postfx.json）也可以帶 environment，postfx.apply 時一起漸變。
 * 開著時場景自己的平行光、半球光、環境光不發光（replaceLights: false 保留）；點光源、聚光燈照常。
 * 有安裝後製外掛時，後製用這裡的色調映射，曝光是兩邊相乘（後製的 exposure 預設 1）。
 * 設定的型別、檢查、漸變在 environmentSettings.ts（不用 three.js）。
 */
import * as THREE from 'three';
import { SkyMesh } from 'three/examples/jsm/objects/SkyMesh.js';
import {
  clamp,
  dot,
  floor,
  fract,
  length,
  mix,
  normalize,
  positionLocal,
  pow,
  sin,
  smoothstep,
  step,
  uniform,
  vec3,
} from 'three/tsl';
import { MeshBasicNodeMaterial } from 'three/webgpu';
import type { World } from '../ecs';
import { followShadowLights } from './bindings';
import {
  DEFAULT_ENVIRONMENT,
  type EnvironmentSettings,
  type EnvironmentToneMapping,
  blendEnvironment,
  environmentSettings,
} from './environmentSettings';
import { RenderKey } from './keys';
import type { RenderPlugin } from './RenderPlugin';
import { limitShadowMapSize, shadowAllowed, shadowQualityVersion } from './shadowQuality';

export {
  DEFAULT_ENVIRONMENT,
  type EnvironmentSettings,
  type EnvironmentSkyMode,
  type EnvironmentToneMapping,
  blendEnvironment,
  checkEnvironmentSettings,
  environmentDiff,
  environmentSettings,
} from './environmentSettings';

const TONE_MAPPINGS: Record<EnvironmentToneMapping, THREE.ToneMapping> = {
  aces: THREE.ACESFilmicToneMapping,
  agx: THREE.AgXToneMapping,
  neutral: THREE.NeutralToneMapping,
  none: THREE.NoToneMapping,
};

/**
 * 太陽的方向（從地面指向太陽，長度 1）與高度角：6 點從東邊（+x）升起、12 點最高（70°，在南邊 +z）、18 點在西邊（-x）落下
 * @param hour 幾點（0～24）
 * @param azimuth 方位（度，轉動整條路徑）
 */
export function sunDirection(hour: number, azimuth = 0): { direction: THREE.Vector3; elevation: number } {
  const t = (hour - 6) / 12;
  const elevation = Math.sin(Math.PI * t) * 70;
  // 方位角從 +x（東）開始，往 +z（南）轉：6 點 0°（東）、12 點 90°（南）、18 點 180°（西）
  const az = ((t * 180 + azimuth) * Math.PI) / 180;
  const e = (elevation * Math.PI) / 180;
  return {
    direction: new THREE.Vector3(Math.cos(az) * Math.cos(e), Math.sin(e), Math.sin(az) * Math.cos(e)).normalize(),
    elevation,
  };
}

/**
 * 太陽光的顏色（高度角越低越橘，地平線下是月光的淡藍）與亮度倍率（0～1）
 * @param elevation 太陽的高度角（度）
 */
export function sunLight(elevation: number): { color: THREE.Color; strength: number } {
  if (elevation < -2) return { color: new THREE.Color('#8fa6d6'), strength: 0.06 };
  const warm = 1 - Math.min(1, Math.max(0, elevation) / 25);
  const day = Math.min(1, Math.max(0, (elevation + 2) / 10));
  return { color: new THREE.Color(1, 1 - warm * 0.4, 1 - warm * 0.7), strength: 0.06 + 0.94 * day };
}

/**
 * 地平線附近的天空顏色（霧的顏色）
 * @param elevation 太陽的高度角（度）
 * @param haze 空氣的混濁程度（1～10）
 */
export function horizonColor(elevation: number, haze = 3): THREE.Color {
  const noon = new THREE.Color('#bcd4ec').lerp(new THREE.Color('#d6dde3'), Math.min(1, (haze - 1) / 9));
  const sunset = new THREE.Color('#e7b48d');
  const night = new THREE.Color('#141b2b');
  if (elevation >= 15) return noon;
  if (elevation >= 0) return sunset.clone().lerp(noon, elevation / 15);
  return night.clone().lerp(sunset, Math.max(0, (elevation + 8) / 8));
}

/**
 * 夜晚的程度：太陽在地平線上 2° 以上是 0，地平線下 8° 以下是 1
 * @param elevation 太陽的高度角（度）
 */
export function nightAmount(elevation: number): number {
  return Math.min(1, Math.max(0, (2 - elevation) / 10));
}

// ───────── 全景圖 ─────────

const panoramas = new Map<string, Promise<THREE.Texture>>();

/**
 * 載入全景圖（.hdr 用 HDRLoader，.jpg／.png／.webp 是一般圖片；同一張只載入一次）。
 * skyMode 'hdr' 會自動載入；遊戲可以先呼叫它（切換時不用等下載）
 * @param url 相對於 public 的路徑
 */
export function loadPanorama(url: string): Promise<THREE.Texture> {
  const key = url.replace(/^\.?\//, '');
  let hit = panoramas.get(key);
  if (!hit) {
    hit = (async () => {
      let texture: THREE.Texture;
      if (/\.hdr$/i.test(key)) {
        const { HDRLoader } = await import('three/examples/jsm/loaders/HDRLoader.js');
        texture = await new HDRLoader().loadAsync(key);
      } else {
        texture = await new THREE.TextureLoader().loadAsync(key);
        texture.colorSpace = THREE.SRGBColorSpace;
      }
      texture.mapping = THREE.EquirectangularReflectionMapping;
      return texture;
    })();
    hit.catch(() => panoramas.delete(key));
    panoramas.set(key, hit);
  }
  return hit;
}

/** 已經載入好的全景圖（同步；還沒好時 null） */
const readyPanoramas = new Map<string, THREE.Texture>();
function readyPanorama(url: string): THREE.Texture | null {
  const key = url.replace(/^\.?\//, '');
  const hit = readyPanoramas.get(key);
  if (hit) return hit;
  void loadPanorama(key)
    .then((t) => readyPanoramas.set(key, t))
    .catch((error: Error) => console.warn(`真實光影：全景圖 ${key} 載入失敗：${error.message}`));
  return null;
}

// ───────── 漸層天空、星星（著色器） ─────────

/** 三色漸層的天空（頭頂、地平線、地面以下） */
function gradientSky(): { mesh: THREE.Mesh; colors: { top: THREE.Color; horizon: THREE.Color; bottom: THREE.Color } } {
  const top = uniform(new THREE.Color());
  const horizon = uniform(new THREE.Color());
  const bottom = uniform(new THREE.Color());
  const y = normalize(positionLocal).y;
  const up = mix(horizon, top, pow(clamp(y, 0, 1), 0.6));
  const down = mix(horizon, bottom, pow(clamp(y.negate(), 0, 1), 0.5));
  const material = new MeshBasicNodeMaterial({ side: THREE.BackSide, depthWrite: false, fog: false });
  material.colorNode = mix(down, up, step(0, y));
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), material);
  return {
    mesh,
    colors: {
      top: top.value as THREE.Color,
      horizon: horizon.value as THREE.Color,
      bottom: bottom.value as THREE.Color,
    },
  };
}

/** 星星：把方向切成小格子，每格用雜湊決定有沒有星星（不用貼圖，任何解析度都清楚）；地平線附近變淡、會閃爍 */
function starDome(): { mesh: THREE.Mesh; amount: { value: number }; time: { value: number } } {
  const amount = uniform(0);
  const time = uniform(0);
  const dir = normalize(positionLocal);
  // biome-ignore lint/suspicious/noExplicitAny: TSL 節點
  const hash = (p: any) => fract(sin(dot(p, vec3(12.9898, 78.233, 37.719))).mul(43758.5453));
  // biome-ignore lint/suspicious/noExplicitAny: TSL 節點
  const layer = (scale: number, density: number, size: number, seed: number): any => {
    const p = dir.mul(scale);
    const cell = floor(p).add(seed);
    const h = hash(cell);
    const offset = vec3(hash(cell.add(13.7)), hash(cell.add(3.9)), hash(cell.add(9.4)))
      .sub(0.5)
      .mul(0.6);
    const d = length(fract(p).sub(0.5).sub(offset));
    const bright = pow(hash(cell.add(21.1)), 3)
      .mul(0.8)
      .add(0.2);
    const twinkle = sin(time.mul(hash(cell.add(5.2)).mul(3).add(1)).add(h.mul(80)))
      .mul(0.25)
      .add(0.75);
    return smoothstep(size, 0, d).mul(step(h, density)).mul(bright).mul(twinkle);
  };
  const stars = layer(220, 0.12, 0.09, 0).add(layer(70, 0.03, 0.06, 17).mul(2));
  const fade = smoothstep(-0.02, 0.3, dir.y);
  const material = new MeshBasicNodeMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    transparent: true,
    blending: THREE.AdditiveBlending,
    fog: false,
  });
  material.colorNode = vec3(stars.mul(fade).mul(amount)).mul(vec3(0.95, 0.97, 1));
  const mesh = new THREE.Mesh(new THREE.SphereGeometry(1, 32, 16), material);
  return { mesh, amount: amount as unknown as { value: number }, time: time as unknown as { value: number } };
}

// ───────── 場景上的真實光影 ─────────

/** 一個繪製外掛上的真實光影（setEnvironment 建立） */
class Environment {
  /** 遊戲、場景設定的設定（漸變中是目前的中間值） */
  settings: EnvironmentSettings = { ...DEFAULT_ENVIRONMENT };
  /** 疊上後製範圍等之後實際顯示的設定（null：用 settings） */
  view: EnvironmentSettings | null = null;
  /** 關掉了、等一下拆掉 */
  closing = false;
  /** 天空光的倍率（光照探針等用，見 setEnvironmentAmbientScale） */
  ambientScale = 1;
  private transition: {
    from: EnvironmentSettings;
    to: EnvironmentSettings;
    time: number;
    duration: number;
    easing: (t: number) => number;
    done: () => void;
  } | null = null;
  private lastTime = 0;
  private shown: EnvironmentSettings | null = null;
  private shownShadowVersion = -1;
  private readonly sky = new SkyMesh();
  private readonly envSky = new SkyMesh();
  private readonly gradient = gradientSky();
  private readonly envGradient: THREE.Mesh;
  private readonly stars = starDome();
  private readonly envScene = new THREE.Scene();
  private readonly sunLight = new THREE.DirectionalLight(0xffffff, 3);
  private readonly nightLight = new THREE.HemisphereLight(0x8fa6d6, 0x000000, 0);
  private pmrem: THREE.PMREMGenerator | null = null;
  private envTarget: THREE.RenderTarget | null = null;
  /** 全景圖的環境貼圖（每張一個） */
  private readonly panoramaTargets = new Map<THREE.Texture, THREE.RenderTarget>();
  private envKey = '';
  private envAt = 0;
  /** 背景是不是我們設的（全景圖） */
  private ownBackground = false;
  private readonly prev: {
    environment: THREE.Texture | null;
    environmentIntensity: number;
    environmentRotation: THREE.Euler;
    background: THREE.Scene['background'];
    backgroundBlurriness: number;
    backgroundIntensity: number;
    backgroundRotation: THREE.Euler;
    fog: THREE.Fog | THREE.FogExp2 | null;
    toneMapping: THREE.ToneMapping;
    exposure: number;
  };
  private readonly offDraw: () => void;
  private fog: THREE.FogExp2 | null = null;
  private readonly dimmed = new Map<THREE.Light, number>();

  constructor(private readonly render: RenderPlugin) {
    const scene = render.scene;
    const renderer = render.renderer as unknown as THREE.WebGLRenderer;
    this.prev = {
      environment: scene.environment,
      environmentIntensity: scene.environmentIntensity,
      environmentRotation: scene.environmentRotation.clone(),
      background: scene.background,
      backgroundBlurriness: scene.backgroundBlurriness,
      backgroundIntensity: scene.backgroundIntensity,
      backgroundRotation: scene.backgroundRotation.clone(),
      fog: scene.fog,
      toneMapping: renderer.toneMapping,
      exposure: renderer.toneMappingExposure,
    };
    this.envGradient = new THREE.Mesh(this.gradient.mesh.geometry, this.gradient.mesh.material);
    for (const s of [this.sky, this.envSky, this.gradient.mesh, this.envGradient, this.stars.mesh]) {
      s.frustumCulled = false;
      s.scale.setScalar(100);
      s.renderOrder = -1000;
      s.name = 'environment-sky';
    }
    // 星星在天空的箱子裡面（箱子半邊 50），畫在天空之後
    this.stars.mesh.scale.setScalar(45);
    this.stars.mesh.renderOrder = -999;
    this.stars.mesh.name = 'environment-stars';
    this.envSky.cloudSpeed.value = 0;
    // 環境貼圖不放太陽圓盤：它亮到上萬倍，模糊後整個天空光都會過亮（太陽的光由平行光負責）
    this.envSky.showSunDisc.value = 0;
    this.envScene.add(this.envSky, this.envGradient);
    this.sunLight.name = 'environment-sun';
    this.sunLight.userData.environment = true;
    this.nightLight.name = 'environment-night';
    this.nightLight.userData.environment = true;
    // 和引擎的平行光一樣：照射方向是燈的 -z（target 是子物件），位置、方向寫在矩陣裡（陰影跟著攝影機時只改位置）
    this.sunLight.matrixAutoUpdate = false;
    this.sunLight.add(this.sunLight.target);
    this.sunLight.target.position.set(0, 0, -1);
    this.sunLight.target.updateMatrix();
    scene.add(this.sky, this.gradient.mesh, this.stars.mesh, this.sunLight, this.nightLight);
    this.offDraw = render.onBeforeDraw(() => this.beforeDraw());
  }

  /** 目前顯示的設定 */
  get current(): EnvironmentSettings {
    return this.view ?? this.settings;
  }

  /** 套用設定（停止漸變） */
  set(s: EnvironmentSettings): void {
    this.endTransition();
    this.settings = s;
    this.show();
  }

  /** 慢慢變到 to（Promise 在結束或被打斷時完成） */
  transitionTo(to: EnvironmentSettings, duration: number, easing: (t: number) => number): Promise<void> {
    this.endTransition();
    if (duration <= 0) {
      this.settings = to;
      this.show();
      return Promise.resolve();
    }
    return new Promise<void>((done) => {
      this.transition = { from: { ...this.settings }, to, time: 0, duration, easing, done };
      this.lastTime = 0;
    });
  }

  /** 漸變中 */
  get transitioning(): boolean {
    return this.transition !== null;
  }

  endTransition(): void {
    const t = this.transition;
    this.transition = null;
    t?.done();
  }

  /**
   * 推進漸變
   * @param dt 經過的秒數
   */
  step(dt: number): void {
    const t = this.transition;
    if (!t) return;
    t.time += dt;
    const k = Math.min(1, t.time / t.duration);
    this.settings = k >= 1 ? { ...t.to } : blendEnvironment(t.from, t.to, t.easing(k));
    if (k >= 1) this.endTransition();
  }

  /** 顯示的設定改了就套用到場景 */
  show(): void {
    const s = this.current;
    if (s === this.shown && this.shownShadowVersion === shadowQualityVersion()) return;
    this.shown = s;
    this.shownShadowVersion = shadowQualityVersion();
    this.apply(s);
  }

  private apply(s: EnvironmentSettings): void {
    const { direction, elevation } = sunDirection(s.hour, s.azimuth);
    const night = nightAmount(elevation);
    for (const sky of [this.sky, this.envSky]) {
      sky.sunPosition.value.copy(direction);
      sky.turbidity.value = s.haze;
      sky.rayleigh.value = elevation < 5 ? 2 : 1;
      sky.cloudCoverage.value = s.clouds;
      sky.cloudDensity.value = 0.5;
    }
    this.gradient.colors.top.set(s.skyTop);
    this.gradient.colors.horizon.set(s.skyHorizon);
    this.gradient.colors.bottom.set(s.skyBottom);
    this.sky.visible = s.sky && s.skyMode === 'physical';
    this.gradient.mesh.visible = s.sky && s.skyMode === 'gradient';
    this.envSky.visible = s.skyMode === 'physical';
    this.envGradient.visible = s.skyMode === 'gradient';
    this.stars.amount.value = s.skyMode === 'hdr' ? 0 : s.stars * night;
    this.stars.mesh.visible = s.sky && this.stars.amount.value > 0;
    this.applyBackground(s);

    // 太陽：地平線下時換成從反方向來的月光
    const light = sunLight(elevation);
    const isMoon = elevation < -2;
    const dir = isMoon ? new THREE.Vector3(-direction.x, Math.abs(direction.y) + 0.3, -direction.z) : direction;
    const pos = dir.clone().normalize().multiplyScalar(50);
    this.sunLight.matrix.lookAt(
      pos,
      new THREE.Vector3(),
      Math.abs(dir.y) > 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0),
    );
    this.sunLight.matrix.setPosition(pos);
    this.sunLight.matrixWorldNeedsUpdate = true;
    if (isMoon) {
      this.sunLight.color.set(s.moonColor);
      this.sunLight.intensity = s.moon;
    } else {
      const day = Math.min(1, Math.max(0, (elevation + 2) / 10));
      if (s.sunColor) this.sunLight.color.set(s.sunColor);
      else this.sunLight.color.copy(light.color);
      this.sunLight.intensity = s.moon + (s.sun - s.moon) * day;
    }
    this.nightLight.color.set(s.moonColor);
    this.nightLight.intensity = s.nightAmbient * night;
    const cast = s.shadows && shadowAllowed('directional');
    this.sunLight.castShadow = cast;
    if (cast) {
      followShadowLights.add(this.sunLight);
      this.sunLight.userData.shadowArea = s.shadowArea;
      const shadow = this.sunLight.shadow;
      const size = limitShadowMapSize(s.shadowMapSize);
      if (shadow.mapSize.x !== size) {
        shadow.mapSize.set(size, size);
        shadow.map?.dispose();
        shadow.map = null;
      }
      const cam = shadow.camera;
      cam.left = cam.bottom = -s.shadowArea / 2;
      cam.right = cam.top = s.shadowArea / 2;
      cam.updateProjectionMatrix();
      shadow.bias = -0.0005;
      shadow.normalBias = 0.02;
    } else followShadowLights.delete(this.sunLight);
    // 霧
    const scene = this.render.scene;
    if (s.fog > 0) {
      this.fog ??= new THREE.FogExp2(0xffffff, s.fog);
      if (s.fogColor) this.fog.color.set(s.fogColor);
      else if (s.skyMode === 'gradient') this.fog.color.set(s.skyHorizon);
      else this.fog.color.copy(horizonColor(elevation, s.haze));
      this.fog.density = s.fog;
      scene.fog = this.fog;
    } else if (scene.fog === this.fog) scene.fog = this.prev.fog;
    const renderer = this.render.renderer as unknown as THREE.WebGLRenderer;
    renderer.toneMapping = TONE_MAPPINGS[s.toneMapping];
    renderer.toneMappingExposure = s.exposure;
    scene.environmentIntensity = s.ambient * this.ambientScale;
  }

  /** 全景圖當背景（skyMode 'hdr'）；其他時候恢復原本的背景 */
  private applyBackground(s: EnvironmentSettings): void {
    const scene = this.render.scene;
    const texture = s.skyMode === 'hdr' && s.hdr ? readyPanorama(s.hdr) : null;
    const rotation = (s.hdrRotation * Math.PI) / 180;
    scene.environmentRotation.set(0, s.skyMode === 'hdr' ? rotation : 0, 0);
    if (texture && s.sky) {
      const blurred = s.hdrBlur > 0 ? this.panoramaTargets.get(texture)?.texture : null;
      scene.background = blurred ?? texture;
      scene.backgroundBlurriness = s.hdrBlur;
      scene.backgroundIntensity = s.hdrIntensity;
      scene.backgroundRotation.set(0, rotation, 0);
      this.ownBackground = true;
    } else if (this.ownBackground) {
      this.restoreBackground();
    }
  }

  private restoreBackground(): void {
    const scene = this.render.scene;
    scene.background = this.prev.background;
    scene.backgroundBlurriness = this.prev.backgroundBlurriness;
    scene.backgroundIntensity = this.prev.backgroundIntensity;
    scene.backgroundRotation.copy(this.prev.backgroundRotation);
    this.ownBackground = false;
  }

  /** 每次繪製前：漸變、天空跟著攝影機、更新天空光、場景自己的燈不發光 */
  private beforeDraw(): void {
    const now = performance.now() / 1000;
    // 引擎的時間（測試用的假時鐘也對）；沒有時用真實的時間
    const engineDt = (this.render as { frameDelta?: number }).frameDelta;
    const dt = engineDt !== undefined ? engineDt : this.lastTime ? Math.min(0.1, now - this.lastTime) : 0;
    if (this.transition) this.step(dt);
    this.lastTime = now;
    this.show();
    const s = this.current;
    // 全景圖還在載入：好了之後再套一次背景
    if (s.skyMode === 'hdr' && s.hdr && !this.ownBackground && s.sky && readyPanorama(s.hdr)) this.applyBackground(s);
    const camera = this.render.activeCameraObject;
    for (const o of [this.sky, this.gradient.mesh, this.stars.mesh]) {
      if (camera) camera.getWorldPosition(o.position);
      o.updateMatrixWorld();
    }
    this.stars.time.value = now;
    this.render.scene.environmentIntensity = s.ambient * this.ambientScale;
    this.updateEnvMap(s);
    if (s.replaceLights)
      this.render.scene.traverse((o) => {
        const l = o as THREE.Light;
        if (!l.isLight || l.userData.environment) return;
        if (
          (l as THREE.DirectionalLight).isDirectionalLight ||
          (l as THREE.HemisphereLight).isHemisphereLight ||
          (l as THREE.AmbientLight).isAmbientLight
        ) {
          // 實體的燈每幀由繪製同步寫回元件的亮度；不是實體的燈（編輯器自己加的）記下來，關掉時恢復
          if (l.intensity !== 0 || !this.dimmed.has(l)) this.dimmed.set(l, l.intensity);
          l.intensity = 0;
        }
      });
    else this.restoreLights();
  }

  /** 恢復被關掉的燈 */
  private restoreLights(): void {
    for (const [l, v] of this.dimmed) if (l.intensity === 0) l.intensity = v;
    this.dimmed.clear();
  }

  /** 天空變了就重新產生環境貼圖（物理、漸層天空最多每 0.2 秒一次；全景圖每張只產生一次） */
  private updateEnvMap(s: EnvironmentSettings): void {
    const renderer = this.render.renderer as unknown as { _initialized?: boolean };
    if (renderer._initialized === false) return;
    const scene = this.render.scene;
    if (s.skyMode === 'hdr') {
      const texture = s.hdr ? readyPanorama(s.hdr) : null;
      if (!texture) return;
      let target = this.panoramaTargets.get(texture);
      if (!target) {
        try {
          this.pmrem ??= new THREE.PMREMGenerator(this.render.renderer as never);
          target = this.pmrem.fromEquirectangular(texture) as unknown as THREE.RenderTarget;
          this.panoramaTargets.set(texture, target);
          // 背景的模糊要用環境貼圖：重新套用背景
          this.shown = null;
        } catch {
          return; // 繪製器還沒準備好：下次再試
        }
      }
      scene.environment = target.texture;
      this.envKey = '';
      return;
    }
    const key =
      s.skyMode === 'gradient'
        ? `g,${s.skyTop},${s.skyHorizon},${s.skyBottom}`
        : `p,${s.hour},${s.azimuth},${s.haze},${s.clouds}`;
    const now = performance.now();
    if (key === this.envKey || now - this.envAt < 200) {
      if (this.envTarget && key === this.envKey) scene.environment = this.envTarget.texture;
      return;
    }
    this.envKey = key;
    this.envAt = now;
    try {
      this.pmrem ??= new THREE.PMREMGenerator(this.render.renderer as never);
      // 重複用同一個繪製目標：天空每次變化（時間預覽、日夜循環）不用重新配置貼圖，
      // 環境貼圖還是同一個物件，材質不用重新編譯
      // （three 的型別定義還沒有 renderTarget 選項，r186 的程式有）
      const options = { renderTarget: this.envTarget } as never;
      const target = this.pmrem.fromScene(this.envScene, 0, 0.1, 1000, options) as unknown as THREE.RenderTarget;
      if (this.envTarget && this.envTarget !== target) this.envTarget.dispose();
      this.envTarget = target;
      scene.environment = target.texture;
    } catch {
      this.envKey = ''; // 繪製器還沒準備好：下次再試
    }
  }

  /** 關掉：恢復原本的設定 */
  dispose(): void {
    this.endTransition();
    this.offDraw();
    this.restoreLights();
    const scene = this.render.scene;
    scene.remove(this.sky, this.gradient.mesh, this.stars.mesh, this.sunLight, this.nightLight);
    followShadowLights.delete(this.sunLight);
    this.sunLight.dispose();
    this.nightLight.dispose();
    for (const m of [this.sky, this.envSky, this.gradient.mesh, this.stars.mesh]) {
      m.geometry.dispose();
      (m.material as THREE.Material).dispose();
    }
    const ours = new Set<THREE.Texture | undefined>([
      this.envTarget?.texture,
      ...[...this.panoramaTargets.values()].map((t) => t.texture),
    ]);
    if (scene.environment && ours.has(scene.environment)) scene.environment = this.prev.environment;
    this.envTarget?.dispose();
    for (const t of this.panoramaTargets.values()) t.dispose();
    this.pmrem?.dispose();
    if (this.ownBackground) this.restoreBackground();
    scene.environmentRotation.copy(this.prev.environmentRotation);
    scene.environmentIntensity = this.prev.environmentIntensity;
    if (scene.fog === this.fog) scene.fog = this.prev.fog;
    const renderer = this.render.renderer as unknown as THREE.WebGLRenderer;
    renderer.toneMapping = this.prev.toneMapping;
    renderer.toneMappingExposure = this.prev.exposure;
  }
}

const environments = new WeakMap<RenderPlugin, Environment>();

function renderOf(target: World | RenderPlugin, what: string): RenderPlugin {
  const render = 'scene' in target ? (target as RenderPlugin) : (target as World).getResource(RenderKey);
  if (!render) throw new Error(`${what}：沒有安裝 RenderPlugin`);
  return render;
}

function maybeRender(target: World | RenderPlugin): RenderPlugin | undefined {
  return 'scene' in target ? (target as RenderPlugin) : (target as World).getResource(RenderKey);
}

/** 開著的真實光影（沒有就建立） */
function open(render: RenderPlugin): Environment {
  let env = environments.get(render);
  if (env) env.closing = false;
  else {
    env = new Environment(render);
    environments.set(render, env);
  }
  return env;
}

/** 關掉（晚一點才拆：場景設定改值時是「先恢復（關掉）再套用」，馬上又開時沿用同一個天空，不重建著色器） */
function close(render: RenderPlugin): void {
  const env = environments.get(render);
  if (!env || env.closing) return;
  env.endTransition();
  env.closing = true;
  queueMicrotask(() => {
    if (!env.closing) return;
    env.dispose();
    if (environments.get(render) === env) environments.delete(render);
  });
}

/**
 * 開、關或改真實光影（每個繪製外掛一份；改設定不會重建）
 * @param target 世界（要安裝 RenderPlugin）或繪製外掛
 * @param settings 設定（沒寫的用預設值）；null 關掉、恢復原本的光線
 */
export function setEnvironment(target: World | RenderPlugin, settings: Partial<EnvironmentSettings> | null): void {
  const render = renderOf(target, 'setEnvironment');
  if (settings === null) return close(render);
  const s = environmentSettings(settings);
  open(render).set(s);
}

/**
 * 從目前的樣子慢慢變到另一組設定：數字、顏色內插，時間走最短的路（23 點到 1 點經過 0 點），
 * 天空的種類、全景圖、色調映射到一半時切換。沒開時直接打開（不漸變）；null 時直接關掉。
 * 中途再呼叫時從目前的樣子接著變，先前的 Promise 也會結束。
 * @param target 世界或繪製外掛
 * @param settings 設定（沒寫的用預設值；base 'current' 時沿用目前的值）；null 關掉
 * @param options duration：秒數（預設 0 立刻套用）；easing：曲線（預設慢進慢出）；
 *   base：沒寫的欄位 defaults 回到預設值（預設）、current 沿用目前的值
 */
export function transitionEnvironment(
  target: World | RenderPlugin,
  settings: Partial<EnvironmentSettings> | null,
  options: {
    /** 秒數（預設 0：立刻套用） */
    duration?: number;
    /** 曲線 0～1 → 0～1（預設慢進慢出） */
    easing?: (t: number) => number;
    /** 沒寫的欄位：defaults 回到預設值（預設）、current 沿用目前的值 */
    base?: 'defaults' | 'current';
  } = {},
): Promise<void> {
  const render = renderOf(target, 'transitionEnvironment');
  if (settings === null) {
    close(render);
    return Promise.resolve();
  }
  const existing = environments.get(render);
  const wasOn = existing !== undefined && !existing.closing;
  const base = options.base === 'current' && wasOn ? existing.settings : DEFAULT_ENVIRONMENT;
  const to = environmentSettings(settings, base);
  if (to.skyMode === 'hdr' && to.hdr) void loadPanorama(to.hdr).catch(() => {});
  const env = open(render);
  const duration = wasOn ? Math.max(0, options.duration ?? 0) : 0;
  return env.transitionTo(to, duration, options.easing ?? ((t) => t * t * (3 - 2 * t)));
}

/**
 * 停止真實光影的漸變（停在目前的樣子）
 * @param target 世界或繪製外掛
 */
export function stopEnvironmentTransition(target: World | RenderPlugin): void {
  const render = maybeRender(target);
  environments.get(render as RenderPlugin)?.endTransition();
}

/**
 * 現在的真實光影設定（遊戲、場景設定的；漸變中是目前的中間值；沒開時 null）
 * @param target 世界或繪製外掛
 */
export function getEnvironment(target: World | RenderPlugin): EnvironmentSettings | null {
  const render = maybeRender(target);
  const env = render ? environments.get(render) : undefined;
  return env && !env.closing ? { ...env.settings } : null;
}

/**
 * 畫面上實際用的設定（疊上後製範圍之後；沒開時 null）
 * @param target 世界或繪製外掛
 */
export function getEnvironmentView(target: World | RenderPlugin): EnvironmentSettings | null {
  const render = maybeRender(target);
  const env = render ? environments.get(render) : undefined;
  return env && !env.closing ? { ...env.current } : null;
}

/**
 * 暫時用另一組設定顯示（後製範圍、日夜循環用；不改 getEnvironment 的值）；null 回到原本的
 * @param target 世界或繪製外掛
 * @param settings 要顯示的完整設定
 */
export function setEnvironmentView(target: World | RenderPlugin, settings: EnvironmentSettings | null): void {
  const render = maybeRender(target);
  const env = render ? environments.get(render) : undefined;
  if (!env || env.closing) return;
  env.view = settings;
}

/**
 * 天空光的倍率（光照探針用：在洞穴、室內時天空光變弱，換成探針的光）
 * @param target 世界或繪製外掛
 * @param scale 0～1
 */
export function setEnvironmentAmbientScale(target: World | RenderPlugin, scale: number): void {
  const render = maybeRender(target);
  const env = render ? environments.get(render) : undefined;
  if (env) env.ambientScale = scale;
}

/**
 * 真實光影開著嗎（關掉中的不算）
 * @param target 世界或繪製外掛
 */
export function hasEnvironment(target: World | RenderPlugin): boolean {
  return getEnvironment(target) !== null;
}

// ───────── 場景的兩層：外觀預設檔（postfx src）與場景設定 environment ─────────

/** 一層的值：設定（只寫要改的）、false 關掉、undefined 沒有這一層 */
export type EnvironmentLayerValue = Partial<EnvironmentSettings> | false | undefined;
const layers = new WeakMap<
  RenderPlugin,
  { before: EnvironmentSettings | null; preset: EnvironmentLayerValue; scene: EnvironmentLayerValue }
>();

/**
 * 場景載入時疊起來的兩層：外觀預設檔的 environment（preset）在下面，場景設定 environment（scene）蓋在上面，
 * 和寫在場景檔裡的順序無關。兩層都拿掉時回到場景載入前的樣子。
 * @param target 世界或繪製外掛
 * @param layer 哪一層
 * @param value 設定、false 關掉、undefined 拿掉這一層
 */
export function setSceneEnvironmentLayer(
  target: World | RenderPlugin,
  layer: 'preset' | 'scene',
  value: EnvironmentLayerValue,
): void {
  const render = renderOf(target, 'setSceneEnvironmentLayer');
  let l = layers.get(render);
  if (!l) {
    if (value === undefined) return;
    l = { before: getEnvironment(render), preset: undefined, scene: undefined };
    layers.set(render, l);
  }
  l[layer] = value;
  if (l.preset === undefined && l.scene === undefined) {
    layers.delete(render);
    if (l.before) setEnvironment(render, l.before);
    else close(render);
    return;
  }
  if (l.scene === false || (l.scene === undefined && l.preset === false)) return close(render);
  const base = l.preset ? environmentSettings(l.preset) : DEFAULT_ENVIRONMENT;
  setEnvironment(render, l.scene ? environmentSettings(l.scene, base) : base);
}

/**
 * 場景的某一層現在的值
 * @param target 世界或繪製外掛
 * @param layer 哪一層
 */
export function getSceneEnvironmentLayer(
  target: World | RenderPlugin,
  layer: 'preset' | 'scene',
): EnvironmentLayerValue {
  const render = maybeRender(target);
  return render ? layers.get(render)?.[layer] : undefined;
}
