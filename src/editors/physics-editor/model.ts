/** 物理設定的修改（不碰畫面，可以單獨測試）：每個函式直接改傳進來的內容 */
import {
  LAYER_RELATIONS,
  type LayerRelation,
  MAX_LAYERS,
  type PhysicsMaterial,
  type PhysicsSettings,
  createPhysicsSettings,
  isPhysicsName,
  pairKey,
  relationOf,
} from '../../physics/physicsSettings';
import { boneRole } from '../../ragdoll/autoRagdoll';
import type { RagdollBone, RagdollFile } from '../../ragdoll/ragdollFile';

/** 改名（存檔時把場景檔裡用到的地方一起改）；to 是空字串：刪除，改回預設 */
export interface Rename {
  kind: 'layer' | 'material';
  from: string;
  to: string;
}

/** 正在編輯的物理設定：內容＋還沒套用到場景檔的改名 */
export interface SettingsDoc {
  file: PhysicsSettings;
  renames: Rename[];
}

/** 名稱可不可以用；可以時是 null，不行時是原因 */
export function nameError(name: string, used: readonly string[], self = ''): string | null {
  if (!isPhysicsName(name)) return '英文字母開頭，只能用英數字、-、_（40 個字以內）';
  return name !== self && used.includes(name) ? '已經有這個名稱了' : null;
}

/** 不重複的新名稱 */
export function freeName(base: string, used: readonly string[]): string {
  let name = base;
  for (let i = 2; used.includes(name); i++) name = `${base}-${i}`;
  return name;
}

/** 換掉一組關係；和預設（collide）一樣時拿掉 */
export function setRelation(file: PhysicsSettings, a: string, b: string, r: LayerRelation): void {
  const pairs = (file.pairs ??= {});
  delete pairs[`${a}|${b}`];
  delete pairs[`${b}|${a}`];
  if (r !== 'collide') pairs[pairKey(file.layers, a, b)] = r;
}

/** 下一種關係（點矩陣的格子） */
export const nextRelation = (r: LayerRelation): LayerRelation =>
  LAYER_RELATIONS[(LAYER_RELATIONS.indexOf(r) + 1) % LAYER_RELATIONS.length];

/** 這一層和所有層（含自己）都設成同一種關係 */
export function setAllRelations(file: PhysicsSettings, layer: string, r: LayerRelation): void {
  for (const other of file.layers) setRelation(file, layer, other, r);
}

export function addLayer(file: PhysicsSettings, name: string): void {
  if (file.layers.length >= MAX_LAYERS) throw new Error(`碰撞層最多 ${MAX_LAYERS} 個`);
  file.layers.push(name);
}

/** 重新整理 pairs：用 rename 換名稱（回傳 null 的整組拿掉） */
function mapPairs(file: PhysicsSettings, rename: (n: string) => string | null): void {
  const old = file.pairs ?? {};
  file.pairs = {};
  for (const [key, r] of Object.entries(old)) {
    const [a, b] = key.split('|').map(rename);
    if (a && b) setRelation(file, a, b, r);
  }
}

export function renameLayer(doc: SettingsDoc, from: string, to: string): void {
  if (from === to || from === 'default') return;
  const { file } = doc;
  file.layers = file.layers.map((n) => (n === from ? to : n));
  mapPairs(file, (n) => (n === from ? to : n));
  if (file.defaults?.layer === from) file.defaults.layer = to;
  doc.renames.push({ kind: 'layer', from, to });
}

export function removeLayer(doc: SettingsDoc, name: string): void {
  if (name === 'default') return;
  const { file } = doc;
  file.layers = file.layers.filter((n) => n !== name);
  mapPairs(file, (n) => (n === name ? null : n));
  if (file.defaults?.layer === name) file.defaults.layer = 'default';
  doc.renames.push({ kind: 'layer', from: name, to: '' });
}

/** 調整順序（只影響顯示；default 固定在第一個） */
export function moveLayer(file: PhysicsSettings, name: string, by: number): void {
  const i = file.layers.indexOf(name);
  const to = i + by;
  if (i < 1 || to < 1 || to >= file.layers.length) return;
  file.layers.splice(to, 0, ...file.layers.splice(i, 1));
  mapPairs(file, (n) => n);
}

export function renameMaterial(doc: SettingsDoc, from: string, to: string): void {
  if (from === to) return;
  const { file } = doc;
  file.materials = Object.fromEntries(Object.entries(file.materials ?? {}).map(([k, v]) => [k === from ? to : k, v]));
  if (file.defaults?.material === from) file.defaults.material = to;
  doc.renames.push({ kind: 'material', from, to });
}

export function removeMaterial(doc: SettingsDoc, name: string): void {
  const { file } = doc;
  delete file.materials?.[name];
  if (file.defaults?.material === name) file.defaults.material = null;
  doc.renames.push({ kind: 'material', from: name, to: '' });
}

/** 和存檔的內容不同的物理材質（新增、修改、刪除） */
export function changedMaterials(saved: PhysicsSettings, file: PhysicsSettings): string[] {
  const a = saved.materials ?? {};
  const b = file.materials ?? {};
  return [...new Set([...Object.keys(a), ...Object.keys(b)])].filter(
    (n) => JSON.stringify(a[n]) !== JSON.stringify(b[n]),
  );
}

/**
 * 磁碟上的設定被別的地方改了：用它的內容，只套上自己還沒存檔的物理材質修改
 * @param saved 上次讀到（存檔）的內容
 * @param mine 編輯中的內容
 * @param disk 磁碟上的新內容
 */
export function mergeMaterials(saved: PhysicsSettings, mine: PhysicsSettings, disk: PhysicsSettings): PhysicsSettings {
  const out = structuredClone(disk);
  for (const name of changedMaterials(saved, mine)) {
    const m = mine.materials?.[name];
    if (m) out.materials = { ...out.materials, [name]: structuredClone(m) };
    else delete out.materials?.[name];
  }
  return out;
}

/** 內建的物理材質 */
export const MATERIAL_PRESETS: readonly { id: string; label: string; value: PhysicsMaterial }[] = [
  { id: 'ice', label: '冰', value: { friction: 0.02, restitution: 0.05, frictionCombine: 'min' } },
  { id: 'wood', label: '木頭', value: { friction: 0.5, restitution: 0.2, density: 0.7 } },
  { id: 'metal', label: '金屬', value: { friction: 0.35, restitution: 0.1, density: 7.8 } },
  { id: 'stone', label: '石頭', value: { friction: 0.7, restitution: 0.05, density: 2.5 } },
  { id: 'rubber', label: '橡膠', value: { friction: 1, restitution: 0.8, restitutionCombine: 'max', density: 1.1 } },
  { id: 'trampoline', label: '彈跳床', value: { friction: 0.8, restitution: 1, restitutionCombine: 'max' } },
  {
    id: 'mud',
    label: '泥巴',
    value: { friction: 1.5, restitution: 0, frictionCombine: 'max', restitutionCombine: 'min' },
  },
  { id: 'smooth', label: '光滑（角色）', value: { friction: 0, restitution: 0, frictionCombine: 'min' } },
];

const template = (layers: string[], pairs: Record<string, LayerRelation>): PhysicsSettings => ({
  ...createPhysicsSettings(),
  layers: ['default', ...layers],
  pairs,
});

/** 碰撞層的範本 */
export const LAYER_TEMPLATES: readonly { label: string; desc: string; file: () => PhysicsSettings }[] = [
  {
    label: '一般遊戲',
    desc: '玩家、敵人、感應區、地形；全部互相碰撞',
    file: createPhysicsSettings,
  },
  {
    label: '射擊、動作',
    desc: '子彈不打自己人、不互撞；撿的東西只有玩家碰得到；屍體不擋路',
    file: () =>
      template(['player', 'enemy', 'terrain', 'player-bullet', 'enemy-bullet', 'pickup', 'corpse'], {
        'player|player-bullet': 'ignore',
        'enemy|enemy-bullet': 'ignore',
        'player-bullet|player-bullet': 'ignore',
        'player-bullet|enemy-bullet': 'ignore',
        'enemy-bullet|enemy-bullet': 'ignore',
        'player|pickup': 'overlap',
        'enemy|pickup': 'ignore',
        'player-bullet|pickup': 'ignore',
        'enemy-bullet|pickup': 'ignore',
        'pickup|pickup': 'ignore',
        'pickup|corpse': 'ignore',
        'player|corpse': 'ignore',
        'enemy|corpse': 'ignore',
        'corpse|corpse': 'ignore',
      }),
  },
  {
    label: '賽車',
    desc: '車子、賽道、護欄、檢查點（只偵測）、碎片不影響車子',
    file: () =>
      template(['car', 'terrain', 'barrier', 'checkpoint', 'debris'], {
        'default|checkpoint': 'ignore',
        'car|checkpoint': 'overlap',
        'terrain|checkpoint': 'ignore',
        'barrier|checkpoint': 'ignore',
        'checkpoint|checkpoint': 'ignore',
        'checkpoint|debris': 'ignore',
        'car|debris': 'ignore',
      }),
  },
];

/** 物理設定可能有問題的地方（不擋存檔） */
export function settingsWarnings(
  file: PhysicsSettings,
  usage: { layers: Record<string, string[]>; materials: Record<string, string[]> },
  renames: readonly Rename[] = [],
): string[] {
  const out: string[] = [];
  /** 存檔後這個名稱會變成什麼 */
  const after = (kind: Rename['kind'], name: string) =>
    renames.reduce((n, r) => (r.kind === kind && r.from === n && n ? r.to : n), name);
  for (const [name, files] of Object.entries(usage.layers)) {
    const n = after('layer', name);
    if (n && !file.layers.includes(n)) out.push(`${files.join('、')} 用到沒有的碰撞層「${n}」（會當成預設的）`);
  }
  for (const [name, files] of Object.entries(usage.materials)) {
    const n = after('material', name);
    if (n && !file.materials?.[n]) out.push(`${files.join('、')} 用到沒有的物理材質「${n}」（會當成沒有指定）`);
  }
  for (const a of file.layers)
    if (file.layers.length > 1 && file.layers.every((b) => relationOf(file, a, b) === 'ignore'))
      out.push(`「${a}」和所有的層都不碰撞：東西會穿過地板一直往下掉`);
  if ((file.gravity ?? [0, -9.81, 0])[1] > 0) out.push('重力是往上的');
  for (const [name, m] of Object.entries(file.materials ?? {}))
    if ((m.restitution ?? 0) >= 1 && m.restitutionCombine === 'max' && name !== 'trampoline')
      out.push(`物理材質「${name}」彈性是 1 而且取大：東西會一直彈，不會停`);
  return out;
}

/** 左右對稱的另一邊（LeftArm → RightArm）；沒有時 undefined */
export function mirrorBone(file: RagdollFile, name: string): RagdollBone | undefined {
  const role = boneRole(name);
  if (!role?.side) return undefined;
  return file.bones.find((b) => {
    const r = boneRole(b.bone);
    return r?.part === role.part && r.side !== role.side && r.side !== '';
  });
}

/** 把大小、質量、關節範圍抄到另一邊（位置和軸是對稱的，不抄） */
export function copyToMirror(from: RagdollBone, to: RagdollBone): void {
  to.mass = from.mass;
  if (to.shape === from.shape) {
    if (from.radius !== undefined) to.radius = from.radius;
    if (from.length !== undefined) to.length = from.length;
    if (from.size) to.size = [...from.size];
  }
  if (!from.joint || !to.joint || from.joint.type !== to.joint.type) return;
  if (from.joint.swing !== undefined) to.joint.swing = from.joint.swing;
  if (from.joint.limits) to.joint.limits = [...from.joint.limits];
  if (from.joint.twist) to.joint.twist = [-from.joint.twist[1], -from.joint.twist[0]];
}
