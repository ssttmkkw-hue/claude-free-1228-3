/**
 * 对照测试：随机生成表、索引和查询，同一条 SQL 分别交给本引擎和 SQLite（Node 自带），结果必须一致。
 * 每条查询还会用多种计划各跑一遍：无论走索引还是全表、嵌套循环还是哈希，答案都不能变。
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { Database, planText, walkPlan, type PlanOptions, type Row } from '../src/engine';

const { DatabaseSync } = createRequire(import.meta.url)('node:sqlite') as typeof import('node:sqlite');

function rng(seed: number) {
  const next = () => { seed = (seed + 0x6d2b79f5) | 0; let t = Math.imul(seed ^ (seed >>> 15), 1 | seed); t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t; return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  return { int: (n: number) => Math.floor(next() * n), pick: <T>(xs: T[]) => xs[Math.floor(next() * xs.length)], p: (x: number) => next() < x };
}
type R = ReturnType<typeof rng>;
const COLS: Record<string, 'n' | 's'> = { ID: 'n', A: 'n', B: 'n', S: 's' };

function setup(r: R) {
  const mine = new Database(8), lite = new DatabaseSync(':memory:');
  lite.exec('PRAGMA case_sensitive_like = ON');
  for (const t of ['T1', 'T2', 'T3']) {
    const ddl = `CREATE TABLE ${t} (ID NUMBER NOT NULL, A NUMBER, B NUMBER, S VARCHAR2(10))`;
    mine.run(ddl); lite.exec(ddl);
    const n = r.pick([0, 3, 25, 60]);
    for (let i = 0; i < n; i++) {
      const v = `(${i}, ${r.p(0.15) ? 'NULL' : r.int(12)}, ${r.p(0.15) ? 'NULL' : r.int(5) - 2}, ${r.p(0.15) ? 'NULL' : `'${r.pick(['a', 'ab', 'abc', 'b', 'ba', '中', '中文', 'B'])}'`})`;
      mine.run(`INSERT INTO ${t} VALUES ${v}`); lite.exec(`INSERT INTO ${t} VALUES ${v}`);
    }
    const sets = [['A'], ['A', 'B'], ['S'], ['B', 'S', 'A'], ['ID'], ['S', 'A'], ['A + 1'], ['UPPER(S)', 'A'], ['COALESCE(A, 0)'], ['B', 'COALESCE(B, 0)'], ['A + B']].filter(() => r.p(0.5));
    sets.forEach((c, i) => mine.run(`CREATE INDEX ${t}_I${i} ON ${t} (${c.join(',')}) FANOUT ${3 + r.int(6)}`));
  }
  mine.analyze(undefined, r.p(0.5));
  return { mine, lite };
}
let subNo = 0;
/** 随机子查询条件：IN / EXISTS / 标量，带或不带关联，带或不带 NULL */
function subPred(r: R, al: string[]): string {
  const i = `Q${++subNo}`, t = r.pick(['T1', 'T2', 'T3']), o = `${r.pick(al)}.${r.pick(['A', 'B', 'ID'])}`, c = r.pick(['A', 'B', 'ID']);
  const local = r.p(0.5) ? pred(r, [i], 1) : '', corr = `${i}.${r.pick(['A', 'B', 'ID'])} = ${r.pick(al)}.${r.pick(['A', 'B', 'ID'])}`;
  const w = (...xs: string[]) => { const k = xs.filter(Boolean); return k.length ? ' WHERE ' + k.join(' AND ') : ''; };
  const not = r.p(0.4) ? 'NOT ' : '';
  return r.pick([
    () => `${o} ${not}IN (SELECT ${i}.${c} FROM ${t} ${i}${w(local)})`,
    () => `${o} ${not}IN (SELECT ${i}.${c} FROM ${t} ${i}${w(local, `${i}.${c} IS NOT NULL`)})`,
    () => `${o} ${not}IN (SELECT ${i}.${c} FROM ${t} ${i}${w(corr, local)})`,
    () => `${o} ${not}IN (SELECT MAX(${i}.${c}) FROM ${t} ${i}${w(local)} GROUP BY ${i}.S)`,
    () => `${not}EXISTS (SELECT 1 FROM ${t} ${i}${w(corr, local)})`,
    () => `(${o}, ${r.pick(al)}.B) ${not}IN (SELECT ${i}.${c}, ${i}.B FROM ${t} ${i}${w(local, r.p(0.3) ? corr : '')})`,
    () => `${not}EXISTS (SELECT 1 FROM ${t} ${i} JOIN T1 ${i}J ON ${i}J.A = ${i}.B${w(corr, local)})`,
    () => `${o} ${r.pick(['=', '>', '<='])} (SELECT ${r.pick(['MAX', 'MIN', 'COUNT', 'SUM'])}(${i}.${c}) FROM ${t} ${i}${w(r.p(0.6) ? corr : '', local)})`,
    // 两层嵌套，最里层引用最外层
    () => `EXISTS (SELECT 1 FROM ${t} ${i} WHERE ${i}.ID IN (SELECT ${i}K.ID FROM T2 ${i}K WHERE ${i}K.A = ${o}))`,
  ])();
}
function windowExpr(r: R, al: string[]): string {
  const c = () => `${r.pick(al)}.${r.pick(Object.keys(COLS))}`, n = `${r.pick(al)}.${r.pick(['A', 'B'])}`;
  const part = r.p(0.7) ? `PARTITION BY ${c()} ` : '';
  // 排名和前后行依赖次序：用全部列收尾；仍然并列的行必然完全相同，谁先谁后不影响结果
  const uniq = `ORDER BY ${n} ${r.p(0.5) ? 'DESC NULLS FIRST' : 'NULLS LAST'}, ${al.flatMap((a) => Object.keys(COLS).map((k) => `${a}.${k} NULLS LAST`)).join(', ')}`;
  return r.pick([
    () => `ROW_NUMBER() OVER (${part}${uniq})`, () => `${r.pick(['RANK', 'DENSE_RANK'])}() OVER (${part}ORDER BY ${n} NULLS LAST)`, () => `${r.pick(['LAG', 'LEAD'])}(${n}, ${1 + r.int(2)}, -9) OVER (${part}${uniq})`,
    () => `${r.pick(['SUM', 'COUNT', 'MIN', 'MAX'])}(${n}) OVER (${part}${r.p(0.6) ? `ORDER BY ${n} NULLS LAST` : ''})`, () => `NTILE(${1 + r.int(4)}) OVER (${part}${uniq})`,
    () => `${r.pick(['SUM', 'COUNT'])}(${n}) OVER (${part}${uniq} ROWS BETWEEN ${r.pick(['UNBOUNDED', '1', '2'])} PRECEDING AND ${r.pick(['CURRENT ROW', '1 FOLLOWING', 'UNBOUNDED FOLLOWING'])})`,
    () => `FIRST_VALUE(${n}) OVER (${part}${uniq})`, () => `COUNT(*) OVER (${part})`,
  ])();
}
const TABLE = (r: R) => r.p(0.2) ? r.pick([
  () => `(SELECT ID, A, B, S FROM ${r.pick(['T1', 'T2'])} WHERE A > ${r.int(6)})`, () => `(SELECT MIN(ID) ID, A, SUM(B) B, MAX(S) S FROM ${r.pick(['T1', 'T2', 'T3'])} GROUP BY A)`, () => 'C1', () => `(SELECT DISTINCT 1 ID, A, B, S FROM T3)`,
])() : r.pick(['T1', 'T2', 'T3']);
function pred(r: R, al: string[], depth = 0): string {
  if (depth < 2 && r.p(0.25)) return `(${pred(r, al, depth + 1)} ${r.pick(['AND', 'OR'])} ${pred(r, al, depth + 1)})`;
  if (depth < 2 && r.p(0.08)) return `NOT (${pred(r, al, depth + 1)})`;
  const a = r.pick(al), c = r.pick(Object.keys(COLS)), x = `${a}.${c}`;
  const num = () => String(r.int(14) - 2), s = () => `'${r.pick(['a', 'ab', 'abc', 'b', '中', 'zz'])}'`;
  if (COLS[c] === 's') return r.pick([
    () => `${x} ${r.pick(['=', '<>', '<', '>='])} ${s()}`, () => `${x} LIKE '${r.pick(['a%', '%b', '_b%', '中%', 'ab', '%'])}'`, () => `${x} IN (${s()}, ${s()})`, () => `${x} IS ${r.p(0.5) ? 'NOT ' : ''}NULL`, () => `UPPER(${x}) = 'AB'`,
    () => `${x} BETWEEN ${s()} AND ${s()}`,
  ])();
  return r.pick([
    () => `${x} ${r.pick(['=', '=', '<>', '<', '>', '<=', '>='])} ${num()}`, () => `${num()} ${r.pick(['=', '<', '>='])} ${x}`, () => `${x} BETWEEN ${num()} AND ${num()}`, () => `${x} ${r.p(0.3) ? 'NOT ' : ''}IN (${num()}, ${num()}, ${r.p(0.2) ? 'NULL' : num()})`,
    () => `${x} IS ${r.p(0.5) ? 'NOT ' : ''}NULL`, () => `${x} + 1 = ${num()}`, () => `${x} ${r.pick(['=', '<', '>'])} ${r.pick(al)}.${r.pick(['A', 'B', 'ID'])}`, () => `COALESCE(${x}, 0) = ${num()}`,
  ])();
}
function query(r: R): { sql: string; ordered: boolean } {
  const n = 1 + r.int(3), al = ['X', 'Y', 'Z'].slice(0, n);
  let from = `${TABLE(r)} X`, folded = '';
  for (let i = 1; i < n; i++) {
    const prev = al.slice(0, i), c = r.pick(['A', 'B', 'ID', 'S']);
    const join = r.pick(['JOIN', 'JOIN', 'LEFT JOIN', 'LEFT JOIN', 'RIGHT JOIN', 'FULL JOIN']);
    // USING 只在第一次连接时用：之后 SQLite 和 Oracle 对重复合并列的规则不同
    if (i === 1 && r.p(0.15)) { from += ` ${join} ${TABLE(r)} ${al[i]} USING (${(folded = r.pick(['A', 'S']))})`; continue; }
    let on = r.p(0.1) ? pred(r, al.slice(0, i + 1), 1) : `${r.pick(prev)}.${c} = ${al[i]}.${c === 'S' ? 'S' : r.pick(['A', 'B', 'ID'])}`;
    if (r.p(0.3)) on += ` AND ${pred(r, al.slice(0, i + 1), 1)}`;
    from += ` ${join} ${TABLE(r)} ${al[i]} ON ${on}`;
  }
  const conds = [...(r.p(0.6) ? [pred(r, al)] : []), ...(r.p(0.3) ? [pred(r, al)] : []), ...(r.p(0.4) ? [subPred(r, al)] : []), ...(r.p(0.08) ? [`(${pred(r, al)} OR ${subPred(r, al)})`] : [])];
  const where = conds.length ? ' WHERE ' + conds.join(' AND ') : '';
  const c = () => `${r.pick(al)}.${r.pick(Object.keys(COLS))}`;
  if (r.p(0.3)) {
    const gs = r.p(0.8) ? [...new Set([c(), ...(r.p(0.3) ? [c()] : [])])] : [];
    const a = `${r.pick(al)}.${r.pick(['A', 'B'])}`;
    const having = r.p(0.3) ? ` HAVING COUNT(*) > ${r.int(4)}` : '';
    return { sql: `SELECT ${[...gs, 'COUNT(*)', `COUNT(${a})`, `SUM(${a})`, `MIN(${c()})`, `MAX(${a})`, `COUNT(DISTINCT ${a})`].join(', ')} FROM ${from}${where}${gs.length ? ` GROUP BY ${gs.join(', ')}` : ''}${having}`, ordered: false };
  }
  const cols = [folded && n === 2 ? folded : c(), c(), `${r.pick(al)}.A + ${r.pick(al)}.B`, ...(r.p(0.25) ? [windowExpr(r, al)] : []), ...(r.p(0.15) ? [`(SELECT MAX(W.B) FROM T1 W WHERE W.A = ${r.pick(al)}.A)`] : [])];
  const distinct = r.p(0.2) ? 'DISTINCT ' : '';
  if (r.p(0.4)) {
    // 按全部输出列排序，保证截断后的结果唯一确定
    const ord = cols.map((_, i) => { const d = r.p(0.4); return `${i + 1}${d ? ' DESC NULLS FIRST' : ' NULLS LAST'}`; }).join(', ');
    return { sql: `SELECT ${distinct}${cols.join(', ')} FROM ${from}${where} ORDER BY ${ord}${r.p(0.6) ? ` LIMIT ${r.int(10)} OFFSET ${r.int(4)}` : ''}`, ordered: true };
  }
  return { sql: `SELECT ${distinct}${cols.join(', ')} FROM ${from}${where}`, ordered: false };
}
/** 随机集合运算：2～4 个分支，类型对齐，偶尔嵌套括号、排序和截断。 */
function setQuery(r: R, depth = 0): { sql: string; ordered: boolean } {
  const kinds = r.pick([['n', 's'], ['n'], ['n', 'n', 's']] as const);
  const branch = () => {
    const t = r.pick(['T1', 'T2', 'T3']);
    const cols = kinds.map((k) => (r.p(0.08) ? 'NULL' : k === 'n' ? r.pick(['X.A', 'X.B', 'X.A + X.B', '1']) : r.pick(['X.S', "'a'"])));
    const group = r.p(0.12) ? ` GROUP BY ${kinds.map((k) => (k === 'n' ? 'X.B' : 'X.S')).join(', ')}` : '';
    return `SELECT ${r.p(0.1) ? 'DISTINCT ' : ''}${(group ? kinds.map((k) => (k === 'n' ? 'X.B' : 'X.S')) : cols).join(', ')} FROM ${t} X${r.p(0.6) ? ` WHERE ${pred(r, ['X'])}` : ''}${group}`;
  };
  let sql = branch();
  for (let i = 1 + r.int(3); i > 0; i--) sql += ` ${r.pick(['UNION', 'UNION ALL', 'INTERSECT', 'EXCEPT'])} ${branch()}`;
  if (depth) return { sql, ordered: false };
  if (r.p(0.25)) { // 放进内联视图或 IN 里
    if (kinds.length === 1) return { sql: `SELECT ID, A FROM T1 Q WHERE Q.A ${r.p(0.4) ? 'NOT ' : ''}IN (${sql})`, ordered: false };
    return { sql: `SELECT COUNT(*) FROM (${sql}) V`, ordered: false };
  }
  if (r.p(0.4)) return { sql: `${sql} ORDER BY ${kinds.map((_, i) => `${i + 1}${r.p(0.4) ? ' DESC NULLS FIRST' : ' NULLS LAST'}`).join(', ')}${r.p(0.6) ? ` LIMIT ${r.int(9)} OFFSET ${r.int(3)}` : ''}`, ordered: true };
  return { sql, ordered: false };
}
const norm = (rows: Row[], ordered: boolean) => { const s = rows.map((x) => JSON.stringify(x)); return ordered ? s : s.sort(); };

describe('与 SQLite 随机对照', () => {
  const ROUNDS = Number(process.env.FUZZ ?? 25);
  it(`${ROUNDS} 组随机库 × 40 条查询 × 多种计划`, () => {
    const shapes = new Set<string>(), labels = new Set<string>();
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 7919);
      const { mine, lite } = setup(r);
      for (let i = 0; i < 40; i++) {
        let { sql, ordered } = r.p(0.2) ? setQuery(r) : query(r);
        if (/\bC1\b/.test(sql)) sql = `WITH C0 AS (SELECT * FROM T2 WHERE B >= 0), C1 AS (SELECT Z.ID, Z.A, Y.B, Z.S FROM T1 Z LEFT JOIN C0 Y ON Y.A = Z.A) ${sql}`;
        const st = lite.prepare(sql);
        st.setReturnArrays(true);
        const want = norm(st.all() as unknown as Row[], ordered);
        const modes: PlanOptions[] = [{}, { noIndex: true }, { join: 'nl' }, { join: 'hash' }, { join: 'merge' }];
        for (const m of modes) {
          const res = mine.run(sql, m);
          for (const n of walkPlan(res.plan!)) labels.add(n.label);
          shapes.add(planText(res.plan!).replace(/\w_I\d/g, 'I'));
          expect(norm(res.rows, ordered), `种子 ${seed}：${sql}\n计划：${planText(res.plan!)} ${JSON.stringify(m)}`).toEqual(want);
        }
        // 再把落选的候选计划也逐个强制执行一遍
        for (const c of mine.run('EXPLAIN PLAN FOR ' + sql).opt!.candidates.slice(1, 6)) {
          const at = sql.startsWith('WITH') ? sql.indexOf('C0 Y ON Y.A = Z.A) ') + 18 : 0;
          const forced = sql.slice(0, at) + sql.slice(at).replace('SELECT', `SELECT ${c.hint}`);
          expect(norm(mine.run(forced).rows, ordered), `种子 ${seed}：${forced}`).toEqual(want);
        }
      }
    }
    expect(shapes.size).toBeGreaterThan(50);
    // 确认右连接、全连接的每种执行方式都真的跑到过，而不是全被改写掉了
    for (const l of ['NESTED LOOPS FULL OUTER', 'NESTED LOOPS RIGHT OUTER', 'HASH JOIN FULL OUTER', 'HASH JOIN RIGHT OUTER', 'HASH JOIN OUTER']) expect(labels).toContain(l);
  }, 600_000);

  it('旧式外连接 (+) 与 LEFT JOIN 结果相同', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 104729), { mine, lite } = setup(r);
      for (let i = 0; i < 12; i++) {
        const a = r.pick(['A', 'B', 'ID']), b = r.pick(['A', 'B', 'ID']), k = r.int(6), extra = r.p(0.5), third = r.p(0.5), w = r.p(0.5) ? pred(r, ['X', 'Y']) : '1 = 1';
        const cols = `X.ID, X.${a}, Y.ID, Y.S${third ? ', Z.ID' : ''}`;
        const old = `SELECT ${cols} FROM T1 X, T2 Y${third ? ', T3 Z' : ''} WHERE X.${a} = Y.${b}(+)${extra ? ` AND Y.A(+) > ${k}` : ''}${third ? ' AND Y.B = Z.B(+)' : ''} AND (${w})`;
        const ansi = `SELECT ${cols} FROM T1 X LEFT JOIN T2 Y ON X.${a} = Y.${b}${extra ? ` AND Y.A > ${k}` : ''}${third ? ' LEFT JOIN T3 Z ON Y.B = Z.B' : ''} WHERE ${w}`;
        const st = lite.prepare(ansi);
        st.setReturnArrays(true);
        const want = norm(st.all() as unknown as Row[], false);
        for (const m of [{}, { noIndex: true, join: 'hash' as const }, { join: 'nl' as const }]) expect(norm(mine.run(old, m).rows, false), `种子 ${seed}：${old}`).toEqual(want);
      }
    }
  }, 600_000);

  it('CONNECT BY 与递归 WITH 结果相同', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 15485863), mine = new Database(8), lite = new DatabaseSync(':memory:');
      const ddl = 'CREATE TABLE N (ID NUMBER NOT NULL, P NUMBER, V NUMBER)';
      mine.run(ddl); lite.exec(ddl);
      const n = r.pick([1, 8, 40]);
      for (let i = 1; i <= n; i++) { const v = `(${i}, ${r.p(0.15) || i === 1 ? 'NULL' : 1 + r.int(i - 1)}, ${r.int(5)})`; mine.run(`INSERT INTO N VALUES ${v}`); lite.exec(`INSERT INTO N VALUES ${v}`); }
      if (r.p(0.6)) mine.run(`CREATE INDEX N_P ON N (${r.pick(['P', 'P, ID', 'P, V, ID'])}) FANOUT 4`);
      if (r.p(0.4)) mine.run('CREATE UNIQUE INDEX N_ID ON N (ID) FANOUT 4');
      for (let i = 0; i < 8; i++) {
        const start = r.pick(['P IS NULL', 'ID = 1', `V = ${r.int(5)}`, `ID > ${r.int(n)}`]), upward = r.p(0.3), deep = r.p(0.4) ? 1 + r.int(4) : 0, cv = r.p(0.3) ? r.int(5) : -1, keep = r.p(0.4) ? r.int(5) : -1;
        const link = upward ? 'PRIOR P = ID' : r.pick(['PRIOR ID = P', 'P = PRIOR ID']);
        const sql = `SELECT ID, LEVEL, PRIOR ID, SYS_CONNECT_BY_PATH(ID, '/'), CONNECT_BY_ROOT V, V + LEVEL FROM N${keep >= 0 ? ` WHERE V <> ${keep}` : ''} START WITH ${start} CONNECT BY ${link}${deep ? ` AND LEVEL <= ${deep}` : ''}${cv >= 0 ? ` AND V <> ${cv}` : ''}`;
        const rec = `WITH RECURSIVE T(ID, P, V, L, U, PATH, R) AS (SELECT ID, P, V, 1, NULL, '/' || ID, V FROM N WHERE ${start} UNION ALL SELECT N.ID, N.P, N.V, L + 1, T.ID, PATH || '/' || N.ID, R FROM T JOIN N ON ${upward ? 'T.P = N.ID' : 'T.ID = N.P'} WHERE 1 = 1${deep ? ` AND L + 1 <= ${deep}` : ''}${cv >= 0 ? ` AND N.V <> ${cv}` : ''}) SELECT ID, L, U, PATH, R, V + L FROM T${keep >= 0 ? ` WHERE V <> ${keep}` : ''}`;
        const st = lite.prepare(rec);
        st.setReturnArrays(true);
        const want = norm(st.all() as unknown as Row[], false);
        for (const m of [{}, { noIndex: true }]) expect(norm(mine.run(sql, m).rows, false), `种子 ${seed}：${sql}`).toEqual(want);
      }
    }
  }, 600_000);

  const rowsOf = (lite: InstanceType<typeof DatabaseSync>, sql: string, ordered = false) => { const st = lite.prepare(sql); st.setReturnArrays(true); return norm(st.all() as unknown as Row[], ordered); };

  it('ROLLUP / CUBE / GROUPING SETS 等于逐个分组再拼起来', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 32452843), { mine, lite } = setup(r);
      for (let i = 0; i < 15; i++) {
        const [a, b, c] = r.pick([['X.A', 'X.B', 'X.S'], ['X.S', 'X.B', 'X.A'], ['X.A + 1', 'X.S', 'X.B']]);
        const [text, sets] = r.pick<[string, string[][]]>([
          [`ROLLUP (${a}, ${b})`, [[a, b], [a], []]], [`CUBE (${a}, ${b})`, [[a, b], [a], [b], []]], [`${c}, ROLLUP (${a})`, [[c, a], [c]]], [`ROLLUP ((${a}, ${b}), ${c})`, [[a, b, c], [a, b], []]],
          [`GROUPING SETS ((${a}, ${b}), ${c}, ())`, [[a, b], [c], []]], [`GROUPING SETS (${a}, ${a})`, [[a], [a]]], [`GROUPING SETS (ROLLUP (${a}), ${b})`, [[a], [], [b]]], [`${a}, CUBE (${a}, ${b})`, [[a, b], [a], [a, b], [a]]], ['()', [[]]],
        ]);
        const where = r.p(0.5) ? ` WHERE ${pred(r, ['X'])}` : '', join = r.p(0.3) ? ' LEFT JOIN T2 Y ON Y.A = X.A' : '';
        const keys = [a, b, c].filter((k) => sets.some((s) => s.includes(k)));
        const agg = 'COUNT(*), SUM(X.A), MIN(X.S), COUNT(DISTINCT X.B)', having = r.p(0.3) ? ' HAVING COUNT(*) > 2' : '';
        const sql = `SELECT ${[...keys, ...keys.map((k) => `GROUPING(${k})`), agg].join(', ')} FROM T1 X${join}${where} GROUP BY ${text}${having}`;
        const want = sets.map((s) => `SELECT * FROM (SELECT ${[...keys.map((k) => (s.includes(k) ? k : 'NULL')), ...keys.map((k) => (s.includes(k) ? 0 : 1)), agg].join(', ')} FROM T1 X${join}${where}${s.length ? ` GROUP BY ${s.join(', ')}` : ''}${having})`).join(' UNION ALL ');
        expect(norm(mine.run(sql).rows, false), `种子 ${seed}：${sql}`).toEqual(rowsOf(lite, want));
      }
    }
  }, 600_000);

  it('递归 WITH', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 49979687), { mine, lite } = setup(r);
      for (let i = 0; i < 12; i++) {
        const deep = 1 + r.int(3), t = r.pick(['T1', 'T2']), k = r.pick(['A', 'B', 'ID']), extra = r.p(0.5) ? ` AND ${pred(r, ['X'], 1)}` : '';
        const from = r.p(0.5) ? `R JOIN ${t} X ON X.${k} = R.V` : `${t} X, R`, on = from.includes('JOIN') ? '' : ` AND X.${k} = R.V`;
        const sql = `R(ID, V, L, P) AS (SELECT ID, A, 1, NULL FROM ${t} WHERE ID < 6 UNION ALL SELECT X.ID, X.A, R.L + 1, R.ID FROM ${from} WHERE R.L < ${deep}${on}${extra}) SELECT ${r.pick(['ID, V, L, P FROM R', 'L, COUNT(*), SUM(V) FROM R GROUP BY L', 'R.ID, Z.S FROM R JOIN T3 Z ON Z.ID = R.ID', `COUNT(*) FROM T1 WHERE A ${r.p(0.5) ? 'NOT ' : ''}IN (SELECT V FROM R)`, 'A.ID, B.L FROM R A JOIN R B ON A.P = B.ID AND A.L = B.L + 1'])}`;
        const want = rowsOf(lite, `WITH RECURSIVE ${sql}`);
        for (const m of [{}, { noIndex: true, join: 'hash' as const }, { join: 'nl' as const }, { join: 'merge' as const }]) expect(norm(mine.run(`WITH ${sql}`, m).rows, false), `种子 ${seed}：${sql}`).toEqual(want);
      }
    }
  }, 600_000);

  it('ANY / ALL 的三值逻辑', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 67867967), { mine, lite } = setup(r);
      for (let i = 0; i < 15; i++) {
        const op = r.pick(['=', '<>', '<', '>', '<=', '>=']), any = r.p(0.5), c = r.pick(['A', 'B']), src = `FROM T2 Q WHERE ${r.p(0.4) ? 'Q.B = X.B' : pred(r, ['Q'], 1)}`, x = r.pick(['X.A', 'X.B']);
        const p = `${x} ${op} ${any ? r.pick(['ANY', 'SOME']) : 'ALL'} (SELECT Q.${c} ${src})`;
        const hit = (s: string) => `EXISTS (SELECT 1 ${src} AND ${s})`;
        const want = rowsOf(lite, `SELECT X.ID, CASE WHEN ${hit(any ? `${x} ${op} Q.${c}` : `NOT (${x} ${op} Q.${c})`)} THEN ${any ? 1 : 0} WHEN ${hit(`(${x} ${op} Q.${c}) IS NULL`)} THEN NULL ELSE ${any ? 0 : 1} END FROM T1 X`);
        const sql = `SELECT X.ID, CASE WHEN ${p} THEN 1 WHEN NOT (${p}) THEN 0 END FROM T1 X`;
        expect(norm(mine.run(sql).rows, false), `种子 ${seed}：${sql}`).toEqual(want);
        const only = want.filter((w) => JSON.parse(w)[1] === 1).map((w) => JSON.stringify([JSON.parse(w)[0]])).sort();
        for (const m of [{}, { noIndex: true }]) expect(norm(mine.run(`SELECT X.ID FROM T1 X WHERE ${p}`, m).rows, false), `种子 ${seed}：WHERE ${p}`).toEqual(only);
      }
    }
  }, 600_000);

  it('NATURAL JOIN', () => {
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 86028121), { mine, lite } = setup(r);
      for (let i = 0; i < 10; i++) {
        const k = r.pick(['A', 'S', 'A, B']), first = k[0], kind = r.pick(['', 'LEFT ', 'RIGHT ', 'FULL ', 'INNER ']);
        const sql = `SELECT ${first}, U, W FROM (SELECT ID U, ${k} FROM T1) X NATURAL ${kind}JOIN (SELECT ID W, ${k} FROM T2) Y`;
        for (const m of [{}, { join: 'nl' as const }]) expect(norm(mine.run(sql, m).rows, false), `种子 ${seed}：${sql}`).toEqual(rowsOf(lite, sql));
      }
    }
  }, 600_000);

  it('MERGE 之后表的内容正确，索引也没有错乱', () => {
    let hits = 0;
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 104395301), { mine, lite } = setup(r);
      for (let i = 0; i < 6; i++) {
        // 来源按连接键分组，保证每个目标行最多匹配一个来源行
        const k = r.pick(['A', 'ID']), src = `(SELECT ${k} K, MAX(B) B, MAX(S) S FROM T2 WHERE ${pred(r, ['T2'], 1)} GROUP BY ${k})`;
        const upd = r.p(0.8), ins = !upd || r.p(0.7), uw = r.p(0.4) ? `Q.B > ${r.int(3) - 2}` : '', dw = upd && r.p(0.4) ? `T.B = ${r.int(5) - 2}` : '', iw = r.p(0.4) ? 'Q.K > 3' : '';
        const hint = r.pick(['', '/*+ USE_NL(T) */ ', '/*+ USE_HASH(T) */ ', '/*+ FULL(T) */ ']);
        const sql = `MERGE ${hint}INTO T1 T USING ${src} Q ON (T.${k} = Q.K)${upd ? ` WHEN MATCHED THEN UPDATE SET B = Q.B, S = T.S${uw && ` WHERE ${uw}`}${dw && ` DELETE WHERE ${dw}`}` : ''}${ins ? ` WHEN NOT MATCHED THEN INSERT (ID, ${k === 'A' ? 'A, ' : ''}S) VALUES (${k === 'A' ? '500 + COALESCE(Q.K, 0), Q.K' : 'Q.K'}, Q.S)${iw && ` WHERE ${iw}`}` : ''}`;
        lite.exec(`CREATE TEMP TABLE Q AS SELECT * FROM ${src}; CREATE TEMP TABLE N AS SELECT * FROM Q WHERE NOT EXISTS (SELECT 1 FROM T1 T WHERE T.${k} = Q.K)`);
        if (upd) {
          lite.exec(`CREATE TEMP TABLE H AS SELECT T.rowid R FROM T1 T JOIN Q ON T.${k} = Q.K${uw && ` WHERE ${uw}`}; UPDATE T1 SET B = (SELECT Q.B FROM Q WHERE Q.K = T1.${k}) WHERE rowid IN (SELECT R FROM H)`);
          if (dw) lite.exec(`DELETE FROM T1 AS T WHERE T.rowid IN (SELECT R FROM H) AND ${dw}`);
          lite.exec('DROP TABLE H');
        }
        if (ins) lite.exec(`INSERT INTO T1 (ID, ${k === 'A' ? 'A, ' : ''}S) SELECT ${k === 'A' ? '500 + COALESCE(Q.K, 0), Q.K' : 'Q.K'}, Q.S FROM N Q${iw && ` WHERE ${iw}`}`);
        lite.exec('DROP TABLE Q; DROP TABLE N');
        const bare = `EXPLAIN PLAN FOR ${sql}`, before = norm(mine.run('SELECT * FROM T1').rows, false);
        mine.run(bare);
        expect(norm(mine.run('SELECT * FROM T1').rows, false)).toEqual(before); // 只看计划不会改动数据
        hits += mine.run(sql).affected;
        const all = 'SELECT ID, A, B, S FROM T1';
        expect(norm(mine.run(all).rows, false), `种子 ${seed}：${sql}`).toEqual(rowsOf(lite, all));
        for (const w of ['A = 5', 'B = 1 AND S = \'a\'', "UPPER(S) = 'AB'", 'A + 1 = 4', 'ID > 499', 'A + B = 3']) {
          const s = `${all} WHERE ${w}`;
          for (const m of [{}, { noIndex: true }]) expect(norm(mine.run(s, m).rows, false), `种子 ${seed}：${sql}\n之后 ${s}`).toEqual(rowsOf(lite, s));
        }
      }
    }
    expect(hits).toBeGreaterThan(50);
  }, 600_000);
});
