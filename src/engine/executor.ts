import { exprText, type Expr } from './ast';
import { type Bound, type BtEvent } from './btree';
import { checksOf, indexable, keyOf, type Index, type Table } from './catalog';
import { compile, PRIOR, type Fn, type RunEnv, type Slot } from './expr';
import type { PlanNode } from './plan';
import { BLOCK_SIZE, BufferPool, fits, makeRid, ridPage, ridSlot, rowBytes, type HeapPage } from './storage';
import { bucketOf, hashKey, type Ev } from './trace';
import { isDate } from './format';
import { cleanNumber, cmpValue, parseNum, SqlError, typeText, type Column, type Row, type Value } from './types';

export interface ExecCtx extends RunEnv {
  /** 子查询编号 → 子计划 */
  subs: Map<number, PlanNode>;
  /** 录像写满后，事件不再穿过层层生成器上报，而是在产生它的那一层就地计数：长查询能快好几倍 */
  tap: { full: boolean; count(e: Ev): void; skip(op: number): void };
  /** 表达式求值途中产生的事件（来自子查询），由最近的 exec 外壳转交出去 */
  side: Ev[];
  tables: Map<string, Table>;
  indexes: Map<string, Index>;
  pool: BufferPool;
  pageOf: (id: number) => HeapPage;
  allocHeap: (t: Table) => HeapPage;
  /** 出错时按相反顺序执行，撤销本语句已做的修改 */
  undo: (() => void)[];
  /** 递归 WITH：编号 → 上一轮得到的行 */
  work: Map<number, Row[]>;
  /** MERGE 各做了多少，用来组织结果消息 */
  tally: { updated: number; deleted: number; inserted: number };
}

/** 算子之间传递的东西：数组是一行数据，对象是给动画看的事件。 */
export type Item = Row | Ev;
export type Gen = Generator<Item, void, void>;
const isRow = (x: Item): x is Row => Array.isArray(x);

/** 沿子树往下找，把外层行的 schema 交给参数化的索引扫描。 */
interface Param { row: Row; schema: Slot[] }

/**
 * 执行一个算子。这里统一包一层，负责发出 open / row / close 事件，
 * 具体算法见各 impl。整棵计划就是一串套在一起的生成器：拉一下，动一步。
 */
export function* exec(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const { tap } = ctx;
  if (tap.full) tap.count({ t: 'open', op: n.id }); else yield { t: 'open', op: n.id };
  for (const x of impl(n, ctx, param)) {
    if (ctx.side.length) yield* ctx.side.splice(0);
    if (isRow(x)) {
      const e: Ev = { t: 'row', op: n.id, row: x };
      if (tap.full) tap.count(e); else yield e;
      yield x;
    } else if (tap.full) tap.count(x);
    else yield x;
  }
  if (ctx.side.length) yield* ctx.side.splice(0);
  if (tap.full) tap.count({ t: 'close', op: n.id }); else yield { t: 'close', op: n.id };
}

/**
 * 给上下文装上执行子查询的能力。表达式求值是普通函数调用，不能 yield，
 * 所以子查询的事件先攒在 side 里；每层子查询有自己的 side，不会互相串。
 */
export function withSubs(ctx: ExecCtx): ExecCtx {
  ctx.runSub = (id, outer, limit) => {
    const rows: Row[] = [];
    const inner = withSubs({ ...ctx, outer, side: [] });
    for (const x of exec(ctx.subs.get(id)!, inner)) {
      if (!isRow(x)) ctx.side.push(x);
      else if (rows.push(x) >= limit) break;
      if (ctx.side.length > 3_000_000) throw new SqlError('子查询执行的步骤太多，已中止', 0, 1, '试着给子查询的关联列建索引，或改写成 JOIN。', 'ORA-01013');
    }
    return rows;
  };
  return ctx;
}

const all = (es: Expr[], schema: Slot[], ctx: ExecCtx): Fn => {
  const fs = es.map((e) => compile(e, schema, ctx));
  return (r) => { for (const f of fs) if (f(r) !== true) return false; return true; };
};

function impl(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  switch (n.op) {
    case 'DUAL': return dual(n, ctx);
    case 'VIEW': return view(n, ctx, param);
    case 'CONNECT_BY': return connectBy(n, ctx);
    case 'WINDOW': return windowSort(n, ctx, param);
    case 'TABLE_FULL': return tableFull(n, ctx);
    case 'INDEX_SCAN': return indexScan(n, ctx, param);
    case 'TABLE_ROWID': return tableByRowid(n, ctx, param);
    case 'NL_JOIN': return nestedLoops(n, ctx, param);
    case 'HASH_JOIN': return hashJoin(n, ctx, param);
    case 'MERGE_JOIN': return mergeJoin(n, ctx, param);
    case 'UNION_ALL': return unionAll(n, ctx, param);
    case 'SET_HASH': return setHash(n, ctx, param);
    case 'FILTER': return filter(n, ctx, param);
    case 'SORT': return sort(n, ctx, param);
    case 'HASH_AGG': case 'SCALAR_AGG': return aggregate(n, ctx, param);
    case 'DISTINCT': return distinct(n, ctx, param);
    case 'STOPKEY': return stopkey(n, ctx, param);
    case 'SELECT': return project(n, ctx, param);
    case 'DELETE': case 'UPDATE': return modify(n, ctx);
    case 'MERGE': return merge(n, ctx);
    case 'RECURSIVE': return recursive(n, ctx, param);
    case 'PUMP': return pump(n, ctx);
    default: throw new SqlError(`算子 ${n.op} 无法直接执行`);
  }
}

function page(ctx: ExecCtx, op: number, id: number, obj: string, kind: 'heap' | 'index', write = false): Ev {
  return { t: 'page', op, page: id, obj, kind, write: write || undefined, ...ctx.pool.access(id, write) };
}
const bt = (n: number, index: string, ev: BtEvent): Ev => ({ t: 'bt', op: n, index, ev });

function* dual(n: PlanNode, ctx: ExecCtx): Gen {
  const r: Row = ['X', 0];
  if (all(n.filters, n.schema, ctx)(r)) yield r;
}

function* tableFull(n: PlanNode, ctx: ExecCtx): Gen {
  const t = ctx.tables.get(n.obj!)!;
  const ok = all(n.filters, n.schema, ctx);
  for (const p of [...t.pages]) {
    yield page(ctx, n.id, p.id, t.name, 'heap');
    for (let s = 0; s < p.rows.length; s++) {
      const src = p.rows[s];
      if (!src) continue;
      const row = [...src, makeRid(p.id, s)];
      if (ok(row)) yield row;
      else if (ctx.tap.full) ctx.tap.skip(n.id);
      else yield { t: 'skip', op: n.id, row };
    }
  }
}

function* indexScan(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const ix = ctx.indexes.get(n.obj!)!;
  const sc = n.scan!;
  const val = (e: Expr): Value => compile(e, param?.schema ?? [], ctx)(param?.row ?? []);
  const eq = sc.eq.map(val);
  if (eq.some((v) => v === null)) return; // 和 NULL 比较永远不成立
  const ranges: { low?: Bound; high?: Bound }[] = [];
  if (sc.inList) {
    const vals = [...new Set(sc.inList.map(val))].filter((v) => v !== null).sort(cmpValue);
    if (sc.desc) vals.reverse();
    for (const v of vals) ranges.push({ low: { key: [...eq, v], inc: true }, high: { key: [...eq, v], inc: true } });
  } else {
    let low: Bound | undefined = eq.length ? { key: eq, inc: true } : undefined, high = low;
    if (sc.low || sc.high) {
      const lo = sc.low && val(sc.low.e), hi = sc.high && val(sc.high.e);
      if (lo === null || hi === null) return;
      if (sc.low) low = { key: [...eq, lo!], inc: sc.low.inc };
      // NULL 排在最后；只有下界时要在第一个 NULL 之前停住
      high = sc.high ? { key: [...eq, hi!], inc: sc.high.inc } : { key: [...eq, null], inc: false };
    }
    ranges.push({ low, high });
  }
  const ok = all(n.filters, n.schema, ctx);
  for (const { low, high } of ranges) {
    for (const ev of ix.tree.scan(low, high, sc.desc)) {
      if (ev.b === 'visit') yield page(ctx, n.id, ev.node, ix.name, 'index');
      if (ev.b === 'next') yield page(ctx, n.id, ev.to, ix.name, 'index');
      yield bt(n.id, ix.name, ev);
      if (ev.b !== 'entry') continue;
      const row = [...ev.entry.key, ev.entry.rid];
      if (ok(row)) {
        yield row;
        if (sc.kind === 'unique') return;
      } else yield { t: 'skip', op: n.id, row };
    }
  }
}

function* tableByRowid(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const t = ctx.tables.get(n.obj!)!;
  const ok = all(n.filters, n.schema, ctx);
  let pinned = -1; // 连续几行在同一块时，块一直被钉住，不重复计逻辑读（聚簇因子就是这么影响读取次数的）
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const rid = x[x.length - 1] as number;
    if (ridPage(rid) !== pinned) yield page(ctx, n.id, (pinned = ridPage(rid)), t.name, 'heap');
    const src = ctx.pageOf(ridPage(rid)).rows[ridSlot(rid)]!;
    const row = [...src, rid];
    if (ok(row)) yield row;
    else yield { t: 'skip', op: n.id, row };
  }
}

function* nestedLoops(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const [L, R] = n.children;
  const ok = all(n.filters, n.semi ? [...L.schema, ...R.schema] : n.schema, ctx);
  const keepL = n.preserved === 0 || n.preserved === 'both', keepR = n.preserved === 1 || n.preserved === 'both';
  // 要保留内层时，内层不会参数化，每一遍的行和次序都相同，所以用序号就能记住谁匹配过
  const hit = new Set<number>();
  for (const a of exec(L, ctx, param)) {
    if (!isRow(a)) { yield a; continue; }
    let matched = false, at = -1;
    for (const b of exec(R, ctx, { row: a, schema: L.schema })) {
      if (!isRow(b)) { yield b; continue; }
      at++;
      const row = [...a, ...b];
      if (ok(row)) { matched = true; if (keepR) hit.add(at); if (n.semi) break; yield row; }
      else if (ctx.tap.full) ctx.tap.skip(n.id);
      else yield { t: 'skip', op: n.id, row };
    }
    if (n.semi) { if (matched === (n.semi === 'semi')) yield a; else yield { t: 'skip', op: n.id, row: a }; }
    else if (!matched && keepL) yield [...a, ...R.schema.map(() => null)];
  }
  if (!keepR) return;
  let at = -1;
  const nulls = L.schema.map(() => null);
  for (const b of exec(R, ctx, param)) {
    if (!isRow(b)) yield b;
    else if (!hit.has(++at)) yield [...nulls, ...b];
  }
}

function* hashJoin(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const [B, P] = n.children;
  const kb = n.keys![0].map((e) => compile(e, B.schema, ctx)), kp = n.keys![1].map((e) => compile(e, P.schema, ctx));
  const ok = all(n.filters, n.semi ? [...B.schema, ...P.schema] : n.schema, ctx);
  const table = new Map<string, { row: Row; hit: boolean }[]>();
  const keepB = n.preserved === 0 || n.preserved === 'both', keepP = n.preserved === 1 || n.preserved === 'both';
  let sawNull = false, built = 0;
  const orphan: Row[] = []; // 键为 NULL 的保留行，不可能匹配，最后直接补 NULL 输出
  for (const x of exec(B, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const k = kb.map((f) => f(x) as Value);
    built++;
    if (k.some((v) => v === null)) {
      // NOT IN 的列表里有 NULL：谁都不能确定“不在其中”，结果必为空
      if (n.semi === 'na') { sawNull = true; break; }
      if (keepB) orphan.push(x);
      continue;
    }
    const key = hashKey(k);
    const list = table.get(key);
    if (list) list.push({ row: x, hit: false });
    else table.set(key, [{ row: x, hit: false }]);
    yield { t: 'build', op: n.id, bucket: bucketOf(key), key };
  }
  // 内连接时构建侧为空，结果必空，连探测侧都不用读
  if (sawNull || (!table.size && n.preserved === undefined && (!n.semi || n.semi === 'semi'))) return;
  for (const x of exec(P, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const k = kp.map((f) => f(x) as Value);
    let matched = false;
    if (!k.some((v) => v === null)) {
      const key = hashKey(k);
      const list = table.get(key) ?? [];
      yield { t: 'probe', op: n.id, bucket: bucketOf(key), key, found: list.length };
      for (const e of list) {
        const row = [...e.row, ...x];
        if (ok(row)) { matched = true; e.hit = true; if (n.semi) break; yield row; }
        else yield { t: 'skip', op: n.id, row };
      }
    }
    if (n.semi) {
      const unknown = n.semi === 'na' && built > 0 && k.some((v) => v === null);
      if (matched === (n.semi === 'semi') && !unknown) yield x; else yield { t: 'skip', op: n.id, row: x };
    } else if (!matched && keepP) yield [...B.schema.map(() => null), ...x];
  }
  if (keepB) {
    const nulls = P.schema.map(() => null);
    for (const list of table.values()) for (const e of list) if (!e.hit) yield [...e.row, ...nulls];
    for (const r of orphan) yield [...r, ...nulls];
  }
}

/** 排序合并连接：两边都已按键升序，NULL 在最后。右边键相同的一组先攒起来，供左边相同的键反复使用。 */
function* mergeJoin(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const [L, R] = n.children;
  const kl = n.keys![0].map((e) => compile(e, L.schema, ctx)), kr = n.keys![1].map((e) => compile(e, R.schema, ctx));
  const ok = all(n.filters, n.schema, ctx);
  const right = exec(R, ctx, param);
  const show = (k: Value[] | null) => (k ? k.map((v) => v ?? 'NULL').join(', ') : '（读完了）');
  const cmp = (a: Value[], b: Value[]) => { for (let i = 0; i < a.length; i++) { const c = cmpValue(a[i], b[i]); if (c) return c; } return 0; };
  type Head = { k: Value[]; row: Row } | null;
  let next = null as Head; // 右边已读出、还没归组的一行
  function* pull(): Generator<Ev, void, void> {
    for (;;) {
      const x = right.next();
      if (x.done) { next = null; return; }
      if (!isRow(x.value)) { yield x.value; continue; }
      next = { k: kr.map((f) => f(x.value as Row) as Value), row: x.value };
      if (next.k.includes(null)) { next = null; continue; } // NULL 不等于任何值
      return;
    }
  }
  let group: Row[] = [], gk: Value[] | null = null, started = false;
  for (const a of exec(L, ctx, param)) {
    if (!isRow(a)) { yield a; continue; }
    const k = kl.map((f) => f(a) as Value);
    if (k.includes(null)) continue;
    if (!started) { started = true; yield* pull(); }
    if (!gk || cmp(gk, k) !== 0) {
      group = []; gk = null;
      while (next && cmp(next.k, k) < 0) { yield { t: 'merge', op: n.id, l: show(k), r: show(next.k), c: 1 }; yield* pull(); }
      const cur = next as Head;
      if (!cur) { yield { t: 'merge', op: n.id, l: show(k), r: show(null), c: -1 }; return; } // 右边已空，后面不可能再有匹配
      if (cmp(cur.k, k) > 0) { yield { t: 'merge', op: n.id, l: show(k), r: show(cur.k), c: -1 }; continue; }
      gk = k;
      while (next && cmp(next.k, k) === 0) { group.push(next.row); yield* pull(); }
    }
    yield { t: 'merge', op: n.id, l: show(k), r: show(gk), c: 0 };
    for (const b of group) {
      const row = [...a, ...b];
      if (ok(row)) yield row;
      else if (ctx.tap.full) ctx.tap.skip(n.id);
      else yield { t: 'skip', op: n.id, row };
    }
  }
}

function* unionAll(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  for (const c of n.children) yield* exec(c, ctx, param);
}

/** INTERSECT / MINUS：右边进哈希表，左边逐行查。结果去重，NULL 与 NULL 视为相同。 */
function* setHash(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const [L, R] = n.children;
  const right = new Set<string>(), seen = new Set<string>();
  for (const x of exec(R, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const key = hashKey(x);
    if (right.has(key)) continue;
    right.add(key);
    yield { t: 'build', op: n.id, bucket: bucketOf(key), key };
  }
  if (!right.size && n.setOp === 'INTERSECT') return; // 右边为空，交集必空，左边不用读
  for (const x of exec(L, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const key = hashKey(x), hit = right.has(key);
    yield { t: 'probe', op: n.id, bucket: bucketOf(key), key, found: hit ? 1 : 0 };
    if (hit === (n.setOp === 'INTERSECT') && !seen.has(key)) { seen.add(key); yield x; }
    else yield { t: 'skip', op: n.id, row: x };
  }
}

/** 递归最多跑多少轮。正常的层级数据远远到不了，到了多半是忘了写终止条件。 */
const MAX_LEVELS = 20_000;
/**
 * 递归 WITH：第一个子节点给出初始的行，第二个反复执行，每次只看上一轮新得到的行。
 * 每一轮的结果完全由上一轮决定，所以某一轮的行若和从前某一轮完全相同，就必然永远循环下去。
 */
function* recursive(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const [A, R] = n.children;
  let last: Row[] = [];
  for (const x of exec(A, ctx, param)) { if (isRow(x)) last.push(x); yield x; }
  let mark = '', markAt = 0;
  for (let i = 1; last.length; i++) {
    // Brent 判圈：只记住第 1、2、4、8…轮，周期再长也能发现，而内存只占一份
    const sig = last.map((r) => JSON.stringify(r)).sort().join('\n');
    if (sig === mark) throw new SqlError(`递归查询陷入了循环：第 ${i} 轮得到的行和第 ${markAt} 轮完全一样`, 0, 1, '数据里可能有环。可以加一列记录层数，在 WHERE 里限制最多几层；也可以记录走过的路径，跳过已经在路径里的行。', 'ORA-32044');
    if ((i & (i - 1)) === 0) { mark = sig; markAt = i; }
    if (i > MAX_LEVELS) throw new SqlError(`递归已经跑了 ${MAX_LEVELS} 轮还没有结束，已中止`, 0, 1, '检查递归查询的 WHERE：要有一个条件，让它总有一轮不再产生新行。', 'ORA-01013');
    yield { t: 'level', op: n.id, n: i, rows: last.length };
    ctx.work.set(n.pump!, last);
    const next: Row[] = [];
    for (const x of exec(R, ctx, param)) { if (isRow(x)) next.push(x); yield x; }
    last = next;
  }
}
function* pump(n: PlanNode, ctx: ExecCtx): Gen { for (const r of ctx.work.get(n.pump!) ?? []) yield r; }

/** 内联视图：算出内层查询的输出列，再应用外层推给它的条件。 */
function* view(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const fs = n.items!.map((i) => compile(i.e, n.children[0].schema, ctx));
  const ok = all(n.filters, n.schema, ctx);
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const row = fs.map((f) => f(x) as Value);
    if (ok(row)) yield row; else yield { t: 'skip', op: n.id, row };
  }
}

/**
 * 层次查询。先找根，再对树上的每一行执行一次右侧子计划，找它的直接下级，深度优先输出。
 * 用显式的栈而不是递归：CONNECT BY LEVEL <= 100000 这样的写法会有十万层。
 */
function* connectBy(n: PlanNode, ctx: ExecCtx): Gen {
  const [S, C] = n.children, h = n.hier!;
  const slots = (from: Slot[]) => h.base.map((b) => from.findIndex((s) => s.key === b.key));
  const pickS = slots(S.schema), pickC = slots(C.schema);
  const up: Slot[] = [...h.base.map((s) => ({ ...s, key: PRIOR + s.key })), { key: 'LEVEL', name: 'LEVEL', type: 'NUMBER' }];
  const gate = all(h.gates, up, ctx), ok = all(h.rest, [...up, ...C.schema], ctx);
  const own: Slot[] = [...h.base, ...up];
  const priors = h.priors.map((k) => up.findIndex((s) => s.key === k));
  const funcs = h.funcs.map((e) => { const f = e as Expr & { k: 'fn' }; return { path: f.name === 'SYS_CONNECT_BY_PATH', f: compile(f.args[0], own, ctx), sep: f.args[1]?.k === 'lit' ? String(f.args[1].v) : '' }; });
  const keys = h.siblings.map((o) => ({ f: compile(o.e, h.base, ctx), desc: o.desc, nf: o.nullsFirst ?? o.desc }));
  const sorted = (rows: Row[]) => {
    if (!keys.length) return rows;
    const ks = rows.map((r) => keys.map((k) => k.f(r) as Value));
    const cmp = (a: number, b: number) => {
      for (let i = 0; i < keys.length; i++) {
        const x = ks[a][i], y = ks[b][i];
        if (x === y) continue;
        if (x === null || y === null) return (x === null) === keys[i].nf ? -1 : 1;
        return (x < y ? -1 : 1) * (keys[i].desc ? -1 : 1);
      }
      return a - b;
    };
    return rows.map((_, i) => i).sort(cmp).map((i) => rows[i]);
  };
  interface Node { row: Row; id: string; level: number; vals: Value[]; up: Node | null }
  const none: Row = h.base.map(() => null);
  const make = (row: Row, parent: Node | null): Node => {
    const level = (parent?.level ?? 0) + 1;
    const w = [...row, ...(parent?.row ?? none), level];
    const vals = funcs.map((x, i): Value => {
      if (x.path) return `${parent?.vals[i] ?? ''}${x.sep}${x.f(w) ?? ''}`;
      return parent ? parent.vals[i] : (x.f(w) as Value);
    });
    return { row, id: h.check ? hashKey(row) : '', level, vals, up: parent };
  };

  const roots: Row[] = [];
  for (const x of exec(S, ctx)) { if (isRow(x)) roots.push(pickS.map((i) => x[i])); else yield x; }
  const stack: Node[] = [];
  const push = (rows: Row[], parent: Node | null) => { const s = sorted(rows); for (let i = s.length - 1; i >= 0; i--) stack.push(make(s[i], parent)); };
  push(roots, null);
  while (stack.length) {
    const cur = stack.pop()!;
    const p: Row = [...cur.row, cur.level + 1];
    const kids: Row[] = [];
    let cycle = 0;
    if (gate(p)) {
      for (const x of exec(C, ctx, { row: p, schema: up })) {
        if (!isRow(x)) { yield x; continue; }
        if (h.rest.length && !ok([...p, ...x])) { if (ctx.tap.full) ctx.tap.skip(n.id); else yield { t: 'skip', op: n.id, row: x }; continue; }
        const row = pickC.map((i) => x[i]);
        if (h.check) {
          const id = hashKey(row);
          let a: Node | null = cur;
          while (a && a.id !== id) a = a.up;
          if (a) {
            if (!h.nocycle) throw new SqlError('层次数据里有环：某一行的下级又是它自己的上级', 0, 1, '写成 CONNECT BY NOCYCLE 可以跳过环；再配合 CONNECT_BY_ISCYCLE = 1 找出是哪一行造成的。', 'ORA-01436');
            cycle = 1;
            continue;
          }
        }
        kids.push(row);
      }
    }
    const parent: Row = [...(cur.up?.row ?? none), cur.level];
    yield [...cur.row, ...priors.map((i) => parent[i]), cur.level, kids.length ? 0 : 1, cycle, ...cur.vals];
    push(kids, cur);
  }
}

/** 窗口函数：收齐所有行，对每个窗口分区、排序、计算，再按第一个窗口的顺序输出。 */
function* windowSort(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const sch = n.children[0].schema;
  const rows: Row[] = [];
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    rows.push(x);
    yield { t: 'sort', op: n.id, n: rows.length, done: false };
  }
  const out: Value[][] = rows.map(() => []);
  let first: number[] | undefined;
  for (const w of n.windows!) {
    if (w.k !== 'fn' || !w.over) continue;
    const { partition, order, frame } = w.over;
    const pf = partition.map((e) => compile(e, sch, ctx)), of = order.map((o) => compile(o.e, sch, ctx)), af = w.args.map((e) => compile(e, sch, ctx));
    const pk = rows.map((r) => pf.map((f) => f(r) as Value)), ok = rows.map((r) => of.map((f) => f(r) as Value));
    const cmpP = (a: number, b: number) => { for (let i = 0; i < pf.length; i++) { const c = cmpValue(pk[a][i], pk[b][i]); if (c) return c; } return 0; };
    const cmpO = (a: number, b: number) => {
      for (let i = 0; i < of.length; i++) {
        const x = ok[a][i], y = ok[b][i], d = order[i].desc;
        if (x === y) continue;
        if (x === null || y === null) return (x === null) === (order[i].nullsFirst ?? d) ? -1 : 1;
        return (x < y ? -1 : 1) * (d ? -1 : 1);
      }
      return 0;
    };
    const idx = rows.map((_, i) => i).sort((a, b) => cmpP(a, b) || cmpO(a, b) || a - b);
    first ??= idx;
    for (let s = 0; s < idx.length;) {
      let e = s + 1;
      while (e < idx.length && cmpP(idx[s], idx[e]) === 0) e++;
      const part = idx.slice(s, e), m = part.length;
      const args = part.map((i) => af.map((f) => f(rows[i]) as Value));
      let rank = 0, dense = 0, peerEnd = 0;
      for (let i = 0; i < m; i++) {
        if (i === 0 || cmpO(part[i - 1], part[i]) !== 0) { rank = i + 1; dense++; peerEnd = i; while (peerEnd + 1 < m && cmpO(part[i], part[peerEnd + 1]) === 0) peerEnd++; }
        let v: Value;
        switch (w.name) {
          case 'ROW_NUMBER': v = i + 1; break;
          case 'RANK': v = rank; break;
          case 'DENSE_RANK': v = dense; break;
          case 'NTILE': { const k = Math.max(1, Number(args[i][0])), q = Math.floor(m / k), r = m % k; v = i < r * (q + 1) ? Math.floor(i / (q + 1)) + 1 : r + Math.floor((i - r * (q + 1)) / Math.max(1, q)) + 1; break; }
          case 'LAG': case 'LEAD': { const j = i + (w.name === 'LAG' ? -1 : 1) * Number(args[i][1] ?? 1); v = j >= 0 && j < m ? args[j][0] : args[i][2] ?? null; break; }
          default: {
            // 默认范围：有 ORDER BY 时从头到当前行（含并列的行），没有则是整个分区
            let lo = 0, hi = order.length ? peerEnd : m - 1;
            if (frame) {
              const at = (f: typeof frame.lo, d: number, un: number) => (f.at === 'unbounded' ? un : f.at === 'offset' ? i + d * f.n : i);
              lo = Math.max(0, at(frame.lo, frame.loDir, frame.loDir < 0 ? 0 : m));
              hi = Math.min(m - 1, at(frame.hi, frame.hiDir, frame.hiDir < 0 ? -1 : m - 1));
            }
            v = w.name === 'FIRST_VALUE' ? (lo <= hi ? args[lo][0] : null) : w.name === 'LAST_VALUE' ? (lo <= hi ? args[hi][0] : null) : foldAgg(w.name, w.star ? null : args.slice(lo, hi + 1).map((a) => a[0]), hi - lo + 1, !!w.distinct);
          }
        }
        out[part[i]].push(v);
      }
      s = e;
    }
  }
  yield { t: 'sort', op: n.id, n: rows.length, done: true };
  for (const i of first ?? []) yield [...rows[i], ...out[i]];
}
/** 需要看到全部取值才能算的聚合。样本方差除以 n − 1；只有一个值时，Oracle 规定为 0。 */
function spread(name: string, xs: number[]): number | null {
  const n = xs.length;
  if (!n) return null;
  if (name === 'MEDIAN') { const s = [...xs].sort((a, b) => a - b), m = n >> 1; return cleanNumber(n % 2 ? s[m] : (s[m - 1] + s[m]) / 2); }
  const avg = xs.reduce((a, b) => a + b, 0) / n;
  const v = n === 1 ? 0 : xs.reduce((a, b) => a + (b - avg) ** 2, 0) / (n - 1);
  return cleanNumber(name === 'STDDEV' ? Math.sqrt(v) : v);
}
const SPREAD = new Set(['STDDEV', 'VARIANCE', 'MEDIAN']);
function foldAgg(name: string, vals: Value[] | null, count: number, distinct: boolean): Value {
  if (!vals) return Math.max(0, count);
  let xs = vals.filter((v) => v !== null);
  if (distinct) xs = [...new Set(xs)];
  if (name === 'COUNT') return xs.length;
  if (!xs.length) return null;
  if (name === 'MIN') return xs.reduce((a, b) => (cmpValue(a, b) <= 0 ? a : b));
  if (name === 'MAX') return xs.reduce((a, b) => (cmpValue(a, b) >= 0 ? a : b));
  if (SPREAD.has(name)) return spread(name, xs as number[]);
  const sum = (xs as number[]).reduce((a, b) => a + b, 0);
  return cleanNumber(name === 'SUM' ? sum : sum / xs.length);
}

function* filter(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const ok = all(n.filters, n.schema, ctx);
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) yield x;
    else if (ok(x)) yield x;
    else yield { t: 'skip', op: n.id, row: x };
  }
}

function* sort(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const keys = n.sort!.map((s) => ({ f: compile(s.e, n.schema, ctx), desc: s.desc, nf: s.nullsFirst }));
  let buf: { k: Value[]; row: Row; seq: number }[] = [];
  const cmp = (a: (typeof buf)[0], b: (typeof buf)[0]) => {
    for (let i = 0; i < keys.length; i++) {
      const x = a.k[i], y = b.k[i];
      if (x === y) continue;
      if (x === null || y === null) return (x === null) === keys[i].nf ? -1 : 1;
      return (x < y ? -1 : 1) * (keys[i].desc ? -1 : 1);
    }
    return a.seq - b.seq; // 稳定排序，结果可复现
  };
  let seq = 0;
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const e = { k: keys.map((k) => k.f(x) as Value), row: x, seq: seq++ };
    if (n.topN !== undefined) {
      // Top-N：只维护一个长度为 N 的有序数组，用不着保存全部行
      if (buf.length < n.topN || (n.topN > 0 && cmp(e, buf[buf.length - 1]) < 0)) {
        let lo = 0, hi = buf.length;
        while (lo < hi) { const m = (lo + hi) >> 1; if (cmp(e, buf[m]) < 0) hi = m; else lo = m + 1; }
        buf.splice(lo, 0, e);
        if (buf.length > n.topN) buf.pop();
      }
    } else buf.push(e);
    yield { t: 'sort', op: n.id, n: buf.length, done: false };
  }
  if (n.topN === undefined) buf = buf.sort(cmp);
  yield { t: 'sort', op: n.id, n: buf.length, done: true };
  for (const e of buf) yield e.row;
}

interface Acc { all?: number[]; list?: { v: string; k: Value[] }[]; n: number; sum: number; min: Value; max: Value; seen?: Set<Value> }
function* aggregate(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const child = n.children[0];
  const gf = n.groups!.map((g) => compile(g, child.schema, ctx));
  const aggs = n.aggs!.map((a) => {
    if (a.k !== 'fn') throw new SqlError('内部错误：不是聚合函数');
    return { name: a.name, star: !!a.star, distinct: !!a.distinct, f: a.star ? () => 1 : compile(a.args[0], child.schema, ctx), sep: a.args[1] && compile(a.args[1], child.schema, ctx), order: a.within?.map((o) => ({ f: compile(o.e, child.schema, ctx), desc: o.desc, nf: o.nullsFirst ?? o.desc })) ?? [] };
  });
  const fresh = (): Acc[] => aggs.map((a) => ({ n: 0, sum: 0, min: null, max: null, seen: a.distinct ? new Set() : undefined, list: a.name === 'LISTAGG' ? [] : undefined, all: SPREAD.has(a.name) ? [] : undefined }));
  // ROLLUP / CUBE：一行同时累加到每一种分组；被汇总掉的键换成 NULL
  const sets = n.gsets ?? [gf.map((_, i) => i)];
  const keep = sets.map((s) => gf.map((_, i) => s.includes(i)));
  /** GROUPING(a) 是 0 或 1；GROUPING_ID(a, b) 把它们拼成二进制数 */
  const flags = keep.map((k) => (n.grouping ?? []).map((g) => (g as Expr & { k: 'fn' }).args.reduce((v, a) => v * 2 + (k[n.groups!.findIndex((x) => exprText(x) === exprText(a))] ? 0 : 1), 0)));
  const groups = new Map<string, { key: Row; set: number; accs: Acc[]; count: number; sep?: Map<number, string> }>();
  // 没有输入行时，总计也要输出一行
  if (n.op === 'SCALAR_AGG' || n.gsets) sets.forEach((s, k) => { if (!s.length) groups.set(`${k}:` + hashKey(gf.map(() => null)), { key: gf.map(() => null), set: k, accs: fresh(), count: 0 }); });
  for (const x of exec(child, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const whole = gf.map((f) => f(x) as Value), input = aggs.map((a) => a.f(x) as Value);
    for (let k = 0; k < sets.length; k++) {
      const key = n.gsets ? whole.map((v, i) => (keep[k][i] ? v : null)) : whole;
      const hk = `${k}:` + hashKey(key);
      let g = groups.get(hk);
      const isNew = !g;
      if (!g) groups.set(hk, (g = { key, set: k, accs: fresh(), count: 0 }));
      g.count++;
      aggs.forEach((a, i) => {
        const v = input[i], c = g.accs[i];
        if (v === null) return; // 聚合函数忽略 NULL
        if (c.seen) { if (c.seen.has(v)) return; c.seen.add(v); }
        c.n++;
        if (c.list) { c.list.push({ v: String(v), k: a.order.map((o) => o.f(x) as Value) }); if (!g.sep) g.sep = new Map(); if (!g.sep.has(i)) g.sep.set(i, String(a.sep?.(x) ?? '')); return; }
        if (c.all) { c.all.push(v as number); return; }
        if (typeof v === 'number') c.sum += v;
        if (c.min === null || cmpValue(v, c.min) < 0) c.min = v;
        if (c.max === null || cmpValue(v, c.max) > 0) c.max = v;
      });
      yield { t: 'group', op: n.id, key: key.map((v, i) => (keep[k][i] ? v ?? 'NULL' : '∑')).join(' · ') || '全部行', fresh: isNew || g.count === 1, n: g.count };
    }
  }
  // 先输出最细的分组，再是各级小计，最后总计
  const out = n.gsets ? [...groups.values()].sort((a, b) => a.set - b.set) : groups.values();
  for (const g of out) {
    yield [...g.key, ...aggs.map((a, i): Value => {
      const c = g.accs[i];
      switch (a.name) {
        case 'COUNT': return c.n;
        case 'SUM': return c.n ? cleanNumber(c.sum) : null;
        case 'AVG': return c.n ? cleanNumber(c.sum / c.n) : null;
        case 'MIN': return c.min;
        case 'STDDEV': case 'VARIANCE': case 'MEDIAN': return spread(a.name, c.all!);
        case 'LISTAGG': return c.list!.length ? listAgg(c.list!, a.order, g.sep!.get(i)!) : null;
        default: return c.max;
      }
    }), ...flags[g.set]];
  }
}

function listAgg(list: { v: string; k: Value[] }[], order: { desc: boolean; nf: boolean }[], sep: string): string {
  const s = list.map((e, i) => ({ ...e, i })).sort((a, b) => {
    for (let i = 0; i < order.length; i++) {
      const x = a.k[i], y = b.k[i];
      if (x === y) continue;
      if (x === null || y === null) return (x === null) === order[i].nf ? -1 : 1;
      return (x < y ? -1 : 1) * (order[i].desc ? -1 : 1);
    }
    return a.i - b.i;
  }).map((e) => e.v).join(sep);
  if (s.length > 4000) throw new SqlError(`LISTAGG 拼出来的字符串太长：${s.length} 个字符，最多 4000`, 0, 1, '分组分得再细一点，或先过滤掉不需要的行。', 'ORA-01489');
  return s;
}

function* distinct(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const fs = n.items!.map((i) => compile(i.e, n.children[0].schema, ctx));
  const seen = new Map<string, number>();
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const row = fs.map((f) => f(x) as Value);
    const k = JSON.stringify(row);
    const c = (seen.get(k) ?? 0) + 1;
    seen.set(k, c);
    yield { t: 'group', op: n.id, key: row.map((v) => v ?? 'NULL').join(' · '), fresh: c === 1, n: c };
    if (c === 1) yield row;
  }
}

function* stopkey(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const skip = n.offset ?? 0, limit = n.limit ?? Infinity;
  if (limit <= 0) { yield { t: 'stop', op: n.id, n: 0 }; return; }
  const tie = n.ties?.map((s) => compile(s.e, n.children[0].schema, ctx));
  let i = 0, edge: Value[] = [];
  for (const y of exec(n.children[0], ctx, param)) {
    if (!isRow(y)) { yield y; continue; }
    const x = n.numbered ? [...y, i + 1] : y;
    if (i++ < skip) { yield { t: 'skip', op: n.id, row: x }; continue; }
    if (i > skip + limit) {
      // WITH TIES：名额已满，只有和最后一行并列的才继续输出
      if (tie!.some((f, k) => f(y) !== edge[k])) { yield { t: 'stop', op: n.id, n: i - skip - 1 }; return; }
      yield x;
      continue;
    }
    yield x;
    if (i === skip + limit) {
      if (!tie) { yield { t: 'stop', op: n.id, n: i - skip }; return; }
      edge = tie.map((f) => f(y) as Value);
    }
  }
}

function* project(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const fs = n.items!.map((i) => compile(i.e, n.children[0].schema, ctx));
  for (const x of exec(n.children[0], ctx, param)) yield isRow(x) ? fs.map((f) => f(x) as Value) : x;
}

// ---------- 修改数据 ----------
const drain = (g: Generator<unknown>) => { for (const _ of g) void _; };

/** 逐列校验：非空、类型、长度，并做必要的隐式转换。 */
export function checkRow(t: Table, row: Row, at: { pos: number; end: number }): Row {
  const out = t.columns.map((c: Column, i) => {
    let v = row[i];
    if (v === null) {
      if (c.notNull) throw new SqlError(`${t.name}.${c.name} 不能为 NULL`, at.pos, at.end, '给这一列提供一个值。', 'ORA-01400');
      return null;
    }
    if (c.type === 'NUMBER') {
      if (typeof v !== 'number') {
        const n = parseNum(v);
        if (n === null) throw new SqlError(`${c.name} 是数字列，'${v}' 无法转换`, at.pos, at.end, '检查 VALUES 的顺序是否和列对应。', 'ORA-01722');
        v = n;
      }
      if (c.scale !== undefined) {
        const p = 10 ** c.scale;
        v = cleanNumber((Math.sign(v) * Math.round(cleanNumber(Math.abs(v) * p))) / p) || 0;
        if (c.prec !== undefined && Math.abs(v) >= 10 ** (c.prec - c.scale)) throw new SqlError(`${c.name} 的值 ${row[i]} 超出了 ${typeText(c)} 的精度`, at.pos, at.end, `整数部分最多 ${Math.max(0, c.prec - c.scale)} 位。`, 'ORA-01438');
      }
    } else if (c.type === 'DATE') {
      if (typeof v !== 'string' || !isDate(v)) throw new SqlError(`${c.name} 是日期列，${v} 不是有效日期`, at.pos, at.end, "写成 DATE '2024-01-31'。", 'ORA-01861');
    } else {
      v = String(v);
      if ([...v].length > c.size) throw new SqlError(`${c.name} 的值太长：实际 ${[...v].length}，最大 ${c.size}`, at.pos, at.end, '', 'ORA-12899');
    }
    return v;
  });
  // CHECK 只拦截明确为假的行；结果未知（有 NULL）时放行
  checksOf(t).forEach((f, i) => { if (f(out) === false) throw new SqlError(`违反检查约束 ${t.checks![i].name}：${exprText(t.checks![i].e)}`, at.pos, at.end, '这一行的值不满足建表时定下的条件。', 'ORA-02290'); });
  if (rowBytes(out) > BLOCK_SIZE - 48) throw new SqlError('这一行太长，放不进一个数据块', at.pos, at.end, `一个数据块只有 ${BLOCK_SIZE} 字节。`);
  return out;
}

function* indexInsert(op: number, ix: Index, row: Row, rid: number, ctx: ExecCtx, at: { pos: number; end: number }): Gen {
  const key = keyOf(ix, row);
  if (!indexable(key)) return;
  if (ix.unique && ix.tree.hasKey(key)) throw new SqlError(`违反唯一约束 ${ix.name}：键值 ${key.join(', ')} 已存在`, at.pos, at.end, '换一个不重复的值，或先查一下已有的数据。', 'ORA-00001');
  ctx.undo.push(() => drain(ix.tree.delete({ key, rid })));
  yield* treeEvents(op, ix, ix.tree.insert({ key, rid }), ctx);
}
function* indexDelete(op: number, ix: Index, row: Row, rid: number, ctx: ExecCtx): Gen {
  const key = keyOf(ix, row);
  if (!indexable(key)) return;
  ctx.undo.push(() => drain(ix.tree.insert({ key, rid })));
  yield* treeEvents(op, ix, ix.tree.delete({ key, rid }), ctx);
}
/** 把树的内部事件配上对应的块访问。 */
function* treeEvents(op: number, ix: Index, g: Generator<BtEvent>, ctx: ExecCtx): Gen {
  for (const ev of g) {
    if (ev.b === 'visit') yield page(ctx, op, ev.node, ix.name, 'index');
    else if (ev.b === 'insert' || ev.b === 'delete') yield page(ctx, op, ev.node, ix.name, 'index', true);
    else if (ev.b === 'split') for (const s of ev.snaps) yield page(ctx, op, s.id, ix.name, 'index', true);
    yield bt(op, ix.name, ev);
  }
}
const indexesOf = (ctx: ExecCtx, t: Table) => [...ctx.indexes.values()].filter((x) => x.table === t.name);

/** INSERT：先落到表的数据块，再逐个维护索引。 */
export function* insertRows(op: number, t: Table, rows: { row: Row; pos: number; end: number }[], ctx: ExecCtx, src?: { plan: PlanNode; map: (r: Row) => Row; pos: number; end: number }): Gen {
  yield { t: 'open', op };
  if (src) {
    // 先把来源查完再写，避免一边读同一张表一边往里插
    const got: Row[] = [];
    for (const x of exec(src.plan, ctx)) { if (isRow(x)) got.push(src.map(x)); else yield x; }
    rows = got.map((row) => ({ row, pos: src.pos, end: src.end }));
  }
  for (const r of rows) {
    const row = yield* putRow(op, t, r, ctx);
    yield { t: 'row', op, row };
    yield row;
  }
  yield { t: 'close', op };
}
/** 写入一行，并维护全部索引。 */
function* putRow(op: number, t: Table, r: { row: Row; pos: number; end: number }, ctx: ExecCtx): Generator<Item, Row, void> {
  const row = checkRow(t, r.row, r);
  const size = rowBytes(row);
  let p = t.pages[t.pages.length - 1];
  if (!p || !fits(p, size)) p = ctx.allocHeap(t);
  const slot = p.rows.length;
  p.rows.push(row);
  p.used += size;
  t.rowCount++;
  t.modified++;
  ctx.undo.push(() => { p.rows[slot] = null; p.used -= size; t.rowCount--; t.modified--; });
  const rid = makeRid(p.id, slot);
  yield page(ctx, op, p.id, t.name, 'heap', true);
  yield { t: 'dml', op, table: t.name, rid, action: '插入', row };
  for (const ix of indexesOf(ctx, t)) yield* indexInsert(op, ix, row, rid, ctx, r);
  return row;
}

/** DELETE / UPDATE：先把目标行全部找齐再动手，避免边扫描边修改（万圣节问题）。 */
function* modify(n: PlanNode, ctx: ExecCtx): Gen {
  const t = ctx.tables.get(n.obj!)!;
  const child = n.children[0];
  const targets: Row[] = [];
  for (const x of exec(child, ctx)) { if (isRow(x)) targets.push(x); else yield x; }
  const at = child.schema;
  const pick = t.columns.map((c) => at.findIndex((s) => s.key === `${n.alias}.${c.name}`));
  const ridAt = at.findIndex((s) => s.key === `${n.alias}.$RID`);
  const sets = (n.items ?? []).map((i) => ({ at: t.columns.findIndex((c) => c.name === i.name), f: compile(i.e, at, ctx), e: i.e }));
  const work = targets.map((x) => {
    const old = pick.map((i) => x[i]);
    const row = [...old];
    for (const s of sets) row[s.at] = s.f(x);
    return { old, rid: x[ridAt] as number, row: n.op === 'UPDATE' ? checkRow(t, row, sets[0].e) : null };
  });
  yield* change(n.id, t, work, ctx, sets[0]?.e ?? { pos: 0, end: 1 });
}

/** 改写或删除一批行。row 为空表示删除。 */
function* change(op: number, t: Table, work: { old: Row; rid: number; row: Row | null }[], ctx: ExecCtx, at: { pos: number; end: number }): Gen {
  const ixs = indexesOf(ctx, t);
  const changed = (ix: Index, w: (typeof work)[0]) => !w.row || keyOf(ix, w.old).some((v, i) => v !== keyOf(ix, w.row!)[i]);
  // 先删旧索引条目，再插入新的：像 id = id + 1 这样的更新才不会误报唯一冲突
  for (const w of work) {
    const p = ctx.pageOf(ridPage(w.rid));
    const slot = ridSlot(w.rid);
    yield page(ctx, op, p.id, t.name, 'heap', true);
    const delta = (w.row ? rowBytes(w.row) : 0) - rowBytes(w.old);
    p.rows[slot] = w.row;
    p.used += delta;
    t.modified++;
    if (!w.row) t.rowCount--;
    ctx.undo.push(() => { p.rows[slot] = w.old; p.used -= delta; t.modified--; if (!w.row) t.rowCount++; });
    yield { t: 'dml', op, table: t.name, rid: w.rid, action: w.row ? '更新' : '删除', row: w.row ?? w.old };
    for (const ix of ixs) if (changed(ix, w)) yield* indexDelete(op, ix, w.old, w.rid, ctx);
    if (!w.row) yield w.old;
  }
  for (const w of work) {
    if (!w.row) continue;
    for (const ix of ixs) if (changed(ix, w)) yield* indexInsert(op, ix, w.row, w.rid, ctx, at);
    yield w.row;
  }
}

/** MERGE：先把连接结果全部取完，决定每一行是更新、删除还是插入，最后统一动手。 */
function* merge(n: PlanNode, ctx: ExecCtx): Gen {
  const t = ctx.tables.get(n.obj!)!, child = n.children[0], sch = child.schema, m = n.merge!;
  const pick = t.columns.map((c) => sch.findIndex((s) => s.key === `${n.alias}.${c.name}`)), ridAt = sch.findIndex((s) => s.key === `${n.alias}.$RID`);
  const cond = (e: Expr | undefined): Fn => (e ? compile(e, sch, ctx) : () => true);
  const sets = n.items!.map((i) => ({ at: t.columns.findIndex((c) => c.name === i.name), f: compile(i.e, sch, ctx), e: i.e }));
  const upd = m.matched && { where: cond(m.matched.where), del: m.matched.del ? compile(m.matched.del, sch, ctx) : () => false };
  const ins = m.missing && { ...m.missing, where: cond(m.missing.where), fs: m.missing.vals.map((v) => compile(v, sch, ctx)) };
  const work: { old: Row; rid: number; row: Row | null }[] = [], fresh: { row: Row; pos: number; end: number }[] = [];
  const seen = new Set<number>();
  for (const x of exec(child, ctx)) {
    if (!isRow(x)) { yield x; continue; }
    const rid = x[ridAt] as number | null;
    if (rid === null) {
      if (!ins || ins.where(x) !== true) { yield { t: 'skip', op: n.id, row: x }; continue; }
      const row: Row = t.columns.map(() => null);
      ins.cols.forEach((c, k) => (row[c] = ins.fs[k](x) as Value));
      fresh.push({ row, pos: ins.pos, end: ins.end });
      continue;
    }
    if (!upd || upd.where(x) !== true) { yield { t: 'skip', op: n.id, row: x }; continue; }
    if (seen.has(rid)) throw new SqlError(`${t.name} 的同一行匹配到了多个来源行，不知道该听谁的`, 0, 1, '来源里 ON 用到的列要唯一。先在 USING 的子查询里 GROUP BY 或去重。', 'ORA-30926');
    seen.add(rid);
    const old = pick.map((i) => x[i]), raw = [...old];
    for (const s of sets) raw[s.at] = s.f(x) as Value;
    const row = checkRow(t, raw, sets[0].e);
    // DELETE WHERE 看的是更新之后的值
    const after = [...x];
    pick.forEach((i, k) => (after[i] = row[k]));
    const del = upd.del(after) === true;
    ctx.tally[del ? 'deleted' : 'updated']++;
    work.push({ old, rid, row: del ? null : row });
  }
  yield* change(n.id, t, work, ctx, sets[0]?.e ?? { pos: 0, end: 1 });
  for (const r of fresh) { yield yield* putRow(n.id, t, r, ctx); ctx.tally.inserted++; }
}
