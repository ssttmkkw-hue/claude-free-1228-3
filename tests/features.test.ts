/** 集合运算、函数索引、排序合并连接，以及一批修过的缺陷。 */
import { beforeEach, describe, expect, it } from 'vitest';
import { buildSamples } from '../src/data/samples';
import { Database, formatXplan, parse, quoteName, reviewXplan, parseXplan, showKey, hashKey, splitCsv, SqlError, today, toCsv, walkPlan, type RunResult } from '../src/engine';
import { describe as say, Replay } from '../src/ui/replay';

let db: Database;
beforeEach(() => { db = buildSamples(); });
const q = (s: string): RunResult => db.runScript(s).at(-1)!;
const ops = (r: RunResult) => [...walkPlan(r.plan!)].map((n) => n.label);
const err = (s: string): SqlError => { try { q(s); } catch (e) { expect(e).toBeInstanceOf(SqlError); return e as SqlError; } throw new Error('本应报错：' + s); };
/** 逐条事件都能讲成人话，且回放终点与引擎统计一致 */
const replayOk = (r: RunResult) => {
  const p = new Replay(r), end = p.seek(p.n), nodes = new Map([...walkPlan(r.plan!)].map((n) => [n.id, n]));
  for (const [id, o] of r.op) expect(end.ops.get(id)).toMatchObject(o);
  expect(end.out).toBe(r.affected);
  for (const e of r.events) expect(say(e, r, nodes.get(e.op))).not.toMatch(/undefined|NaN|\[object/);
};

describe('集合运算', () => {
  it('UNION 去重，UNION ALL 不去重，列名取自第一个查询', () => {
    const a = q("select 1 编号, 'a' x union all select 1, 'a' union all select 2, null");
    expect(a.rows).toEqual([[1, 'a'], [1, 'a'], [2, null]]);
    expect(a.columns.map((c) => c.name)).toEqual(['编号', 'X']);
    expect(q("select 1, 'a' union select 1, 'a' union select 2, null").rows).toEqual([[1, 'a'], [2, null]]);
  });
  it('INTERSECT 与 MINUS 把 NULL 当成相同的值', () => {
    expect(q('select deptno from dept minus select deptno from emp').rows).toEqual([[80]]);
    expect(q('select null from dual intersect select null from dual').rows).toEqual([[null]]);
    expect(q('select null from dual minus select null from dual').rows).toEqual([]);
  });
  it('从左到右结合，括号可以改变次序', () => {
    expect(q('select 1 union all select 1 union select 1').rows).toEqual([[1]]);
    expect(q('select 1 union all (select 1 union select 1)').rows).toEqual([[1], [1]]);
    expect(q('(select 1 union select 2) minus select 2').rows).toEqual([[1]]);
    expect(q('select 1 union (select 2 minus select 2)').rows).toEqual([[1]]);
  });
  it('ORDER BY 与行数限制作用于合并后的结果；括号里的只管那一段', () => {
    expect(q('select dname n from dept where deptno = 10 union all select ename from emp where empno = 1001 order by n desc').rows).toEqual([['总裁办'], ['周明远']]);
    expect(q('select 3 a union all select 1 union all select 2 order by a desc fetch first 2 rows only').rows).toEqual([[3], [2]]);
    expect(q('(select sal from emp order by sal desc fetch first 1 rows only) union all (select sal from emp order by sal fetch first 1 rows only)').rows.length).toBe(2);
    expect(q('(select ename from emp order by sal desc fetch first 1 rows only)').rows).toEqual([['周明远']]);
  });
  it('重名列各取各的值', () => expect(q('select 1 a, 2 a union all select 3, 4 order by 2 desc').rows).toEqual([[3, 4], [1, 2]]));
  it('连续的 UNION 合并成一次去重', () => expect(ops(q('select 1 union select 2 union select 3')).filter((x) => x === 'HASH UNIQUE').length).toBe(1));
  it('取够行数就停，后面的分支不会启动', () => {
    const r = q('select order_id from orders where order_id = 1 union all select customer_id from customers fetch first 1 rows only');
    expect(r.logical).toBeLessThan(5);
  });
  it('可以放进 WITH、内联视图、IN、相关子查询和 INSERT', () => {
    expect(q('with t as (select 1 a union select 2) select sum(a) from t').rows).toEqual([[3]]);
    expect(q('with t as (select 1 a) select a from t union all select a + 1 from t').rows).toEqual([[1], [2]]);
    expect(q('select dname from dept where deptno in (select 10 union select 20)').rows.length).toBe(2);
    expect(q('select d.deptno from dept d where exists (select 1 from emp e where e.deptno = d.deptno union select 1 from dual where d.deptno = 80)').rows.length).toBe(8);
    q('create table u1 (a number)');
    expect(q('insert into u1 select 1 union all select 1 union all select 2').affected).toBe(3);
  });
  it('报错说得清楚', () => {
    expect(err('select 1, 2 union select 1')).toMatchObject({ code: 'ORA-01789' });
    expect(err("select 1 union select 'a'")).toMatchObject({ code: 'ORA-01790' });
    expect(err('select ename from emp order by ename union select dname from dept').hint).toMatch('最后一个查询');
    expect(err('select ename from emp union select dname from dept order by sal').message).toMatch('SAL');
    expect(err('select 1 union').message).toMatch('SELECT');
    expect(err('select ename from emp uion select 1').hint).toMatch('UNION');
  });
  it.each(['select deptno from dept minus select deptno from emp', 'select city from customers intersect select loc from dept', 'select city from customers union select loc from dept order by 1'])('回放一致：%s', (s) => replayOk(q(s)));
});

describe('函数索引', () => {
  it('表达式一致就能定位，结果不变', () => {
    const s = "select count(*) from orders where to_char(order_date, 'YYYY-MM') = '2024-06'";
    const a = q(s);
    q("create index fx on orders (to_char(order_date, 'YYYY-MM'))");
    const b = q(s);
    expect(ops(b)).toContain('INDEX RANGE SCAN');
    expect(b.rows).toEqual(a.rows);
    expect(b.logical * 4).toBeLessThan(a.logical);
    replayOk(b);
  });
  it('改善估算：表达式有了自己的统计信息', () => {
    const s = "select * from orders where to_char(order_date, 'YYYY-MM') = '2024-06'";
    const off = (r: RunResult) => { const n = r.opt!.rels[0].estRows; return Math.max(n / r.affected, r.affected / n); };
    const before = off(q(s));
    q("create index fx on orders (to_char(order_date, 'YYYY-MM'))");
    expect(off(q(s))).toBeLessThan(before);
    expect(off(q(s))).toBeLessThan(1.5);
  });
  it('隐式转换也能用上 TO_NUMBER 索引', () => {
    q('create index fx on emp (to_number(phone))');
    expect(ops(q('select ename from emp where phone = 13800000001'))).toContain('INDEX RANGE SCAN');
  });
  it('写法不一致时说明原因；普通列则建议建函数索引', () => {
    expect(q("select * from orders where to_char(order_date, 'YYYY') = '2024'").opt!.rels[0].notes.join()).toMatch('CREATE INDEX');
    q("create index fx on orders (to_char(order_date, 'YYYY-MM'))");
    expect(q("select * from orders where to_char(order_date, 'YYYY') = '2024'").opt!.rels[0].notes.join()).toMatch('写法完全一致');
  });
  it('修改数据时同步维护，唯一约束有效，出错则回滚', () => {
    q('create table m (id number, code varchar2(10))');
    q("insert into m values (1, 'ab'), (2, 'cd')");
    q('create unique index um on m (upper(code))');
    expect(err("insert into m values (3, 'AB')").code).toBe('ORA-00001');
    q("update m set code = 'xy' where id = 1");
    expect(q("select id from m where upper(code) = 'XY'").rows).toEqual([[1]]);
    expect(q("select id from m where upper(code) = 'AB'").rows).toEqual([]);
    q('delete from m where id = 1');
    expect([...db.indexes.get('UM')!.tree.all()].length).toBe(1);
  });
  it('已有数据算不出表达式时拒绝建索引，不留残余', () => {
    expect(err('create index bad on emp (to_number(ename))').code).toBe('ORA-01722');
    expect(db.indexes.has('BAD')).toBe(false);
  });
  it('借函数索引省掉排序', () => {
    q('create table s (id number not null, w varchar2(9))');
    q("insert into s values (1,'b'),(2,'A'),(3,'c')");
    q('create index sx on s (upper(w), id)');
    const r = q('select /*+ index(s sx) */ upper(w) from s order by upper(w)');
    expect(ops(r).join()).not.toContain('SORT');
    expect(r.rows).toEqual([['A'], ['B'], ['C']]);
  });
  it('不合法的表达式', () => {
    expect(err('create index b on emp (sysdate - hiredate)').code).toBe('ORA-01743');
    expect(err('create index b on emp (count(sal))').code).toBe('ORA-00934');
    expect(err('create index b on emp (1 + 1)').code).toBe('ORA-02327');
    expect(err('create index b on emp (upper(nope))').code).toBe('ORA-00904');
    expect(err('create index b on emp (sal desc)').message).toMatch('降序');
  });
  it('存取之后仍然可用', () => {
    q('create index fx on emp (upper(ename), sal * 12)');
    const back = Database.restore(structuredClone(db.dump()));
    expect(back.indexes.get('FX')!.stats).toEqual(db.indexes.get('FX')!.stats);
    back.run("insert into emp (empno, ename, job, hiredate, sal) values (1, 'bob', 'x', sysdate, 100)");
    expect(back.run("select empno from emp where upper(ename) = 'BOB' and sal * 12 = 1200").rows).toEqual([[1]]);
  });
});

describe('排序合并连接', () => {
  const base = 'd.dname, e.ename from dept d join emp e on e.deptno = d.deptno';
  it('结果与哈希连接相同', () => {
    const m = q(`select /*+ leading(d e) use_merge(e) */ ${base}`), h = q(`select /*+ use_hash(e) */ ${base}`);
    expect(ops(m)).toContain('MERGE JOIN');
    expect(m.rows.map(String).sort()).toEqual(h.rows.map(String).sort());
    replayOk(m);
  });
  it('已经有序的一侧不再排序', () => {
    const r = q('select /*+ leading(o) use_merge(i) index(o pk_orders) index(i pk_order_items) */ o.order_id, i.line_no from orders o join order_items i on i.order_id = o.order_id');
    expect(ops(r)).toContain('MERGE JOIN');
    expect(ops(r)).not.toContain('SORT JOIN');
  });
  it('不能用时给出提醒', () => expect(q('select /*+ use_merge(e) */ * from dept d left join emp e on e.deptno = d.deptno').opt!.warnings.join()).toMatch('USE_MERGE'));
  it('导出的计划可以读回来', () => expect(reviewXplan(parseXplan(formatXplan(q(`select /*+ leading(d e) use_merge(e) */ ${base}`)))).length).toBeGreaterThan(0));
});

describe('修过的缺陷', () => {
  it('多列键里含分隔符时，连接和分组不会混淆', () => {
    q("create table h (a varchar2(10), b varchar2(10)); insert into h values ('x|y','z'),('x','y|z'),('a|''b','c'),('a','b|''c'),('#1','\\'),('\\','#1')");
    for (const hint of ['use_hash(h2)', 'use_nl(h2)', 'use_merge(h2)']) expect(q(`select /*+ ${hint} */ count(*) from h h1 join h h2 on h1.a = h2.a and h1.b = h2.b`).rows, hint).toEqual([[6]]);
    expect(q('select a, b, count(*) from h group by a, b').rows.length).toBe(6);
    expect(showKey(hashKey(['x|y', 1, null, '#a\\']))).toBe('x|y, 1, NULL, #a\\');
  });
  it('不存在的日期写不进去，日期溢出报 SQL 错误', () => {
    q('create table d (x date)');
    expect(err("insert into d values ('2024-13-45')").code).toBe('ORA-01861');
    expect(err("select date '2024-01-01' + 1e9 from dual").code).toBe('ORA-01841');
    expect(err("select add_months(date '2024-01-01', 1e6) from dual").code).toBe('ORA-01841');
  });
  it('约束冲突的建表语句不留下半张表', () => {
    expect(err('create table z (a number primary key unique)').code).toBe('ORA-01408');
    expect(db.tables.has('Z')).toBe(false);
    expect(db.indexes.has('PK_Z')).toBe(false);
    q('create table z (a number primary key)');
  });
  it('数字转换只认十进制，负号不会产生 NaN', () => {
    for (const s of ["to_number(' ')", "to_number('0x10')", "-'abc'", "' ' + 1", "to_number('Infinity')"]) expect(err(`select ${s} from dual`).code, s).toBe('ORA-01722');
    expect(q("select -'12', to_number(' 3.5 '), to_number('1e2') from dual").rows).toEqual([[-12, 3.5, 100]]);
    expect(err("select -date '2024-01-01' from dual").code).toBe('ORA-00932');
    expect(err('select 1e308 * 10 from dual').code).toBe('ORA-01426');
  });
  it('TO_CHAR 支持引号里的原文', () => expect(q(`select to_char(date '2024-03-05', 'YYYY"年"MM"月"') from dual`).rows).toEqual([['2024年03月']]));
  it('今天按本地时区算', () => expect(today(new Date(2024, 0, 2, 0, 30))).toBe('2024-01-02'));
  it('省略 FROM 等于查 DUAL', () => { expect(q('select 1 + 1').rows).toEqual([[2]]); expect(parse('select 1; select 2').length).toBe(2); });
  it('保留字和小写名字会加引号', () => expect(['EMP', 'ORDER', 'a b', '城市'].map(quoteName)).toEqual(['emp', '"ORDER"', '"a b"', '城市']));
  it('结果导出成 CSV 可以原样读回', () => {
    const rows = [['a,b', 1, null], ['他说"好"\n第二行', -2, ' x ']];
    expect(splitCsv(toCsv([{ name: 'A' }, { name: 'B' }, { name: 'C' }], rows))).toEqual([['A', 'B', 'C'], ['a,b', '1', ''], ['他说"好"\n第二行', '-2', ' x ']]);
  });
});
