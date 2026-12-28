import { conjuncts, exprText, isAgg, isWindow, kids, mapExpr, tablesOf, walk, type Expr, type Hier, type Hint, type SelectStmt, type SetItem, type Stmt, type TableRef } from './ast';
import { bareText, type ColStats, type Index, type Table } from './catalog';
import { bind, compile, constValue, GROUPING_FUNCS, HIER_COLS, HIER_FUNCS, isConst, likePrefix, PRIOR, type BindEnv, type Scope, type Slot } from './expr';
import { COST, orDefault, walkPlan, type Candidate, type IndexScan, type OptTrace, type PlanNode, type SortKey } from './plan';
import { cmpValue, SqlError, type Value } from './types';

export interface CatalogView { tables: Map<string, Table>; indexes: Map<string, Index>; poolSize: number; /** 没有统计信息的表，规划前先补一次 */ ensureStats(t: Table): void }
/** 全局开关，供「计划对比」强制换一种走法。 */
export interface PlanOptions { noIndex?: boolean; join?: 'nl' | 'hash' | 'merge' }

/** pump：正在规划递归分支，此时这个名字代表“上一轮的结果” */
type Cte = { q: SelectStmt; cols?: string[]; ctes: Map<string, Cte>; pump?: { id: number; cols: Expr[]; rows: number } };
/** 嵌套规划时从外层带进来的东西 */
interface Outer { ctes: Map<string, Cte>; outer?: BindEnv['outer']; ids: { n: number } }
type SubExpr = Expr & { k: 'sub' };

interface View { root: PlanNode; stats: Record<string, ColStats> }
interface Rel { semi?: 'semi' | 'anti' | 'na'; /** 必须排在它所依赖的表之后，不能打头：左连接、半连接、反连接 */ dep: boolean; view?: View; alias: string; table: Table | null; indexes: Index[]; left: boolean; /** 右连接或全连接：它左边的表要先整体连好 */ outer?: 'right' | 'full'; /** 可能被外连接补成 NULL */ nullable?: boolean; on: Expr[]; needed: Set<string>; bit: number; deps: number }
type Pred = { p: Expr; m: number };
type Path = PlanNode & { rest: Expr[] };

const RID = '$RID';
const MAX_KEEP = 10;
const num = (n: number) => (n >= 100 ? Math.round(n).toLocaleString('en-US') : String(Number(n.toFixed(n < 1 ? 2 : 1))));
export const fmtNum = num;
const clamp = (x: number) => Math.min(1, Math.max(0, x));
const toNum = (v: Value): number | null => (typeof v === 'number' ? v : typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v) ? Date.parse(v) / 864e5 : null);

interface Sarg { col: string; op: '=' | '<' | '<=' | '>' | '>=' | 'in' | 'between' | 'like'; vals: Expr[]; pred: Expr }
const FLIP: Record<string, string> = { '=': '=', '<': '>', '<=': '>=', '>': '<', '>=': '<=' };

/** 把条件识别成「列 op 值」的形式；认不出来就说明用不了索引。 */
export function sargable(p: Expr, alias: string, indexes: Index[] = []): Sarg | null {
  /** 可以当索引键的一侧：裸列，或者恰好是某个函数索引的表达式 */
  const key = (e: Expr): string | undefined => {
    if (e.k === 'col') return e.table === alias && !e.outer ? e.name : undefined;
    return indexes.some((ix) => ix.exprs) ? exprKey(e, alias, indexes) : undefined;
  };
  const free = (e: Expr) => !tablesOf(e).has(alias);
  if (p.k === 'bin' && FLIP[p.op]) {
    const l = key(p.l), r = key(p.r);
    if (l && free(p.r)) return { col: l, op: p.op as Sarg['op'], vals: [p.r], pred: p };
    if (r && free(p.l)) return { col: r, op: FLIP[p.op] as Sarg['op'], vals: [p.l], pred: p };
    return null;
  }
  const k = (p.k === 'between' || p.k === 'in' || p.k === 'like') && !p.not ? key(p.e) : undefined;
  if (!k) return null;
  if (p.k === 'between' && free(p.lo) && free(p.hi)) return { col: k, op: 'between', vals: [p.lo, p.hi], pred: p };
  if (p.k === 'in' && p.list.every(isConst)) return { col: k, op: 'in', vals: p.list, pred: p };
  if (p.k === 'like' && p.e.type === 'VARCHAR2') {
    const v = constValue(p.pat);
    if (typeof v === 'string' && likePrefix(v, p.esc)) return { col: k, op: 'like', vals: [p.pat], pred: p };
  }
  return null;
}

/** 表达式只用到 alias 这一张表，并且和某个函数索引的键写法一致时，返回那个键。 */
function exprKey(e: Expr, alias: string, indexes: Index[]): string | undefined {
  if (e.k === 'lit') return undefined;
  let own = true;
  walk(e, (x) => { if (x.k === 'sub' || (x.k === 'col' && (x.outer || x.table !== alias))) own = false; });
  if (!own) return undefined;
  const t = bareText(e);
  return indexes.some((ix) => ix.exprs?.some((x, i) => x && ix.columns[i] === t)) ? t : undefined;
}

/** 条件遇到全 NULL 的行时必然不成立，则外连接补出来的 NULL 行会被它过滤掉。 */
function rejectsNull(p: Expr, alias: string, name?: string): boolean {
  const strict = (e: Expr): boolean => {
    if (e.k === 'col') return e.table === alias && !e.outer && (!name || e.name === name);
    if (e.k === 'bin' && e.op !== '||' && e.op !== 'AND' && e.op !== 'OR') return strict(e.l) || strict(e.r);
    if (e.k === 'un') return strict(e.e);
    if (e.k === 'fn') return !['NVL', 'COALESCE', 'CONCAT', 'NULLIF', 'REPLACE', 'NVL2', 'DECODE'].includes(e.name) && !isAgg(e) && e.args.some(strict);
    return false;
  };
  switch (p.k) {
    case 'bin': return p.op === 'OR' ? rejectsNull(p.l, alias, name) && rejectsNull(p.r, alias, name) : p.op === 'AND' ? rejectsNull(p.l, alias, name) || rejectsNull(p.r, alias, name) : strict(p);
    case 'in': case 'like': return strict(p.e);
    case 'between': return !p.not && strict(p.e);
    case 'isnull': return p.not && strict(p.e);
    default: return false;
  }
}

/** 查询里有几处 FROM 引用了 name。同名的内层 WITH 会把它遮住。 */
function fromRefs(q: SelectStmt, name: string): number {
  if (q.ctes?.some((c) => c.name === name)) return 0;
  let n = 0;
  const ex = (...es: (Expr | undefined)[]) => { for (const e of es) if (e) walk(e, (x) => { if (x.k === 'sub') n += fromRefs(x.q, name); }); };
  for (const c of q.ctes ?? []) n += fromRefs(c.q, name);
  if (q.set) return n + fromRefs(q.set.l, name) + fromRefs(q.set.r, name);
  for (const f of q.from) { if (f.sub) n += fromRefs(f.sub, name); else if (f.name === name) n++; ex(f.on); }
  ex(...q.items.map((i) => i.e), q.where, q.hier?.start, q.hier?.connect, ...q.groupBy, q.having, ...q.orderBy.map((o) => o.e));
  return n;
}

export class Planner {
  private nid = 0;
  private rels: Rel[] = [];
  trace: OptTrace = { rels: [], candidates: [], rewrites: [], warnings: [], considered: 0 };
  private hints: Hint[] = [];
  private usedHints = new Set<Hint>();
  private wantOrder: string[] = [];

  private ctes: Map<string, Cte>;
  private ids: { n: number };
  private subs = new Map<number, { plan: PlanNode; refs: Expr[] }>();
  private env: BindEnv = {};
  /** USING 合并出来的列，以及因此不再单独展开的原始列 */
  private merged = new Map<string, Expr>();
  private folded = new Set<string>();
  constructor(private cat: CatalogView, private opts: PlanOptions = {}, private up?: Outer) {
    this.ctes = up?.ctes ?? new Map();
    this.ids = up?.ids ?? { n: 0 };
  }

  private node(n: Partial<PlanNode> & Pick<PlanNode, 'op' | 'label' | 'cn'>): PlanNode {
    return { id: this.nid++, children: [], schema: [], rows: 1, cost: 0, startup: 0, self: 0, access: [], filters: [], notes: [], ...n };
  }

  // ---------- 入口 ----------
  planSelect(q: SelectStmt): PlanNode {
    this.hints = q.hints;
    for (const c of q.ctes ?? []) this.ctes = new Map([...this.ctes, [c.name, { q: c.q, cols: c.cols, ctes: this.ctes }]]);
    if (q.set) return this.planSet(q, q.set);
    const scope = this.setup(q.from);
    this.env = { outer: this.up?.outer, sub: (e) => this.planSub(e, scope), merged: this.merged, hier: !!q.hier };
    if (q.hier && q.from.length > 1) throw new SqlError('层次查询的 FROM 里只能有一张表', q.hier.pos, q.hier.end, '先在内联视图里连接好：SELECT … FROM (SELECT … FROM a JOIN b …) CONNECT BY …；也可以反过来，先展开层次再连接。');
    // ROWNUM 当普通列用时，在取数之后、分组和排序之前逐行编号
    let numbered = false;
    for (const e of [...q.items.map((i) => i.e), ...q.groupBy, ...(q.having ? [q.having] : []), ...q.orderBy.map((o) => o.e)]) walk(e, (x) => { if (x.k === 'col' && !x.table && x.name === 'ROWNUM') numbered = true; });
    const env: BindEnv = { ...this.env, rownum: true };
    // 1. 名称解析：展开 *，把 ORDER BY 里的别名和序号换成真正的表达式
    const items: { e: Expr; name: string }[] = [];
    const rawAlias = new Map<string, Expr>();
    for (const it of q.items) {
      if (it.e.k === 'star') {
        const t = it.e.table;
        const rs = scope.filter((r) => !t || r.alias === t);
        if (!rs.length) throw new SqlError(`找不到表或别名 ${t}`, it.e.pos, it.e.end, '', 'ORA-00904');
        if (!t) for (const [name, e] of this.merged) items.push({ e, name });
        for (const r of rs) for (const c of r.columns) if (t || !this.folded.has(`${r.alias}.${c.name}`)) items.push({ e: { k: 'col', table: r.alias, name: c.name, type: c.type, pos: it.e.pos, end: it.e.end }, name: c.name });
      } else {
        const e = bind(it.e, scope, env);
        if (e.type === 'BOOL') throw new SqlError('SELECT 列表里不能直接放条件', e.pos, e.end, '用 CASE WHEN 条件 THEN 1 ELSE 0 END 把它变成值。', 'ORA-00923');
        items.push({ e, name: it.alias ?? (it.e.k === 'col' ? it.e.name : exprText(it.e)) });
        if (it.alias) rawAlias.set(it.alias, it.e);
      }
    }
    const { where: raw, rownum } = this.splitRownum(q.where);
    const where = this.oldOuter(raw, scope, q.from);
    const cond = (e: Expr | undefined, name: string) => {
      if (!e) return [];
      const b = bind(e, scope, name === 'WHERE' ? { ...this.env, plus: this.rels.length === 1 } : env);
      if (b.type !== 'BOOL') throw new SqlError(`${name} 后面要跟条件`, b.pos, b.end, '例如 WHERE sal > 1000。', 'ORA-00920');
      return conjuncts(b);
    };
    const wherePreds = where.flatMap((w) => (!q.hier && this.unnest(w, scope) ? [] : cond(w, 'WHERE')));
    for (const w of wherePreds) walk(w, (x) => {
      if (isAgg(x)) throw new SqlError(`WHERE 里不能使用聚合函数 ${exprText(x)}`, x.pos, x.end, 'WHERE 在分组之前执行；对分组结果的过滤要写在 HAVING 里。', 'ORA-00934');
    });
    const keys = q.groupBy.map((g) => bind(g, scope, env));
    // 同一个键可能在 ROLLUP、CUBE 里出现多次，只留一份
    const groups = q.gsets ? keys.filter((g, i) => keys.findIndex((k) => exprText(k) === exprText(g)) === i) : keys;
    const gsets = q.gsets && { kind: q.gsets.kind, sets: q.gsets.sets.map((s) => [...new Set(s.map((i) => groups.findIndex((g) => exprText(g) === exprText(keys[i]))))]) };
    for (const g of groups) walk(g, (x) => { if (isAgg(x)) throw new SqlError('GROUP BY 里不能使用聚合函数', x.pos, x.end, '', 'ORA-00934'); });
    const having = cond(q.having, 'HAVING');
    const sort: SortKey[] = q.orderBy.map((o) => {
      let e: Expr;
      if (o.e.k === 'lit' && typeof o.e.v === 'number') {
        const it = items[o.e.v - 1];
        if (!it) throw new SqlError(`ORDER BY ${o.e.v} 超出了 SELECT 列表的范围`, o.e.pos, o.e.end, `目前只有 ${items.length} 列。`, 'ORA-01785');
        e = it.e;
      } else e = bind(mapExpr(o.e, (x) => (x.k === 'col' && !x.table && rawAlias.get(x.name)) || x), scope, env);
      return { e, desc: o.desc, nullsFirst: o.nullsFirst ?? o.desc };
    });

    const all = [...items.map((i) => i.e), ...wherePreds, ...groups, ...having, ...sort.map((s) => s.e), ...this.rels.flatMap((r) => r.on)];
    this.collectNeeded(all);

    // 2. 聚合分析
    const aggs = new Map<string, Expr>();
    for (const e of [...items.map((i) => i.e), ...having, ...sort.map((s) => s.e)])
      walk(e, (x) => {
        if (!isAgg(x)) return;
        aggs.set(exprText(x), x);
        for (const a of kids(x)) walk(a, (y) => { if (isAgg(y)) throw new SqlError('聚合函数不能直接嵌套', y.pos, y.end, '', 'ORA-00978'); });
      });
    const windows = new Map<string, Expr>();
    for (const e of [...items.map((i) => i.e), ...sort.map((s) => s.e)])
      walk(e, (x) => {
        if (!isWindow(x)) return;
        windows.set(exprText(x), x);
        for (const k of kids(x)) walk(k, (y) => { if (isWindow(y)) throw new SqlError('窗口函数不能嵌套', y.pos, y.end, '先在子查询里算好内层，再在外面用。', 'ORA-30483'); });
      });
    const grouping = new Map<string, Expr>();
    for (const e of [...items.map((i) => i.e), ...having, ...sort.map((s) => s.e)]) walk(e, (x) => {
      if (x.k !== 'fn' || !GROUPING_FUNCS.has(x.name)) return;
      const bad = x.args.find((a) => !groups.some((g) => exprText(g) === exprText(a)));
      if (bad) throw new SqlError(`${x.name} 的参数 ${exprText(bad)} 不在 GROUP BY 里`, bad.pos, bad.end, '只能写 GROUP BY 里出现过的列或表达式。', 'ORA-00979');
      grouping.set(exprText(x), x);
    });
    const grouped = groups.length > 0 || aggs.size > 0 || !!gsets;
    if (having.length && !grouped) throw new SqlError('HAVING 需要配合 GROUP BY 或聚合函数', q.having!.pos, q.having!.end, '普通条件请写在 WHERE 里。', 'ORA-00979');

    // 3. 只有不分组时，索引顺序才能一路保持到 ORDER BY
    if (!q.hier && !grouped && !q.distinct && !windows.size && rownum === undefined && sort.length && sort.every((s) => s.nullsFirst === s.desc))
      this.wantOrder = sort.map((s) => exprText(s.e) + (s.desc ? ' DESC' : ''));

    // 4. 枚举连接计划，再逐个补上后续算子
    const { plans, tail } = q.hier ? { plans: this.hierarchy(q.hier, scope, all), tail: wherePreds } : this.enumerate(wherePreds);
    if (!plans.length && this.rels.some((r) => r.left)) throw new SqlError('外连接条件互相依赖，找不到可以打头的表', q.where?.pos ?? q.pos, q.where?.end ?? q.end, '几张表的 (+) 形成了环。改写成 LEFT JOIN … ON，把次序写清楚。', 'ORA-01416');
    const roots = plans.map((p) => {
      let n = p;
      if (tail.length) n = this.filter(n, tail, '过滤');
      if (rownum !== undefined) n = this.stopkey(n, rownum, 0, 'COUNT STOPKEY', 'ROWNUM 截断', numbered);
      else if (numbered) n = this.stopkey(n, Infinity, 0, 'COUNT', '逐行编号', true);
      if (grouped) {
        n = this.aggregate(n, groups, [...aggs.values()], gsets, [...grouping.values()]);
        if (having.length) n = this.filter(n, having, '分组过滤（HAVING）');
      }
      if (windows.size) n = this.window(n, [...windows.values()]);
      if (q.distinct) n = this.distinct(n, items);
      if (sort.length && !this.ordered(n)) n = this.sorter(n, sort, q.limit === undefined || q.ties ? undefined : q.limit + (q.offset ?? 0), q.distinct);
      if (q.limit !== undefined || q.offset) n = this.topRows(n, q, sort);
      for (const it of items) compile(it.e, n.schema); // 提前编译一次，让分组错误在规划阶段就报出来
      const out = this.attach(this.node({
        op: 'SELECT', label: 'SELECT STATEMENT', cn: '返回结果', children: [n], rows: n.rows, cost: n.cost, startup: n.startup, items,
        schema: items.map((i) => ({ key: exprText(i.e), name: i.name, type: i.e.type! })),
      }), items.map((i) => i.e), n);
      return out;
    });
    return this.choose(roots);
  }

  // ---------- 集合运算 ----------
  /** UNION / INTERSECT / MINUS：每个分支各自优化，再合并、去重或求差，最后才轮到 ORDER BY。 */
  private planSet(q: SelectStmt, set: NonNullable<SelectStmt['set']>): PlanNode {
    /** 每个分支去重后大约剩几行 */
    const uniq = new Map<PlanNode, number>();
    const branch = (s: SelectStmt): PlanNode => {
      const p = new Planner(this.cat, this.opts, { ctes: this.ctes, ids: this.ids, outer: this.up?.outer });
      const root = p.planSelect(s);
      this.adopt(p);
      uniq.set(root, Math.min(root.rows, Object.values(p.viewOf(root).stats).reduce((a, c) => a * c.ndv, 1)));
      return root;
    };
    const L = branch(set.l), R = branch(set.r);
    const at = [set.r.pos, set.r.end] as const;
    if (L.schema.length !== R.schema.length) throw new SqlError(`${set.op} 两边的列数不同：左边 ${L.schema.length} 列，右边 ${R.schema.length} 列`, ...at, '两边要选出同样多的列；缺少的列可以用 NULL 补位。', 'ORA-01789');
    const types = L.schema.map((s, i) => {
      const r = R.schema[i];
      if (s.type !== r.type && s.type !== 'NULL' && r.type !== 'NULL') throw new SqlError(`${set.op} 两边第 ${i + 1} 列类型不同：${s.name} 是 ${s.type}，${r.name} 是 ${r.type}`, ...at, '用 TO_CHAR、TO_NUMBER 或 TO_DATE 转成同一种类型。', 'ORA-01790');
      return s.type === 'NULL' ? r.type : s.type;
    });
    // 列名取自第一个查询。重名的列要有各自的槽位，但显示的名字不变
    const used = new Set<string>();
    const cols = L.schema.map((s, i) => {
      let key = s.name;
      for (let k = 2; used.has(key); k++) key = `${s.name}_${k}`;
      used.add(key);
      return { e: { k: 'col', table: '', name: key, type: types[i], pos: q.pos, end: q.end } as Expr, name: s.name };
    });
    const schema: Slot[] = cols.map((c, i) => ({ key: exprText(c.e), name: c.name, type: types[i] }));

    const isAll = (n: PlanNode) => n.op === 'UNION_ALL';
    // a UNION b UNION c 不必去重两遍：把左边已有的 UNION 拆开，并成一个大的 UNION ALL 再统一去重
    const parts = (n: PlanNode): PlanNode[] => {
      const c = n.children[0];
      if (c && isAll(c)) return c.children;
      if (set.op === 'UNION' && c?.op === 'DISTINCT' && c.children[0] && isAll(c.children[0])) return c.children[0].children;
      return [n];
    };
    let n: PlanNode;
    if (set.op === 'UNION' || set.op === 'UNION ALL') {
      const children = [...parts(L), ...parts(R)].map((c, i): PlanNode => ({ ...c, label: 'SELECT', cn: `第 ${i + 1} 个查询` }));
      const rows = children.reduce((a, c) => a + c.rows, 0), self = rows * COST.cpuRow;
      n = this.node({ op: 'UNION_ALL', label: 'UNION-ALL', cn: '依次输出各个查询', children, rows, cost: children.reduce((a, c) => a + c.cost, self), self, startup: children[0].startup, schema, notes: ['一个查询跑完再跑下一个，直接拼在一起，不检查重复'] });
      if (set.op === 'UNION') {
        n = { ...this.distinct(n, cols), rows: uniq.get(L)! + uniq.get(R)! };
        n.notes = ['UNION 要去掉重复行，得把见过的每一行都记住。如果确定两边不会重复，换成 UNION ALL 可以省掉这一步'];
      }
    } else {
      const minus = set.op === 'MINUS';
      const l = uniq.get(L)!, r = uniq.get(R)!;
      const rows = minus ? Math.max(Math.min(1, l), l - r * 0.5) : Math.min(l, r) * 0.5;
      const self = (L.rows + R.rows) * COST.hashRow;
      n = this.node({
        op: 'SET_HASH', setOp: set.op, label: `${set.op} HASH`, cn: minus ? '求差集' : '求交集', children: [{ ...L, label: 'SELECT', cn: '左边的查询' }, { ...R, label: 'SELECT', cn: '右边的查询' }],
        rows, cost: L.cost + R.cost + self, self, startup: R.cost + L.startup, schema,
        notes: [`先把右边的行放进哈希表，再逐行检查左边：${minus ? '不在表里的才输出' : '在表里的才输出'}，同时去重`, '比较时 NULL 与 NULL 视为相同，这一点和 = 不一样'],
      });
    }
    const scope: Scope = [{ alias: '', name: '', columns: cols.map((c) => ({ name: (c.e as Expr & { k: 'col' }).name, type: c.e.type as 'NUMBER' })) }];
    const sort: SortKey[] = q.orderBy.map((o) => {
      let e: Expr | undefined;
      if (o.e.k === 'lit' && typeof o.e.v === 'number') {
        e = cols[o.e.v - 1]?.e;
        if (!e) throw new SqlError(`ORDER BY ${o.e.v} 超出了 SELECT 列表的范围`, o.e.pos, o.e.end, `目前只有 ${cols.length} 列。`, 'ORA-01785');
      } else {
        walk(o.e, (x) => { if (x.k === 'col' && !scope[0].columns.some((c) => !x.table && c.name === x.name)) throw new SqlError(`合并后的结果里没有 ${exprText(x)} 这一列`, x.pos, x.end, `${set.op} 之后只能按第一个查询的输出列排序：${cols.map((c) => c.name).join('、')}，也可以写序号。`, 'ORA-00904'); });
        e = bind(o.e, scope);
      }
      return { e, desc: o.desc, nullsFirst: o.nullsFirst ?? o.desc };
    });
    if (sort.length) n = this.sorter(n, sort, q.limit === undefined || q.ties ? undefined : q.limit + (q.offset ?? 0), false);
    if (q.limit !== undefined || q.offset) n = this.topRows(n, q, sort);
    return this.choose([this.node({ op: 'SELECT', label: 'SELECT STATEMENT', cn: '返回结果', children: [n], rows: n.rows, cost: n.cost, startup: n.startup, items: cols, schema })]);
  }

  // ---------- 子查询 ----------
  /** 供内层查询解析外层列；refs 收集被引用的列。 */
  private outerResolver(scope: Scope, refs: Map<string, Expr>): NonNullable<BindEnv['outer']> {
    return (c) => {
      let b: Expr;
      try { b = bind({ k: 'col', table: c.table, name: c.name, pos: c.pos, end: c.end }, scope, { outer: this.up?.outer, merged: this.merged }); } catch (e) {
        if (e instanceof SqlError && e.code === 'ORA-00918') throw e;
        return undefined;
      }
      if (b.k !== 'col') return undefined;
      refs.set(exprText(b), b);
      return b;
    };
  }
  private child(scope?: Scope, refs = new Map<string, Expr>()): Planner {
    return new Planner(this.cat, this.opts, { ctes: this.ctes, ids: this.ids, outer: scope && this.outerResolver(scope, refs) });
  }
  private adopt(p: Planner) {
    this.trace.rels.push(...p.trace.rels);
    this.trace.rewrites.push(...p.trace.rewrites);
    this.trace.warnings.push(...p.trace.warnings);
    this.trace.considered += p.trace.considered;
  }
  private planSub(e: SubExpr, scope: Scope) {
    const refs = new Map<string, Expr>();
    const p = this.child(scope, refs);
    const plan = { ...p.planSelect(e.q), label: 'SUBQUERY', cn: refs.size ? '相关子查询' : '子查询（只算一次）' };
    this.adopt(p);
    const id = this.ids.n++;
    this.subs.set(id, { plan, refs: [...refs.values()] });
    return { id, types: plan.schema.map((s) => s.type), refs: [...refs.values()] };
  }
  /** 把表达式里用到的子计划挂到负责计算它的节点上，并计入代价。 */
  private attach(n: PlanNode, exprs: Expr[], input: PlanNode): PlanNode {
    const have = new Set(input.schema.map((s) => s.key));
    const visit = (e: Expr) => {
      if (have.has(exprText(e))) return; // 下层已经算好了
      if (e.k === 'sub' && !n.subs?.some((s) => s.id === e.id)) {
        const s = this.subs.get(e.id!)!;
        (n.subs ??= []).push({ id: e.id!, plan: s.plan });
        let times = 1;
        if (s.refs.length) { times = s.refs.reduce((a, r) => a * (r.k === 'col' ? this.colStats(r.table!, r.name).s?.ndv ?? input.rows : 1), 1); times = Math.max(1, Math.min(times, input.rows)); }
        const add = s.plan.cost * times;
        n.cost += add; n.self += add; n.startup += Math.min(add, s.plan.cost);
        n.notes.push(s.refs.length ? `相关子查询：外层每个不同的 ${s.refs.map(exprText).join('、')} 执行一次，预计 ${num(times)} 次` : '子查询与外层无关，只执行一次');
      }
      kids(e).forEach(visit);
    };
    exprs.forEach(visit);
    return n;
  }

  /**
   * 子查询展开：把 WHERE 里的 IN / EXISTS 改写成半连接，NOT IN / NOT EXISTS 改写成反连接。
   * 改写之后就能参与连接方式的选择，不必逐行执行。做不到时返回 false，退回逐行过滤。
   */
  private unnest(raw: Expr, scope: Scope): boolean {
    if (raw.k !== 'sub' || (raw.kind !== 'in' && raw.kind !== 'exists')) return false;
    const q = raw.q;
    if (q.hints.some((h) => h.name === 'NO_UNNEST')) return false;
    const dirty = (e: Expr) => { let bad = false; walk(e, (x) => { if (isAgg(x) || isWindow(x) || x.k === 'sub' || (x.k === 'col' && x.name === 'ROWNUM')) bad = true; }); return bad; };
    if (q.set && raw.kind !== 'in') return false;
    const width = raw.xs?.length ?? 1;
    if (raw.not && width > 1) return false; // 多列 NOT IN 的 NULL 规则太绕，逐行判断最稳妥
    const plain = !q.set && !q.gsets && !q.ctes && !q.hier && !q.groupBy.length && !q.having && q.limit === undefined && !q.offset && !q.items.some((i) => dirty(i.e)) && !(q.where && dirty(q.where));
    const left = raw.xs ?? (raw.x ? [raw.x] : []);
    if (left.some(dirty)) return false;
    const xs = left.map((e) => bind(e, scope, this.env)), x = xs[0] as Expr | undefined;
    if (xs.some((e) => e.type === 'BOOL')) return false; // 交给通用路径去报错
    const f = q.from[0];
    const t = f && !f.sub && !this.ctes.has(f.name) ? this.cat.tables.get(f.name) : undefined;
    const used = new Set(this.rels.map((r) => r.alias));
    let alias = f?.alias ?? '';
    for (let k = 1; used.has(alias); k++) alias = `${f.alias}_${k}`;
    const nullable = (e: Expr): boolean => {
      if (e.k === 'lit') return e.v === null;
      if (e.k !== 'col' || e.outer) return true;
      const r = this.rels.find((y) => y.alias === e.table);
      return !r?.table || r.nullable || !r.table.columns.find((c) => c.name === e.name)?.notNull;
    };
    let rel: Omit<Rel, 'bit' | 'deps'>;
    let got: Expr[] = [];
    let inNullable = true;
    if (t && plain && q.from.length === 1 && (raw.kind === 'exists' || (q.items.length === width && q.items.every((i) => i.e.k !== 'star')))) {
      const refs = new Map<string, Expr>();
      const inner: Scope = [{ alias: f.alias, name: t.name, columns: t.columns }];
      const env: BindEnv = { outer: this.outerResolver(scope, refs) };
      const lift = (e: Expr) => mapExpr(bind(e, inner, env), (y) => (y.k !== 'col' ? y : y.outer ? refs.get(exprText(y))! : { ...y, table: alias }));
      const on = conjuncts(q.where).map((w) => {
        const b = lift(w);
        if (b.type !== 'BOOL') throw new SqlError('WHERE 后面要跟条件', b.pos, b.end, '', 'ORA-00920');
        return b;
      });
      if (raw.kind === 'in') {
        got = q.items.map((i) => lift(i.e));
        inNullable = got.some((e) => e.k !== 'col' || e.table !== alias || !t.columns.find((c) => c.name === e.name)!.notNull);
      }
      this.cat.ensureStats(t);
      if (raw.not && x && (nullable(x) || inNullable) && on.some((p) => [...tablesOf(p)].some((a) => a !== alias))) return false;
      rel = { alias, table: t, indexes: [...this.cat.indexes.values()].filter((i) => i.table === t.name), left: false, dep: true, on, needed: new Set() };
      scope = [...scope, { alias, name: t.name, columns: t.columns }];
    } else if (raw.kind === 'in') {
      const refs = new Map<string, Expr>();
      const p = this.child(scope, refs);
      const root = p.planSelect(q);
      if (refs.size || root.schema.length !== width) return false;
      this.adopt(p);
      alias = `VW_NSO_${this.rels.length}`;
      root.schema = root.schema.map((s, i) => ({ ...s, name: `C${i + 1}` }));
      rel = { alias, table: null, view: p.viewOf(root), indexes: [], left: false, dep: true, on: [], needed: new Set() };
      got = root.schema.map((s) => ({ k: 'col', table: alias, name: s.name, pos: raw.pos, end: raw.end }));
      scope = [...scope, { alias, name: alias, columns: root.schema.map((s) => ({ name: s.name, type: s.type as 'NUMBER' })) }];
    } else return false;
    if (this.rels.length >= 7) return false;
    rel.on.unshift(...xs.map((l, i) => bind({ k: 'bin', op: '=', l, r: got[i], pos: raw.pos, end: raw.end }, scope, { outer: this.up?.outer })));
    rel.semi = !raw.not ? 'semi' : x && (nullable(x) || inNullable) ? 'na' : 'anti';
    this.rels.push({ ...rel, bit: 1 << this.rels.length, deps: 0 });
    const name = raw.kind === 'in' ? (raw.not ? 'NOT IN' : 'IN') : raw.not ? 'NOT EXISTS' : 'EXISTS';
    this.trace.rewrites.push(`子查询展开：${name} 改写成${raw.not ? '反连接' : '半连接'}，${alias} 与外层一起参与连接方式的选择${rel.semi === 'na' ? '。两侧可能出现 NULL，所以用能识别 NULL 的反连接' : ''}`);
    return true;
  }
  private viewOf(root: PlanNode): View {
    const stats: View['stats'] = {};
    root.items!.forEach(({ e }, i) => {
      const s = e.k === 'col' && !e.outer ? this.colStats(e.table!, e.name).s : undefined;
      stats[root.schema[i].name] = { ndv: Math.max(1, Math.min(root.rows, isConst(e) ? 1 : s?.ndv ?? root.rows)), nulls: 0, min: s?.min ?? null, max: s?.max ?? null };
    });
    return { root, stats };
  }

  /** DELETE / UPDATE：先用同一套访问路径找到行，再交给修改算子。 */
  planModify(kind: 'DELETE' | 'UPDATE', from: TableRef, where: Expr | undefined, hints: Hint[], sets: SetItem[] = []): PlanNode {
    this.hints = hints;
    const scope = this.setup([from]);
    const t = this.rels[0].table;
    if (!t) throw new SqlError('不能修改 DUAL', from.pos, from.end);
    this.env = { sub: (e) => this.planSub(e, scope) };
    const preds = conjuncts(where).flatMap((w) => (this.unnest(w, scope) ? [] : conjuncts(bind(w, scope, this.env))));
    for (const p of preds) if (p.type !== 'BOOL') throw new SqlError('WHERE 后面要跟条件', p.pos, p.end, '', 'ORA-00920');
    const items = this.setItems(t, sets, scope);
    this.collectNeeded(this.rels.flatMap((r) => r.on));
    this.rels[0].needed = new Set(t.columns.map((c) => c.name));
    const { plans, tail } = this.enumerate(preds);
    return this.choose(plans.map((p) => {
      const n = tail.length ? this.filter(p, tail, '过滤') : p;
      return this.attach(this.node({ op: kind, label: `${kind} STATEMENT`, cn: kind === 'DELETE' ? '删除行' : '更新行', obj: t.name, alias: from.alias, children: [n], rows: n.rows, cost: n.cost, startup: n.cost, items }), items.map((i) => i.e), n);
    }));
  }

  private setItems(t: Table, sets: SetItem[], scope: Scope): { e: Expr; name: string }[] {
    return sets.map((s, i) => {
      const c = this.column(t, s.col, s);
      if (sets.findIndex((x) => x.col === s.col) < i) throw new SqlError(`列 ${s.col} 重复赋值`, s.pos, s.end, '', 'ORA-00957');
      return { e: this.value(orDefault(s.e, c), scope, 'SET'), name: s.col };
    });
  }
  private column(t: Table, name: string, at: { pos: number; end: number }) {
    const c = t.columns.find((x) => x.name === name);
    if (!c) throw new SqlError(`列 ${name} 不存在`, at.pos, at.end, `${t.name} 的列有：${t.columns.map((x) => x.name).join('、')}`, 'ORA-00904');
    return c;
  }
  /** 绑定一个要写进表里的值。 */
  private value(raw: Expr, scope: Scope, where: string): Expr {
    const e = bind(raw, scope, this.env);
    if (e.type === 'BOOL') throw new SqlError(`${where} 里需要值，而不是条件`, e.pos, e.end, '用 CASE WHEN 条件 THEN 1 ELSE 0 END 把它变成值。', 'ORA-00936');
    walk(e, (x) => { if (isAgg(x) || isWindow(x)) throw new SqlError(`${where} 里不能使用聚合函数或窗口函数`, x.pos, x.end, '先在子查询里算好。', 'ORA-00934'); });
    return e;
  }

  /** MERGE：来源表左连接目标表，连上的更新，没连上的插入。 */
  planMerge(m: Extract<Stmt, { k: 'merge' }>): PlanNode {
    this.hints = m.hints;
    const t = this.cat.tables.get(m.into.name);
    const both = this.setup([{ ...m.using, join: 'first' }, { ...m.into, join: m.missing ? 'left' : 'inner', on: m.on }]);
    if (!t) throw new SqlError('MERGE 的目标必须是一张表', m.into.pos, m.into.end, '', 'ORA-00903');
    this.env = { sub: (e) => this.planSub(e, both) };
    const [src] = both;
    const cond = (raw: Expr | undefined, scope: Scope) => {
      if (!raw) return undefined;
      const e = bind(raw, scope, this.env);
      if (e.type !== 'BOOL') throw new SqlError('WHERE 后面要跟条件', e.pos, e.end, '', 'ORA-00920');
      return e;
    };
    const items = m.matched ? this.setItems(t, m.matched.sets, both) : [];
    for (const s of m.matched?.sets ?? []) for (const p of this.rels[1].on) if (tablesOfCol(p, m.into.alias, s.col)) throw new SqlError(`${s.col} 出现在 ON 条件里，不能更新它`, s.pos, s.end, 'ON 用它来判断两行是否匹配；改了它，匹配关系就变了。', 'ORA-38104');
    const matched = m.matched && { where: cond(m.matched.where, both), del: cond(m.matched.del, both) };
    let missing: NonNullable<PlanNode['merge']>['missing'];
    if (m.missing) {
      const { vals, pos, end } = m.missing;
      const cols = m.missing.cols?.map((c) => t.columns.indexOf(this.column(t, c.name, c))) ?? t.columns.map((_, i) => i);
      if (vals.length !== cols.length) throw new SqlError(`VALUES 有 ${vals.length} 个值，但需要 ${cols.length} 个`, vals[0].pos, vals[vals.length - 1].end, `按顺序对应：${cols.map((i) => t.columns[i].name).join('、')}`, vals.length < cols.length ? 'ORA-00947' : 'ORA-00913');
      // 没写到的列用默认值补上
      const rest = t.columns.map((_, i) => i).filter((i) => !cols.includes(i) && t.columns[i].def);
      missing = { cols: [...cols, ...rest], vals: [...vals.map((v, k) => orDefault(v, t.columns[cols[k]])), ...rest.map((i) => t.columns[i].def!)].map((v) => this.value(v, [src], 'VALUES')), where: cond(m.missing.where, [src]), pos, end };
    }
    const exprs = [...items.map((i) => i.e), matched?.where, matched?.del, ...(missing?.vals ?? []), missing?.where].filter((e): e is Expr => !!e);
    this.collectNeeded([...exprs, ...this.rels[1].on]);
    this.rels[1].needed = new Set(t.columns.map((c) => c.name));
    const { plans, tail } = this.enumerate([]);
    return this.choose(plans.map((p) => {
      const n = tail.length ? this.filter(p, tail, '过滤') : p;
      return this.attach(this.node({
        op: 'MERGE', label: 'MERGE STATEMENT', cn: '合并到', obj: t.name, alias: m.into.alias, children: [n], rows: n.rows, cost: n.cost, startup: n.cost, items, merge: { matched, missing },
        notes: [m.missing ? '来源表左连接目标表：连上的行去更新，目标一侧为空的行去插入' : '来源表和目标表做内连接，连上的行去更新', '先找齐所有行再动手，所以刚插入的行不会又被匹配到'],
      }), exprs, n);
    }));
  }

  // ---------- 递归 WITH ----------
  /** 引用了自己的 WITH 子查询：先算初始分支，再拿每一轮的结果去算下一轮，直到不再产生新行。 */
  private recursive(name: string, c: Cte, ref: TableRef): { p: Planner; root: PlanNode } {
    const { q } = c, set = q.set, at = [ref.pos, ref.end] as const;
    if (!set || set.op !== 'UNION ALL' || !fromRefs(set.r, name)) throw new SqlError(`${name} 引用了自己，必须写成“初始查询 UNION ALL 递归查询”`, ...at, `例如 WITH ${name} (n) AS (SELECT 1 FROM dual UNION ALL SELECT n + 1 FROM ${name} WHERE n < 10) …，引用自己的放在 UNION ALL 后面。`, 'ORA-32040');
    if (fromRefs(set.l, name)) throw new SqlError(`${name} 的初始查询不能引用它自己`, set.l.pos, set.l.end, 'UNION ALL 前面负责给出第一批行，后面才能引用自己。', 'ORA-32043');
    if (fromRefs(set.r, name) > 1) throw new SqlError(`递归查询里只能引用一次 ${name}`, set.r.pos, set.r.end, '', 'ORA-32042');
    if (!c.cols) throw new SqlError(`递归的 WITH 子查询要写出列名`, ...at, `写成 WITH ${name} (列1, 列2) AS (…)。`, 'ORA-32039');
    if (q.orderBy.length || q.limit !== undefined || q.offset) throw new SqlError('递归的 WITH 子查询里不能排序或限制行数', q.pos, q.end, '挪到外层查询里。', 'ORA-32486');
    const { r } = set;
    let bad = r.distinct || r.groupBy.length > 0 || !!r.gsets || !!r.set;
    for (const i of r.items) walk(i.e, (x) => { if (isAgg(x)) bad = true; });
    if (bad) throw new SqlError('递归查询里不能用 DISTINCT、GROUP BY、聚合函数和集合运算', r.pos, r.end, '先让递归跑完，再到外层去汇总或去重。', 'ORA-32486');

    let ctes = c.ctes;
    for (const x of q.ctes ?? []) ctes = new Map([...ctes, [x.name, { q: x.q, cols: x.cols, ctes }]]);
    const p = new Planner(this.cat, this.opts, { ctes, ids: this.ids });
    const A = p.planSelect(set.l);
    const count = (n: PlanNode, e: SelectStmt) => { if (n.schema.length !== c.cols!.length) throw new SqlError(`${name} 声明了 ${c.cols!.length} 列，这个分支却有 ${n.schema.length} 列`, e.pos, e.end, '两个分支的列数都要和括号里的列名一致。', 'ORA-32038'); };
    count(A, set.l);
    const types = A.schema.map((s) => s.type), id = this.ids.n++;
    const colsOf = () => c.cols!.map((n, i): Expr => ({ k: 'col', table: '', name: n, type: types[i], pos: ref.pos, end: ref.end }));
    const step = (rows = Math.max(1, A.rows)) => {
      const p2 = new Planner(this.cat, this.opts, { ctes: new Map([...ctes, [name, { q, ctes, pump: { id, cols: colsOf(), rows } }]]), ids: this.ids });
      const root = p2.planSelect(r);
      count(root, r);
      return { p2, root };
    };
    let R = step();
    // 初始分支写的是 NULL 时，类型由递归分支决定
    if (types.some((x, i) => x === 'NULL' && R.root.schema[i].type !== 'NULL')) { types.forEach((x, i) => { if (x === 'NULL') types[i] = R.root.schema[i].type; }); R = step(); }
    R.root.schema.forEach((s, i) => { if (s.type !== types[i] && s.type !== 'NULL') throw new SqlError(`${name} 的 ${c.cols![i]} 列类型前后不一致：初始查询是 ${types[i]}，递归查询是 ${s.type}`, r.pos, r.end, '用 TO_CHAR、TO_NUMBER 或 CAST 转成同一种类型。', 'ORA-01790'); });
    // 递归往往越滚越大，只按初始的行数选连接方式会吃亏：取“第一轮的输入”和“第一轮的输出”的几何平均，重新规划一次
    const grown = R.root.rows;
    if (grown > Math.max(1, A.rows) * 2) R = step(Math.sqrt(Math.max(1, A.rows) * grown));
    p.adopt(R.p2);
    const cols = colsOf(), schema: Slot[] = cols.map((e, i) => ({ key: exprText(e), name: c.cols![i], type: types[i] }));
    const LOOPS = 5, rows = A.rows + grown * LOOPS, self = rows * COST.cpuRow;
    const n = this.node({
      op: 'RECURSIVE', label: 'UNION ALL (RECURSIVE WITH)', cn: '一轮轮递归', pump: id, rows, self, cost: A.cost + R.root.cost * LOOPS + self, startup: A.startup, schema,
      children: [{ ...A, label: 'SELECT', cn: '初始查询，只跑一次' }, { ...R.root, label: 'SELECT', cn: '递归查询，每轮一次' }],
      notes: ['每一轮只拿上一轮新得到的行往下算，某一轮没有产生新行就结束', `要跑几轮事先不知道，估算时一律按 ${LOOPS} 轮算，所以这里的行数常常估不准`],
    });
    this.trace.rewrites.push(`${name} 引用了自己，按递归执行：先跑初始查询，再反复跑递归查询`);
    return { p, root: this.node({ op: 'SELECT', label: 'SELECT', cn: '递归结果', children: [n], rows, cost: n.cost, startup: n.startup, schema, items: cols.map((e, i) => ({ e, name: c.cols![i] })) }) };
  }
  /** 递归分支里引用自己的地方：直接读上一轮的行。 */
  private pumpView(name: string, w: NonNullable<Cte['pump']>): PlanNode {
    const schema: Slot[] = w.cols.map((e) => ({ key: exprText(e), name: (e as Expr & { k: 'col' }).name, type: e.type! }));
    const n = this.node({ op: 'PUMP', label: 'RECURSIVE WITH PUMP', cn: '取上一轮的行', obj: name, pump: w.id, rows: w.rows, schema });
    return this.node({ op: 'SELECT', label: 'SELECT', cn: name, children: [n], rows: w.rows, schema, items: w.cols.map((e, i) => ({ e, name: schema[i].name })) });
  }

  // ---------- 准备 ----------
  private setup(from: TableRef[]): Scope {
    if (from.length > 7) throw new SqlError('一条语句最多连接 7 张表', from[7].pos, from[7].end);
    const seen = new Set<string>();
    const scope: Scope = [];
    from.forEach((ref, i) => {
      if (seen.has(ref.alias)) throw new SqlError(`别名 ${ref.alias} 重复`, ref.pos, ref.end, '同一张表出现两次时，要给它们起不同的别名。', 'ORA-00918');
      seen.add(ref.alias);
      const cte = ref.sub ? undefined : this.ctes.get(ref.name);
      if (ref.sub || cte) {
        // 引用自己才算递归；但 WITH emp AS (SELECT … FROM emp) 指的是同名的表
        const self = !!cte && !cte.pump && fromRefs(cte.q, ref.name) > 0 && (!this.cat.tables.has(ref.name) || (!!cte.cols && cte.q.set?.op === 'UNION ALL' && !fromRefs(cte.q.set.l, ref.name)));
        let p = new Planner(this.cat, this.opts, { ctes: cte?.ctes ?? this.ctes, ids: this.ids });
        let root: PlanNode;
        if (self) ({ p, root } = this.recursive(ref.name, cte, ref));
        else root = cte?.pump ? this.pumpView(ref.name, cte.pump) : p.planSelect(ref.sub ?? cte!.q);
        this.adopt(p);
        if (cte?.cols && !self) {
          if (cte.cols.length !== root.schema.length) throw new SqlError(`${ref.name} 声明了 ${cte.cols.length} 列，实际查询有 ${root.schema.length} 列`, ref.pos, ref.end, '', 'ORA-32038');
          root.schema = root.schema.map((s, k) => ({ ...s, name: cte.cols![k] }));
        }
        if (cte && !self && !cte.pump) this.trace.rewrites.push(`WITH 子查询 ${ref.name} 就地展开成内联视图`);
        scope.push({ alias: ref.alias, name: ref.name, columns: root.schema.map((s) => ({ name: s.name, type: s.type as 'NUMBER' })) });
        this.rels.push({ alias: ref.alias, table: null, view: p.viewOf(root), indexes: [], left: ref.join === 'left', dep: ref.join === 'left', on: [], needed: new Set(), bit: 1 << i, deps: 0 });
        return;
      }
      const t = this.cat.tables.get(ref.name) ?? null;
      if (t) this.cat.ensureStats(t);
      if (!t && ref.name !== 'DUAL') {
        const names = [...this.cat.tables.keys()];
        const s = names.find((n) => n.startsWith(ref.name) || ref.name.startsWith(n)) ?? names.sort()[0];
        throw new SqlError(`表 ${ref.name} 不存在`, ref.pos, ref.end, s ? `现有的表：${names.join('、')}。` : '当前没有任何表，可以在「数据字典」里重置示例数据。', 'ORA-00942');
      }
      scope.push({ alias: ref.alias, name: ref.name, columns: t ? t.columns : [{ name: 'DUMMY', type: 'VARCHAR2' }] });
      this.rels.push({ dep: ref.join === 'left', alias: ref.alias, table: t, indexes: [...this.cat.indexes.values()].filter((x) => x.table === ref.name), left: ref.join === 'left', on: [], needed: new Set(), bit: 1 << i, deps: 0 });
    });
    from.forEach((ref, i) => {
      const rel = this.rels[i];
      if (ref.join === 'right' || ref.join === 'full') { rel.outer = ref.join; rel.dep = true; }
      rel.nullable = rel.left || ref.join === 'full' || from.slice(i + 1).some((f) => f.join === 'right' || f.join === 'full');
      const same = ref.natural ? scope[i].columns.filter((c) => scope.slice(0, i).some((l) => l.columns.some((x) => x.name === c.name))).map((c) => ({ name: c.name, pos: ref.pos, end: ref.end })) : undefined;
      if (same) this.trace.rewrites.push(same.length ? `NATURAL JOIN ${ref.name} 按同名的列 ${same.map((c) => c.name).join('、')} 连接` : `NATURAL JOIN ${ref.name}：两边没有同名的列，成了笛卡尔积`);
      const using = same ?? ref.using;
      if (using) { rel.on = this.using(using, ref.join, scope.slice(0, i), scope[i]); return; }
      if (!ref.on) return;
      // ON 里只能看到它左边（含自己）的表
      const b = bind(ref.on, scope.slice(0, i + 1), { outer: this.up?.outer, merged: this.merged });
      if (b.type !== 'BOOL') throw new SqlError('ON 后面要跟条件', b.pos, b.end, '例如 ON a.id = b.a_id。', 'ORA-00920');
      walk(b, (x) => { if (isAgg(x)) throw new SqlError('ON 里不能使用聚合函数', x.pos, x.end, '', 'ORA-00934'); });
      this.rels[i].on = conjuncts(b);
    });
    return scope;
  }

  /** JOIN … USING (c)：等价于 左.c = 右.c，并且合并成一列，不带表名引用也不会有歧义。 */
  private using(cols: NonNullable<TableRef['using']>, join: TableRef['join'], left: Scope, right: Scope[number]): Expr[] {
    const both = [...left, right];
    return cols.map(({ name, pos, end }) => {
      const at = { pos, end };
      const l = bind({ k: 'col', name, ...at }, left, { merged: this.merged }), r = bind({ k: 'col', table: right.alias, name, ...at }, [right]);
      if (l.k === 'col') this.folded.add(`${l.table}.${name}`);
      this.folded.add(`${right.alias}.${name}`);
      this.merged.set(name, join === 'right' ? r : join === 'full' ? bind({ k: 'fn', name: 'NVL', args: [l, r], ...at }, both) : l);
      return bind({ k: 'bin', op: '=', l, r, ...at }, both);
    });
  }

  /** Oracle 旧式外连接 a.id = b.id(+)：带 (+) 的那张表可以补 NULL，等价于对它做 LEFT JOIN。返回剩下的普通条件。 */
  private oldOuter(where: Expr[], scope: Scope, from: TableRef[]): Expr[] {
    if (this.rels.length === 1) return where; // 只有一张表，没有可以补 NULL 的对象
    const names = new Set<string>();
    const rest = where.filter((w) => {
      let used = false;
      walk(w, (x) => { if (x.k === 'col' && x.plus) used = true; });
      if (!used) return true;
      const fail = (m: string, hint: string, code: string) => { throw new SqlError(m, w.pos, w.end, hint, code); };
      if (from.some((f) => f.join !== 'first' && f.join !== 'cross')) fail('(+) 不能和 JOIN … ON 混用', '统一写成 LEFT JOIN。', 'ORA-25156');
      if (w.k === 'bin' && w.op === 'OR') fail('带 (+) 的条件里不能用 OR', '改写成 LEFT JOIN … ON (… OR …)。', 'ORA-01719');
      const b = bind(w, scope, { ...this.env, plus: true, sub: undefined });
      if (b.type !== 'BOOL') fail('WHERE 后面要跟条件', '', 'ORA-00920');
      const to = new Set<string>();
      walk(b, (x) => { if (x.k === 'col' && x.plus && x.table) to.add(x.table); });
      if (to.size > 1) fail('一个条件里只能有一张表带 (+)', '想让两侧都保留，请用 FULL JOIN。', 'ORA-01468');
      const r = this.rels.find((x) => to.has(x.alias));
      if (!r) return true;
      r.left = r.dep = r.nullable = true;
      r.on.push(b);
      names.add(r.alias);
      return false;
    });
    if (names.size) this.trace.rewrites.push(`旧式外连接：带 (+) 的 ${[...names].join('、')} 按 LEFT JOIN 处理`);
    return rest;
  }

  private collectNeeded(exprs: Expr[]) {
    for (const e of exprs) walk(e, (x) => { if (x.k === 'col' && x.table && !x.outer) this.rels.find((r) => r.alias === x.table || PRIOR + r.alias === x.table)?.needed.add(x.name); });
  }

  /** WHERE ROWNUM <= n 不是普通条件，它在取数过程中截断，且发生在排序之前。 */
  private splitRownum(w: Expr | undefined): { where: Expr[]; rownum?: number } {
    let rownum: number | undefined;
    const where = conjuncts(w).filter((p) => {
      const isRn = (e: Expr) => e.k === 'col' && !e.table && e.name === 'ROWNUM';
      if (p.k !== 'bin' || !(isRn(p.l) || isRn(p.r))) return true;
      const [op, lit] = isRn(p.l) ? [p.op, p.r] : [FLIP[p.op] ?? p.op, p.l];
      if (lit.k !== 'lit' || typeof lit.v !== 'number') throw new SqlError('ROWNUM 只能和数字常量比较', p.pos, p.end);
      let n: number;
      if (op === '<=') n = Math.floor(lit.v);
      else if (op === '<') n = Math.ceil(lit.v) - 1;
      else if (op === '=' && lit.v === 1) n = 1;
      else throw new SqlError(`ROWNUM ${op} ${lit.v} 永远查不到数据`, p.pos, p.end, 'ROWNUM 是边取边编号的：第一行不满足就被丢弃，下一行仍然编为 1。分页请用 OFFSET … FETCH。');
      rownum = Math.max(0, Math.min(rownum ?? Infinity, n));
      return false;
    });
    return { where, rownum };
  }

  // ---------- 选择率 ----------
  private colStats(alias: string, col: string): { s?: ColStats; rows: number } {
    // 层次查询里，上级和本行来自同一张表
    const rel = this.rels.find((r) => r.alias === alias || PRIOR + r.alias === alias);
    if (rel?.view) return { s: rel.view.stats[col], rows: Math.max(1, rel.view.root.rows) };
    const t = rel?.table;
    return { s: t?.stats?.cols[col], rows: Math.max(1, t?.stats?.rows ?? 1) };
  }

  /** 函数索引顺带提供了表达式的统计信息：没有它时，被函数包住的列只能瞎猜。 */
  private exprStats(e: Expr) {
    const [alias, more] = tablesOf(e);
    const rel = !more && alias ? this.rels.find((r) => r.alias === alias) : undefined;
    const key = rel?.indexes.some((ix) => ix.exprs) ? exprKey(e, alias, rel.indexes) : undefined;
    const s = key && rel!.indexes.map((ix) => ix.stats.exprs?.[key]).find(Boolean);
    return s ? { s, rows: Math.max(1, rel!.table!.stats!.rows), name: key } : null;
  }

  /** 估算条件的选择率，并说明是怎么估出来的。 */
  selectivity(p: Expr): { sel: number; how: string } {
    const c = constValue(p) as unknown;
    if (isConst(p)) return c === true ? { sel: 1, how: '恒为真' } : { sel: 0, how: '恒为假' };
    const col = (e: Expr) => (e.k === 'col' && !e.outer ? { ...this.colStats(e.table!, e.name), name: exprText(e) } : this.exprStats(e));
    const notNull = (x: { s?: ColStats; rows: number }) => (x.s ? 1 - x.s.nulls / x.rows : 1);
    const eq = (x: { s?: ColStats; rows: number }, v: Value | undefined): { sel: number; how: string } => {
      if (!x.s) return { sel: 0.01, how: '没有统计信息，按 1% 猜测' };
      if (v !== undefined && v !== null && x.s.top) {
        const hit = x.s.top.find((t) => t[0] === v);
        if (hit) return { sel: hit[1] / x.rows, how: `直方图记录该值有 ${hit[1]} 行` };
        const covered = x.s.top.reduce((a, t) => a + t[1], 0);
        const rest = x.s.ndv - x.s.top.length;
        return rest > 0 ? { sel: Math.max(1, (x.rows - x.s.nulls - covered) / rest) / x.rows, how: '不在高频值里，按剩余值均摊' } : { sel: 0.5 / x.rows, how: '直方图里没有这个值' };
      }
      if (v !== undefined && v !== null && x.s.min !== null && (cmpValue(v, x.s.min) < 0 || cmpValue(v, x.s.max) > 0)) return { sel: 0.5 / x.rows, how: '超出统计的最小/最大值' };
      return { sel: notNull(x) / Math.max(1, x.s.ndv), how: `1 / 不同值个数 ${x.s.ndv}` };
    };
    const range = (x: { s?: ColStats; rows: number }, lo: Value | undefined, hi: Value | undefined): { sel: number; how: string } => {
      const s = x.s;
      if (!s) return { sel: 0.05, how: '没有统计信息，按 5% 猜测' };
      const frac = (v: Value): number | null => {
        if (s.quantiles) {
          const q = s.quantiles;
          let i = 0;
          while (i < q.length && cmpValue(q[i], v) < 0) i++;
          if (i === 0) return 0;
          if (i === q.length) return 1;
          const a = toNum(q[i - 1]), b = toNum(q[i]), m = toNum(v);
          return (i - 1 + (a !== null && b !== null && m !== null && b > a ? (m - a) / (b - a) : 0.5)) / (q.length - 1);
        }
        const a = toNum(s.min), b = toNum(s.max), m = toNum(v);
        if (a === null || b === null || m === null) return null;
        return b === a ? (m >= a ? 1 : 0) : clamp((m - a) / (b - a));
      };
      const f1 = lo === undefined ? 0 : frac(lo), f2 = hi === undefined ? 1 : frac(hi);
      if (f1 === null || f2 === null) return { sel: 0.05, how: '字符串范围，按 5% 猜测' };
      return { sel: Math.max(1 / x.rows, clamp(f2 - f1)) * notNull(x), how: s.quantiles ? '按等高直方图插值' : '按最小/最大值线性插值' };
    };
    switch (p.k) {
      case 'bin': {
        if (p.op === 'AND') { const a = this.selectivity(p.l), b = this.selectivity(p.r); return { sel: a.sel * b.sel, how: '两侧选择率相乘' }; }
        if (p.op === 'OR') { const a = this.selectivity(p.l).sel, b = this.selectivity(p.r).sel; return { sel: a + b - a * b, how: 'a + b − ab' }; }
        const l = col(p.l), r = col(p.r);
        if (l && r) {
          if (p.op === '=') return { sel: 1 / Math.max(1, l.s?.ndv ?? 1, r.s?.ndv ?? 1), how: '1 / 两侧不同值个数的较大者' };
          return { sel: p.op === '<>' ? 0.95 : 0.05, how: '列与列比较，按固定比例猜测' };
        }
        const x = l ?? r;
        const o = l ? p.r : p.l;
        if (!x) return { sel: p.op === '=' ? 0.01 : p.op === '<>' ? 0.95 : 0.05, how: `列被表达式包住，按 ${p.op === '=' ? 1 : p.op === '<>' ? 95 : 5}% 猜测` };
        const v = constValue(o);
        if (p.op === '=') return eq(x, v);
        if (p.op === '<>') return { sel: clamp(notNull(x) - eq(x, v).sel), how: '1 − 等值选择率' };
        if (v === undefined || v === null) return { sel: 0.05, how: '比较值未知，按 5% 猜测' };
        const op = l ? p.op : FLIP[p.op];
        return op[0] === '<' ? range(x, undefined, v) : range(x, v, undefined);
      }
      case 'un': { const a = this.selectivity(p.e); return { sel: clamp(1 - a.sel), how: '1 − 内部条件' }; }
      case 'in': {
        const x = col(p.e);
        const s = clamp(p.list.reduce((a, e) => a + (x ? eq(x, constValue(e)).sel : 0.01), 0));
        return { sel: p.not ? 1 - s : s, how: `${p.list.length} 个等值选择率之和` };
      }
      case 'between': {
        const x = col(p.e), a = constValue(p.lo), b = constValue(p.hi);
        const r = x && a != null && b != null ? range(x, a, b) : { sel: 0.05, how: '按 5% 猜测' };
        return p.not ? { sel: clamp(1 - r.sel), how: '1 − 范围选择率' } : r;
      }
      case 'like': return { sel: p.not ? 0.95 : 0.05, how: 'LIKE 按 5% 猜测' };
      case 'isnull': { const x = col(p.e); const f = x?.s ? x.s.nulls / x.rows : 0.05; return { sel: p.not ? 1 - f : f, how: x?.s ? `统计到 ${x.s.nulls} 个 NULL` : '按 5% 猜测' }; }
      case 'sub': return { sel: p.kind === 'exists' ? 0.5 : 0.2, how: '子查询结果未知，按固定比例猜测' };
      default: return { sel: 0.05, how: '按 5% 猜测' };
    }
  }
  private selAll(ps: Expr[]) { return ps.reduce((a, p) => a * this.selectivity(p).sel, 1); }

  // ---------- 提示 ----------
  private hint(name: string, alias: string): Hint | undefined {
    const h = this.hints.find((x) => x.name === name && (x.args[0] === alias || (name !== 'INDEX' && x.args.includes(alias))));
    return h;
  }

  // ---------- 单表访问路径 ----------
  private scanSchema(r: Rel, cols: { name: string; type: Slot['type'] }[]): Slot[] {
    return [...cols.map((c) => ({ key: `${r.alias}.${c.name}`, name: c.name, type: c.type })), { key: `${r.alias}.${RID}`, name: RID, type: 'NUMBER' as const }];
  }
  /** total 次读取落在 distinct 个块上：缓冲池装得下时，重复的读取按命中计价。 */
  private pageCost(total: number, distinct: number): number {
    if (distinct > this.cat.poolSize * 0.8) return total * COST.randRead;
    const first = Math.min(total, distinct);
    return first * COST.randRead + (total - first) * COST.cached;
  }

  /**
   * 生成某张表的所有可行访问路径。
   * preds：此刻可用的条件，可以引用 avail 里的外层表（用于嵌套循环的参数化索引查找）。
   */
  private paths(r: Rel, preds: Expr[], loops = 1): Path[] {
    if (r.view) {
      const { root } = r.view;
      const local = preds.filter((p) => [...tablesOf(p)].every((a) => a === r.alias));
      const self = loops * root.rows * COST.cpuRow;
      return [Object.assign(this.node({
        op: 'VIEW', label: 'VIEW', cn: '内联视图', obj: r.alias, alias: r.alias, children: root.children, subs: root.subs, items: root.items, rows: root.rows * this.selAll(local), cost: root.cost * loops + self, self, startup: root.startup,
        schema: root.schema.map((s) => ({ key: `${r.alias}.${s.name}`, name: s.name, type: s.type })), filters: local, notes: ['先把里面的查询算出来，再当成一张表使用'],
      }), { rest: preds.filter((p) => !local.includes(p)) })];
    }
    if (!r.table) return [Object.assign(this.node({ op: 'DUAL', label: 'FAST DUAL', cn: '虚拟单行表', alias: r.alias, obj: 'DUAL', schema: this.scanSchema(r, [{ name: 'DUMMY', type: 'VARCHAR2' }]), filters: preds.filter((p) => tablesOf(p).size <= 1) }), { rest: preds.filter((p) => tablesOf(p).size > 1) })];
    const t = r.table, st = t.stats!;
    const local = preds.filter((p) => [...tablesOf(p)].every((a) => a === r.alias));
    const joinp = preds.filter((p) => !local.includes(p));
    const baseRows = st.rows * this.selAll(local);
    const out: Path[] = [];

    // 全表扫描
    {
      const fitsPool = st.blocks <= this.cat.poolSize * 0.8;
      const io = st.blocks * COST.seqRead + Math.max(0, loops - 1) * st.blocks * (fitsPool ? COST.cached : COST.seqRead);
      const cost = io + loops * st.rows * COST.cpuRow;
      out.push(Object.assign(this.node({
        op: 'TABLE_FULL', label: 'TABLE ACCESS FULL', cn: '全表扫描', obj: t.name, alias: r.alias, rows: baseRows, cost, self: cost, startup: 0,
        schema: this.scanSchema(r, t.columns), filters: local, notes: [`共 ${st.blocks} 块，用多块读从头读到尾`],
      }), { rest: joinp }));
    }

    if (!this.opts.noIndex && !this.hint('NO_INDEX', r.alias)) {
      const sargs = preds.map((p) => sargable(p, r.alias, r.indexes)).filter((s): s is Sarg => !!s);
      for (const ix of r.indexes) for (const desc of [false, true]) {
        const p = this.indexPath(r, ix, sargs, local, joinp, baseRows, loops, desc);
        if (p) out.push(p);
      }
    }
    // 提示：能满足就只留下被点名的路径
    const full = this.hint('FULL', r.alias), idx = this.hint('INDEX', r.alias);
    const keep = full ? out.filter((p) => p.op === 'TABLE_FULL') : idx ? out.filter((p) => p.op !== 'TABLE_FULL' && (idx.args.length < 2 || idx.args.slice(1).includes(this.indexNameOf(p)!))) : null;
    if (keep?.length) { this.usedHints.add((full ?? idx)!); return keep; }
    return out;
  }
  private indexNameOf(p: PlanNode): string | undefined { return p.op === 'INDEX_SCAN' ? p.obj : p.op === 'TABLE_ROWID' ? p.children[0].obj : undefined; }

  private indexPath(r: Rel, ix: Index, sargs: Sarg[], local: Expr[], joinp: Expr[], baseRows: number, loops: number, desc: boolean): Path | null {
    const t = r.table!, st = t.stats!, is = ix.stats;
    const scan: IndexScan = { kind: 'range', eq: [], desc, covering: false };
    const used: Sarg[] = [];
    let i = 0;
    for (; i < ix.columns.length; i++) {
      const s = sargs.find((x) => x.col === ix.columns[i] && x.op === '=');
      if (!s) break;
      scan.eq.push(s.vals[0]);
      used.push(s);
    }
    if (i < ix.columns.length) {
      const cs = sargs.filter((x) => x.col === ix.columns[i]);
      const inl = cs.find((x) => x.op === 'in');
      if (inl) { scan.kind = 'inlist'; scan.inList = inl.vals; used.push(inl); }
      else for (const s of cs) {
        const lo = s.op === '>' || s.op === '>=' || s.op === 'between' || s.op === 'like', hi = s.op[0] === '<' || s.op === 'between' || s.op === 'like';
        if (s.op === 'like') {
          if (scan.low || scan.high) continue;
          const m = likePrefix(String(constValue(s.vals[0])), s.pred.k === 'like' ? s.pred.esc : undefined);
          const lit = (v: string): Expr => ({ k: 'lit', v, type: 'VARCHAR2', pos: 0, end: 0 });
          scan.low = { e: lit(m), inc: true };
          scan.high = { e: lit(m + '￿'), inc: true };
          used.push(s);
          continue;
        }
        if ((lo && scan.low) || (hi && scan.high)) continue;
        if (lo) scan.low = { e: s.vals[0], inc: s.op !== '>' };
        if (hi) scan.high = { e: s.vals[s.vals.length - 1], inc: s.op !== '<' };
        used.push(s);
      }
    }
    // 函数索引的槽位以表达式文本为键：上层遇到同样的表达式会直接取值，不再重算
    const keyText = (i: number) => (ix.exprs?.[i] ? exprText(mapExpr(ix.exprs[i], (x) => (x.k === 'col' ? { ...x, table: r.alias } : x))) : `${r.alias}.${ix.columns[i]}`);
    const sch: Slot[] = [...ix.columns.map((n, i) => ({ key: keyText(i), name: n, type: ix.exprs?.[i]?.type ?? t.columns.find((c) => c.name === n)!.type })), { key: `${r.alias}.${RID}`, name: RID, type: 'NUMBER' }];
    scan.covering = [...r.needed].every((c) => ix.columns.includes(c));
    // 索引键的顺序：等值列恒定，可以在比较 ORDER BY 时跳过
    const constCols = scan.eq.map((_, k) => keyText(k));
    const order = ix.columns.map((_, k) => keyText(k) + (desc ? ' DESC' : ''));
    const helps = loops === 1 && this.orderSatisfied(this.wantOrder, order, constCols);
    if (desc && !helps) return null; // 反向扫描只在能省掉排序时才有意义
    if (!used.length) {
      // 没有可用的边界：只能从头到尾走一遍索引，且必须保证不漏行
      const complete = ix.columns.some((c, k) => !ix.exprs?.[k] && (t.columns.find((x) => x.name === c)!.notNull || local.some((p) => rejectsNull(p, r.alias, c))));
      if (!complete || !(scan.covering || helps)) return null;
      scan.kind = 'full';
    } else if (scan.eq.length === ix.columns.length && ix.unique) scan.kind = 'unique';

    const consumed = new Set(used.filter((u) => u.op !== 'like').map((u) => u.pred));
    const idxCols = new Set(ix.columns);
    const slots = new Set(sch.map((s) => s.key));
    const onlyIdx = (p: Expr): boolean => slots.has(exprText(p)) || (p.k === 'col' ? !!p.outer || p.table !== r.alias || idxCols.has(p.name) : kids(p).every(onlyIdx));
    const idxFilters = local.filter((p) => !consumed.has(p) && onlyIdx(p));
    const tabFilters = local.filter((p) => !consumed.has(p) && !onlyIdx(p));
    const rest = joinp.filter((p) => !consumed.has(p));

    const selA = this.selAll(used.map((u) => u.pred));
    const matched = scan.kind === 'unique' ? Math.min(1, is.entries * selA) : is.entries * selA;
    const fetched = matched * this.selAll(idxFilters.filter((p) => !used.some((u) => u.pred === p)));
    const rowsOut = scan.kind === 'unique' ? Math.min(1, baseRows * this.selAll(joinp.filter((p) => consumed.has(p)))) : baseRows * this.selAll(joinp.filter((p) => consumed.has(p)));
    const probes = scan.kind === 'inlist' ? scan.inList!.length : 1;
    const inner = Math.max(1, ix.tree.nodes.size - is.leafBlocks);
    const ioIdx = this.pageCost(loops * probes * (is.height - 1), inner) + this.pageCost(loops * Math.max(probes, is.leafBlocks * selA), is.leafBlocks);
    const costIdx = ioIdx + loops * matched * COST.cpuRow;
    const leading = used.map((u) => u.pred);
    const kindCn = { unique: '唯一扫描', range: '范围扫描', full: '全扫描', inlist: 'IN 列表扫描' }[scan.kind];
    const scanNode = this.node({
      op: 'INDEX_SCAN', label: { unique: 'INDEX UNIQUE SCAN', range: 'INDEX RANGE SCAN', full: 'INDEX FULL SCAN', inlist: 'INLIST ITERATOR' }[scan.kind] + (desc ? ' DESCENDING' : ''),
      cn: '索引' + (scan.kind === 'inlist' ? ' ' : '') + kindCn + (desc ? '（反向）' : ''), obj: ix.name, alias: r.alias, rows: fetched, cost: costIdx, self: costIdx, startup: Math.min(costIdx, is.height),
      schema: sch, access: leading, filters: idxFilters, scan, order, consts: constCols,
      notes: [`树高 ${is.height}，叶子 ${is.leafBlocks} 块`, ...(scan.covering ? ['覆盖索引：需要的列都在索引里，不必回表'] : [])],
    });
    if (scan.covering) return Object.assign(scanNode, { rest });
    const perRow = is.entries ? is.clustering / is.entries : 1;
    const visits = Math.max(fetched * perRow, Math.min(1, fetched));
    const costTab = this.pageCost(loops * visits, st.blocks) + loops * fetched * COST.cpuRow;
    return Object.assign(this.node({
      op: 'TABLE_ROWID', label: 'TABLE ACCESS BY INDEX ROWID', cn: '按 ROWID 回表', obj: t.name, alias: r.alias, children: [scanNode], rows: rowsOut,
      cost: costIdx + costTab, self: costTab, startup: scanNode.startup, schema: this.scanSchema(r, t.columns), filters: tabFilters, order, consts: constCols,
      notes: [`聚簇因子 ${is.clustering}（表 ${st.blocks} 块 / ${st.rows} 行），预计回表 ${num(visits)} 块/次`],
    }), { rest });
  }

  private orderSatisfied(want: string[], have: string[] | undefined, consts: string[] = []): boolean {
    if (!want.length || !have) return false;
    const h = have.filter((k) => !consts.includes(k.replace(/ DESC$/, '')));
    let i = 0;
    for (const w of want) {
      if (consts.includes(w.replace(/ DESC$/, ''))) continue;
      if (h[i] !== w) return false;
      i++;
    }
    return true;
  }
  private ordered(n: PlanNode) { return this.orderSatisfied(this.wantOrder, n.order, n.consts); }

  /** 每个索引为什么没派上用场：教学价值最高的一段输出。 */
  private diagnose(r: Rel, preds: Expr[]): string[] {
    const out: string[] = [];
    for (const ix of r.indexes) {
      const lead = `${r.alias}.${ix.columns[0]}`;
      if (preds.some((p) => sargable(p, r.alias, r.indexes)?.col === ix.columns[0])) continue;
      const fx = ix.exprs?.[0];
      if (fx) {
        const near = preds.find((p) => { let hit = false; walk(fx, (x) => { if (x.k === 'col' && tablesOfCol(p, r.alias, x.name)) hit = true; }); return hit; });
        if (near) out.push(`${ix.name}：函数索引只认写法完全一致的表达式。索引里是 ${ix.columns[0]}，条件是 ${exprText(near)}`);
        continue;
      }
      const touch = preds.filter((p) => tablesOfCol(p, r.alias, ix.columns[0]));
      if (!touch.length) {
        const other = ix.columns.slice(1).find((c) => preds.some((p) => tablesOfCol(p, r.alias, c)));
        if (other) out.push(`${ix.name}(${ix.columns.join(', ')})：条件里只有 ${other}，缺少最左列 ${ix.columns[0]}，无法定位起点`);
        continue;
      }
      for (const p of touch) {
        const text = exprText(p);
        let why = '条件形式不支持定位';
        let wrapped: Expr | undefined;
        walk(p, (x) => { if (x.k === 'fn' && x.args.some((a) => exprText(a) === lead)) wrapped = x; });
        if (wrapped?.k === 'fn') why = wrapped.implicit ? `发生隐式转换 ${wrapped.name}(${ix.columns[0]})，索引里存的是原始字符串，对不上。请给常量加引号` : `列被 ${wrapped.name}() 包住，索引里存的是原值。请把运算挪到常量一侧，或改写成范围条件；实在改不了，可以建函数索引 CREATE INDEX … ON ${r.table!.name} (${bareText(wrapped)})`;
        else if (p.k === 'like') why = p.not ? 'NOT LIKE 要排除而不是定位' : '通配符在最前面，没有可用来定位的前缀';
        else if (p.k === 'isnull') why = p.not ? 'IS NOT NULL 几乎命中全部行' : '单列索引不收录 NULL，树里根本没有这些行';
        else if (p.k === 'bin' && p.op === '<>') why = '<> 要的是“除它以外的全部”，不是一段连续范围';
        else if ((p.k === 'in' || p.k === 'between') && p.not) why = 'NOT 条件不是一段连续范围';
        else if (p.k === 'bin' && p.op === 'OR') why = 'OR 的两侧不是同一段范围，可以考虑改写成 IN';
        else if (p.k === 'bin') why = '列参与了运算，请把运算挪到等号另一侧';
        out.push(`${ix.name}：条件 ${text} 用不上它。${why}`);
      }
    }
    return out;
  }

  // ---------- 连接枚举 ----------
  private maskOf(e: Expr): number { return [...tablesOf(e)].reduce((m, a) => m | (this.rels.find((r) => r.alias === a)?.bit ?? 0), 0); }
  /** 最后一个右连接或全连接的位置（只看前 end 张表）。它左边的表必须先连好，不能和外面的表交换次序。 */
  private barrier(end = this.rels.length): number { let k = end - 1; while (k >= 0 && !this.rels[k].outer) k--; return k; }

  /** 外连接消除：补出来的 NULL 行如果注定被丢弃，外连接就可以降级，优化器也就多了选择。 */
  private simplify(where: Expr[]) {
    const { rels } = this;
    const say = (r: Rel, p: Expr, dead: string, to: string) => this.trace.rewrites.push(`外连接消除：条件 ${exprText(p)} 会丢弃${dead}为 NULL 的行，${r.outer === 'full' ? 'FULL' : r.outer === 'right' ? 'RIGHT' : 'LEFT'} JOIN 等价于 ${to}`);
    for (let again = true; again;) {
      again = false;
      const b = this.barrier();
      // 在外连接之后才执行的内连接，它的 ON 和 WHERE 一样会过滤掉补 NULL 的行
      const top = [...where, ...rels.filter((r, i) => i > b && !r.dep).flatMap((r) => r.on)];
      rels.forEach((r, i) => {
        if (r.left) {
          const p = top.find((x) => rejectsNull(x, r.alias));
          if (p) { say(r, p, ` ${r.alias} `, 'INNER JOIN'); r.left = r.dep = false; again = true; }
        } else if (r.outer) {
          const lost = top.find((x) => rels.slice(0, i).some((l) => rejectsNull(x, l.alias)));
          const mine = r.outer === 'full' ? top.find((x) => rejectsNull(x, r.alias)) : undefined;
          if (!lost && !mine) return;
          say(r, (lost ?? mine)!, lost ? '左侧' : ` ${r.alias} `, lost && (mine || r.outer === 'right') ? 'INNER JOIN' : lost ? 'LEFT JOIN' : 'RIGHT JOIN');
          if (!lost) r.outer = 'right';
          else { r.left = r.dep = r.outer === 'full' && !mine; r.outer = undefined; }
          again = true;
        }
      });
    }
    const [a, r] = rels;
    if (r?.outer === 'right') {
      // 左边只有一张表时，对调就成了左连接，从此和别的左连接一样优化
      Object.assign(a, { left: true, dep: true, on: r.on });
      Object.assign(r, { outer: undefined, dep: false, on: [] });
      this.trace.rewrites.push(`右连接对调：${a.alias} RIGHT JOIN ${r.alias} 改写成 ${r.alias} LEFT JOIN ${a.alias}`);
    }
  }

  private enumerate(where: Expr[]): { plans: PlanNode[]; tail: Expr[] } {
    const rels = this.rels;
    this.simplify(where);
    // 内连接的 ON 与 WHERE 地位相同，放进同一个池子
    const hasSub = (e: Expr) => { let s = false; walk(e, (x) => { if (x.k === 'sub') s = true; }); return s; };
    const late = where.filter(hasSub); // 带子查询的条件最后再算，先让便宜的条件把行数减下来
    const b = this.barrier();
    const pool = [...where.filter((w) => !late.includes(w)), ...rels.filter((r, i) => !r.dep && i > b).flatMap((r) => r.on)];
    for (const r of rels) if (r.dep) r.deps = r.on.reduce((m, p) => m | this.maskOf(p), 0) & ~r.bit;
    const preds = pool.map((p) => ({ p, m: this.maskOf(p) }));
    const tail = [...preds.filter((x) => x.m === 0).map((x) => x.p), ...late];
    const pushable = (r: Rel, i: number) => (i > b && !r.dep) || (i === b && r.outer === 'right');
    if (rels.length > 1) {
      const pushed = preds.filter((x) => rels.some((r, i) => r.bit === x.m && pushable(r, i))).map((x) => exprText(x.p));
      if (pushed.length) this.trace.rewrites.push(`谓词下推：${pushed.join('；')} 提前到读表时过滤，减少参与连接的行数`);
    }
    // 每张表所在的区域：到它右边最近的右/全连接为止，条件只能在同一区域内下推
    const zone = (i: number) => { let k = i; while (k < rels.length && !rels[k].outer) k++; return k; };
    rels.forEach((r, i) => {
      if (!r.table) return;
      const own = i > b || pushable(r, i) ? preds : r.outer ? [] : rels.flatMap((q, k) => (!q.dep && k < b && zone(k) === zone(i) ? q.on.map((p) => ({ p, m: this.maskOf(p) })) : []));
      const local = r.dep && !r.outer ? r.on.filter((p) => this.maskOf(p) === r.bit) : own.filter((x) => x.m === r.bit).map((x) => x.p);
      this.describeRel(r, local, [...local, ...(r.dep ? r.on : own.filter((x) => x.m & r.bit).map((x) => x.p))]);
    });
    return { plans: this.block(rels, preds, b), tail };
  }

  /** 连好一段 FROM。b 是其中最后一个右/全连接：先把它和它左边的部分整体算出来，再以此为起点继续。 */
  private block(members: Rel[], preds: Pred[], b: number): PlanNode[] {
    if (b < 0) return this.search(members, preds);
    const r = this.rels[b], left = this.rels.slice(0, b), j = this.barrier(b);
    const inner = left.filter((x, i) => i > j && !x.dep).flatMap((x) => x.on).map((p) => ({ p, m: this.maskOf(p) }));
    const always = inner.filter((x) => !x.m).map((x) => x.p);
    const push = r.outer === 'right' ? preds.filter((x) => x.m === r.bit).map((x) => x.p) : [];
    const mask = (1 << (b + 1)) - 1;
    const after = preds.filter((x) => x.m && !(x.m & ~mask) && !push.includes(x.p)).map((x) => x.p);
    const seed = this.block(left, inner, j)
      .flatMap((L) => this.outerJoin(always.length ? this.filter(L, always, '过滤') : L, r, push))
      .map((n) => (after.length ? this.filter(n, after, '连接后过滤') : n));
    return this.search(members, preds, { mask, plans: seed });
  }

  /** 动态规划枚举连接次序。seed 是已经固定下来的一段。 */
  private search(rels: Rel[], preds: Pred[], seed?: { mask: number; plans: PlanNode[] }): PlanNode[] {
    const localOf = (r: Rel) => (r.dep ? r.on.filter((p) => this.maskOf(p) === r.bit) : preds.filter((x) => x.m === r.bit).map((x) => x.p));
    const best = new Map<number, PlanNode[]>();
    const keep = (m: number, ps: PlanNode[]) => {
      this.trace.considered += ps.length;
      ps.sort((a, b) => a.cost - b.cost);
      const top = ps.slice(0, MAX_KEEP);
      if (this.wantOrder.length) top.push(...ps.slice(MAX_KEEP).filter((p) => this.ordered(p)).slice(0, 3));
      best.set(m, top);
    };
    const lead = this.hints.find((h) => h.name === 'LEADING' && h.args.length);
    const leadBits = (lead?.args ?? []).map((a) => this.rels.find((r) => r.alias === a)?.bit).filter((b): b is number => !!b);
    const count = (m: number) => { let c = 0; for (; m; m &= m - 1) c++; return c; };
    const full = rels.reduce((m, r) => m | r.bit, 0);
    const byStep = (m: number, cands: Rel[]) => {
      const want = leadBits[count(m)];
      if (want !== undefined && leadBits.slice(0, count(m)).reduce((x, b) => x | b, 0) === m) {
        const h = cands.filter((r) => r.bit === want);
        if (h.length) { this.usedHints.add(lead!); return h; }
      }
      return cands;
    };

    if (seed) keep(seed.mask, seed.plans);
    else for (const r of byStep(0, rels.filter((r) => !r.dep))) keep(r.bit, this.paths(r, localOf(r)));
    for (let m = 1; m <= full; m++) {
      const lefts = best.get(m);
      if (!lefts) continue;
      const linked = (r: Rel) => (r.dep ? r.on.some((p) => this.maskOf(p) & m) : preds.some((x) => x.m & r.bit && x.m & m && !(x.m & ~(m | r.bit))));
      let cands = rels.filter((r) => !(r.bit & m) && (!r.dep || (r.deps & ~m) === 0));
      const hinted = byStep(m, cands);
      // 能连上就不做笛卡尔积
      cands = hinted !== cands ? hinted : cands.some(linked) ? cands.filter(linked) : cands;
      for (const r of cands) {
        const nm = m | r.bit;
        const fresh = preds.filter((x) => x.m && !(x.m & ~nm) && x.m & r.bit && x.m !== r.bit).map((x) => x.p);
        const joinPreds = r.dep ? r.on : [...localOf(r), ...fresh];
        const after = r.left ? preds.filter((x) => x.m & r.bit && !(x.m & ~nm)).map((x) => x.p) : [];
        const made: PlanNode[] = [];
        for (const L of lefts) for (const j of this.joins(L, r, joinPreds)) made.push(after.length ? this.filter(j, after, '连接后过滤') : j);
        keep(nm, [...(best.get(nm) ?? []), ...made]);
      }
    }
    return best.get(full) ?? [];
  }

  /** 右连接与全连接。ON 里的条件只决定“算不算匹配”，不能提前拿去过滤被保留的一侧。 */
  private outerJoin(L: PlanNode, r: Rel, push: Expr[]): PlanNode[] {
    const full = r.outer === 'full';
    const usable = (loops: number) => this.paths(r, push, loops).filter((p) => !p.scan?.desc && !p.children[0]?.scan?.desc).sort((a, b) => a.cost - b.cost)[0];
    const R = usable(1), outer = tablesOfSchema(L.schema);
    const match = L.rows * R.rows * this.selAll(r.on);
    const rows = Math.max(match, R.rows, full ? L.rows : 0);
    const equi = r.on.filter((p) => p.k === 'bin' && p.op === '=' && this.splitEqui(p, r.alias, outer));
    const useNl = this.hint('USE_NL', r.alias), useHash = this.hint('USE_HASH', r.alias);
    const force = !equi.length ? 'nl' : useHash ? 'hash' : useNl ? 'nl' : this.opts.join === 'nl' ? 'nl' : this.opts.join === 'hash' ? 'hash' : '';
    if (useHash && force === 'hash') this.usedHints.add(useHash);
    if (useNl && force === 'nl') this.usedHints.add(useNl);
    const cn = full ? '（全外）' : '（右外）';
    const out: PlanNode[] = [];
    if (force !== 'hash') {
      const loops = Math.max(1, L.rows) + 1, I = usable(loops), self = loops * I.rows * COST.cpuRow;
      out.push(this.node({
        op: 'NL_JOIN', label: `NESTED LOOPS ${full ? 'FULL' : 'RIGHT'} OUTER`, cn: '嵌套循环' + cn, children: [L, I], rows, preserved: full ? 'both' : 1, joined: 1,
        cost: L.cost + I.cost + self, self, startup: L.startup + I.startup, schema: [...L.schema, ...I.schema], filters: r.on,
        notes: ['记下内层哪些行匹配过；外层走完后再读一遍内层，把从没匹配过的行补 NULL 输出'],
      }));
    }
    if (force !== 'nl') {
      const pairs = equi.map((p) => this.splitEqui(p, r.alias, outer)!), kl = pairs.map((p) => p[0]), kr = pairs.map((p) => p[1]);
      for (const buildLeft of [true, false]) {
        const [B, P] = buildLeft ? [L, R] : [R, L];
        const self = B.rows * COST.hashRow + P.rows * COST.cpuRow + rows * COST.cpuRow;
        out.push(this.node({
          op: 'HASH_JOIN', label: `HASH JOIN ${full ? 'FULL' : buildLeft ? 'RIGHT' : ''} OUTER`.replace('  ', ' '), cn: '哈希连接' + cn, children: [B, P], rows, preserved: full ? 'both' : buildLeft ? 1 : 0, joined: buildLeft ? 1 : 0,
          cost: B.cost + P.cost + self, self, startup: B.cost + P.startup, schema: [...B.schema, ...P.schema], keys: buildLeft ? [kl, kr] : [kr, kl], access: equi, filters: r.on.filter((p) => !equi.includes(p)),
          notes: [full ? '探测时没找到匹配的行当场补 NULL；哈希表里始终没被碰过的行，最后再补 NULL 输出' : '右表的每一行都要保留，找不到匹配就给左侧补 NULL'],
        }));
      }
    }
    return out;
  }

  // ---------- 层次查询 ----------
  /** CONNECT BY：先找根，再拿着每一行去找直接下级，一层层往下。返回可选的计划；exprs 是上层要用到的全部表达式。 */
  private hierarchy(h: Hier, scope: Scope, exprs: Expr[]): PlanNode[] {
    const r = this.rels[0];
    const cond = (raw: Expr | undefined, name: string, hier: boolean) => {
      if (!raw) return [];
      const b = bind(raw, scope, { ...this.env, hier, sub: hier ? undefined : this.env.sub });
      if (b.type !== 'BOOL') throw new SqlError(`${name} 后面要跟条件`, b.pos, b.end, '例如 CONNECT BY PRIOR empno = mgr。', 'ORA-00920');
      walk(b, (x) => {
        if (isAgg(x) || isWindow(x)) throw new SqlError(`${name} 里不能使用聚合函数或窗口函数`, x.pos, x.end, '', 'ORA-00934');
        if ((x.k === 'fn' && HIER_FUNCS.has(x.name)) || (x.k === 'col' && !x.table && HIER_COLS.has(x.name) && x.name !== 'LEVEL')) throw new SqlError(`${name} 里不能使用 ${x.name}`, x.pos, x.end, '它要等整棵树展开后才有值，可以用在 SELECT、WHERE 和 ORDER BY 里。', 'ORA-30002');
      });
      return conjuncts(b);
    };
    const start = cond(h.start, 'START WITH', false), connect = cond(h.connect, 'CONNECT BY', true);
    const siblings = h.siblings.map((o) => ({ ...o, e: bind(o.e, scope, this.env) }));
    const has = (f: (x: Expr) => boolean) => connect.some((p) => { let y = false; walk(p, (x) => { if (f(x)) y = true; }); return y; });
    const check = has((x) => x.k === 'col' && !!x.table?.startsWith(PRIOR));
    if (!check && !has((x) => x.k === 'col' && !x.table)) throw new SqlError('CONNECT BY 里没有 PRIOR，每一行都会成为所有行的下级，永远展不完', h.connect.pos, h.connect.end, '在“上级”那一侧的列前面加 PRIOR，例如 CONNECT BY PRIOR empno = mgr。', 'ORA-01436');
    this.collectNeeded([...exprs, ...start, ...connect, ...siblings.map((s) => s.e)]);

    const mine = (p: Expr) => tablesOf(p).has(r.alias);
    const gates = connect.filter((p) => !mine(p)), child = connect.filter(mine);
    const late = start.filter((p) => { let s = false; walk(p, (x) => { if (x.k === 'sub') s = true; }); return s || !mine(p); });
    const local = start.filter((p) => !late.includes(p));
    if (r.table) this.describeRel(r, local, [...local, ...child]);
    const fwd = (ps: Path[]) => ps.filter((p) => !p.scan?.desc && !p.children[0]?.scan?.desc).sort((a, b) => a.cost - b.cost);
    const S0 = fwd(this.paths(r, local))[0];
    const S = late.length ? this.filter(S0, late, '过滤根') : S0;

    // 估算总行数：有 LEVEL 上限时逐层累乘，否则认为整张表最终都会挂到树上
    const total = r.table?.stats?.rows ?? r.view?.root.rows ?? 1;
    const fan = total * this.selAll(child.filter((p) => tablesOf(p).size === 1)) * this.selAll(child.filter((p) => tablesOf(p).size > 1));
    let depth = Infinity;
    for (const g of gates) if (g.k === 'bin' && g.l.k === 'col' && g.l.name === 'LEVEL' && !g.l.table && (g.op === '<=' || g.op === '<')) { const v = constValue(g.r); if (typeof v === 'number') depth = Math.min(depth, g.op === '<' ? Math.ceil(v) - 1 : Math.floor(v)); }
    const cap = check ? Math.max(1, total) : 1e6;
    let rows = S.rows;
    for (let i = 1, layer = S.rows; i < Math.min(depth, 1000) && rows < cap; i++) { layer *= child.length ? fan : total; if (layer < 0.01) break; rows += layer; }
    if (check && depth === Infinity) rows = Math.max(rows, total);
    rows = Math.min(rows, Math.max(cap, S.rows));

    const base: Slot[] = r.table ? [...r.table.columns.filter((c) => r.needed.has(c.name)).map((c) => ({ key: `${r.alias}.${c.name}`, name: c.name, type: c.type })), { key: `${r.alias}.${RID}`, name: RID, type: 'NUMBER' }] : S0.schema;
    const priors = new Map<string, Slot>(), funcs = new Map<string, Expr>();
    for (const e of exprs) walk(e, (x) => {
      if (x.k === 'col' && x.table?.startsWith(PRIOR)) priors.set(exprText(x), { key: exprText(x), name: 'PRIOR ' + x.name, type: x.type! });
      if (x.k === 'fn' && HIER_FUNCS.has(x.name)) funcs.set(exprText(x), x);
    });
    const schema: Slot[] = [...base, ...priors.values(), ...[...HIER_COLS].map((n) => ({ key: n, name: n, type: 'NUMBER' as const })), ...[...funcs].map(([key, x]) => ({ key, name: key, type: x.type! }))];
    return fwd(this.paths(r, child, Math.max(1, rows))).slice(0, 4).map((C) => {
      const self = rows * COST.cpuRow * 2;
      this.trace.considered++;
      return this.node({
        op: 'CONNECT_BY', label: `CONNECT BY ${h.start ? 'WITH' : 'WITHOUT'} FILTERING`, cn: '层次展开', children: [S, C], rows, cost: S.cost + C.cost + self, self, startup: S.startup + C.startup / Math.max(1, rows), schema, access: connect,
        hier: { base, priors: [...priors.keys()], funcs: [...funcs.values()], gates, rest: C.rest, siblings, nocycle: h.nocycle, check },
        notes: ['左边的子节点找根，只跑一次；右边的子节点对树上的每一行各跑一次，找它的直接下级', ...(h.start ? [] : ['没有写 START WITH，所以每一行都会当一次根']), ...(C.op === 'TABLE_FULL' && total > 20 ? ['每次找下级都要全表扫描。给“下级”那一侧的列建索引，读取次数会大幅下降'] : [])],
      });
    });
  }

  private joins(L: PlanNode, r: Rel, preds: Expr[]): PlanNode[] {
    const out: PlanNode[] = [];
    const local = preds.filter((p) => { const t = tablesOf(p); return t.size === 0 || (t.size === 1 && t.has(r.alias)); });
    const cross = preds.filter((p) => !local.includes(p));
    const inner = (r.table?.stats?.rows ?? r.view?.root.rows ?? 1) * this.selAll(local);
    let rows = L.rows * inner * this.selAll(cross);
    if (r.left) rows = Math.max(rows, L.rows);
    if (r.semi) { const f = Math.min(1, inner * this.selAll(cross)); rows = L.rows * (r.semi === 'semi' ? f : Math.max(0.05, 1 - f)); }
    const kind = r.semi === 'semi' ? ['SEMI', '（半连接）'] : r.semi ? [r.semi === 'na' ? 'ANTI NA' : 'ANTI', '（反连接）'] : r.left ? ['OUTER', '（左外）'] : null;
    const outerTables = tablesOfSchema(L.schema);
    const equi = cross.filter((p) => p.k === 'bin' && p.op === '=' && this.splitEqui(p, r.alias, outerTables));
    const useNl = this.hint('USE_NL', r.alias), useHash = this.hint('USE_HASH', r.alias);
    const useMerge = this.hint('USE_MERGE', r.alias), canMerge = equi.length > 0 && !r.semi && !r.left;
    const force = useHash && equi.length ? 'hash' : useMerge && canMerge ? 'merge' : useNl ? 'nl' : this.opts.join === 'merge' && canMerge ? 'merge' : this.opts.join === 'hash' && equi.length ? 'hash' : this.opts.join === 'nl' ? 'nl' : '';
    if (useHash && equi.length) this.usedHints.add(useHash);
    if (useNl && force === 'nl') this.usedHints.add(useNl);
    if (useMerge && force === 'merge') this.usedHints.add(useMerge);

    if (force !== 'hash' && force !== 'merge' && r.semi !== 'na') {
      const loops = Math.max(1, L.rows);
      const ps = this.paths(r, preds, loops).sort((a, b) => a.cost - b.cost);
      const pick = [ps.find((p) => p.op === 'INDEX_SCAN' || p.op === 'TABLE_ROWID'), ps.find((p) => p.op !== 'INDEX_SCAN' && p.op !== 'TABLE_ROWID')].filter((p): p is Path => !!p);
      for (const R of pick) {
        const self = loops * R.rows * COST.cpuRow;
        out.push(this.node({
          op: 'NL_JOIN', label: 'NESTED LOOPS' + (kind ? ' ' + kind[0] : ''), cn: '嵌套循环' + (kind?.[1] ?? ''), semi: r.semi, children: [L, R], rows, preserved: r.left ? 0 : undefined,
          cost: L.cost + R.cost + self, self, startup: L.startup + R.startup / loops, schema: r.semi ? L.schema : [...L.schema, ...R.schema], filters: R.rest, order: L.order, consts: L.consts,
          notes: [`外层预计 ${num(L.rows)} 行，每行驱动一次内层访问${r.semi ? '，找到第一个匹配就停' : ''}`],
        }));
      }
    }
    if (canMerge && force !== 'hash' && force !== 'nl') out.push(this.mergeJoin(L, r, local, cross, equi, outerTables, rows));
    if ((force === '' || force === 'hash' || r.semi === 'na') && equi.length) {
      const R = this.paths(r, local).filter((p) => !p.scan?.desc).sort((a, b) => a.cost - b.cost)[0];
      const kl: Expr[] = [], kr: Expr[] = [];
      for (const p of equi) { const [a, b] = this.splitEqui(p, r.alias, outerTables)!; kl.push(a); kr.push(b); }
      const rest = cross.filter((p) => !equi.includes(p));
      for (const buildLeft of [true, false]) {
        if (buildLeft && r.semi) continue; // 半连接只需知道“在不在”，固定用子查询一侧建表
        const [B, P] = buildLeft ? [L, R] : [R, L];
        const self = B.rows * COST.hashRow + P.rows * COST.cpuRow + rows * COST.cpuRow;
        out.push(this.node({
          op: 'HASH_JOIN', label: 'HASH JOIN' + (kind ? (buildLeft ? ' ' : ' RIGHT ') + kind[0] : ''), cn: '哈希连接' + (kind?.[1] ?? ''), semi: r.semi, children: [B, P], rows,
          preserved: r.left ? (buildLeft ? 0 : 1) : undefined, cost: B.cost + P.cost + self, self, startup: B.cost + P.startup, schema: r.semi ? L.schema : [...B.schema, ...P.schema],
          keys: buildLeft ? [kl, kr] : [kr, kl], access: equi, filters: rest, notes: [`用${r.semi ? '子查询' : '较小的'}一侧（约 ${num(B.rows)} 行）建哈希表，另一侧逐行探测`],
        }));
      }
    }
    return out;
  }
  /** 排序合并连接：两边都按连接键排好序，再像拉拉链一样合并。某一边本来就有序时，那边的排序可以省掉。 */
  private mergeJoin(L: PlanNode, r: Rel, local: Expr[], cross: Expr[], equi: Expr[], outerTables: Set<string>, rows: number): PlanNode {
    const pairs = equi.map((p) => this.splitEqui(p, r.alias, outerTables)!);
    const side = (n: PlanNode, ks: Expr[]): PlanNode => {
      if (this.orderSatisfied(ks.map(exprText), n.order, n.consts)) return n;
      const s = this.sorter(n, ks.map((e) => ({ e, desc: false, nullsFirst: false })), undefined, false);
      return { ...s, label: 'SORT JOIN', cn: '按连接键排序', order: ks.map(exprText), consts: n.consts };
    };
    const kl = pairs.map((p) => p[0]), kr = pairs.map((p) => p[1]);
    // 让访问路径把「按连接键有序」也当成一个优点来考虑
    const save = this.wantOrder;
    this.wantOrder = kr.map(exprText);
    const R = this.paths(r, local).map((p) => side(p, kr)).sort((a, b) => a.cost - b.cost)[0];
    this.wantOrder = save;
    const A = side(L, kl);
    const self = (A.rows + R.rows + rows) * COST.cpuRow;
    const sorted = [A, R].filter((x) => x.label === 'SORT JOIN').length;
    return this.node({
      op: 'MERGE_JOIN', label: 'MERGE JOIN', cn: '排序合并连接', children: [A, R], rows, cost: A.cost + R.cost + self, self, startup: A.startup + R.startup, schema: [...A.schema, ...R.schema],
      keys: [kl, kr], access: equi, filters: cross.filter((p) => !equi.includes(p)), order: A.order, consts: A.consts,
      notes: ['两边同时往前走，谁的键小谁前进，相等就输出', sorted === 2 ? '两边都要先排序，行数多时不如哈希连接' : sorted ? '有一边借索引顺序省掉了排序' : '两边都借索引顺序省掉了排序，这是它最划算的时候'],
    });
  }
  private splitEqui(p: Expr, alias: string, outer: Set<string>): [Expr, Expr] | null {
    if (p.k !== 'bin') return null;
    const a = tablesOf(p.l), b = tablesOf(p.r);
    const isIn = (s: Set<string>) => s.size === 1 && s.has(alias), isOut = (s: Set<string>) => s.size > 0 && [...s].every((x) => outer.has(x));
    return isOut(a) && isIn(b) ? [p.l, p.r] : isIn(a) && isOut(b) ? [p.r, p.l] : null;
  }

  // ---------- 后续算子 ----------
  private filter(c: PlanNode, preds: Expr[], cn: string): PlanNode {
    preds.forEach((p) => compile(p, c.schema));
    const self = c.rows * COST.cpuRow;
    const sel = preds.reduce((a, p) => { let agg = false; walk(p, (x) => { if (isAgg(x)) agg = true; }); return a * (agg ? 0.3 : this.selectivity(p).sel); }, 1);
    return this.attach(this.node({ op: 'FILTER', label: 'FILTER', cn, children: [c], rows: c.rows * sel, cost: c.cost + self, self, startup: c.startup, schema: c.schema, filters: preds, order: c.order, consts: c.consts }), preds, c);
  }
  private stopkey(c: PlanNode, limit: number, offset: number, label: string, cn: string, numbered = false): PlanNode {
    const need = limit + offset;
    const rows = Math.max(0, Math.min(limit, c.rows - offset));
    // 流水线算子可以提前收工：只付出按比例的那部分代价
    const f = c.rows > 0 ? Math.min(1, need / c.rows) : 1;
    const cost = c.startup + Math.max(0, c.cost - c.startup) * f;
    return this.node({ op: 'STOPKEY', label, cn, children: [c], rows, cost, self: cost - c.cost, startup: c.startup, schema: numbered ? [...c.schema, { key: 'ROWNUM', name: 'ROWNUM', type: 'NUMBER' }] : c.schema, numbered: numbered || undefined, limit, offset, order: c.order, consts: c.consts, notes: numbered && limit === Infinity ? ['ROWNUM 在这里编号：先于分组和排序，所以排序之后它看上去是乱的'] : cost < c.cost - 0.01 ? ['取够行数就停，下层不必跑完'] : [] });
  }
  private topRows(c: PlanNode, q: SelectStmt, sort: SortKey[]): PlanNode {
    const n = this.stopkey(c, q.limit ?? Infinity, q.offset ?? 0, 'COUNT STOPKEY', '取前 N 行');
    return q.ties && sort.length ? { ...n, ties: sort, cn: '取前 N 行（含并列）', notes: [...n.notes, 'WITH TIES：取够之后继续往下看，排序键和最后一行相同的也输出'] } : n;
  }
  private aggregate(c: PlanNode, groups: Expr[], aggs: Expr[], gsets?: { kind: string; sets: number[][] }, grouping: Expr[] = []): PlanNode {
    const slot = (e: Expr): Slot => ({ key: exprText(e), name: exprText(e), type: e.type! });
    groups.forEach((g) => compile(g, c.schema));
    if (!groups.length && (gsets?.sets.length ?? 1) === 1) {
      const self = c.rows * COST.cpuRow;
      return this.attach(this.node({ op: 'SCALAR_AGG', label: 'SORT AGGREGATE', cn: '整体聚合', children: [c], rows: 1, cost: c.cost + self, self, startup: c.cost + self, schema: aggs.map(slot), groups, aggs }), aggs, c);
    }
    let n = 1;
    for (const g of groups) { const s = g.k === 'col' ? this.colStats(g.table!, g.name).s : undefined; n *= s ? s.ndv + (s.nulls ? 1 : 0) : Math.max(1, c.rows / 10); }
    const card = (g: Expr) => { const s = g.k === 'col' ? this.colStats(g.table!, g.name).s : undefined; return s ? s.ndv + (s.nulls ? 1 : 0) : Math.max(1, c.rows / 10); };
    const rows = gsets ? gsets.sets.reduce((a, s) => a + Math.max(1, Math.min(c.rows, s.reduce((x, i) => x * card(groups[i]), 1))), 0) : Math.max(Math.min(1, c.rows), Math.min(n, c.rows));
    const self = c.rows * COST.hashRow * (gsets?.sets.length ?? 1) + rows * COST.cpuRow;
    if (gsets) {
      const text = gsets.sets.map((s) => `(${s.map((i) => exprText(groups[i])).join(', ')})`);
      return this.attach(this.node({
        op: 'HASH_AGG', label: `HASH GROUP BY ${gsets.kind}`, cn: '多级分组', children: [c], rows, cost: c.cost + self, self, startup: c.cost + self, schema: [...groups, ...aggs, ...grouping].map(slot), groups, aggs, gsets: gsets.sets, grouping,
        notes: [`下层只读一遍，每一行同时累加到 ${gsets.sets.length} 种分组里：${text.slice(0, 8).join('、')}${text.length > 8 ? ' 等' : ''}`, '被汇总掉的列显示为 NULL；数据本身也有 NULL 时，用 GROUPING(列) 区分，小计行为 1'],
      }), [...groups, ...aggs], c);
    }
    return this.attach(this.node({ op: 'HASH_AGG', label: 'HASH GROUP BY', cn: '哈希分组', children: [c], rows, cost: c.cost + self, self, startup: c.cost + self, schema: [...groups, ...aggs, ...grouping].map(slot), groups, aggs, grouping: grouping.length ? grouping : undefined }), [...groups, ...aggs], c);
  }
  private window(c: PlanNode, windows: Expr[]): PlanNode {
    for (const w of windows) kids(w).forEach((k) => compile(k, c.schema));
    const n = Math.max(1, c.rows);
    const self = n * Math.log2(Math.max(2, n)) * COST.cpuRow * windows.length;
    return this.attach(this.node({
      op: 'WINDOW', label: 'WINDOW SORT', cn: '窗口计算', children: [c], rows: c.rows, cost: c.cost + self, self, startup: c.cost + self, windows,
      schema: [...c.schema, ...windows.map((w) => ({ key: exprText(w), name: exprText(w), type: w.type! }))], notes: ['行数不变，只给每行多算出几列。这是它和 GROUP BY 的根本区别'],
    }), windows.flatMap(kids), c);
  }
  private distinct(c: PlanNode, items: { e: Expr; name: string }[]): PlanNode {
    items.forEach((i) => compile(i.e, c.schema));
    const self = c.rows * COST.hashRow;
    let n = 1;
    for (const { e } of items) n *= e.k === 'col' ? this.colStats(e.table!, e.name).s?.ndv ?? 10 : 10;
    return this.attach(this.node({ op: 'DISTINCT', label: 'HASH UNIQUE', cn: '去重', children: [c], rows: Math.min(c.rows, n), cost: c.cost + self, self, startup: c.cost + self, schema: items.map((i) => ({ key: exprText(i.e), name: i.name, type: i.e.type! })), items }), items.map((i) => i.e), c);
  }
  private sorter(c: PlanNode, sort: SortKey[], topN: number | undefined, distinct: boolean): PlanNode {
    for (const s of sort) {
      try { compile(s.e, c.schema); } catch (e) {
        if (distinct) throw new SqlError('SELECT DISTINCT 时，ORDER BY 只能用 SELECT 列表里的表达式', s.e.pos, s.e.end, '', 'ORA-01791');
        throw e;
      }
    }
    const n = Math.max(1, c.rows);
    const self = n * Math.log2(Math.max(2, topN === undefined ? n : Math.min(n, topN + 1))) * COST.cpuRow;
    return this.attach(this.node({ op: 'SORT', label: topN === undefined ? 'SORT ORDER BY' : 'SORT ORDER BY STOPKEY', cn: topN === undefined ? '排序' : `排序（只保留前 ${topN}）`, children: [c], rows: topN === undefined ? c.rows : Math.min(topN, c.rows), cost: c.cost + self, self, startup: c.cost + self, schema: c.schema, sort, topN, notes: ['要等下层全部输出完才能吐出第一行'] }), sort.map((s) => s.e), c);
  }

  // ---------- 选优与解释 ----------
  private describeRel(r: Rel, local: Expr[], all: Expr[]) {
    const st = r.table!.stats!;
    const stale = r.table!.modified > Math.max(10, st.rows * 0.1);
    if (stale) this.trace.warnings.push(`${r.table!.name} 自上次收集统计信息后改动了 ${r.table!.modified} 行，估算可能失准。可执行 ANALYZE TABLE ${r.table!.name}`);
    const save = [this.nid, new Set(this.usedHints)] as const;
    const ps = this.paths(r, local).sort((a, b) => a.cost - b.cost);
    this.nid = save[0];
    this.usedHints = save[1];
    this.trace.rels.push({
      alias: r.alias, table: r.table!.name, rows: st.rows, blocks: st.blocks, stale, estRows: st.rows * this.selAll(local),
      preds: local.map((p) => ({ text: exprText(p), ...this.selectivity(p) })),
      paths: ps.map((p, i) => ({ desc: pathText(p), cost: p.cost, rows: p.rows, reads: p.cost, chosen: i === 0, reason: i === 0 ? '单表代价最低' : whyPath(p, ps[0]) })),
      notes: this.diagnose(r, [...new Set(all)]),
    });
  }

  private choose(roots: PlanNode[]): PlanNode {
    if (!roots.length) throw new SqlError('没有找到可行的执行计划');
    roots.sort((a, b) => a.cost - b.cost);
    const win = roots[0];
    const seen = new Set<string>();
    const list: Candidate[] = [];
    for (const root of roots) {
      const summary = planText(root);
      if (seen.has(summary)) continue;
      seen.add(summary);
      list.push({ root, cost: root.cost, chosen: root === win, summary, reason: root === win ? '总代价最低，被选中' : whyLost(root, win), hint: hintFor(root) });
      if (list.length >= 8) break;
    }
    this.trace.candidates = list;
    for (const h of this.hints) {
      const known = ['FULL', 'INDEX', 'NO_INDEX', 'USE_NL', 'USE_HASH', 'USE_MERGE', 'LEADING', 'NO_UNNEST'].includes(h.name);
      if (!known) this.trace.warnings.push(`提示 ${h.name} 暂不支持，已忽略`);
      else if (h.name === 'NO_UNNEST') continue;
      else if (h.name === 'NO_INDEX') { if (!h.args.some((a) => this.rels.some((r) => r.alias === a))) this.trace.warnings.push(`提示 NO_INDEX(${h.args.join(' ')}) 没有匹配到表别名，已忽略`); }
      else if (!this.usedHints.has(h)) this.trace.warnings.push(`提示 ${h.name}(${h.args.join(' ')}) 无法生效：检查别名、索引名，或该走法在此处不可行`);
    }
    // 重新按先序编号，界面上的编号与 DBMS_XPLAN 一致；各候选各自编号
    for (const c of list) { let i = 0; const m = (n: PlanNode): PlanNode => ({ ...n, id: i++, children: n.children.map(m), subs: n.subs?.map((s) => ({ id: s.id, plan: m(s.plan) })) }); c.root = m(c.root); }
    return list[0].root;
  }
}

function tablesOfCol(p: Expr, alias: string, col: string): boolean {
  let hit = false;
  walk(p, (x) => { if (x.k === 'col' && !x.outer && x.table === alias && x.name === col) hit = true; });
  return hit;
}
function tablesOfSchema(s: Slot[]): Set<string> {
  return new Set(s.map((x) => x.key.split('.')[0]));
}

function pathText(p: PlanNode): string {
  if (p.op === 'TABLE_FULL') return `全表扫描 ${p.obj}`;
  if (p.op === 'INDEX_SCAN') return `${p.cn} ${p.obj}${p.scan!.covering ? '（免回表）' : ''}`;
  if (p.op === 'TABLE_ROWID') return `${p.children[0].cn} ${p.children[0].obj} + 回表`;
  return p.cn;
}
/** 一行文字概括整棵计划树，兼作去重签名。 */
export function planText(n: PlanNode): string {
  switch (n.op) {
    case 'TABLE_FULL': return `${n.alias} 全表`;
    case 'INDEX_SCAN': return `${n.alias} 索引 ${n.obj}${n.scan!.desc ? ' 反向' : ''}`;
    case 'TABLE_ROWID': return `${n.alias} 索引 ${n.children[0].obj}${n.children[0].scan!.desc ? ' 反向' : ''}＋回表`;
    case 'DUAL': return 'DUAL';
    case 'RECURSIVE': return `${planText(n.children[0])} ↻ ${planText(n.children[1])}`;
    case 'PUMP': return '上一轮';
    case 'CONNECT_BY': return `(${planText(n.children[0])}) ↳ (${planText(n.children[1])})`;
    case 'VIEW': return `${n.alias}〔${planText(n.children[0])}〕`;
    case 'NL_JOIN': return `(${planText(n.children[0])}) ⟳${n.semi ? (n.semi === 'semi' ? '半' : '反') : ''} (${planText(n.children[1])})`;
    case 'HASH_JOIN': return `(${planText(n.children[0])}) #${n.semi ? (n.semi === 'semi' ? '半' : '反') : ''} (${planText(n.children[1])})`;
    case 'MERGE_JOIN': return `(${planText(n.children[0])}) ⋈ (${planText(n.children[1])})`;
    case 'UNION_ALL': return n.children.map((c) => `〔${planText(c)}〕`).join(' ∪ ');
    case 'SET_HASH': return `〔${planText(n.children[0])}〕 ${n.setOp === 'MINUS' ? '−' : '∩'} 〔${planText(n.children[1])}〕`;
    case 'SORT': return `${planText(n.children[0])} → 排序`;
    default: return n.children[0] ? planText(n.children[0]) : n.cn;
  }
}

/** 生成能复现这棵计划的提示，方便一键去「计划对比」。 */
function hintFor(root: PlanNode): string {
  const hs: string[] = [], lead: string[] = [];
  const rec = (n: PlanNode) => {
    if (n.op === 'CONNECT_BY') { rec(n.children[1]); return; }
    if (n.op === 'NL_JOIN') { rec(n.children[0]); rec(n.children[1]); hs.push(`USE_NL(${n.children[1].alias})`); return; }
    if (n.op === 'MERGE_JOIN') { rec(n.children[0]); rec(n.children[1]); const b = n.children[1]; hs.push(`USE_MERGE(${(b.op === 'SORT' ? b.children[0] : b).alias})`); return; }
    if (n.op === 'UNION_ALL' || n.op === 'SET_HASH') return; // 提示只管本层，管不到各个分支
    if (n.op === 'HASH_JOIN') {
      // 哈希连接两侧谁是「新加入的表」：单表的一侧；两侧都是单表时以构建侧打头
      const single = (x: PlanNode) => x.op !== 'NL_JOIN' && x.op !== 'HASH_JOIN' && x.op !== 'MERGE_JOIN' && x.op !== 'FILTER';
      const [a, b] = n.joined !== undefined ? [1 - n.joined, n.joined] : n.semi || n.preserved === 1 ? [1, 0] : n.preserved === 0 || single(n.children[1]) ? [0, 1] : [1, 0];
      rec(n.children[a]); rec(n.children[b]); hs.push(`USE_HASH(${n.children[b].alias})`); return;
    }
    if (n.op === 'VIEW') { lead.push(n.alias!); return; }
    if (n.op === 'TABLE_FULL') { hs.push(`FULL(${n.alias})`); lead.push(n.alias!); return; }
    if (n.op === 'INDEX_SCAN') { hs.push(`INDEX(${n.alias} ${n.obj})`); lead.push(n.alias!); return; }
    if (n.op === 'TABLE_ROWID') { rec(n.children[0]); return; }
    n.children.forEach(rec);
  };
  rec(root);
  if (lead.length > 1) hs.unshift(`LEADING(${lead.join(' ')})`);
  return `/*+ ${hs.join(' ')} */`;
}

function whyPath(p: PlanNode, best: PlanNode): string {
  const x = num(p.cost / Math.max(best.cost, 0.01));
  if (p.op === 'TABLE_FULL') return `要读完整张表，代价约为首选的 ${x} 倍`;
  if (p.op === 'TABLE_ROWID') return p.self > p.children[0].self ? `命中约 ${num(p.children[0].rows)} 行，逐行回表的随机读太多，代价 ${x} 倍` : `索引部分要扫 ${num(p.children[0].self)} 的代价，约为首选的 ${x} 倍`;
  return `代价约为首选的 ${x} 倍`;
}

function whyLost(c: PlanNode, w: PlanNode): string {
  const leaves = (r: PlanNode) => new Map([...walkPlan(r)].filter((n) => ['TABLE_FULL', 'TABLE_ROWID', 'INDEX_SCAN'].includes(n.op)).filter((n) => n.alias).reverse().map((n) => [n.alias!, n]));
  const parentLoops = (r: PlanNode, t: PlanNode): number => { for (const n of walkPlan(r)) if (n.op === 'NL_JOIN' && n.children[1] === t) return Math.max(1, n.children[0].rows); return 1; };
  const a = leaves(c), b = leaves(w);
  let worst: { d: number; msg: string } = { d: 0, msg: '' };
  for (const [al, n] of a) {
    const m = b.get(al);
    if (!m) continue;
    const d = n.cost - m.cost;
    if (d <= worst.d) continue;
    const loops = parentLoops(c, n);
    let msg: string;
    if (n.op === 'TABLE_FULL') msg = loops > 1.5 ? `${al} 被放在内层反复全表扫描约 ${num(loops)} 次` : `${al} 要整表读一遍，而胜出计划只取需要的部分`;
    else if (n.op === 'TABLE_ROWID') msg = `${al} 经索引回表约 ${num(loops * n.children[0].rows)} 行，随机读比胜出计划多`;
    else msg = `${al} 的索引扫描范围更大`;
    worst = { d, msg };
  }
  const sum = (r: PlanNode, op: string) => [...walkPlan(r)].filter((n) => n.op === op).reduce((s, n) => s + n.self, 0);
  const more = c.cost - w.cost;
  const parts: string[] = [];
  if (worst.msg && worst.d > more * 0.25) parts.push(worst.msg);
  const ds = sum(c, 'SORT') - sum(w, 'SORT');
  if (ds > more * 0.25) parts.push('还需要额外排序，而胜出计划借索引顺序省掉了');
  if (sum(c, 'HASH_JOIN') - sum(w, 'HASH_JOIN') > more * 0.4) parts.push('哈希表建在了更大的一侧，或建表的开销不划算');
  if (sum(c, 'NL_JOIN') - sum(w, 'NL_JOIN') > more * 0.4) parts.push('嵌套循环要逐对比较的行数更多');
  if (sum(c, 'MERGE_JOIN') && !sum(w, 'MERGE_JOIN') && !parts.length) parts.push('合并连接要先把输入排好序');
  if (!parts.length) parts.push(more < 0.05 ? '代价几乎相同，先到先得' : '各环节累加后略贵');
  return `${parts.join('；')}（代价 +${num(more)}）`;
}
