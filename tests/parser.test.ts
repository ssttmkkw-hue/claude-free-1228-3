import { describe, expect, it } from 'vitest';
import { exprText, parse, SqlError, type SelectStmt } from '../src/engine';

const sel = (s: string) => parse(s)[0] as SelectStmt;
const fail = (s: string): SqlError => { try { parse(s); } catch (e) { return e as SqlError; } throw new Error('本应报错：' + s); };

describe('解析器', () => {
  it('解析完整的 SELECT', () => {
    const q = sel(`SELECT /*+ FULL(e) */ DISTINCT d.dname AS 部门, COUNT(*) c FROM emp e
      LEFT JOIN dept d ON e.deptno = d.deptno WHERE e.sal > 1000 AND e.job LIKE '开发%'
      GROUP BY d.dname HAVING COUNT(*) > 3 ORDER BY c DESC NULLS LAST, 1 OFFSET 2 ROWS FETCH NEXT 5 ROWS ONLY;`);
    expect(q).toMatchObject({ distinct: true, limit: 5, offset: 2, hints: [{ name: 'FULL', args: ['E'] }] });
    expect(q.items.map((i) => i.alias)).toEqual(['部门', 'C']);
    expect(q.from[1]).toMatchObject({ name: 'DEPT', alias: 'D', join: 'left' });
    expect(q.orderBy[0]).toMatchObject({ desc: true, nullsFirst: false });
  });
  it('运算符优先级与括号还原', () => {
    const t = (s: string) => exprText(sel(`select 1 from t where ${s}`).where!);
    expect(t('a = 1 or b = 2 and not c = 3')).toBe('A = 1 OR B = 2 AND NOT C = 3');
    expect(t('(a = 1 or b = 2) and c - (d - 1) * 2 > 0')).toBe('(A = 1 OR B = 2) AND C - (D - 1) * 2 > 0');
    expect(t("a not in (1,2) and b between 1 and 2 and c is not null")).toBe('A NOT IN (1, 2) AND B BETWEEN 1 AND 2 AND C IS NOT NULL');
    expect(t("a = 'it''s'")).toBe("A = 'it''s'");
  });
  it('一次解析多条语句', () => expect(parse('select 1 from dual; ; insert into t values (1),(2);').map((s) => s.k)).toEqual(['select', 'insert']));
  it('字符串和注释里的分号不会断句', () => expect(parse("select ';' from dual -- a;b\n; select /* ; */ 2 from dual").length).toBe(2));
  it('空串等同 NULL', () => expect(sel("select '' from dual").items[0].e).toMatchObject({ v: null }));

  const cases: [string, number, number, RegExp][] = [
    ['selct * from emp', 1, 1, /SELECT/],
    ['select ename\nform emp', 2, 1, /FROM/],
    ['select ename, from emp', 1, 15, /逗号/],
    ['select * from emp\nwhre sal > 1', 2, 1, /WHERE/],
    ['select * from emp gruop by a', 1, 19, /GROUP/],
    ['select * from emp where name = ‘a’', 1, 32, /英文标点/],
    ["select * from emp where name = 'abc", 1, 32, /单引号/],
    ['select count( from emp', 1, 15, /./],
    ['select (1 + 2 from emp', 1, 15, /括号/],
    ['select * from a join b where a.x = 1', 1, 24, /ON/],
    ['select * from emp where sal = null', 1, 31, /IS NULL/],
    ['select * from emp order by a where b = 1', 1, 30, /子句顺序/],
    ['create table t (a numbr)', 1, 19, /NUMBER/],
    ['select * from emp where', 1, 19, /补上/],
  ];
  it.each(cases)('报错定位：%s', (sql, line, col, hint) => {
    const e = fail(sql);
    expect(e).toBeInstanceOf(SqlError);
    expect([e.line, e.col]).toEqual([line, col]);
    expect(e.hint + e.message).toMatch(hint);
  });
});
