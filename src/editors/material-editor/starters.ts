/**
 * 材質編輯器的內建起點（新增材質時選）：常見的材質，參數照真實世界的數值調好。
 */
import type { MaterialFileType } from '../../render/materialFile';

/** 一個起點 */
export interface Starter {
  /** 檔名的建議（英數字） */
  id: string;
  /** 顯示的名稱 */
  name: string;
  /** 說明 */
  desc: string;
  type: MaterialFileType;
  /** 節點圖檔（type 是 shaderGraph 時） */
  shader?: string;
  params: Record<string, unknown>;
}

export const STARTERS: readonly Starter[] = [
  { id: 'blank', name: '空白', desc: '白色、霧面（預設值）', type: 'standard', params: {} },
  {
    id: 'gold',
    name: '金屬（金）',
    desc: '金屬度 1，顏色就是反光的顏色',
    type: 'standard',
    params: { color: '#e5b94e', metalness: 1, roughness: 0.25 },
  },
  {
    id: 'steel',
    name: '金屬（鋼）',
    desc: '偏冷的灰，有一點粗糙',
    type: 'standard',
    params: { color: '#b9bcc0', metalness: 1, roughness: 0.4 },
  },
  {
    id: 'brushed-metal',
    name: '拉絲金屬',
    desc: '各向異性：反光沿著一個方向拉長（鍋子、家電）',
    type: 'physical',
    params: { color: '#c4c6c8', metalness: 1, roughness: 0.35, anisotropy: 0.8 },
  },
  {
    id: 'plastic-glossy',
    name: '亮面塑膠',
    desc: '非金屬、很光滑（玩具、按鍵）',
    type: 'standard',
    params: { color: '#e63946', roughness: 0.2 },
  },
  {
    id: 'plastic-matte',
    name: '霧面塑膠',
    desc: '非金屬、粗糙（外殼、家具）',
    type: 'standard',
    params: { color: '#457b9d', roughness: 0.75 },
  },
  {
    id: 'rubber',
    name: '橡膠',
    desc: '深色、完全霧面（輪胎、把手）',
    type: 'standard',
    params: { color: '#1e1e20', roughness: 0.95 },
  },
  {
    id: 'wood',
    name: '木頭',
    desc: '暖色、偏粗糙；配上木紋貼圖效果最好',
    type: 'standard',
    params: { color: '#9c6b3c', roughness: 0.7 },
  },
  {
    id: 'ceramic',
    name: '陶瓷',
    desc: '白色加上一層清漆（碗盤、磁磚）',
    type: 'physical',
    params: { color: '#f2efe8', roughness: 0.5, clearcoat: 1, clearcoatRoughness: 0.05 },
  },
  {
    id: 'car-paint',
    name: '車漆',
    desc: '有金屬感的底色加上清漆',
    type: 'physical',
    params: { color: '#8b0f1e', metalness: 0.6, roughness: 0.45, clearcoat: 1, clearcoatRoughness: 0.03 },
  },
  {
    id: 'glass',
    name: '玻璃',
    desc: '透射：光穿過去、會折射（比半透明真實，也比較貴）',
    type: 'physical',
    params: { roughness: 0, transmission: 1, thickness: 0.5, ior: 1.5 },
  },
  {
    id: 'frosted-glass',
    name: '霧面玻璃',
    desc: '透射加上粗糙度：後面的東西變模糊',
    type: 'physical',
    params: { roughness: 0.35, transmission: 1, thickness: 0.5, ior: 1.5 },
  },
  {
    id: 'water',
    name: '水',
    desc: '折射率 1.33，越厚越藍',
    type: 'physical',
    params: {
      color: '#e8f6ff',
      roughness: 0.05,
      transmission: 1,
      thickness: 1,
      ior: 1.33,
      attenuationColor: '#2a8fb8',
      attenuationDistance: 1.5,
    },
  },
  {
    id: 'cloth',
    name: '布',
    desc: '光澤（sheen）：邊緣有一層柔和的亮（絨布、衣服）',
    type: 'physical',
    params: { color: '#3d2a6b', roughness: 0.9, sheen: 1, sheenColor: '#b8a5e6', sheenRoughness: 0.6 },
  },
  {
    id: 'soap-bubble',
    name: '肥皂泡',
    desc: '薄膜干涉：隨角度變色的彩虹光',
    type: 'physical',
    params: {
      roughness: 0,
      transmission: 1,
      thickness: 0.01,
      iridescence: 1,
      iridescenceIOR: 1.3,
      iridescenceThicknessRange: [200, 600],
    },
  },
  {
    id: 'glow',
    name: '發光',
    desc: '發光顏色＋強度（配合後製的光暈會發亮）',
    type: 'standard',
    params: { color: '#111111', emissive: '#30d5ff', emissiveIntensity: 3 },
  },
  {
    id: 'ghost',
    name: '半透明',
    desc: '不透明度 0.4，不寫入深度（幽靈、護盾）',
    type: 'standard',
    params: { color: '#9be7ff', roughness: 0.3, transparent: true, opacity: 0.4, depthWrite: false, side: 'double' },
  },
  {
    id: 'toon',
    name: '卡通',
    desc: '明暗分成三階，像賽璐珞動畫',
    type: 'toon',
    params: { color: '#ff8a5c', steps: 3, shade: 0.45 },
  },
  {
    id: 'flat-color',
    name: '不受光照',
    desc: '顏色就是看到的顏色（看板、特效、標記）',
    type: 'basic',
    params: { color: '#ffd84d' },
  },
];
