import { describe, expect, it } from 'vitest';
import { buildSamples } from '../src/data/samples';
import { Database, decodeText, formatXplan, inferCsv, parseXplan, reviewXplan, splitCsv, walkPlan } from '../src/engine';

describe('CSV', () => {
  it('引号、换行、分隔符与空行', () => {
    expect(splitCsv('﻿a,b\r\n"x,1","说""好""\n的"\r\n\r\n3,\n')).toEqual([['a', 'b'], ['x,1', '说"好"\n的'], ['3', '']]);
    expect(splitCsv('a\tb\n1,5\t2')).toEqual([['a', 'b'], ['1,5', '2']]);
  });
  it('推断类型：前导零是编号，日期统一格式，空值为 NULL', () => {
    const { columns, rows } = inferCsv('工号,金额,入职日期,金额,2024\n007,1.5,2024/3/1,,a\n008,-2,2024-12-31,3,b');
    expect(columns.map((c) => [c.name, c.type, c.notNull])).toEqual([['工号', 'VARCHAR2', true], ['金额', 'NUMBER', true], ['入职日期', 'DATE', true], ['金额_2', 'NUMBER', false], ['C_2024', 'VARCHAR2', true]]);
    expect(rows[0]).toEqual(['007', 1.5, '2024-03-01', null, 'a']);
  });
  it('导入后可以查询', () => {
    const db = new Database();
    const { columns, rows } = inferCsv('城市,n\n北京,1\n上海,2');
    db.importTable('CITY', columns, rows);
    expect(db.run('select 城市 from city where n = 2').rows).toEqual([['上海']]);
    expect(() => db.importTable('BAD', columns, [['京'.repeat(99), 1]])).toThrow();
    expect(db.tables.has('BAD')).toBe(false);
  });
  it('GBK 解码', () => expect(decodeText(new Uint8Array([0xb1, 0xb1, 0xbe, 0xa9]))).toBe('北京'));
  it('只有表头时报错', () => expect(() => inferCsv('a,b')).toThrow('一行数据'));
});

describe('DBMS_XPLAN', () => {
  it('导出再读回，结构与数字一致', () => {
    const db = buildSamples();
    const r = db.run("select c.name, count(*) from customers c join orders o on o.customer_id = c.customer_id where o.status = '已完成' group by c.name order by 2");
    const x = parseXplan(formatXplan(r)), ns = [...walkPlan(r.plan!)];
    expect(x.map((y) => [y.id, y.op, y.name, y.act])).toEqual(ns.map((n) => [n.id, n.label, n.obj ?? '', r.op.get(n.id)!.rows]));
    expect(x[0].buffers).toBe(r.logical);
    for (const n of ns) for (const c of n.children) expect(x.find((y) => y.id === c.id)!.parent).toBe(n.id);
    expect(x.some((y) => y.preds.some((p) => p.kind === 'access'))).toBe(true);
  });
  it('经典 DISPLAY 格式：K/M 单位、带百分比的代价、折行谓词', () => {
    const x = parseXplan(`Plan hash value: 1
---------------------------------------------------------------------------
| Id  | Operation          | Name | Rows  | Bytes | Cost (%CPU)| Time     |
---------------------------------------------------------------------------
|   0 | SELECT STATEMENT   |      |    14K|   532 |     7  (15)| 00:00:01 |
|*  1 |  HASH JOIN         |      |     2M|   532 |     7  (15)| 00:00:01 |
|   2 |   TABLE ACCESS FULL| DEPT |     4 |    80 |     3   (0)| 00:00:01 |
|   3 |   TABLE ACCESS FULL| EMP  |    14 |   252 |     3   (0)| 00:00:01 |
---------------------------------------------------------------------------
Predicate Information (identified by operation id):
---------------------------------------------------
   1 - access("E"."DEPTNO"="D"."DEPTNO" AND
              "E"."X"="D"."X")
Note
-----
   - this is an adaptive plan`);
    expect(x.map((r) => [r.est, r.cost, r.parent])).toEqual([[14000, 7, null], [2e6, 7, 0], [4, 3, 1], [14, 3, 1]]);
    expect(x[1].preds).toEqual([{ kind: 'access', text: '"E"."DEPTNO"="D"."DEPTNO" AND "E"."X"="D"."X"' }]);
    expect(reviewXplan(x)[0].text).toMatch('只有估算值');
  });
  it('提前停止只豁免“实际偏少”，不豁免“实际偏多”', () => {
    const plan = (est: number, act: number) => reviewXplan(parseXplan(`| Id | Operation | Name | Starts | E-Rows | A-Rows |
| 0 | SELECT STATEMENT | | 1 | | 20 |
| 1 |  COUNT STOPKEY | | 1 | | 20 |
| 2 |   TABLE ACCESS FULL | T | 1 | ${est} | ${act} |`)).some((f) => f.level === 'bad');
    expect([plan(50000, 20), plan(12, 81250)]).toEqual([false, true]);
  });
  it('内容不对时给出说明', () => expect(() => parseXplan('select 1')).toThrow('表头'));
});
