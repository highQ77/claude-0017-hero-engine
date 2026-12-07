/**
 * 手冊的體感範例：程式碼裡的範例影片來源可以換成攝影機（doc/manual/src/camSource.ts）
 */
import { describe, expect, test } from 'vitest';
import { isCamExample, withCamSource } from '../doc/manual/src/camSource';

const code = (source: string) => `import camkit, { CamKitKey } from '@engine/packages/camkit';
await plugins.install(camkit, { source: ${source}, fingers: true });`;

describe('手冊的體感範例：範例影片／攝影機', () => {
  test('用 CamKit、來源是範例影片的範例才有切換', () => {
    expect(isCamExample(code("'sample'"))).toBe(true);
    expect(isCamExample(code("'sampleGestures'"))).toBe(true);
    expect(isCamExample(code('"sample"'))).toBe(true);
    expect(isCamExample(code("'camera'"))).toBe(false);
    // 不是 CamKit 的範例
    expect(isCamExample("const x = { source: 'sample' };")).toBe(false);
    // 連續呼叫結果一樣（正規表示式的 lastIndex 不影響）
    expect([isCamExample(code("'sample'")), isCamExample(code("'sample'"))]).toEqual([true, true]);
  });

  test("選攝影機：兩支範例影片都換成 source: 'camera'，其他不變；選範例影片：程式碼不變", () => {
    const two = `${code("'sample'")}\nawait cam.setSource('sampleGestures');\nconst o = { source: 'sampleGestures' };`;
    const cam = withCamSource(two, 'camera');
    expect(cam).toContain("{ source: 'camera', fingers: true }");
    expect(cam).toContain("const o = { source: 'camera' };");
    // setSource('…') 的呼叫不是 source: 寫法，不換
    expect(cam).toContain("cam.setSource('sampleGestures')");
    expect(withCamSource(two, 'sample')).toBe(two);
  });
});
