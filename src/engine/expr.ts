import { AGGS, exprText, mapExpr, type Expr } from './ast';
import { charToDate, dateToChar, fromDay, isDate, numToChar, roundDate, roundNum, sqlRegex, toDay, truncDate, weekday } from './format';
import { cleanNumber, cmpValue, parseNum, SqlError, suggest, today, typeText, type Column, type ExprType, type Row, type Value } from './types';

/** 一行里的一个槽位。key 是表达式指纹（如 O.AMOUNT 或 COUNT(*)），编译时按它定位。 */
export interface Slot { key: string; name: string; type: ExprType }
export interface ScopeRel { alias: string; name: string; columns: Pick<Column, 'name' | 'type'>[] }
export type Scope = ScopeRel[];
/** 子查询绑定时需要的外部能力，由规划器提供。 */
export interface BindEnv {
  /** 本层找不到列时，去外层查询里找；找到则登记为相关列 */
  outer?: (e: Expr & { k: 'col' }) => Expr | undefined;
  /** 规划一个子查询，返回它的编号、输出列类型和引用到的外层列 */
  sub?: (e: Expr & { k: 'sub' }) => { id: number; types: ExprType[]; refs: Expr[] };
  /** 当前位置允许把 ROWNUM 当成一列来用 */
  rownum?: boolean;
  /** 当前查询带 CONNECT BY，可以用 LEVEL、PRIOR 这些写法 */
  hier?: boolean;
  /** JOIN … USING 合并出来的列：不带表名引用时，实际取哪个值 */
  merged?: Map<string, Expr>;
  /** 当前位置允许出现 (+) */
  plus?: boolean;
}

const FUNCS: Record<string, { n: [number, number]; ret: ExprType | 'ARG' }> = {
  UPPER: { n: [1, 1], ret: 'VARCHAR2' }, LOWER: { n: [1, 1], ret: 'VARCHAR2' }, TRIM: { n: [1, 1], ret: 'VARCHAR2' },
  LENGTH: { n: [1, 1], ret: 'NUMBER' }, SUBSTR: { n: [2, 3], ret: 'VARCHAR2' }, INSTR: { n: [2, 4], ret: 'NUMBER' },
  CONCAT: { n: [2, 2], ret: 'VARCHAR2' }, REPLACE: { n: [3, 3], ret: 'VARCHAR2' }, LPAD: { n: [2, 3], ret: 'VARCHAR2' }, RPAD: { n: [2, 3], ret: 'VARCHAR2' },
  LTRIM: { n: [1, 2], ret: 'VARCHAR2' }, RTRIM: { n: [1, 2], ret: 'VARCHAR2' }, INITCAP: { n: [1, 1], ret: 'VARCHAR2' },
  TRANSLATE: { n: [3, 3], ret: 'VARCHAR2' }, ASCII: { n: [1, 1], ret: 'NUMBER' }, CHR: { n: [1, 1], ret: 'VARCHAR2' }, CAST: { n: [1, 1], ret: 'ARG' },
  REGEXP_LIKE: { n: [2, 3], ret: 'BOOL' }, REGEXP_SUBSTR: { n: [2, 5], ret: 'VARCHAR2' }, REGEXP_REPLACE: { n: [2, 6], ret: 'VARCHAR2' }, REGEXP_COUNT: { n: [2, 4], ret: 'NUMBER' },
  ROUND: { n: [1, 2], ret: 'ARG' }, TRUNC: { n: [1, 2], ret: 'ARG' }, CEIL: { n: [1, 1], ret: 'NUMBER' }, FLOOR: { n: [1, 1], ret: 'NUMBER' },
  ABS: { n: [1, 1], ret: 'NUMBER' }, MOD: { n: [2, 2], ret: 'NUMBER' }, SIGN: { n: [1, 1], ret: 'NUMBER' },
  POWER: { n: [2, 2], ret: 'NUMBER' }, SQRT: { n: [1, 1], ret: 'NUMBER' }, NVL2: { n: [3, 3], ret: 'ARG' }, DECODE: { n: [3, 200], ret: 'ARG' }, LAST_DAY: { n: [1, 1], ret: 'DATE' },
  NVL: { n: [2, 2], ret: 'ARG' }, COALESCE: { n: [2, 20], ret: 'ARG' }, NULLIF: { n: [2, 2], ret: 'ARG' },
  GREATEST: { n: [1, 20], ret: 'ARG' }, LEAST: { n: [1, 20], ret: 'ARG' },
  TO_CHAR: { n: [1, 2], ret: 'VARCHAR2' }, TO_NUMBER: { n: [1, 2], ret: 'NUMBER' }, TO_DATE: { n: [1, 2], ret: 'DATE' },
  EXTRACT: { n: [2, 2], ret: 'NUMBER' }, ADD_MONTHS: { n: [2, 2], ret: 'DATE' }, MONTHS_BETWEEN: { n: [2, 2], ret: 'NUMBER' }, NEXT_DAY: { n: [2, 2], ret: 'DATE' },
  COUNT: { n: [1, 1], ret: 'NUMBER' }, SUM: { n: [1, 1], ret: 'NUMBER' }, AVG: { n: [1, 1], ret: 'NUMBER' },
  MIN: { n: [1, 1], ret: 'ARG' }, MAX: { n: [1, 1], ret: 'ARG' }, LISTAGG: { n: [1, 2], ret: 'VARCHAR2' },
  STDDEV: { n: [1, 1], ret: 'NUMBER' }, VARIANCE: { n: [1, 1], ret: 'NUMBER' }, MEDIAN: { n: [1, 1], ret: 'NUMBER' }, GROUPING: { n: [1, 1], ret: 'NUMBER' }, GROUPING_ID: { n: [1, 10], ret: 'NUMBER' },
  SYS_CONNECT_BY_PATH: { n: [2, 2], ret: 'VARCHAR2' }, CONNECT_BY_ROOT: { n: [1, 1], ret: 'ARG' },
  ROW_NUMBER: { n: [0, 0], ret: 'NUMBER' }, RANK: { n: [0, 0], ret: 'NUMBER' }, DENSE_RANK: { n: [0, 0], ret: 'NUMBER' }, NTILE: { n: [1, 1], ret: 'NUMBER' },
  LAG: { n: [1, 3], ret: 'ARG' }, LEAD: { n: [1, 3], ret: 'ARG' }, FIRST_VALUE: { n: [1, 1], ret: 'ARG' }, LAST_VALUE: { n: [1, 1], ret: 'ARG' },
};
const WINDOW_ONLY = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'LAG', 'LEAD', 'FIRST_VALUE', 'LAST_VALUE']);
/** 只在分组查询里有意义：某一列在当前这行是不是被汇总掉了 */
export const GROUPING_FUNCS = new Set(['GROUPING', 'GROUPING_ID']);
/** 层次查询的伪列与专用函数，由 CONNECT BY 算子逐行算好 */
export const HIER_COLS = new Set(['LEVEL', 'CONNECT_BY_ISLEAF', 'CONNECT_BY_ISCYCLE']);
export const HIER_FUNCS = new Set(['SYS_CONNECT_BY_PATH', 'CONNECT_BY_ROOT']);
/** PRIOR 列用这个前缀当表名，于是「上级的列」和「本行的列」有各自的槽位 */
export const PRIOR = 'PRIOR ';
const NEED_ORDER = new Set(['ROW_NUMBER', 'RANK', 'DENSE_RANK', 'NTILE', 'LAG', 'LEAD']);
export const FUNCTION_NAMES = Object.keys(FUNCS);

const CN: Record<string, string> = { NUMBER: '数字', VARCHAR2: '字符串', DATE: '日期', BOOL: '条件', NULL: 'NULL' };
const err = (e: Expr, m: string, hint = '', code = '') => new SqlError(m, e.pos, e.end, hint, code);

/** 名称解析 + 类型检查 + 隐式转换。返回的新表达式里每个列都带上了表别名。 */
export function bind(root: Expr, scope: Scope, env: BindEnv = {}): Expr {
  const conv = (e: Expr, name: string, type: ExprType): Expr => ({ k: 'fn', name, args: [e], implicit: true, type, pos: e.pos, end: e.end });

  /** Oracle 的比较规则：字符串遇到数字转数字，遇到日期转日期。列在字符串一侧时，索引就此失效。 */
  const coerce = (l: Expr, r: Expr): [Expr, Expr] => {
    const a = l.type!, b = r.type!;
    if (a === 'BOOL' || b === 'BOOL') throw err(a === 'BOOL' ? l : r, '条件表达式不能参与比较', '直接写条件本身即可，例如 WHERE a > 1。', 'ORA-00933');
    if (a === b || a === 'NULL' || b === 'NULL') return [l, r];
    const to = (e: Expr, t: ExprType): Expr => {
      if (e.type === t) return e;
      if (e.type === 'VARCHAR2' && t === 'NUMBER') {
        if (e.k === 'lit') {
          const n = parseNum(e.v);
          if (n === null) throw err(e, `'${e.v}' 无法转换成数字`, '数字列要和数字比较；检查是不是写错了列。', 'ORA-01722');
          return { ...e, v: n, type: 'NUMBER' };
        }
        return conv(e, 'TO_NUMBER', 'NUMBER');
      }
      if (e.type === 'VARCHAR2' && t === 'DATE') {
        if (e.k === 'lit') {
          if (!isDate(String(e.v))) throw err(e, `'${e.v}' 无法转换成日期`, "日期写成 DATE '2024-01-31'。", 'ORA-01861');
          return { ...e, type: 'DATE' };
        }
        return conv(e, 'TO_DATE', 'DATE');
      }
      throw err(e, `${CN[e.type!]}和${CN[t]}不能直接比较`, '用 TO_CHAR、TO_DATE 或 TO_NUMBER 转成同一种类型。', 'ORA-00932');
    };
    const target: ExprType = a === 'DATE' || b === 'DATE' ? 'DATE' : 'NUMBER';
    return [to(l, target), to(r, target)];
  };
  const wantBool = (e: Expr, where: string) => {
    if (e.type !== 'BOOL') throw err(e, `${where}需要一个条件，这里却是${CN[e.type!]}`, '补上比较，例如 = 1 或 IS NOT NULL。', 'ORA-00920');
  };
  const wantVal = (e: Expr) => { if (e.type === 'BOOL') throw err(e, '这里需要一个值，而不是条件', '可以用 CASE WHEN 条件 THEN 1 ELSE 0 END 把条件变成值。', 'ORA-00923'); };

  return mapExpr(root, (e): Expr => {
    switch (e.k) {
      case 'lit': return { ...e, type: e.type ?? (e.v === null ? 'NULL' : typeof e.v === 'number' ? 'NUMBER' : 'VARCHAR2') };
      case 'star': throw err(e, '* 只能单独出现在 SELECT 列表或 COUNT(*) 里', '', 'ORA-00936');
      case 'col': {
        if (e.outer) return e; // 已经绑定过的外层列
        if (e.name === 'SYSDATE' && !e.table) return { k: 'lit', v: today(), type: 'DATE', pos: e.pos, end: e.end };
        if (e.plus && !env.plus) throw err(e, '(+) 只能写在 WHERE 的连接条件里', '新代码建议直接用 LEFT JOIN … ON，意思更清楚。', 'ORA-30563');
        if (e.name === 'ROWNUM' && !e.table) {
          if (env.rownum) return { ...e, type: 'NUMBER' };
          throw err(e, 'ROWNUM 在这里只支持写成 WHERE ROWNUM <= n', '它必须和其他条件用 AND 并列；想取前 n 名请用 FETCH FIRST n ROWS ONLY。');
        }
        if (env.hier && !e.table && HIER_COLS.has(e.name)) return { ...e, type: 'NUMBER' };
        const same = !e.table && env.merged?.get(e.name);
        if (same) return { ...same, pos: e.pos, end: e.end };
        const rels = e.table ? scope.filter((r) => r.alias === e.table) : scope;
        if (!rels.some((r) => r.columns.some((c) => c.name === e.name))) {
          const o = env.outer?.(e);
          if (o?.k === 'col') return { ...o, pos: e.pos, end: e.end, outer: true };
        }
        if (e.table && !rels.length) {
          const orig = scope.find((r) => r.name === e.table);
          const s = orig?.alias ?? suggest(e.table, scope.map((r) => r.alias));
          throw err(e, `找不到表或别名 ${e.table}`, orig ? `表 ${e.table} 已经起了别名，请改用 ${orig.alias}.${e.name}。` : s ? `你是不是想写 ${s}.${e.name}？` : 'FROM 子句里没有它。', 'ORA-00904');
        }
        const hits = rels.flatMap((r) => r.columns.filter((c) => c.name === e.name).map((c) => ({ r, c })));
        if (hits.length > 1) throw err(e, `列 ${e.name} 有歧义：${hits.map((h) => h.r.alias).join('、')} 里都有它`, `加上表别名，例如 ${hits[0].r.alias}.${e.name}。`, 'ORA-00918');
        if (!hits.length) {
          if (HIER_COLS.has(e.name) && !e.table) throw err(e, `${e.name} 只能用在层次查询里`, '层次查询要有 CONNECT BY，例如 START WITH mgr IS NULL CONNECT BY PRIOR empno = mgr。', 'ORA-01788');
          const s = suggest(e.name, rels.flatMap((r) => r.columns.map((c) => c.name)));
          throw err(e, `列 ${e.name} 不存在`, s ? `你是不是想写 ${s}？` : /[一-鿿]/.test(e.name) || !scope.length ? '如果它是字符串，请用英文单引号包住。' : `可用的列：${rels.flatMap((r) => r.columns.map((c) => c.name)).slice(0, 12).join('、')}`, 'ORA-00904');
        }
        return { ...e, table: hits[0].r.alias, type: hits[0].c.type };
      }
      case 'bin': {
        if (e.op === 'AND' || e.op === 'OR') { wantBool(e.l, e.op + ' 左边'); wantBool(e.r, e.op + ' 右边'); return { ...e, type: 'BOOL' }; }
        if (e.op === '||') { wantVal(e.l); wantVal(e.r); return { ...e, type: 'VARCHAR2' }; }
        if ('+-*/'.includes(e.op)) {
          wantVal(e.l); wantVal(e.r);
          const a = e.l.type!, b = e.r.type!;
          if (a === 'DATE' || b === 'DATE') {
            if (e.op === '-' && a === 'DATE' && b === 'DATE') return { ...e, type: 'NUMBER' };
            if ((e.op === '+' || (e.op === '-' && a === 'DATE')) && a !== b && a !== 'VARCHAR2' && b !== 'VARCHAR2') return { ...e, type: 'DATE' };
            throw err(e, '日期只能加减天数，或与日期相减', '', 'ORA-00975');
          }
          const num = (x: Expr) => (x.type === 'VARCHAR2' ? conv(x, 'TO_NUMBER', 'NUMBER') : x);
          return { ...e, l: num(e.l), r: num(e.r), type: 'NUMBER' };
        }
        const [l, r] = coerce(e.l, e.r);
        return { ...e, l, r, type: 'BOOL' };
      }
      case 'un':
        if (e.op === 'NOT') { wantBool(e.e, 'NOT 后面'); return { ...e, type: 'BOOL' }; }
        wantVal(e.e);
        if (e.op === 'PRIOR') {
          if (!env.hier) throw err(e, 'PRIOR 只能用在层次查询里', '先写 CONNECT BY，例如 CONNECT BY PRIOR empno = mgr。', 'ORA-01788');
          return mapExpr(e.e, (x) => (x.k === 'col' && x.table && !x.outer && !x.table.startsWith(PRIOR) ? { ...x, table: PRIOR + x.table } : x));
        }
        if (e.e.type === 'DATE') throw err(e, '日期前面不能加负号', '', 'ORA-00932');
        return { ...e, e: e.e.type === 'VARCHAR2' ? conv(e.e, 'TO_NUMBER', 'NUMBER') : e.e, type: 'NUMBER' };
      case 'in': {
        let l = e.e;
        const list = e.list.map((x) => { const [a, b] = coerce(e.e, x); if (a !== e.e) l = a; return b; });
        // 列被转换过时，其余列表项也要用同一种类型重新对齐
        return { ...e, e: l, list: l === e.e ? list : list.map((x) => coerce(l, x)[1]), type: 'BOOL' };
      }
      case 'between': {
        const [a, lo] = coerce(e.e, e.lo);
        const [b, hi] = coerce(a, e.hi);
        return { ...e, e: b, lo: b === a ? lo : coerce(b, lo)[1], hi, type: 'BOOL' };
      }
      case 'like': wantVal(e.e); wantVal(e.pat); return { ...e, type: 'BOOL' };
      case 'isnull': wantVal(e.e); return { ...e, type: 'BOOL' };
      case 'case': {
        for (const w of e.whens) { wantBool(w.c, 'WHEN 后面'); wantVal(w.v); }
        const types = [...e.whens.map((w) => w.v), ...(e.els ? [e.els] : [])];
        const known = types.filter((x) => x.type !== 'NULL');
        const bad = known.find((x) => x.type !== known[0].type);
        if (bad) throw err(bad, `CASE 各分支类型不一致：${CN[known[0].type!]}和${CN[bad.type!]}`, '用 TO_CHAR 统一成字符串，或统一成数字。', 'ORA-00932');
        return { ...e, type: known[0]?.type ?? 'NULL' };
      }
      case 'sub': {
        if (e.id !== undefined) return e;
        if (!env.sub) throw err(e, '这里不能使用子查询', '把它挪到 WHERE、SELECT 列表或 FROM 里。', 'ORA-22818');
        const s = env.sub(e);
        if (e.pick && s.types.length !== e.pick.of) throw err(e, `左边有 ${e.pick.of} 列，子查询返回了 ${s.types.length} 列`, '两边的列数要一致，按顺序逐列赋值。', s.types.length < e.pick.of ? 'ORA-00947' : 'ORA-00913');
        if (e.kind !== 'exists' && !e.xs && !e.pick && s.types.length !== 1) throw err(e, `子查询应当只返回 1 列，这里返回了 ${s.types.length} 列`, '', s.types.length ? 'ORA-00913' : 'ORA-00936');
        let x = e.x;
        if (e.xs) {
          const { xs } = e;
          if (xs.length !== s.types.length) throw err(e, `左边有 ${xs.length} 列，子查询返回了 ${s.types.length} 列`, '两边的列数要一致，按顺序逐列比较。', s.types.length < xs.length ? 'ORA-00947' : 'ORA-00913');
          return {
            ...e, id: s.id, refs: s.refs, type: 'BOOL', xs: xs.map((v, i) => {
              wantVal(v);
              const probe: Expr = { k: 'col', name: '子查询列', type: s.types[i], pos: e.pos, end: e.end };
              const [a, b] = coerce(v, probe);
              if (b !== probe) throw err(v, `第 ${i + 1} 列是${CN[v.type!]}，和子查询返回的${CN[s.types[i]]}类型不同`, '在子查询里用 TO_NUMBER 或 TO_CHAR 转成同一种类型。', 'ORA-00932');
              return a;
            }),
          };
        }
        if (x) {
          wantVal(x);
          // 用一个同类型的占位列来推导隐式转换规则
          const probe: Expr = { k: 'col', name: '子查询列', type: s.types[0], pos: e.pos, end: e.end };
          const [a, b] = coerce(x, probe);
          if (b !== probe) throw err(e, `${CN[x.type!]}和子查询返回的${CN[s.types[0]]}类型不同`, '在子查询里用 TO_NUMBER 或 TO_CHAR 转成同一种类型。', 'ORA-00932');
          x = a;
        }
        return { ...e, x, id: s.id, refs: s.refs, type: e.kind === 'scalar' ? s.types[e.pick?.at ?? 0] : 'BOOL' };
      }
      case 'fn': {
        const f = FUNCS[e.name];
        if (!f) {
          const s = suggest(e.name, FUNCTION_NAMES);
          throw err(e, `不认识的函数 ${e.name}`, s ? `你是不是想写 ${s}？` : `目前支持：${FUNCTION_NAMES.join('、')}`, 'ORA-00904');
        }
        if (!e.star && (e.args.length < f.n[0] || e.args.length > f.n[1]))
          throw err(e, `函数 ${e.name} 需要 ${f.n[0] === f.n[1] ? f.n[0] : `${f.n[0]}~${f.n[1]}`} 个参数，这里给了 ${e.args.length} 个`, '', e.args.length < f.n[0] ? 'ORA-00938' : 'ORA-00939');
        e.args.forEach(wantVal);
        if (e.cast) {
          const { type } = e.cast, from = e.args[0].type;
          if ((from === 'DATE' && type === 'NUMBER') || (from === 'NUMBER' && type === 'DATE')) throw err(e, `${CN[from]}不能转换成${CN[type]}`, '先用 TO_CHAR 转成字符串。', 'ORA-00932');
          return { ...e, type };
        }
        if (WINDOW_ONLY.has(e.name) && !e.over) throw err(e, `${e.name} 是窗口函数，后面要跟 OVER (…)`, `例如 ${e.name}(${e.args.length ? '列' : ''}) OVER (PARTITION BY 部门 ORDER BY 工资 DESC)。`, 'ORA-30484');
        if (e.over) {
          if (!WINDOW_ONLY.has(e.name) && !AGGS.has(e.name)) throw err(e, `${e.name} 不能当窗口函数用`, '', 'ORA-00923');
          if (e.name === 'LISTAGG') throw err(e, 'LISTAGG 暂不支持当窗口函数用', '先在子查询里 GROUP BY 拼好，再连接回来。', 'ORA-00923');
          if (NEED_ORDER.has(e.name) && !e.over.order.length) throw err(e, `${e.name} 的 OVER 里必须有 ORDER BY`, '没有顺序就谈不上名次和前后行。', 'ORA-30485');
          if (e.over.order.length && e.distinct) throw err(e, '带 ORDER BY 的窗口里不能用 DISTINCT', '', 'ORA-30487');
          [...e.over.partition, ...e.over.order.map((o) => o.e)].forEach(wantVal);
        }
        if (HIER_FUNCS.has(e.name) && !env.hier) throw err(e, `${e.name} 只能用在层次查询里`, '层次查询要有 CONNECT BY。', 'ORA-01788');
        if (e.name === 'SYS_CONNECT_BY_PATH' && (e.args[1].k !== 'lit' || typeof e.args[1].v !== 'string')) throw err(e.args[1], 'SYS_CONNECT_BY_PATH 的第二个参数要写成字符串常量', "例如 SYS_CONNECT_BY_PATH(ename, '/')。", 'ORA-30003');
        e.within?.forEach((o) => wantVal(o.e));
        const a0 = e.args[0];
        let args = e.args;
        if (e.name === 'ROUND' && a0.type === 'DATE') return { ...e, type: 'DATE' };
        if (['SUM', 'AVG', 'STDDEV', 'VARIANCE', 'MEDIAN', 'ROUND', 'CEIL', 'FLOOR', 'ABS', 'SIGN', 'MOD', 'POWER', 'SQRT'].includes(e.name)) {
          const bad = e.args.find((x) => x.type === 'DATE');
          if (bad) throw err(bad, `${e.name} 不能用在日期上`, '', 'ORA-00932');
          args = args.map((x) => (x.type === 'VARCHAR2' ? conv(x, 'TO_NUMBER', 'NUMBER') : x));
        }
        if (e.name === 'ROUND') return { ...e, args, type: 'NUMBER' };
        if (['TRUNC'].includes(e.name) && a0.type === 'VARCHAR2') args = [conv(a0, 'TO_NUMBER', 'NUMBER'), ...args.slice(1)];
        if (['ADD_MONTHS', 'EXTRACT', 'MONTHS_BETWEEN', 'LAST_DAY', 'NEXT_DAY'].includes(e.name)) {
          const d = e.name === 'EXTRACT' ? e.args[1] : a0;
          if (d.type === 'NUMBER') throw err(d, `${e.name} 需要日期`, '', 'ORA-00932');
        }
        if (e.name === 'DECODE' || e.name === 'NVL2') {
          // DECODE(x, 值1, 结果1, 值2, 结果2, …, 默认)；NVL2(x, 非空时, 为空时)
          const dec = e.name === 'DECODE';
          const isKey = (i: number) => dec && i % 2 === 1 && i < args.length - 1;
          args = args.map((x, i) => {
            if (!isKey(i)) return x;
            const [l, r] = coerce(a0, x);
            if (l !== a0) throw err(x, `DECODE 要比较的值是${CN[x.type!]}，和${CN[a0.type!]}类型不同`, '写成和第一个参数相同的类型。', 'ORA-00932');
            return r;
          });
          const outs = args.filter((x, i) => i > 0 && !isKey(i) && x.type !== 'NULL');
          const bad = outs.find((x) => x.type !== outs[0].type);
          if (bad) throw err(bad, `${e.name} 的各个结果类型不一致：${CN[outs[0].type!]}和${CN[bad.type!]}`, '用 TO_CHAR 统一成字符串，或统一成数字。', 'ORA-00932');
          return { ...e, args, type: outs[0]?.type ?? 'NULL' };
        }
        if (['NVL', 'COALESCE', 'GREATEST', 'LEAST', 'NULLIF'].includes(e.name)) {
          const known = e.args.filter((x) => x.type !== 'NULL');
          const bad = known.find((x) => x.type !== known[0].type);
          if (bad) throw err(bad, `${e.name} 的参数类型不一致：${CN[known[0].type!]}和${CN[bad.type!]}`, '先用 TO_CHAR 或 TO_NUMBER 统一类型。', 'ORA-01722');
          return { ...e, args, type: known[0]?.type ?? 'NULL' };
        }
        return { ...e, args, type: f.ret === 'ARG' ? args[0].type : f.ret };
      }
    }
  });
}

// ---------- 编译成闭包 ----------
export type Fn = (row: Row) => any;
/** 运行期环境：外层查询的当前行，以及执行子查询的能力。 */
export interface RunEnv {
  outer?: { row: Row; schema: Slot[] };
  runSub?: (id: number, outer: { row: Row; schema: Slot[] }, limit: number) => Row[];
}
export const str = (v: Value) => (v === null ? '' : String(v));

/** 把 LIKE 模式拆成一个个记号：'%'、'_' 是通配符，其余是原样匹配的字符。 */
function likeParts(pat: string, esc?: string): { c: string; wild: boolean }[] {
  const out: { c: string; wild: boolean }[] = [];
  const cs = [...pat];
  for (let i = 0; i < cs.length; i++) {
    if (cs[i] !== esc) { out.push({ c: cs[i], wild: cs[i] === '%' || cs[i] === '_' }); continue; }
    const n = cs[++i];
    if (n !== '%' && n !== '_' && n !== esc) throw new SqlError(`LIKE 模式里的转义符 ${esc} 用错了位置`, 0, 1, '转义符后面只能跟 %、_ 或它自己。', 'ORA-01424');
    out.push({ c: n, wild: false });
  }
  return out;
}
/** 第一个通配符之前的固定前缀；索引靠它定位起点。 */
export function likePrefix(pat: string, esc?: string): string {
  let s = '';
  for (const p of likeParts(pat, esc)) { if (p.wild) break; s += p.c; }
  return s;
}
export function likeRegex(pat: string, esc?: string): RegExp {
  let s = '';
  for (const { c, wild } of likeParts(pat, esc)) s += !wild ? c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') : c === '%' ? '[\\s\\S]*' : '[\\s\\S]';
  return new RegExp(`^${s}$`, 'u');
}

function addMonths(d: string, n: number): string {
  const [y, m, day] = d.split('-').map(Number);
  const last = (yy: number, mm: number) => new Date(Date.UTC(yy, mm + 1, 0)).getUTCDate();
  const t = y * 12 + (m - 1) + Math.trunc(n);
  const yy = Math.floor(t / 12), mm = t % 12;
  // Oracle 规则：月末加月仍是月末
  const nd = day === last(y, m - 1) ? last(yy, mm) : Math.min(day, last(yy, mm));
  return fromDay(Date.UTC(yy, mm, nd) / 864e5);
}

type Cmp = (a: string | number, b: string | number) => boolean;
const COMPARE: Record<string, Cmp> = { '=': (a, b) => a === b, '<>': (a, b) => a !== b, '<': (a, b) => a < b, '>': (a, b) => a > b, '<=': (a, b) => a <= b, '>=': (a, b) => a >= b };
const compare = (op: string): Cmp => COMPARE[op];

/** LPAD / RPAD：补到 n 个字符；n 不够长就截断，不是正数则为空。 */
function pad(s: string, n: number, p: string, left: boolean): string {
  const cs = [...s], room = Math.trunc(n) - cs.length;
  if (n < 1) return '';
  if (n > 4000) n = 4000;
  if (room <= 0) return cs.slice(0, Math.trunc(n)).join('');
  const ps = [...p], fill = Array.from({ length: Math.min(room, 4000) }, (_, i) => ps[i % ps.length]).join('');
  return left ? fill + s : s + fill;
}
/** 从 pos 起找第 nth 次出现；pos 为负时从末尾往前找。返回从 1 开始的位置，找不到为 0。 */
function instr(s: string, t: string, pos = 1, nth = 1): number {
  pos = Math.trunc(pos); nth = Math.trunc(nth);
  if (!pos) return 0;
  const cs = [...s], ts = [...t], step = pos > 0 ? 1 : -1;
  for (let i = pos > 0 ? pos - 1 : Math.min(cs.length + pos, cs.length - ts.length); i >= 0 && i + ts.length <= cs.length; i += step)
    if (ts.every((c, k) => cs[i + k] === c) && --nth === 0) return i + 1;
  return 0;
}
/** CAST 到目标类型；数字按精度四舍五入，字符串按长度截断。 */
function cast(v: Value, t: NonNullable<(Expr & { k: 'fn' })['cast']>, from: ExprType): Value {
  if (v === null) return null;
  if (t.type === 'DATE') return from === 'DATE' ? v : charToDate(String(v));
  if (t.type === 'VARCHAR2') return [...String(v)].slice(0, t.size).join('') || null;
  const n = parseNum(v);
  if (n === null) throw new SqlError(`“${v}”无法转换成数字`, 0, 1, '', 'ORA-01722');
  if (t.scale === undefined) return n;
  const r = roundNum(n, t.scale);
  if (t.prec !== undefined && Math.abs(r) >= 10 ** (t.prec - t.scale)) throw new SqlError(`${n} 超出了 ${typeText(t)} 的精度`, 0, 1, '', 'ORA-01438');
  return r;
}

/** 四个正则函数。模式通常是常量，编译一次反复用。 */
function regexFn(e: Expr & { k: 'fn' }, a: Fn[], here: <A extends any[]>(f: (...v: A) => Value) => (...v: A) => Value): Fn {
  let key = '', re = /^/;
  const rx = (p: Value, flags: Value | undefined) => { const k = `${flags ?? ''}/${p}`; if (k !== key) { re = sqlRegex(String(p), String(flags ?? ''), true); key = k; } re.lastIndex = 0; return re; };
  const nn = (s: string) => (s === '' ? null : s);
  const rep = e.name === 'REGEXP_REPLACE', fi = { REGEXP_LIKE: 2, REGEXP_SUBSTR: 4, REGEXP_REPLACE: 5, REGEXP_COUNT: 3 }[e.name]!;
  const run = here((vs: Value[]): any => {
    const [s0, p] = vs;
    if (s0 === null || p === null) return rep ? s0 : null;
    if (vs.some((v, i) => v === null && !(rep && i === 2))) return null;
    const s = String(s0), r = rx(p, vs[fi]);
    if (e.name === 'REGEXP_LIKE') return r.test(s) as any;
    const from = Math.max(1, Number(vs[rep ? 3 : 2] ?? 1)) - 1, head = s.slice(0, from), tail = s.slice(from);
    if (e.name === 'REGEXP_COUNT') return [...tail.matchAll(r)].length;
    if (!rep) return nn([...tail.matchAll(r)][Number(vs[3] ?? 1) - 1]?.[0] ?? '');
    const nth = Number(vs[4] ?? 0), to = String(vs[2] ?? '');
    let k = 0;
    // 替换串里用 \1 引用分组；回调参数里，分组之后紧跟着匹配位置（数字）
    return nn(head + tail.replace(r, (m, ...g) => (nth && ++k !== nth ? m : to.replace(/\\(\d)/g, (_, d) => (d === '0' ? m : d <= g.findIndex((x) => typeof x === 'number') ? g[d - 1] ?? '' : '')))));
  });
  return (w) => run(a.map((f) => f(w) as Value));
}

/**
 * 把绑定好的表达式编译成闭包。先查槽位：若当前行里已经有这个表达式的结果
 * （比如聚合算子算好的 COUNT(*)），直接取值，否则递归编译。
 */
export function compile(e: Expr, schema: Slot[], env: RunEnv = {}): Fn {
  const idx = schema.findIndex((s) => s.key === exprText(e));
  if (idx >= 0) return (r) => r[idx];
  const c = (x: Expr) => compile(x, schema, env);
  switch (e.k) {
    case 'lit': { const v = e.v; return () => v; }
    case 'col': {
      if (e.outer) {
        const o = env.outer;
        const k = o ? o.schema.findIndex((s) => s.key === exprText(e)) : -1;
        // 规划阶段的试编译没有外层行，只检查形式
        return () => (k >= 0 ? o!.row[k] : null);
      }
      if (e.name === 'ROWNUM' && !e.table) throw err(e, '分组或去重之后没有 ROWNUM 了', 'ROWNUM 是取数时逐行编的号。先在子查询里取出它，再到外层分组。', 'ORA-00979');
      throw err(e, `列 ${exprText(e)} 在这里不可用`, '用了分组以后，只能引用 GROUP BY 里的列，或用聚合函数把它包起来。', 'ORA-00979');
    }
    case 'star': throw err(e, '* 用错了位置');
    case 'bin': {
      const l = c(e.l), r = c(e.r);
      switch (e.op) {
        case 'AND': return (w) => { const a = l(w); if (a === false) return false; const b = r(w); return b === false ? false : a === null || b === null ? null : true; };
        case 'OR': return (w) => { const a = l(w); if (a === true) return true; const b = r(w); return b === true ? true : a === null || b === null ? null : false; };
        case '||': return (w) => str(l(w)) + str(r(w)) || null;
        case '+': case '-': case '*': case '/': {
          const op = e.op, ld = e.l.type === 'DATE', rd = e.r.type === 'DATE';
          return (w) => {
            let a = l(w), b = r(w);
            if (a === null || b === null) return null;
            if (ld) a = toDay(a);
            if (rd) b = toDay(b);
            if (op === '/' && b === 0) throw err(e, '除数为 0', '用 NULLIF(除数, 0) 可以避免这个错误。', 'ORA-01476');
            const v = op === '+' ? a + b : op === '-' ? a - b : op === '*' ? a * b : a / b;
            if (!Number.isFinite(v)) throw err(e, '计算结果超出数字范围', '', 'ORA-01426');
            return ld !== rd ? fromDay(Math.floor(v)) : cleanNumber(v);
          };
        }
      }
      const test = compare(e.op);
      return (w) => { const a = l(w), b = r(w); return a === null || b === null ? null : test(a, b); };
    }
    case 'un': {
      const f = c(e.e);
      return e.op === 'NOT' ? (w) => { const v = f(w); return v === null ? null : !v; } : (w) => { const v = f(w); return v === null ? null : -v; };
    }
    case 'in': {
      const f = c(e.e), list = e.list.map(c), not = e.not;
      return (w) => {
        const v = f(w);
        if (v === null) return null;
        let unknown = false;
        for (const g of list) { const x = g(w); if (x === null) unknown = true; else if (x === v) return !not; }
        return unknown ? null : not;
      };
    }
    case 'between': {
      const f = c(e.e), lo = c(e.lo), hi = c(e.hi), not = e.not;
      return (w) => {
        const v = f(w), a = lo(w), b = hi(w);
        const x = v === null || a === null ? null : v >= a, y = v === null || b === null ? null : v <= b;
        const res = x === false || y === false ? false : x === null || y === null ? null : true;
        return res === null ? null : not ? !res : res;
      };
    }
    case 'like': {
      const f = c(e.e), p = c(e.pat), not = e.not;
      let last: string | null = null, re = /^$/;
      return (w) => {
        const v = f(w), q = p(w);
        if (v === null || q === null) return null;
        if (q !== last) { last = String(q); re = likeRegex(last, e.esc); }
        return re.test(String(v)) !== not;
      };
    }
    case 'isnull': { const f = c(e.e), not = e.not; return (w) => (f(w) === null) !== not; }
    case 'case': {
      const ws = e.whens.map((x) => [c(x.c), c(x.v)] as const), els = e.els ? c(e.els) : () => null;
      return (w) => { for (const [k, v] of ws) if (k(w) === true) return v(w); return els(w); };
    }
    case 'sub': {
      const xs = (e.xs ?? (e.x ? [e.x] : [])).map(c), x = xs[0];
      const refs = e.refs!.map(c); // 顺带检查：分组之后，相关列必须仍然可用
      // 同样的外层取值不必重复执行，Oracle 的 FILTER 也有这样的缓存
      const cache = new Map<string, { rows: Row[]; set?: Set<Value>; hasNull?: boolean }>();
      const test = compare(e.op ?? '=');
      const tuple = (v: Row) => JSON.stringify(v);
      const { kind, not, id } = e;
      return (w) => {
        const key = JSON.stringify(refs.map((f) => f(w)));
        let hit = cache.get(key);
        if (!hit) {
          const o = env.outer;
          hit = { rows: env.runSub!(id!, { row: o ? [...w, ...o.row] : w, schema: o ? [...schema, ...o.schema] : schema }, kind === 'exists' ? 1 : kind === 'scalar' ? 2 : Infinity) };
          if (e.xs) { hit.set = new Set(hit.rows.map(tuple)); hit.hasNull = hit.rows.some((r) => r.includes(null)); }
          else if (kind === 'in') { hit.set = new Set(hit.rows.map((r) => r[0])); hit.hasNull = hit.set.delete(null); }
          if (cache.size < 5000) cache.set(key, hit);
        }
        if (kind === 'exists') return hit.rows.length > 0 !== not;
        if (kind === 'scalar') {
          if (hit.rows.length > 1) throw err(e, '子查询返回了多行，这里只能接受一行', '加上更严格的条件，或用 MAX、MIN 聚合成一行；如果本意是“属于其中之一”，请改用 IN。', 'ORA-01427');
          return hit.rows.length ? hit.rows[0][e.pick?.at ?? 0] : null;
        }
        if (e.xs) {
          const v = xs.map((f) => f(w) as Value);
          if (!hit.hasNull && !v.includes(null)) return hit.set!.has(tuple(v)) !== not;
          // 有 NULL 参与：逐行比较，只要有一列确定不等，这一行就确定不匹配
          let unknown = false;
          for (const r of hit.rows) {
            if (r.some((y, i) => y !== null && v[i] !== null && y !== v[i])) continue;
            if (r.includes(null) || v.includes(null)) unknown = true; else return !not;
          }
          return unknown ? null : not;
        }
        const v = x(w) as Value;
        if (kind === 'any' || kind === 'all') {
          // 空集：ANY 为假，ALL 为真；NULL 只有在结果还没定下来时才起作用
          let unknown = false;
          for (const [y] of hit.rows) {
            if (v === null || y === null) unknown = true;
            else if (test(v, y) === (kind === 'any')) return kind === 'any';
          }
          return unknown ? null : kind === 'all';
        }
        if (!hit.set!.size && !hit.hasNull) return not;
        if (v === null) return null;
        if (hit.set!.has(v)) return !not;
        return hit.hasNull ? null : not;
      };
    }
    case 'fn': {
      if (e.over) throw err(e, `窗口函数 ${e.name} 只能写在 SELECT 列表或 ORDER BY 里`, '要按它的结果过滤，先放进子查询：SELECT * FROM (SELECT …, ROW_NUMBER() OVER (…) rn FROM …) WHERE rn = 1。', 'ORA-30483');
      if (GROUPING_FUNCS.has(e.name)) throw err(e, `${e.name} 只能用在分组查询里`, '参数要是 GROUP BY 里的列，一般和 ROLLUP、CUBE 配合使用。', 'ORA-00979');
      if (AGGS.has(e.name)) throw err(e, `这里不能使用聚合函数 ${e.name}`, 'WHERE 在分组之前执行；对分组结果的过滤要写在 HAVING 里。', 'ORA-00934');
      const a = e.args.map(c);
      const strict = (f: (...v: any[]) => Value): Fn => (w) => {
        const vs: Value[] = [];
        for (const g of a) { const v = g(w); if (v === null) return null; vs.push(v); }
        return f(...vs);
      };
      /** 格式化函数抛出的错误不知道自己在 SQL 的哪里，在这里补上位置 */
      const here = <A extends any[]>(f: (...v: A) => Value) => (...v: A): Value => {
        try { return f(...v); } catch (x) { if (x instanceof SqlError && x.pos === 0 && x.end <= 1) { x.pos = e.pos; x.end = e.end; } throw x; }
      };
      const isD = e.args[0]?.type === 'DATE';
      const nn = (s: string) => (s === '' ? null : s);
      switch (e.name) {
        case 'UPPER': return strict((s) => str(s).toUpperCase());
        case 'LOWER': return strict((s) => str(s).toLowerCase());
        case 'TRIM': return strict((s) => nn(str(s).trim()));
        case 'LENGTH': return strict((s) => [...str(s)].length);
        case 'SUBSTR': return strict((s, p, n) => {
          const ch = [...str(s)];
          const st = p > 0 ? p - 1 : p < 0 ? ch.length + p : 0;
          return st < 0 ? null : nn(ch.slice(st, n === undefined ? undefined : st + Math.max(0, n)).join(''));
        });
        case 'INSTR': return strict((s, t, p, n) => instr(str(s), str(t), p, n));
        case 'CONCAT': return (w) => nn(str(a[0](w)) + str(a[1](w)));
        case 'REPLACE': return (w) => { const s = a[0](w), f = a[1](w); return s === null ? null : f === null ? s : nn(str(s).split(str(f)).join(str(a[2](w)))); };
        case 'LPAD': return strict((s, n, p) => nn(pad(str(s), n, str(p ?? ' '), true)));
        case 'RPAD': return strict((s, n, p) => nn(pad(str(s), n, str(p ?? ' '), false)));
        case 'LTRIM': case 'RTRIM': return strict((s, set = ' ') => {
          // 第二个参数是「要去掉的字符集合」，不是一个整体的前缀
          const cs = [...str(s)], drop = new Set([...str(set)]);
          let i = 0, j = cs.length;
          if (e.name === 'LTRIM') while (i < j && drop.has(cs[i])) i++; else while (j > i && drop.has(cs[j - 1])) j--;
          return nn(cs.slice(i, j).join(''));
        });
        case 'INITCAP': return strict((s) => str(s).toLowerCase().replace(/[\p{L}\p{N}]+/gu, (x) => x[0].toUpperCase() + x.slice(1)));
        case 'POWER': case 'SQRT': return strict((n, p = 0.5) => {
          const v = n ** p;
          if (!Number.isFinite(v)) throw err(e, Number.isNaN(v) ? '负数不能开方或取小数次幂' : '计算结果超出数字范围', '', Number.isNaN(v) ? 'ORA-01428' : 'ORA-01426');
          return cleanNumber(v);
        });
        case 'NVL2': return (w) => (a[0](w) !== null ? a[1](w) : a[2](w));
        // DECODE 认为 NULL 等于 NULL，这一点和 = 不同
        case 'DECODE': return (w) => {
          const x = a[0](w);
          let i = 1;
          for (; i + 1 < a.length; i += 2) if (a[i](w) === x) return a[i + 1](w);
          return i < a.length ? a[i](w) : null;
        };
        case 'LAST_DAY': return strict((d) => { const [y, m] = d.split('-').map(Number); return fromDay(Date.UTC(y, m, 0) / 864e5); });
        case 'ROUND': return strict(here((v, d) => (isD ? roundDate(v, d) : roundNum(v, d ?? 0))));
        case 'TRUNC': return strict(here((v, d) => { if (isD) return truncDate(v, d); const p = 10 ** Math.trunc(d ?? 0); return cleanNumber(Math.trunc(cleanNumber(v * p)) / p) || 0; }));
        case 'CEIL': return strict((n) => Math.ceil(n));
        case 'FLOOR': return strict((n) => Math.floor(n));
        case 'ABS': return strict((n) => Math.abs(n));
        case 'SIGN': return strict((n) => Math.sign(n));
        case 'MOD': return strict((n, m) => (m === 0 ? n : cleanNumber(n % m)));
        case 'NVL': case 'COALESCE': return (w) => { for (const g of a) { const v = g(w); if (v !== null) return v; } return null; };
        case 'NULLIF': return (w) => { const x = a[0](w); return x === a[1](w) ? null : x; };
        case 'GREATEST': return strict((...v) => v.reduce((x, y) => (cmpValue(x, y) >= 0 ? x : y)));
        case 'LEAST': return strict((...v) => v.reduce((x, y) => (cmpValue(x, y) <= 0 ? x : y)));
        case 'TO_CHAR': return strict(here((v, f) => nn(isD ? dateToChar(v, f) : f === undefined || typeof v !== 'number' ? String(v) : numToChar(v, String(f)))));
        case 'TO_NUMBER': return strict((v, f) => {
          // 给了格式时，允许千分位和货币符号
          const n = parseNum(f === undefined ? v : str(v).replace(/[,$¥]/g, ''));
          if (n === null) throw err(e, `“${v}”无法转换成数字`, e.implicit ? '这里发生了隐式转换：字符串列在和数字比较。给数字加上单引号即可。' : '', 'ORA-01722');
          return n;
        });
        case 'TO_DATE': return isD ? a[0] : strict(here((v, f) => charToDate(str(v), f)));
        case 'CAST': return (w) => here(cast)(a[0](w), e.cast!, e.args[0].type!);
        case 'NEXT_DAY': return strict(here((d, day) => {
          const k = typeof day === 'number' ? day - 1 : /^(星期|周)?[日一二三四五六]$/.test(day) ? '日一二三四五六'.indexOf(day.at(-1)) : ['SUN', 'MON', 'TUE', 'WED', 'THU', 'FRI', 'SAT'].indexOf(str(day).slice(0, 3).toUpperCase());
          if (!(k >= 0 && k <= 6)) throw new SqlError(`“${day}”不是星期几`, 0, 1, "写成 '星期一'、'MONDAY'，或 1（星期日）到 7（星期六）。", 'ORA-01846');
          return fromDay(toDay(d) + (((k - weekday(d) + 6) % 7) + 1));
        }));
        case 'TRANSLATE': return strict((s, from, to) => { const f = [...str(from)], t = [...str(to)]; return nn([...str(s)].map((c) => { const i = f.indexOf(c); return i < 0 ? c : t[i] ?? ''; }).join('')); });
        case 'ASCII': return strict((s) => str(s).codePointAt(0)!);
        case 'CHR': return strict((n) => { if (!(n >= 1 && n <= 0x10ffff)) throw err(e, 'CHR 的参数超出范围', '', 'ORA-01428'); return String.fromCodePoint(Math.trunc(n)); });
        case 'REGEXP_LIKE': case 'REGEXP_SUBSTR': case 'REGEXP_REPLACE': case 'REGEXP_COUNT': return regexFn(e, a, here);
        case 'EXTRACT': return strict((p, d) => Number(p === 'YEAR' ? d.slice(0, 4) : p === 'MONTH' ? d.slice(5, 7) : d.slice(8, 10)));
        case 'ADD_MONTHS': return strict(addMonths);
        case 'MONTHS_BETWEEN': return strict((x, y) => {
          const [y1, m1, d1] = x.split('-').map(Number), [y2, m2, d2] = y.split('-').map(Number);
          const last = (d: string) => fromDay(toDay(d) + 1).slice(8) === '01';
          return cleanNumber((y1 - y2) * 12 + m1 - m2 + (d1 === d2 || (last(x) && last(y)) ? 0 : (d1 - d2) / 31));
        });
      }
      throw err(e, `函数 ${e.name} 尚未实现`);
    }
  }
}

/** 表达式是否为常量（不含列引用和聚合）。 */
export function isConst(e: Expr): boolean {
  let ok = true;
  mapExpr(e, (x) => { if (x.k === 'col' || x.k === 'sub' || (x.k === 'fn' && (AGGS.has(x.name) || x.over))) ok = false; return x; });
  return ok;
}
export function constValue(e: Expr): Value | undefined {
  if (!isConst(e)) return undefined;
  try { return compile(e, [])([]); } catch { return undefined; }
}
