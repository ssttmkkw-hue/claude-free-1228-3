/**
 * 对照测试：随机生成表、索引和查询，同一条 SQL 分别交给本引擎和 SQLite（Node 自带），结果必须一致。
 * 每条查询还会用多种计划各跑一遍：无论走索引还是全表、嵌套循环还是哈希，答案都不能变。
 */
import { createRequire } from 'node:module';
import { describe, expect, it } from 'vitest';
import { Database, planText, type PlanOptions, type Row } from '../src/engine';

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
    const sets = [['A'], ['A', 'B'], ['S'], ['B', 'S', 'A'], ['ID'], ['S', 'A']].filter(() => r.p(0.5));
    sets.forEach((c, i) => mine.run(`CREATE INDEX ${t}_I${i} ON ${t} (${c.join(',')}) FANOUT ${3 + r.int(6)}`));
  }
  mine.analyze(undefined, r.p(0.5));
  return { mine, lite };
}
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
  let from = `${r.pick(['T1', 'T2', 'T3'])} X`;
  for (let i = 1; i < n; i++) {
    const prev = al.slice(0, i), c = r.pick(['A', 'B', 'ID', 'S']);
    let on = `${r.pick(prev)}.${c} = ${al[i]}.${c === 'S' ? 'S' : r.pick(['A', 'B', 'ID'])}`;
    if (r.p(0.3)) on += ` AND ${pred(r, al.slice(0, i + 1), 1)}`;
    from += ` ${r.pick(['JOIN', 'LEFT JOIN'])} ${r.pick(['T1', 'T2', 'T3'])} ${al[i]} ON ${on}`;
  }
  const where = r.p(0.7) ? ` WHERE ${pred(r, al)}${r.p(0.4) ? ` AND ${pred(r, al)}` : ''}` : '';
  const c = () => `${r.pick(al)}.${r.pick(Object.keys(COLS))}`;
  if (r.p(0.3)) {
    const gs = r.p(0.8) ? [...new Set([c(), ...(r.p(0.3) ? [c()] : [])])] : [];
    const a = `${r.pick(al)}.${r.pick(['A', 'B'])}`;
    const having = r.p(0.3) ? ` HAVING COUNT(*) > ${r.int(4)}` : '';
    return { sql: `SELECT ${[...gs, 'COUNT(*)', `COUNT(${a})`, `SUM(${a})`, `MIN(${c()})`, `MAX(${a})`, `COUNT(DISTINCT ${a})`].join(', ')} FROM ${from}${where}${gs.length ? ` GROUP BY ${gs.join(', ')}` : ''}${having}`, ordered: false };
  }
  const cols = [c(), c(), `${r.pick(al)}.A + ${r.pick(al)}.B`];
  const distinct = r.p(0.2) ? 'DISTINCT ' : '';
  if (r.p(0.4)) {
    // 按全部输出列排序，保证截断后的结果唯一确定
    const ord = cols.map((_, i) => { const d = r.p(0.4); return `${i + 1}${d ? ' DESC NULLS FIRST' : ' NULLS LAST'}`; }).join(', ');
    return { sql: `SELECT ${distinct}${cols.join(', ')} FROM ${from}${where} ORDER BY ${ord}${r.p(0.6) ? ` LIMIT ${r.int(10)} OFFSET ${r.int(4)}` : ''}`, ordered: true };
  }
  return { sql: `SELECT ${distinct}${cols.join(', ')} FROM ${from}${where}`, ordered: false };
}
const norm = (rows: Row[], ordered: boolean) => { const s = rows.map((x) => JSON.stringify(x)); return ordered ? s : s.sort(); };

describe('与 SQLite 随机对照', () => {
  const ROUNDS = Number(process.env.FUZZ ?? 25);
  it(`${ROUNDS} 组随机库 × 40 条查询 × 多种计划`, () => {
    const shapes = new Set<string>();
    for (let seed = 1; seed <= ROUNDS; seed++) {
      const r = rng(seed * 7919);
      const { mine, lite } = setup(r);
      for (let i = 0; i < 40; i++) {
        const { sql, ordered } = query(r);
        const st = lite.prepare(sql);
        st.setReturnArrays(true);
        const want = norm(st.all() as unknown as Row[], ordered);
        const modes: PlanOptions[] = [{}, { noIndex: true }, { join: 'nl' }, { join: 'hash' }];
        for (const m of modes) {
          const res = mine.run(sql, m);
          shapes.add(planText(res.plan!).replace(/\w_I\d/g, 'I'));
          expect(norm(res.rows, ordered), `种子 ${seed}：${sql}\n计划：${planText(res.plan!)} ${JSON.stringify(m)}`).toEqual(want);
        }
        // 再把落选的候选计划也逐个强制执行一遍
        for (const c of mine.run('EXPLAIN PLAN FOR ' + sql).opt!.candidates.slice(1, 6)) {
          const forced = sql.replace('SELECT', `SELECT ${c.hint}`);
          expect(norm(mine.run(forced).rows, ordered), `种子 ${seed}：${forced}`).toEqual(want);
        }
      }
    }
    expect(shapes.size).toBeGreaterThan(50);
  }, 600_000);
});
