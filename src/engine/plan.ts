import type { Expr, OrderItem } from './ast';
import type { Column } from './types';
import type { Slot } from './expr';

export type Op =
  | 'DUAL' | 'TABLE_FULL' | 'INDEX_SCAN' | 'TABLE_ROWID' | 'NL_JOIN' | 'HASH_JOIN' | 'MERGE_JOIN' | 'UNION_ALL' | 'SET_HASH' | 'FILTER' | 'SORT' | 'HASH_AGG' | 'SCALAR_AGG'
  | 'VIEW' | 'CONNECT_BY' | 'WINDOW' | 'DISTINCT' | 'STOPKEY' | 'SELECT' | 'INSERT' | 'DELETE' | 'UPDATE' | 'MERGE' | 'RECURSIVE' | 'PUMP' | 'DDL';

export interface IndexScan {
  kind: 'unique' | 'range' | 'full' | 'inlist';
  eq: Expr[];
  low?: { e: Expr; inc: boolean };
  high?: { e: Expr; inc: boolean };
  inList?: Expr[];
  desc: boolean;
  covering: boolean;
}
export interface SortKey { e: Expr; desc: boolean; nullsFirst: boolean }

/** 层次查询算子的细节。children[0] 找根，children[1] 每次给定一个上级，找它的直接下级。 */
export interface HierInfo {
  /** 每行保留的列；输出时后面依次接上 priors、LEVEL、ISLEAF、ISCYCLE、funcs */
  base: Slot[];
  priors: string[];
  funcs: Expr[];
  /** 只涉及上级和 LEVEL 的条件：不满足就不必往下找 */
  gates: Expr[];
  /** 没能用于定位的上下级条件 */
  rest: Expr[];
  siblings: OrderItem[];
  nocycle: boolean;
  /** 条件里用到了 PRIOR，需要检查环 */
  check: boolean;
}

/** MERGE 的两个分支。表达式都以“来源行 + 目标行”为输入；目标行缺失时那一半全是 NULL。 */
export interface MergeInfo {
  matched?: { where?: Expr; del?: Expr };
  missing?: { cols: number[]; vals: Expr[]; where?: Expr; pos: number; end: number };
}

/** 执行计划节点。估算值由规划器填写，实际值由执行时的统计另外保存。 */
export interface PlanNode {
  id: number;
  op: Op;
  /** Oracle 风格的操作名 */
  label: string;
  cn: string;
  obj?: string;
  alias?: string;
  children: PlanNode[];
  /** 表达式里的子查询，执行到相应表达式时才启动 */
  subs?: { id: number; plan: PlanNode }[];
  schema: Slot[];
  /** 单次启动预计输出行数 */
  rows: number;
  /** 累计代价（含子节点），已乘上循环次数 */
  cost: number;
  /** 吐出第一行之前要付出的代价；阻塞算子（排序、哈希构建）这一项很高 */
  startup: number;
  /** 本节点自身的代价 */
  self: number;
  order?: string[];
  consts?: string[];
  access: Expr[];
  filters: Expr[];
  notes: string[];
  scan?: IndexScan;
  /** 外连接时保留哪一侧：对应 children 下标；全连接两侧都保留 */
  preserved?: 0 | 1 | 'both';
  /** 连接时新加入的表在哪一侧（只有右连接和全连接需要记，提示靠它复现计划） */
  joined?: 0 | 1;
  /** 输出行时顺带编上 ROWNUM */
  numbered?: boolean;
  hier?: HierInfo;
  /** 半连接（IN / EXISTS）与反连接（NOT IN / NOT EXISTS）。na 表示要考虑 NULL 的 NOT IN */
  semi?: 'semi' | 'anti' | 'na';
  /** 集合运算 SET_HASH 的种类 */
  setOp?: 'INTERSECT' | 'MINUS';
  windows?: Expr[];
  keys?: [Expr[], Expr[]];
  sort?: SortKey[];
  topN?: number;
  groups?: Expr[];
  aggs?: Expr[];
  /** ROLLUP / CUBE / GROUPING SETS：每种分组保留哪些键（groups 的下标），以及要输出的 GROUPING 函数 */
  gsets?: number[][];
  grouping?: Expr[];
  merge?: MergeInfo;
  /** 递归 WITH：RECURSIVE 把每一轮的行存在这个编号下，PUMP 从这里取上一轮的行 */
  pump?: number;
  /** WITH TIES 用来判断并列的排序键 */
  ties?: SortKey[];
  items?: { e: Expr; name: string }[];
  limit?: number;
  offset?: number;
}

export interface Candidate { root: PlanNode; cost: number; chosen: boolean; summary: string; reason: string; hint: string }
export interface PathInfo { desc: string; cost: number; rows: number; reads: number; chosen: boolean; reason: string }
export interface RelInfo { alias: string; table: string; rows: number; estRows: number; blocks: number; stale: boolean; preds: { text: string; sel: number; how: string }[]; paths: PathInfo[]; notes: string[] }
/** 优化过程的完整记录，供「优化器」面板展示。 */
export interface OptTrace { rels: RelInfo[]; candidates: Candidate[]; rewrites: string[]; warnings: string[]; considered: number }

export function* walkPlan(n: PlanNode): Generator<PlanNode> {
  yield n;
  for (const c of n.children) yield* walkPlan(c);
  for (const s of n.subs ?? []) yield* walkPlan(s.plan);
}

/** 赋值写的是 DEFAULT 时，换成那一列的默认值；没有定义默认值就是 NULL。 */
export const orDefault = (e: Expr, c: Column): Expr => (e.k === 'lit' && e.dflt ? (c.def ? { ...c.def, pos: e.pos, end: e.end } : { k: 'lit', v: null, pos: e.pos, end: e.end }) : e);

/** 代价常数。单位「1」等于一次随机单块物理读。 */
export const COST = {
  randRead: 1,
  /** 全表扫描用多块读，平均到每块更便宜 */
  seqRead: 0.6,
  /** 块已在缓冲池里时的逻辑读 */
  cached: 0.1,
  cpuRow: 0.005,
  hashRow: 0.01,
};
