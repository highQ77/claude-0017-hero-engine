/**
 * 尋路格子（場景設定 navGrid）的編輯：畫格子、從碰撞體產生。都是純資料運算，回傳新的場景檔寫法。
 */
import type * as THREE from 'three';
import { NavGrid, decodeWalkable, encodeWalkable, navGridFromFile, navGridToFile, type NavGridFile } from '../../ai';

/** 新的尋路格子：預設 20 × 20 公尺、格子 0.5 */
export function newNavGrid(): NavGridFile {
  return { min: [-10, -10], max: [10, 10], cellSize: 0.5 };
}

/** 格數資訊（面板顯示用） */
export function navGridStats(file: NavGridFile): { cols: number; rows: number; blocked: number } {
  const g = navGridFromFile(file);
  let blocked = 0;
  for (const v of g.walkable) if (v === 0) blocked++;
  return { cols: g.cols, rows: g.rows, blocked };
}

/** 把格子設成擋住（walkable false）或可走 */
export function paintCells(file: NavGridFile, cells: readonly [number, number][], walkable: boolean): NavGridFile {
  const g = navGridFromFile(file);
  for (const [c, r] of cells) g.setWalkable(c, r, walkable);
  return withWalkable(file, g.walkable);
}

/** 全部改成可走 */
export function clearCells(file: NavGridFile): NavGridFile {
  const { walkable: _, ...rest } = file;
  return rest;
}

/**
 * 改範圍或格子大小：保留原本擋住的位置（依格子中心換算），超出新範圍的丟掉。
 */
export function resizeNavGrid(file: NavGridFile, patch: Partial<NavGridFile>): NavGridFile {
  const old = navGridFromFile(file);
  const next = { ...file, ...patch };
  const g = new NavGrid({
    min: { x: next.min[0], z: next.min[1] },
    max: { x: next.max[0], z: next.max[1] },
    cellSize: next.cellSize,
    y: next.y,
  });
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.cols; c++) {
      // 只搬原本範圍裡擋住的格子（新加的範圍是可走的）
      const cell = old.cellOf(g.cellCenter(c, r));
      if (cell && old.walkable[cell.row * old.cols + cell.col] === 0) g.setWalkable(c, r, false);
    }
  const { walkable: _, ...rest } = next;
  return withWalkable(rest, g.walkable);
}

/** 從碰撞體產生的設定 */
export interface BakeBoxesOptions {
  /** 角色的高度（預設 1.8）：地面往上這麼高以內的碰撞體算擋住 */
  height?: number;
  /** 碰撞體往外加多少（預設半格） */
  margin?: number;
  /** 地面的高度（例如地形；NaN 表示那裡沒有地形，用格子的高度） */
  groundAt?: (x: number, z: number) => number;
  /** 地形比這個陡（度）的地方擋住（預設 35；有 groundAt 時才算） */
  maxSlope?: number;
}

/**
 * 從碰撞體產生：格子中心落在碰撞體範圍內（往外加 margin，預設半格），
 * 而且碰撞體高於地面 0.1、低於 height（預設 1.8，角色的高度）的，就是擋住的。
 * 地板（頂端不高於地面 + 0.1）不算。地面是格子的高度；有地形時是地形的高度，地形太陡的地方也擋住。
 */
export function bakeFromBoxes(
  file: NavGridFile,
  boxes: readonly THREE.Box3[],
  options: BakeBoxesOptions = {},
): NavGridFile {
  const g = navGridFromFile(clearCells(file));
  const height = options.height ?? 1.8;
  const margin = options.margin ?? g.cellSize / 2;
  const maxSlope = options.maxSlope ?? 35;
  const groundAt = options.groundAt;
  const e = g.cellSize / 2;
  for (let r = 0; r < g.rows; r++)
    for (let c = 0; c < g.cols; c++) {
      const p = g.cellCenter(c, r);
      const h = groundAt?.(p.x, p.z) ?? Number.NaN;
      const ground = Number.isFinite(h) ? h : g.y;
      const hit = boxes.some(
        (b) =>
          b.max.y > ground + 0.1 &&
          b.min.y < ground + height &&
          p.x >= b.min.x - margin &&
          p.x <= b.max.x + margin &&
          p.z >= b.min.z - margin &&
          p.z <= b.max.z + margin,
      );
      let steep = false;
      if (groundAt && Number.isFinite(h)) {
        const gx = (groundAt(p.x + e, p.z) - groundAt(p.x - e, p.z)) / (2 * e);
        const gz = (groundAt(p.x, p.z + e) - groundAt(p.x, p.z - e)) / (2 * e);
        // 地形的邊上（旁邊沒有高度）不算
        if (Number.isFinite(gx) && Number.isFinite(gz))
          steep = (Math.atan(Math.hypot(gx, gz)) * 180) / Math.PI > maxSlope;
      }
      if (hit || steep) g.setWalkable(c, r, false);
    }
  return withWalkable(file, g.walkable);
}

/** 換掉可走資料（全部可走時省略 walkable） */
function withWalkable(file: NavGridFile, walkable: Uint8Array): NavGridFile {
  const { walkable: _, ...rest } = file;
  return walkable.some((v) => v === 0) ? { ...rest, walkable: encodeWalkable(walkable) } : rest;
}

export { decodeWalkable, navGridToFile };
