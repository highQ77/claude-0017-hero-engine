/**
 * 畫面的光影與環境：
 * - 天空與太陽：場景設定的 environment（public/scenes/main.xml；HDR 全景圖當背景與環境貼圖，
 *   太陽的陰影跟著攝影機），引擎處理，這裡沒有程式
 * - 柏油、草地的貼圖：public/textures/asphalt.png、grass.png（賽道的生成設定 style 裡指定）
 * - 遠山：一圈低多邊形的山，被霧淡化，畫面有景深
 */
import { Color } from '@engine/math';

/** 網格資料（和幾何描述 { vertices, colors } 一樣） */
interface MeshData {
  vertices: number[];
  colors: number[];
}

/** 固定種子的亂數（遠山每次都一樣） */
function random(seed: number): () => number {
  let s = seed;
  return () => {
    s = (s * 16807) % 2147483647;
    return s / 2147483647;
  };
}

/** 一圈低多邊形的遠山（中心在賽道附近），偏藍灰、被霧淡化 */
export function mountainMesh(cx: number, cz: number): MeshData {
  const rand = random(23);
  const vertices: number[] = [];
  const colors: number[] = [];
  const base = new Color('#5f7486');
  const snow = new Color('#dfe8ef');
  for (let i = 0; i < 46; i++) {
    const a = (i / 46) * Math.PI * 2 + rand() * 0.08;
    const dist = 300 + rand() * 90;
    const x = cx + Math.cos(a) * dist;
    const z = cz + Math.sin(a) * dist;
    const h = 35 + rand() * 75;
    const r = 55 + rand() * 50;
    const sides = 6;
    const top = [x + (rand() - 0.5) * 20, h, z + (rand() - 0.5) * 20];
    for (let k = 0; k < sides; k++) {
      const a0 = (k / sides) * Math.PI * 2;
      const a1 = ((k + 1) / sides) * Math.PI * 2;
      const b0 = [x + Math.cos(a0) * r, -2, z + Math.sin(a0) * r];
      const b1 = [x + Math.cos(a1) * r, -2, z + Math.sin(a1) * r];
      vertices.push(...b0, ...top, ...b1);
      // 山頂偏白（積雪），山腳是基本色；每個面深淺不同，打光後更有立體感
      const shade = 0.85 + rand() * 0.3;
      const peak = h > 80 ? snow : base;
      for (const c of [base, peak, base]) colors.push(c.r * shade, c.g * shade, c.b * shade);
    }
  }
  return { vertices, colors };
}
