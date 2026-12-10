/**
 * CamKit 體感套件：用一般的攝影機做體感遊戲（以坐在電腦前的半身為主），不需要控制器、不需要模型檔。
 *
 * 玩家坐在離攝影機約 1 公尺的地方，用上半身玩：舉手、張開雙臂、指向、左右傾斜、往前靠／往後仰、低頭閃躲、
 * 點頭、搖頭、揮手、四個方向的滑動、斜劈、拍手、雙手方向盤（detector: 'model' 還有雙手交叉、拉弓、摸頭、摸肩膀、出拳；
 * fingers: true 再加上手形與捏），並且用手去「碰」畫面上的虛擬按鈕。遊戲只看到姿勢名稱、數字與事件；影像處理（背景相減、剪影、膚色）
 * 封裝在套件裡面：套件自己載入影像處理程式庫（opencv.js），CamKit 的 API 裡完全看不到它。
 *
 * 安裝（影像處理程式庫約 10 MB，安裝時才下載，第一次要等幾秒；detector: 'model' 用攝影機時不需要它，不下載）：
 *   import camkit, { CamKitKey } from '@engine/packages/camkit';
 *   const plugins = new PluginManager(engine, { api: engineApi });
 *   await plugins.install(camkit, { source: 'camera' });   // 'sample'：內建的範例影片，沒有攝影機也能開發
 *   const cam = world.getResource(CamKitKey)!;
 *
 * 用 detector: 'model'、fingers、handCheck 時另外 import MediaPipe 模型（約 29 MB；只用 classic 的遊戲不要 import，打包結果就沒有它）：
 *   import camkitModel from '@engine/packages/camkit/model';
 *   await plugins.install(camkit, { source: 'camera', detector: 'model', models: camkitModel });
 *
 * 遊戲也可以另外安裝 opencv 套件（@engine/packages/opencv）自己做影像處理：兩個套件共用同一份 opencv.js，只下載一次。
 *
 * 用法：
 *   cam.on('pose', (e) => console.log(e.pose));             // 'raiseRight'、'leanLeft'、'duck'…
 *   cam.on('gesture', (e) => e.gesture === 'swipeLeft' && menu.prev());
 *   player.steer(cam.steering ? cam.steer : cam.lean);       // -1～1：雙手方向盤或身體傾斜
 *   player.throttle(cam.depth);                             // -1～1：往前靠、往後仰
 *   input.actions.bind('duck', ['ArrowDown', 'Cam:duck']);  // 和鍵盤、手把一起用
 *   const bubble = cam.addButton({ id: 'b1', anchor: 'aboveRight', radius: 0.06, trigger: 'touch' });
 *
 * 介面（XML）：
 *   <UICamView id="cam" overlay="silhouette"/>
 *   <UICamButton id="start" anchor="sideRight" label="開始" trigger="dwell" onPress="startGame"/>
 *
 * 座標一律是畫面座標 0～1（左上 (0, 0)），已經套用鏡像。影像只在瀏覽器裡處理，不會上傳；
 * 攝影機要用 https 或 localhost 打開網頁。PluginManager 的 api 要有 ui2d（介面元件）、input（'Cam:' 綁定），
 * 沒給的部分不註冊；{ api: engineApi } 全部都有。
 */
import { define } from '../ecs';
import type { PluginContext } from '../plugins/PluginManager';
import { define as pluginApi } from '../plugins';
import type { UIElement } from '../ui2d';
import { loadOpenCV } from './opencv';
import { CamKitImpl } from './camkit/camkit';
import type { CV } from './camkit/cv';
import { DEFAULT_THRESHOLDS } from './camkit/defaults';
import { type CamViewElement, createCamButtonClass, createCamViewClass } from './camkit/ui';
import type { CamKit, CamKitOptions, CamKitThresholds } from './camkit/types';

export type {
  CamAnchor,
  CamBaseline,
  CamBody,
  CamButton,
  CamButtonDef,
  CamButtonEvents,
  CamDebugLayer,
  CamDetector,
  CamFingers,
  CamGesture,
  CamHand,
  CamHandShape,
  CamKit,
  CamKitEvents,
  CamKitOptions,
  CamLighting,
  CamKitThresholds,
  CamPose,
  CamSource,
  CamStatus,
  CamTrigger,
  DebugCanvas,
} from './camkit/types';
export type { CamViewElement as UICamView, CamButtonElement as UICamButton } from './camkit/ui';

/** 取得 CamKit：world.getResource(CamKitKey)（安裝 camkit 套件後才有） */
export const CamKitKey = define.resource<CamKit>('CamKit');

/** 預設的門檻（調整時只寫要改的：thresholds: { lean: 0.3 }） */
export const CAM_DEFAULT_THRESHOLDS: Readonly<CamKitThresholds> = DEFAULT_THRESHOLDS;

/** 輸入的優先度（引擎的輸入結算是 -1000）：先處理攝影機，同一幀的 'Cam:' 綁定就有結果 */
const CAM_PRIORITY = -1001;

/** 套件：安裝後 world.getResource(CamKitKey) 取得 CamKit；介面 XML 可以用 <UICamView>、<UICamButton> */
export default pluginApi.plugin<CamKitOptions>({
  name: 'camkit',
  version: '1.0.0',
  requires: ['ecs'],
  description: '體感：用攝影機辨識上半身的姿勢、揮手與滑動、虛擬按鈕（不需要模型檔）',
  async setup(ctx: PluginContext, options: CamKitOptions = {}) {
    // 影像處理程式庫（opencv.js）由套件自己載入、只在內部使用；全部共用一份，只下載一次。
    // classic 模式、範例影片安裝時就載入；model 模式用攝影機時不需要（剪影是 MediaPipe 的人像遮罩）：
    // 不載入，之後換成 classic 或範例影片時（start）才載入
    const opts = options ?? {};
    const sample = opts.source === 'sample' || opts.source === 'sampleGestures';
    let cv: CV | (() => Promise<CV>) = () => loadOpenCV() as unknown as Promise<CV>;
    if (opts.detector !== 'model' || sample) {
      try {
        cv = (await loadOpenCV()) as unknown as CV;
      } catch (err) {
        throw new Error(
          `camkit：載入影像處理程式庫失敗（${err instanceof Error ? err.message : String(err)}），請檢查網路後重試`,
        );
      }
    }
    const cam = new CamKitImpl(cv, opts);
    ctx.setResource(CamKitKey, cam);
    ctx.onDispose(() => cam.dispose());

    // 輸入：'Cam:<姿勢>'、'Cam:<手勢>'、'Cam:button:<id>'。
    // InputPlugin 通常在 2D 介面之後才安裝（套件要在介面之前裝）：還沒有時，之後每幀再試
    const inputApi = ctx.optionalApi('input');
    let attached = !inputApi;
    const attach = () => {
      const input = inputApi && ctx.world.getResource(inputApi.InputKey);
      if (!inputApi || !input) return;
      attached = true;
      const buttons = new inputApi.ButtonSet();
      cam.device = buttons;
      ctx.onDispose(input.registerDevice('Cam', buttons));
    };
    attach();

    // 介面元件
    const ui2d = ctx.optionalApi('ui2d');
    if (ui2d) {
      const View = createCamViewClass(ui2d.UICanvas, cam);
      const isView = (el: UIElement): el is CamViewElement => el instanceof View;
      ctx.registerUIComponent('UICamView', View);
      ctx.registerUIComponent('UICamButton', createCamButtonClass(ui2d.UIButton, cam, isView));
    }

    ctx.on(
      'input',
      (time) => {
        if (!attached) attach();
        cam.tick(time.unscaledDelta, time.unscaledElapsed);
      },
      CAM_PRIORITY,
    );
    if (options?.autoStart !== false) await cam.start();
  },
});
