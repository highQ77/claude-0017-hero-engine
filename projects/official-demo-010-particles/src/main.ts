/**
 * official-demo-010-particles：粒子特效。
 *
 * 特效用粒子編輯器（/p-editor）做，存在 public/particles/*.particle.json；
 * 場景檔 public/scenes/main.xml 用 ParticleFx 元件指向它們（3D 場景編輯器可以編輯、拖曳 .particle.json 進來）。
 * 這裡示範程式的部分：
 *   - 點地面：loadParticleEffect ＋ spawnParticleEffect 在那裡放一個爆炸（一次性，播完自動清掉）
 *   - 「引爆」：play.particleFx 讓場景裡的爆炸台從頭再播
 *   - 營火的下拉選單：改 ParticleFx 的 src 換成另一個特效
 *   - 彗星：特效掛在移動的物件上，粒子在世界空間拖出軌跡
 *   - 光暈開關、目前的粒子數
 */
import type { Entity } from '@engine/ecs';
import { Vector3 } from '@engine/math';
import { ParticleFx, loadParticleEffect, play, spawnParticleEffect } from '@engine/particles';
import { OrbitControl, spawn } from '@engine/render';
import { Transform, create, load, previewScene } from '@engine/scene';
import type { UILabel, UISelect, UIToggle } from '@engine/ui2d';
import { engine, input, particlePlugin, postfx, render, scenes, ui, world } from './engine';

/** 點地面放的爆炸（先載入：點下去馬上就有，貼圖也已經載好） */
const boom = await loadParticleEffect('particles/explosion.particle.json');

/** 場景裡的實體（setup 時填入） */
let campfire: Entity | undefined;
let bomb: Entity | undefined;
let comet: Entity | undefined;
let ground: Entity | undefined;
let cometFlying = true;
let cometAngle = 0;

scenes.register(
  create.sceneFromFile('main', await load.sceneFile('scenes/main.xml'), {
    setup(w, spawned) {
      spawn.grid(w, { size: 24, divisions: 24, color: '#4a566b', centerColor: '#5d6a80', position: [0, 0.005, 0] });
      spawned.add('camera', OrbitControl, {
        target: new Vector3(0, 0.8, 0),
        minDistance: 4,
        maxDistance: 22,
        maxPolarAngle: Math.PI / 2 - 0.05,
        damping: 0.08,
      });
      campfire = spawned.entities.get('campfire-fx');
      bomb = spawned.entities.get('bomb-fx');
      comet = spawned.entities.get('comet');
      ground = spawned.entities.get('ground');
    },
    teardown() {
      campfire = bomb = comet = ground = undefined;
    },
  }),
);
scenes.load(previewScene() ?? 'main');

// ───────── 介面 ─────────

ui.setHandlers({
  /** 爆炸台從頭再播一次 */
  detonate: () => {
    if (bomb !== undefined) play.particleFx(world, bomb);
  },
  /** 營火換成另一個特效：改 src 就好（空字串是關掉） */
  campfire: () => {
    const name = ui.require<UISelect>('campfire').value;
    const fx = campfire !== undefined ? world.get(campfire, ParticleFx) : undefined;
    if (fx) fx.src = name ? `particles/${name}.particle.json` : '';
  },
  bloom: () => {
    postfx.settings.bloom.enabled = ui.require<UIToggle>('bloom').checked;
  },
  comet: () => {
    cometFlying = ui.require<UIToggle>('comet').checked;
  },
});

// ───────── 點地面放爆炸 ─────────

/** 點一下畫面（按下到放開幾乎沒移動）；拖曳是轉動視角，不算點擊 */
let press: { x: number; y: number } | null = null;
function clicked(): boolean {
  if (input.wasPressed('Mouse:Left')) press = { x: input.pointer.x, y: input.pointer.y };
  if (!input.wasReleased('Mouse:Left') || !press) return false;
  const moved = Math.hypot(input.pointer.x - press.x, input.pointer.y - press.y);
  press = null;
  return moved < 6;
}

engine.on('update', (time) => {
  if (clicked() && ground !== undefined) {
    const hit = render.pick(input.pointer.ndcX, input.pointer.ndcY, (h) => h.entity === ground);
    if (hit) spawnParticleEffect(world, boom, { position: { x: hit.point.x, y: 0.3, z: hit.point.z } });
  }

  // 彗星繞著場景飛（上下起伏）；特效是它的子實體，粒子留在世界空間拖出軌跡
  if (comet !== undefined && cometFlying) {
    cometAngle += time.delta * 0.6;
    const t = world.get(comet, Transform);
    t?.position.set(Math.cos(cometAngle) * 6.5, 2.6 + Math.sin(cometAngle * 3) * 0.6, Math.sin(cometAngle) * 6.5);
  }
});

// 目前的粒子數（每 0.25 秒更新）
engine.timers.every(0.25, () => {
  ui.get<UILabel>('stats')?.setText(
    `${particlePlugin.controller.totalParticles} 顆粒子・${Math.round(engine.time.fps)} FPS`,
  );
});

engine.start();
