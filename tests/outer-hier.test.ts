/** 右 / 全连接、USING、(+)、层次查询、ROWNUM 编号，以及新增的函数和语句。 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSamples } from '../src/data/samples';
import { Database, SqlError, walkPlan, type RunResult } from '../src/engine';

let db: Database;
beforeEach(() => { db = buildSamples(); });
const q = (s: string): RunResult => db.runScript(s).at(-1)!;
const ops = (r: RunResult) => [...walkPlan(r.plan!)].map((n) => n.label);
const one = (e: string) => q(`select ${e} from dual`).rows[0][0];
const err = (s: string): SqlError => { try { q(s); } catch (e) { expect(e).toBeInstanceOf(SqlError); return e as SqlError; } throw new Error('本应报错：' + s); };

describe('外连接', () => {
  it('FULL JOIN 两侧都保留', () => {
    const r = q('select e.ename, d.dname from emp e full join dept d on d.deptno = e.deptno');
    expect(ops(r)).toContain('HASH JOIN FULL OUTER');
    const orphans = q('select count(*) from emp where deptno is null').rows[0][0] as number;
    expect(r.rows.filter((x) => x[1] === null)).toHaveLength(orphans);
    expect(r.rows.filter((x) => x[0] === null)).toEqual([[null, '战略规划部']]);
  });
  it('ON 里的单表条件不会过滤掉被保留的行', () => {
    expect(q('select count(*) from emp e right join dept d on d.deptno = e.deptno and d.deptno = 10').rows).toEqual([[8]]);
    expect(q('select count(*) from dept d full join dept x on x.deptno = d.deptno and d.deptno = 10').rows).toEqual([[15]]);
  });
  it('RIGHT JOIN 两表时对调成左连接，SELECT * 的列序不变', () => {
    const r = q('select * from emp e right outer join dept d on d.deptno = e.deptno where d.deptno = 80');
    expect(r.rows[0].slice(-3)).toEqual([80, '战略规划部', '深圳']);
    expect(r.opt!.rewrites.join()).toMatch(/右连接对调/);
  });
  it('WHERE 会丢弃 NULL 时逐级降级', () => {
    const w = (s: string) => q(`select count(*) from emp e full join dept d on d.deptno = e.deptno where ${s}`).opt!.rewrites.join();
    expect(w('e.sal > 1')).toMatch(/FULL JOIN 等价于 LEFT JOIN/);
    expect(w('d.dname = \'研发中心\'')).toMatch(/FULL JOIN 等价于 RIGHT JOIN/);
    expect(w('d.dname = \'研发中心\' and e.sal > 1')).toMatch(/FULL JOIN 等价于 INNER JOIN/);
    expect(w('nvl(e.sal, 0) = 0')).not.toMatch(/等价于/);
  });
  it('NOT IN 遇到被全连接补 NULL 的非空列', () => {
    // d.deptno 本身非空，但全连接会把它补成 NULL，此时 NULL NOT IN (…) 不成立
    const sql = 'select count(*) from emp e full join dept d on d.deptno = e.deptno where d.deptno not in (select deptno from dept where deptno = 10)';
    expect(q(sql).rows).toEqual(q('select count(*) from emp e full join dept d on d.deptno = e.deptno where d.deptno <> 10').rows);
  });
  it('USING 合并同名列', () => {
    const r = q('select * from emp join dept using (deptno) where deptno = 10');
    expect(r.columns.map((c) => c.name).filter((n) => n === 'DEPTNO')).toHaveLength(1);
    expect(r.columns[0].name).toBe('DEPTNO');
    expect(q('select deptno, count(ename) from emp full join dept using (deptno) group by deptno having deptno = 80').rows).toEqual([[80, 0]]);
    expect(err('select * from emp join dept using (loc)').code).toBe('ORA-00904');
  });
  it('(+) 等价于左连接，误用时说明原因', () => {
    expect(q('select d.dname from emp e, dept d where e.deptno(+) = d.deptno and e.empno is null').rows).toEqual([['战略规划部']]);
    expect(err('select 1 from emp e, dept d where e.deptno(+) = d.deptno(+)').code).toBe('ORA-01468');
    expect(err('select 1 from emp e, dept d where e.deptno(+) = d.deptno or e.sal(+) = 1').code).toBe('ORA-01719');
    expect(err('select 1 from emp e join dept d on 1 = 1 where e.deptno(+) = d.deptno').code).toBe('ORA-25156');
    expect(err('select 1 from emp e, dept d where e.deptno(+) = d.deptno and d.loc(+) = e.job').code).toBe('ORA-01416');
    expect(err('select sal(+) from emp').code).toBe('ORA-30563');
  });
});

describe('层次查询', () => {
  const T = "create table n (id number primary key, p number, v varchar2(5)); insert into n values (1, null, 'a'), (2, 1, 'c'), (3, 1, 'b'), (4, 2, 'd'), (5, 3, 'e');";
  it('深度优先输出，伪列与路径正确', () => {
    expect(q(`${T} select id, level, sys_connect_by_path(v, '/'), connect_by_root id, prior v, connect_by_isleaf from n start with p is null connect by prior id = p order siblings by v`).rows).toEqual([
      [1, 1, '/a', 1, null, 0], [3, 2, '/a/b', 1, 'a', 0], [5, 3, '/a/b/e', 1, 'b', 1], [2, 2, '/a/c', 1, 'a', 0], [4, 3, '/a/c/d', 1, 'c', 1]]);
  });
  it('WHERE 在展开之后过滤：滤掉中间节点，下级仍在；写进 CONNECT BY 则整枝剪掉', () => {
    db.runScript(T);
    expect(q('select id from n where id <> 2 start with p is null connect by prior id = p order by id').rows.flat()).toEqual([1, 3, 4, 5]);
    expect(q('select id from n start with p is null connect by prior id = p and id <> 2 order by id').rows.flat()).toEqual([1, 3, 5]);
  });
  it('没有 START WITH 时每行都当一次根', () => { expect(q(`${T} select count(*) from n connect by prior id = p`).rows).toEqual([[11]]); });
  it('环：默认报错，NOCYCLE 跳过并标记', () => {
    db.runScript(`${T} update n set p = 4 where id = 1`);
    expect(err('select id from n start with id = 1 connect by prior id = p').code).toBe('ORA-01436');
    expect(q('select id, connect_by_iscycle from n start with id = 1 connect by nocycle prior id = p order by id').rows).toEqual([[1, 0], [2, 0], [3, 0], [4, 1], [5, 0]]);
  });
  it('CONNECT BY LEVEL 造行，层数很深也不溢出', () => {
    expect(q('select level from dual connect by level <= 3').rows.flat()).toEqual([1, 2, 3]);
    expect(q('select count(*), max(level) from dual connect by level <= 30000').rows).toEqual([[30000, 30000]]);
  });
  it('可以放在内联视图和子查询里，也可以对视图展开', () => {
    expect(q('select count(*) from emp where empno in (select empno from emp start with empno = 1002 connect by prior empno = mgr)').rows[0][0]).toBe(q('select count(*) + 1 from emp where mgr = 1002').rows[0][0]);
    expect(q('select count(*) from (select e.empno, e.mgr, d.dname from emp e left join dept d on d.deptno = e.deptno) start with mgr is null connect by prior empno = mgr and level <= 2').rows).toEqual([[7]]);
  });
  it('有索引就用索引找下级', () => {
    const sql = 'select ename from emp start with mgr is null connect by prior empno = mgr', a = q(sql);
    q('create index i_mgr on emp (mgr)');
    const b = q(sql);
    expect(b.rows.map(String).sort()).toEqual(a.rows.map(String).sort());
    expect(b.logical).toBeLessThan(a.logical / 5);
  });
  it('误用时说明原因', () => {
    expect(err('select level from emp').code).toBe('ORA-01788');
    expect(err('select ename from emp start with mgr is null').code).toBe('ORA-01788');
    expect(err('select ename from emp connect by empno = mgr').code).toBe('ORA-01436');
    expect(err('select ename from emp order siblings by ename').code).toBe('ORA-30929');
    expect(err('select 1 from emp e, dept d connect by prior empno = mgr').message).toMatch(/只能有一张表/);
    expect(err('select 1 from emp connect by prior empno = mgr where sal > 1').message).toMatch(/WHERE 要写在/);
  });
  it('这些词仍然可以当普通名字用', () => {
    q('create table k (level_no number, prior number, start_at number); insert into k values (1, 2, 3)');
    expect(q('select prior, start.start_at from k start').rows).toEqual([[2, 3]]);
  });
});

describe('ROWNUM、函数与语句', () => {
  it('ROWNUM 先编号后排序；三层分页', () => {
    expect(q('select rownum, ename from emp fetch first 3 rows only').rows.map((r) => r[0])).toEqual([1, 2, 3]);
    const all = q('select ename, sal from emp order by sal desc fetch first 6 rows only').rows;
    expect(q('select ename, sal from (select t.*, rownum rn from (select ename, sal from emp order by sal desc) t where rownum <= 6) where rn > 4').rows).toEqual(all.slice(4));
    expect(q('select max(rownum) from emp').rows).toEqual([[600]]);
    expect(err('select deptno, rownum from emp group by deptno').code).toBe('ORA-00979');
  });
  it('编号不会污染下层算子的录像', () => {
    const r = q('select rownum, deptno from dept'), low = r.plan!.children[0].children[0];
    for (const e of r.events) if (e.t === 'row' && e.op === low.id) expect(e.row).toHaveLength(low.schema.length);
  });
  it('LISTAGG 按组内次序拼接，忽略 NULL', () => {
    expect(q("select listagg(dname, ',') within group (order by deptno desc) from dept where deptno <= 30").rows).toEqual([['销售部,研发中心,总裁办']]);
    expect(q('select listagg(comm) from emp where empno = 1001').rows).toEqual([[null]]);
    expect(q("select listagg(distinct loc, '/') within group (order by loc) from dept where loc in ('上海', '北京')").rows).toEqual([['上海/北京']]);
    expect(err("select listagg(ename, ',') from emp, dept").code).toBe('ORA-01489');
  });
  it.each<[string, unknown]>([
    ["decode(null, null, 'x', 'y')", 'x'], ["decode(3, 1, 'a', 2, 'b')", null], ["decode(2, 1, 'a', '2', 'b', 'c')", 'b'], ["nvl2(null, 1, 2)", 2],
    ["rpad('中', 3, '*')", '中**'], ["ltrim('xyxab', 'xy')", 'ab'], ["rtrim('a  ')", 'a'], ["rtrim('xx', 'x')", null], ["initcap('hello wORLD')", 'Hello World'],
    ['power(2, 10)', 1024], ['sqrt(2)', 1.4142135623731], ["last_day(date '2024-02-03')", '2024-02-29'],
  ])('%s', (e, v) => expect(one(e)).toBe(v));
  it('函数出错时给出编号', () => { expect(err('select sqrt(-1) from dual').code).toBe('ORA-01428'); expect(err("select decode(1, 1, 'a', 2) from dual").code).toBe('ORA-00932'); });
  it('LIKE … ESCAPE', () => {
    q("create table e (s varchar2(10)); insert into e values ('50%'), ('50x'), ('a_b'), ('axb'); create index e_s on e (s)");
    expect(q("select s from e where s like '50\\%' escape '\\'").rows).toEqual([['50%']]);
    expect(q("select /*+ index(e) */ s from e where s like 'a!_%' escape '!'").rows).toEqual([['a_b']]);
    expect(err("select s from e where s like 'a!b' escape '!'").code).toBe('ORA-01424');
    expect(err("select s from e where s like 'a' escape 'xx'").code).toBe('ORA-01425');
  });
  it('NUMBER(p, s) 四舍五入并检查精度，存取后仍然有效', () => {
    q('create table m (a number(5, 2), b number(3), c int, d number)');
    q('insert into m values (1.005, 2.5, -2.5, 1.23456)');
    expect(q('select * from m').rows).toEqual([[1.01, 3, -3, 1.23456]]);
    db = Database.restore(structuredClone(db.dump()));
    expect(err('insert into m (a) values (999.999)').code).toBe('ORA-01438');
    expect(err('update m set b = 1000').code).toBe('ORA-01438');
    expect(q('select count(*) from m').rows).toEqual([[1]]);
  });
  it('TRUNCATE 清空表和索引，之后可以继续插入', () => {
    q('truncate table dept');
    expect(q('select count(*) from dept').rows).toEqual([[0]]);
    q("insert into dept values (10, '新部门', null)");
    expect(q('select dname from dept where deptno = 10').rows).toEqual([['新部门']]);
    expect(err('truncate table nope').code).toBe('ORA-00942');
  });
});
