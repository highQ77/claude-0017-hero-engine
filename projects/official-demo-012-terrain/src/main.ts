/**
 * official-demo-012-terrain：地形的完整用法。
 *
 * - 地形：public/terrain/island.terrain.json（地形編輯器 /terrain-editor.html?file=island 打開修改；
 *   存檔後開著的遊戲自動換上新的地形）。四層貼圖依高度、坡度上色，樹、松樹、草、石頭四種植被（樹、石頭有碰撞體）
 * - 玩家：沒有物理，StickToTerrain 每幀貼著地面；太陡、太深的水走不過去（terrain.normalAt、heightAt）
 * - AI：三隻狐狸用 NavGrid.bakeFromHeights 烘焙的尋路格子跟著玩家，繞過陡坡與海
 * - 物理：丟出的球沿著地形的高度場碰撞體滾下山坡、卡在樹幹與石頭上
 * - 改地形：挖坑、堆土用 applyHeightBrush 改高度，refresh 後網格、碰撞體、植被一起更新，尋路格子重新烘焙
 */
import type { Entity } from '@engine/ecs';
import { Vector3 } from '@engine/math';
import { Transform, create, load, previewScene } from '@engine/scene';
import { OrbitControl, SceneObject, getEnvironment, spawn } from '@engine/render';
import { Collider, RigidBody } from '@engine/physics';
import { NavGrid, PathFollower, SteeringAgent } from '@engine/ai';
import { StickToTerrain, Terrain, applyHeightBrush, terrain } from '@engine/terrain';
import type { UILabel, UIProgressBar, UISlider, UIStackView, UIToggle } from '@engine/ui2d';
import { ai, engine, input, postfx, render, scenes, terrainPlugin, ui, world } from './engine';

/** 走路的速度（公尺／秒） */
const WALK_SPEED = 7;
/** 玩家走得上去的最大坡度（度） */
const MAX_SLOPE = 38;
/** 最深能走進多深的水（公尺） */
const MAX_WADE = 0.5;
/** 最多同時幾顆球 */
const MAX_BALLS = 40;

/** 點地面做什麼：「改地形」分頁是挖坑或堆土（單選按鈕），其他分頁是丟球 */
let page = 'island';
let sculptTool: 'dig' | 'raise' = 'dig';
const tool = () => (page === 'sculpt' ? sculptTool : 'ball');

/** 地形上一點的坡度（度）；不在地形上時 NaN */
const _n = new Vector3();
function slopeAt(island: Entity, x: number, z: number): number {
  terrain.normalAt(world, island, x, z, _n);
  return (Math.acos(Math.min(1, _n.y)) * 180) / Math.PI;
}

scenes.register(
  create.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(w, spawned) {
      const island = spawned.entities.get('island')!;
      const player = spawned.entities.get('player')!;
      const camera = spawned.entities.get('camera')!;

      // 攝影機繞著玩家轉（平移關掉：目標一直是玩家）
      const orbitTarget = new Vector3(6, 5, 14);
      spawned.add('camera', OrbitControl, {
        target: orbitTarget,
        minDistance: 6,
        maxDistance: 90,
        maxPolarAngle: Math.PI / 2 - 0.08,
        pan: false,
      });

      // ───────── AI：三隻狐狸跟著玩家 ─────────
      const foxes: Entity[] = [];
      for (const [i, color] of ['#e0762f', '#c95a1e', '#f09a4a'].entries()) {
        const fox = spawn.mesh(w, {
          geometry: { cone: [0.45, 1.1, 10] },
          material: color,
          castShadow: true,
          position: [2 + i * 2.5, 5, 18 + i],
        });
        w.add(fox, StickToTerrain, { offset: 0.55 });
        w.add(fox, SteeringAgent, { maxSpeed: 5 + i * 0.6, maxForce: 18, stopDistance: 2.5 + i, separationRadius: 2 });
        w.add(fox, PathFollower, { targetEntity: player, repathInterval: 0.5, waypointRadius: 1.2 });
        foxes.push(fox);
      }

      // 尋路格子：整座島、每格 2 公尺；太陡、水面下的格子擋住。地形載入後、改了高度後重新烘焙
      let gridDebug: Entity | null = null;
      function bakeGrid(): void {
        const grid = new NavGrid({ min: { x: -80, z: -80 }, max: { x: 80, z: 80 }, cellSize: 2 });
        grid.bakeFromHeights((x, z) => terrain.heightAt(w, island, x, z), { maxSlope: 30, minHeight: 0.2 });
        ai.navGrid = grid;
        if (gridDebug !== null) w.destroy(gridDebug);
        gridDebug = w.spawn(Transform.at(0, 0.3, 0), SceneObject.with({ object: grid.createDebugMesh() }));
      }

      // ───────── 球：點地面從上面丟下來 ─────────
      const balls: Entity[] = [];
      function dropBall(x: number, y: number, z: number): void {
        if (balls.length >= MAX_BALLS) w.destroy(balls.shift()!);
        const r = 0.5 + Math.random() * 0.4;
        const ball = spawn.mesh(w, {
          geometry: { sphere: r },
          material: `hsl(${Math.round(Math.random() * 360)}, 70%, 58%)`,
          castShadow: true,
          position: [x, y + 6, z],
        });
        w.add(ball, RigidBody, { angularDamping: 0.15, linearDamping: 0.05 });
        w.add(ball, Collider, { shape: 'sphere', radius: r, friction: 0.7, restitution: 0.25 });
        balls.push(ball);
      }

      // ───────── 挖坑、堆土：改高度圖，refresh 更新網格、碰撞體、植被 ─────────
      function sculpt(x: number, z: number, lower: boolean): void {
        const data = w.require(island, Terrain).data;
        if (!data) return;
        // 筆刷用地形的區域座標（島的實體在原點、沒有旋轉，世界座標就是區域座標）
        const rect = applyHeightBrush(
          data.heights,
          lower ? 'lower' : 'raise',
          { x, z, radius: brushRadius.value, strength: 6, falloff: 0.7 },
          0.5,
        );
        terrainPlugin.controller.refresh(island, rect);
        bakeGrid();
      }

      // ───────── 光線：外觀預設檔（後製＋光線）、日夜循環 ─────────
      const LOOKS = {
        dawn: { hour: 6.3, url: 'postfx/island-dawn.postfx.json' },
        day: { hour: 16.5, url: 'postfx/island-day.postfx.json' },
        dusk: { hour: 17.6, url: 'postfx/island-dusk.postfx.json' },
        night: { hour: 22, url: 'postfx/island-night.postfx.json' },
      };
      // 先下載、預先編譯（第一次切換時不會卡）
      void postfx.prewarmPresets(Object.values(LOOKS).map((l) => l.url));
      const cycleToggle = ui.require<UIToggle>('dayCycle');
      const clock = ui.require<UILabel>('clock');
      const lookName = ui.require<UILabel>('lookName');
      const names = { dawn: '島：清晨', day: '島：下午', dusk: '島：黃昏', night: '島：夜晚' };
      let lookHour = 16.5;

      /** 換外觀預設檔（後製＋光線）：3 秒漸變 */
      function setLook(key: keyof typeof LOOKS): void {
        const look = LOOKS[key];
        if (!look) return;
        // 換預設檔前先停掉日夜循環（循環開著時每幀會蓋掉設定）
        postfx.stopDayCycle();
        cycleToggle.checked = false;
        lookHour = look.hour;
        lookName.setText(names[key]);
        void postfx.apply(look.url, { duration: 3 });
      }
      /** 開始、停止日夜循環（從現在的時間開始） */
      function setDayCycle(on: boolean): void {
        if (!on) return postfx.stopDayCycle();
        lookName.setText('日夜循環');
        const keys = (Object.keys(LOOKS) as (keyof typeof LOOKS)[]).map((k) => ({
          hour: LOOKS[k].hour,
          preset: LOOKS[k].url,
        }));
        void postfx.startDayCycle({ keys, hour: lookHour, secondsPerHour: 2 });
      }

      ui.setHandlers({
        page: () => (page = ui.require<UIStackView>('pages').selectedPage?.id ?? 'island'),
        look: (e) => setLook((e.target.id ?? '').replace('look-', '') as keyof typeof LOOKS),
        dayCycle: (e) => setDayCycle(e.checked === true),
        sculptTool: (e) => (sculptTool = e.value === 'raise' ? 'raise' : 'dig'),
        clearBalls: () => {
          for (const b of balls) w.destroy(b);
          balls.length = 0;
        },
      });

      // 點一下（不是拖曳視角）才算
      let downAt: { x: number; y: number } | null = null;
      let baked = false;
      const ground = ui.require<UILabel>('ground');
      const groundInfo = ui.require<UILabel>('groundInfo');
      const showGrid = ui.require<UIToggle>('showGrid');
      const brushRadius = ui.require<UISlider>('brushRadius');
      const move = new Vector3();
      const forward = new Vector3();

      engine.on('update', () => {
        const t = w.require(island, Terrain);
        if (t.status !== 'ready') {
          ground.setText(t.status === 'error' ? '載入失敗' : '載入中…');
          groundInfo.setText(t.status === 'error' ? String(t.error) : '');
          return;
        }
        if (!baked) {
          baked = true;
          bakeGrid();
        }
        if (gridDebug !== null) w.require(gridDebug, SceneObject).visible = showGrid.checked;

        // WASD：依攝影機的方向走；下一步太陡或水太深就不走
        const dt = engine.time.delta;
        const pos = w.require(player, Transform).position;
        const camPos = w.require(camera, Transform).position;
        forward.set(pos.x - camPos.x, 0, pos.z - camPos.z).normalize();
        move.set(0, 0, 0);
        if (input.isDown('KeyW')) move.add(forward);
        if (input.isDown('KeyS')) move.sub(forward);
        if (input.isDown('KeyA')) move.add({ x: forward.z, y: 0, z: -forward.x } as Vector3);
        if (input.isDown('KeyD')) move.add({ x: -forward.z, y: 0, z: forward.x } as Vector3);
        let blocked = false;
        if (move.lengthSq() > 0) {
          move.normalize().multiplyScalar(WALK_SPEED * dt);
          const nx = pos.x + move.x;
          const nz = pos.z + move.z;
          const h = terrain.heightAt(w, island, nx, nz);
          const tooSteep = slopeAt(island, nx, nz) > MAX_SLOPE && h > terrain.heightAt(w, island, pos.x, pos.z);
          blocked = !(h > -MAX_WADE) || tooSteep;
          if (!blocked) {
            pos.x = nx;
            pos.z = nz;
          }
        }
        // 攝影機跟著玩家：目標移到玩家身上（相對位置不變）
        const target = orbitTarget;
        camPos.x += pos.x - target.x;
        camPos.z += pos.z - target.z;
        camPos.y += pos.y - target.y;
        target.copy(pos);

        // 點地面：丟球、挖坑、堆土
        if (input.mouse.wasPressed('Left')) downAt = { x: input.pointer.x, y: input.pointer.y };
        if (input.mouse.wasReleased('Left') && downAt) {
          const moved = Math.hypot(input.pointer.x - downAt.x, input.pointer.y - downAt.y);
          downAt = null;
          const hit =
            moved < 6 ? render.pick(input.pointer.ndcX, input.pointer.ndcY, (h) => h.entity === island) : null;
          if (hit) {
            if (tool() === 'ball') dropBall(hit.point.x, hit.point.y, hit.point.z);
            else sculpt(hit.point.x, hit.point.z, tool() === 'dig');
          }
        }
        // 掉進海裡很深的球移除
        for (let i = balls.length - 1; i >= 0; i--) {
          if (w.require(balls[i], Transform).position.y < -12) w.destroy(balls.splice(i, 1)[0]);
        }

        // ───────── 面板上的數值 ─────────
        const slope = slopeAt(island, pos.x, pos.z);
        ground.setText(`${terrain.heightAt(w, island, pos.x, pos.z).toFixed(1)} 公尺　坡度 ${slope.toFixed(0)}°`);
        groundInfo.setText(
          `位置 (${pos.x.toFixed(1)}, ${pos.z.toFixed(1)})${blocked ? '　前面太陡或水太深，走不過去' : ''}`,
        );
        const counts = terrainPlugin.controller.foliageCounts(island);
        const defs = t.data?.file.foliage ?? [];
        const most = Math.max(1, ...counts);
        for (let i = 0; i < 4; i++) {
          ui.require<UILabel>(`folName${i}`).setText(defs[i]?.name ?? '—');
          ui.require<UILabel>(`folCount${i}`).setText(String(counts[i] ?? 0));
          // 草比樹多很多：長條用平方根，少的也看得出來
          ui.require<UIProgressBar>(`fol${i}`).value = Math.sqrt((counts[i] ?? 0) / most) * 100;
        }
        // 現在幾點：日夜循環的時間，或真實光影的時間（apply 漸變時太陽也在動）
        const hour = postfx.dayCycle?.hour ?? getEnvironment(render)?.hour ?? lookHour;
        if (postfx.dayCycle) lookHour = hour;
        clock.setText(`${Math.floor(hour)}:${String(Math.floor((hour % 1) * 60)).padStart(2, '0')}`);
        ui.require<UILabel>('ballCount').setText(`${balls.length} 顆`);
        const near = foxes.filter((f) => w.require(f, Transform).position.distanceTo(pos) < 6).length;
        ui.require<UILabel>('foxNear').setText(`${near} / ${foxes.length}`);
        const stuck = foxes.filter((f) => w.require(f, PathFollower).status === 'unreachable').length;
        ui.require<UILabel>('foxInfo').setText(stuck ? `${stuck} 隻到不了你那裡（太陡或在水裡）` : '都找得到路');
      });
    },
  }),
);
scenes.load(previewScene() ?? 'main');
engine.start();
