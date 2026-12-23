/**
 * 地城生成器（dungeon）：格子上的房間、走廊、洞穴。
 *
 *   1. 房間：隨機放矩形房間（不重疊），或 BSP 切割
 *   2. 連通：房間中心的最小生成樹（保證每間都走得到）＋加回一部分邊（繞圈的路）
 *   3. 起點、終點：房間圖上距離最遠的兩間；終點是頭目房，只留一個入口，可以上鎖（鑰匙放在死路盡頭的寶物房）
 *   4. 走廊：L 形，寬度可以設定；可選洞穴（細胞自動機長出不規則的洞，接到走廊或房間）
 *   5. 擺放：燈、怪物、寶箱、鑰匙、起點、出口
 *   6. 尋路：格子直接變成 NavGrid（場景設定 navGrid）
 *
 * 座標：格子 (col, row) 的中心在 x = (col + 0.5) × cell − 寬 / 2、z = (row + 0.5) × cell − 高 / 2（地城的中心在原點）。
 */
import type { Random } from '../math/Random';
import { encodeWalkable } from '../ai/sceneSettings';
import type { SceneFileEntity } from '../scene/SceneFile';
import { type Draw2DOptions, type GeneratorDef, type ProcgenIssue, forkRandom } from './generator';
import { MeshBuilder, type RGB } from './meshBuilder';
import type { ParamSpec, ParamValues } from './params';
import { materialSpec, styleMaterial } from './params';

/** 格子的種類 */
export const DungeonCell = {
  /** 實心（牆） */
  solid: 0,
  /** 房間地板 */
  room: 1,
  /** 走廊 */
  corridor: 2,
  /** 洞穴 */
  cave: 3,
} as const;

/** 房間的角色 */
export type RoomRole = 'start' | 'boss' | 'treasure' | 'shop' | 'normal';

/** 一間房 */
export interface DungeonRoom {
  /** 編號（pins 的鍵是 room:<編號>） */
  id: number;
  /** 左上角的格子 */
  x: number;
  /** 左上角的格子 */
  y: number;
  /** 寬（格） */
  w: number;
  /** 高（格） */
  h: number;
  /** 角色 */
  role: RoomRole;
  /** 離起點幾間房 */
  depth: number;
}

/** 門 */
export interface DungeonDoor {
  /** 中心的格子座標（可以是 .5：寬走廊的門在兩格中間） */
  col: number;
  /** 中心的格子座標 */
  row: number;
  /** 門的寬度（格） */
  span: number;
  /** z：門在房間的上下邊（門板沿 x 軸，人沿 z 方向通過）；x：在左右邊（門板沿 z 軸） */
  axis: 'x' | 'z';
  /** 通往哪間房 */
  room: number;
  /** 上鎖（頭目房的門） */
  locked: boolean;
}

/** 擺放的東西 */
export interface DungeonItem {
  /** 種類 */
  kind: 'start' | 'exit' | 'light' | 'enemy' | 'chest' | 'key';
  /** 世界座標 x */
  x: number;
  /** 世界座標 z */
  z: number;
  /** 在哪間房（-1：不在房間裡） */
  room: number;
}

/** 地城的配置 */
export interface DungeonLayout {
  /** 格子數（寬） */
  cols: number;
  /** 格子數（高） */
  rows: number;
  /** 一格幾公尺 */
  cell: number;
  /** 每格的種類（DungeonCell） */
  cells: Uint8Array;
  /** 每格屬於哪間房（-1：不是房間） */
  roomOf: Int16Array;
  /** 房間 */
  rooms: DungeonRoom[];
  /** 房間之間的連線 [a, b] */
  edges: [number, number][];
  /** 門 */
  doors: DungeonDoor[];
  /** 擺放的東西 */
  items: DungeonItem[];
  /** 起點房、頭目房 */
  start: number;
  /** 頭目房（終點） */
  boss: number;
}

const DUNGEON_PARAMS: ParamSpec[] = [
  { key: 'cols', label: '寬（格）', kind: 'int', default: 64, min: 16, max: 256, group: '大小' },
  { key: 'rows', label: '高（格）', kind: 'int', default: 64, min: 16, max: 256, group: '大小' },
  { key: 'cell', label: '一格（公尺）', kind: 'number', default: 2, min: 0.5, max: 8, step: 0.1, group: '大小' },
  { key: 'ceiling', label: '牆高', kind: 'number', default: 3.5, min: 1, max: 12, step: 0.1, group: '大小' },
  {
    key: 'method',
    label: '房間的放法',
    kind: 'choice',
    default: 'scatter',
    options: [
      ['scatter', '隨機散佈'],
      ['bsp', 'BSP 切割（比較整齊）'],
    ],
    group: '房間',
  },
  { key: 'rooms', label: '房間數', kind: 'int', default: 14, min: 2, max: 80, group: '房間' },
  { key: 'roomMin', label: '房間最小（格）', kind: 'int', default: 4, min: 2, max: 30, group: '房間' },
  { key: 'roomMax', label: '房間最大（格）', kind: 'int', default: 10, min: 3, max: 40, group: '房間' },
  { key: 'corridor', label: '走廊寬（格）', kind: 'int', default: 1, min: 1, max: 4, group: '走廊' },
  {
    key: 'loops',
    label: '繞圈的路',
    kind: 'number',
    default: 0.15,
    min: 0,
    max: 1,
    step: 0.01,
    group: '走廊',
    hint: '0：樹狀（只有一條路），1：很多繞圈的路',
  },
  {
    key: 'caves',
    label: '洞穴',
    kind: 'number',
    default: 0,
    min: 0,
    max: 1,
    step: 0.01,
    group: '走廊',
    hint: '細胞自動機長出的不規則洞穴',
  },
  { key: 'doors', label: '門的機率', kind: 'number', default: 0.6, min: 0, max: 1, step: 0.01, group: '擺放' },
  { key: 'lockBoss', label: '頭目房上鎖（要鑰匙）', kind: 'bool', default: true, group: '擺放' },
  { key: 'lights', label: '燈', kind: 'bool', default: true, group: '擺放' },
  { key: 'enemies', label: '怪物密度', kind: 'number', default: 0.4, min: 0, max: 2, step: 0.05, group: '擺放' },
  { key: 'colliders', label: '牆的碰撞體', kind: 'bool', default: true, group: '擺放' },
  { key: 'navGrid', label: '尋路格子（場景設定）', kind: 'bool', default: true, group: '擺放' },
];

const DUNGEON_STYLE: ParamSpec[] = [
  { key: 'floorColor', label: '地板', kind: 'color', default: '#6d655d', group: '外觀' },
  { key: 'wallColor', label: '牆', kind: 'color', default: '#8a7d70', group: '外觀' },
  { key: 'topColor', label: '牆頂', kind: 'color', default: '#3b3631', group: '外觀' },
  { key: 'doorColor', label: '門', kind: 'color', default: '#6b4a2e', group: '外觀' },
  { key: 'lightColor', label: '燈光', kind: 'color', default: '#ffb36b', group: '外觀' },
  { key: 'floorTexture', label: '地板貼圖', kind: 'text', default: '', group: '外觀', hint: '每格重複一次' },
  { key: 'wallTexture', label: '牆貼圖', kind: 'text', default: '', group: '外觀' },
  materialSpec('floorMaterial', '地板', '每格貼一次貼圖；每種房間的明暗在頂點顏色裡，要保留就打開材質檔的「頂點顏色」'),
  materialSpec('wallMaterial', '牆', '每格寬貼一次貼圖'),
  materialSpec('topMaterial', '牆頂'),
  materialSpec('doorMaterial', '門', '每一面貼一次貼圖；上鎖的門維持金色'),
  {
    key: 'floorPrefab',
    label: '地板（預製物件）',
    kind: 'prefab',
    default: '',
    group: '磚塊組',
    hint: '每格放一個（1 × 1 公尺的模型會依格子大小縮放）；省略時用內建的網格',
  },
  {
    key: 'wallPrefab',
    label: '牆（預製物件）',
    kind: 'prefab',
    default: '',
    group: '磚塊組',
    hint: '每段牆放一個，正面朝 +Z（朝向地板）',
  },
  { key: 'doorPrefab', label: '門（預製物件）', kind: 'prefab', default: '', group: '磚塊組' },
  { key: 'lightPrefab', label: '燈（預製物件）', kind: 'prefab', default: '', group: '磚塊組' },
  { key: 'enemyPrefab', label: '怪物（預製物件）', kind: 'prefab', default: '', group: '磚塊組' },
  { key: 'chestPrefab', label: '寶箱（預製物件）', kind: 'prefab', default: '', group: '磚塊組' },
  { key: 'keyPrefab', label: '鑰匙（預製物件）', kind: 'prefab', default: '', group: '磚塊組' },
];

type DungeonParams = {
  cols: number;
  rows: number;
  cell: number;
  ceiling: number;
  method: 'scatter' | 'bsp';
  rooms: number;
  roomMin: number;
  roomMax: number;
  corridor: number;
  loops: number;
  caves: number;
  doors: number;
  lockBoss: boolean;
  lights: boolean;
  enemies: number;
  colliders: boolean;
  navGrid: boolean;
};

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 隨機散佈房間（不重疊，中間至少留 2 格） */
function scatterRooms(rng: Random, p: DungeonParams, lo: number, hi: number): Rect[] {
  const out: Rect[] = [];
  for (let tries = 0; out.length < p.rooms && tries < p.rooms * 40; tries++) {
    const w = rng.int(lo, hi);
    const h = rng.int(lo, hi);
    if (w + 2 >= p.cols || h + 2 >= p.rows) continue;
    const x = rng.int(1, p.cols - w - 1);
    const y = rng.int(1, p.rows - h - 1);
    if (out.some((r) => x < r.x + r.w + 2 && x + w + 2 > r.x && y < r.y + r.h + 2 && y + h + 2 > r.y)) continue;
    out.push({ x, y, w, h });
  }
  return out;
}

/** BSP：一直對半切（隨機位置），每塊葉子放一間房 */
function bspRooms(rng: Random, p: DungeonParams, lo: number, hi: number): Rect[] {
  const leaves: Rect[] = [];
  const minLeaf = lo + 3;
  const split = (r: Rect, depth: number) => {
    const canX = r.w >= minLeaf * 2;
    const canY = r.h >= minLeaf * 2;
    const big = r.w > hi + 3 || r.h > hi + 3;
    if ((!canX && !canY) || depth > 12 || (!big && rng.chance(0.25))) {
      leaves.push(r);
      return;
    }
    const vertical = canX && (!canY || (r.w > r.h ? rng.chance(0.8) : rng.chance(0.2)));
    if (vertical) {
      const at = rng.int(minLeaf, r.w - minLeaf);
      split({ x: r.x, y: r.y, w: at, h: r.h }, depth + 1);
      split({ x: r.x + at, y: r.y, w: r.w - at, h: r.h }, depth + 1);
    } else {
      const at = rng.int(minLeaf, r.h - minLeaf);
      split({ x: r.x, y: r.y, w: r.w, h: at }, depth + 1);
      split({ x: r.x, y: r.y + at, w: r.w, h: r.h - at }, depth + 1);
    }
  };
  split({ x: 1, y: 1, w: p.cols - 2, h: p.rows - 2 }, 0);
  rng.shuffle(leaves);
  const out: Rect[] = [];
  for (const leaf of leaves) {
    if (out.length >= p.rooms) break;
    const w = Math.min(rng.int(lo, hi), leaf.w - 2);
    const h = Math.min(rng.int(lo, hi), leaf.h - 2);
    if (w < 2 || h < 2) continue;
    const x = leaf.x + 1 + rng.int(0, leaf.w - 2 - w);
    const y = leaf.y + 1 + rng.int(0, leaf.h - 2 - h);
    out.push({ x, y, w, h });
  }
  return out;
}

const center = (r: Rect): [number, number] => [Math.floor(r.x + r.w / 2), Math.floor(r.y + r.h / 2)];

/** 房間圖上的 BFS 距離 */
function graphDepth(n: number, edges: readonly [number, number][], from: number): number[] {
  const adj: number[][] = Array.from({ length: n }, () => []);
  for (const [a, b] of edges) {
    adj[a].push(b);
    adj[b].push(a);
  }
  const depth = new Array<number>(n).fill(-1);
  depth[from] = 0;
  const queue = [from];
  while (queue.length) {
    const a = queue.shift()!;
    for (const b of adj[a])
      if (depth[b] < 0) {
        depth[b] = depth[a] + 1;
        queue.push(b);
      }
  }
  return depth;
}

function dungeonLayout(rng: Random, values: ParamValues, pins: Readonly<Record<string, string>>): DungeonLayout {
  const p = values as unknown as DungeonParams;
  const lo = Math.min(p.roomMin, p.roomMax);
  const hi = Math.max(p.roomMin, p.roomMax);
  const rects =
    p.method === 'bsp'
      ? bspRooms(forkRandom(rng, 'rooms'), p, lo, hi)
      : scatterRooms(forkRandom(rng, 'rooms'), p, lo, hi);
  const n = rects.length;
  const cells = new Uint8Array(p.cols * p.rows);
  const roomOf = new Int16Array(p.cols * p.rows).fill(-1);
  const idx = (c: number, r: number) => r * p.cols + c;
  rects.forEach((rect, i) => {
    for (let r = rect.y; r < rect.y + rect.h; r++)
      for (let c = rect.x; c < rect.x + rect.w; c++) {
        cells[idx(c, r)] = DungeonCell.room;
        roomOf[idx(c, r)] = i;
      }
  });

  // 最小生成樹（Prim）＋繞圈的邊
  const edges: [number, number][] = [];
  const dist = (a: number, b: number) => {
    const [ax, ay] = center(rects[a]);
    const [bx, by] = center(rects[b]);
    return Math.hypot(ax - bx, ay - by);
  };
  if (n > 1) {
    const inTree = new Array<boolean>(n).fill(false);
    const best = new Array<number>(n).fill(Infinity);
    const from = new Array<number>(n).fill(-1);
    best[0] = 0;
    for (let k = 0; k < n; k++) {
      let u = -1;
      for (let i = 0; i < n; i++) if (!inTree[i] && (u < 0 || best[i] < best[u])) u = i;
      inTree[u] = true;
      if (from[u] >= 0) edges.push([from[u], u]);
      for (let v = 0; v < n; v++)
        if (!inTree[v] && dist(u, v) < best[v]) {
          best[v] = dist(u, v);
          from[v] = u;
        }
    }
    const has = (a: number, b: number) => edges.some(([x, y]) => (x === a && y === b) || (x === b && y === a));
    const lr = forkRandom(rng, 'loops');
    const extra: [number, number][] = [];
    for (let a = 0; a < n; a++) {
      const near = [...Array(n).keys()]
        .filter((b) => b !== a)
        .sort((x, y) => dist(a, x) - dist(a, y))
        .slice(0, 3);
      for (const b of near) if (a < b && !has(a, b)) extra.push([a, b]);
    }
    extra.sort((x, y) => dist(x[0], x[1]) - dist(y[0], y[1]));
    for (const e of extra) if (lr.chance(p.loops)) edges.push(e);
  }

  // 起點、頭目房：圖上最遠的兩間
  let start = 0;
  let boss = 0;
  if (n > 1) {
    const d0 = graphDepth(n, edges, 0);
    const a = d0.indexOf(Math.max(...d0));
    const da = graphDepth(n, edges, a);
    const b = da.indexOf(Math.max(...da));
    start = a;
    boss = b;
    if (p.lockBoss) {
      // 頭目房只留一條路：在 a 到 b 的最短路上的那條
      const db = graphDepth(n, edges, b);
      const keep = edges.find(
        ([x, y]) => (x === b && db[y] === 1 && da[y] === da[b] - 1) || (y === b && db[x] === 1 && da[x] === da[b] - 1),
      );
      for (let i = edges.length - 1; i >= 0; i--) {
        const e = edges[i];
        if ((e[0] === b || e[1] === b) && e !== keep) edges.splice(i, 1);
      }
    }
  }
  const depth = n ? graphDepth(n, edges, start) : [];
  const degree = new Array<number>(n).fill(0);
  for (const [a, b] of edges) {
    degree[a]++;
    degree[b]++;
  }
  const rooms: DungeonRoom[] = rects.map((r, i) => ({
    id: i,
    ...r,
    role: i === start && n > 1 ? 'start' : i === boss && n > 1 ? 'boss' : degree[i] === 1 ? 'treasure' : 'normal',
    depth: depth[i] ?? 0,
  }));
  for (const [key, role] of Object.entries(pins)) {
    const m = /^room:(\d+)$/.exec(key);
    const room = m ? rooms[Number(m[1])] : undefined;
    if (room && room.role !== 'start' && room.role !== 'boss' && ['treasure', 'shop', 'normal'].includes(role))
      room.role = role as RoomRole;
  }

  // 走廊：L 形；頭目房上鎖時，盡量不要穿過頭目房（會多一個入口）
  const cr = forkRandom(rng, 'corridors');
  const bossRect = n > 1 ? rects[boss] : null;
  const carve = (c: number, r: number) => {
    for (let dy = 0; dy < p.corridor; dy++)
      for (let dx = 0; dx < p.corridor; dx++) {
        const cc = c + dx - Math.floor((p.corridor - 1) / 2);
        const rr = r + dy - Math.floor((p.corridor - 1) / 2);
        if (cc < 1 || rr < 1 || cc >= p.cols - 1 || rr >= p.rows - 1) continue;
        if (cells[idx(cc, rr)] === DungeonCell.solid) cells[idx(cc, rr)] = DungeonCell.corridor;
      }
  };
  const lPath = (a: [number, number], b: [number, number], horizontalFirst: boolean) => {
    const out: [number, number][] = [];
    const [ax, ay] = a;
    const [bx, by] = b;
    const corner: [number, number] = horizontalFirst ? [bx, ay] : [ax, by];
    for (const [s, e] of [
      [a, corner],
      [corner, b],
    ] as const) {
      const dx = Math.sign(e[0] - s[0]);
      const dy = Math.sign(e[1] - s[1]);
      let [x, y] = s;
      out.push([x, y]);
      while (x !== e[0] || y !== e[1]) {
        x += dx;
        y += dy;
        out.push([x, y]);
      }
    }
    return out;
  };
  const crossesBoss = (path: [number, number][], a: number, b: number) =>
    bossRect !== null &&
    a !== boss &&
    b !== boss &&
    path.some(
      ([x, y]) =>
        x >= bossRect.x - p.corridor &&
        x < bossRect.x + bossRect.w + p.corridor &&
        y >= bossRect.y - p.corridor &&
        y < bossRect.y + bossRect.h + p.corridor,
    );
  for (const [a, b] of edges) {
    const first = cr.chance(0.5);
    let path = lPath(center(rects[a]), center(rects[b]), first);
    if (p.lockBoss && crossesBoss(path, a, b)) {
      const other = lPath(center(rects[a]), center(rects[b]), !first);
      if (!crossesBoss(other, a, b)) path = other;
    }
    for (const [x, y] of path) carve(x, y);
  }

  // 洞穴：細胞自動機；只留下接到地板的洞（不能碰到頭目房）
  if (p.caves > 0) {
    const vr = forkRandom(rng, 'caves');
    let open = new Uint8Array(p.cols * p.rows);
    for (let r = 2; r < p.rows - 2; r++)
      for (let c = 2; c < p.cols - 2; c++) open[idx(c, r)] = vr.chance(0.3 + p.caves * 0.18) ? 1 : 0;
    for (let iter = 0; iter < 5; iter++) {
      const next = new Uint8Array(open.length);
      for (let r = 2; r < p.rows - 2; r++)
        for (let c = 2; c < p.cols - 2; c++) {
          let k = 0;
          for (let dy = -1; dy <= 1; dy++)
            for (let dx = -1; dx <= 1; dx++) if ((dx || dy) && open[idx(c + dx, r + dy)]) k++;
          next[idx(c, r)] = k >= 5 || (open[idx(c, r)] && k >= 4) ? 1 : 0;
        }
      open = next;
    }
    const nearBoss = (c: number, r: number) =>
      bossRect !== null &&
      p.lockBoss &&
      c >= bossRect.x - 2 &&
      c < bossRect.x + bossRect.w + 2 &&
      r >= bossRect.y - 2 &&
      r < bossRect.y + bossRect.h + 2;
    const seen = new Uint8Array(open.length);
    for (let i = 0; i < open.length; i++) {
      if (!open[i] || seen[i] || cells[i] !== DungeonCell.solid) continue;
      const group: number[] = [];
      let touches = false;
      let bad = false;
      const stack = [i];
      seen[i] = 1;
      while (stack.length) {
        const j = stack.pop()!;
        group.push(j);
        const c = j % p.cols;
        const r = Math.floor(j / p.cols);
        if (nearBoss(c, r)) bad = true;
        for (const [dx, dy] of [
          [1, 0],
          [-1, 0],
          [0, 1],
          [0, -1],
        ]) {
          const k = idx(c + dx, r + dy);
          if (cells[k] !== DungeonCell.solid) touches = true;
          else if (open[k] && !seen[k]) {
            seen[k] = 1;
            stack.push(k);
          }
        }
      }
      if (touches && !bad && group.length >= 6) for (const j of group) cells[j] = DungeonCell.cave;
    }
  }

  // 門：房間邊界外面一格的走廊（同一邊連在一起的算一扇）
  const dr = forkRandom(rng, 'doors');
  const doors: DungeonDoor[] = [];
  rects.forEach((rect, i) => {
    const sides: { cells: [number, number][]; axis: 'x' | 'z' }[] = [
      { cells: [], axis: 'z' }, // 上（z 小的那邊）
      { cells: [], axis: 'z' }, // 下
      { cells: [], axis: 'x' }, // 左
      { cells: [], axis: 'x' }, // 右
    ];
    const isPassage = (c: number, r: number) => {
      const t = cells[idx(c, r)];
      return t === DungeonCell.corridor;
    };
    for (let c = rect.x; c < rect.x + rect.w; c++) {
      if (isPassage(c, rect.y - 1)) sides[0].cells.push([c, rect.y - 1]);
      if (isPassage(c, rect.y + rect.h)) sides[1].cells.push([c, rect.y + rect.h]);
    }
    for (let r = rect.y; r < rect.y + rect.h; r++) {
      if (isPassage(rect.x - 1, r)) sides[2].cells.push([rect.x - 1, r]);
      if (isPassage(rect.x + rect.w, r)) sides[3].cells.push([rect.x + rect.w, r]);
    }
    for (const side of sides) {
      // 分成連續的段
      let run: [number, number][] = [];
      const flush = () => {
        if (!run.length) return;
        // 門要兩邊都是牆（走廊直直接進來）；太寬的開口（走廊沿著牆走）不放門
        if (run.length <= p.corridor) {
          const locked = p.lockBoss && i === boss && n > 1;
          if (locked || dr.chance(p.doors)) {
            const col = (run[0][0] + run[run.length - 1][0]) / 2;
            const row = (run[0][1] + run[run.length - 1][1]) / 2;
            doors.push({ col, row, span: run.length, axis: side.axis, room: i, locked });
          }
        }
        run = [];
      };
      for (const cell of side.cells) {
        const last = run[run.length - 1];
        if (last && Math.abs(last[0] - cell[0]) + Math.abs(last[1] - cell[1]) !== 1) flush();
        run.push(cell);
      }
      flush();
    }
  });

  // 擺放
  const ir = forkRandom(rng, 'items');
  const cell = p.cell;
  const wx = (c: number) => (c + 0.5) * cell - (p.cols * cell) / 2;
  const wz = (r: number) => (r + 0.5) * cell - (p.rows * cell) / 2;
  const items: DungeonItem[] = [];
  const used = new Set<number>();
  const spot = (room: DungeonRoom, margin = 1): [number, number] | null => {
    for (let t = 0; t < 30; t++) {
      const c = ir.int(room.x + margin, room.x + room.w - 1 - margin);
      const r = ir.int(room.y + margin, room.y + room.h - 1 - margin);
      if (!used.has(idx(c, r))) {
        used.add(idx(c, r));
        return [c, r];
      }
    }
    return null;
  };
  const put = (kind: DungeonItem['kind'], room: DungeonRoom, c: number, r: number) =>
    items.push({ kind, x: wx(c), z: wz(r), room: room.id });
  for (const room of rooms) {
    const [cx, cy] = center(room);
    if (room.role === 'start') {
      used.add(idx(cx, cy));
      put('start', room, cx, cy);
    }
    if (room.role === 'boss') {
      used.add(idx(cx, cy));
      put('exit', room, cx, cy);
    }
    if (p.lights) {
      const count = room.w * room.h > 60 ? 2 : 1;
      for (let k = 0; k < count; k++) {
        const c = count === 1 ? cx : room.x + Math.round(((k + 0.5) * room.w) / count - 0.5);
        items.push({ kind: 'light', x: wx(c), z: wz(cy), room: room.id });
      }
    }
    if (room.role === 'treasure' || room.role === 'boss') {
      const at = spot(room);
      if (at) put('chest', room, at[0], at[1]);
    }
    if (room.role !== 'start') {
      const expected = ((p.enemies * room.w * room.h) / 20) * (room.role === 'boss' ? 1.5 : 1);
      const count = Math.floor(expected) + (ir.chance(expected % 1) ? 1 : 0);
      for (let k = 0; k < count; k++) {
        const at = spot(room, room.w > 3 && room.h > 3 ? 1 : 0);
        if (at) put('enemy', room, at[0], at[1]);
      }
    }
  }
  if (p.lockBoss && n > 2) {
    // 鑰匙：最深的寶物房；沒有時最深的一般房
    const candidates = rooms.filter((r) => r.role !== 'boss' && r.role !== 'start');
    candidates.sort((a, b) => (b.role === 'treasure' ? 1 : 0) - (a.role === 'treasure' ? 1 : 0) || b.depth - a.depth);
    const room = candidates[0];
    if (room) {
      const at = spot(room) ?? center(room);
      put('key', room, at[0], at[1]);
    }
  }
  return { cols: p.cols, rows: p.rows, cell, cells, roomOf, rooms, edges, doors, items, start, boss };
}

/** 從某格開始能走到的格子（blocked 的格子不能過） */
function flood(l: DungeonLayout, from: number, blocked: Set<number> = new Set()): Uint8Array {
  const seen = new Uint8Array(l.cells.length);
  if (from < 0 || !l.cells[from]) return seen;
  const stack = [from];
  seen[from] = 1;
  while (stack.length) {
    const j = stack.pop()!;
    const c = j % l.cols;
    const r = Math.floor(j / l.cols);
    for (const [dx, dy] of [
      [1, 0],
      [-1, 0],
      [0, 1],
      [0, -1],
    ]) {
      const cc = c + dx;
      const rr = r + dy;
      if (cc < 0 || rr < 0 || cc >= l.cols || rr >= l.rows) continue;
      const k = rr * l.cols + cc;
      if (!seen[k] && l.cells[k] && !blocked.has(k)) {
        seen[k] = 1;
        stack.push(k);
      }
    }
  }
  return seen;
}

/** 房間中心的格子編號 */
const roomCell = (l: DungeonLayout, room: DungeonRoom) => {
  const [c, r] = center(room);
  return r * l.cols + c;
};

/** 門佔的格子 */
function doorCells(l: DungeonLayout, d: DungeonDoor): number[] {
  const out: number[] = [];
  for (let k = 0; k < d.span; k++) {
    const c = d.axis === 'z' ? Math.round(d.col - (d.span - 1) / 2 + k) : Math.round(d.col);
    const r = d.axis === 'x' ? Math.round(d.row - (d.span - 1) / 2 + k) : Math.round(d.row);
    out.push(r * l.cols + c);
  }
  return out;
}

function dungeonValidate(l: DungeonLayout, values: ParamValues): ProcgenIssue[] {
  const p = values as unknown as DungeonParams;
  const out: ProcgenIssue[] = [];
  const at = (room: DungeonRoom): [number, number] => {
    const [c, r] = center(room);
    return [(c + 0.5) * l.cell - (l.cols * l.cell) / 2, (r + 0.5) * l.cell - (l.rows * l.cell) / 2];
  };
  if (l.rooms.length < Math.min(p.rooms, 2))
    out.push({ level: 'error', message: '放不下房間：加大地城或減少房間大小' });
  else if (l.rooms.length < p.rooms)
    out.push({ level: 'warn', message: `只放得下 ${l.rooms.length} 間房（要 ${p.rooms} 間）` });
  if (!l.rooms.length) return out;
  const startRoom = l.rooms[l.start];
  const reach = flood(l, roomCell(l, startRoom));
  for (const room of l.rooms)
    if (!reach[roomCell(l, room)]) out.push({ level: 'error', message: `房間 ${room.id} 走不到`, at: at(room) });
  if (p.lockBoss && l.rooms.length > 2) {
    const locked = new Set(l.doors.filter((d) => d.locked).flatMap((d) => doorCells(l, d)));
    if (!locked.size)
      out.push({ level: 'warn', message: '頭目房的入口放不了門（走廊沿著牆走）', at: at(l.rooms[l.boss]) });
    else {
      const without = flood(l, roomCell(l, startRoom), locked);
      if (without[roomCell(l, l.rooms[l.boss])])
        out.push({ level: 'warn', message: '頭目房有其他入口（不用鑰匙也進得去）', at: at(l.rooms[l.boss]) });
      const key = l.items.find((i) => i.kind === 'key');
      if (key) {
        const c = Math.floor((key.x + (l.cols * l.cell) / 2) / l.cell);
        const r = Math.floor((key.z + (l.rows * l.cell) / 2) / l.cell);
        if (!without[r * l.cols + c]) out.push({ level: 'error', message: '鑰匙在上鎖的門後面', at: [key.x, key.z] });
      }
    }
  }
  return out;
}

function dungeonBuild(l: DungeonLayout, values: ParamValues, style: ParamValues) {
  const p = values as unknown as DungeonParams;
  const s = style as Record<string, string>;
  const cell = l.cell;
  const W = l.cols * cell;
  const H = l.rows * cell;
  const x0 = -W / 2;
  const z0 = -H / 2;
  const floorAt = (c: number, r: number) =>
    c >= 0 && r >= 0 && c < l.cols && r < l.rows && l.cells[r * l.cols + c] !== 0;
  const meshes: Record<string, ReturnType<MeshBuilder['build']>> = {};
  const entities: SceneFileEntity[] = [];
  const mat = (o: Record<string, unknown>) => ({ standard: o });
  const tint: Record<number, RGB> = { 1: [1, 1, 1], 2: [0.82, 0.82, 0.82], 3: [0.92, 0.86, 0.74] };

  // 地板
  if (s.floorPrefab) {
    entities.push({ id: 'floor', name: '地板', components: { Transform: {} } });
    let k = 0;
    for (let r = 0; r < l.rows; r++)
      for (let c = 0; c < l.cols; c++)
        if (floorAt(c, r))
          entities.push({
            id: `floor-${++k}`,
            parent: 'floor',
            prefab: s.floorPrefab,
            components: {
              Transform: { position: [x0 + (c + 0.5) * cell, 0, z0 + (r + 0.5) * cell], scale: [cell, cell, cell] },
            },
          });
  } else {
    const floor = new MeshBuilder({ colors: true, uvs: true });
    for (let r = 0; r < l.rows; r++)
      for (let c = 0; c < l.cols; c++) {
        if (!floorAt(c, r)) continue;
        floor.color = tint[l.cells[r * l.cols + c]] ?? [1, 1, 1];
        const xa = x0 + c * cell;
        const za = z0 + r * cell;
        floor.quad(
          [xa, 0, za],
          [xa, 0, za + cell],
          [xa + cell, 0, za + cell],
          [xa + cell, 0, za],
          [0, 0, 0, 1, 1, 1, 1, 0],
        );
      }
    meshes.floor = floor.build();
    entities.push({
      id: 'floor',
      name: '地板',
      components: {
        Transform: {},
        MeshRenderer: {
          geometry: { mesh: '@floor' },
          material: styleMaterial(
            s.floorMaterial,
            mat({
              color: s.floorColor,
              roughness: 0.95,
              vertexColors: true,
              ...(s.floorTexture ? { map: s.floorTexture } : {}),
            }),
          ),
          receiveShadow: true,
        },
      },
    });
  }
  // 牆：每格地板旁邊的實心格子那一面；牆頂蓋在實心格子上
  const h = p.ceiling;
  if (s.wallPrefab) {
    entities.push({ id: 'walls', name: '牆', components: { Transform: {} } });
    let k = 0;
    for (let r = 0; r < l.rows; r++)
      for (let c = 0; c < l.cols; c++) {
        if (!floorAt(c, r)) continue;
        const cx = x0 + (c + 0.5) * cell;
        const cz = z0 + (r + 0.5) * cell;
        // 正面朝向地板這一格：從牆往地板的方向 (-dx, -dy)
        for (const [dx, dy, yaw] of [
          [0, -1, 0],
          [0, 1, 180],
          [-1, 0, 90],
          [1, 0, -90],
        ] as const) {
          if (floorAt(c + dx, r + dy)) continue;
          entities.push({
            id: `wall-${++k}`,
            parent: 'walls',
            prefab: s.wallPrefab,
            components: {
              Transform: {
                position: [cx + (dx * cell) / 2, 0, cz + (dy * cell) / 2],
                rotation: [0, yaw, 0],
                scale: [cell, h, cell],
              },
            },
          });
        }
      }
  } else {
    const walls = new MeshBuilder({ uvs: true });
    for (let r = 0; r < l.rows; r++)
      for (let c = 0; c < l.cols; c++) {
        if (!floorAt(c, r)) continue;
        const xa = x0 + c * cell;
        const za = z0 + r * cell;
        const xb = xa + cell;
        const zb = za + cell;
        const v = h / cell;
        // 面朝地板這一格（法線朝內）
        if (!floorAt(c, r - 1))
          walls.quad([xa, 0, za], [xb, 0, za], [xb, h, za], [xa, h, za], [0, 0, 1, 0, 1, v, 0, v]);
        if (!floorAt(c, r + 1))
          walls.quad([xb, 0, zb], [xa, 0, zb], [xa, h, zb], [xb, h, zb], [0, 0, 1, 0, 1, v, 0, v]);
        if (!floorAt(c - 1, r))
          walls.quad([xa, 0, zb], [xa, 0, za], [xa, h, za], [xa, h, zb], [0, 0, 1, 0, 1, v, 0, v]);
        if (!floorAt(c + 1, r))
          walls.quad([xb, 0, za], [xb, 0, zb], [xb, h, zb], [xb, h, za], [0, 0, 1, 0, 1, v, 0, v]);
      }
    meshes.walls = walls.build();
    const tops = new MeshBuilder({ uvs: s.topMaterial ? 'world' : false });
    for (let r = 0; r < l.rows; r++)
      for (let c = 0; c < l.cols; c++) {
        if (floorAt(c, r)) continue;
        let near = false;
        for (let dy = -1; dy <= 1 && !near; dy++)
          for (let dx = -1; dx <= 1; dx++) if (floorAt(c + dx, r + dy)) near = true;
        if (!near) continue;
        const xa = x0 + c * cell;
        const za = z0 + r * cell;
        tops.quad([xa, h, za], [xa, h, za + cell], [xa + cell, h, za + cell], [xa + cell, h, za]);
      }
    meshes.tops = tops.build();
    entities.push({
      id: 'walls',
      name: '牆',
      components: {
        Transform: {},
        MeshRenderer: {
          geometry: { mesh: '@walls' },
          material: styleMaterial(
            s.wallMaterial,
            mat({ color: s.wallColor, roughness: 0.9, ...(s.wallTexture ? { map: s.wallTexture } : {}) }),
          ),
          castShadow: true,
          receiveShadow: true,
        },
        ...(p.colliders ? { Collider: { shape: 'trimesh' } } : {}),
      },
    });
    entities.push({
      id: 'wall-tops',
      name: '牆頂',
      components: {
        Transform: {},
        MeshRenderer: {
          geometry: { mesh: '@tops' },
          material: styleMaterial(s.topMaterial, mat({ color: s.topColor, roughness: 1 })),
        },
      },
    });
  }
  if (p.colliders)
    entities.push({
      id: 'floor-collider',
      name: '地板碰撞',
      components: {
        Transform: { position: [0, -0.25, 0] },
        Collider: { shape: 'box', halfExtents: [W / 2, 0.25, H / 2] },
      },
    });

  // 門
  if (l.doors.length) {
    entities.push({ id: 'doors', name: '門', components: { Transform: {} } });
    l.doors.forEach((d, i) => {
      const x = x0 + (d.col + 0.5) * cell;
      const z = z0 + (d.row + 0.5) * cell;
      const width = d.span * cell;
      const yaw = d.axis === 'x' ? 90 : 0;
      const base = { position: [round2(x), 0, round2(z)], rotation: [0, yaw, 0] };
      const id = `door-${i + 1}`;
      const name = d.locked ? '上鎖的門' : `門 ${i + 1}`;
      if (s.doorPrefab) {
        entities.push({
          id,
          name,
          parent: 'doors',
          prefab: s.doorPrefab,
          components: { Transform: { ...base, scale: [width, h, 1] } },
        });
        return;
      }
      entities.push({
        id,
        name,
        parent: 'doors',
        components: {
          Transform: { ...base, position: [round2(x), Math.min(h, 2.6) / 2, round2(z)] },
          MeshRenderer: {
            geometry: { box: [width, Math.min(h, 2.6), 0.2] },
            material: d.locked
              ? mat({ color: '#b8902c', roughness: 0.7, metalness: 0.4 })
              : styleMaterial(s.doorMaterial, mat({ color: s.doorColor, roughness: 0.7 })),
            castShadow: true,
            receiveShadow: true,
          },
          ...(p.colliders && d.locked ? { Collider: { halfExtents: [width / 2, Math.min(h, 2.6) / 2, 0.1] } } : {}),
        },
      });
    });
  }

  // 擺放的東西
  const names: Record<DungeonItem['kind'], string> = {
    start: '起點',
    exit: '出口',
    light: '燈',
    enemy: '怪物',
    chest: '寶箱',
    key: '鑰匙',
  };
  const prefabOf: Partial<Record<DungeonItem['kind'], string>> = {
    light: s.lightPrefab,
    enemy: s.enemyPrefab,
    chest: s.chestPrefab,
    key: s.keyPrefab,
  };
  const groups = new Set<string>();
  const counts: Record<string, number> = {};
  for (const item of l.items) {
    const group = item.kind === 'light' ? 'lights' : item.kind === 'enemy' ? 'enemies' : 'markers';
    if (!groups.has(group)) {
      groups.add(group);
      entities.push({
        id: group,
        name: group === 'lights' ? '燈' : group === 'enemies' ? '怪物生成點' : '標記',
        components: { Transform: {} },
      });
    }
    counts[item.kind] = (counts[item.kind] ?? 0) + 1;
    const id = `${item.kind}-${counts[item.kind]}`;
    const name =
      item.kind === 'start' || item.kind === 'exit' || item.kind === 'key'
        ? names[item.kind]
        : `${names[item.kind]} ${counts[item.kind]}`;
    const y = item.kind === 'light' ? Math.max(1.5, h - 0.6) : 0;
    const position = [round2(item.x), round2(y), round2(item.z)];
    const prefab = prefabOf[item.kind];
    if (prefab) {
      entities.push({ id, name, parent: group, prefab, components: { Transform: { position } } });
      continue;
    }
    const components: Record<string, unknown> = { Transform: { position } };
    if (item.kind === 'light')
      components.Light = { kind: 'point', color: s.lightColor, intensity: 6, distance: Math.max(8, cell * 7) };
    const marker = (geometry: Record<string, unknown>, color: string, yy: number, emissive = false) => {
      components.MeshRenderer = {
        geometry: { ...geometry, offset: [0, yy, 0] },
        material: mat({ color, roughness: 0.6, ...(emissive ? { emissive: color, emissiveIntensity: 0.6 } : {}) }),
        castShadow: true,
      };
    };
    if (item.kind === 'chest') marker({ box: [0.9, 0.6, 0.6] }, '#8a5a2b', 0.3);
    if (item.kind === 'key') marker({ torus: [0.18, 0.05] }, '#f2c14e', 0.6, true);
    if (item.kind === 'enemy') marker({ cone: [0.35, 1.1, 8] }, '#c0392b', 0.55);
    if (item.kind === 'start')
      marker({ circle: [cell * 0.45, 24], rotation: [-Math.PI / 2, 0, 0] }, '#3d8bff', 0.03, true);
    if (item.kind === 'exit')
      marker({ circle: [cell * 0.45, 24], rotation: [-Math.PI / 2, 0, 0] }, '#3ddc84', 0.03, true);
    entities.push({ id, name, parent: group, components });
  }

  const settings: Record<string, unknown> = {};
  if (p.navGrid) {
    const walkable = new Uint8Array(l.cells.length);
    for (let i = 0; i < walkable.length; i++) walkable[i] = l.cells[i] ? 1 : 0;
    // NavGrid 的格子：col 沿 x、row 沿 z，第 0 列在 z 最小的那邊（和地城一樣）
    settings.navGrid = { min: [x0, z0], max: [x0 + W, z0 + H], cellSize: cell, walkable: encodeWalkable(walkable) };
  }
  const data = {
    dungeon: {
      format: 'hero-dungeon',
      version: 1,
      cols: l.cols,
      rows: l.rows,
      cell,
      rooms: l.rooms.map((r) => ({ id: r.id, x: r.x, y: r.y, w: r.w, h: r.h, role: r.role, depth: r.depth })),
      edges: l.edges,
      doors: l.doors,
      items: l.items.map((i) => ({ ...i, x: round2(i.x), z: round2(i.z) })),
    },
  };
  return { entities, meshes, data, settings };
}

const round2 = (v: number) => Math.round(v * 100) / 100;

const ROLE_COLORS: Record<RoomRole, string> = {
  start: '#3d8bff',
  boss: '#e2553f',
  treasure: '#e8b43c',
  shop: '#b46be8',
  normal: '#8d867e',
};
const ROLE_NAMES: Record<RoomRole, string> = {
  start: '起點',
  boss: '頭目房',
  treasure: '寶物房',
  shop: '商店',
  normal: '一般',
};

function dungeonDraw(ctx: CanvasRenderingContext2D, l: DungeonLayout, o: Draw2DOptions): void {
  const cell = l.cell;
  const x0 = (-l.cols * cell) / 2;
  const z0 = (-l.rows * cell) / 2;
  ctx.fillStyle = '#1d1a18';
  ctx.fillRect(x0, z0, l.cols * cell, l.rows * cell);
  const colors: Record<number, string> = { 1: '#7b736b', 2: '#5e5852', 3: '#6e6150' };
  for (let r = 0; r < l.rows; r++)
    for (let c = 0; c < l.cols; c++) {
      const t = l.cells[r * l.cols + c];
      if (!t) continue;
      ctx.fillStyle = colors[t];
      ctx.fillRect(x0 + c * cell, z0 + r * cell, cell + o.pixel * 0.5, cell + o.pixel * 0.5);
    }
  // 房間的角色
  for (const room of l.rooms) {
    const id = `room:${room.id}`;
    ctx.strokeStyle = ROLE_COLORS[room.role];
    ctx.lineWidth = o.pixel * (o.hover === id || o.selected === id ? 4 : 2);
    ctx.strokeRect(x0 + room.x * cell, z0 + room.y * cell, room.w * cell, room.h * cell);
    if (room.role !== 'normal') {
      ctx.fillStyle = `${ROLE_COLORS[room.role]}33`;
      ctx.fillRect(x0 + room.x * cell, z0 + room.y * cell, room.w * cell, room.h * cell);
    }
  }
  // 連通圖
  ctx.strokeStyle = 'rgba(255,255,255,0.25)';
  ctx.lineWidth = o.pixel;
  for (const [a, b] of l.edges) {
    const [ax, ay] = center(l.rooms[a]);
    const [bx, by] = center(l.rooms[b]);
    ctx.beginPath();
    ctx.moveTo(x0 + (ax + 0.5) * cell, z0 + (ay + 0.5) * cell);
    ctx.lineTo(x0 + (bx + 0.5) * cell, z0 + (by + 0.5) * cell);
    ctx.stroke();
  }
  // 門
  for (const d of l.doors) {
    ctx.fillStyle = d.locked ? '#f2c14e' : '#a0703f';
    const x = x0 + (d.col + 0.5) * cell;
    const z = z0 + (d.row + 0.5) * cell;
    const w = d.span * cell;
    const t = cell * 0.3;
    if (d.axis === 'z') ctx.fillRect(x - w / 2, z - t / 2, w, t);
    else ctx.fillRect(x - t / 2, z - w / 2, t, w);
  }
  // 擺放
  const ITEM: Record<DungeonItem['kind'], string> = {
    start: '#3d8bff',
    exit: '#3ddc84',
    light: '#ffd27a',
    enemy: '#e2553f',
    chest: '#c98a3c',
    key: '#f2c14e',
  };
  for (const item of l.items) {
    ctx.fillStyle = ITEM[item.kind];
    const r =
      item.kind === 'light' ? cell * 0.15 : item.kind === 'start' || item.kind === 'exit' ? cell * 0.45 : cell * 0.28;
    ctx.beginPath();
    if (item.kind === 'key') {
      ctx.moveTo(item.x, item.z - r * 1.4);
      ctx.lineTo(item.x + r, item.z);
      ctx.lineTo(item.x, item.z + r * 1.4);
      ctx.lineTo(item.x - r, item.z);
    } else ctx.arc(item.x, item.z, r, 0, Math.PI * 2);
    ctx.fill();
  }
}

/** 地城生成器 */
export const dungeonGenerator: GeneratorDef<DungeonLayout> = {
  id: 'dungeon',
  version: 1,
  label: '地城',
  description: '格子上的房間與走廊（可選洞穴）：起點、頭目房、寶物房、鑰匙與上鎖的門、燈、怪物、寶箱、尋路格子',
  params: DUNGEON_PARAMS,
  style: DUNGEON_STYLE,
  layout: dungeonLayout,
  validate: dungeonValidate,
  build: dungeonBuild,
  bounds: (l) => [(-l.cols * l.cell) / 2, (-l.rows * l.cell) / 2, (l.cols * l.cell) / 2, (l.rows * l.cell) / 2],
  draw2d: dungeonDraw,
  stats(l) {
    let floor = 0;
    for (const c of l.cells) if (c) floor++;
    const count = (k: DungeonItem['kind']) => l.items.filter((i) => i.kind === k).length;
    return {
      房間: l.rooms.length,
      可走的格子: floor,
      門: `${l.doors.length}（上鎖 ${l.doors.filter((d) => d.locked).length}）`,
      怪物: count('enemy'),
      寶箱: count('chest'),
      起點到頭目房: l.rooms.length ? `${l.rooms[l.boss].depth} 間房` : '-',
    };
  },
  pick(l, x, z) {
    const c = Math.floor((x + (l.cols * l.cell) / 2) / l.cell);
    const r = Math.floor((z + (l.rows * l.cell) / 2) / l.cell);
    if (c < 0 || r < 0 || c >= l.cols || r >= l.rows) return null;
    const room = l.roomOf[r * l.cols + c];
    if (room >= 0) {
      const rm = l.rooms[room];
      return {
        id: `room:${room}`,
        text: `房間 ${room}：${ROLE_NAMES[rm.role]}，${rm.w} × ${rm.h} 格，離起點 ${rm.depth} 間`,
        pins: rm.role === 'start' || rm.role === 'boss' ? [] : ['normal', 'treasure', 'shop'],
      };
    }
    const t = l.cells[r * l.cols + c];
    return t
      ? { id: `cell:${c},${r}`, text: t === DungeonCell.cave ? `洞穴（${c}, ${r}）` : `走廊（${c}, ${r}）` }
      : null;
  },
};

/** 房間的名稱（給編輯器的 pins 選單用） */
export const DUNGEON_ROLE_NAMES: Readonly<Record<RoomRole, string>> = ROLE_NAMES;
