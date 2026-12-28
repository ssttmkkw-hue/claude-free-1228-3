/** 把构建出的单文件网页复制到 docs/index.html：下载仓库后双击即可使用，也能直接作为 GitHub Pages 目录。 */
import { copyFileSync, mkdirSync, statSync } from 'node:fs';
mkdirSync('docs', { recursive: true });
copyFileSync('dist/index.html', 'docs/index.html');
console.log(`docs/index.html 已更新（${Math.round(statSync('docs/index.html').size / 1024)} KB）`);
