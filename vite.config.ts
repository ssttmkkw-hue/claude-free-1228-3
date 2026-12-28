import type { Plugin } from 'vite';
import { defineConfig } from 'vitest/config';

/** 把 JS 和 CSS 全部内联进 index.html：双击文件（file://）就能打开，不需要服务器。 */
function singleFile(): Plugin {
  return {
    name: 'single-file',
    enforce: 'post',
    generateBundle(_, bundle) {
      const html = Object.values(bundle).find((f) => f.fileName.endsWith('.html'));
      if (!html || html.type !== 'asset') return;
      let text = String(html.source);
      for (const [key, f] of Object.entries(bundle)) {
        if (f.type === 'chunk') {
          const code = f.code.replace(/<\/script/g, '<\\/script');
          text = text.replace(new RegExp(`<script[^>]*src="[^"]*${f.fileName}"[^>]*></script>`), () => `<script type="module">${code}</script>`);
          delete bundle[key];
        } else if (f.fileName.endsWith('.css')) {
          text = text.replace(new RegExp(`<link[^>]*href="[^"]*${f.fileName}"[^>]*>`), () => `<style>${f.source}</style>`);
          delete bundle[key];
        }
      }
      html.source = text;
    },
  };
}

export default defineConfig({
  base: './',
  test: { testTimeout: 180_000, hookTimeout: 180_000 }, // 机器繁忙时，长查询的墙钟时间会成倍增加
  plugins: [singleFile()],
  build: { modulePreload: false, assetsInlineLimit: 1e8, chunkSizeWarningLimit: 2000 },
});
