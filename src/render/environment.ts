/**
 * 真實光影（環境光影）：一個設定就有接近真實的戶外光線，地形編輯器、3D 場景編輯器、遊戲都用同一套。
 * - 物理天空（three.js 的 SkyMesh：大氣散射、太陽、雲），太陽的位置依時間（hour）與方位（azimuth）
 * - 天空光：用天空產生環境貼圖（PMREM），物體的暗面、反光是天空的顏色（取代平平的半球光）
 * - 太陽：平行光，顏色、亮度跟著高度變（傍晚偏橘、夜裡換成很暗的月光），陰影範圍跟著攝影機
 * - 大氣的霧：顏色是地平線的天空顏色；色調映射（ACES 等）與曝光
 *
 * 場景檔：
 *   <Settings><environment hour="16.5" clouds="0.3" fog="0.004"/></Settings>
 * 程式：
 *   setEnvironment(world, { hour: 16.5 });   // null 關掉
 * 開著時場景自己的平行光、半球光、環境光不發光（replaceLights: false 保留）；點光源、聚光燈照常。
 * 有安裝後製外掛時，後製用這裡的色調映射，曝光是兩邊相乘（後製的 exposure 預設 1）。
 */
import * as THREE from 'three';
import { SkyMesh } from 'three/examples/jsm/objects/SkyMesh.js';
import type { World } from '../ecs';
import { followShadowLights } from './bindings';
import { RenderKey } from './keys';
import type { RenderPlugin } from './RenderPlugin';

/** 色調映射的種類 */
export type EnvironmentToneMapping = 'aces' | 'agx' | 'neutral' | 'none';

/** 真實光影的設定（setEnvironment、場景檔的 environment） */
export interface EnvironmentSettings {
  /** 幾點（0～24；6 點日出、12 點最高、18 點日落），預設 15 */
  hour: number;
  /** 太陽路徑的方位（度，轉動整條路徑），預設 0 */
  azimuth: number;
  /** 畫天空（false：背景照舊，只用天空的光），預設 true */
  sky: boolean;
  /** 雲量（0 沒有雲～1 滿天），預設 0.35 */
  clouds: number;
  /** 空氣的混濁程度（1 很清澈～10 霧濛濛），預設 3 */
  haze: number;
  /** 太陽的亮度，預設 5 */
  sun: number;
  /** 天空光的亮度（環境貼圖），預設 1 */
  ambient: number;
  /** 大氣的霧（指數霧的濃度，0 沒有霧；顏色是地平線的天空顏色），預設 0 */
  fog: number;
  /** 曝光（天空本身很亮，所以比一般低），預設 0.5 */
  exposure: number;
  /** 色調映射，預設 'aces' */
  toneMapping: EnvironmentToneMapping;
  /** 太陽有陰影，預設 true */
  shadows: boolean;
  /** 陰影範圍（公尺，跟著攝影機），預設 120 */
  shadowArea: number;
  /** 陰影貼圖的大小（512～4096），預設 2048 */
  shadowMapSize: number;
  /** 場景自己的平行光、半球光、環境光不發光（換成太陽與天空光），預設 true */
  replaceLights: boolean;
}

/** 預設值 */
export const DEFAULT_ENVIRONMENT: Readonly<EnvironmentSettings> = Object.freeze({
  hour: 15,
  azimuth: 0,
  sky: true,
  clouds: 0.35,
  haze: 3,
  sun: 5,
  ambient: 1,
  fog: 0,
  exposure: 0.5,
  toneMapping: 'aces',
  shadows: true,
  shadowArea: 120,
  shadowMapSize: 2048,
  replaceLights: true,
});

const TONE_MAPPINGS: Record<EnvironmentToneMapping, THREE.ToneMapping> = {
  aces: THREE.ACESFilmicToneMapping,
  agx: THREE.AgXToneMapping,
  neutral: THREE.NeutralToneMapping,
  none: THREE.NoToneMapping,
};

/**
 * 檢查並補上預設值（格式錯誤時拋出錯誤，說明哪個欄位）
 * @param value 設定（場景檔的 environment，或程式給的一部分）
 */
export function environmentSettings(value: unknown): EnvironmentSettings {
  if (value === undefined || value === true) return { ...DEFAULT_ENVIRONMENT };
  if (!value || typeof value !== 'object' || Array.isArray(value))
    throw new Error('environment 要是物件，例如 { hour: 16, clouds: 0.3 }');
  const v = value as Record<string, unknown>;
  const out: EnvironmentSettings = { ...DEFAULT_ENVIRONMENT };
  const num = (k: keyof EnvironmentSettings, lo: number, hi: number) => {
    const x = v[k];
    if (x === undefined) return;
    if (typeof x !== 'number' || !Number.isFinite(x) || x < lo || x > hi)
      throw new Error(`environment 的 ${k} 要是 ${lo}～${hi} 的數字，收到 ${JSON.stringify(x)}`);
    (out as unknown as Record<string, unknown>)[k] = x;
  };
  const bool = (k: keyof EnvironmentSettings) => {
    const x = v[k];
    if (x === undefined) return;
    if (typeof x !== 'boolean') throw new Error(`environment 的 ${k} 要是 true 或 false`);
    (out as unknown as Record<string, unknown>)[k] = x;
  };
  for (const k of Object.keys(v)) if (!(k in DEFAULT_ENVIRONMENT)) throw new Error(`environment 不認識的欄位「${k}」`);
  num('hour', 0, 24);
  num('azimuth', -360, 360);
  num('clouds', 0, 1);
  num('haze', 1, 20);
  num('sun', 0, 50);
  num('ambient', 0, 10);
  num('fog', 0, 1);
  num('exposure', 0, 10);
  num('shadowArea', 1, 10000);
  num('shadowMapSize', 256, 8192);
  bool('sky');
  bool('shadows');
  bool('replaceLights');
  if (v.toneMapping !== undefined) {
    if (typeof v.toneMapping !== 'string' || !(v.toneMapping in TONE_MAPPINGS))
      throw new Error(`environment 的 toneMapping 要是 ${Object.keys(TONE_MAPPINGS).join('、')}`);
    out.toneMapping = v.toneMapping as EnvironmentToneMapping;
  }
  return out;
}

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

/** 一個繪製外掛上的真實光影（setEnvironment 建立） */
class Environment {
  settings: EnvironmentSettings = { ...DEFAULT_ENVIRONMENT };
  /** 關掉了、等一下拆掉 */
  closing = false;
  private readonly sky = new SkyMesh();
  private readonly envSky = new SkyMesh();
  private readonly envScene = new THREE.Scene();
  private readonly sunLight = new THREE.DirectionalLight(0xffffff, 3);
  private pmrem: THREE.PMREMGenerator | null = null;
  private envTarget: THREE.RenderTarget | null = null;
  private envKey = '';
  private envAt = 0;
  private readonly prev: {
    environment: THREE.Texture | null;
    environmentIntensity: number;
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
      fog: scene.fog,
      toneMapping: renderer.toneMapping,
      exposure: renderer.toneMappingExposure,
    };
    for (const s of [this.sky, this.envSky]) {
      s.frustumCulled = false;
      s.scale.setScalar(100);
      s.renderOrder = -1000;
      s.name = 'environment-sky';
    }
    this.envSky.cloudSpeed.value = 0;
    // 環境貼圖不放太陽圓盤：它亮到上萬倍，模糊後整個天空光都會過亮（太陽的光由平行光負責）
    this.envSky.showSunDisc.value = 0;
    this.envScene.add(this.envSky);
    this.sunLight.name = 'environment-sun';
    this.sunLight.userData.environment = true;
    // 和引擎的平行光一樣：照射方向是燈的 -z（target 是子物件），位置、方向寫在矩陣裡（陰影跟著攝影機時只改位置）
    this.sunLight.matrixAutoUpdate = false;
    this.sunLight.add(this.sunLight.target);
    this.sunLight.target.position.set(0, 0, -1);
    this.sunLight.target.updateMatrix();
    scene.add(this.sky, this.sunLight);
    this.offDraw = render.onBeforeDraw(() => this.beforeDraw());
  }

  /** 套用設定 */
  set(s: EnvironmentSettings): void {
    this.settings = s;
    const { direction, elevation } = sunDirection(s.hour, s.azimuth);
    for (const sky of [this.sky, this.envSky]) {
      sky.sunPosition.value.copy(direction);
      sky.turbidity.value = s.haze;
      sky.rayleigh.value = elevation < 5 ? 2 : 1;
      sky.cloudCoverage.value = s.clouds;
      sky.cloudDensity.value = 0.5;
    }
    this.sky.visible = s.sky;
    // 太陽：地平線下時換成從反方向來的月光
    const light = sunLight(elevation);
    const dir = elevation < -2 ? new THREE.Vector3(-direction.x, Math.abs(direction.y) + 0.3, -direction.z) : direction;
    const pos = dir.clone().normalize().multiplyScalar(50);
    this.sunLight.matrix.lookAt(
      pos,
      new THREE.Vector3(),
      Math.abs(dir.y) > 0.99 ? new THREE.Vector3(0, 0, 1) : new THREE.Vector3(0, 1, 0),
    );
    this.sunLight.matrix.setPosition(pos);
    this.sunLight.matrixWorldNeedsUpdate = true;
    this.sunLight.color.copy(light.color);
    this.sunLight.intensity = s.sun * light.strength;
    this.sunLight.castShadow = s.shadows;
    if (s.shadows) {
      followShadowLights.add(this.sunLight);
      this.sunLight.userData.shadowArea = s.shadowArea;
      const shadow = this.sunLight.shadow;
      if (shadow.mapSize.x !== s.shadowMapSize) {
        shadow.mapSize.set(s.shadowMapSize, s.shadowMapSize);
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
      this.fog.color.copy(horizonColor(elevation, s.haze));
      this.fog.density = s.fog;
      scene.fog = this.fog;
    } else if (scene.fog === this.fog) scene.fog = this.prev.fog;
    const renderer = this.render.renderer as unknown as THREE.WebGLRenderer;
    renderer.toneMapping = TONE_MAPPINGS[s.toneMapping];
    renderer.toneMappingExposure = s.exposure;
    scene.environmentIntensity = s.ambient;
  }

  /** 每次繪製前：天空跟著攝影機、更新天空光、場景自己的燈不發光 */
  private beforeDraw(): void {
    const camera = this.render.activeCameraObject;
    if (camera) camera.getWorldPosition(this.sky.position);
    this.sky.updateMatrixWorld();
    this.updateEnvMap();
    if (this.settings.replaceLights)
      this.render.scene.traverse((o) => {
        const l = o as THREE.Light;
        if (!l.isLight || l === this.sunLight) return;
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

  /** 天空變了就重新產生環境貼圖（最多每 0.2 秒一次） */
  private updateEnvMap(): void {
    const s = this.settings;
    const key = `${s.hour},${s.azimuth},${s.haze},${s.clouds}`;
    const now = performance.now();
    if (key === this.envKey || now - this.envAt < 200) return;
    const renderer = this.render.renderer as unknown as { _initialized?: boolean };
    if (renderer._initialized === false) return;
    this.envKey = key;
    this.envAt = now;
    try {
      this.pmrem ??= new THREE.PMREMGenerator(this.render.renderer as never);
      const target = this.pmrem.fromScene(this.envScene, 0, 0.1, 1000);
      this.envTarget?.dispose();
      this.envTarget = target as unknown as THREE.RenderTarget;
      this.render.scene.environment = target.texture;
    } catch {
      this.envKey = ''; // 繪製器還沒準備好：下次再試
    }
  }

  /** 關掉：恢復原本的設定 */
  dispose(): void {
    this.offDraw();
    this.restoreLights();
    const scene = this.render.scene;
    scene.remove(this.sky, this.sunLight);
    followShadowLights.delete(this.sunLight);
    this.sunLight.dispose();
    this.sky.geometry.dispose();
    (this.sky.material as THREE.Material).dispose();
    this.envSky.geometry.dispose();
    (this.envSky.material as THREE.Material).dispose();
    if (scene.environment === this.envTarget?.texture) scene.environment = this.prev.environment;
    this.envTarget?.dispose();
    this.pmrem?.dispose();
    scene.environmentIntensity = this.prev.environmentIntensity;
    if (scene.fog === this.fog) scene.fog = this.prev.fog;
    const renderer = this.render.renderer as unknown as THREE.WebGLRenderer;
    renderer.toneMapping = this.prev.toneMapping;
    renderer.toneMappingExposure = this.prev.exposure;
  }
}

const environments = new WeakMap<RenderPlugin, Environment>();

/**
 * 開、關或改真實光影（每個繪製外掛一份；改設定不會重建）
 * @param target 世界（要安裝 RenderPlugin）或繪製外掛
 * @param settings 設定（沒寫的用預設值）；null 關掉、恢復原本的光線
 */
export function setEnvironment(target: World | RenderPlugin, settings: Partial<EnvironmentSettings> | null): void {
  const render = 'scene' in target ? (target as RenderPlugin) : (target as World).getResource(RenderKey);
  if (!render) throw new Error('setEnvironment：沒有安裝 RenderPlugin');
  let env = environments.get(render);
  if (settings === null) {
    if (!env || env.closing) return;
    // 晚一點才拆掉：場景設定改值時是「先恢復（關掉）再套用」，馬上又開時沿用同一個天空（不重建著色器）
    env.closing = true;
    const closing = env;
    queueMicrotask(() => {
      if (!closing.closing) return;
      closing.dispose();
      if (environments.get(render) === closing) environments.delete(render);
    });
    return;
  }
  const s = environmentSettings(settings);
  if (env) env.closing = false;
  else {
    env = new Environment(render);
    environments.set(render, env);
  }
  env.set(s);
}

/**
 * 現在的真實光影設定（沒開時 null）
 * @param target 世界或繪製外掛
 */
export function getEnvironment(target: World | RenderPlugin): EnvironmentSettings | null {
  const render = 'scene' in target ? (target as RenderPlugin) : (target as World).getResource(RenderKey);
  const env = render ? environments.get(render) : undefined;
  return env && !env.closing ? { ...env.settings } : null;
}
