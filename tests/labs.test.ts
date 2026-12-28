import { describe, expect, it } from 'vitest';
import { EXAMPLES, LABS, prepareLab } from '../src/data/labs';
import { buildSamples } from '../src/data/samples';
import { BufferPool, walkPlan } from '../src/engine';
import { describe as say, Replay } from '../src/ui/replay';

describe('引导实验', () => {
  it('正好 11 个，编号不重复', () => expect(new Set(LABS.map((l) => l.id)).size).toBe(11));
  it.each(LABS.map((l) => [l.title, l] as const))('%s：每一步都能按说明完成', (_, lab) => {
    const db = buildSamples();
    prepareLab(db, lab);
    for (const s of lab.steps) {
      if (s.compare) {
        const [a, b] = s.compare.map((x) => db.run(x, { pool: new BufferPool(48) }));
        expect([...a.rows].map(String).sort()).toEqual([...b.rows].map(String).sort());
        expect(Math.max(a.logical, b.logical) / Math.min(a.logical, b.logical)).toBeGreaterThan(3);
      } else expect(s.check!(db.runScript(s.sql!).at(-1)!), s.sql).toBe(true);
    }
  });
  it.each(EXAMPLES.map((e) => [e.title, e.sql]))('示例可运行：%s', (_, sql) => { expect(() => buildSamples().runScript(sql)).not.toThrow(); });
});

describe('回放', () => {
  it.each([
    'select c.city, count(*) from customers c join orders o on o.customer_id = c.customer_id group by c.city order by 2',
    'insert into emp(empno, ename, job, hiredate, sal, deptno) values (5000,\'甲\',\'DBA\',sysdate,1,10),(5001,\'乙\',\'DBA\',sysdate,1,20)',
    'select /*+ leading(d e) use_merge(e) */ * from dept d join emp e on e.deptno = d.deptno',
    'select e.ename, d.dname from emp e full join dept d on d.deptno = e.deptno',
    'select /*+ use_nl(d) */ e.ename, d.dname from emp e full join dept d on d.deptno = e.deptno where e.empno < 1040 or e.empno is null',
    "select ename, level, sys_connect_by_path(ename, '/') p from emp start with mgr is null connect by prior empno = mgr and level < 3 order siblings by ename",
    'select city from customers union select loc from dept order by 1',
    'select /*+ use_nl(e) index(e) */ * from dept d join emp e on e.deptno = d.deptno',
  ])('终点状态与引擎一致，且可任意跳转：%s', (sql) => {
    const db = buildSamples();
    const r = db.run(sql);
    const p = new Replay(r);
    const end = p.seek(p.n);
    expect(end.frames).toEqual(db.pool.frames);
    expect([...end.lru.keys()]).toEqual(db.pool.order());
    expect([end.logical, end.physical, end.out]).toEqual([r.logical, r.physical, r.affected]);
    for (const [id, o] of r.op) expect(end.ops.get(id)).toMatchObject(o);
    for (const [n, t] of end.trees) expect(t.nodes).toEqual(db.indexes.get(n)!.tree.nodes);
    const mid = Math.floor(p.n * 0.6);
    const direct = structuredClone(new Replay(r).seek(mid));
    p.seek(3); p.seek(p.n);
    expect(p.seek(mid)).toEqual(direct);
    const nodes = new Map([...walkPlan(r.plan!)].map((n) => [n.id, n]));
    for (const e of r.events) expect(say(e, r, nodes.get(e.op))).not.toMatch(/undefined|NaN/);
  });
});
