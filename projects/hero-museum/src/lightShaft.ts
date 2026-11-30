/**
 * 天窗灑下來的光柱（體積光）；打到地面時還有地面的亮區。
 *
 * 真的體積光（計算光線在空氣裡的散射）很耗效能，這裡用遊戲常用的做法：
 * - 光柱：幾片疊加發光的半透明面，永遠轉向攝影機（繞著垂直軸），所以從哪個角度看都像有體積的光柱。
 *   貼圖中間亮、兩邊柔和淡出（像光穿過的空氣越厚越亮），上亮下淡，裡面有幾道明暗不一的光束；
 *   貼圖慢慢橫向流動，光束會輕輕晃動。
 */
import type { Entity, World } from '@engine/ecs';
import { Vector3 } from '@engine/math';
import { type Texture, create, spawn } from '@engine/render';
import { Transform } from '@engine/scene';

/** 光柱的貼圖：橫向是光柱的寬度（中間亮、兩邊淡出＋幾道光束），縱向上亮下淡 */
function shaftTexture(seed: number): Texture {
  const w = 256;
  const h = 512;
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const g = c.getContext('2d')!;
  const img = g.createImageData(w, h);
  let s = seed;
  const rand = () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
  // 光束：橫向幾道寬窄、亮度不一的條紋（亂數產生）
  const beams = Array.from({ length: 11 }, () => ({
    x: 0.2 + rand() * 0.6,
    w: 0.015 + rand() * 0.05,
    a: 0.4 + rand() * 0.6,
  }));
  for (let x = 0; x < w; x++) {
    const u = x / (w - 1);
    // 中間亮、兩邊柔和淡出（像穿過的空氣厚度）
    const body = Math.exp(-(((u - 0.5) / 0.22) ** 2));
    let rays = 0;
    for (const b of beams) rays += b.a * Math.exp(-(((u - b.x) / b.w) ** 2));
    // 光束之間比較暗：一道一道的光看得出來
    const across = body * (0.3 + 0.7 * Math.min(1, rays));
    for (let y = 0; y < h; y++) {
      const v = y / (h - 1); // 0 是上面
      // 上面最亮，往下慢慢淡掉；最上面一小段淡入（接到天窗不會有硬邊）
      const along = (1 - v) ** 1.3 * Math.min(1, v / 0.04) + 0.06 * (1 - v);
      const a = Math.min(1, across * along);
      const i = (y * w + x) * 4;
      img.data[i] = img.data[i + 1] = img.data[i + 2] = 255;
      img.data[i + 3] = Math.round(a * 255);
    }
  }
  g.putImageData(img, 0, 0);
  // 橫向重複（流動時接得起來），縱向不重複
  return create.texture(c, { wrap: 'repeat' });
}

/** 上窄下寬的面（光柱往下稍微散開）：中心在垂直軸上，y 從 bottom 到 top */
function taperedQuad(topWidth: number, bottomWidth: number, bottom: number, top: number) {
  const t = topWidth / 2;
  const b = bottomWidth / 2;
  return {
    vertices: [-b, bottom, 0, b, bottom, 0, t, top, 0, -b, bottom, 0, t, top, 0, -t, top, 0],
    uvs: [0, 0, 1, 0, 1, 1, 0, 0, 1, 1, 0, 1],
  };
}

interface ShaftLayer {
  entity: Entity;
  texture: Texture;
  /** 貼圖流動速度（每秒） */
  drift: number;
}

export class LightShaft {
  private readonly layers: ShaftLayer[] = [];

  /**
   * @param top 天窗的高度
   * @param radius 天窗的半徑（光柱上面的寬度的一半）
   * @param bottom 光柱下端的高度（往下淡出到這裡）
   */
  constructor(
    private readonly world: World,
    top: number,
    radius: number,
    bottom = 0,
  ) {
    // 往下散開的程度和光柱長度成比例（從天窗打到地面時下端寬 1.35 倍）
    const spread = 1 + 0.35 * ((top - bottom) / top);
    // 三層：寬度、亮度、光束的位置不同，疊起來比較有層次
    const specs = [
      { seed: 3, width: 1, opacity: 0.2, drift: 0.006 },
      { seed: 11, width: 0.8, opacity: 0.2, drift: -0.009 },
      { seed: 29, width: 0.58, opacity: 0.2, drift: 0.013 },
    ];
    for (const sp of specs) {
      const texture = shaftTexture(sp.seed);
      const entity = spawn.mesh(world, {
        geometry: create.geometry(taperedQuad(radius * 2 * sp.width, radius * 2 * spread * sp.width, bottom, top)),
        material: {
          basic: {
            color: '#fff1d6',
            map: texture,
            transparent: true,
            opacity: sp.opacity,
            blending: 'additive',
            depthWrite: false,
            side: 'double',
            fog: false,
          },
        },
        renderOrder: 5,
      });
      this.layers.push({ entity, texture, drift: sp.drift });
    }
    // 地面的亮區：光柱打到地面時才有（停在半空中時，地上的亮圈看起來接不起來）
    if (bottom < 0.5) this.spawnPool(radius);
  }

  /** 光打到中庭地面的亮區：中間亮、邊緣柔和淡出的圓（疊加發光） */
  private spawnPool(radius: number): void {
    const size = 256;
    const c = document.createElement('canvas');
    c.width = c.height = size;
    const g = c.getContext('2d')!;
    const grad = g.createRadialGradient(size / 2, size / 2, 0, size / 2, size / 2, size / 2);
    grad.addColorStop(0, 'rgba(255,255,255,1)');
    grad.addColorStop(0.55, 'rgba(255,255,255,0.55)');
    grad.addColorStop(1, 'rgba(255,255,255,0)');
    g.fillStyle = grad;
    g.fillRect(0, 0, size, size);
    spawn.mesh(this.world, {
      geometry: { plane: radius * 2.6 },
      material: {
        basic: {
          color: '#fff0d4',
          map: create.texture(c),
          transparent: true,
          opacity: 0.5,
          blending: 'additive',
          depthWrite: false,
        },
      },
      rotation: [-Math.PI / 2, 0, 0],
      position: [0, 0.02, 0],
      renderOrder: 4,
    });
  }

  /**
   * 每幀：光柱轉向攝影機（繞垂直軸）、貼圖慢慢流動
   * @param camX 攝影機的位置
   */
  update(camX: number, camZ: number, dt: number): void {
    const facing = Math.atan2(camX, camZ);
    for (const l of this.layers) {
      const t = this.world.get(l.entity, Transform);
      t?.rotation.setFromAxisAngle(UP, facing);
      l.texture.offset.x = (l.texture.offset.x + l.drift * dt) % 1;
    }
  }
}

const UP = new Vector3(0, 1, 0);
