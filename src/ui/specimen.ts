import { BPlusTree, type BtEvent, type Bound } from '../engine';
import { fill, h, toast } from './dom';
import { describeTree, type LiveTree, type TreeHl } from './replay';
import { mountTree } from './treeview';

interface Shot { tree: LiveTree; hl?: TreeHl; text: string; kind: string }

/** B+ 树标本：不经过 SQL，直接拨弄一棵树。 */
export class Specimen {
  el: HTMLElement;
  private tree!: BPlusTree;
  private id = 1;
  private cap = 4;
  private stage = h('div.treehost.tall');
  private log = h('ol.log');
  private stat = h('p.iosum');
  private queue: Shot[] = [];
  private busy = false;
  private delay = 450;
  private history: Shot[] = [];
  constructor() {
    const num = (id: string, ph: string, v = '') => h('input', { id, type: 'number', placeholder: ph, 'aria-label': ph, value: v }) as HTMLInputElement;
    const k = num('sp-k', '键值', '42'), a = num('sp-a', '下界', '20'), b = num('sp-b', '上界', '60');
    const val = (i: HTMLInputElement) => { const n = Number(i.value); if (i.value === '' || !Number.isFinite(n)) { toast('先填一个数字', true); i.focus(); return null; } return n; };
    const go = (f: () => void) => () => f();
    const cap = h('select', { 'aria-label': '每个节点最多几个键', onchange: () => { this.cap = Number(cap.value); this.reset(); } }, [3, 4, 5, 6, 8].map((n) => h('option', { value: n }, `每节点最多 ${n} 键`))) as HTMLSelectElement;
    cap.value = '4';
    const sp = h('select', { 'aria-label': '动画速度', onchange: () => (this.delay = Number(sp.value)) }, [[900, '慢'], [450, '中'], [120, '快'], [0, '瞬间']].map(([v, l]) => h('option', { value: v }, `速度：${l}`))) as HTMLSelectElement;
    sp.value = '450';
    const insert = (xs: number[]) => { for (const x of xs) { if (this.tree.hasKey([x])) { toast(`${x} 已经在树里了`); continue; } this.play(this.tree.insert({ key: [x], rid: x * 1000 }), `插入 ${x}`); } };
    k.onkeydown = (e) => { if (e.key === 'Enter') { const n = val(k); if (n !== null) insert([n]); k.select(); } };
    this.el = h('div.specimen', null,
      h('div.cmp-bar', null,
        h('span.group', null, k, h('button.primary', { onclick: go(() => { const n = val(k); if (n !== null) insert([n]); }) }, '插入'), h('button', { onclick: go(() => { const n = val(k); if (n !== null) this.scan({ key: [n], inc: true }, { key: [n], inc: true }, `查找 ${n}`); }) }, '查找'),
          h('button', { onclick: go(() => { const n = val(k); if (n === null) return; if (!this.tree.hasKey([n])) return toast(`树里没有 ${n}`, true); this.play(this.tree.delete({ key: [n], rid: n * 1000 }), `删除 ${n}`); }) }, '删除')),
        h('span.group', null, a, '～', b, h('button', { onclick: go(() => { const x = val(a), y = val(b); if (x !== null && y !== null) this.scan({ key: [x], inc: true }, { key: [y], inc: true }, `范围扫描 ${x} ～ ${y}`); }) }, '范围扫描')),
        h('span.group', null, h('button', { onclick: () => insert(this.unused(10)) }, '随机插 10 个'), h('button', { onclick: () => { const m = Math.max(0, ...[...this.tree.all()].map((e) => e.key[0] as number)); insert(Array.from({ length: 10 }, (_, i) => m + (i + 1))); } }, '递增插 10 个')),
        h('span.group', null, cap, sp, h('button', { onclick: () => this.reset() }, '清空重来'))),
      this.stat, this.stage, h('h3', null, '发生了什么', h('small', null, '点任意一步可以回看')), this.log);
    this.reset();
  }
  private unused(count: number): number[] {
    const has = new Set([...this.tree.all()].map((e) => e.key[0]));
    const out: number[] = [], span = Math.max(99, (has.size + count) * 4);
    while (out.length < count) { const n = 1 + Math.floor(Math.random() * span); if (!has.has(n)) { has.add(n); out.push(n); } }
    return out;
  }
  private snap(): LiveTree { return { root: this.tree.root, nodes: new Map(this.tree.nodes) }; }
  private reset() {
    this.id = 1;
    this.queue = [];
    this.history = [];
    this.tree = new BPlusTree(this.cap, () => this.id++);
    for (const x of [15, 40, 8, 62, 27, 33, 71, 50, 5]) for (const _ of this.tree.insert({ key: [x], rid: x * 1000 })) void _;
    this.show({ tree: this.snap(), text: '', kind: '' });
    fill(this.log);
  }
  private scan(lo: Bound, hi: Bound, title: string) {
    let n = 0;
    this.play(this.tree.scan(lo, hi), title, (e) => { if (e.b === 'entry') n++; }, () => `${title}：命中 ${n} 个`);
  }
  /** 立即执行全部操作，把沿途画面排进队列慢慢播。 */
  private play(g: Generator<BtEvent>, title: string, each?: (e: BtEvent) => void, end?: () => string) {
    let path: number[] = [];
    this.queue.push({ tree: this.snap(), text: title, kind: 'title' });
    for (const e of g) {
      each?.(e);
      let hl: TreeHl;
      if (e.b === 'visit') { path = e.depth === 0 ? [e.node] : [...path, e.node]; hl = { index: '', node: e.node, pos: e.pos, path, kind: 'visit' }; }
      else if (e.b === 'next') { path = [...path.slice(0, -1), e.to]; hl = { index: '', node: e.to, pos: 0, path, kind: 'next' }; }
      else if (e.b === 'split') hl = { index: '', node: e.node, pos: 0, path, right: e.right, kind: 'split' };
      else if (e.b === 'grow') hl = { index: '', node: e.node, pos: 0, path: [e.node], kind: 'split' };
      else hl = { index: '', node: e.node, pos: e.pos, path, kind: e.b };
      this.queue.push({ tree: this.snap(), hl, text: describeTree(e), kind: e.b });
    }
    if (end) this.queue.push({ tree: this.snap(), text: end(), kind: 'title' });
    if (!this.busy) this.drain();
  }
  private async drain() {
    this.busy = true;
    while (this.queue.length) {
      const s = this.queue.shift()!;
      this.history.push(s);
      this.show(s);
      const li = h('li.' + s.kind, { onclick: () => { this.show(s); this.log.querySelector('.cur')?.classList.remove('cur'); li.classList.add('cur'); } }, h('i.dot.' + s.kind), h('span', null, s.text));
      this.log.querySelector('.cur')?.classList.remove('cur');
      li.classList.add('cur');
      this.log.prepend(li);
      while (this.log.children.length > 200) this.log.lastChild!.remove();
      // 排队太长时自动加速，免得批量插入等太久
      if (this.delay) await new Promise((r) => setTimeout(r, s.kind === 'title' ? this.delay / 3 : this.delay / Math.max(1, this.queue.length / 15)));
    }
    this.busy = false;
  }
  private show(s: Shot) {
    mountTree(this.stage, s.tree, s.hl);
    let keys = 0, leaves = 0;
    for (const n of s.tree.nodes.values()) if (n.leaf) { leaves++; keys += n.entries.length; }
    let d = 1, n = s.tree.nodes.get(s.tree.root)!;
    while (!n.leaf) { d++; n = s.tree.nodes.get(n.children[0])!; }
    fill(this.stat, h('span.big', null, keys), '个键', h('span.big', null, d), '层高', h('span.big', null, leaves), '个叶子', h('span.big', null, `${Math.round((keys / (leaves * this.cap)) * 100)}%`), '叶子填充率', h('span.big.lr', null, d), '次读块即可找到任意一个键');
  }
}
