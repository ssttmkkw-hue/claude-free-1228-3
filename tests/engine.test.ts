import { beforeEach, describe, expect, it } from 'vitest';
import { buildSamples } from '../src/data/samples';
import { BufferPool, Database, SqlError, walkPlan, type RunResult } from '../src/engine';

let db: Database;
beforeEach(() => { db = buildSamples(); });
const q = (s: string): RunResult => db.runScript(s).at(-1)!;
const ops = (r: RunResult) => [...walkPlan(r.plan!)].map((n) => n.label);
const err = (s: string): SqlError => { try { q(s); } catch (e) { return e as SqlError; } throw new Error('本应报错：' + s); };

describe('算子与优化器', () => {
  it('建索引后从全表扫描变为索引扫描，读取次数大减', () => {
    const sql = 'select * from orders where customer_id = 42';
    const a = q(sql);
    expect(ops(a)).toContain('TABLE ACCESS FULL');
    q('create index i1 on orders(customer_id)');
    const b = q(sql);
    expect(ops(b)).toContain('INDEX RANGE SCAN');
    expect(b.rows).toEqual(a.rows);
    expect(b.logical * 10).toBeLessThan(a.logical);
  });
  it('范围太宽时优化器放弃索引', () => expect(ops(q("select * from orders where order_date >= date '2024-02-01'"))).toContain('TABLE ACCESS FULL'));
  it('索引顺序可以省掉排序，并提前停止', () => {
    const r = q('select * from orders order by order_date desc fetch first 5 rows only');
    expect(ops(r).join()).not.toContain('SORT');
    expect(ops(r)).toContain('INDEX FULL SCAN DESCENDING');
    expect(r.logical).toBeLessThan(15);
  });
  it('覆盖索引不回表', () => {
    q('create index i2 on emp(deptno, sal)');
    expect(ops(q('select sal from emp where deptno = 20 and sal > 30000'))).toEqual(['SELECT STATEMENT', 'INDEX RANGE SCAN']);
  });
  it('诊断索引失效原因', () => {
    const notes = (s: string) => q(s).opt!.rels[0].notes.join();
    expect(notes('select * from emp where phone = 13800000001')).toMatch('隐式转换');
    expect(notes("select * from orders where to_char(order_date,'YYYY-MM') = '2024-03'")).toMatch('TO_CHAR');
    expect(notes("select * from emp where phone like '%01'")).toMatch('通配符');
    expect(notes('select * from emp where deptno is null')).toMatch('NULL');
    expect(notes('select * from emp where deptno <> 20')).toMatch('<>');
    expect(notes('select * from emp where deptno + 0 = 20')).toMatch('运算');
  });
  it('提示生效，无效提示给出警告', () => {
    expect(ops(q('select /*+ full(e) */ * from emp e where empno = 1001'))).toContain('TABLE ACCESS FULL');
    expect(ops(q('select /*+ leading(e d) use_nl(d) index(d) */ * from emp e join dept d on e.deptno = d.deptno'))).toContain('NESTED LOOPS');
    expect(q('select /*+ full(x) */ * from emp e where empno = 1001').opt!.warnings.join()).toMatch('无法生效');
  });
  it('外连接消除', () => {
    const r = q('select * from dept d left join emp e on e.deptno = d.deptno where e.sal > 50000');
    expect(r.opt!.rewrites.join()).toMatch('外连接消除');
    expect(ops(r).join()).not.toMatch('OUTER');
  });
  it('LEFT JOIN 保留没有员工的部门', () => {
    const r = q("select d.dname, count(e.empno) c from dept d left join emp e on e.deptno = d.deptno group by d.dname having count(e.empno) = 0");
    expect(r.rows).toEqual([['战略规划部', 0]]);
  });
  it('ROWNUM 在排序之前截断', () => {
    const a = q('select sal from emp where rownum <= 5 order by sal desc').rows[0][0] as number;
    const b = q('select sal from emp order by sal desc fetch first 5 rows only').rows[0][0] as number;
    expect(b).toBe(88000);
    expect(q('select count(*) from emp where rownum <= 5').rows).toEqual([[5]]);
    expect(a).toBeLessThanOrEqual(b);
  });
  it('直方图修正倾斜列的估算', () => {
    const est = () => q("select * from orders where status = '退款中'").plan!.rows;
    const before = est();
    q('analyze table orders compute statistics for all columns');
    const real = q("select count(*) from orders where status = '退款中'").rows[0][0] as number;
    expect(before).toBeGreaterThan(real * 5);
    expect(Math.abs(est() - real)).toBeLessThan(1);
  });
  it('逻辑读与物理读：第二次执行全部命中缓存', () => {
    const s = 'select * from emp';
    q('alter system flush buffer_cache');
    const a = q(s), b = q(s);
    expect([a.logical, a.physical]).toEqual([44, 44]);
    expect([b.logical, b.physical]).toEqual([44, 0]);
  });
  it('LRU 在循环大扫描下全部失效', () => { q('select * from orders'); expect(q('select * from orders').physical).toBe(128); });
  it('录像写满后停止逐条记录，但各项统计仍然完整', () => {
    const r = q('select count(*) from customers c where (select count(*) from orders o where o.customer_id = c.customer_id) = 0');
    expect(r.truncated).toBe(true);
    const full = [...walkPlan(r.plan!)].filter((n) => n.op === 'TABLE_FULL').find((n) => n.obj === 'ORDERS')!;
    const o = r.op.get(full.id)!;
    expect([o.starts, o.logical, o.rows + o.skipped]).toEqual([400, 400 * 128, 400 * 3000]);
  });
  it('独立缓冲池不影响主缓冲池', () => {
    const l = db.pool.logical;
    db.run('select * from emp', { pool: new BufferPool(8) });
    expect(db.pool.logical).toBe(l);
  });
  it('各算子的事件计数与总数一致', () => {
    const r = q('select c.city, count(*) from customers c join orders o on o.customer_id = c.customer_id group by c.city');
    expect([...r.op.values()].reduce((s, o) => s + o.logical, 0)).toBe(r.logical);
    expect(r.events.filter((e) => e.t === 'page' && !e.hit).length).toBe(r.physical);
    expect(r.op.get(0)!.rows).toBe(r.rows.length);
  });
});

describe('表达式', () => {
  const v = (e: string) => q(`select ${e} from dual`).rows[0][0];
  it.each([
    ['1 + 2 * 3', 7], ['0.1 + 0.2', 0.3], ["'a' || null || 'b'", 'ab'], ['nvl(null, 5)', 5], ["substr('数据库内核', 2, 3)", '据库内'], ["substr('abc', -2)", 'bc'],
    ['round(2.345, 2)', 2.35], ['round(-2.5)', -3], ['trunc(-2.7)', -2], ['mod(-7, 3)', -1], ["date '2024-03-01' - date '2024-02-01'", 29], ["date '2024-02-28' + 2", '2024-03-01'],
    ["add_months(date '2024-01-31', 1)", '2024-02-29'], ["to_char(date '2024-05-06', 'YYYY年MM月 DAY')", '2024年05月 星期一'], ["to_char(1234567.891, 'FM999,999,990.00')", '1,234,567.89'],
    ["case when null = 1 then 'a' else 'b' end", 'b'], ["extract(month from date '2024-07-01')", 7], ["case 2 when 1 then 'x' when 2 then 'y' end", 'y'], ['length(null)', null],
  ])('%s', (e, want) => expect(v(e)).toEqual(want));
  it('三值逻辑：NOT IN 遇到 NULL 一行都不返回', () => {
    expect(q('select * from dept where deptno not in (10, null)').rows).toEqual([]);
    expect(q('select count(*) from emp where comm > 0 or comm <= 0').rows[0][0]).toBeLessThan(600);
  });
  it.each([
    ['select enam from emp', 'ORA-00904', /ENAME/], ['select * from employee', 'ORA-00942', /EMP/], ['select deptno from emp e join dept d on e.deptno=d.deptno', 'ORA-00918', /别名/],
    ['select ename from emp group by deptno', 'ORA-00979', /GROUP BY/], ['select * from emp where count(*) > 1', 'ORA-00934', /HAVING/], ['select sal/0 from emp', 'ORA-01476', /NULLIF/],
    ["select * from emp where sal > 'x'", 'ORA-01722', /数字/], ['select * from emp where sal', 'ORA-00920', /条件/], ['select sum(count(*)) from emp', 'ORA-00978', /./], ['select * from emp where rownum > 5', '', /OFFSET/],
  ])('语义错误：%s', (s, code, re) => { const e = err(s); expect(e.code).toBe(code); expect(e.message + e.hint).toMatch(re); expect(e.line).toBe(1); });
});

describe('修改数据', () => {
  it('建表、插入、查询、约束', () => {
    q("create table t (id number primary key, name varchar2(5) not null, d date); insert into t values (1,'甲',date '2024-01-01'),(2,'乙',null)");
    expect(q('select * from t order by id desc').rows).toEqual([[2, '乙', null], [1, '甲', '2024-01-01']]);
    expect(err("insert into t values (3,'丙',null),(1,'丁',null)").code).toBe('ORA-00001');
    expect(q('select count(*) from t').rows).toEqual([[2]]); // 整条语句一起回滚
    expect(err('insert into t(id) values (9)').code).toBe('ORA-01400');
    expect(err("insert into t values (4,'一二三四五六',null)").code).toBe('ORA-12899');
    expect(err('create table t (a number)').code).toBe('ORA-00955');
  });
  it('增删改之后索引仍与表一致', () => {
    q('create index i3 on emp(sal, deptno)');
    q('update emp set sal = sal + 100, empno = empno + 10000 where deptno = 20');
    q('delete from emp where sal > 30000');
    q("insert into emp(empno, ename, job, hiredate, sal, phone) values (9999,'新人','DBA',sysdate,5000,'x')");
    for (const ix of db.indexes.values()) expect(ix.tree.check()).toEqual([]);
    const a = q('select /*+ full(e) */ count(*), sum(sal) from emp e where sal > 0').rows, b = q('select /*+ index(e i3) */ count(*), sum(sal) from emp e where sal > 0').rows;
    expect(b).toEqual(a);
  });
  it('更新违反约束时完整回滚', () => {
    const s = 'select sum(empno), count(*) from emp';
    const before = q(s).rows;
    expect(err('update emp set empno = 1500 where empno < 1100').code).toBe('ORA-00001');
    expect(q(s).rows).toEqual(before);
    expect(db.indexes.get('PK_EMP')!.tree.check()).toEqual([]);
    expect(q('select count(*) from emp where empno = 1005').rows).toEqual([[1]]);
  });
  it('INSERT 触发节点分裂并留下事件', () => {
    q('create table s (n number); create index si on s(n) fanout 3; insert into s values (5),(1),(9)');
    const r = q('insert into s values (3)');
    expect(r.events.some((e) => e.t === 'bt' && e.ev.b === 'split')).toBe(true);
    expect(r.before.trees[0].nodes.size).toBe(1); // 快照不受后续修改影响
  });
  it('导出再恢复后完全一致', () => {
    q('create index i4 on orders(status)');
    const d2 = Database.restore(structuredClone(db.dump()));
    const s = "select status, count(*), sum(amount) from orders where status <> '已完成' group by status order by 1";
    expect(d2.run(s).rows).toEqual(q(s).rows);
    d2.run("insert into dept values (99,'新','地')");
    expect(q('select count(*) from dept').rows).toEqual([[8]]);
  });
});

describe('子查询与窗口函数', () => {
  it('IN / EXISTS 展开为半连接，NOT EXISTS 展开为反连接', () => {
    const a = q("select count(*) from customers where customer_id in (select customer_id from orders where status = '退款中')");
    expect(ops(a).join()).toMatch(/SEMI/);
    expect(a.opt!.rewrites.join()).toMatch('半连接');
    const b = q('select c.customer_id from customers c where not exists (select 1 from orders o where o.customer_id = c.customer_id)');
    const c = q('select c.customer_id from customers c left join orders o on o.customer_id = c.customer_id where o.order_id is null');
    expect(ops(b).join()).toMatch(/ANTI/);
    expect(b.rows.length).toBeGreaterThan(10);
    expect(b.rows.map(String).sort()).toEqual(c.rows.map(String).sort());
  });
  it('NOT IN 遇到子查询里的 NULL，一行都不返回', () => {
    const r = q('select * from dept where deptno not in (select deptno from emp)');
    expect(r.rows).toEqual([]);
    expect(ops(r).join()).toMatch('ANTI NA');
    expect(q('select dname from dept where deptno not in (select deptno from emp where deptno is not null)').rows).toEqual([['战略规划部']]);
  });
  it('相关标量子查询按外层取值缓存', () => {
    const r = q('select e.ename from emp e where e.sal = (select max(x.sal) from emp x where x.deptno = e.deptno)');
    const sub = [...walkPlan(r.plan!)].find((n) => n.label === 'SUBQUERY')!;
    expect(r.op.get(sub.id)!.starts).toBe(8); // 7 个部门 + NULL
    expect(r.rows.length).toBeGreaterThanOrEqual(7);
    expect([...r.op.values()].reduce((s, o) => s + o.logical, 0)).toBe(r.logical);
  });
  it('NO_UNNEST 阻止展开', () => expect(ops(q('select * from dept d where exists (select /*+ no_unnest */ 1 from emp e where e.deptno = d.deptno)'))).toContain('SUBQUERY'));
  it('每组前 N 名：窗口函数 + 内联视图', () => {
    const r = q('select deptno, ename, rn from (select deptno, ename, row_number() over (partition by deptno order by sal desc) rn from emp) where rn <= 2 order by 1, 3');
    expect(r.rows.filter((x) => x[0] === 20).map((x) => x[2])).toEqual([1, 2]);
  });
  it('CTE 可以多次引用、可以嵌套引用前面的 CTE', () => {
    const r = q('with a as (select deptno, avg(sal) s from emp group by deptno), b as (select max(s) m from a) select a.deptno from a join b on a.s = b.m');
    expect(r.rows).toEqual([[10]]);
  });
  it('INSERT … SELECT 与带子查询的 UPDATE、DELETE', () => {
    q('create table top_emp (no number primary key, name varchar2(20)); insert into top_emp select empno, ename from emp where sal > 50000');
    const n = q('select count(*) from emp where sal > 50000').rows[0][0];
    expect(q('select count(*) from top_emp').rows[0][0]).toBe(n);
    q('delete from top_emp where no in (select empno from emp where deptno = 10)');
    expect(q('select count(*) from top_emp').rows[0][0]).toBe((n as number) - 1);
    q('update emp e set sal = (select max(sal) from emp x where x.deptno = e.deptno) where e.deptno = 50');
    expect(q('select count(distinct sal) from emp where deptno = 50').rows).toEqual([[1]]);
  });
  it.each([
    ['select * from emp where row_number() over (order by sal) = 1', 'ORA-30483', /子查询/], ['select * from emp where sal = (select sal from emp)', 'ORA-01427', /多行/],
    ['select (select empno, ename from emp) from dual', 'ORA-00913', /1 列/], ['select row_number() over () from emp', 'ORA-30485', /ORDER BY/], ['select row_number() from emp', 'ORA-30484', /OVER/],
    ['select * from (select enam from emp)', 'ORA-00904', /ENAME/], ['with a as (select 1 x from dual) select y from a', 'ORA-00904', /X/], ['select * from emp where empno in (select empno from emp', 'ORA-00907', /括号/],
    ['select e.ename from emp e where exists (select 1 from dept d where d.deptno = z.deptno)', 'ORA-00904', /Z/],
  ])('错误提示：%s', (s, code, re) => { const e = err(s); expect(e.code).toBe(code); expect(e.message + e.hint).toMatch(re); });
});
