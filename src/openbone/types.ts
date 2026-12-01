/**
 * OpenBone 動畫檔的資料結構（.obonb 解碼後、或 .obon JSON 的內容）。
 * 座標：Y 軸向上；角度：度，逆時針為正。舞台（width × height）上的原點在 (originX, originY)（舞台像素，Y 向下）。
 */

/** 內嵌的二進位資料（圖片、音效） */
export interface OBoneBlob {
  /** MIME 類型（image/png、audio/x-wav…） */
  mime: string;
  /** 內容 */
  bytes: Uint8Array;
}

/** 骨頭的設定姿勢 */
export interface OBoneBoneData {
  /** 唯一的 id（其他地方用它指到這根骨頭） */
  id: string;
  /** 名稱（腳本、程式用名稱找骨頭） */
  name: string;
  /** 父骨頭的 id（根骨頭是 null） */
  parent: string | null;
  /** 骨頭的長度（沿著骨頭的 X 軸；IK 用） */
  length: number;
  /** 在父骨頭空間的位置 X */
  x: number;
  /** 在父骨頭空間的位置 Y */
  y: number;
  /** 旋轉（度，逆時針） */
  rotation: number;
  /** X 方向的縮放 */
  scaleX: number;
  /** Y 方向的縮放 */
  scaleY: number;
  /** X 軸的歪斜（度） */
  shearX: number;
  /** Y 軸的歪斜（度） */
  shearY: number;
  /** 繼承父骨頭的方式（normal、onlyTranslation、noRotationOrReflection、noScale、noScaleOrReflection） */
  inherit?: string;
  /** 編輯器裡顯示骨頭的顏色（#rrggbb） */
  color?: string;
}

/** 插槽：骨頭上掛附件的位置，順序就是繪製順序（前面的先畫） */
export interface OBoneSlotData {
  /** 唯一的 id */
  id: string;
  /** 名稱 */
  name: string;
  /** 骨頭 id */
  bone: string;
  /** 顏色（#rrggbb 或 #rrggbbaa），乘在附件上 */
  color?: string;
  /** 預設顯示的附件名稱（null：不顯示） */
  attachment: string | null;
  /** 混合模式：normal、additive、multiply、screen */
  blend?: string;
}

/** 區域附件：一張圖片（矩形） */
export interface OBoneRegionAttachment {
  /** 種類 */
  type: 'region';
  /** 附件名稱 */
  name: string;
  /** 圖片 id */
  image: string;
  /** 圖片中心在骨頭空間的位置 X */
  x: number;
  /** 圖片中心在骨頭空間的位置 Y */
  y: number;
  /** 圖片的旋轉（度） */
  rotation: number;
  /** X 方向的縮放 */
  scaleX: number;
  /** Y 方向的縮放 */
  scaleY: number;
  /** 顯示的寬 */
  width: number;
  /** 顯示的高 */
  height: number;
  /** 顏色（乘在圖片上） */
  color?: string;
}

/** 網格頂點受一根骨頭影響的份量 */
export interface OBoneMeshWeight {
  /** 骨頭 id */
  bone: string;
  /** 頂點在這根骨頭空間的位置 X */
  x: number;
  /** 頂點在這根骨頭空間的位置 Y */
  y: number;
  /** 權重（同一個頂點的權重加起來是 1） */
  weight: number;
}

/** 網格附件：可以變形的圖片（披風、頭髮） */
export interface OBoneMeshAttachment {
  /** 種類 */
  type: 'mesh';
  /** 附件名稱 */
  name: string;
  /** 圖片 id */
  image: string;
  /** 沒有權重時：骨頭空間的 x, y, x, y… */
  vertices: number[];
  /** 圖片上的 UV（0~1，V 向下） */
  uvs: number[];
  /** 三角形的頂點編號（每 3 個一組） */
  triangles: number[];
  /** 外框的頂點數（前 hull 個頂點是外框） */
  hull?: number;
  /** 顏色（乘在圖片上） */
  color?: string;
  /** 每個頂點受哪些骨頭影響（有的話 vertices 不使用） */
  weights?: OBoneMeshWeight[][] | null;
}

/** 邊界框附件：不畫出來，用在點擊範圍 */
export interface OBoneBoundingBoxAttachment {
  /** 種類 */
  type: 'boundingBox';
  /** 附件名稱 */
  name: string;
  /** 骨頭空間的多邊形 x, y, x, y… */
  vertices: number[];
}

/** 不認識的附件（播放器略過） */
export interface OBoneOtherAttachment {
  /** 種類 */
  type: string;
  /** 附件名稱 */
  name: string;
}

/** 附件 */
export type OBoneAttachment =
  | OBoneRegionAttachment
  | OBoneMeshAttachment
  | OBoneBoundingBoxAttachment
  | OBoneOtherAttachment;

/** 皮膚：一組附件（換皮膚就換掉角色的外觀） */
export interface OBoneSkinData {
  /** 唯一的 id */
  id: string;
  /** 名稱（第一個皮膚是預設皮膚） */
  name: string;
  /** 插槽 id → 附件名稱 → 附件 */
  attachments: Record<string, Record<string, OBoneAttachment>>;
}

/** IK：讓一或兩根骨頭的末端碰到目標骨頭 */
export interface OBoneIkData {
  /** 唯一的 id */
  id: string;
  /** 名稱 */
  name: string;
  /** 一或兩根骨頭的 id（父、子） */
  bones: string[];
  /** 目標骨頭 id */
  target: string;
  /** 影響程度（0：不套用、1：完全套用） */
  mix: number;
  /** 彎曲的方向（true：逆時針） */
  bendPositive: boolean;
  /** 軟化距離：快要伸直時慢慢放鬆 */
  softness?: number;
  /** 目標太遠時拉長骨頭 */
  stretch?: boolean;
  /** 目標太近時縮短骨頭（播放器沒有實作） */
  compress?: boolean;
}

/** 事件的定義 */
export interface OBoneEventData {
  /** 唯一的 id */
  id: string;
  /** 事件名稱 */
  name: string;
  /** 預設的整數參數 */
  int?: number;
  /** 預設的小數參數 */
  float?: number;
  /** 預設的文字參數 */
  string?: string;
  /** 播放的音效 id（audio.sounds） */
  audio?: string | null;
}

/** 曲線：linear、stepped，或三次貝茲 [cx1, cy1, cx2, cy2]（和 CSS cubic-bezier 相同） */
export type OBoneCurve = 'linear' | 'stepped' | number[];

/** 關鍵影格 */
export interface OBoneKey {
  /** 時間（秒） */
  time: number;
  /** 值（數字、顏色字串、附件名稱） */
  value: number | string | null;
  /** 到下一個關鍵影格的曲線 */
  curve?: OBoneCurve;
}

/** 時間軸：一個屬性隨時間的變化 */
export interface OBoneTimeline {
  /** bone、slot、ik */
  target: string;
  /** 對象的 id */
  id: string;
  /** bone：x、y、rotation、scaleX、scaleY、shearX、shearY；slot：attachment、color、alpha；ik：mix */
  property: string;
  /** 關鍵影格（依時間排序） */
  keys: OBoneKey[];
}

/** 動畫裡的一個事件 */
export interface OBoneAnimationEvent {
  /** 時間（秒） */
  time: number;
  /** 事件 id */
  event: string;
  /** 整數參數（沒寫時用事件的預設值） */
  int?: number;
  /** 小數參數 */
  float?: number;
  /** 文字參數 */
  string?: string;
}

/** 動畫 */
export interface OBoneAnimationData {
  /** 唯一的 id */
  id: string;
  /** 動畫名稱 */
  name: string;
  /** 長度（秒） */
  duration: number;
  /** 時間軸 */
  timelines: OBoneTimeline[];
  /** 事件 */
  events: OBoneAnimationEvent[];
}

/** 狀態機的輸入 */
export interface OBoneInputData {
  /** 唯一的 id */
  id: string;
  /** 輸入名稱（程式用名稱設定） */
  name: string;
  /** bool、number、trigger */
  type: string;
  /** 預設值 */
  default: boolean | number | null;
}

/** 狀態 */
export interface OBoneStateData {
  /** 唯一的 id */
  id: string;
  /** 狀態名稱 */
  name: string;
  /** animation、blend1d、empty */
  type: string;
  /** animation：播放的動畫 id */
  animation?: string;
  /** 是否循環 */
  loop?: boolean;
  /** 播放速度 */
  speed?: number;
  /** blend1d：決定混合比例的輸入 id */
  blendInput?: string;
  /** blend1d：每段動畫對應的輸入值 */
  blend?: { animation: string; value: number }[];
}

/** 轉換的條件 */
export interface OBoneConditionData {
  /** 輸入 id */
  input: string;
  /** 比較：==、!=、<、<=、>、>= */
  op: string;
  /** 比較的值 */
  value: boolean | number | null;
}

/** 狀態之間的轉換 */
export interface OBoneTransitionData {
  /** 唯一的 id */
  id: string;
  /** 狀態 id；'@any' 表示任何狀態 */
  from: string;
  /** 轉換到的狀態 id */
  to: string;
  /** 全部成立才轉換 */
  conditions: OBoneConditionData[];
  /** 交叉淡化的秒數 */
  duration: number;
  /** 來源狀態播到多少比例（0~1，可以超過 1）才能離開；null：條件成立就立刻轉換 */
  exitTime: number | null;
}

/** 狀態機的圖層（各自有目前的狀態，後面的圖層蓋在前面的上面） */
export interface OBoneLayerData {
  /** 唯一的 id */
  id: string;
  /** 圖層名稱 */
  name: string;
  /** 一開始的狀態 id */
  entry: string;
  /** 狀態 */
  states: OBoneStateData[];
  /** 轉換 */
  transitions: OBoneTransitionData[];
}

/** 監聽的動作 */
export interface OBoneListenerAction {
  /** fireTrigger、toggleInput、setInput */
  type: string;
  /** 輸入 id */
  input: string;
  /** setInput：設定的值 */
  value?: boolean | number;
}

/** 點擊監聽：點到插槽的範圍時執行動作 */
export interface OBoneListenerData {
  /** 唯一的 id */
  id: string;
  /** 名稱 */
  name: string;
  /** 插槽 id：點擊範圍取這個插槽的邊界框附件（沒有的話用顯示中的附件） */
  slot: string;
  /** click、down、up */
  event: string;
  /** 依序執行的動作 */
  actions: OBoneListenerAction[];
}

/** 狀態機 */
export interface OBoneStateMachineData {
  /** 唯一的 id */
  id: string;
  /** 狀態機名稱 */
  name: string;
  /** 輸入 */
  inputs: OBoneInputData[];
  /** 圖層 */
  layers: OBoneLayerData[];
  /** 點擊監聽 */
  listeners: OBoneListenerData[];
  /** 這個狀態機執行的腳本 id */
  scripts: string[];
}

/** 腳本：JavaScript，可以寫 onStart()、onUpdate(dt)、onEvent(e)，用 ob 讀寫輸入與骨頭 */
export interface OBoneScriptData {
  /** 唯一的 id */
  id: string;
  /** 腳本名稱 */
  name: string;
  /** 程式碼 */
  code: string;
}

/** 圖片 */
export interface OBoneImageData {
  /** 唯一的 id（附件用它指到圖片） */
  id: string;
  /** 圖片名稱 */
  name: string;
  /** 獨立的圖片（網址或內嵌）；空字串：在圖集裡 */
  src: string | OBoneBlob;
  /** 原始寬（像素） */
  width: number;
  /** 原始高（像素） */
  height: number;
}

/** 圖片在圖集頁上的位置 */
export interface OBoneAtlasRegion {
  /** 圖片 id */
  image: string;
  /** 圖集頁 id */
  page: string;
  /** 在圖集頁上的左邊（像素） */
  x: number;
  /** 在圖集頁上的上邊（像素） */
  y: number;
  /** 在圖集頁上的寬（裁掉空白後） */
  width: number;
  /** 在圖集頁上的高（裁掉空白後） */
  height: number;
  /** 左邊裁掉的空白（像素） */
  offsetX: number;
  /** 下邊裁掉的空白（像素） */
  offsetY: number;
  /** 原始寬 */
  originalWidth: number;
  /** 原始高 */
  originalHeight: number;
}

/** 圖集頁：一張大圖，放著好幾張圖片 */
export interface OBoneAtlasPage {
  /** 唯一的 id */
  id: string;
  /** 名稱 */
  name: string;
  /** 圖片（網址或內嵌） */
  src: string | OBoneBlob;
  /** 寬（像素） */
  width: number;
  /** 高（像素） */
  height: number;
}

/** 圖集頁上的一塊範圍 */
export interface OBoneAtlasRect {
  /** 圖集頁 id */
  page: string;
  /** 左邊（像素） */
  x: number;
  /** 上邊（像素） */
  y: number;
  /** 寬 */
  width: number;
  /** 高 */
  height: number;
}

/** 圖集 */
export interface OBoneAtlasData {
  /** 圖集頁 */
  pages: OBoneAtlasPage[];
  /** 每張圖片的位置 */
  regions: OBoneAtlasRegion[];
  /** 圖集裡的一塊純白（畫純色用） */
  white?: OBoneAtlasRect;
  /** 圖片之間的間隔（像素） */
  padding?: number;
}

/** 音效的分組 */
export interface OBoneAudioBus {
  /** 唯一的 id */
  id: string;
  /** 名稱（sfx、music、ui…） */
  name: string;
  /** 音量 */
  volume: number;
  /** 靜音 */
  muted: boolean;
}

/** 音效（事件用 id 指到這裡） */
export interface OBoneSound {
  /** 唯一的 id */
  id: string;
  /** 名稱 */
  name: string;
  /** 聲音檔 id */
  asset: string;
  /** 分組 id */
  bus: string;
  /** 音量 */
  volume: number;
  /** 播放速度（也會改變音高） */
  rate: number;
  /** 循環 */
  loop: boolean;
  /** 淡入秒數 */
  fadeIn: number;
  /** 淡出秒數 */
  fadeOut: number;
}

/** 聲音檔 */
export interface OBoneAudioAsset {
  /** 唯一的 id */
  id: string;
  /** 名稱 */
  name: string;
  /** 聲音（網址或內嵌） */
  src: string | OBoneBlob;
  /** 長度（秒） */
  duration: number;
}

/** 音效設定 */
export interface OBoneAudioData {
  /** 總音量 */
  master: number;
  /** 全部靜音 */
  muted: boolean;
  /** 分組 */
  buses: OBoneAudioBus[];
  /** 音效 */
  sounds: OBoneSound[];
  /** 聲音檔 */
  assets: OBoneAudioAsset[];
}

/** 骨架的資料 */
export interface OBoneSkeletonData {
  /** 骨頭 */
  bones: OBoneBoneData[];
  /** 插槽（繪製順序） */
  slots: OBoneSlotData[];
  /** 皮膚（第一個是預設皮膚） */
  skins: OBoneSkinData[];
  /** IK 限制 */
  ik: OBoneIkData[];
  /** 變換限制（播放器沒有實作） */
  transform?: unknown[];
  /** 路徑限制（播放器沒有實作） */
  path?: unknown[];
  /** 物理（播放器沒有實作） */
  physics?: unknown[];
}

/** OpenBone 動畫文件 */
export interface OBoneDocument {
  /** 固定是 'openbone' */
  format: 'openbone';
  /** 格式版本 */
  version: number;
  /** 動畫的名稱 */
  name: string;
  /** 舞台寬（像素） */
  width: number;
  /** 舞台高 */
  height: number;
  /** 原點在舞台上的位置 X（舞台像素） */
  originX: number;
  /** 原點在舞台上的位置 Y（舞台像素，向下） */
  originY: number;
  /** 舞台背景色（null：透明） */
  background: string | null;
  /** 編輯器的影格率（播放器不受限制） */
  fps: number;
  /** 骨架 */
  skeleton: OBoneSkeletonData;
  /** 事件 */
  events: OBoneEventData[];
  /** 動畫 */
  animations: OBoneAnimationData[];
  /** 狀態機 */
  stateMachines: OBoneStateMachineData[];
  /** 腳本 */
  scripts: OBoneScriptData[];
  /** 圖片 */
  images: OBoneImageData[];
  /** 音效 */
  audio?: OBoneAudioData;
  /** 圖集 */
  atlas?: OBoneAtlasData;
}
