/**
 * 引擎與外掛設定：要用哪些外掛、建立時的設定都在這裡。遊戲程式用 import { engine, world, ui, ai } from './engine' 取用。
 *
 * - 一行一個外掛，照順序安裝（有相依的在後面，例如介面要在繪製之後；不要調換順序）
 * - 不用的外掛把那一行註解掉（連同 import）：引擎不會安裝，打包時也不會包含它
 * - 程序生成（@engine/procgen）不是外掛：直接 import 函式來用（loadProcgen、RoadGraph…）
 */
import { Engine, type Plugin } from '@engine/core';
import { EcsPlugin } from '@engine/ecs';
import { ScenePlugin } from '@engine/scene';
import { RenderPlugin } from '@engine/render';
import { AssetPlugin } from '@engine/assets';
import { UIPlugin } from '@engine/ui2d';
import { InputPlugin } from '@engine/input';
import { AIPlugin } from '@engine/ai';

export const engine = new Engine();

/** 安裝外掛並回傳它（一行就能建立、安裝、匯出） */
function use<T extends Plugin>(plugin: T): T {
  engine.use(plugin);
  return plugin;
}

/** 實體、元件、系統：ecs.each(…)、ecs.addSystem(…) */
export const ecs = use(new EcsPlugin());
/** 父子關係、Transform、場景管理 */
export const scenePlugin = use(new ScenePlugin());
/** 場景管理：scenes.register(…)、scenes.load('…') */
export const scenes = scenePlugin.scenes;
/** 繪製：攝影機、燈光、網格 */
export const render = use(new RenderPlugin({ background: 0x0d0f13, shadows: true }));
/** 資源載入（預製物件裡的模型、貼圖） */
export const assetPlugin = use(new AssetPlugin());
/** AI：找路（ai.navGrid = …）、轉向、跟著路線走 */
export const ai = use(new AIPlugin());
/** 2D 介面（public/ui 的介面檔） */
export const uiPlugin = use(await UIPlugin.create({ scene: 'ui/scene.xml' }));
/** 介面：ui.setHandlers({ … })、ui.require<UILabel>('id') */
export const ui = uiPlugin.ui;
/** 鍵盤、滑鼠、手把、觸控（放在最後：點到介面的不會傳給遊戲） */
export const inputPlugin = use(new InputPlugin());
/** 輸入：input.isDown('KeyW') */
export const input = inputPlugin.input;

/** 遊戲世界 */
export const world = ecs.world;
