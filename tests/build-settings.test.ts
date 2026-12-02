import { describe, expect, test } from 'vitest';
import {
  androidPackageName,
  defaultBuildSettings,
  normalizeBuildSettings,
  splashHtml,
  stringifyBuildSettings,
  validateBuildSettings,
} from '../tools/build-settings.js';

// node hero build、建置設定編輯器、打包時放進啟動畫面的外掛共用的規則
describe('建置與發布設定（tools/build-settings.js）', () => {
  test('沒有 build.json 時是預設值，和以前打包出來的一樣', () => {
    const s = normalizeBuildSettings(undefined, 'my-game');
    expect(s).toEqual(defaultBuildSettings('my-game'));
    expect(s.app).toMatchObject({ name: 'my-game', identifier: 'com.heroengine.my-game', title: '' });
    expect(s.desktop).toMatchObject({ width: 1280, height: 720, minWidth: 640, minHeight: 360, fullscreen: false });
    expect(s.splash.enabled).toBe(false);
    expect(validateBuildSettings(s)).toEqual([]);
  });

  test('補齊缺少的欄位：型別不對的用預設值，多出來的拿掉', () => {
    const s = normalizeBuildSettings(
      { app: { name: '星際探險', version: 3, extra: 1 }, android: { orientation: 'landscape' }, junk: true },
      'space',
    );
    expect(s.app.name).toBe('星際探險');
    expect(s.app.version).toBe('0.1.0');
    expect(s.android.orientation).toBe('landscape');
    expect(s.android.fullscreen).toBe(false);
    expect('extra' in s.app).toBe(false);
    expect('junk' in s).toBe(false);
    expect(s.format).toBe('hero-build');
  });

  test('檢查：錯誤標出欄位位置', () => {
    const s = defaultBuildSettings('x');
    s.app.name = 'a/b';
    s.app.version = '1.0';
    s.app.identifier = 'mygame';
    s.icon = 'icon.jpg';
    s.splash.background = 'red';
    s.desktop.minWidth = 2000;
    s.android.orientation = 'sideways' as never;
    s.ios.minimumSystemVersion = '13.0';
    const paths = validateBuildSettings(s).map((e) => e.path);
    expect(paths).toEqual(
      expect.arrayContaining([
        'app.name',
        'app.version',
        'app.identifier',
        'icon',
        'splash.background',
        'desktop.minWidth',
        'android.orientation',
        'ios.minimumSystemVersion',
      ]),
    );
  });

  test('識別碼：反向網域名稱，Android 不能用 Java 保留字', () => {
    const check = (id: string) => {
      const s = defaultBuildSettings('x');
      s.app.identifier = id;
      return validateBuildSettings(s).filter((e) => e.path === 'app.identifier');
    };
    for (const ok of ['com.mystudio.mygame', 'com.heroengine.official-demo-000-start', 'io.Game2.x'])
      expect(check(ok), ok).toEqual([]);
    for (const bad of ['mygame', 'com..game', '1com.game', 'com.game.', 'com.my game', 'com.new.game'])
      expect(check(bad), bad).not.toEqual([]);
    expect(androidPackageName('com.heroengine.my-game')).toBe('com.heroengine.my_game');
  });

  test('圖片只能是專案資料夾裡的（不能往上一層、不能是絕對路徑）', () => {
    for (const bad of ['../icon.png', '/etc/icon.png', 'a/../../b.png', 'icon.gif']) {
      const s = defaultBuildSettings('x');
      s.splash.image = bad;
      expect(
        validateBuildSettings(s).map((e) => e.path),
        bad,
      ).toContain('splash.image');
    }
    const s = defaultBuildSettings('x');
    s.splash.image = 'art/splash.webp';
    expect(validateBuildSettings(s)).toEqual([]);
  });

  test('存檔的文字：讀回來一樣', () => {
    const s = defaultBuildSettings('x');
    s.app.name = 'My Game';
    const text = stringifyBuildSettings(s);
    expect(text.endsWith('\n')).toBe(true);
    expect(normalizeBuildSettings(JSON.parse(text), 'x')).toEqual(s);
  });

  test('啟動畫面：等遊戲開始（hero:start）才淡出，文字會跳脫', () => {
    const s = defaultBuildSettings('x').splash;
    s.text = '<b>載入中</b>';
    const html = splashHtml(s, 'data:image/png;base64,AAAA');
    expect(html).toContain('id="hero-splash"');
    expect(html).toContain('src="data:image/png;base64,AAAA"');
    expect(html).toContain('&lt;b&gt;載入中&lt;/b&gt;');
    expect(html).not.toContain('<b>載入中');
    expect(html).toContain("addEventListener('hero:start'");
    expect(html).toContain(`background:${s.background}`);
    // 預覽：不等遊戲
    expect(splashHtml(s, '', { preview: true })).not.toContain('hero:start');
    // 沒有圖片、大小是 0 時不放 <img>
    expect(splashHtml(s, '')).not.toContain('<img');
    expect(splashHtml({ ...s, imageSize: 0 }, 'x.png')).not.toContain('<img');
  });
});
