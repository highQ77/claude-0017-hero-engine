/**
 * CamKit 的公開型別。這裡完全不出現 opencv.js：遊戲只看到數字、姿勢名稱與事件，
 * 影像處理（opencv）是套件內部的事，之後換成別的偵測方式（例如 MediaPipe）遊戲也不用改。
 *
 * 座標一律是「畫面座標」0～1：左上 (0, 0)、右下 (1, 1)，已經套用鏡像（看到的畫面就是這個座標）。
 */
import type { CamKitModels } from './model';

/** 狀態：idle（還沒開始）→ starting（開攝影機）→ learning（學背景，請離開座位）→ waiting（沒有坐著的人）→ calibrating（請坐好不動）→ tracking（辨識中）；error：出錯了（看 error） */
export type CamStatus = 'idle' | 'starting' | 'learning' | 'waiting' | 'calibrating' | 'tracking' | 'error';

/**
 * 持續的姿勢（連續 holdTime 秒才確認）。左右以玩家自己為準（鏡像時玩家的右手在畫面右邊）。
 * crossArms、drawBowLeft／drawBowRight、touchHead、touchShoulders 要用身體關鍵點，只有 detector: 'model' 有
 */
export type CamPose =
  | 'none'
  | 'neutral'
  | 'raiseLeft'
  | 'raiseRight'
  | 'raiseBoth'
  | 'armsOpen'
  | 'pointLeft'
  | 'pointRight'
  | 'leanLeft'
  | 'leanRight'
  | 'leanForward'
  | 'leanBack'
  | 'duck'
  | 'crossArms'
  | 'drawBowLeft'
  | 'drawBowRight'
  | 'touchHead'
  | 'touchShoulders';

/**
 * 一次性的動作：
 * - swipeLeft／swipeRight／swipeUp／swipeDown：往畫面左、右、上、下滑動
 * - slash：斜劈（從頭頂上方斜斜往下揮，方向在事件的 direction）
 * - wave：在頭頂附近揮手
 * - nod／shake：點頭、搖頭
 * - duck：從坐好低頭閃躲的那一刻；raiseLeft／raiseRight／raiseBoth：舉手的那一刻
 * - clap：雙手拍掌（每拍一下一次）
 * - punch：出拳（手往鏡頭快速推出去；只有 detector: 'model'）
 * - pinch：拇指和食指捏一下（要 fingers: true）
 */
export type CamGesture =
  | 'swipeLeft'
  | 'swipeRight'
  | 'swipeUp'
  | 'swipeDown'
  | 'slash'
  | 'wave'
  | 'nod'
  | 'shake'
  | 'duck'
  | 'raiseLeft'
  | 'raiseRight'
  | 'raiseBoth'
  | 'clap'
  | 'punch'
  | 'pinch';

/** 手形（fingers: true 時；cam.fingers）：張開、握拳、比一（食指）、比 V、比讚、其他 */
export type CamHandShape = 'none' | 'open' | 'fist' | 'point' | 'victory' | 'thumbsUp' | 'other';

/**
 * 虛擬按鈕的觸發方式：touch（剪影碰到）、wave（在按鈕上揮動）、dwell（任何一隻舉起的手停留：游標、左手、右手）、
 * pinch（手指在按鈕上捏一下；要 fingers: true）
 */
export type CamTrigger = 'touch' | 'wave' | 'dwell' | 'pinch';

/** 跟著玩家擺放的位置（依坐好時的頭和肩寬算出；Left／Right 是畫面的左、右邊） */
export type CamAnchor = 'aboveLeft' | 'aboveRight' | 'shoulderLeft' | 'shoulderRight' | 'sideLeft' | 'sideRight';

/** drawDebug 畫的圖層 */
export type CamDebugLayer = 'silhouette' | 'head' | 'baseline' | 'sides' | 'hand' | 'buttons' | 'skeleton' | 'fingers';

/**
 * 偵測方式：
 * - classic（預設）：背景相減找人、膚色找手。不用下載模型、小、快；開始時座位要是空的、怕光線變化與暖色燈光
 * - model：身體關鍵點模型（MediaPipe Pose）找人與手。不用學背景、不怕光線與長袖，手交叉也分得出左右；
 *   第一次要下載約 21 MB（模型與執行環境），比較慢的電腦每秒處理的次數會少一些
 */
export type CamDetector = 'classic' | 'model';

/**
 * 影像來源：'camera'（攝影機）、'sample'（內建的範例影片：基本的姿勢、手勢、按鈕）、
 * 'sampleGestures'（第二支範例影片：點頭、搖頭、前後、上下滑動、指向、方向盤、斜劈、交叉、拉弓、摸頭、摸肩、出拳、手形與捏）、
 * 影片、畫布或 MediaStream
 */
export type CamSource = 'camera' | 'sample' | 'sampleGestures' | HTMLVideoElement | HTMLCanvasElement | MediaStream;

/** 坐好時的基準（校正後才有） */
export interface CamBaseline {
  /** 頭頂（畫面座標 y） */
  top: number;
  /** 頭的位置（畫面座標 x） */
  headX: number;
  /** 肩寬 S：坐好、雙手放下時的剪影寬度（佔畫面寬的比例） */
  width: number;
}

/** 這一格看到的身體（沒有人時 cam.body 是 null） */
export interface CamBody {
  /** 剪影的外框（畫面座標） */
  box: { x: number; y: number; width: number; height: number };
  /** 頭頂（y） */
  top: number;
  /** 頭的位置（x；傾斜時跟著移動） */
  headX: number;
  /** 頭兩側的最高點（y；舉起的手）。Left／Right 是畫面的左右；那一側沒有剪影時是 1 */
  sideTop: { left: number; right: number };
  /** 剪影面積佔畫面的比例 */
  area: number;
  /** 剪影碰到畫面底邊（坐著，半身） */
  seated: boolean;
  /**
   * 兩肩（detector: 'model'、兩肩都看得清楚時才有；畫面座標，已鏡像）：中點 x、y 與兩肩的距離（畫面寬的比例）。
   * 不受手臂、舉手、頭歪影響，量玩家的遠近、左右比剪影穩定
   */
  shoulders?: { x: number; y: number; width: number };
}

/** 手（cam.hand 游標、cam.hands.left／right 左右手） */
export interface CamHand {
  /** 找到手 */
  found: boolean;
  /** 手舉到肩膀附近以上（手放在桌上時是 false，游標停用，不會誤觸） */
  active: boolean;
  /** 平滑後的位置（畫面座標 x） */
  x: number;
  /** 平滑後的位置（畫面座標 y） */
  y: number;
  /** 怎麼找到的：skin（膚色，classic）、pose（身體關鍵點，model）、hand（只用手部模型，handsOnly） */
  source: 'skin' | 'pose' | 'hand';
}

/** 一隻手的手指（cam.fingers.left／right；fingers: true 時才有） */
export interface CamFingers {
  /** 找到手 */
  found: boolean;
  /** 手心的位置（畫面座標） */
  x: number;
  y: number;
  /** 手形（連續 0.15 秒才確認） */
  shape: CamHandShape;
  /** 伸直的手指：拇指、食指、中指、無名指、小指 */
  extended: readonly [boolean, boolean, boolean, boolean, boolean];
  /** 伸直的手指數 0～5 */
  count: number;
  /** 拇指和食指捏著 */
  pinch: boolean;
  /** 捏的位置（拇指尖和食指尖的中間，畫面座標）；也是 pinch 按鈕的游標 */
  pinchX: number;
  pinchY: number;
}

/** 門檻（S = 肩寬，W、H = 畫面寬高）。用比例表示，坐得遠近不同、處理解析度不同都不用改 */
export interface CamKitThresholds {
  /** 外框寬度超過幾個 S 算張開雙臂，預設 1.8 */
  armsOpen: number;
  /** 頭兩側的點比頭頂高幾個 S 算舉手，預設 0.15 */
  raise: number;
  /** 頭頂比基準低幾個 S 算低頭閃躲，預設 0.3 */
  duck: number;
  /** 頭的位置左右移動幾個 S 算傾斜，預設 0.22 */
  lean: number;
  /** 單手伸到旁邊幾個 S（從頭的位置算；手伸出畫面也算）算指向，另一側不能超過 0.75 S，預設 1.1 */
  point: number;
  /** 往前靠：頭的寬度比坐好時大幾成，預設 0.12 */
  leanForward: number;
  /** 往後仰：頭的寬度比坐好時小幾成，預設 0.07 */
  leanBack: number;
  /** 點頭、搖頭：頭來回擺動至少幾個 S，預設 0.04 */
  headShakeMin: number;
  /** 點頭、搖頭：擺動超過幾個 S 就不算（傾斜、低頭），預設 0.25 */
  headShakeMax: number;
  /** 點頭、搖頭：來回穿越中間位置（中位數）幾次，預設 3 */
  headShakeCrossings: number;
  /** 點頭、搖頭：看最近幾秒，預設 1.5 */
  headShakeTime: number;
  /** 上下滑動：0.4 秒內移動超過畫面高的比例，預設 0.28 */
  swipeUpDistance: number;
  /** 斜劈：水平移動超過畫面寬的比例，預設 0.2 */
  slashDistance: number;
  /** 斜劈：要在幾秒內揮完，預設 0.45 */
  slashTime: number;
  /** 方向盤：兩手連線轉幾度時 cam.steer 是 ±1，預設 45 */
  steerAngle: number;
  /** 出拳：手腕往鏡頭移動超過幾個 S（0.3 秒內），預設 0.3 */
  punchDepth: number;
  /** 捏：拇指尖和食指尖的距離小於手掌長的比例算捏住，預設 0.25（放開要超過 0.4） */
  pinchClose: number;
  /** 頭的範圍（左右各幾個 S），預設 0.3 */
  headSide: number;
  /** 找頭頂的範圍（左右各幾個 S），預設 0.12 */
  headCore: number;
  /** 一格內頭頂往上跳超過幾個 S 就當成手（沿用上一格的頭頂），預設 0.12（每秒 30 格時；處理次數少時依兩格的間隔放大） */
  headJump: number;
  /** 坐好不動幾秒後校正，預設 0.5（至少 5 格） */
  calibrateTime: number;
  /** 連續幾秒看不到人算離開（清掉基準），預設 0.5（至少 3 格） */
  leaveTime: number;
  /** 滑動：0.5 秒內水平移動超過畫面寬的比例，預設 0.18 */
  swipeDistance: number;
  /** 滑動：垂直移動不超過畫面高的比例，預設 0.08 */
  swipeVertical: number;
  /** 滑動：看最近幾秒，預設 0.5 */
  swipeTime: number;
  /** 滑動：相鄰格同方向的比例，預設 0.8 */
  swipeSteady: number;
  /** 像一隻手：移動區域的上下分散小於畫面高的比例，預設 0.08 */
  handSpreadY: number;
  /** 像一隻手：移動區域的左右分散小於畫面寬的比例，預設 0.15 */
  handSpreadX: number;
  /** 移動區域的最小面積（佔畫面的比例），預設 0.0017 */
  handMinArea: number;
  /** 移動區域的最大面積（佔畫面的比例），預設 0.052 */
  handMaxArea: number;
  /** 滑動只看畫面上面的比例（手放在桌上時前臂在底部動），預設 0.7 */
  swipeRegion: number;
  /** 揮手要在畫面上面的比例內（頭頂附近），預設 0.4 */
  waveRegion: number;
  /** 揮手：左右穿越平均位置幾次，預設 4 */
  waveCrossings: number;
  /** 揮手：看最近幾秒，預設 1.5 */
  waveTime: number;
  /** 拍手：兩手先分開超過幾個 S，預設 0.6 */
  clapOpen: number;
  /** 拍手：兩手距離小於幾個 S 算合起來，預設 0.25 */
  clapClose: number;
  /** 拍手：分開後幾秒內合起來才算，預設 0.6 */
  clapTime: number;
  /** 按鈕 touch：剪影重疊比例，預設 0.2 */
  touch: number;
  /** 按鈕 wave：能量的衰減（每格乘上），預設 0.8 */
  energyDecay: number;
  /** 按鈕 wave：能量超過多少觸發，預設 0.6 */
  energyTrigger: number;
  /** 按鈕 wave：前後格亮度差多少算變化（0～255），預設 15 */
  diffThreshold: number;
  /** 按鈕 dwell：停留幾秒，預設 1.2 */
  dwell: number;
  /** 按鈕觸發後的冷卻（秒），預設 1 */
  cooldown: number;
  /** 手的游標：手在肩膀下方幾個臉寬以內才啟用，預設 0.8 */
  activeBelowShoulder: number;
  /** 臉的最小面積（佔畫面的比例），預設 0.0023（480×360 時約 400 像素） */
  faceMinArea: number;
  /**
   * 背景跟著慢慢變（秒）：人以外的地方，新的樣子（光線慢慢變、被移動的椅子）約這麼久就當成背景，預設 10；
   * 0 時學完就不再更新。人（最大的剪影）放大一圈的範圍不學，坐著不動也不會被學進去
   */
  backgroundAdapt: number;
  /** 光線大變化：剪影佔畫面超過這個比例，預設 0.6 */
  lightArea: number;
  /** 光線大變化持續幾秒就自動重新學背景（autoRelearn），預設 2 */
  lightTime: number;
}

/** 光線處理的狀態（cam.lighting） */
export interface CamLighting {
  /** 攝影機的自動曝光、白平衡鎖住了（攝影機不支援、不是攝影機時 false） */
  readonly exposureLocked: boolean;
  /** 這一格的亮度補償倍率（1：沒有補償；大於 1：畫面比學背景時暗，補亮） */
  readonly gain: number;
  /** 光線突然大變化（剪影佔畫面一大半）；持續 lightTime 秒會自動重新學背景 */
  readonly changed: boolean;
}

/** 安裝 camkit 套件的設定 */
export interface CamKitOptions {
  /** 影像來源：'camera'（預設）、'sample'（內建的範例影片，沒有攝影機也能開發、測試）、影片、畫布、MediaStream */
  source?: CamSource;
  /**
   * 偵測方式：'classic'（預設，背景相減＋膚色）或 'model'（身體關鍵點模型，用到時才下載）。
   * model 播範例影片時用影片腳本的骨架（程式畫的人形模型認不出來），不下載模型
   */
  detector?: CamDetector;
  /**
   * 攝影機：deviceId（listCameras 列出）、解析度（預設 640×480）、frameRate（每秒幾格，攝影機支援時才有用；
   * 不設定時由攝影機決定，通常 30）。每秒格數多，拿到的畫面比較新、手的延遲比較少（處理次數還是照 rate）
   */
  camera?: { deviceId?: string; width?: number; height?: number; frameRate?: number };
  /** 鏡像（像照鏡子）：預設 camera、MediaStream 時 true，其他 false */
  mirror?: boolean;
  /** 處理用的解析度（寬，像素），預設 480：越小越快，門檻都是比例 */
  processWidth?: number;
  /** 每秒處理幾次，預設 30；只影響效能與辨識的細緻程度，各種時間（學背景、校正、姿勢確認、停留…）都用秒數計算 */
  rate?: number;
  /** 學習背景幾秒，預設 1.3（至少 20 格；這段時間座位要是空的） */
  learnTime?: number;
  /**
   * 開始學背景前倒數幾秒，讓玩家離開座位（開始時、relearn() 時）。預設：攝影機 3 秒；範例影片 0（影片開頭本來就是空位）。
   * 倒數時不處理畫面，提示是「請離開座位，3 秒後開始學背景」
   */
  learnDelay?: number;
  /** 姿勢要連續幾秒才確認，預設 0.2（至少 3 格） */
  holdTime?: number;
  /** 各種門檻（只寫要改的） */
  thresholds?: Partial<CamKitThresholds>;
  /** 內建的提示（請離開座位、請坐好不動…，由 <UICamView> 顯示），預設 true */
  prompts?: boolean;
  /** 安裝後自動開始，預設 true；false 時要自己呼叫 cam.start() */
  autoStart?: boolean;
  /**
   * 來源是範例影片時，自動加上影片裡用到的虛擬按鈕，預設 true：左上、右上的揮動按鈕（sample:waveLeft、sample:waveRight；左右以預設的鏡像畫面為準）、
   * 停留按鈕「開始」「下一頁」（sample:start、sample:next）、頭頂兩側的泡泡（sample:bubbleLeft、sample:bubbleRight）；
   * 第二支範例影片 'sampleGestures' 是捏一下的按鈕 sample:pinch。
   * 和一般的按鈕一樣有 button 事件與 'Cam:button:sample:start' 綁定；換成別的來源時拿掉
   */
  sampleButtons?: boolean;
  /**
   * 學背景時鎖住攝影機的自動曝光與白平衡，預設 true（人坐進來時攝影機不會自己把整個畫面調亮調暗）。
   * 倒數時放開（讓攝影機適應現在的光線），開始學背景時鎖住；攝影機不支援時略過
   */
  lockExposure?: boolean;
  /** 亮度補償：整個畫面變亮變暗（自動曝光、開一盞燈）時拉回學背景時的亮度，預設 true */
  compensateBrightness?: boolean;
  /** 光線大變化（開關燈、拉窗簾）持續 lightTime 秒時自動重新學背景（一樣先倒數），預設 true；false 時只提示 */
  autoRelearn?: boolean;
  /**
   * 辨識手指（cam.fingers：手形、捏一下、pinch 按鈕），預設 false。另外載入手部模型（MediaPipe Hand Landmarker，
   * 約 7.8 MB，用到時才下載；classic、model 都可以用），每一格會多花一些時間。範例影片用影片腳本的手指，不下載模型
   */
  fingers?: boolean;
  /**
   * detector: 'model' 時，用手部模型確認手真的在畫面裡、左右是對的（cam.hands），預設 false。
   * 身體模型看不到手時（放下到畫面外、被身體擋住）還是會猜一個位置，左右也偶爾標反；開了之後
   * 手部模型看到才算出現、約 0.5 秒沒看到就算不在（單手、雙手、都不在都分得清楚），左右看手接在哪一隻手臂的手肘上（顏色不會互換）。
   * 和 fingers 共用同一個手部模型（約 7.8 MB，用到時才下載），每一格會多跑一次推論（在 Worker 裡）。範例影片不用
   */
  handCheck?: boolean;
  /**
   * 手部模型只看手附近（handCheck、fingers 用到手部模型時才有用；攝影機、影片、畫布才有）：從身體模型的手腕、手肘
   * 推估每隻手在哪裡，從原始解析度的畫面切出那一塊放大給手部模型（兩塊疊成一張，一次送出，各自追蹤一隻手）。
   * 手在畫面裡變大，比較小、在畫面邊緣、舉到畫面上緣的手比較認得出來，手指的位置也比較準。
   * 每 8 次、或不知道手在哪裡時看整個畫面。手部模型多載入兩個偵測器，推論約多一倍（在 Worker 裡）
   */
  handFocus?: boolean;
  /**
   * MediaPipe（detector: 'model' 與 fingers）在 Web Worker 裡偵測，預設 true：推論不佔遊戲的每一幀，
   * 每一格的結果晚一點（推論的時間）才出來。瀏覽器不能用時自動改在主執行緒上。false 時一律在主執行緒上（偵錯、比較用）
   */
  modelWorker?: boolean;
  /**
   * classic 模式的影像處理（背景相減、形態學、輪廓、膚色、按鈕量測）在 Web Worker 裡做，預設 true：
   * 不佔遊戲的每一幀，每一格的結果晚一點（處理的時間）才出來；按鈕量的是送出那一格時的位置。
   * Worker 第一次要另外載入一份 opencv.js（瀏覽器有快取）。範例影片、model 模式一律在主執行緒上；
   * 瀏覽器不能用時自動改在主執行緒上。false 時一律在主執行緒上（偵錯、比較用）
   */
  visionWorker?: boolean;
  /**
   * MediaPipe 模型：用 detector: 'model'（含之後 setDetector('model')）、fingers 或 handCheck 時要給
   * （import camkitModel from '@engine/packages/camkit/model'，傳 models: camkitModel）。
   * 沒給時打包結果裡沒有 MediaPipe 的檔案（約 29 MB）；要用模型卻沒給，cam.start() 時 status 變成 'error'。
   * 範例影片用影片腳本的骨架與手指，不需要
   */
  models?: CamKitModels;
}

/** 虛擬按鈕的設定 */
export interface CamButtonDef {
  /** 名稱（綁定 'Cam:button:<id>'、cam.button(id)） */
  id: string;
  /** 顯示的文字（<UICamView> 畫按鈕時用；沒有時不寫字） */
  label?: string;
  /** 中心（畫面座標 x）；有 anchor 時由 anchor 決定 */
  x?: number;
  /** 中心（畫面座標 y） */
  y?: number;
  /** 跟著玩家擺放（校正、重新校正時自動更新位置；校正前不作用） */
  anchor?: CamAnchor;
  /** 方形按鈕的寬（畫面寬的比例），預設 0.2 */
  width?: number;
  /** 方形按鈕的高（畫面高的比例），預設 0.2 */
  height?: number;
  /** 圓形按鈕的半徑（畫面寬的比例）；有寫時是圓形 */
  radius?: number;
  /** 觸發方式，預設 'touch' */
  trigger?: CamTrigger;
  /** 觸發後幾秒內不再觸發，預設 thresholds.cooldown（1 秒） */
  cooldown?: number;
  /** dwell：停留幾秒，預設 thresholds.dwell */
  dwell?: number;
  /** touch：重疊比例，預設 thresholds.touch */
  touchRatio?: number;
  /** wave：能量門檻，預設 thresholds.energyTrigger */
  energy?: number;
  /** 是否啟用，預設 true */
  enabled?: boolean;
}

/** 虛擬按鈕的事件 */
export interface CamButtonEvents {
  /** 觸發 */
  press: { button: CamButton };
  /** 開始碰到、游標移進來 */
  enter: { button: CamButton };
  /** 離開 */
  leave: { button: CamButton };
}

/** 虛擬按鈕（cam.addButton 傳回） */
export interface CamButton {
  /** 名稱 */
  readonly id: string;
  /** 目前的設定 */
  readonly def: Readonly<CamButtonDef>;
  /** 目前的中心 x（畫面座標；anchor 還沒校正時是 NaN） */
  readonly x: number;
  /** 目前的中心 y（畫面座標） */
  readonly y: number;
  /** 觸發方式 */
  readonly trigger: CamTrigger;
  /** 0～1：dwell 的圓環、wave 的能量條、touch 的重疊程度 */
  readonly progress: number;
  /** 有人碰到、游標在上面 */
  readonly hover: boolean;
  /** 這一次處理剛觸發 */
  readonly pressed: boolean;
  /** 冷卻中（剛觸發、或呼叫了 cooldown()） */
  readonly coolingDown: boolean;
  /** 位置已經決定（有 anchor 時要校正後才有），而且啟用中 */
  readonly active: boolean;
  /**
   * 修改設定（移動、改大小、換觸發方式；遊戲裡會動的泡泡）
   * @param def 要改的欄位
   */
  set(def: Partial<Omit<CamButtonDef, 'id'>>): void;
  /**
   * 幾秒內不觸發（例如泡泡破掉後 2 秒才出現）
   * @param seconds 秒
   */
  cooldown(seconds: number): void;
  /**
   * 收聽按鈕的事件，傳回取消收聽的函式
   * @param type press（觸發）、enter（碰到）、leave（離開）
   * @param fn 處理函式
   */
  on<K extends keyof CamButtonEvents>(type: K, fn: (e: CamButtonEvents[K]) => void): () => void;
  /**
   * 取消收聽
   * @param type 事件名稱
   * @param fn 當初傳給 on 的函式
   */
  off<K extends keyof CamButtonEvents>(type: K, fn: (e: CamButtonEvents[K]) => void): void;
}

/** CamKit 的事件 */
export interface CamKitEvents {
  /** 狀態改變 */
  status: { status: CamStatus; previous: CamStatus };
  /** 校正完成（記下坐好時的基準） */
  calibrated: { baseline: CamBaseline };
  /** 確認的姿勢改變 */
  pose: { pose: CamPose; previous: CamPose };
  /**
   * 一次性的動作；x、y 是動作的位置（畫面座標）。hand：哪一隻手（punch、pinch；以玩家為準）；
   * direction：揮的方向（slash；畫面座標的單位向量，例如往左下是 x < 0、y > 0）
   */
  gesture: {
    gesture: CamGesture;
    x?: number;
    y?: number;
    hand?: 'left' | 'right';
    direction?: { x: number; y: number };
  };
  /** 手形改變（fingers: true 時） */
  handShape: { hand: 'left' | 'right'; shape: CamHandShape; previous: CamHandShape };
  /** 虛擬按鈕觸發 */
  button: { id: string; button: CamButton; trigger: CamTrigger };
  /** 有人坐進來 */
  enter: Record<string, never>;
  /** 人離開（基準清掉，換人要重新校正） */
  leave: Record<string, never>;
  /** 重新學背景（manual：呼叫 relearn()；light：光線大變化自動重新學） */
  relearn: { reason: 'manual' | 'light' };
  /** 提示改變（null：沒有提示） */
  prompt: { prompt: string | null };
}

/** 體感：world.getResource(CamKitKey) 取得 */
export interface CamKit {
  /** 狀態 */
  readonly status: CamStatus;
  /** 出錯時的說明（例如「沒有攝影機的權限」），沒有錯誤時是 null */
  readonly error: string | null;
  /** 目前給玩家的提示（「請離開座位，正在學習背景」…）；沒有提示或 prompts: false 時是 null */
  readonly prompt: string | null;
  /** 開始學背景前還剩幾秒（倒數中，status 是 learning）；沒有倒數時是 0 */
  readonly countdown: number;
  /** 目前的畫面（攝影機的影片、範例影片的畫布；給 <UICamView>、自己做貼圖用）。沒有鏡像，顯示時看 mirror */
  readonly video: HTMLVideoElement | HTMLCanvasElement | null;
  /** 畫面是否鏡像（座標已經套用） */
  readonly mirror: boolean;
  /** 畫面的寬高比（寬 ÷ 高），還沒有畫面時是 4/3 */
  readonly aspect: number;
  /** 實際每秒處理幾次 */
  readonly fps: number;
  /** 光線處理的狀態：曝光鎖住了沒、亮度補償倍率、光線大變化 */
  readonly lighting: CamLighting;
  /** 處理的時間（秒）：範例影片是影片的時間，其他是引擎的時間 */
  readonly time: number;
  /** 範例影片：這一段的說明（例如「舉雙手」）；其他來源是空字串 */
  readonly sampleLabel: string;

  /** 這一格看到的身體；沒有人時是 null */
  readonly body: CamBody | null;
  /** 確認的姿勢（坐好時 'neutral'，沒有人、還沒校正時 'none'） */
  readonly pose: CamPose;
  /** 傾斜量 -1～1（往玩家的右邊為正），當方向盤用 */
  readonly lean: number;
  /** 前後量 -1～1（往前靠近鏡頭為正；頭的寬度和坐好時比，±25% 是 ±1），當油門、煞車用 */
  readonly depth: number;
  /** 雙手方向盤：兩手在胸前、像握著方向盤（steering 是 true）時，轉的角度 -1～1（往玩家的右邊轉為正） */
  readonly steer: number;
  /** 雙手像握著方向盤（兩隻手都在胸前、距離 0.45～1.6 個肩寬） */
  readonly steering: boolean;
  /**
   * 左右手的手指（以玩家為準）：手形、伸直的手指、捏。要 fingers: true（另外載入手部模型）；沒有時 found 是 false
   */
  readonly fingers: { readonly left: Readonly<CamFingers>; readonly right: Readonly<CamFingers> };
  /** 手的游標：畫面右側、離肩膀最遠的手（停留按鈕也接受 hands 的左右手） */
  readonly hand: Readonly<CamHand>;
  /**
   * 左右手分開追蹤（以玩家為準，和姿勢的左右一樣）：頭左邊、右邊的膚色區塊各自離肩膀最遠的點。
   * 偵錯圖層的 hand 以畫面為準：畫面左邊的手綠色圈「左」、右邊紅色圈「右」（鏡像時就是玩家的左右手）。兩隻手交叉到另一側時會對調
   */
  readonly hands: { readonly left: Readonly<CamHand>; readonly right: Readonly<CamHand> };
  /**
   * 只用手部模型找手（預設 false；隨時可以開關）。要有手部模型（detector: 'model' 加 handCheck，或 fingers）、
   * 不是範例影片時才有作用：不跑身體模型，cam.hands 直接是手部模型在整個畫面看到的手（source 'hand'）。
   * 手橫過身體、擋到臉時不會停住再跳（身體模型的手腕這時常看不清楚、認錯）。
   * 開著的時候身體、姿勢、手勢、人像遮罩、虛擬按鈕都不更新，手都算舉起來（active）；
   * 適合只要手的位置的畫面（例如節奏遊戲的遊玩畫面），需要身體的畫面（調整位置、去背）再關掉
   */
  handsOnly: boolean;
  /** 坐好時的基準（校正後才有） */
  readonly baseline: CamBaseline | null;
  /** 目前的門檻 */
  readonly thresholds: Readonly<CamKitThresholds>;

  /** 開始（開攝影機、要求權限）；已經開始時不做事 */
  start(): Promise<void>;
  /** 停止（關攝影機）；status 回到 idle */
  stop(): void;
  /**
   * 重新學背景（燈光改變、攝影機或椅子被移動時）：status 回到 learning，先倒數讓玩家離開座位
   * @param delay 倒數幾秒，預設是 learnDelay（攝影機 3 秒）；0 時馬上開始學
   */
  relearn(delay?: number): void;
  /** 重新校正（換人、坐姿改變時；人離開畫面也會自動清掉） */
  recalibrate(): void;
  /**
   * 換影像來源（例如從範例影片換成攝影機），重新學背景
   * @param source 新的來源
   */
  setSource(source: CamSource): Promise<void>;
  /** 偵測方式（classic、model） */
  readonly detector: CamDetector;
  /**
   * 換偵測方式（重新開始：classic 會重新學背景）；換成 model 時第一次要下載模型
   * @param detector 'classic' 或 'model'
   */
  setDetector(detector: CamDetector): Promise<void>;
  /** 列出攝影機（要先允許權限，名稱才會出現） */
  listCameras(): Promise<{ deviceId: string; label: string }[]>;
  /**
   * 修改門檻
   * @param thresholds 要改的門檻
   */
  setThresholds(thresholds: Partial<CamKitThresholds>): void;

  /**
   * 跟著玩家擺放的位置（畫面座標）：放在這裡手搆得到、頭碰不到；還沒校正時是 null
   * @param name 位置名稱
   */
  anchor(name: CamAnchor): { x: number; y: number } | null;

  /**
   * 新增虛擬按鈕（同名的會取代）
   * @param def 位置、大小、觸發方式
   */
  addButton(def: CamButtonDef): CamButton;
  /**
   * 移除虛擬按鈕
   * @param id 名稱
   */
  removeButton(id: string): void;
  /**
   * 找虛擬按鈕
   * @param id 名稱
   */
  button(id: string): CamButton | undefined;
  /** 所有虛擬按鈕 */
  readonly buttons: readonly CamButton[];

  /**
   * 偵錯：把剪影、頭的範圍、基準線、頭兩側最高點、手、按鈕畫到畫布上（畫面座標 × width、height）
   * @param ctx 2D 繪圖環境（瀏覽器的 canvas、UICanvas 的 context 都可以）
   * @param width 畫的寬度
   * @param height 畫的高度
   * @param layers 要畫哪些（預設全部）
   */
  drawDebug(ctx: DebugCanvas, width: number, height: number, layers?: readonly CamDebugLayer[]): void;

  /**
   * 收聽事件，傳回取消收聽的函式
   * @param type 事件名稱：status、calibrated、pose、gesture、handShape、button、enter、leave、relearn、prompt
   * @param fn 處理函式
   */
  on<K extends keyof CamKitEvents>(type: K, fn: (e: CamKitEvents[K]) => void): () => void;
  /**
   * 取消收聽
   * @param type 事件名稱
   * @param fn 當初傳給 on 的函式
   */
  off<K extends keyof CamKitEvents>(type: K, fn: (e: CamKitEvents[K]) => void): void;
}

/** drawDebug 用到的繪圖方法：瀏覽器 canvas 的 getContext('2d')、UICanvas 的 getContext() 都可以直接傳 */
export interface DebugCanvas {
  save(): void;
  restore(): void;
  beginPath(): void;
  moveTo(x: number, y: number): void;
  lineTo(x: number, y: number): void;
  rect(x: number, y: number, w: number, h: number): void;
  arc(x: number, y: number, r: number, a0: number, a1: number): void;
  stroke(): void;
  fill(): void;
  fillRect(x: number, y: number, w: number, h: number): void;
  fillText(text: string, x: number, y: number): void;
  setLineDash(segments: number[]): void;
  drawImage(image: CanvasImageSource, x: number, y: number, w: number, h: number): void;
  globalAlpha: number;
  lineWidth: number;
  strokeStyle: unknown;
  fillStyle: unknown;
  font: string;
}
