import { exprText, isAgg, isWindow, mapExpr, walk, type Expr, type SelectStmt, type Stmt } from './ast';
import { BPlusTree, type BNode, type Entry } from './btree';
import { compileIndex, gatherIndex, gatherTable, indexable, keyOf, tableRows, type Index, type Table } from './catalog';
import { bind, compile } from './expr';
import { checkRow, exec, insertRows, withSubs, type ExecCtx, type Gen } from './executor';
import { lex, type Token } from './lexer';
import { parse } from './parser';
import { orDefault, walkPlan, type OptTrace, type PlanNode } from './plan';
import { Planner, type PlanOptions } from './planner';
import { BufferPool, newHeapPage, type HeapPage } from './storage';
import type { Ev } from './trace';
import { SqlError, type Column, type Row, type Value } from './types';

export const DEFAULT_POOL = 48;
export const DEFAULT_FANOUT = 32;
/** 录像上限：超出后语句照常跑完、计数照常累加，只是不再保存逐步事件 */
export const MAX_TRACE = 150_000;
/** 失控保护：例如忘写连接条件的大笛卡尔积 */
const MAX_STEPS = 8_000_000;

export interface OpStats { rows: number; starts: number; logical: number; physical: number; skipped: number }
export interface TreeSnap { name: string; table: string; columns: string[]; root: number; nodes: Map<number, BNode>; maxKeys: number }
export interface HeapSnap { name: string; pages: { id: number; rows: number }[] }

/** 一次执行的全部产物。界面只依赖它，不再回头读数据库，所以之后改数据不影响回放。 */
export interface RunResult {
  sql: string;
  stmt: Stmt;
  tokens: Token[];
  plan?: PlanNode;
  opt?: OptTrace;
  explainOnly: boolean;
  columns: { name: string; type: string }[];
  rows: Row[];
  message: string;
  affected: number;
  events: Ev[];
  totalEvents: number;
  truncated: boolean;
  op: Map<number, OpStats>;
  logical: number;
  physical: number;
  writes: number;
  ms: number;
  /** 执行前的现场快照，动画从这里起步 */
  before: { frames: (number | null)[]; order: number[]; trees: TreeSnap[]; heaps: HeapSnap[] };
}

export interface DbDump {
  v: 1;
  nextId: number;
  tables: Table[];
  indexes: { name: string; table: string; columns: string[]; unique: boolean; primary: boolean; exprs?: (Expr | null)[]; maxKeys: number; root: number; nodes: BNode[] }[];
}

/** 绑定 CHECK 约束。它只能看本行的列，且结果必须始终如一。 */
function checkExpr(raw: Expr, name: string, columns: Column[]): Expr {
  walk(raw, (x) => {
    if (x.k === 'sub') throw new SqlError('CHECK 约束里不能有子查询', x.pos, x.end, '它只能检查这一行自己的列。', 'ORA-02251');
    if (x.k === 'col' && x.name === 'SYSDATE' && !x.table) throw new SqlError('CHECK 约束里不能用 SYSDATE', x.pos, x.end, '今天合格的行，明天可能就不合格了。', 'ORA-02436');
  });
  const e = bind(raw, [{ alias: '', name, columns }]);
  walk(e, (x) => { if (isAgg(x) || isWindow(x)) throw new SqlError('CHECK 约束里不能用聚合函数或窗口函数', x.pos, x.end, '', 'ORA-00934'); });
  if (e.type !== 'BOOL') throw new SqlError('CHECK 里要写条件', raw.pos, raw.end, '例如 CHECK (score BETWEEN 0 AND 100)。', 'ORA-00920');
  return mapExpr(e, (x) => ({ ...x, pos: 0, end: 1 }));
}
/** 检查 DEFAULT 表达式能不能用：不能引用列，类型要和列相符。 */
function checkDefault(c: Column) {
  const e = c.def!;
  walk(e, (x) => {
    if (x.k === 'col' && !(x.name === 'SYSDATE' && !x.table)) throw new SqlError('DEFAULT 里不能引用列', x.pos, x.end, /[一-鿿]/.test(x.name) ? '如果它是字符串，请用英文单引号包住。' : '默认值可以是常量，也可以用 SYSDATE 和函数计算。', 'ORA-00984');
    if (x.k === 'sub') throw new SqlError('DEFAULT 里不能有子查询', x.pos, x.end, '', 'ORA-02251');
    if (isAgg(x) || isWindow(x)) throw new SqlError('DEFAULT 里不能用聚合函数或窗口函数', x.pos, x.end, '', 'ORA-00934');
  });
  const b = bind(e, []), v = compile(b, [])([]) as Value;
  if (b.type === 'BOOL') throw new SqlError('DEFAULT 需要值，而不是条件', e.pos, e.end, '', 'ORA-00936');
  if (v !== null) checkRow({ name: '', columns: [c] } as Table, [v], e);
}
/** SELECT 的一列对应的建表定义：直接取自某张表的列就沿用它的类型和长度。 */
function columnFrom(plan: PlanNode, i: number, name: string, columnsOf: (n: PlanNode) => Column[] | undefined): Column {
  let n: PlanNode | undefined = plan, at = i;
  // 穿过内联视图，一层层找到这一列的出处
  for (let hop = 0; n && hop < 20; hop++) {
    const e: Expr | undefined = n.items?.[at]?.e;
    if (e?.k !== 'col' || e.outer) break;
    const src: PlanNode | undefined = [...walkPlan(n)].find((x) => x !== n && x.alias === e.table && (x.op === 'VIEW' || columnsOf(x)));
    if (!src) break;
    const c = columnsOf(src)?.find((x) => x.name === e.name);
    if (c) return { name, type: c.type, size: c.size, prec: c.prec, scale: c.scale, notNull: false };
    at = src.schema.findIndex((s) => s.name === e.name);
    n = src;
  }
  const type = plan.schema[i].type as Column['type'];
  return { name, type, size: type === 'VARCHAR2' ? 4000 : 7, notNull: false };
}

/** 绑定并检查函数索引的表达式。存下来的表达式不带表别名，也不带源码位置。 */
function indexExpr(raw: Expr, t: Table): Expr {
  walk(raw, (x) => {
    if (x.k === 'sub') throw new SqlError('索引表达式里不能有子查询', x.pos, x.end, '', 'ORA-02251');
    if (x.k === 'col' && x.name === 'SYSDATE' && !x.table) throw new SqlError('索引表达式里不能用 SYSDATE', x.pos, x.end, '它每次执行结果都不同，索引里存的值很快就对不上了。', 'ORA-01743');
  });
  const e = bind(raw, [{ alias: '', name: t.name, columns: t.columns }]);
  let cols = 0;
  walk(e, (x) => {
    if (isAgg(x) || isWindow(x)) throw new SqlError('索引表达式里不能用聚合函数或窗口函数', x.pos, x.end, '索引是逐行计算的。', 'ORA-00934');
    if (x.k === 'col') cols++;
  });
  if (e.type === 'BOOL') throw new SqlError('索引键必须是一个值，而不是条件', raw.pos, raw.end, '可以用 CASE WHEN 条件 THEN 1 END 只索引满足条件的行。', 'ORA-00907');
  if (!cols) throw new SqlError('索引表达式里至少要用到一列', raw.pos, raw.end, '常量对每一行都一样，建索引没有意义。', 'ORA-02327');
  return mapExpr(e, (x) => ({ ...x, pos: 0, end: 1 }));
}

const isRow = (x: unknown): x is Row => Array.isArray(x);

export class Database {
  tables = new Map<string, Table>();
  indexes = new Map<string, Index>();
  pool: BufferPool;
  private heap = new Map<number, HeapPage>();
  private nextId = 1;
  constructor(poolSize = DEFAULT_POOL) { this.pool = new BufferPool(poolSize); }

  private alloc = () => this.nextId++;
  private table(name: string, pos = 0): Table {
    const t = this.tables.get(name);
    if (!t) throw new SqlError(`表 ${name} 不存在`, pos, pos + name.length, `现有的表：${[...this.tables.keys()].join('、') || '（空）'}`, 'ORA-00942');
    return t;
  }

  // ---------- 直接调用的接口（建示例库用，比走 SQL 快） ----------
  createTable(name: string, columns: Column[], pk?: string[], uniques: string[][] = [], comment = ''): Table {
    if (this.tables.has(name) || this.indexes.has(name)) throw new SqlError(`名称 ${name} 已被占用`, 0, 1, '换个名字，或先 DROP TABLE。', 'ORA-00955');
    const t: Table = { name, comment, columns, pages: [], rowCount: 0, modified: 0 };
    this.tables.set(name, t);
    try {
      if (pk) this.createIndex(`PK_${name}`, name, pk, true, DEFAULT_FANOUT, true);
      uniques.forEach((u, i) => this.createIndex(`UK_${name}_${i + 1}`, name, u, true));
    } catch (e) {
      // 约束建不起来，表也不能留下
      for (const n of this.indexNames(name)) this.dropIndex(n);
      this.tables.delete(name);
      throw e;
    }
    return t;
  }
  createIndex(name: string, table: string, columns: string[], unique = false, fanout = DEFAULT_FANOUT, primary = false, exprs?: (Expr | null)[]): Index {
    if (this.indexes.has(name) || this.tables.has(name)) throw new SqlError(`名称 ${name} 已被占用`, 0, 1, '换个索引名。', 'ORA-00955');
    const t = this.table(table);
    const colIdx = columns.map((c) => t.columns.findIndex((x) => x.name === c));
    const dup = [...this.indexes.values()].find((x) => x.table === table && x.columns.join() === columns.join());
    if (dup) throw new SqlError(`这组列上已经有索引 ${dup.name}`, 0, 1, '同样的列组合不需要第二个索引。', 'ORA-01408');
    const ix = { name, table, columns, colIdx, unique, primary, exprs } as Index;
    compileIndex(ix, t);
    const entries: Entry[] = [];
    for (const { row, rid } of tableRows(t)) { const key = keyOf(ix, row); if (indexable(key)) entries.push({ key, rid }); }
    ix.tree = BPlusTree.build(entries, fanout, this.alloc);
    ix.stats = gatherIndex(ix, t);
    if (unique && ix.stats.distinctKeys !== entries.length) throw new SqlError('现有数据里有重复键值，无法创建唯一索引', 0, 1, '去掉 UNIQUE，或先清理重复数据。', 'ORA-01452');
    this.indexes.set(name, ix);
    return ix;
  }
  /** 批量灌入数据，不产生事件。 */
  load(table: string, rows: Row[]) {
    const ctx = this.ctx();
    for (const _ of insertRows(0, this.table(table), rows.map((row) => ({ row, pos: 0, end: 0 })), ctx)) void _;
  }
  /** 从 CSV 建表：中途失败则整张表都不留下。 */
  importTable(name: string, columns: Column[], rows: Row[], comment = '') {
    this.createTable(name, columns, undefined, [], comment);
    try { this.load(name, rows); } catch (e) { this.run(`DROP TABLE "${name}"`); throw e; }
    this.analyze(name);
  }
  /** 重新整理某个索引：批量加载后叶子更紧凑。 */
  rebuildIndex(name: string) {
    const ix = this.indexes.get(name)!;
    this.pool.discard(ix.tree.nodes.keys());
    ix.tree = BPlusTree.build([...ix.tree.all()], ix.tree.maxKeys, this.alloc);
    ix.stats = gatherIndex(ix, this.table(ix.table));
  }
  analyze(table?: string, histogram = false) {
    for (const t of table ? [this.table(table)] : this.tables.values()) {
      t.stats = gatherTable(t, histogram);
      t.modified = 0;
      for (const ix of this.indexes.values()) if (ix.table === t.name) ix.stats = gatherIndex(ix, t);
    }
  }
  setPoolSize(n: number) { this.pool = new BufferPool(n); }

  private ctx(pool = this.pool, plan?: PlanNode): ExecCtx {
    return withSubs({
      tables: this.tables, indexes: this.indexes, pool, undo: [], side: [], work: new Map(), tally: { updated: 0, deleted: 0, inserted: 0 }, tap: { full: false, count: () => {}, skip: () => {} },
      subs: new Map(plan ? [...walkPlan(plan)].flatMap((n) => (n.subs ?? []).map((s) => [s.id, s.plan] as const)) : []),
      pageOf: (id) => this.heap.get(id)!,
      allocHeap: (t) => { const p = newHeapPage(this.alloc()); this.heap.set(p.id, p); t.pages.push(p); return p; },
    });
  }

  // ---------- SQL 入口 ----------
  /** 解析并执行一段脚本，返回每条语句的结果。 */
  runScript(sql: string): RunResult[] { return parse(sql).map((s) => this.runStmt(sql, s)); }
  /** 执行单条语句。pool 可以传入独立缓冲池，用于冷启动对比而不打扰主缓冲池。 */
  run(sql: string, opts: PlanOptions & { pool?: BufferPool } = {}): RunResult { return this.runStmt(sql, parse(sql)[0], opts); }

  /** 规划器眼中的数据库。从没收集过统计信息的表会先补一次，相当于 Oracle 的动态采样。 */
  private view(poolSize: number) {
    return { tables: this.tables, indexes: this.indexes, poolSize, ensureStats: (t: Table) => { if (!t.stats) this.analyze(t.name); } };
  }
  /** 只做规划，不执行。 */
  plan(q: SelectStmt, opts: PlanOptions = {}, poolSize = this.pool.capacity): { plan: PlanNode; opt: OptTrace } {
    const p = new Planner(this.view(poolSize), opts);
    return { plan: p.planSelect(q), opt: p.trace };
  }

  runStmt(src: string, stmt: Stmt, opts: PlanOptions & { pool?: BufferPool } = {}): RunResult {
    try {
      return this.dispatch(src, stmt, opts);
    } catch (e) {
      if (e instanceof SqlError) {
        if (e.pos === 0 && e.end <= 1) { e.pos = stmt.pos; e.end = stmt.end; }
        e.locate(src);
      }
      throw e;
    }
  }

  /** dry 表示只做到生成计划为止，不碰数据（EXPLAIN PLAN）。 */
  private dispatch(src: string, stmt: Stmt, opts: PlanOptions & { pool?: BufferPool }, dry = false): RunResult {
    const t0 = performance.now();
    const pool = opts.pool ?? this.pool;
    const sql = src.slice(stmt.pos, stmt.end);
    const res: RunResult = {
      sql, stmt, tokens: lex(sql), explainOnly: false, columns: [], rows: [], message: '', affected: 0, events: [], totalEvents: 0, truncated: false,
      op: new Map(), logical: 0, physical: 0, writes: 0, ms: 0, before: { frames: [], order: [], trees: [], heaps: [] },
    };
    const root = (op: PlanNode['op'], label: string, cn: string, obj?: string, rows = 1): PlanNode =>
      ({ id: 0, op, label, cn, obj, children: [], schema: [], rows, cost: 0, startup: 0, self: 0, access: [], filters: [], notes: [] });

    switch (stmt.k) {
      case 'explain': return { ...this.dispatch(src, stmt.q, opts, true), stmt, sql, tokens: res.tokens, explainOnly: true, message: '只生成了执行计划，没有执行。', ms: performance.now() - t0 };
      case 'select': {
        const { plan, opt } = this.plan(stmt, opts, pool.capacity);
        res.plan = plan;
        res.opt = opt;
        res.columns = plan.schema.map((s) => ({ name: s.name, type: s.type }));
        this.snapshotPlan(res, plan, pool);
        if (dry) break;
        const ctx = this.ctx(pool, plan);
        this.record(res, exec(plan, ctx), ctx, true);
        res.message = `返回 ${res.affected} 行`;
        break;
      }
      case 'insert': {
        const t = this.table(stmt.table, stmt.tpos);
        const names = stmt.cols?.map((c) => {
          const i = t.columns.findIndex((x) => x.name === c.name);
          if (i < 0) throw new SqlError(`列 ${c.name} 不存在`, c.pos, c.end, `${t.name} 的列有：${t.columns.map((x) => x.name).join('、')}`, 'ORA-00904');
          return i;
        }) ?? t.columns.map((_, i) => i);
        // 没列出来的列用默认值；默认值每行现算
        const lazy = t.columns.map((c, i) => (c.def && !names.includes(i) ? compile(bind(c.def, []), []) : null));
        const defaults = (): Row => lazy.map((f) => (f ? (f([]) as Value) : null));
        const rows = stmt.rows.map((r) => {
          const pos = r[0].pos, end = r[r.length - 1].end;
          if (r.length !== names.length) throw new SqlError(`VALUES 有 ${r.length} 个值，但需要 ${names.length} 个`, pos, end, `按顺序对应：${names.map((i) => t.columns[i].name).join('、')}`, r.length < names.length ? 'ORA-00947' : 'ORA-00913');
          const row = defaults();
          r.forEach((raw, k) => {
            const b = bind(orDefault(raw, t.columns[names[k]]), []);
            if (b.type === 'BOOL') throw new SqlError('VALUES 里需要值，而不是条件', b.pos, b.end);
            row[names[k]] = compile(b, [])([]) as Value;
          });
          return { row, pos, end };
        });
        let from: Parameters<typeof insertRows>[4];
        const top = root('INSERT', 'INSERT STATEMENT', '插入行', t.name, rows.length);
        if (stmt.q) {
          const { plan, opt } = this.plan(stmt.q, opts, pool.capacity);
          if (plan.schema.length !== names.length) throw new SqlError(`查询返回 ${plan.schema.length} 列，但需要 ${names.length} 列`, stmt.q.pos, stmt.q.end, `按顺序对应：${names.map((i) => t.columns[i].name).join('、')}`, plan.schema.length < names.length ? 'ORA-00947' : 'ORA-00913');
          let id = 1;
          const shift = (n: PlanNode): PlanNode => ({ ...n, id: id++, children: n.children.map(shift), subs: n.subs?.map((s) => ({ id: s.id, plan: shift(s.plan) })) });
          const src = { ...shift(plan), label: 'SELECT', cn: '数据来源' };
          Object.assign(top, { children: [src], rows: plan.rows, cost: plan.cost });
          res.opt = opt;
          from = { plan: src, pos: stmt.q.pos, end: stmt.q.end, map: (r) => { const row = defaults(); r.forEach((v, k) => (row[names[k]] = v)); return row; } };
        }
        res.plan = top;
        this.snapshotPlan(res, top, pool, t.name);
        if (dry) break;
        const ctx = this.ctx(pool, top);
        this.atomic(ctx, () => this.record(res, insertRows(0, t, rows, ctx, from), ctx, false));
        res.message = `已插入 ${res.affected} 行`;
        break;
      }
      case 'delete':
      case 'update': {
        const t = this.table(stmt.from.name, stmt.from.pos);
        const pl = new Planner(this.view(pool.capacity), opts);
        res.plan = pl.planModify(stmt.k === 'delete' ? 'DELETE' : 'UPDATE', stmt.from, stmt.where, stmt.hints, stmt.k === 'update' ? stmt.sets : []);
        res.opt = pl.trace;
        this.snapshotPlan(res, res.plan, pool, t.name);
        if (dry) break;
        const ctx = this.ctx(pool, res.plan);
        this.atomic(ctx, () => this.record(res, exec(res.plan!, ctx), ctx, false));
        res.message = `已${stmt.k === 'delete' ? '删除' : '更新'} ${res.affected} 行`;
        break;
      }
      case 'merge': {
        const pl = new Planner(this.view(pool.capacity), opts);
        res.plan = pl.planMerge(stmt);
        res.opt = pl.trace;
        this.snapshotPlan(res, res.plan, pool, stmt.into.name);
        if (dry) break;
        const ctx = this.ctx(pool, res.plan);
        this.atomic(ctx, () => this.record(res, exec(res.plan!, ctx), ctx, false));
        const { updated, deleted, inserted } = ctx.tally;
        res.message = `已合并 ${res.affected} 行：更新 ${updated}，插入 ${inserted}${stmt.matched?.del ? `，删除 ${deleted}` : ''}`;
        break;
      }
      case 'createTable': {
        if (stmt.as) { this.createAs(res, stmt, stmt.as, opts, pool, root); break; }
        for (const c of stmt.cols) if (c.def) { checkDefault(c); c.def = mapExpr(c.def, (x) => ({ ...x, pos: 0, end: 1 })); }
        const used = new Set<string>();
        const checks = stmt.checks.map((c, i) => {
          const name = c.name ?? `CK_${stmt.name}_${i + 1}`;
          if (used.has(name)) throw new SqlError(`约束名 ${name} 重复`, c.e.pos, c.e.end, '', 'ORA-02264');
          used.add(name);
          return { name, e: checkExpr(c.e, stmt.name, stmt.cols) };
        });
        const t = this.createTable(stmt.name, stmt.cols, stmt.pk, stmt.uniques);
        if (checks.length) t.checks = checks;
        res.message = `表 ${stmt.name} 已创建`;
        break;
      }
      case 'createIndex': {
        const t = this.table(stmt.table, stmt.tpos);
        const exprs = stmt.cols.map((c) => (c.e ? indexExpr(c.e, t) : null));
        const names = stmt.cols.map((c, i) => (exprs[i] ? exprText(exprs[i]) : c.name));
        for (const c of stmt.cols) if (!c.e && !t.columns.some((x) => x.name === c.name)) throw new SqlError(`列 ${c.name} 不存在`, c.pos, c.end, `${t.name} 的列有：${t.columns.map((x) => x.name).join('、')}`, 'ORA-00904');
        if (new Set(names).size < names.length) throw new SqlError('索引列重复', stmt.cols[0].pos, stmt.cols[stmt.cols.length - 1].end, '', 'ORA-00957');
        const ix = this.createIndex(stmt.name, stmt.table, names, stmt.unique, stmt.fanout, false, exprs.some(Boolean) ? exprs : undefined);
        res.message = `索引 ${ix.name} 已创建：树高 ${ix.stats.height}，叶子 ${ix.stats.leafBlocks} 块，聚簇因子 ${ix.stats.clustering}`;
        break;
      }
      case 'dropTable': {
        const t = this.table(stmt.name, stmt.end - stmt.name.length);
        this.dropTable(t);
        res.message = `表 ${t.name} 已删除`;
        break;
      }
      case 'truncate': {
        const t = this.table(stmt.name, stmt.end - stmt.name.length);
        const n = t.rowCount;
        this.pool.discard(t.pages.map((p) => p.id));
        for (const p of t.pages) this.heap.delete(p.id);
        t.pages = [];
        t.rowCount = 0;
        for (const ix of this.indexes.values()) if (ix.table === t.name) { this.pool.discard(ix.tree.nodes.keys()); ix.tree = BPlusTree.build([], ix.tree.maxKeys, this.alloc); }
        this.analyze(t.name);
        res.message = `表 ${t.name} 已清空，去掉 ${n} 行。TRUNCATE 直接归还数据块，不逐行处理，所以比 DELETE 快得多，但也不能回滚`;
        break;
      }
      case 'dropIndex': {
        const ix = this.indexes.get(stmt.name);
        if (!ix) throw new SqlError(`索引 ${stmt.name} 不存在`, stmt.pos, stmt.end, `现有的索引：${[...this.indexes.keys()].join('、')}`, 'ORA-01418');
        if (ix.primary) throw new SqlError(`${ix.name} 是主键索引，不能删除`, stmt.pos, stmt.end, '', 'ORA-02429');
        this.dropIndex(ix.name);
        res.message = `索引 ${stmt.name} 已删除`;
        break;
      }
      case 'analyze':
        if (stmt.table) this.table(stmt.table, stmt.end - stmt.table.length);
        this.analyze(stmt.table, stmt.histogram);
        res.message = `已收集${stmt.table ? ` ${stmt.table} ` : '全部表'}的统计信息${stmt.histogram ? '（含直方图）' : ''}`;
        break;
      case 'flush':
        this.pool.flush();
        res.message = '缓冲池已清空，下一次访问都会是物理读';
        break;
    }
    res.ms = performance.now() - t0;
    return res;
  }

  /** CREATE TABLE … AS SELECT：按查询的输出列建表，再把结果灌进去。 */
  private createAs(res: RunResult, stmt: Extract<Stmt, { k: 'createTable' }>, q: SelectStmt, opts: PlanOptions, pool: BufferPool, root: (op: PlanNode['op'], label: string, cn: string, obj?: string, rows?: number) => PlanNode) {
    const { plan, opt } = this.plan(q, opts, pool.capacity);
    const { names } = stmt;
    if (names && names.length !== plan.schema.length) throw new SqlError(`给出了 ${names.length} 个列名，查询却返回 ${plan.schema.length} 列`, names[0].pos, names[names.length - 1].end, '', 'ORA-01730');
    const cols = plan.schema.map((s, i) => {
      const e = plan.items?.[i]?.e, name = names?.[i].name ?? s.name;
      const at = e && e.end > e.pos ? e : q;
      if (!names && !/^[\p{L}_][\p{L}\p{N}_$#]*$/u.test(name)) throw new SqlError(`表达式 ${name} 没有列名`, at.pos, at.end, '给它起个别名，例如 COUNT(*) AS cnt。', 'ORA-00998');
      if (s.type === 'NULL') throw new SqlError(`${name} 列只有 NULL，无法判断类型`, at.pos, at.end, '写成 CAST(NULL AS VARCHAR2(20)) 这样的形式。', 'ORA-01723');
      return columnFrom(plan, i, name, (n) => this.tables.get((n.op === 'INDEX_SCAN' ? this.indexes.get(n.obj!)?.table : n.op === 'TABLE_FULL' || n.op === 'TABLE_ROWID' ? n.obj : undefined) ?? '')?.columns);
    });
    const dup = cols.find((c, i) => cols.findIndex((x) => x.name === c.name) < i);
    if (dup) throw new SqlError(`列名 ${dup.name} 重复`, q.pos, q.end, '给其中一列起个别名。', 'ORA-00957');
    const t = this.createTable(stmt.name, cols);
    let id = 1;
    const shift = (n: PlanNode): PlanNode => ({ ...n, id: id++, children: n.children.map(shift), subs: n.subs?.map((s) => ({ id: s.id, plan: shift(s.plan) })) });
    const from = { ...shift(plan), label: 'SELECT', cn: '数据来源' };
    const top = Object.assign(root('INSERT', 'LOAD AS SELECT', '建表并写入', t.name), { children: [from], rows: plan.rows, cost: plan.cost });
    res.plan = top;
    res.opt = opt;
    this.snapshotPlan(res, top, pool, t.name);
    const ctx = this.ctx(pool, top);
    try {
      this.record(res, insertRows(0, t, [], ctx, { plan: from, pos: q.pos, end: q.end, map: (r) => r }), ctx, false);
    } catch (e) { this.dropTable(t); throw e; }
    this.analyze(t.name); // 建表时顺带收集统计信息，12c 起 Oracle 也这么做
    res.message = `表 ${t.name} 已创建，写入 ${res.affected} 行`;
  }
  private dropTable(t: Table) {
    for (const n of this.indexNames(t.name)) this.dropIndex(n);
    this.pool.discard(t.pages.map((p) => p.id));
    for (const p of t.pages) this.heap.delete(p.id);
    this.tables.delete(t.name);
  }

  private indexNames(table: string) { return [...this.indexes.values()].filter((x) => x.table === table).map((x) => x.name); }
  private dropIndex(name: string) {
    this.pool.discard(this.indexes.get(name)!.tree.nodes.keys());
    this.indexes.delete(name);
  }

  treeSnap(name: string): TreeSnap {
    const ix = this.indexes.get(name)!;
    return { name, table: ix.table, columns: ix.columns, root: ix.tree.root, nodes: new Map(ix.tree.nodes), maxKeys: ix.tree.maxKeys };
  }
  /** 计划会碰到的表和索引；修改语句还要加上目标表的全部索引。 */
  private snapshotPlan(res: RunResult, plan: PlanNode, pool: BufferPool, target?: string) {
    const ns = [...walkPlan(plan)];
    this.snapshot(res, [...(target ? this.indexNames(target) : []), ...ns.flatMap((n) => (n.op === 'INDEX_SCAN' ? [n.obj!] : []))], [...(target ? [target] : []), ...ns.flatMap((n) => (n.op === 'TABLE_FULL' || n.op === 'TABLE_ROWID' ? [n.obj!] : []))], pool);
  }
  private snapshot(res: RunResult, indexes: string[], tables: string[], pool: BufferPool) {
    res.before = {
      frames: [...pool.frames], order: pool.order(),
      trees: [...new Set(indexes)].map((n) => this.treeSnap(n)),
      heaps: [...new Set(tables)].flatMap((n) => { const t = this.tables.get(n); return t ? [{ name: n, pages: t.pages.map((p) => ({ id: p.id, rows: p.rows.length })) }] : []; }),
    };
  }

  /** 语句级原子性：中途出错就把已做的修改倒着撤销。 */
  private atomic(ctx: ExecCtx, f: () => void) {
    try { f(); } catch (e) { for (const u of ctx.undo.reverse()) u(); throw e; }
  }

  /** 驱动最外层生成器，一边统计一边录下事件。 */
  private record(res: RunResult, gen: Gen, ctx: ExecCtx, keepRows: boolean) {
    const { pool, tap } = ctx;
    const l0 = pool.logical, p0 = pool.physical, w0 = pool.writes;
    const stat = (id: number) => { let s = res.op.get(id); if (!s) res.op.set(id, (s = { rows: 0, starts: 0, logical: 0, physical: 0, skipped: 0 })); return s; };
    let steps = 0;
    const tick = () => { if (++steps > MAX_STEPS) throw new SqlError('这条语句执行的步骤太多，已中止', 0, 1, '看看是不是漏写了连接条件，造成了笛卡尔积。', 'ORA-01013'); };
    const count = (x: Ev) => {
      tick();
      switch (x.t) {
        case 'open': stat(x.op).starts++; break;
        case 'row': stat(x.op).rows++; break;
        case 'skip': stat(x.op).skipped++; break;
        case 'page': { const s = stat(x.op); s.logical++; if (!x.hit) s.physical++; break; }
      }
    };
    tap.count = count;
    tap.skip = (op) => { tick(); stat(op).skipped++; };
    for (const x of gen) {
      if (isRow(x)) {
        res.affected++;
        if (keepRows && res.rows.length < 5000) res.rows.push(x);
        continue;
      }
      count(x);
      if (res.events.length < MAX_TRACE) res.events.push(x);
      else tap.full = true;
    }
    res.totalEvents = steps;
    res.truncated = steps > res.events.length;
    res.logical = pool.logical - l0;
    res.physical = pool.physical - p0;
    res.writes = pool.writes - w0;
  }

  // ---------- 存取 ----------
  dump(): DbDump {
    return {
      v: 1, nextId: this.nextId, tables: [...this.tables.values()],
      indexes: [...this.indexes.values()].map((x) => ({ name: x.name, table: x.table, columns: x.columns, unique: x.unique, primary: x.primary, exprs: x.exprs, maxKeys: x.tree.maxKeys, root: x.tree.root, nodes: [...x.tree.nodes.values()] })),
    };
  }
  static restore(d: DbDump, poolSize = DEFAULT_POOL): Database {
    const db = new Database(poolSize);
    db.nextId = d.nextId;
    for (const t of d.tables) { db.tables.set(t.name, t); for (const p of t.pages) db.heap.set(p.id, p); }
    for (const x of d.indexes) {
      const t = db.tables.get(x.table)!;
      const tree = new BPlusTree(x.maxKeys, db.alloc, false);
      tree.root = x.root;
      for (const n of x.nodes) tree.nodes.set(n.id, n);
      const ix: Index = { name: x.name, table: x.table, columns: x.columns, unique: x.unique, primary: x.primary, colIdx: x.columns.map((c) => t.columns.findIndex((y) => y.name === c)), tree, stats: null! };
      ix.exprs = x.exprs;
      compileIndex(ix, t);
      ix.stats = gatherIndex(ix, t);
      db.indexes.set(x.name, ix);
    }
    return db;
  }
}
