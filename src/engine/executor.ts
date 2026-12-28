import type { Expr } from './ast';
import { type Bound, type BtEvent } from './btree';
import { indexable, keyOf, type Index, type Table } from './catalog';
import { compile, type Fn, type Slot } from './expr';
import type { PlanNode } from './plan';
import { BLOCK_SIZE, BufferPool, fits, makeRid, ridPage, ridSlot, rowBytes, type HeapPage } from './storage';
import { bucketOf, hashKey, type Ev } from './trace';
import { cleanNumber, cmpValue, SqlError, type Column, type Row, type Value } from './types';

export interface ExecCtx {
  tables: Map<string, Table>;
  indexes: Map<string, Index>;
  pool: BufferPool;
  pageOf: (id: number) => HeapPage;
  allocHeap: (t: Table) => HeapPage;
  /** 出错时按相反顺序执行，撤销本语句已做的修改 */
  undo: (() => void)[];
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
  yield { t: 'open', op: n.id };
  for (const x of impl(n, ctx, param)) {
    if (isRow(x)) yield { t: 'row', op: n.id, row: x };
    yield x;
  }
  yield { t: 'close', op: n.id };
}

const all = (es: Expr[], schema: Slot[]): Fn => {
  const fs = es.map((e) => compile(e, schema));
  return (r) => { for (const f of fs) if (f(r) !== true) return false; return true; };
};

function impl(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  switch (n.op) {
    case 'DUAL': return dual(n);
    case 'TABLE_FULL': return tableFull(n, ctx);
    case 'INDEX_SCAN': return indexScan(n, ctx, param);
    case 'TABLE_ROWID': return tableByRowid(n, ctx, param);
    case 'NL_JOIN': return nestedLoops(n, ctx, param);
    case 'HASH_JOIN': return hashJoin(n, ctx, param);
    case 'FILTER': return filter(n, ctx, param);
    case 'SORT': return sort(n, ctx, param);
    case 'HASH_AGG': case 'SCALAR_AGG': return aggregate(n, ctx, param);
    case 'DISTINCT': return distinct(n, ctx, param);
    case 'STOPKEY': return stopkey(n, ctx, param);
    case 'SELECT': return project(n, ctx, param);
    case 'DELETE': case 'UPDATE': return modify(n, ctx);
    default: throw new SqlError(`算子 ${n.op} 无法直接执行`);
  }
}

function page(ctx: ExecCtx, op: number, id: number, obj: string, kind: 'heap' | 'index', write = false): Ev {
  return { t: 'page', op, page: id, obj, kind, write: write || undefined, ...ctx.pool.access(id, write) };
}
const bt = (n: number, index: string, ev: BtEvent): Ev => ({ t: 'bt', op: n, index, ev });

function* dual(n: PlanNode): Gen {
  const r: Row = ['X', 0];
  if (all(n.filters, n.schema)(r)) yield r;
}

function* tableFull(n: PlanNode, ctx: ExecCtx): Gen {
  const t = ctx.tables.get(n.obj!)!;
  const ok = all(n.filters, n.schema);
  for (const p of [...t.pages]) {
    yield page(ctx, n.id, p.id, t.name, 'heap');
    for (let s = 0; s < p.rows.length; s++) {
      const src = p.rows[s];
      if (!src) continue;
      const row = [...src, makeRid(p.id, s)];
      if (ok(row)) yield row;
      else yield { t: 'skip', op: n.id, row };
    }
  }
}

function* indexScan(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const ix = ctx.indexes.get(n.obj!)!;
  const sc = n.scan!;
  const val = (e: Expr): Value => compile(e, param?.schema ?? [])(param?.row ?? []);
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
  const ok = all(n.filters, n.schema);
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
  const ok = all(n.filters, n.schema);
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
  const ok = all(n.filters, n.schema);
  for (const a of exec(L, ctx, param)) {
    if (!isRow(a)) { yield a; continue; }
    let matched = false;
    for (const b of exec(R, ctx, { row: a, schema: L.schema })) {
      if (!isRow(b)) { yield b; continue; }
      const row = [...a, ...b];
      if (ok(row)) { matched = true; yield row; }
      else yield { t: 'skip', op: n.id, row };
    }
    if (!matched && n.preserved === 0) yield [...a, ...R.schema.map(() => null)];
  }
}

function* hashJoin(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const [B, P] = n.children;
  const kb = n.keys![0].map((e) => compile(e, B.schema)), kp = n.keys![1].map((e) => compile(e, P.schema));
  const ok = all(n.filters, n.schema);
  const table = new Map<string, { row: Row; hit: boolean }[]>();
  const orphan: Row[] = []; // 键为 NULL 的保留行，不可能匹配，最后直接补 NULL 输出
  for (const x of exec(B, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const k = kb.map((f) => f(x) as Value);
    if (k.some((v) => v === null)) { if (n.preserved === 0) orphan.push(x); continue; }
    const key = hashKey(k);
    const list = table.get(key);
    if (list) list.push({ row: x, hit: false });
    else table.set(key, [{ row: x, hit: false }]);
    yield { t: 'build', op: n.id, bucket: bucketOf(key), key };
  }
  // 内连接时构建侧为空，结果必空，连探测侧都不用读
  if (!table.size && n.preserved === undefined) return;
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
        if (ok(row)) { matched = true; e.hit = true; yield row; }
        else yield { t: 'skip', op: n.id, row };
      }
    }
    if (!matched && n.preserved === 1) yield [...B.schema.map(() => null), ...x];
  }
  if (n.preserved === 0) {
    const nulls = P.schema.map(() => null);
    for (const list of table.values()) for (const e of list) if (!e.hit) yield [...e.row, ...nulls];
    for (const r of orphan) yield [...r, ...nulls];
  }
}

function* filter(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const ok = all(n.filters, n.schema);
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) yield x;
    else if (ok(x)) yield x;
    else yield { t: 'skip', op: n.id, row: x };
  }
}

function* sort(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const keys = n.sort!.map((s) => ({ f: compile(s.e, n.schema), desc: s.desc, nf: s.nullsFirst }));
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

interface Acc { n: number; sum: number; min: Value; max: Value; seen?: Set<Value> }
function* aggregate(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const child = n.children[0];
  const gf = n.groups!.map((g) => compile(g, child.schema));
  const aggs = n.aggs!.map((a) => {
    if (a.k !== 'fn') throw new SqlError('内部错误：不是聚合函数');
    return { name: a.name, star: !!a.star, distinct: !!a.distinct, f: a.star ? () => 1 : compile(a.args[0], child.schema) };
  });
  const fresh = (): Acc[] => aggs.map((a) => ({ n: 0, sum: 0, min: null, max: null, seen: a.distinct ? new Set() : undefined }));
  const groups = new Map<string, { key: Row; accs: Acc[]; count: number }>();
  if (n.op === 'SCALAR_AGG') groups.set('', { key: [], accs: fresh(), count: 0 }); // 没有输入行也要输出一行
  for (const x of exec(child, ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    const key = gf.map((f) => f(x) as Value);
    const hk = key.map((v) => (v === null ? '␀' : typeof v === 'number' ? '#' + v : "'" + v)).join('|');
    let g = groups.get(hk);
    const isNew = !g;
    if (!g) groups.set(hk, (g = { key, accs: fresh(), count: 0 }));
    g.count++;
    aggs.forEach((a, i) => {
      const v = a.f(x) as Value, c = g.accs[i];
      if (v === null) return; // 聚合函数忽略 NULL
      if (c.seen) { if (c.seen.has(v)) return; c.seen.add(v); }
      c.n++;
      if (typeof v === 'number') c.sum += v;
      if (c.min === null || cmpValue(v, c.min) < 0) c.min = v;
      if (c.max === null || cmpValue(v, c.max) > 0) c.max = v;
    });
    yield { t: 'group', op: n.id, key: key.map((v) => v ?? 'NULL').join(' · ') || '全部行', fresh: isNew, n: g.count };
  }
  for (const g of groups.values()) {
    yield [...g.key, ...aggs.map((a, i): Value => {
      const c = g.accs[i];
      switch (a.name) {
        case 'COUNT': return c.n;
        case 'SUM': return c.n ? cleanNumber(c.sum) : null;
        case 'AVG': return c.n ? cleanNumber(c.sum / c.n) : null;
        case 'MIN': return c.min;
        default: return c.max;
      }
    })];
  }
}

function* distinct(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const fs = n.items!.map((i) => compile(i.e, n.children[0].schema));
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
  let i = 0;
  for (const x of exec(n.children[0], ctx, param)) {
    if (!isRow(x)) { yield x; continue; }
    if (i++ < skip) { yield { t: 'skip', op: n.id, row: x }; continue; }
    yield x;
    if (i >= skip + limit) { yield { t: 'stop', op: n.id, n: i - skip }; return; }
  }
}

function* project(n: PlanNode, ctx: ExecCtx, param?: Param): Gen {
  const fs = n.items!.map((i) => compile(i.e, n.children[0].schema));
  for (const x of exec(n.children[0], ctx, param)) yield isRow(x) ? fs.map((f) => f(x) as Value) : x;
}

// ---------- 修改数据 ----------
const drain = (g: Generator<unknown>) => { for (const _ of g) void _; };

/** 逐列校验：非空、类型、长度，并做必要的隐式转换。 */
export function checkRow(t: Table, row: Row, at: { pos: number; end: number }): Row {
  return t.columns.map((c: Column, i) => {
    let v = row[i];
    if (v === null) {
      if (c.notNull) throw new SqlError(`${t.name}.${c.name} 不能为 NULL`, at.pos, at.end, '给这一列提供一个值。', 'ORA-01400');
      return null;
    }
    if (c.type === 'NUMBER') {
      if (typeof v !== 'number') {
        const n = Number(v);
        if (isNaN(n)) throw new SqlError(`${c.name} 是数字列，'${v}' 无法转换`, at.pos, at.end, '检查 VALUES 的顺序是否和列对应。', 'ORA-01722');
        v = n;
      }
    } else if (c.type === 'DATE') {
      if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(v)) throw new SqlError(`${c.name} 是日期列，${v} 不是有效日期`, at.pos, at.end, "写成 DATE '2024-01-31'。", 'ORA-01861');
    } else {
      v = String(v);
      if ([...v].length > c.size) throw new SqlError(`${c.name} 的值太长：实际 ${[...v].length}，最大 ${c.size}`, at.pos, at.end, '', 'ORA-12899');
    }
    return v;
  });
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
export function* insertRows(op: number, t: Table, rows: { row: Row; pos: number; end: number }[], ctx: ExecCtx): Gen {
  yield { t: 'open', op };
  for (const r of rows) {
    const row = checkRow(t, r.row, r);
    const size = rowBytes(row);
    if (size > BLOCK_SIZE - 48) throw new SqlError('这一行太长，放不进一个数据块', r.pos, r.end, `一个数据块只有 ${BLOCK_SIZE} 字节。`);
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
    yield { t: 'row', op, row };
    yield row;
  }
  yield { t: 'close', op };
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
  const sets = (n.items ?? []).map((i) => ({ at: t.columns.findIndex((c) => c.name === i.name), f: compile(i.e, at), e: i.e }));
  const work = targets.map((x) => {
    const old = pick.map((i) => x[i]);
    const row = [...old];
    for (const s of sets) row[s.at] = s.f(x);
    return { old, rid: x[ridAt] as number, row: n.op === 'UPDATE' ? checkRow(t, row, sets[0].e) : null };
  });
  const ixs = indexesOf(ctx, t);
  const changed = (ix: Index, w: (typeof work)[0]) => !w.row || keyOf(ix, w.old).some((v, i) => v !== keyOf(ix, w.row!)[i]);
  // 先删旧索引条目，再插入新的：像 id = id + 1 这样的更新才不会误报唯一冲突
  for (const w of work) {
    const p = ctx.pageOf(ridPage(w.rid));
    const slot = ridSlot(w.rid);
    yield page(ctx, n.id, p.id, t.name, 'heap', true);
    const delta = (w.row ? rowBytes(w.row) : 0) - rowBytes(w.old);
    p.rows[slot] = w.row;
    p.used += delta;
    t.modified++;
    if (!w.row) t.rowCount--;
    ctx.undo.push(() => { p.rows[slot] = w.old; p.used -= delta; t.modified--; if (!w.row) t.rowCount++; });
    yield { t: 'dml', op: n.id, table: t.name, rid: w.rid, action: w.row ? '更新' : '删除', row: w.row ?? w.old };
    for (const ix of ixs) if (changed(ix, w)) yield* indexDelete(n.id, ix, w.old, w.rid, ctx);
    if (!w.row) yield w.old;
  }
  if (n.op === 'UPDATE')
    for (const w of work) {
      for (const ix of ixs) if (changed(ix, w)) yield* indexInsert(n.id, ix, w.row!, w.rid, ctx, sets[0].e);
      yield w.row!;
    }
}
