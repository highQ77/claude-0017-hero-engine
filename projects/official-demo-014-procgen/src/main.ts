/**
 * official-demo-014-procgen：程序生成。
 *
 * 兩個分頁，每一頁是一個場景：
 *   ① 地城（dungeon）：遊戲執行時才生成。public/procgen/crypt.procgen.json 是生成設定，
 *      每一層給一個新的種子（createProcgenLevel），生成的找路網格交給 AI（怪物追玩家），
 *      拿鑰匙開頭目房的門、走到出口就下一層
 *   ② 城市（city）：在程序生成工具（/procgen-editor.html）烘焙好的預製物件 prefabs/procgen/downtown.xml
 *      （網格在 procgen/downtown/*.mesh.bin），車子用烘焙時一起輸出的道路圖 roads.json 找路
 *
 * 網址：?page=city 直接打開城市；?seed=123 指定地城的種子；
 *       程序生成工具的「在遊戲裡試玩」會帶 ?procgen=<名稱>&seed=<種子>
 *
 * 介面在 public/ui/scene.xml。
 */
import { PathFollower, SteeringAgent, navGridFromFile, type NavGrid } from '@engine/ai';
import type { Entity, World } from '@engine/ecs';
import { Vector3 } from '@engine/math';
import {
  type DungeonLayout,
  type ProcgenFile,
  type ProcgenLevel,
  type RoadGraph,
  createProcgenLevel,
  loadRoadGraph,
  parseProcgenFile,
} from '@engine/procgen';
import { OrbitControl, spawn } from '@engine/render';
import { type Scene, type SceneFileData, Transform, load, spawnSceneFile } from '@engine/scene';
import type { UILabel, UIStackView, UIToggle } from '@engine/ui2d';
import { ai, engine, input, render, scenes, ui, world } from './engine';

const query = new URLSearchParams(location.search);
const UP = new Vector3(0, 1, 0);

/** 每幀要做的事（只在目前這一頁執行；換頁時清掉） */
let pageUpdate: ((dt: number) => void) | null = null;
engine.on('update', (time) => pageUpdate?.(Math.min(time.delta, 1 / 20)));

/** 介面上的文字 */
function setText(id: string, text: string | number): void {
  const el = ui.get<UILabel>(id);
  if (el && el.text !== String(text)) el.setText(text);
}

/** 程序生成工具的「在遊戲裡試玩」帶來的設定檔名稱 */
const wanted = query.get('procgen');
/** 生成設定檔（下載一次，之後每一層只換種子） */
async function fetchProcgen(name: string): Promise<ProcgenFile> {
  const r = await fetch(`procgen/${name}.procgen.json`);
  if (!r.ok) throw new Error(`找不到 procgen/${name}.procgen.json`);
  return parseProcgenFile(await r.json());
}
const wantedFile = wanted ? await fetchProcgen(wanted).catch(() => null) : null;
const dungeonFile = wantedFile?.generator === 'dungeon' ? wantedFile : await fetchProcgen('crypt');
/** 城市的名稱（烘焙好的預製物件 prefabs/procgen/<名稱>.xml） */
const cityName = wantedFile?.generator === 'city' ? wanted! : 'downtown';

// ───────── ① 地城：執行時生成 ─────────

/** 地城的進度 */
const run = {
  floor: 1,
  caught: 0,
  seed: query.get('seed') ?? String(Math.floor(Math.random() * 1e6)),
};
const PLAYER_SPEED = 5;
const PLAYER_RADIUS = 0.35;

const dungeonPage: Scene = {
  name: 'dungeon',
  setup(w) {
    const level = createProcgenLevel(dungeonFile, { seed: run.seed });
    const layout = level.layout as DungeonLayout;
    const spawned = spawnSceneFile(w, level.scene);
    currentLevel = level;
    setText('floor', run.floor);
    setText('caught', run.caught);
    setText('keyState', '還沒拿');
    setText('seedInfo', `種子 ${run.seed}・${layout.rooms.length} 間房・生成 ${level.ms.toFixed(1)} 毫秒`);

    // 燈：地城裡只有生成的火把；加一點微弱的環境光，看得到牆
    spawn.light(w, { kind: 'hemisphere', color: 0x9aa8c8, groundColor: 0x3a3028, intensity: 1.6 });

    // 找路網格：生成時一起算好的（場景設定 navGrid）
    const nav = navGridFromFile(level.settings.navGrid);
    ai.navGrid = nav;

    const pos = (id: string) => w.require(spawned.entities.get(id)!, Transform).position;
    const start = pos('start-1').clone();
    const exit = pos('exit-1').clone();
    const keyEntity = spawned.entities.get('key-1') ?? null;

    // 頭目房上鎖的門：拿到鑰匙之前，玩家和怪物都過不去（找路網格上那幾格設成不能走）
    const lockedIndex = layout.doors.findIndex((d) => d.locked);
    const setDoorCells = (walkable: boolean) => {
      if (lockedIndex < 0) return;
      const d = layout.doors[lockedIndex];
      const c = pos(`door-${lockedIndex + 1}`);
      for (let k = 0; k < d.span; k++) {
        const along = (k - (d.span - 1) / 2) * layout.cell;
        const cell = nav.cellOf({ x: c.x + (d.axis === 'z' ? along : 0), z: c.z + (d.axis === 'x' ? along : 0) });
        if (cell) nav.setWalkable(cell.col, cell.row, walkable);
      }
      nav.changed();
    };
    setDoorCells(false);

    // 門：玩家靠近時升起來
    const doors = layout.doors.map((d, i) => {
      const e = spawned.entities.get(`door-${i + 1}`)!;
      const p = w.require(e, Transform).position;
      return { e, locked: d.locked, x: p.x, z: p.z, y: p.y, open: 0 };
    });

    // 玩家
    const player = spawn.mesh(w, {
      geometry: { capsule: [PLAYER_RADIUS, 0.7] },
      material: { standard: { color: '#4cc9f0', emissive: '#1b6f8a', emissiveIntensity: 0.4 } },
      position: [start.x, 0.7, start.z],
      castShadow: true,
    });
    // 玩家身上的小燈：走廊沒有火把也看得到腳下
    spawn.light(w, {
      kind: 'point',
      color: 0xbfe4ff,
      intensity: 30,
      distance: 14,
      position: [0, 2.2, 0],
      parent: player,
    });
    const playerPos = w.require(player, Transform).position;

    // 怪物：生成的怪物位置（紅色圓錐）直接加上轉向與找路
    const monsters: { e: Entity; home: Vector3; chasing: boolean }[] = [];
    for (const [id, e] of spawned.entities) {
      if (!id.startsWith('enemy-')) continue;
      w.add(e, SteeringAgent, { maxSpeed: 3.2, maxForce: 14, stopDistance: 0.2 });
      w.add(e, PathFollower, { repathInterval: 0.4 });
      monsters.push({ e, home: w.require(e, Transform).position.clone(), chasing: false });
    }

    // 攝影機：從斜上方跟著玩家
    const camOffset = new Vector3(0, 20, 12);
    const cam = spawn.camera(w, { position: start.clone().add(camOffset), target: start, fov: 50 });
    const camPos = w.require(cam, Transform).position;

    let hasKey = false;
    /** 玩家站得下的位置（四個角都在可以走的格子上） */
    const free = (x: number, z: number) =>
      nav.isWalkable({ x: x - PLAYER_RADIUS, z: z - PLAYER_RADIUS }) &&
      nav.isWalkable({ x: x + PLAYER_RADIUS, z: z - PLAYER_RADIUS }) &&
      nav.isWalkable({ x: x - PLAYER_RADIUS, z: z + PLAYER_RADIUS }) &&
      nav.isWalkable({ x: x + PLAYER_RADIUS, z: z + PLAYER_RADIUS });

    const resetPositions = () => {
      playerPos.set(start.x, 0.7, start.z);
      for (const m of monsters) {
        w.require(m.e, Transform).position.copy(m.home);
        const f = w.require(m.e, PathFollower);
        f.targetEntity = null;
        f.destination = null;
        m.chasing = false;
      }
    };

    pageUpdate = (dt) => {
      // 移動（方向鍵、WASD）；先試 x 再試 z，貼著牆也能滑過去
      const mx =
        (input.isDown('KeyD') || input.isDown('ArrowRight') ? 1 : 0) -
        (input.isDown('KeyA') || input.isDown('ArrowLeft') ? 1 : 0);
      const mz =
        (input.isDown('KeyS') || input.isDown('ArrowDown') ? 1 : 0) -
        (input.isDown('KeyW') || input.isDown('ArrowUp') ? 1 : 0);
      const len = Math.hypot(mx, mz) || 1;
      const step = PLAYER_SPEED * dt;
      const nx = playerPos.x + (mx / len) * step;
      if (free(nx, playerPos.z)) playerPos.x = nx;
      const nz = playerPos.z + (mz / len) * step;
      if (free(playerPos.x, nz)) playerPos.z = nz;
      camPos.copy(playerPos).add(camOffset).setY(camOffset.y);

      // 鑰匙：轉圈，靠近就撿起來，頭目房的門打開
      if (keyEntity !== null && !hasKey && w.has(keyEntity, Transform)) {
        const t = w.require(keyEntity, Transform);
        t.rotation.setFromAxisAngle(UP, performance.now() / 500);
        if (Math.hypot(t.position.x - playerPos.x, t.position.z - playerPos.z) < 1.3) {
          hasKey = true;
          w.destroy(keyEntity);
          setDoorCells(true);
          setText('keyState', '拿到了');
          ui.toast('拿到鑰匙：頭目房的門開了');
        }
      }

      // 門：玩家靠近就升起（上鎖的要有鑰匙）
      for (const d of doors) {
        const near = Math.hypot(d.x - playerPos.x, d.z - playerPos.z) < 3.2 && (!d.locked || hasKey);
        d.open += ((near ? 1 : 0) - d.open) * Math.min(1, dt * 6);
        w.require(d.e, Transform).position.y = d.y + d.open * 2.2;
      }

      // 怪物：看得到玩家就追，離太遠就放棄回家
      for (const m of monsters) {
        const p = w.require(m.e, Transform).position;
        const dist = Math.hypot(p.x - playerPos.x, p.z - playerPos.z);
        const f = w.require(m.e, PathFollower);
        if (!m.chasing && dist < 11 && nav.lineOfSight(p, playerPos)) {
          m.chasing = true;
          f.destination = null;
          f.targetEntity = player;
        } else if (m.chasing && dist > 18) {
          m.chasing = false;
          f.targetEntity = null;
          f.destination = { x: m.home.x, y: 0, z: m.home.z };
        }
        if (dist < 0.8) {
          run.caught++;
          setText('caught', run.caught);
          ui.toast('被抓到了！回到起點');
          resetPositions();
          break;
        }
      }

      // 出口：有鑰匙才算（出口在頭目房裡）
      if (Math.hypot(exit.x - playerPos.x, exit.z - playerPos.z) < 1.2) {
        if (hasKey) nextFloor();
        else ui.toast('先去拿鑰匙');
      }
    };
  },
  teardown() {
    ai.navGrid = null;
    // 執行時登記在記憶體裡的網格（實體已經被場景卸載）
    currentLevel?.dispose();
    currentLevel = null;
  },
};

/** 目前這一層（換層時釋放網格） */
let currentLevel: ProcgenLevel | null = null;

/** 下一層：新的種子 */
function nextFloor(): void {
  run.floor++;
  run.seed = String(Math.floor(Math.random() * 1e6));
  ui.toast(`第 ${run.floor} 層`);
  reload('dungeon');
}

// ───────── ② 城市：烘焙好的預製物件 ─────────

/** 城市的預製物件與道路圖（第一次打開這一頁才下載） */
let city: { scene: SceneFileData; roads: RoadGraph } | null = null;
async function loadCity(): Promise<void> {
  if (city) return;
  const [scene, roads] = await Promise.all([
    load.sceneFile(`prefabs/procgen/${cityName}.xml`),
    loadRoadGraph(`procgen/${cityName}/roads.json`),
  ]);
  city = { scene, roads };
}

/** 一輛車：沿著路線（[x, z] 的折線）開，開到了再挑下一個路口 */
interface Car {
  e: Entity;
  route: [number, number][];
  index: number;
  speed: number;
  color: string;
}
const CAR_COLORS = ['#e63946', '#f4a261', '#2a9d8f', '#e9c46a', '#4cc9f0', '#f1faee', '#9b5de5'];
/** 靠右行駛：離道路中心線幾公尺 */
const LANE = 1.7;
let addCars: (n: number) => void = () => {};

const cityPage: Scene = {
  name: 'city',
  setup(w) {
    if (!city) return;
    const { scene, roads } = city;
    spawnSceneFile(w, scene);
    spawn.defaultLights(w, { shadows: true, sun: [120, 200, 80] });
    const cam = spawn.camera(w, { position: [70, 80, 110], target: [0, 0, 0], fov: 50 });
    w.add(cam, OrbitControl, {
      target: new Vector3(0, 0, 0),
      minDistance: 20,
      maxDistance: 600,
      wheelNeedsFocus: true,
    });
    setText('nodes', roads.nodes.length);
    setText('edges', roads.edges.length);

    const cars: Car[] = [];
    const randomNode = () => roads.nodes[Math.floor(Math.random() * roads.nodes.length)];
    /** 從 (x, z) 開到隨機的路口 */
    const plan = (car: Car, x: number, z: number) => {
      const [tx, tz] = randomNode();
      car.route = roads.route(x, z, tx, tz) ?? [];
      car.index = 0;
    };
    addCars = (n) => {
      for (let i = 0; i < n; i++) {
        const [x, z] = randomNode();
        const color = CAR_COLORS[cars.length % CAR_COLORS.length];
        const e = spawn.mesh(w, {
          geometry: { box: [1.8, 1.3, 4] },
          material: { standard: { color, roughness: 0.4, metalness: 0.3 } },
          position: [x, 0.75, z],
          castShadow: true,
        });
        const car: Car = { e, route: [], index: 0, speed: 9 + Math.random() * 6, color };
        plan(car, x, z);
        cars.push(car);
      }
      setText('cars', cars.length);
    };
    addCars(20);

    pageUpdate = (dt) => {
      const showRoutes = ui.get<UIToggle>('showRoutes')?.checked ?? false;
      for (const car of cars) {
        const t = w.require(car.e, Transform);
        if (car.index >= car.route.length - 1) {
          plan(car, t.position.x, t.position.z);
          continue;
        }
        const [ax, az] = car.route[car.index];
        const [bx, bz] = car.route[car.index + 1];
        const dx = bx - ax;
        const dz = bz - az;
        const segLen = Math.hypot(dx, dz) || 1;
        // 靠右：路線的右手邊（前進方向是 -Z 時右邊是 +X）
        const rx = (-dz / segLen) * LANE;
        const rz = (dx / segLen) * LANE;
        const tx = bx + rx;
        const tz = bz + rz;
        const toX = tx - t.position.x;
        const toZ = tz - t.position.z;
        const dist = Math.hypot(toX, toZ);
        const step = car.speed * dt;
        if (dist <= step + 0.5) car.index++;
        else {
          t.position.x += (toX / dist) * step;
          t.position.z += (toZ / dist) * step;
          t.rotation.setFromAxisAngle(UP, Math.atan2(-toX, -toZ));
        }
        if (showRoutes) {
          let prev: [number, number, number] = [t.position.x, 0.3, t.position.z];
          for (let i = car.index + 1; i < car.route.length; i++) {
            const next: [number, number, number] = [car.route[i][0], 0.3, car.route[i][1]];
            render.debug.line(prev, next, { color: car.color });
            prev = next;
          }
        }
      }
    };
  },
  teardown() {
    addCars = () => {};
  },
};

// ───────── 分頁切換 ─────────

scenes.register(dungeonPage, cityPage);
let currentPage = '';
/** 重新載入目前的分頁（換層） */
function reload(name: string): void {
  pageUpdate = null;
  // 不在系統執行中切換場景：等這一幀結束
  queueMicrotask(() => scenes.load(name));
  currentPage = name;
}
async function showPage(name: string): Promise<void> {
  if (name === currentPage) return;
  pageUpdate = null;
  currentPage = name;
  if (name === 'city') {
    if (!city) ui.toast('下載城市…');
    await loadCity();
    if (currentPage !== 'city') return;
  }
  scenes.load(name);
}

ui.setHandlers({
  page: () => void showPage(ui.require<UIStackView>('pages').selectedPage?.id ?? 'dungeon'),
  newFloor: () => {
    run.seed = String(Math.floor(Math.random() * 1e6));
    reload('dungeon');
  },
  retry: () => reload('dungeon'),
  moreCars: () => addCars(10),
});

// 網址加上 ?page=city 直接打開城市（程序生成工具試玩城市時也是）
const startPage = query.get('page') ?? (wantedFile?.generator === 'city' ? 'city' : 'dungeon');
const pages = ui.require<UIStackView>('pages');
const known = pages.indexOf(startPage) >= 0;
if (known) pages.show(startPage);
await showPage(known ? startPage : 'dungeon');
engine.start();

/** 給 UI 檢查與測試看的狀態 */
(window as unknown as { demo: object }).demo = {
  run,
  get page() {
    return currentPage;
  },
  world: world as World,
  get navGrid(): NavGrid | null {
    return ai.navGrid;
  },
};
