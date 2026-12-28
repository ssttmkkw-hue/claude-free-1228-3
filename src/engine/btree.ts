import { cmpValue, type Value } from './types';

export interface Entry { key: Value[]; rid: number }
/**
 * B+ 树节点。节点对象不可变：任何修改都生成新对象再放回 nodes，
 * 所以回放动画时保存一份 Map 浅拷贝就等于保存了整棵树。
 */
export interface BNode {
  id: number;
  leaf: boolean;
  /** 叶子：索引条目；内部节点：分隔键，children.length === entries.length + 1 */
  entries: Entry[];
  children: number[];
  next: number | null;
  prev: number | null;
}

export type BtEvent =
  | { b: 'visit'; node: number; depth: number; child?: number; pos: number }
  | { b: 'entry'; node: number; pos: number; entry: Entry }
  | { b: 'next'; from: number; to: number }
  | { b: 'stop'; node: number; pos: number }
  | { b: 'insert'; node: number; pos: number; entry: Entry; snaps: BNode[]; root: number }
  | { b: 'delete'; node: number; pos: number; entry: Entry; snaps: BNode[]; root: number }
  | { b: 'split'; node: number; right: number; sep: Entry; leaf: boolean; rightmost: boolean; snaps: BNode[]; root: number }
  | { b: 'grow'; node: number; snaps: BNode[]; root: number };

export interface Bound { key: Value[]; inc: boolean }

/** 只比较前缀：边界有几列就比几列，复合索引的「最左前缀」由此而来。 */
export function cmpPrefix(key: Value[], bound: Value[]): number {
  for (let i = 0; i < bound.length; i++) {
    const c = cmpValue(key[i], bound[i]);
    if (c) return c;
  }
  return 0;
}
/** 完整比较：键相同时再比 ROWID，保证每个条目都有唯一位置。 */
export const cmpEntry = (a: Entry, b: Entry) => cmpPrefix(a.key, b.key) || a.rid - b.rid;

export class BPlusTree {
  nodes = new Map<number, BNode>();
  root: number;
  constructor(public maxKeys: number, private alloc: () => number, init = true) {
    this.root = -1;
    if (init) this.root = this.make(true, [], []).id;
  }
  private make(leaf: boolean, entries: Entry[], children: number[], next: number | null = null, prev: number | null = null): BNode {
    const n: BNode = { id: this.alloc(), leaf, entries, children, next, prev };
    this.nodes.set(n.id, n);
    return n;
  }
  private set(n: BNode) { this.nodes.set(n.id, n); return n; }
  get(id: number) { return this.nodes.get(id)!; }

  /** 自底向上批量建树，叶子填充约 90%（对应 Oracle 默认的 PCTFREE 10）。 */
  static build(entries: Entry[], maxKeys: number, alloc: () => number): BPlusTree {
    const t = new BPlusTree(maxKeys, alloc);
    if (!entries.length) return t;
    t.nodes.clear();
    const sorted = [...entries].sort(cmpEntry);
    const fill = Math.max(2, Math.floor(maxKeys * 0.9));
    const chunks = <T>(xs: T[], cap: number): T[][] => {
      const n = Math.ceil(xs.length / cap);
      return Array.from({ length: n }, (_, i) => xs.slice(Math.floor((i * xs.length) / n), Math.floor(((i + 1) * xs.length) / n)));
    };
    let level = chunks(sorted, fill).map((c) => t.make(true, c, []));
    level = level.map((n, i) => t.set({ ...n, prev: level[i - 1]?.id ?? null, next: level[i + 1]?.id ?? null }));
    let low = level.map((n) => ({ id: n.id, first: n.entries[0] }));
    while (low.length > 1) {
      low = chunks(low, fill + 1).map((c) => ({ id: t.make(false, c.slice(1).map((x) => x.first), c.map((x) => x.id)).id, first: c[0].first }));
    }
    t.root = low[0].id;
    return t;
  }

  get height(): number {
    let h = 1, n = this.get(this.root);
    while (!n.leaf) { h++; n = this.get(n.children[0]); }
    return h;
  }
  /** 从最左叶子出发，沿链表遍历所有叶子。 */
  *leaves(): Generator<BNode> {
    let n = this.get(this.root);
    while (!n.leaf) n = this.get(n.children[0]);
    for (;;) {
      yield n;
      if (n.next === null) return;
      n = this.get(n.next);
    }
  }
  *all(): Generator<Entry> { for (const l of this.leaves()) yield* l.entries; }

  /**
   * 范围扫描。先从根一路下降到起点叶子，再沿叶子链表走到越界为止。
   * desc 为真时从上界开始，沿 prev 指针反向走。
   */
  *scan(low?: Bound, high?: Bound, desc = false): Generator<BtEvent> {
    let n = this.get(this.root);
    let depth = 0;
    const beforeStart = desc
      ? (k: Value[]) => { if (!high) return false; const c = cmpPrefix(k, high.key); return c > 0 || (c === 0 && !high.inc); }
      : (k: Value[]) => { if (!low) return false; const c = cmpPrefix(k, low.key); return c < 0 || (c === 0 && !low.inc); };
    const pastEnd = desc
      ? (k: Value[]) => { if (!low) return false; const c = cmpPrefix(k, low.key); return c < 0 || (c === 0 && !low.inc); }
      : (k: Value[]) => { if (!high) return false; const c = cmpPrefix(k, high.key); return c > 0 || (c === 0 && !high.inc); };
    while (!n.leaf) {
      let i: number;
      if (desc) {
        i = n.entries.length;
        while (i > 0 && beforeStart(n.entries[i - 1].key)) i--;
      } else {
        i = 0;
        while (i < n.entries.length && beforeStart(n.entries[i].key)) i++;
      }
      yield { b: 'visit', node: n.id, depth: depth++, child: n.children[i], pos: i };
      n = this.get(n.children[i]);
    }
    let i = desc ? n.entries.length - 1 : 0;
    const step = desc ? -1 : 1;
    while (n.entries[i] && beforeStart(n.entries[i].key)) i += step;
    yield { b: 'visit', node: n.id, depth, pos: i };
    for (;;) {
      while (n.entries[i]) {
        const e = n.entries[i];
        // 下降后紧邻的叶子里仍可能有起点之前的条目（分隔键恰好等于边界时）
        if (beforeStart(e.key)) { i += step; continue; }
        if (pastEnd(e.key)) { yield { b: 'stop', node: n.id, pos: i }; return; }
        yield { b: 'entry', node: n.id, pos: i, entry: e };
        i += step;
      }
      const to = desc ? n.prev : n.next;
      if (to === null) return;
      yield { b: 'next', from: n.id, to };
      n = this.get(to);
      i = desc ? n.entries.length - 1 : 0;
    }
  }

  /** 完整下降到 entry 应在的叶子，返回经过的路径。 */
  private *descend(e: Entry): Generator<BtEvent, { path: { id: number; i: number }[]; leaf: BNode; pos: number }> {
    const path: { id: number; i: number }[] = [];
    let n = this.get(this.root);
    while (!n.leaf) {
      let i = 0;
      while (i < n.entries.length && cmpEntry(e, n.entries[i]) >= 0) i++;
      yield { b: 'visit', node: n.id, depth: path.length, child: n.children[i], pos: i };
      path.push({ id: n.id, i });
      n = this.get(n.children[i]);
    }
    let pos = 0;
    while (pos < n.entries.length && cmpEntry(n.entries[pos], e) < 0) pos++;
    yield { b: 'visit', node: n.id, depth: path.length, pos };
    return { path, leaf: n, pos };
  }

  /** 插入一个条目；装不下就分裂，并把分隔键逐层向上推。 */
  *insert(e: Entry): Generator<BtEvent> {
    const { path, leaf, pos } = yield* this.descend(e);
    let node = this.set({ ...leaf, entries: [...leaf.entries.slice(0, pos), e, ...leaf.entries.slice(pos)] });
    yield { b: 'insert', node: node.id, pos, entry: e, snaps: [node], root: this.root };
    while (node.entries.length > this.maxKeys) {
      // 最右叶子上的递增插入走「90-10 分裂」：左边保持装满，和 Oracle 处理序列主键的方式一样
      const rightmost: boolean = node.leaf && node.next === null && pos === node.entries.length - 1;
      const mid: number = rightmost ? node.entries.length - 1 : Math.ceil(node.entries.length / 2);
      let sep: Entry, right: BNode;
      const snaps: BNode[] = [];
      if (node.leaf) {
        sep = node.entries[mid];
        right = this.make(true, node.entries.slice(mid), [], node.next, node.id);
        if (node.next !== null) snaps.push(this.set({ ...this.get(node.next), prev: right.id }));
        node = this.set({ ...node, entries: node.entries.slice(0, mid), next: right.id });
      } else {
        const m = Math.floor(node.entries.length / 2);
        sep = node.entries[m];
        right = this.make(false, node.entries.slice(m + 1), node.children.slice(m + 1));
        node = this.set({ ...node, entries: node.entries.slice(0, m), children: node.children.slice(0, m + 1) });
      }
      snaps.push(node, right);
      const up = path.pop();
      if (up) {
        const p = this.get(up.id);
        const parent = this.set({
          ...p,
          entries: [...p.entries.slice(0, up.i), sep, ...p.entries.slice(up.i)],
          children: [...p.children.slice(0, up.i + 1), right.id, ...p.children.slice(up.i + 1)],
        });
        snaps.push(parent);
        yield { b: 'split', node: node.id, right: right.id, sep, leaf: node.leaf, rightmost, snaps, root: this.root };
        node = parent;
      } else {
        const root = this.make(false, [sep], [node.id, right.id]);
        this.root = root.id;
        snaps.push(root);
        yield { b: 'split', node: node.id, right: right.id, sep, leaf: node.leaf, rightmost, snaps, root: this.root };
        yield { b: 'grow', node: root.id, snaps: [], root: this.root };
        return;
      }
    }
  }

  /** 删除条目。与 Oracle 一样不合并节点，空出来的位置留给以后的插入。 */
  *delete(e: Entry): Generator<BtEvent> {
    const { leaf, pos } = yield* this.descend(e);
    if (!leaf.entries[pos] || cmpEntry(leaf.entries[pos], e) !== 0) return;
    const node = this.set({ ...leaf, entries: leaf.entries.filter((_, i) => i !== pos) });
    yield { b: 'delete', node: node.id, pos, entry: e, snaps: [node], root: this.root };
  }

  /** 是否已有相同键值（唯一约束检查用，不产生动画事件）。 */
  hasKey(key: Value[]): boolean {
    for (const ev of this.scan({ key, inc: true }, { key, inc: true })) if (ev.b === 'entry') return true;
    return false;
  }

  /** 检查全部结构不变式，测试用；返回发现的问题。 */
  check(): string[] {
    const bad: string[] = [];
    const leaves: number[] = [];
    const visit = (id: number, depth: number, lo?: Entry, hi?: Entry): number => {
      const n = this.get(id);
      if (!n) { bad.push(`节点 ${id} 丢失`); return depth; }
      if (n.entries.length > this.maxKeys) bad.push(`节点 ${id} 超出容量`);
      n.entries.forEach((e, i) => {
        if (i && cmpEntry(n.entries[i - 1], e) >= 0) bad.push(`节点 ${id} 键乱序`);
        if (lo && cmpEntry(e, lo) < 0) bad.push(`节点 ${id} 键低于下界`);
        if (hi && cmpEntry(e, hi) >= 0) bad.push(`节点 ${id} 键高于上界`);
      });
      if (n.leaf) { leaves.push(id); return depth; }
      if (n.children.length !== n.entries.length + 1) bad.push(`节点 ${id} 子节点数不符`);
      const ds = n.children.map((c, i) => visit(c, depth + 1, n.entries[i - 1] ?? lo, n.entries[i] ?? hi));
      if (new Set(ds).size > 1) bad.push(`节点 ${id} 子树不等高`);
      return ds[0];
    };
    visit(this.root, 0);
    const chain = [...this.leaves()].map((l) => l.id);
    if (chain.join() !== leaves.join()) bad.push('叶子链表与树的顺序不一致');
    chain.forEach((id, i) => { if (this.get(id).prev !== (chain[i - 1] ?? null)) bad.push(`叶子 ${id} 的 prev 指针错误`); });
    return bad;
  }
}
