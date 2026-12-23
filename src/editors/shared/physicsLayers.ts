/** 碰撞層的顏色（物理編輯器的清單、3D 場景編輯器的碰撞體線框用同一套；依編號固定） */
const COLORS = [
  '#9aa0a8',
  '#4fc3f7',
  '#ff6b6b',
  '#ffd54f',
  '#8bc34a',
  '#ba68c8',
  '#ff9f43',
  '#26a69a',
  '#f06292',
  '#7986cb',
  '#d4e157',
  '#a1887f',
  '#4dd0e1',
  '#e57373',
  '#9575cd',
  '#aed581',
] as const;

/** 第 index 個碰撞層的顏色（找不到的層是紅色） */
export const layerColor = (index: number): string => COLORS[index] ?? '#ff0040';
