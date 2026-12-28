import { HASH_BUCKETS, ridPage, ridSlot, showKey, walkPlan, type BNode, type Entry, type Ev, type PlanNode, type RunResult, type Value } from '../engine';

export interface OpLive { rows: number; starts: number; logical: number; physical: number; skipped: number; open: boolean }
export interface TreeHl { index: string; node: number; pos: number; path: number[]; kind: 'visit' | 'entry' | 'next' | 'stop' | 'insert' | 'delete' | 'split'; right?: number }
export interface LiveTree { root: number; nodes: Map<number, BNode> }

/** 回放到某一步时的完整画面状态。 */
export interface Frame {
  i: number;
  ops: Map<number, OpLive>;
  frames: (number | null)[];
  /** 块号 → 最近一次访问的时刻，Map 顺序即 LRU 顺序 */
  lru: Map<number, number>;
  reads: Map<number, number>;
  logical: number;
  physical: number;
  out: number;
  active: number;
  last?: { page: number; hit: boolean; evicted?: number };
  trees: Map<string, LiveTree>;
  hl?: TreeHl;
  hash: Map<number, number[]>;
  bucket?: { op: number; b: number; probe: boolean; key: string; found: number };
  groups: Map<number, Map<string, number>>;
  group?: { op: number; key: string };
  sort: Map<number, { n: number; done: boolean }>;
  /** 合并连接两侧指针当前停在哪个键上 */
  merge: Map<number, { l: string; r: string; c: number }>;
  /** 递归 WITH 跑到第几轮，以及最近 40 轮各拿到多少行 */
  level: Map<number, { n: number; rows: number[] }>;
}

const EVERY = 2500;

/**
 * 把录好的事件重放成画面。每隔一段存一个检查点，
 * 往回拖动时从最近的检查点重算，不必从头来过。
 */
export class Replay {
  private marks: Frame[] = [];
  frame: Frame;
  readonly n: number;
  constructor(public res: RunResult) {
    this.n = res.events.length;
    this.frame = this.initial();
    this.marks.push(clone(this.frame));
  }
  private initial(): Frame {
    const b = this.res.before;
    return {
      i: 0, ops: new Map(), frames: [...b.frames], lru: new Map(b.order.map((p) => [p, 0])), reads: new Map(), logical: 0, physical: 0, out: 0, active: -1,
      trees: new Map(b.trees.map((t) => [t.name, { root: t.root, nodes: t.nodes }])), hash: new Map(), groups: new Map(), sort: new Map(), merge: new Map(), level: new Map(),
    };
  }
  seek(i: number): Frame {
    i = Math.max(0, Math.min(this.n, i));
    if (i < this.frame.i || i - this.frame.i > EVERY * 2) {
      const k = Math.min(Math.floor(i / EVERY), this.marks.length - 1);
      if (i < this.frame.i || k * EVERY > this.frame.i) this.frame = clone(this.marks[k]);
    }
    while (this.frame.i < i) {
      apply(this.frame, this.res.events[this.frame.i], this.res);
      if (this.frame.i % EVERY === 0 && this.marks.length === this.frame.i / EVERY) this.marks.push(clone(this.frame));
    }
    return this.frame;
  }
  /** 从 i 出发，按粒度找到下一个（或上一个）停靠点。 */
  next(i: number, unit: Unit, dir: 1 | -1 = 1): number {
    const ev = this.res.events;
    if (unit === 'event') return Math.max(0, Math.min(this.n, i + dir));
    const top = this.res.plan?.id ?? 0;
    const hit = (e: Ev) => (unit === 'page' ? e.t === 'page' : e.t === 'row' && e.op === top);
    for (let k = dir > 0 ? i : i - 2; k >= 0 && k < this.n; k += dir) if (hit(ev[k])) return k + 1;
    return dir > 0 ? this.n : 0;
  }
}
export type Unit = 'event' | 'page' | 'row';

function clone(f: Frame): Frame {
  return {
    ...f, ops: new Map([...f.ops].map(([k, v]) => [k, { ...v }])), frames: [...f.frames], lru: new Map(f.lru), reads: new Map(f.reads),
    trees: new Map([...f.trees].map(([k, v]) => [k, { ...v }])), hash: new Map([...f.hash].map(([k, v]) => [k, [...v]])),
    groups: new Map([...f.groups].map(([k, v]) => [k, new Map(v)])), sort: new Map([...f.sort].map(([k, v]) => [k, { ...v }])), merge: new Map(f.merge), level: new Map(f.level),
  };
}

function apply(f: Frame, e: Ev, res: RunResult) {
  f.i++;
  let o = f.ops.get(e.op);
  if (!o) f.ops.set(e.op, (o = { rows: 0, starts: 0, logical: 0, physical: 0, skipped: 0, open: false }));
  f.active = e.op;
  f.last = undefined;
  f.bucket = undefined;
  f.group = undefined;
  switch (e.t) {
    case 'open':
      o.starts++; o.open = true;
      f.hash.delete(e.op); f.groups.delete(e.op); f.sort.delete(e.op); f.merge.delete(e.op); f.level.delete(e.op);
      break;
    case 'close': o.open = false; break;
    case 'row': o.rows++; if (e.op === res.plan?.id) f.out++; break;
    case 'skip': o.skipped++; break;
    case 'page':
      o.logical++; f.logical++;
      if (!e.hit) { o.physical++; f.physical++; f.frames[e.frame] = e.page; if (e.evicted !== undefined) f.lru.delete(e.evicted); }
      f.lru.delete(e.page); f.lru.set(e.page, f.i);
      f.reads.set(e.page, (f.reads.get(e.page) ?? 0) + 1);
      f.last = { page: e.page, hit: e.hit, evicted: e.evicted };
      break;
    case 'bt': {
      const x = e.ev, t = f.trees.get(e.index)!;
      if ('snaps' in x) {
        if (x.snaps.length) { t.nodes = new Map(t.nodes); for (const s of x.snaps) t.nodes.set(s.id, s); }
        t.root = x.root;
      }
      const path = f.hl?.index === e.index ? f.hl.path : [];
      if (x.b === 'visit') f.hl = { index: e.index, node: x.node, pos: x.pos, kind: 'visit', path: x.depth === 0 ? [x.node] : [...path, x.node] };
      else if (x.b === 'next') f.hl = { index: e.index, node: x.to, pos: 0, kind: 'next', path: [...path.slice(0, -1), x.to] };
      else if (x.b === 'grow') f.hl = { index: e.index, node: x.node, pos: 0, kind: 'split', path: [x.node] };
      else if (x.b === 'split') f.hl = { index: e.index, node: x.node, pos: 0, kind: 'split', path, right: x.right };
      else f.hl = { index: e.index, node: x.node, pos: x.pos, kind: x.b, path };
      break;
    }
    case 'build': {
      const b = f.hash.get(e.op) ?? Array(HASH_BUCKETS).fill(0);
      b[e.bucket]++; f.hash.set(e.op, b);
      f.bucket = { op: e.op, b: e.bucket, probe: false, key: e.key, found: 0 };
      break;
    }
    case 'probe': f.bucket = { op: e.op, b: e.bucket, probe: true, key: e.key, found: e.found }; break;
    case 'group': { const g = f.groups.get(e.op) ?? new Map(); g.set(e.key, e.n); f.groups.set(e.op, g); f.group = { op: e.op, key: e.key }; break; }
    case 'sort': f.sort.set(e.op, { n: e.n, done: e.done }); break;
    case 'merge': f.merge.set(e.op, { l: e.l, r: e.r, c: e.c }); break;
    case 'level': f.level.set(e.op, { n: e.n, rows: [...(f.level.get(e.op)?.rows ?? []).slice(-39), e.rows] }); break;
  }
}

export const fmtVal = (v: Value) => (v === null ? 'NULL' : typeof v === 'string' ? `'${v}'` : String(v));
export const fmtKey = (e: Entry) => e.key.map((v) => (v === null ? '∅' : String(v))).join(',');
const rowText = (r: Value[], n: PlanNode | undefined) => {
  const cells = r.map((v, i) => ({ v, name: n?.schema[i]?.name })).filter((c) => c.name !== '$RID').map((c) => fmtVal(c.v));
  return cells.length > 5 ? cells.slice(0, 5).join(', ') + ' …' : cells.join(', ');
};

/** 用一句中文讲清楚一个事件。 */
export function describe(e: Ev, res: RunResult, node?: PlanNode): string {
  const n = node ?? [...walkPlan(res.plan!)].find((x) => x.id === e.op);
  const who = n ? n.cn + (n.obj ? ` ${n.obj}` : '') : '';
  switch (e.t) {
    case 'open': return n?.op === 'NL_JOIN' ? '嵌套循环启动，先向外层要第一行' : n?.op === 'HASH_JOIN' ? '哈希连接启动，先读构建侧，建哈希表' : n?.op === 'SET_HASH' ? `${n.cn}：先把右边的查询跑完，放进哈希表` : n?.op === 'RECURSIVE' ? '递归启动，先跑初始查询，得到第一批行' : n?.op === 'MERGE' ? '合并启动，先把来源表和目标表连接起来，找出谁能匹配上' : n?.op === 'CONNECT_BY' ? '层次展开启动，先找出所有的根' : `启动「${who}」`;
    case 'close': return `「${who}」已经没有更多行了`;
    case 'page': return `${e.write ? '修改' : '读'}${e.kind === 'index' ? '索引块' : '数据块'} ${e.obj} #${e.page}：${e.hit ? '在缓冲池里找到，只算一次逻辑读' : `缓冲池里没有，从磁盘读入第 ${e.frame + 1} 格（物理读）`}${e.evicted !== undefined ? `，淘汰了最久未用的 #${e.evicted}${e.flushed ? '（脏块，先写回磁盘）' : ''}` : ''}`;
    case 'row': if (n?.op === 'CONNECT_BY') { const lv = Number(e.row[n.schema.findIndex((s) => s.key === 'LEVEL')]); return `${lv === 1 ? '输出一个根' : `输出第 ${lv} 层的一行`}：${rowText(e.row, n)}`; }
      return n?.op === 'SELECT' ? `输出一行结果：${rowText(e.row, n)}` : `「${who}」向上交出一行：${rowText(e.row, n)}`;
    case 'skip': return n?.op === 'SET_HASH' ? `${n.setOp === 'MINUS' ? '右边也有，或者已经输出过' : '右边没有，或者已经输出过'}，丢弃：${rowText(e.row, n)}` : n?.op === 'MERGE' ? `这一行没有对应的分支要执行，跳过：${rowText(e.row, n.children[0])}` : n?.op === 'STOPKEY' ? `跳过 OFFSET 之前的行：${rowText(e.row, n)}` : `不满足条件，丢弃：${rowText(e.row, n)}`;
    case 'build': return `按键值 ${showKey(e.key)} 计算哈希，放进第 ${e.bucket + 1} 号桶`;
    case 'probe': return `用键值 ${showKey(e.key)} 探测第 ${e.bucket + 1} 号桶：${e.found ? `找到 ${e.found} 个匹配` : '没有匹配'}`;
    case 'group': return n?.op === 'DISTINCT' ? (e.fresh ? `第一次见到「${e.key}」，保留` : `「${e.key}」已经出现过，丢弃`) : e.fresh ? `新建分组「${e.key}」` : `累加到分组「${e.key}」，现有 ${e.n} 行`;
    case 'sort': return e.done ? `全部 ${e.n} 行排序完毕，开始依次输出` : `放入排序区，已有 ${e.n} 行`;
    case 'merge': return e.c === 0 ? `左右两边的键都是 ${e.l}，匹配` : e.c > 0 ? `左边 ${e.l}，右边 ${e.r}：右边的小，右边前进` : e.r === '（读完了）' ? '右边已经读完，不会再有匹配，提前结束' : `左边 ${e.l}，右边 ${e.r}：左边的小，左边前进`;
    case 'level': return `第 ${e.n} 轮递归：把上一轮得到的 ${e.rows} 行交给递归查询`;
    case 'stop': return `已经取够 ${e.n} 行，通知下层停工`;
    case 'dml': return `${e.action}一行：${rowText(e.row, undefined)}（块 #${ridPage(e.rid)}，槽 ${ridSlot(e.rid)}）`;
    case 'bt': return describeTree(e.ev);
  }
}
export function describeTree(x: Extract<Ev, { t: 'bt' }>['ev']): string {
  switch (x.b) {
    case 'visit': return x.child !== undefined ? `${x.depth === 0 ? '从根节点' : '在分支节点'} #${x.node} 比较分隔键，走第 ${x.pos + 1} 个孩子 → #${x.child}` : `到达叶子 #${x.node}，定位到第 ${x.pos + 1} 个位置`;
    case 'entry': return `叶子里命中条目 ${fmtKey(x.entry)}，拿到 ROWID（块 #${ridPage(x.entry.rid)}，槽 ${ridSlot(x.entry.rid)}）`;
    case 'next': return `本叶子读完，沿链表走到相邻叶子 #${x.to}，不必回到根`;
    case 'stop': return '下一个键已经越界，扫描结束';
    case 'insert': return `把 ${fmtKey(x.entry)} 插入叶子 #${x.node} 的第 ${x.pos + 1} 个位置`;
    case 'delete': return `从叶子 #${x.node} 删除 ${fmtKey(x.entry)}，空位留着不合并`;
    case 'split': return `${x.leaf ? '叶子' : '分支节点'} #${x.node} 装不下了，分裂出 #${x.right}，分隔键 ${fmtKey(x.sep)} 上推${x.rightmost ? '（递增插入，左边保持装满）' : '（一分为二）'}`;
    case 'grow': return `根节点也分裂了，新根 #${x.node} 诞生，树长高一层`;
  }
}
