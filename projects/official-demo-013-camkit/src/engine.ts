/**
 * 引擎與外掛設定：要用哪些外掛、建立時的設定都在這裡。遊戲程式用 import { engine, world, ui, cam } from './engine' 取用。
 *
 * - 一行一個外掛，照順序安裝（有相依的在後面，例如介面要在繪製之後；不要調換順序）
 * - 不用的外掛把那一行註解掉（連同 import）：引擎不會安裝，打包時也不會包含它
 */
import { Engine, type Plugin } from '@engine/core';
import { EcsPlugin } from '@engine/ecs';
import { ScenePlugin } from '@engine/scene';
import { RenderPlugin } from '@engine/render';
import { UIPlugin } from '@engine/ui2d';
import * as ui2d from '@engine/ui2d';
import { InputPlugin } from '@engine/input';
import * as inputModule from '@engine/input';
import { PluginManager } from '@engine/plugins';
import camkit, { CamKitKey } from '@engine/packages/camkit';
import camkitModel from '@engine/packages/camkit/model';

export const engine = new Engine();

/** 安裝外掛並回傳它（一行就能建立、安裝、匯出） */
function use<T extends Plugin>(plugin: T): T {
  engine.use(plugin);
  return plugin;
}

/** 實體、元件、系統 */
export const ecs = use(new EcsPlugin());
/** 父子關係、Transform、場景管理 */
export const scenePlugin = use(new ScenePlugin());
/** 場景管理：scenes.register(…)、scenes.load('…') */
export const scenes = scenePlugin.scenes;
/** 繪製：攝影機、燈光、網格 */
export const render = use(new RenderPlugin({ background: 0x15181f, shadows: true }));
/**
 * 套件：CamKit 體感（<UICamView>、<UICamButton>、'Cam:' 綁定）。要在建立 2D 介面之前安裝：
 * UIPlugin.create 會馬上讀入 ui/scene.xml，那時就要認得這兩個元件。
 * 影像處理程式庫（約 10 MB）由套件自己載入，第一次要等幾秒。
 * autoStart: false：介面建好之後才在 main.ts 開攝影機（瀏覽器會詢問權限）；sampleButtons: false：改用範例影片時，不加影片裡的按鈕（這裡有自己的按鈕）
 * models: camkitModel：設定頁可以換成 model 模式（MediaPipe，用到時才下載）；只用 classic 的遊戲不要給，打包結果就沒有 MediaPipe 的檔案
 */
export const plugins = new PluginManager(engine, { api: { ui2d, input: inputModule } });
await plugins.install(camkit, { source: 'camera', autoStart: false, sampleButtons: false, models: camkitModel });
/** 2D 介面（public/ui 的介面檔） */
export const uiPlugin = use(await UIPlugin.create({ scene: 'ui/scene.xml' }));
/** 介面：ui.setHandlers({ … })、ui.require<UILabel>('id')、ui.toast(…) */
export const ui = uiPlugin.ui;
/** 鍵盤、滑鼠、手把、觸控（放在最後）；CamKit 的 'Cam:' 裝置裝好後自動接上 */
export const inputPlugin = use(new InputPlugin());
/** 輸入：input.actions.bind('duck', ['ArrowDown', 'Cam:duck'])… */
export const input = inputPlugin.input;

/** 遊戲世界 */
export const world = ecs.world;
/** 體感：cam.pose、cam.lean、cam.on('gesture', …) */
export const cam = world.getResource(CamKitKey)!;
