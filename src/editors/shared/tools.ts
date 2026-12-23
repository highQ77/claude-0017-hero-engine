/**
 * 頁首「工具」視窗裡的工具（編輯器、專案入口、文件）：分類、名稱、說明、圖示。
 * 只有資料（測試會檢查每個編輯器都在這裡）；視窗本身在 toolLauncher.ts。
 * 新增編輯器時在這裡加一項（見 editors/README.md）。
 */

/** 分類（視窗裡依這個順序排） */
export const TOOL_CATEGORIES = [
  { id: 'scene', name: '場景與介面' },
  { id: 'fx', name: '材質、特效與聲音' },
  { id: 'character', name: '角色與動畫' },
  { id: 'debug', name: '除錯與效能' },
  { id: 'project', name: '專案' },
] as const;

export type ToolCategory = (typeof TOOL_CATEGORIES)[number]['id'];

export interface ToolInfo {
  /** 頁面名稱：編輯器的資料夾名稱（網址 /<id>.html）；文件是 doc */
  id: string;
  href: string;
  /** 在哪個分頁打開（同一個工具共用一個分頁） */
  target: string;
  /** 圖示下面的短名稱 */
  name: string;
  /** 提示框的標題（完整名稱） */
  title: string;
  /** 提示框的說明：這個工具用來做什麼 */
  desc: string;
  /** 存成的檔案（提示框最下面一行；沒有就不顯示） */
  files?: string;
  category: ToolCategory;
  /** 圖示：24×24 的 SVG 內容（白色線條） */
  icon: string;
  /** 圖示底色的漸層（上、下） */
  colors: readonly [string, string];
}

export const TOOLS: readonly ToolInfo[] = [
  // ───── 場景與介面 ─────
  {
    id: 's3d-editor',
    href: '/s3d-editor.html',
    target: 'hero-s3d-editor',
    name: '3D 場景',
    title: '3D 場景編輯器',
    desc: '擺放模型、燈光、攝影機、碰撞體與 AI 角色，掛上 UI 層，直接試玩。',
    files: 'public/scenes/*.xml',
    category: 'scene',
    icon: '<path d="M12 2.8 20 7.2v9.6L12 21.2 4 16.8V7.2z"/><path d="M4 7.2 12 11.6 20 7.2M12 11.6v9.6"/>',
    colors: ['#b8e35f', '#5f8f1c'],
  },
  {
    id: 'ui-editor',
    href: '/ui-editor.html',
    target: 'hero-ui-editor',
    name: 'UI',
    title: 'UI 編輯器',
    desc: '用 XML 排 2D 介面：HUD、選單、對話框、背包，樣式與主題即時預覽；改的時候 3D 場景編輯器也會同步。',
    files: 'public/ui/*.xml',
    category: 'scene',
    icon: '<rect x="3" y="4" width="18" height="16" rx="2.5"/><path d="M3 9h18M9 9v11"/><path d="M12.5 13h5M12.5 16h3"/>',
    colors: ['#64b0ff', '#2a62d4'],
  },
  {
    id: 'atlas-editor',
    href: '/atlas-editor.html',
    target: 'hero-atlas-editor',
    name: '圖集',
    title: '貼圖／圖集編輯器',
    desc: '把介面、粒子的小圖打包成圖集（發布時才打包），設定九宮格、中心點、格子圖與影格動畫（轉動的金幣、序列圖爆炸）。',
    files: 'public/atlases/*.atlas.json',
    category: 'scene',
    icon: '<rect x="3" y="3" width="8" height="10" rx="1.5"/><rect x="13" y="3" width="8" height="6" rx="1.5"/><rect x="13" y="11" width="8" height="10" rx="1.5"/><rect x="3" y="15" width="8" height="6" rx="1.5"/>',
    colors: ['#7fe0c4', '#1f8f74'],
  },
  {
    id: 'procgen-editor',
    href: '/procgen-editor.html',
    target: 'hero-procgen-editor',
    name: '程序生成',
    title: '程序生成工具',
    desc: '用種子與參數產生賽道、地城、城市街道：2D／3D 預覽、換種子挑一個喜歡的，烘焙成預製物件與網格檔。',
    files: 'public/procgen/*.procgen.json',
    category: 'scene',
    icon: '<rect x="3" y="3" width="7" height="7" rx="1.5"/><rect x="14" y="14" width="7" height="7" rx="1.5"/><path d="M10 6.5h4.5a2 2 0 0 1 2 2V14M6.5 10v4.5a2 2 0 0 0 2 2H14"/><circle cx="17.5" cy="6.5" r="1.6"/><circle cx="6.5" cy="17.5" r="1.6"/>',
    colors: ['#f0b35a', '#c0661f'],
  },
  {
    id: 'terrain-editor',
    href: '/terrain-editor.html',
    target: 'hero-terrain-editor',
    name: '地形',
    title: '地形編輯器',
    desc: '用筆刷升高、降低、平滑地面，畫貼圖混合與植被（樹、草、石頭），也能匯入高度圖。',
    files: 'public/terrain/*.terrain.json',
    category: 'scene',
    icon: '<path d="m2.5 19 6.5-10 4 6 2.5-3.5 6 7.5z"/><circle cx="16.5" cy="6.5" r="2"/>',
    colors: ['#e2bd72', '#8f6a2c'],
  },

  {
    id: 'physics-editor',
    href: '/physics-editor.html',
    target: 'hero-physics-editor',
    name: '物理',
    title: '物理編輯器',
    desc: '碰撞層與誰會碰誰的矩陣、物理材質（摩擦、彈性）、重力，以及角色倒下時的布娃娃：自動產生、調整範圍、直接試摔。',
    files: 'public/physics/project.physics.json、public/physics/ragdolls/*.ragdoll.json',
    category: 'scene',
    icon: '<circle cx="8" cy="8" r="4"/><path d="M3 20h18"/><path d="M13 20l3.5-6.5 4 2.2" stroke-linejoin="round"/><path d="M8 15v2.5" stroke-linecap="round"/>',
    colors: ['#8fc7a1', '#2f7a55'],
  },
  // ───── 材質、特效與聲音 ─────
  {
    id: 'material-editor',
    href: '/material-editor.html',
    target: 'hero-material-editor',
    name: '材質',
    title: '材質編輯器',
    desc: '不用節點圖的 PBR 材質：顏色、粗糙度、金屬度、貼圖、透明、玻璃與車漆，在球、方塊、模型上預覽，存成材質檔給很多物件共用。',
    files: 'public/materials/*.material.json',
    category: 'fx',
    icon: '<circle cx="12" cy="12" r="8.5"/><path d="M6.5 9.5a6 6 0 0 1 4-3.5" stroke-linecap="round"/><path d="M3.5 12c2.5 2.5 14.5 2.5 17 0"/>',
    colors: ['#f2c879', '#b07a1e'],
  },
  {
    id: 'shader-editor',
    href: '/shader-editor.html',
    target: 'hero-shader-editor',
    name: '著色器',
    title: '著色器編輯器',
    desc: '連接節點做材質與後製效果（溶解、全像、水面…），不用寫著色器程式碼。',
    files: 'public/shaders/*.shader.json',
    category: 'fx',
    icon: '<circle cx="6" cy="6.5" r="2.5"/><circle cx="6" cy="17.5" r="2.5"/><circle cx="18" cy="12" r="2.5"/><path d="M8.4 7.4 15.6 11M8.4 16.6 15.6 13"/>',
    colors: ['#bb91ff', '#6a3fd4'],
  },
  {
    id: 'p-editor',
    href: '/p-editor.html',
    target: 'hero-p-editor',
    name: '粒子',
    title: '粒子編輯器',
    desc: '火焰、煙、爆炸、魔法光點等粒子特效：發射器、顏色與大小的變化、貼圖。',
    files: 'public/particles/*.particle.json',
    category: 'fx',
    icon: '<path d="m11 3 1.9 4.9 4.9 1.9-4.9 1.9L11 16.6l-1.9-4.9-4.9-1.9 4.9-1.9z"/><path d="m18 14.5.9 2.1 2.1.9-2.1.9-.9 2.1-.9-2.1-2.1-.9 2.1-.9z"/><circle cx="5.5" cy="19" r="1.3"/>',
    colors: ['#ff93b6', '#d63f76'],
  },
  {
    id: 'postfx-editor',
    href: '/postfx-editor.html',
    target: 'hero-postfx-editor',
    name: '後製',
    title: '後製／調色預設編輯器',
    desc: '調畫面的風格：曝光、光暈、景深、調色、LUT，和原本的畫面左右比較，存成預設檔在遊戲裡切換（白天、夜晚、水下）。',
    files: 'public/postfx/*.postfx.json',
    category: 'fx',
    icon: '<circle cx="12" cy="12" r="8.5"/><path d="M12 3.5v17"/><path d="M12 3.5a8.5 8.5 0 0 1 0 17z" fill="currentColor" stroke="none" opacity="0.45"/>',
    colors: ['#ffb36b', '#d1611a'],
  },
  {
    id: 'se-editor',
    href: '/se-editor.html',
    target: 'hero-se-editor',
    name: '音效',
    title: '音效編輯器',
    desc: '用合成器做遊戲音效（跳躍、金幣、爆炸…），試聽後輸出成 .wav。',
    files: 'public/sounds/*.sfx.json、.wav',
    category: 'fx',
    icon: '<path d="M3 12h1.5M7 8.5v7M10.5 4.5v15M14 7.5v9M17.5 10v4M21 12h-.5"/>',
    colors: ['#52d8ea', '#1b84a8'],
  },

  // ───── 角色與動畫 ─────
  {
    id: 'anim-editor',
    href: '/anim-editor.html',
    target: 'hero-anim-editor',
    name: '動畫',
    title: '動畫編輯器',
    desc: '3D 模型的動畫狀態機：混合樹、圖層與骨骼遮罩，以及在片段的某一格發出的動畫事件（腳步聲）。',
    files: 'public/anims/*.animsm.json、*.animev.json',
    category: 'character',
    icon: '<circle cx="15" cy="12" r="5.5"/><path d="M2.5 8.5h5M1.5 12h5M2.5 15.5h5"/>',
    colors: ['#ffd36b', '#d6901a'],
  },
  {
    id: 'bt-editor',
    href: '/bt-editor.html',
    target: 'hero-bt-editor',
    name: 'AI',
    title: '行為樹編輯器',
    desc: '用行為樹設計角色的 AI（巡邏、追擊、逃跑），可以預覽、單步執行，也能連到遊戲裡除錯。',
    files: 'public/ai/*.bt.json',
    category: 'character',
    icon: '<rect x="9" y="3" width="6" height="5" rx="1.3"/><rect x="3" y="16" width="6" height="5" rx="1.3"/><rect x="15" y="16" width="6" height="5" rx="1.3"/><path d="M12 8v4M6 16v-2a2 2 0 0 1 2-2h8a2 2 0 0 1 2 2v2"/>',
    colors: ['#62e2ab', '#18915f'],
  },
  {
    id: 'obone-viewer',
    href: '/obone-viewer.html',
    target: 'hero-obone-viewer',
    name: '骨骼',
    title: 'OpenBone 預覽器',
    desc: '預覽 2D 骨骼動畫（.obonb）放在 UI2D、UI3D、3D 場景前後的樣子，測試狀態機與事件音效。',
    files: '.obonb／.obon（只在瀏覽器裡讀取）',
    category: 'character',
    icon: '<circle cx="5" cy="19" r="2.2"/><circle cx="12" cy="12" r="2.2"/><circle cx="19" cy="5" r="2.2"/><path d="m6.6 17.4 3.8-3.8M13.6 10.4l3.8-3.8"/>',
    colors: ['#ff8473', '#c23c32'],
  },

  // ───── 除錯與效能 ─────
  {
    id: 'runtime-inspector',
    href: '/runtime-inspector.html',
    target: 'hero-runtime-inspector',
    name: '檢查器',
    title: '執行期檢查器',
    desc: '連到執行中的遊戲：看所有實體與元件的即時數值，直接改、暫停、逐幀，開關系統，看外掛與資源。',
    category: 'debug',
    icon: '<path d="M3 12.5h3.5l2-6 3.5 11 2.2-7 1.3 2H21"/>',
    colors: ['#f28bb0', '#a8325f'],
  },
  {
    id: 'profiler',
    href: '/profiler.html',
    target: 'hero-profiler',
    name: '效能',
    title: '效能分析器',
    desc: '每幀各系統的時間、GPU 時間、繪製呼叫、三角形與記憶體的圖表，找出最耗資源的物件與貼圖，給最佳化建議。',
    category: 'debug',
    icon: '<path d="M4 20V11M9.3 20V5M14.7 20v-7M20 20V8"/>',
    colors: ['#f7b25c', '#b85c12'],
  },

  // ───── 專案 ─────
  {
    id: 'asset-browser',
    href: '/asset-browser.html',
    target: 'hero-asset-browser',
    name: '資源',
    title: '資源瀏覽器',
    desc: '看專案的模型、貼圖、聲音與所有檔案的縮圖、大小、被哪裡用到，找出沒用到與重複的檔案並清理。',
    files: 'public/',
    category: 'project',
    icon: '<rect x="3.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="13.5" y="3.5" width="7" height="7" rx="1.8"/><rect x="3.5" y="13.5" width="7" height="7" rx="1.8"/><circle cx="16.5" cy="16.5" r="3"/><path d="m18.8 18.8 2 2"/>',
    colors: ['#6cc5b0', '#1f7a68'],
  },
  {
    id: 'portal',
    href: '/portal.html',
    target: 'hero-portal',
    name: '專案',
    title: '專案入口',
    desc: '切換、新增、匯入、刪除遊戲專案，編輯專案說明，打開遊戲畫面。',
    category: 'project',
    icon: '<path d="M3 7.5A2.5 2.5 0 0 1 5.5 5h3.6l2.2 2.2h7.2A2.5 2.5 0 0 1 21 9.7v7.8a2.5 2.5 0 0 1-2.5 2.5h-13A2.5 2.5 0 0 1 3 17.5z"/>',
    colors: ['#8d9aab', '#48535f'],
  },
  {
    id: 'build-editor',
    href: '/build-editor.html',
    target: 'hero-build-editor',
    name: '發布',
    title: '建置與發布設定',
    desc: 'App 名稱、版本號、圖示、啟動畫面與各平台（網頁、桌面、Android、iOS）設定，也可以直接打包。',
    files: 'build.json',
    category: 'project',
    icon: '<path d="M12 15V3.5M7.5 8 12 3.5 16.5 8"/><path d="M4.5 14v4.5A2 2 0 0 0 6.5 20.5h11a2 2 0 0 0 2-2V14"/>',
    colors: ['#ffac5c', '#d9622b'],
  },
  {
    id: 'doc',
    href: '/doc/',
    target: 'hero-doc',
    name: '文件',
    title: '使用手冊',
    desc: '引擎的使用手冊與 API 參考，裡面的範例可以直接執行。',
    category: 'project',
    icon: '<path d="M4.5 5A2 2 0 0 1 6.5 3H19.5v15H6.5a2 2 0 0 0-2 2z"/><path d="M4.5 20a2 2 0 0 0 2 1.5H19.5"/><path d="M8.5 7.5h7M8.5 11h5"/>',
    colors: ['#93a8d0', '#465b8c'],
  },
];

/** 目前的頁面是哪個工具（/s3d-editor.html、/s3d-editor、/doc/…）；不是任何一個時 undefined */
export function toolForPath(pathname: string): ToolInfo | undefined {
  const path = pathname.replace(/\/+$/, '') || '/';
  return TOOLS.find((t) => {
    const href = t.href.replace(/\/+$/, '');
    return path === href || path === href.replace(/\.html$/, '') || (t.id === 'doc' && path.startsWith('/doc/'));
  });
}
