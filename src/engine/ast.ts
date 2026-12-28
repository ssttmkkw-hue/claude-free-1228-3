import { typeText, type Column, type ExprType, type Value } from './types';

interface Pos { pos: number; end: number; type?: ExprType }
export type Expr =
  | ({ k: 'lit'; v: Value; /** 写的是 DEFAULT，执行前换成列的默认值 */ dflt?: boolean } & Pos)
  | ({ k: 'col'; table?: string; name: string; /** 引用外层查询的列（相关子查询） */ outer?: boolean; /** 带 Oracle 旧式外连接记号 (+) */ plus?: boolean } & Pos)
  | ({ k: 'star'; table?: string } & Pos)
  | ({ k: 'bin'; op: string; l: Expr; r: Expr } & Pos)
  | ({ k: 'un'; op: 'NOT' | '-' | 'PRIOR'; e: Expr } & Pos)
  | ({ k: 'in'; e: Expr; list: Expr[]; not: boolean } & Pos)
  | ({ k: 'between'; e: Expr; lo: Expr; hi: Expr; not: boolean } & Pos)
  | ({ k: 'like'; e: Expr; pat: Expr; not: boolean; /** ESCAPE 指定的转义符 */ esc?: string } & Pos)
  | ({ k: 'isnull'; e: Expr; not: boolean } & Pos)
  | ({ k: 'case'; whens: { c: Expr; v: Expr }[]; els?: Expr } & Pos)
  | ({ k: 'fn'; name: string; args: Expr[]; star?: boolean; distinct?: boolean; implicit?: boolean; over?: Window; /** CAST 的目标类型 */ cast?: TypeSpec; /** LISTAGG 的 WITHIN GROUP (ORDER BY …) */ within?: OrderItem[] } & Pos)
  /** 子查询。x 是 IN、ANY、ALL 左边的值，多列的 (a, b) IN 则放在 xs；op 是 ANY、ALL 的比较符；refs 是它用到的外层列，规划后由 id 找到子计划 */
  | ({ k: 'sub'; kind: 'scalar' | 'exists' | 'in' | 'any' | 'all'; op?: string; q: SelectStmt; x?: Expr; xs?: Expr[]; not: boolean; /** SET (a, b) = (SELECT …) 拆开后，这一份取第几列、一共几列 */ pick?: { at: number; of: number }; id?: number; refs?: Expr[]; text: string } & Pos);

export type TypeSpec = Pick<Column, 'type' | 'size' | 'prec' | 'scale'>;
export type FrameEdge = { at: 'unbounded' | 'current' } | { at: 'offset'; n: number };
export interface Window { partition: Expr[]; order: OrderItem[]; frame?: { lo: FrameEdge; hi: FrameEdge; loDir: 1 | -1; hiDir: 1 | -1 } }

export interface SelectItem { e: Expr; alias?: string }
export interface TableRef { name: string; alias: string; join: 'first' | 'cross' | 'inner' | 'left' | 'right' | 'full'; on?: Expr; natural?: boolean; using?: { name: string; pos: number; end: number }[]; sub?: SelectStmt; pos: number; end: number }
export interface OrderItem { e: Expr; desc: boolean; nullsFirst?: boolean }
export interface Hint { name: string; args: string[] }

export interface Hier { start?: Expr; connect: Expr; nocycle: boolean; siblings: OrderItem[]; pos: number; end: number }

export type SetOpName = 'UNION' | 'UNION ALL' | 'INTERSECT' | 'MINUS';
export interface SelectStmt {
  k: 'select';
  /** 集合运算。有它时 items / from 等为空，只有 ORDER BY、行数限制和 WITH 属于这一层 */
  set?: { op: SetOpName; l: SelectStmt; r: SelectStmt; pos: number; end: number };
  ctes?: { name: string; cols?: string[]; q: SelectStmt }[];
  distinct: boolean;
  items: SelectItem[];
  from: TableRef[];
  where?: Expr;
  /** 层次查询 */
  hier?: Hier;
  groupBy: Expr[];
  /** ROLLUP、CUBE、GROUPING SETS 展开后的各个分组，元素是 groupBy 的下标 */
  gsets?: { kind: string; sets: number[][] };
  having?: Expr;
  orderBy: OrderItem[];
  limit?: number;
  offset?: number;
  /** FETCH … WITH TIES：和最后一名并列的也算 */
  ties?: boolean;
  hints: Hint[];
  pos: number;
  end: number;
}
export interface SetItem { col: string; e: Expr; pos: number; end: number }
interface ColRef { name: string; pos: number; end: number }
/** 有执行计划、可以 EXPLAIN 的语句 */
export type Plannable = SelectStmt | Extract<Stmt, { k: 'insert' | 'delete' | 'update' | 'merge' }>;
export type Stmt =
  | SelectStmt
  | { k: 'explain'; q: Plannable; pos: number; end: number }
  | {
    k: 'merge'; into: TableRef; using: TableRef; on: Expr; hints: Hint[]; pos: number; end: number;
    matched?: { sets: SetItem[]; where?: Expr; del?: Expr };
    missing?: { cols?: ColRef[]; vals: Expr[]; where?: Expr; pos: number; end: number };
  }
  | { k: 'insert'; table: string; tpos: number; cols?: { name: string; pos: number; end: number }[]; rows: Expr[][]; q?: SelectStmt; pos: number; end: number }
  | { k: 'delete'; from: TableRef; where?: Expr; hints: Hint[]; pos: number; end: number }
  | { k: 'update'; from: TableRef; sets: SetItem[]; where?: Expr; hints: Hint[]; pos: number; end: number }
  | { k: 'createTable'; name: string; cols: Column[]; pk?: string[]; uniques: string[][]; checks: { name?: string; e: Expr }[]; /** CREATE TABLE … AS SELECT */ as?: SelectStmt; names?: ColRef[]; pos: number; end: number }
  | { k: 'createIndex'; name: string; table: string; tpos: number; cols: { name: string; /** 函数索引的表达式；普通列没有 */ e?: Expr; pos: number; end: number }[]; unique: boolean; fanout?: number; pos: number; end: number }
  | { k: 'dropTable' | 'dropIndex' | 'truncate'; name: string; pos: number; end: number }
  | { k: 'analyze'; table?: string; histogram: boolean; pos: number; end: number }
  | { k: 'flush'; pos: number; end: number };

export const AGGS = new Set(['COUNT', 'SUM', 'AVG', 'MIN', 'MAX', 'LISTAGG', 'STDDEV', 'VARIANCE', 'MEDIAN']);
export const isAgg = (e: Expr) => e.k === 'fn' && AGGS.has(e.name) && !e.over;
export const isWindow = (e: Expr) => e.k === 'fn' && !!e.over;

/** 直接子表达式，供各种遍历使用。 */
export function kids(e: Expr): Expr[] {
  switch (e.k) {
    case 'bin': return [e.l, e.r];
    case 'un': case 'isnull': return [e.e];
    case 'in': return [e.e, ...e.list];
    case 'between': return [e.e, e.lo, e.hi];
    case 'like': return [e.e, e.pat];
    case 'case': return [...e.whens.flatMap((w) => [w.c, w.v]), ...(e.els ? [e.els] : [])];
    case 'fn': return e.over ? [...e.args, ...e.over.partition, ...e.over.order.map((o) => o.e)] : e.within ? [...e.args, ...e.within.map((o) => o.e)] : e.args;
    case 'sub': return [...(e.x ? [e.x] : []), ...(e.xs ?? []), ...(e.refs ?? [])];
    default: return [];
  }
}

export function walk(e: Expr, f: (e: Expr) => void): void {
  f(e);
  for (const c of kids(e)) walk(c, f);
}

/** 自底向上重写：先处理子节点，再对自己调用 f。 */
export function mapExpr(e: Expr, f: (e: Expr) => Expr): Expr {
  const m = (x: Expr) => mapExpr(x, f);
  let n: Expr;
  switch (e.k) {
    case 'bin': n = { ...e, l: m(e.l), r: m(e.r) }; break;
    case 'un': case 'isnull': n = { ...e, e: m(e.e) }; break;
    case 'in': n = { ...e, e: m(e.e), list: e.list.map(m) }; break;
    case 'between': n = { ...e, e: m(e.e), lo: m(e.lo), hi: m(e.hi) }; break;
    case 'like': n = { ...e, e: m(e.e), pat: m(e.pat) }; break;
    case 'case': n = { ...e, whens: e.whens.map((w) => ({ c: m(w.c), v: m(w.v) })), els: e.els && m(e.els) }; break;
    case 'fn': n = { ...e, args: e.args.map(m), within: e.within?.map((o) => ({ ...o, e: m(o.e) })), over: e.over && { ...e.over, partition: e.over.partition.map(m), order: e.over.order.map((o) => ({ ...o, e: m(o.e) })) } }; break;
    case 'sub': n = { ...e, x: e.x && m(e.x), xs: e.xs?.map(m), refs: e.refs?.map(m) }; break;
    default: n = { ...e };
  }
  return f(n);
}

const PREC: Record<string, number> = { OR: 1, AND: 2, '=': 4, '<>': 4, '<': 4, '>': 4, '<=': 4, '>=': 4, '||': 5, '+': 5, '-': 5, '*': 6, '/': 6 };

/**
 * 把表达式打印成规范文本。它不只是给人看的：
 * 规划器用它当「指纹」，判断 SELECT 里的表达式是否就是 GROUP BY 里的那个。
 */
export function exprText(e: Expr): string {
  const p = (x: Expr, min: number) => {
    const t = exprText(x);
    const pr = x.k === 'bin' ? PREC[x.op] : x.k === 'un' && x.op === 'NOT' ? 3 : ['in', 'between', 'like', 'isnull'].includes(x.k) ? 4 : 9;
    return pr < min ? `(${t})` : t;
  };
  switch (e.k) {
    case 'lit':
      if (e.dflt) return 'DEFAULT';
      return e.v === null ? 'NULL' : typeof e.v === 'number' ? String(e.v) : (e.type === 'DATE' ? 'DATE ' : '') + `'${e.v.replace(/'/g, "''")}'`;
    case 'col': return e.table ? `${e.table}.${e.name}` : e.name;
    case 'star': return e.table ? `${e.table}.*` : '*';
    case 'bin': return `${p(e.l, PREC[e.op])} ${e.op} ${p(e.r, PREC[e.op] + 1)}`;
    case 'un': return e.op === 'NOT' ? `NOT ${p(e.e, 4)}` : e.op === 'PRIOR' ? `PRIOR ${p(e.e, 7)}` : `-${p(e.e, 7)}`;
    case 'in': return `${p(e.e, 5)} ${e.not ? 'NOT ' : ''}IN (${e.list.map(exprText).join(', ')})`;
    case 'between': return `${p(e.e, 5)} ${e.not ? 'NOT ' : ''}BETWEEN ${p(e.lo, 5)} AND ${p(e.hi, 5)}`;
    case 'like': return `${p(e.e, 5)} ${e.not ? 'NOT ' : ''}LIKE ${p(e.pat, 5)}${e.esc ? ` ESCAPE '${e.esc.replace(/'/g, "''")}'` : ''}`;
    case 'isnull': return `${p(e.e, 5)} IS ${e.not ? 'NOT ' : ''}NULL`;
    case 'case': return `CASE ${e.whens.map((w) => `WHEN ${exprText(w.c)} THEN ${exprText(w.v)}`).join(' ')}${e.els ? ` ELSE ${exprText(e.els)}` : ''} END`;
    case 'fn': if (e.cast) return `CAST(${exprText(e.args[0])} AS ${typeText(e.cast)})`;
      return `${e.name}(${e.star ? '*' : (e.distinct ? 'DISTINCT ' : '') + e.args.map(exprText).join(', ')})${e.within ? ` WITHIN GROUP (ORDER BY ${orderText(e.within)})` : ''}${e.over ? ` OVER (${windowText(e.over)})` : ''}`;
    case 'sub': if (e.kind === 'any' || e.kind === 'all') return `${p(e.x!, 5)} ${e.op} ${e.kind.toUpperCase()} (${e.text})`;
      if (e.xs) return `(${e.xs.map(exprText).join(', ')}) ${e.not ? 'NOT ' : ''}IN (${e.text})`;
      return e.kind === 'exists' ? `${e.not ? 'NOT ' : ''}EXISTS (${e.text})` : e.kind === 'in' ? `${p(e.x!, 5)} ${e.not ? 'NOT ' : ''}IN (${e.text})` : `(${e.text})`;
  }
}

const orderText = (os: OrderItem[]) => os.map((o) => exprText(o.e) + (o.desc ? ' DESC' : '') + (o.nullsFirst === undefined || o.nullsFirst === o.desc ? '' : o.nullsFirst ? ' NULLS FIRST' : ' NULLS LAST')).join(', ');
function windowText(w: Window): string {
  const edge = (f: FrameEdge, d: number) => (f.at === 'current' ? 'CURRENT ROW' : `${f.at === 'offset' ? f.n : 'UNBOUNDED'} ${d < 0 ? 'PRECEDING' : 'FOLLOWING'}`);
  return [
    w.partition.length ? `PARTITION BY ${w.partition.map(exprText).join(', ')}` : '',
    w.order.length ? `ORDER BY ${orderText(w.order)}` : '',
    w.frame ? `ROWS BETWEEN ${edge(w.frame.lo, w.frame.loDir)} AND ${edge(w.frame.hi, w.frame.hiDir)}` : '',
  ].filter(Boolean).join(' ');
}

/** 拆开顶层 AND，得到一组可以各自下推的条件。 */
export function conjuncts(e: Expr | undefined): Expr[] {
  if (!e) return [];
  return e.k === 'bin' && e.op === 'AND' ? [...conjuncts(e.l), ...conjuncts(e.r)] : [e];
}

/** 表达式引用了本层的哪些表别名（绑定之后才有意义）。外层查询的列在这里相当于常量，不算。 */
export function tablesOf(e: Expr): Set<string> {
  const s = new Set<string>();
  walk(e, (x) => {
    if (x.k !== 'col' || x.outer) return;
    if (x.table) s.add(x.table);
    else if (x.table === undefined && x.name === 'LEVEL') s.add('LEVEL'); // 层次查询的伪列，每一层都不同，不能当常量
  });
  return s;
}
