import { describe, expect, it } from 'vitest';
import { SCENARIOS, TxSim, type Sid } from '../src/engine/mvcc';

const play = (...xs: [Sid, string][]) => { const t = new TxSim(); for (const [s, q] of xs) t.exec(s, q); return t; };
const last = (t: TxSim) => t.s.log.at(-1)!;
const bal = (t: TxSim, id: number) => t.s.rows.find((r) => r.id === id)!.versions[0].data![2];
const up = (id: number, d: number) => `update account set balance = balance + ${d} where id = ${id}`;

describe('事务模拟器', () => {
  it('看不见未提交的修改，自己的修改自己看得见', () => {
    const q = 'select balance from account where id = 1';
    const t = play(['A', up(1, -300)], ['B', q]);
    expect(last(t)).toMatchObject({ rows: [[1000]], seen: { 1: 1 } });
    t.exec('A', q); expect(last(t).rows).toEqual([[700]]);
    t.exec('A', 'commit'); t.exec('B', q); expect(last(t).rows).toEqual([[700]]);
  });
  it('回滚恢复旧值并释放锁', () => {
    const t = play(['A', 'delete from account where id = 1'], ['A', "insert into account values (9,'新',1)"], ['A', 'rollback']);
    expect(t.s.rows.map((r) => [r.id, r.versions.length, r.lock])).toEqual([[1, 1, null], [2, 1, null], [3, 1, null]]);
  });
  it('可串行化：快照固定，没有幻读', () => {
    const q = 'select count(*) from account';
    const t = play(['B', 'set transaction isolation level serializable'], ['B', q], ['A', "insert into account values (4,'甲',1)"], ['A', 'commit'], ['B', q]);
    expect(last(t).rows).toEqual([[3]]);
    t.exec('B', 'commit'); t.exec('B', q); expect(last(t).rows).toEqual([[4]]);
  });
  it('等锁的语句在对方提交后按新值重算', () => {
    const t = play(['A', up(1, 200)], ['B', up(1, 500)]);
    expect(last(t).kind).toBe('wait');
    t.exec('B', 'select 1 from dual'); expect(last(t).kind).toBe('error');
    t.exec('A', 'commit');
    expect(bal(t, 1)).toBe(1700);
    expect(t.s.log.find((e) => e.kind === 'wait')!.resumed).toBe(last(t).n);
  });
  it('对方提交后不再满足 WHERE，则更新 0 行', () => {
    const t = play(['A', 'update account set balance = 0 where id = 1'], ['B', 'update account set balance = 5 where id = 1 and balance = 1000'], ['A', 'commit']);
    expect(last(t).text).toMatch('0 行');
    expect(bal(t, 1)).toBe(0);
  });
  it('死锁：先等待的一方报错，只回滚语句，锁仍保留', () => {
    const t = play(['A', up(1, -1)], ['B', up(2, -1)], ['A', up(2, 1)], ['B', up(1, 1)]);
    expect(last(t)).toMatchObject({ sid: 'A', kind: 'error' });
    expect(last(t).text).toMatch('ORA-00060');
    expect(t.s.sessions.B.wait).not.toBeNull();
    expect(t.s.rows[0].lock).toBe(t.s.sessions.A.tx!.id);
    t.exec('A', 'rollback');
    expect(t.s.sessions.B.wait).toBeNull();
    t.exec('B', 'commit');
    expect([bal(t, 1), bal(t, 2)]).toEqual([1001, 999]);
  });
  it('可串行化下的写冲突报 ORA-08177', () => {
    const t = play(['A', 'set transaction isolation level serializable'], ['A', 'select * from account'], ['B', up(1, 5)], ['B', 'commit'], ['A', up(1, 1)]);
    expect(last(t).text).toMatch('ORA-08177');
  });
  it('NOWAIT 立即返回；同主键插入要等待', () => {
    const t = play(['A', up(1, 1)], ['B', 'select * from account where id = 1 for update nowait']);
    expect(last(t).text).toMatch('ORA-00054');
    const u = play(['A', "insert into account values (7,'甲',1)"], ['B', "insert into account values (7,'乙',2)"]);
    expect(last(u).kind).toBe('wait');
    u.exec('A', 'commit'); expect(last(u).text).toMatch('ORA-00001');
  });
  it.each(SCENARIOS.map((s) => [s.title, s] as const))('剧本可以走完：%s', (_, s) => {
    const t = new TxSim();
    for (const x of s.steps) t.exec(x.sid, x.sql);
    expect(t.s.sessions.A.tx ?? t.s.sessions.B.tx).toBe(s.id === 'ser' ? t.s.sessions.A.tx : null);
    expect(t.s.sessions.A.wait ?? t.s.sessions.B.wait).toBeNull();
    const want: Record<string, unknown> = { read: 700, lost: 1500, lock: 1700, dead: 1100, ser: 1700 };
    if (want[s.id]) expect(bal(t, 1)).toBe(want[s.id]);
    const allowed: Record<string, number> = { dead: 1, ser: 1 };
    expect(t.s.log.filter((e) => e.kind === 'error').length).toBe(allowed[s.id] ?? 0);
  });
});
