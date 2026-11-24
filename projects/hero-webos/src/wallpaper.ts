/**
 * 3D 桌布：幾顆發光的光球在後面慢慢飄動（後製的泛光做出柔和的光暈）。
 * 毛玻璃要後面有顏色、有變化才看得出來，所以桌布是彩色、會動的。
 */
import { define, type Entity, type World } from '@engine/ecs';
import { Transform } from '@engine/scene';
import { MeshRenderer, spawn } from '@engine/render';
import { ecs } from './engine';

/** 桌布的配色 */
export const PALETTES = {
  極光: ['#3dd6c6', '#5b7cff', '#a66bff', '#ff6bcb', '#2fa8ff', '#7affc6', '#c38bff'],
  夕陽: ['#ff7a45', '#ff4f8b', '#ffb547', '#c04dff', '#ff9a6b', '#ffd36b', '#ff5f6d'],
  森林: ['#3dd68c', '#9be07a', '#1fb5a0', '#ffd166', '#6be0b8', '#c6f06b', '#2f9e6b'],
} as const;
export type PaletteName = keyof typeof PALETTES;

/** 光球：原本的位置、飄動的速度與幅度（同一顆光球的光暈層用一樣的數值，一起移動） */
const Orb = define.component('Orb', () => ({
  x: 0,
  y: 0,
  z: 0,
  speed: 0.2,
  amp: 1,
  phase: 0,
  size: 1,
  index: 0,
  layer: 0,
}));

/** 光球的層（目前只有本體；光暈由後製的泛光做，門檻 0：每種顏色都一樣發光） */
const HALO = [{ scale: 1, opacity: 1 }] as const;

/** 某一層的材質 */
function orbMaterial(color: string, layer: number) {
  const { opacity } = HALO[layer];
  return layer === 0
    ? { basic: { color: dim(color) } }
    : { basic: { color: dim(color), transparent: true, opacity, depthWrite: false } };
}

ecs.each('wallpaper-orbs', [Transform, Orb], (_e, t, o, time) => {
  const a = time.elapsed * o.speed + o.phase;
  t.position.set(o.x + Math.cos(a) * o.amp, o.y + Math.sin(a * 1.3) * o.amp * 0.6, o.z);
  t.scale.setScalar(o.size * (1 + Math.sin(a * 0.7) * 0.08));
});

const orbs: Entity[] = [];

/** 光球的顏色調暗一點（太亮的話光暈會讓顏色都變白） */
function dim(hex: string, k = 0.5): string {
  const n = Number.parseInt(hex.slice(1), 16);
  const c = (shift: number) => Math.round(((n >> shift) & 255) * k);
  return `#${((c(16) << 16) | (c(8) << 8) | c(0)).toString(16).padStart(6, '0')}`;
}
let current: PaletteName = '極光';

/**
 * 建立桌布的光球
 * @param world ECS 世界
 * @param palette 配色
 */
export function createWallpaper(world: World, palette: PaletteName): void {
  orbs.length = 0;
  current = palette;
  const colors = PALETTES[palette];
  // 固定的位置（看起來均勻散開），大小、速度有點變化
  const layout = [
    [-7.5, 3.2, -4, 2.6],
    [6.8, 3.8, -6, 3.2],
    [-2.5, -3.6, -3, 2.2],
    [8.5, -3.0, -5, 2.4],
    [0.5, 1.5, -8, 3.6],
    [-9.5, -2.5, -7, 2.8],
    [3.2, -0.8, -2, 1.4],
  ] as const;
  layout.forEach(([x, y, z, size], i) => {
    HALO.forEach((h, layer) => {
      const e = spawn.mesh(world, {
        geometry: { sphere: [1, 64, 32] },
        material: orbMaterial(colors[i % colors.length], layer),
        position: [x, y, z],
      });
      world.add(e, Orb, {
        x,
        y,
        z,
        size: size * h.scale,
        index: i,
        layer,
        speed: 0.12 + (i % 3) * 0.05,
        amp: 0.8 + (i % 4) * 0.35,
        phase: i * 1.7,
      });
      orbs.push(e);
    });
  });
}

/** 目前的配色 */
export const currentPalette = (): PaletteName => current;

/**
 * 換配色
 * @param world ECS 世界
 * @param palette 配色
 */
export function setPalette(world: World, palette: PaletteName): void {
  current = palette;
  const colors = PALETTES[palette];
  for (const e of orbs) {
    const o = world.get(e, Orb);
    const mesh = world.get(e, MeshRenderer);
    if (o && mesh) mesh.material = orbMaterial(colors[o.index % colors.length], o.layer);
  }
}
