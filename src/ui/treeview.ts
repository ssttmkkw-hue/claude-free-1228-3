import type { BNode } from '../engine';
import { clip, esc } from './dom';
import { fmtKey, type LiveTree, type TreeHl } from './replay';

const KH = 26, GY = 46, GAP = 7;
/** 一个节点最多摊开几个键；再多就在当前位置附近开窗，两端用 … 表示 */
const WINDOW = 7;

interface Box { n: BNode; x: number; y: number; w: number; from: number; to: number; open: boolean; kw: number }

/** 画 B+ 树。节点很多时，只展开高亮路径上的节点，其余叶子收成窄条。 */
export function treeSvg(t: LiveTree, hl?: TreeHl): { svg: string; focusX: number } {
  const levels: BNode[][] = [];
  const visit = (id: number, d: number) => { const n = t.nodes.get(id)!; (levels[d] ??= []).push(n); n.children.forEach((c) => visit(c, d + 1)); };
  visit(t.root, 0);
  const leaves = levels[levels.length - 1];
  const big = leaves.length > 12;
  const box = new Map<number, Box>();
  const measure = (n: BNode): Box => {
    const focus = hl && (hl.path.includes(n.id) || hl.node === n.id || hl.right === n.id);
    const open = !big || !n.leaf || !!focus;
    const len = n.entries.length;
    const pos = hl?.node === n.id ? hl.pos : hl?.path.includes(n.id) ? childPos(n, hl) : 0;
    let from = 0, to = len;
    const cap = open ? (big ? WINDOW : 12) : 1;
    if (len > cap) { from = Math.max(0, Math.min(len - cap, pos - (cap >> 1))); to = from + cap; }
    const longest = Math.max(2, ...n.entries.slice(from, to).map((e) => keyLabel(e).length + [...keyLabel(e)].filter((c) => c > '⺀').length * 0.7));
    const kw = open ? Math.max(26, longest * 7 + 10) : 0;
    const w = open ? Math.max(30, (to - from) * kw + (from > 0 ? 16 : 0) + (to < len ? 16 : 0)) : 14;
    return { n, x: 0, y: 0, w, from, to, open, kw };
  };
  let x = 0;
  leaves.forEach((n) => { const b = measure(n); b.x = x; b.y = (levels.length - 1) * (KH + GY); x += b.w + (b.open ? GAP + 4 : 3); box.set(n.id, b); });
  for (let d = levels.length - 2; d >= 0; d--) {
    let min = -Infinity;
    for (const n of levels[d]) {
      const b = measure(n);
      const a = box.get(n.children[0])!, z = box.get(n.children[n.children.length - 1])!;
      b.x = Math.max(min, (a.x + z.x + z.w) / 2 - b.w / 2);
      b.y = d * (KH + GY);
      min = b.x + b.w + GAP;
      box.set(n.id, b);
    }
  }
  const all = [...box.values()];
  const x0 = Math.min(...all.map((b) => b.x)), x1 = Math.max(...all.map((b) => b.x + b.w));
  let links = '', nodes = '';
  for (const b of all) {
    const on = hl?.path.includes(b.n.id);
    b.n.children.forEach((c, i) => {
      const k = box.get(c)!;
      const hot = on && hl!.path.includes(c);
      const sx = b.x + (b.from > 0 ? 16 : 0) + Math.max(0, Math.min(b.to - b.from, i - b.from)) * b.kw, sy = b.y + KH;
      links += `<path class="tl${hot ? ' hot' : ''}" d="M${sx.toFixed(1)} ${sy} C${sx.toFixed(1)} ${sy + 22} ${(k.x + k.w / 2).toFixed(1)} ${k.y - 22} ${(k.x + k.w / 2).toFixed(1)} ${k.y}"/>`;
    });
    if (b.n.leaf && b.n.next !== null) {
      const k = box.get(b.n.next);
      if (k) links += `<path class="chain${hl?.kind === 'next' && hl.node === k.n.id ? ' hot' : ''}" d="M${b.x + b.w} ${b.y + KH / 2} L${k.x} ${k.y + KH / 2}"/>`;
    }
    const cls = ['tn', b.n.leaf ? 'leaf' : 'inner', on || hl?.node === b.n.id ? 'on' : '', hl?.node === b.n.id ? 'cur k-' + hl.kind : '', hl?.right === b.n.id ? 'cur k-split' : ''].join(' ');
    const title = `#${b.n.id} ${b.n.leaf ? '叶子' : '分支'}，${b.n.entries.length} 个键：${b.n.entries.slice(0, 40).map(fmtKey).join('  ')}`;
    let inner = '';
    if (b.open) {
      let kx = b.from > 0 ? 16 : 0;
      if (b.from > 0) inner += `<text class="dots" x="8" y="17">…</text>`;
      for (let i = b.from; i < b.to; i++) {
        const hot = hl?.node === b.n.id && i === hl.pos && b.n.leaf && ['entry', 'insert', 'visit', 'stop', 'delete'].includes(hl.kind);
        inner += `<g class="key${hot ? ' hot' : ''}"><rect x="${kx}" y="0" width="${b.kw}" height="${KH}"/><text x="${kx + b.kw / 2}" y="17">${esc(keyLabel(b.n.entries[i]))}</text></g>`;
        kx += b.kw;
      }
      if (b.to < b.n.entries.length) inner += `<text class="dots" x="${kx + 8}" y="17">…</text>`;
      if (!b.n.entries.length) inner += `<text x="${b.w / 2}" y="17" class="dots">空</text>`;
    } else inner = `<rect class="fillbar" x="0" width="${b.w}" y="${KH - Math.min(KH, b.n.entries.length * (KH / 32))}" height="${Math.min(KH, b.n.entries.length * (KH / 32))}"/>`;
    nodes += `<g class="${cls}" transform="translate(${b.x.toFixed(1)} ${b.y})"><title>${esc(title)}</title>${inner}<rect class="rim" width="${b.w}" height="${KH}" rx="3"/>${b.open ? `<text class="nid" x="0" y="${b.n.leaf ? KH + 13 : -5}">#${b.n.id}</text>` : ''}</g>`;
  }
  const pad = 16, w = x1 - x0 + pad * 2, h = (levels.length - 1) * (KH + GY) + KH + pad * 2 + 10;
  const cur = hl && box.get(hl.node);
  return {
    svg: `<svg class="btree" width="${w}" height="${h}" viewBox="${x0 - pad} ${-pad - 4} ${w} ${h}" role="img" aria-label="B+ 树，共 ${levels.length} 层 ${t.nodes.size} 个节点">${links}${nodes}</svg>`,
    focusX: cur ? cur.x + cur.w / 2 - x0 + pad : w / 2,
  };
}
const keyLabel = (e: BNode['entries'][0]) => clip(fmtKey(e), 12);
/** 高亮路径经过该分支节点时，窗口应当对准走向的那个孩子。 */
function childPos(n: BNode, hl: TreeHl): number {
  const i = n.children.findIndex((c) => hl.path.includes(c));
  return i < 0 ? 0 : i;
}

/** 渲染到容器，并把正在访问的节点滚动到可视区。 */
export function mountTree(host: HTMLElement, t: LiveTree, hl?: TreeHl, follow = true) {
  const { svg, focusX } = treeSvg(t, hl);
  const keep = host.scrollLeft;
  host.innerHTML = svg;
  host.scrollLeft = keep;
  if (follow && host.scrollWidth > host.clientWidth) {
    const want = focusX - host.clientWidth / 2;
    if (Math.abs(want - host.scrollLeft) > host.clientWidth * 0.3) host.scrollLeft = want;
  }
}
