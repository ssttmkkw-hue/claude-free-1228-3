/** 引擎里流动的标量值。DATE 用 'YYYY-MM-DD' 字符串保存，字典序即时间序。 */
export type Value = number | string | null;
export type Row = Value[];
export type ColType = 'NUMBER' | 'VARCHAR2' | 'DATE';
export type ExprType = ColType | 'BOOL' | 'NULL';

export interface Column {
  name: string;
  type: ColType;
  size: number;
  notNull: boolean;
  comment?: string;
}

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
