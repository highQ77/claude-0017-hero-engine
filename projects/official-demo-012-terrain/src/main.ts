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
import { OrbitControl, SceneObject, spawn } from '@engine/render';
import { Collider, RigidBody } from '@engine/physics';
import { NavGrid, PathFollower, SteeringAgent } from '@engine/ai';
import { StickToTerrain, Terrain, applyHeightBrush, terrain } from '@engine/terrain';
import type { UIButton, UILabel, UIToggle } from '@engine/ui2d';
import { ai, engine, input, render, scenes, terrainPlugin, ui, world } from './engine';

/** 走路的速度（公尺／秒） */
const WALK_SPEED = 7;
/** 玩家走得上去的最大坡度（度） */
const MAX_SLOPE = 38;
/** 最深能走進多深的水（公尺） */
const MAX_WADE = 0.5;
/** 最多同時幾顆球 */
const MAX_BALLS = 40;

type Tool = 'ball' | 'dig' | 'raise';
const TOOL_NAMES: Record<Tool, string> = { ball: '丟球', dig: '挖坑', raise: '堆土' };
let tool: Tool = 'ball';

function setTool(t: Tool): void {
  tool = t;
  for (const k of Object.keys(TOOL_NAMES) as Tool[])
    ui.get<UIButton>(`tool-${k}`)?.setText(k === t ? `● ${TOOL_NAMES[k]}` : TOOL_NAMES[k]);
}
ui.setHandlers({
  toolBall: () => setTool('ball'),
  toolDig: () => setTool('dig'),
  toolRaise: () => setTool('raise'),
});
setTool('ball');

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
          { x, z, radius: 5, strength: 6, falloff: 0.7 },
          0.5,
        );
        terrainPlugin.controller.refresh(island, rect);
        bakeGrid();
      }

      // 點一下（不是拖曳視角）才算
      let downAt: { x: number; y: number } | null = null;
      let baked = false;
      const info = ui.require<UILabel>('info');
      const foliageLabel = ui.require<UILabel>('foliage');
      const showGrid = ui.require<UIToggle>('showGrid');
      const move = new Vector3();
      const forward = new Vector3();

      engine.on('update', () => {
        const t = w.require(island, Terrain);
        if (t.status !== 'ready') {
          info.setText(t.status === 'error' ? `地形載入失敗：${t.error}` : '載入地形中…');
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
            if (tool === 'ball') dropBall(hit.point.x, hit.point.y, hit.point.z);
            else sculpt(hit.point.x, hit.point.z, tool === 'dig');
          }
        }
        // 掉進海裡很深的球移除
        for (let i = balls.length - 1; i >= 0; i--) {
          if (w.require(balls[i], Transform).position.y < -12) w.destroy(balls.splice(i, 1)[0]);
        }

        const slope = slopeAt(island, pos.x, pos.z);
        const near = foxes.filter((f) => w.require(f, Transform).position.distanceTo(pos) < 6).length;
        info.setText(
          `位置 (${pos.x.toFixed(1)}, ${pos.z.toFixed(1)})　高度 ${terrain.heightAt(w, island, pos.x, pos.z).toFixed(1)} 公尺　` +
            `坡度 ${slope.toFixed(0)}°${blocked ? '（走不過去）' : ''}\n` +
            `工具：${TOOL_NAMES[tool]}　球 ${balls.length} 顆　狐狸在旁邊：${near} 隻`,
        );
        const counts = terrainPlugin.controller.foliageCounts(island);
        const names = t.data?.file.foliage.map((f) => f.name) ?? [];
        foliageLabel.setText(`植被：${counts.map((n, i) => `${names[i]} ${n}`).join('、')}`);
      });
    },
  }),
);
scenes.load(previewScene() ?? 'main');
engine.start();
