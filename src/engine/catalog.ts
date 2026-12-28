import { BPlusTree, cmpPrefix, type Entry } from './btree';
import type { HeapPage } from './storage';
import { exprText, mapExpr, type Expr } from './ast';
import { compile, type Fn } from './expr';
import { cmpValue, type Column, type Row, type Value } from './types';
import { makeRid, ridPage } from './storage';

export interface ColStats {
  ndv: number;
  nulls: number;
  min: Value;
  max: Value;
  /** 频率直方图：出现最多的若干值及其行数。没有收集时优化器只能假设均匀分布。 */
  top?: [Value, number][];
  /** 等高直方图的分位点，用来估算范围条件 */
  quantiles?: Value[];
}
export interface TableStats { rows: number; blocks: number; avgRow: number; cols: Record<string, ColStats>; histogram: boolean }
export interface IndexStats {
  entries: number;
  leafBlocks: number;
  height: number;
  distinctKeys: number;
  /** 聚簇因子：按索引顺序访问表时要切换多少次数据块。越接近块数越好，越接近行数越差。 */
  clustering: number;
  /** 函数索引里各表达式的统计信息，相当于 Oracle 给隐藏虚拟列收集的那份 */
  exprs?: Record<string, ColStats>;
}

export interface Table {
  name: string;
  comment: string;
  columns: Column[];
  pages: HeapPage[];
  rowCount: number;
  /** CHECK 约束。表达式已绑定，列不带表别名 */
  checks?: { name: string; e: Expr }[];
  stats?: TableStats;
  /** 上次收集统计信息之后被改动的行数 */
  modified: number;
}
export interface Index {
  name: string;
  table: string;
  /** 键列名；函数索引的键在这里是表达式的规范文本，例如 UPPER(ENAME) */
  columns: string[];
  /** 各键列在表里的位置，表达式为 -1 */
  colIdx: number[];
  /** 与 columns 对应的表达式，普通列为 null；整个索引都是普通列时不设 */
  exprs?: (Expr | null)[];
  fns?: (Fn | null)[];
  unique: boolean;
  primary: boolean;
  tree: BPlusTree;
  stats: IndexStats;
}

export function* tableRows(t: Table): Generator<{ row: Row; rid: number }> {
  for (const p of t.pages) for (let s = 0; s < p.rows.length; s++) if (p.rows[s]) yield { row: p.rows[s]!, rid: makeRid(p.id, s) };
}

export function gatherTable(t: Table, histogram = false): TableStats {
  const cols: Record<string, ColStats> = {};
  let bytes = 0;
  for (const p of t.pages) bytes += p.used;
  t.columns.forEach((c, i) => {
    const freq = new Map<Value, number>();
    let nulls = 0;
    for (const { row } of tableRows(t)) {
      const v = row[i];
      if (v === null) nulls++;
      else freq.set(v, (freq.get(v) ?? 0) + 1);
    }
    let min: Value = null, max: Value = null;
    for (const v of freq.keys()) {
      if (min === null || cmpValue(v, min) < 0) min = v;
      if (max === null || cmpValue(v, max) > 0) max = v;
    }
    const s: ColStats = { ndv: freq.size, nulls, min, max };
    if (histogram && freq.size) {
      s.top = [...freq].sort((a, b) => b[1] - a[1]).slice(0, 20);
      const sorted: Value[] = [];
      for (const [v, n] of [...freq].sort((a, b) => cmpValue(a[0], b[0]))) for (let k = 0; k < n; k++) sorted.push(v);
      s.quantiles = Array.from({ length: 21 }, (_, q) => sorted[Math.min(sorted.length - 1, Math.floor((q / 20) * sorted.length))]);
    }
    cols[c.name] = s;
  });
  return { rows: t.rowCount, blocks: t.pages.length, avgRow: t.rowCount ? Math.round(bytes / t.rowCount) : 0, cols, histogram };
}

const bareSchema = (t: Table) => t.columns.map((c) => ({ key: c.name, name: c.name, type: c.type }));
/** CHECK 约束的编译结果。函数存不进 IndexedDB，所以单独缓存，不放在表对象上。 */
const checkFns = new WeakMap<Table, Fn[]>();
export function checksOf(t: Table): Fn[] {
  let f = checkFns.get(t);
  if (!f) checkFns.set(t, (f = (t.checks ?? []).map((c) => compile(c.e, bareSchema(t)))));
  return f;
}
/** 把函数索引的表达式编译成取值函数。 */
export function compileIndex(ix: Index, t: Table) {
  const schema = bareSchema(t);
  ix.fns = ix.exprs?.map((e) => e && compile(e, schema));
}
/** 去掉表别名后的规范文本，用来判断查询里的表达式是不是索引里的那个。 */
export const bareText = (e: Expr) => exprText(mapExpr(e, (x) => (x.k === 'col' ? { ...x, table: '' } : x)));

export function gatherIndex(ix: Index, t: Table): IndexStats {
  let entries = 0, distinctKeys = 0, clustering = 0, leafBlocks = 0, lastPage = -1;
  let last: Entry | undefined;
  for (const l of ix.tree.leaves()) {
    leafBlocks++;
    for (const e of l.entries) {
      entries++;
      if (!last || cmpPrefix(last.key, e.key) !== 0) distinctKeys++;
      if (ridPage(e.rid) !== lastPage) clustering++;
      lastPage = ridPage(e.rid);
      last = e;
    }
  }
  let exprs: IndexStats['exprs'];
  ix.exprs?.forEach((e, i) => {
    if (!e) return;
    const seen = new Set<Value>();
    let filled = 0, min: Value = null, max: Value = null;
    for (const { key } of ix.tree.all()) {
      const v = key[i];
      if (v === null) continue;
      filled++; seen.add(v);
      if (min === null || cmpValue(v, min) < 0) min = v;
      if (max === null || cmpValue(v, max) > 0) max = v;
    }
    (exprs ??= {})[ix.columns[i]] = { ndv: seen.size, nulls: Math.max(0, t.rowCount - filled), min, max };
  });
  return { entries, leafBlocks, height: ix.tree.height, distinctKeys, clustering, exprs };
}

export const keyOf = (ix: Index, row: Row): Value[] => ix.colIdx.map((i, k) => (i >= 0 ? row[i] : (ix.fns![k]!(row) as Value)));
/** 全部键列都为 NULL 的行不进 B+ 树，这就是 Oracle 里 IS NULL 用不上单列索引的原因。 */
export const indexable = (key: Value[]) => key.some((v) => v !== null);
