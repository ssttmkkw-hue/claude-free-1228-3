import type { Expr } from './ast';

/** 引擎里流动的标量值。DATE 用 'YYYY-MM-DD' 字符串保存，字典序即时间序。 */
export type Value = number | string | null;
export type Row = Value[];
export type ColType = 'NUMBER' | 'VARCHAR2' | 'DATE';
export type ExprType = ColType | 'BOOL' | 'NULL';

export interface Column {
  name: string;
  type: ColType;
  size: number;
  /** NUMBER(p, s) 声明的精度和小数位；没有声明就不限制 */
  prec?: number;
  scale?: number;
  notNull: boolean;
  /** DEFAULT 表达式：INSERT 没给这一列时用它 */
  def?: Expr;
  comment?: string;
}

/** 列类型的完整写法，例如 VARCHAR2(20)、NUMBER(8,2)。 */
export const typeText = (c: Pick<Column, 'type' | 'size' | 'prec' | 'scale'>): string =>
  c.type === 'VARCHAR2' ? `VARCHAR2(${c.size})` : c.type === 'NUMBER' && c.scale !== undefined ? `NUMBER(${c.prec ?? '*'}${c.scale || c.prec === undefined ? `,${c.scale}` : ''})` : c.type;

/** 带源码位置的 SQL 错误；界面据此在编辑器里画波浪线。 */
export class SqlError extends Error {
  line = 0;
  col = 0;
  constructor(
    message: string,
    public pos = 0,
    public end = pos + 1,
    public hint = '',
    public code = '',
  ) {
    super(message);
    this.name = 'SqlError';
  }
  /** 根据源码把偏移量换算成行列（从 1 开始）。 */
  locate(src: string): this {
    const p = Math.min(this.pos, src.length);
    const before = src.slice(0, p);
    this.line = before.split('\n').length;
    this.col = p - before.lastIndexOf('\n');
    return this;
  }
}

/** 升序比较，NULL 视为最大（与 Oracle 默认的 NULLS LAST 一致）。 */
export function cmpValue(a: Value, b: Value): number {
  if (a === b) return 0;
  if (a === null) return 1;
  if (b === null) return -1;
  return a < b ? -1 : 1;
}

/** 本地时区的今天。用 toISOString 会得到 UTC 日期，在中国早上 8 点前会差一天。 */
export function today(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 字符串转数字，只认十进制写法；认不出来返回 null。Number(' ') 是 0、Number('0x10') 是 16，都不是 SQL 想要的。 */
export function parseNum(v: Value): number | null {
  if (typeof v === 'number') return v;
  const s = (v ?? '').trim();
  return /^[+-]?(\d+\.?\d*|\.\d+)(e[+-]?\d+)?$/i.test(s) && Number.isFinite(Number(s)) ? Number(s) : null;
}

/** 抹掉浮点尾差，例如 0.1 + 0.2。 */
export function cleanNumber(n: number): number {
  return Number.isInteger(n) ? n : Number(n.toPrecision(14));
}

export function editDistance(a: string, b: string): number {
  // 含相邻换位的编辑距离：FORM → FROM 只算 1 步
  const d: number[][] = Array.from({ length: a.length + 1 }, (_, i) => [i]);
  for (let j = 0; j <= b.length; j++) d[0][j] = j;
  for (let i = 1; i <= a.length; i++)
    for (let j = 1; j <= b.length; j++) {
      const c = a[i - 1] === b[j - 1] ? 0 : 1;
      d[i][j] = Math.min(d[i - 1][j] + 1, d[i][j - 1] + 1, d[i - 1][j - 1] + c);
      if (i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1])
        d[i][j] = Math.min(d[i][j], d[i - 2][j - 2] + 1);
    }
  return d[a.length][b.length];
}

/** 在候选词里找一个足够像的，用于「你是不是想写……」。 */
export function suggest(word: string, pool: Iterable<string>): string | undefined {
  let best: string | undefined;
  let bd = Infinity;
  const w = word.toUpperCase();
  for (const p of pool) {
    const d = editDistance(w, p.toUpperCase());
    if (d < bd) (bd = d), (best = p);
  }
  return bd <= Math.max(1, Math.floor(w.length / 3)) ? best : undefined;
}
