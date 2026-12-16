/** 光照探針檔（.probes.json）的格式與檢查；不用 three.js（開發伺服器存檔時也檢查） */

/** 探針檔（.probes.json） */
export interface LightProbeFile {
  /** 一定是 'hero-probes' */
  format: 'hero-probes';
  /** 格式版本（目前是 1） */
  version: number;
  /** 每個方向幾個探針 [x, y, z] */
  counts: [number, number, number];
  /** 每個探針的球諧係數（27 個數字：9 組 RGB）；順序 x 最快、再 y、再 z */
  sh: number[][];
}

/**
 * 檢查探針檔：回傳所有錯誤（沒有錯誤時是空陣列）
 * @param data 讀進來的 JSON
 */
export function checkLightProbeFile(data: unknown): string[] {
  const d = data as Partial<LightProbeFile> | null;
  if (!d || typeof d !== 'object') return ['探針檔要是物件'];
  const errors: string[] = [];
  if (d.format !== 'hero-probes') errors.push('format 要是 "hero-probes"');
  if (d.version !== 1) errors.push('version 要是 1');
  const c = d.counts;
  if (!Array.isArray(c) || c.length !== 3 || !c.every((n) => Number.isInteger(n) && n >= 1 && n <= 16))
    errors.push('counts 要是三個 1～16 的整數');
  else if (!Array.isArray(d.sh) || d.sh.length !== c[0] * c[1] * c[2])
    errors.push(`sh 要有 ${c[0] * c[1] * c[2]} 個探針`);
  else if (!d.sh.every((p) => Array.isArray(p) && p.length === 27 && p.every((n) => Number.isFinite(n))))
    errors.push('每個探針要是 27 個數字');
  return errors;
}
