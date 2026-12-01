import { fileURLToPath } from 'node:url';
import { defineConfig } from 'vitest/config';

const src = fileURLToPath(new URL('./src', import.meta.url));

// 測試在引擎根目錄執行（vite.config.ts 的 root 是遊戲專案，測試不用它）
export default defineConfig({
  esbuild: { target: 'es2022' },
  // 和開發伺服器一樣的別名（tools/project.ts）：測試可以直接引用範例專案的程式（import ... from '@engine/...'）
  resolve: {
    alias: [
      { find: /^@engine$/, replacement: `${src}/index.ts` },
      { find: '@engine', replacement: src },
    ],
  },
  // OpenBone 骨骼動畫檔是素材（和開發伺服器一樣）
  assetsInclude: ['**/*.obonb', '**/*.obon'],
  test: { include: ['tests/**/*.test.ts'] },
});
