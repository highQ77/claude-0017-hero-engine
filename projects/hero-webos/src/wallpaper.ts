/**
 * 桌布：流動的漸層（著色器即時畫）。幾種顏色被雜訊扭曲、慢慢流動，加上暗角與細微的顆粒（避免漸層出現色階）。
 * 毛玻璃要後面有顏色、有變化才看得出來，所以桌布是彩色、會動的。換配色時顏色在一秒內慢慢過渡。
 */
import type { World } from '@engine/ecs';
import { Color } from '@engine/math';
import { MeshRenderer, create, spawn } from '@engine/render';
import { shaderFns, tsl } from '@engine/shaders';
import { shaders } from './engine';

/** 一種配色：底色（最暗的地方）與四種流動的顏色 */
interface Palette {
  base: string;
  colors: readonly [string, string, string, string];
}

/** 桌布的配色 */
export const PALETTES = {
  極光: { base: '#050816', colors: ['#0d3a8c', '#12c2b4', '#7a4dff', '#ff5ea8'] },
  夕陽: { base: '#10060f', colors: ['#5a1757', '#ff6a3d', '#ffb547', '#ff3d7f'] },
  森林: { base: '#03100c', colors: ['#0c4a3a', '#33cf86', '#c3ec6a', '#1aa9b8'] },
} as const satisfies Record<string, Palette>;
export type PaletteName = keyof typeof PALETTES;

const { clamp, float, fract, length, min, mix, screenUV, smoothstep, vec2, vec4 } = tsl;
const { fbm2, hash12 } = shaderFns;

shaders.define({
  name: 'webosWallpaper',
  base: 'unlit',
  uniforms: {
    base: new Color(PALETTES.極光.base),
    c0: new Color(PALETTES.極光.colors[0]),
    c1: new Color(PALETTES.極光.colors[1]),
    c2: new Color(PALETTES.極光.colors[2]),
    c3: new Color(PALETTES.極光.colors[3]),
    speed: 0.035,
    /** 0 深色、1 淺色（淺色時不壓暗、暗角很淡） */
    light: 0,
    /** 自訂的桌布圖片（useImage = 1 時用；圖片的寬高比 imageAspect，鋪滿畫面、多的裁掉） */
    image: null,
    useImage: 0,
    imageAspect: 1,
  },
  color: (c) => {
    const u = c.uniforms;
    const res = c.resolution;
    const aspect = res.x.div(res.y);
    const uv = screenUV;
    const p = vec2(uv.x.mul(aspect), uv.y).mul(1.1);
    const t = c.time.mul(u.speed);
    // 兩次扭曲（domain warping）：顏色像液體一樣流動
    const q = vec2(fbm2(p.add(vec2(t.mul(0.7), t.mul(-0.4))), 3), fbm2(p.add(vec2(5.2, 1.3)).sub(t.mul(0.5)), 3));
    const w = p.add(q.mul(2.4));
    const r = vec2(fbm2(w.add(vec2(1.7, 9.2)).add(t.mul(0.35)), 3), fbm2(w.add(vec2(8.3, 2.8)).sub(t.mul(0.3)), 3));
    const f = fbm2(p.add(r.mul(2.0)), 4);
    // 從暗的底色開始，一層一層疊上流動的顏色（線性色彩：數值小一點，畫面上才不會變淡）
    const band = (x: typeof f, center: number, width: number) =>
      float(1).sub(smoothstep(0, width, x.sub(center).abs()));
    let col = mix(u.base, u.c0.mul(mix(float(0.55), float(1), u.light)), smoothstep(0.38, 0.72, r.x));
    col = mix(col, u.c1, band(f, 0.56, 0.11).mul(0.75));
    col = mix(col, u.c2, band(q.x, 0.6, 0.12).mul(0.75));
    col = mix(
      col,
      u.c3,
      smoothstep(0.6, 0.76, r.y)
        .mul(band(f, 0.5, 0.2))
        .mul(0.7),
    );
    // 色帶中間最亮的地方：微微發白
    col = col.add(u.c1.add(u.c2).mul(band(f, 0.56, 0.035).mul(0.1)));
    // 暗角
    const d = length(uv.sub(0.5).mul(vec2(aspect.mul(0.75), 1)));
    col = col.mul(clamp(float(1).sub(d.mul(d).mul(mix(float(0.7), float(0.15), u.light))), 0, 1));
    // 自訂圖片：鋪滿畫面（多的裁掉；貼圖上下翻轉）
    const screenAspect = res.x.div(res.y);
    const fit = vec2(min(float(1), screenAspect.div(u.imageAspect)), min(float(1), u.imageAspect.div(screenAspect)));
    const iuv = uv.sub(0.5).mul(fit).add(0.5);
    const img = (u.image as unknown as { sample(uv: unknown): typeof col }).sample(vec2(iuv.x, iuv.y.oneMinus()));
    col = mix(col, img.rgb as typeof col, u.useImage);
    // 很淡的顆粒：打散漸層的色階（3D 畫面用較低的解析度畫，顆粒會被放大，所以要很淡）
    const grain = hash12(uv.mul(res).add(fract(c.time.mul(7.3)).mul(97)))
      .sub(0.5)
      .mul(0.006);
    return vec4(col.add(grain), 1);
  },
});

let current: PaletteName = '極光';
/** 淺色主題：底色很淡、流動的顏色調亮 */
let lightMode = false;
let material: ReturnType<typeof shaders.createMaterial> | null = null;
let fade = 0;

/** 配色的顏色（著色器的 uniform 名稱 → 顏色） */
function paletteColors(name: PaletteName, light = lightMode): Record<string, Color> {
  const p = PALETTES[name];
  const white = new Color('#ffffff');
  // 淺色：底色是第二個顏色和白色混出來的淡色，其他顏色往白色靠一些（粉彩）
  const tone = (hex: string, k: number) => (light ? new Color(hex).lerp(white, k) : new Color(hex));
  return {
    base: light ? new Color(p.colors[1]).lerp(white, 0.82) : new Color(p.base),
    c0: tone(p.colors[0], 0.55),
    c1: tone(p.colors[1], 0.3),
    c2: tone(p.colors[2], 0.3),
    c3: tone(p.colors[3], 0.3),
  };
}

/**
 * 淺色／深色：一秒內慢慢換過去
 * @param mode 淺色或深色
 */
export function setWallpaperMode(mode: 'light' | 'dark'): void {
  const light = mode === 'light';
  const changed = light !== lightMode;
  lightMode = light;
  const m = material;
  if (!m) return;
  (m.uniforms as Record<string, { value: number }>).light.value = light ? 1 : 0;
  if (changed) setPalette(null, current);
}

/**
 * 建立桌布（場景的 setup 呼叫）：攝影機前面一大片平面，用桌布的著色器畫
 * @param world ECS 世界
 * @param palette 配色
 */
export function createWallpaper(world: World, palette: PaletteName): void {
  current = palette;
  const e = spawn.mesh(world, {
    geometry: { plane: 400 },
    material: { basic: { color: PALETTES[palette].base } },
    position: [0, 0, -20],
  });
  material = shaders.createMaterial('webosWallpaper', { ...paletteColors(palette), light: lightMode ? 1 : 0 });
  const mesh = world.get(e, MeshRenderer);
  if (mesh) mesh.material = material;
}

/** 目前的配色 */
export const currentPalette = (): PaletteName => current;

/**
 * 自訂桌布圖片（null：回到流動漸層）
 * @param image 圖片（已載入）；null 取消
 */
export function setWallpaperImage(image: HTMLImageElement | ImageBitmap | null): void {
  const m = material;
  if (!m) return;
  const u = m.uniforms as Record<string, { value: unknown }>;
  if (image) {
    const tex = create.texture(image as HTMLImageElement);
    u.image.value = tex;
    u.imageAspect.value = image.width / Math.max(1, image.height);
  }
  u.useImage.value = image ? 1 : 0;
}

/**
 * 換配色：一秒內慢慢過渡到新的顏色
 * @param _world ECS 世界
 * @param palette 配色
 */
export function setPalette(_world: World | null, palette: PaletteName): void {
  current = palette;
  const m = material;
  if (!m) return;
  const uniforms = m.uniforms as Record<string, { value: Color }>;
  const to = paletteColors(palette);
  const from = Object.fromEntries(Object.keys(to).map((k) => [k, uniforms[k].value.clone()]));
  const start = performance.now();
  cancelAnimationFrame(fade);
  const step = (now: number) => {
    const k = Math.min(1, (now - start) / 1000);
    const e = k * k * (3 - 2 * k);
    for (const key of Object.keys(to)) uniforms[key].value.copy(from[key]).lerp(to[key], e);
    if (k < 1) fade = requestAnimationFrame(step);
  };
  fade = requestAnimationFrame(step);
}
