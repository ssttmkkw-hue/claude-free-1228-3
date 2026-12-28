/** MERGE、递归 WITH、多级分组、多列 IN、ANY/ALL、建表选项，以及日期和数字的格式串。 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSamples } from '../src/data/samples';
import { Database, parse, SqlError, walkPlan, type RunResult } from '../src/engine';

let db: Database;
beforeEach(() => { db = buildSamples(); });
const q = (s: string): RunResult => db.runScript(s).at(-1)!;
const ops = (r: RunResult) => [...walkPlan(r.plan!)].map((n) => n.label);
const one = (e: string) => q(`select ${e} from dual`).rows[0][0];
const err = (s: string): SqlError => { try { q(s); } catch (e) { expect(e).toBeInstanceOf(SqlError); return e as SqlError; } throw new Error('本应报错：' + s); };

describe('只看计划', () => {
  it.each([
    'delete from emp', 'update emp set sal = 0', "insert into dept values (99, 'x', null)", 'insert into dept select deptno + 1, dname, loc from dept',
    'merge into dept d using (select 10 n from dual) s on (d.deptno = s.n) when matched then update set dname = null',
  ])('EXPLAIN PLAN 不改动数据：%s', (sql) => {
    const all = () => [...db.tables.keys()].map((t) => q(`select * from ${t}`).rows);
    const before = all(), r = q('explain plan for ' + sql);
    expect(r.explainOnly).toBe(true);
    expect(r.plan!.children.length + 1).toBeGreaterThan(0);
    expect(r.events).toEqual([]);
    expect(all()).toEqual(before);
  });
  it('建表语句没有计划可看', () => expect(err('explain plan for drop table emp').code).toBe('ORA-00905'));
});

describe('MERGE', () => {
  const src = "(select 10 no, '甲' nm from dual union all select 90, '乙' from dual) s";
  it('有则更新，无则插入，消息分别计数', () => {
    const r = q(`merge into dept d using ${src} on (d.deptno = s.no) when matched then update set dname = s.nm when not matched then insert (deptno, dname) values (s.no, s.nm)`);
    expect(r.message).toBe('已合并 2 行：更新 1，插入 1');
    expect(q('select deptno, dname, loc from dept where deptno in (10, 90) order by 1').rows).toEqual([[10, '甲', '北京'], [90, '乙', null]]);
  });
  it('DELETE WHERE 看更新后的值，且只管更新过的行', () => {
    const r = q(`merge into dept d using dept s on (d.deptno = s.deptno) when matched then update set loc = '删' where s.deptno < 40 delete where d.loc = '删' and d.deptno <> 20`);
    expect(r.message).toBe('已合并 3 行：更新 1，插入 0，删除 2');
    expect(q('select deptno from dept where deptno < 50 order by 1').rows).toEqual([[20], [40]]);
  });
  it('一行匹配多个来源时报错，并且整条回滚', () => {
    const before = q('select * from dept').rows;
    expect(err('merge into dept d using emp e on (d.deptno = e.deptno) when matched then update set loc = e.ename').code).toBe('ORA-30926');
    expect(q('select * from dept').rows).toEqual(before);
  });
  it('插入到一半违反唯一约束时，前面的更新也撤销', () => {
    const e = err(`merge into dept d using (select 10 no from dual union all select 91 from dual union all select 92 from dual) s on (d.deptno = s.no) when matched then update set dname = 'x' when not matched then insert values (91, 'n', null)`);
    expect(e.code).toBe('ORA-00001');
    expect(q('select dname from dept where deptno = 10').rows).toEqual([['总裁办']]);
    expect(q('select count(*) from dept').rows).toEqual([[8]]);
  });
  it('常见写错的地方', () => {
    expect(err(`merge into dept d using ${src} on (d.deptno = s.no) when matched then update set deptno = 1`).code).toBe('ORA-38104');
    expect(err(`merge into dept d using ${src} on (d.deptno = s.no)`).code).toBe('ORA-00905');
    expect(err(`merge into dept d using ${src} on (d.deptno = s.no) when matched then delete`).hint).toMatch('DELETE WHERE');
    expect(err(`merge into dept d using ${src} on (d.deptno = s.no) when not matched then insert (deptno) values (d.deptno)`).code).toBe('ORA-00904');
  });
});

describe('递归 WITH', () => {
  it('逐层展开，与 CONNECT BY 一致', () => {
    const r = q('with r(n, l) as (select empno, 1 from emp where mgr is null union all select e.empno, l + 1 from r join emp e on e.mgr = r.n) select n, l from r order by 1');
    expect(r.rows).toEqual(q('select empno, level from emp start with mgr is null connect by prior empno = mgr order by 1').rows);
    expect(ops(r)).toEqual(expect.arrayContaining(['UNION ALL (RECURSIVE WITH)', 'RECURSIVE WITH PUMP']));
    expect(r.logical).toBeLessThan(500); // 按第一轮就估准会放大，从而选中哈希连接，而不是逐行全表扫描
  });
  it('外层取够就停，没有终止条件也能用', () => expect(q('with r(n) as (select 1 from dual union all select n * 2 from r) select n from r fetch first 5 rows only').rows.flat()).toEqual([1, 2, 4, 8, 16]));
  it('数据成环和忘写终止条件都会停下来', () => {
    expect(err('with r(n) as (select 0 from dual union all select mod(n + 1, 7) from r) select count(*) from r').code).toBe('ORA-32044');
    expect(err('with r(n) as (select 1 from dual union all select n + 1 from r) select count(*) from r').code).toBe('ORA-01013');
  });
  it('不同深度遇到同一行不算环', () => {
    q('create table g (a number, b number)');
    q('insert into g values (1,2),(1,3),(2,3),(3,4)');
    expect(q('with r(n) as (select 1 from dual union all select g.b from r join g on g.a = r.n) select n, count(*) from r group by n order by 1').rows).toEqual([[1, 1], [2, 1], [3, 2], [4, 2]]);
  });
  it('写法不对时说清楚', () => {
    expect(err('with r as (select 1 n from dual union all select n + 1 from r where n < 3) select * from r').code).toBe('ORA-32039');
    expect(err('with r(n) as (select 1 from dual union select n + 1 from r where n < 3) select * from r').code).toBe('ORA-32040');
    expect(err('with r(n) as (select 1 from dual union all select max(n) from r) select * from r').code).toBe('ORA-32486');
    expect(err('with r(n) as (select 1 from dual union all select a.n from r a, r b) select * from r').code).toBe('ORA-32042');
    expect(err("with r(n) as (select 1 from dual union all select 'a' from r) select * from r").code).toBe('ORA-01790');
  });
  it('WITH 与表同名、但不递归时，里面指的是表', () => expect(q('with emp as (select * from emp where deptno = 10) select count(*) from emp').rows).toEqual([[1]]));
});

describe('多级分组', () => {
  it('ROLLUP 只读一遍，先明细后总计', () => {
    const r = q('select deptno, count(*), grouping(deptno) from emp where deptno <= 30 group by rollup(deptno)');
    expect(r.rows).toEqual([[10, 1, 0], [20, 237, 0], [30, 169, 0], [null, 407, 1]]);
    expect(q('select status, count(*) from orders group by cube(status)').logical).toBe(128);
  });
  it('数据里的 NULL 和小计的 NULL 分得开', () => expect(q('select grouping(deptno), count(*) from emp where deptno is null group by rollup(deptno)').rows).toEqual([[0, 5], [1, 5]]));
  it('没有输入行时，只有总计还在', () => expect(q('select deptno, count(*) from emp where 1 = 0 group by rollup(deptno)').rows).toEqual([[null, 0]]));
  it('GROUPING_ID 拼成二进制数', () => expect(q('select distinct grouping_id(deptno, job) from emp group by cube(deptno, job) order by 1').rows.flat()).toEqual([0, 1, 2, 3]));
  it('括号分组与普通表达式不混淆', () => {
    expect(q('select count(*) from (select 1 from emp group by (deptno, job))').rows).toEqual(q('select count(*) from (select 1 from emp group by deptno, job)').rows);
    expect(q('select (deptno + 1) * 2 from emp where deptno = 10 group by (deptno + 1) * 2').rows).toEqual([[22]]);
  });
  it('报错', () => {
    expect(err('select grouping(sal) from emp group by rollup(deptno)').code).toBe('ORA-00979');
    expect(err('select count(*) from emp group by cube(empno, ename, job, mgr, hiredate, sal, comm)').code).toBe('ORA-30490');
  });
});

describe('多列 IN 与 ANY / ALL', () => {
  it('多列 IN 展开成半连接', () => {
    const r = q('select ename from emp where (deptno, sal) in (select deptno, max(sal) from emp group by deptno)');
    expect(ops(r).join()).toMatch('SEMI');
    expect(r.rows).toHaveLength(7);
  });
  it('NOT IN 里，能确定不等的 NULL 行不影响结果', () => {
    expect(q('select count(*) from dual where (1, 2) not in (select 1, null from dual)').rows).toEqual([[0]]);
    expect(q('select count(*) from dual where (1, 2) not in (select 3, null from dual)').rows).toEqual([[1]]);
    expect(q('select count(*) from dual where (1, 2) not in ((1, 3), (3, 2))').rows).toEqual([[1]]);
  });
  it('空集：ANY 为假，ALL 为真', () => {
    expect(q('select count(*) from dept where deptno > all (select empno from emp where 1 = 0)').rows).toEqual([[8]]);
    expect(q('select count(*) from dept where deptno > any (select empno from emp where 1 = 0)').rows).toEqual([[0]]);
  });
  it('= ANY 就是 IN，<> ALL 就是 NOT IN', () => {
    expect(ops(q('select * from dept where deptno = any (select deptno from emp)')).join()).toMatch('SEMI');
    expect(q('select * from dept where deptno <> all (select deptno from emp)').rows).toEqual([]);
    expect(q('select count(*) from dept where deptno >= all (10, 20)').rows).toEqual([[7]]);
  });
  it('列数不一致', () => {
    expect(err('select * from emp where (deptno, sal) in (select deptno from dept)').code).toBe('ORA-00947');
    expect(err('select * from emp where (deptno, sal) in ((1, 2, 3))').code).toBe('ORA-00913');
  });
});

describe('建表选项', () => {
  it('CREATE TABLE AS SELECT 沿用列的类型，并收集统计信息', () => {
    const r = q('create table e2 as select e.ename, e.sal * 2 dbl, v.dname from emp e join (select deptno, dname from dept) v on v.deptno = e.deptno');
    const t = db.tables.get('E2')!;
    expect(t.columns.map((c) => [c.name, c.type, c.size])).toEqual([['ENAME', 'VARCHAR2', 20], ['DBL', 'NUMBER', 7], ['DNAME', 'VARCHAR2', 20]]);
    expect([r.affected, t.rowCount, t.stats!.rows]).toEqual([595, 595, 595]);
  });
  it('查询中途出错时不留下半张表', () => {
    expect(err('create table bad as select 1 / (deptno - 30) x from dept').code).toBe('ORA-01476');
    expect(db.tables.has('BAD')).toBe(false);
    expect(err('create table bad as select count(*) from dept').code).toBe('ORA-00998');
  });
  it('DEFAULT：漏写的列、显式 DEFAULT、INSERT SELECT、MERGE 都会用到', () => {
    q("create table d1 (id number, a varchar2(5) default '空', b number(3) default 1 + 1)");
    q('insert into d1 (id) values (1)');
    q('insert into d1 values (2, default, null)');
    q('insert into d1 (id, b) select 3, 9 from dual');
    q('merge into d1 t using (select 4 k from dual) s on (t.id = s.k) when not matched then insert (id, a) values (s.k, default)');
    q("update d1 set b = default where id = 3");
    expect(q('select * from d1 order by id').rows).toEqual([[1, '空', 2], [2, '空', null], [3, '空', 2], [4, '空', 2]]);
    expect(err("create table d2 (id number default 'x')").code).toBe('ORA-01722');
    expect(err('create table d2 (id number, b number default id)').code).toBe('ORA-00984');
  });
  it('CHECK：拦下明确为假的，放过 NULL，更新时同样检查，存盘后仍有效', () => {
    q('create table c1 (lo number, hi number, constraint c1_order check (lo <= hi))');
    q('insert into c1 values (1, 2), (1, null)');
    expect(err('insert into c1 values (3, 2)')).toMatchObject({ code: 'ORA-02290', message: expect.stringContaining('C1_ORDER') });
    expect(err('update c1 set lo = 5').code).toBe('ORA-02290');
    db = Database.restore(structuredClone(db.dump()));
    expect(err('insert into c1 values (3, 2)').code).toBe('ORA-02290');
    expect(q('select count(*) from c1').rows).toEqual([[2]]);
    expect(err('create table c2 (d date check (d < sysdate))').code).toBe('ORA-02436');
  });
  it('UPDATE 多列赋值', () => {
    q('update emp e set (sal, comm) = (select max(x.sal), 7 from emp x where x.deptno = e.deptno) where empno = 1100');
    expect(q('select e.sal - (select max(sal) from emp x where x.deptno = e.deptno), comm from emp e where empno = 1100').rows).toEqual([[0, 7]]);
    expect(err('update emp set (sal, comm) = (select 1 from dual)').code).toBe('ORA-00947');
    expect(err('update emp set sal = 1, sal = 2').code).toBe('ORA-00957');
  });
  it('UPDATE 后的行也不能超过一个数据块', () => {
    q("create table big (id number, s varchar2(4000))");
    q("insert into big values (1, 'a')");
    expect(err("update big set s = lpad('x', 2000, 'x')").message).toMatch('放不进');
  });
});

describe('其他语法', () => {
  it('NATURAL JOIN 按同名列连接，同名列只出现一次', () => {
    expect(q('select * from emp natural join dept where rownum = 1').columns.map((c) => c.name)).toEqual(['DEPTNO', 'EMPNO', 'ENAME', 'JOB', 'MGR', 'HIREDATE', 'SAL', 'COMM', 'PHONE', 'DNAME', 'LOC']);
    expect(q('select count(*) from emp natural left join dept').rows).toEqual([[600]]);
  });
  it('WITH TIES 带上并列的行', () => {
    q('create table s (v number)');
    q('insert into s values (5),(4),(4),(4),(1)');
    expect(q('select v from s order by v desc fetch first 2 rows with ties').rows.flat()).toEqual([5, 4, 4, 4]);
    expect(q('select v from s order by v desc offset 1 rows fetch first 1 row with ties').rows.flat()).toEqual([4, 4, 4]);
    q('create index s_v on s (v)');
    expect(q('select /*+ index(s) */ v from s where v > 0 order by v fetch first 2 rows with ties').rows.flat()).toEqual([1, 4, 4, 4]);
  });
  it("q'[…]' 字符串", () => {
    expect(one("q'[it's]'")).toBe("it's");
    expect(one("q'!a]b!'")).toBe('a]b');
    expect(() => parse("select q'[abc from dual")).toThrow('没有结束');
  });
});

describe('函数', () => {
  it.each<[string, unknown]>([
    ["to_date('17-05-2024', 'DD-MM-YYYY')", '2024-05-17'], ["to_date('2024-01-02', 'YYYY-DD-MM')", '2024-02-01'], ["to_date('2024/5/7', 'YYYY/MM/DD')", '2024-05-07'], ["to_date('01-MAY-99', 'DD-MON-RR')", '1999-05-01'],
    ["to_date('2024年5月7日', 'YYYY年MM月DD日')", '2024-05-07'], ["to_date('2024-01-02 13:14:15', 'YYYY-MM-DD HH24:MI:SS')", '2024-01-02'], ["to_date('2024-060', 'YYYY-DDD')", '2024-02-29'],
    ["to_char(date '2024-12-30', 'IYYY-IW')", '2025-01'], ["to_char(date '2024-05-17', 'DDD D Q WW')", '138 6 2 20'], ["to_char(date '2024-05-07', 'FMMM/DD')", '5/7'], ["to_char(date '2024-05-17', 'YYYY-MM-DD HH24:MI:SS')", '2024-05-17 00:00:00'],
    ["trunc(date '2024-05-17', 'DAY')", '2024-05-12'], ["trunc(date '2024-05-19', 'IW')", '2024-05-13'], ["trunc(date '2024-05-17', 'Q')", '2024-04-01'], ["round(date '2024-05-16', 'MM')", '2024-06-01'], ["round(date '2024-12-16', 'MM')", '2025-01-01'], ["round(date '2024-06-30', 'YYYY')", '2024-01-01'],
    ["to_char(12345, '999')", '####'], ["to_char(0.5, '99.9')", '.5'], ["to_char(1.005, '0.00')", '1.01'], ["to_char(5, 'FM99.99')", '5.'], ["to_char(-1234.5, 'FM$9,990.00')", '-$1,234.50'], ["to_char(-0.001, '0.00')", '0.00'], ["to_number('1,234.5', '9,999.9')", 1234.5],
    ["lpad('abc', -1)", null], ["lpad('ab', 5, 'xy')", 'xyxab'], ["rpad('ab', 5, 'xy')", 'abxyx'], ["lpad('abcd', 2)", 'ab'],
    ["instr('banana', 'a', 1, 2)", 4], ["instr('banana', 'a', -1)", 6], ["instr('banana', 'an', -3)", 4], ["instr('banana', 'x')", 0],
    ["cast('12.345' as number(4, 1))", 12.3], ["cast('abcdef' as varchar2(3))", 'abc'], ["cast('2024-05-06' as date)", '2024-05-06'], ['cast(null as number)', null],
    ["next_day(date '2024-02-01', '星期四')", '2024-02-08'], ["next_day(date '2024-02-01', 'MONDAY')", '2024-02-05'], ["translate('a-b-c', 'ab-', 'xy')", 'xyc'], ["ascii('A') || chr(66)", '65B'],
    ["regexp_substr('ab12cd345', '[[:digit:]]+', 1, 2)", '345'], ["regexp_replace('a1b2', '([a-z])([0-9])', '\\2\\1')", '1a2b'], ["regexp_replace('aaa', 'a', 'b', 1, 2)", 'aba'], ["regexp_count('banana', 'an')", 2], ["regexp_substr('ABC', 'b', 1, 1, 'i')", 'B'],
    ["case when regexp_like('中文abc', '^[[:alpha:]]+$') then 1 end", 1],
  ])('%s → %j', (e, want) => expect(one(e)).toBe(want));
  it.each([
    ["to_date('2024-13-02', 'YYYY-MM-DD')", 'ORA-01843'], ["to_date('2024-01-02 11:11', 'YYYY-MM-DD')", 'ORA-01830'], ["to_date('2024', 'YYYY-MM')", 'ORA-01840'], ["to_date('2023-02-29', 'YYYY-MM-DD')", 'ORA-01847'],
    ["to_char(date '2024-05-17', 'YYYY-XX')", 'ORA-01821'], ["to_char(1, 'abc')", 'ORA-01481'], ["trunc(date '2024-05-17', 'XX')", 'ORA-01898'], ["regexp_substr('a', '(')", 'ORA-12725'], ["cast('123456' as number(3))", 'ORA-01438'],
  ])('认不出的格式要报错，不能悄悄给出错误结果：%s', (e, code) => { const x = err(`select ${e} from dual`); expect(x.code).toBe(code); expect(x.col).toBe(8); });
  it('统计函数：忽略 NULL，也能当窗口函数用', () => {
    q('create table n (g number, v number)');
    q('insert into n values (1,2),(1,4),(1,4),(1,6),(2,5),(3,null)');
    expect(q('select g, median(v), variance(v), round(stddev(v), 3) from n group by g order by g').rows).toEqual([[1, 4, 2.6666666666667, 1.633], [2, 5, 0, 0], [3, null, null, null]]);
    expect(q('select distinct g, median(v) over (partition by g) from n order by g').rows).toEqual([[1, 4], [2, 5], [3, null]]);
  });
});
