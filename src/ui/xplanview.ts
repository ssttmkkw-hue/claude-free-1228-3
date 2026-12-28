import { explainOp, formatXplan, parseXplan, reviewXplan, xplanTree, type RunResult, type XRow } from '../engine';
import { fill, h, toast } from './dom';
import { PlanView } from './planview';
import type { Frame } from './replay';

const SAMPLE = `-------------------------------------------------------------------------------------------------------
| Id  | Operation                             | Name          | Starts | E-Rows | A-Rows | Buffers | Reads |
-------------------------------------------------------------------------------------------------------
|   0 | SELECT STATEMENT                      |               |      1 |        |     20 |     318K|  9120 |
|*  1 |  COUNT STOPKEY                        |               |      1 |        |     20 |     318K|  9120 |
|   2 |   VIEW                                |               |      1 |     12 |     20 |     318K|  9120 |
|*  3 |    SORT ORDER BY STOPKEY              |               |      1 |     12 |     20 |     318K|  9120 |
|   4 |     NESTED LOOPS                      |               |      1 |     12 |  81250 |     318K|  9120 |
|*  5 |      TABLE ACCESS FULL                | T_ORDER       |      1 |     12 |  81250 |   24310 |  8800 |
|*  6 |      TABLE ACCESS BY INDEX ROWID      | T_CUSTOMER    |  81250 |      1 |  81250 |     294K|   320 |
|*  7 |       INDEX UNIQUE SCAN               | PK_CUSTOMER   |  81250 |      1 |  81250 |     163K|    40 |
-------------------------------------------------------------------------------------------------------

Predicate Information (identified by operation id):
---------------------------------------------------

   1 - filter(ROWNUM<=20)
   3 - filter(ROWNUM<=20)
   5 - filter(("O"."STATUS"='DONE' AND TO_NUMBER("O"."REGION_CODE")=21))
   6 - filter("C"."DELETED"='N')
   7 - access("O"."CUST_ID"="C"."CUST_ID")`;

/** 读计划：粘贴 DBMS_XPLAN 的文本，画成树并给出点评。全部在本地解析。 */
export class XplanView {
  el: HTMLElement;
  private area = h('textarea', { spellcheck: 'false', 'aria-label': 'DBMS_XPLAN 文本', placeholder: '把 DBMS_XPLAN 的输出粘贴到这里，要包含表头那一行' }) as HTMLTextAreaElement;
  private view: PlanView;
  private finds = h('div');
  private detail = h('div.xdetail');
  private rows: XRow[] = [];
  constructor(private last: () => RunResult | undefined) {
    const pv = h('div');
    this.view = new PlanView(pv, (id) => this.show(id));
    this.area.value = SAMPLE;
    this.el = h('div.xplan', null,
      h('div.cmp-bar', null, h('button.primary', { onclick: () => this.draw() }, '画成计划树'), h('button', { onclick: () => { this.area.value = SAMPLE; this.draw(); } }, '示例'),
        h('button', { onclick: () => { const r = this.last(); if (!r?.plan || r.plan.op === 'INSERT') return toast('先在解剖台运行一条查询', true); this.area.value = formatXplan(r); this.draw(); } }, '取解剖台最近的计划'),
        h('p', null, '生产库里的计划也可以放心粘贴：解析完全在这个页面里进行，不会发往任何地方。')),
      h('div.xcols', null, h('section', null, this.area, h('h3', null, '点评'), this.finds), h('section', null, pv, this.detail)));
    this.draw();
  }
  private draw() {
    try { this.rows = parseXplan(this.area.value); } catch (e) {
      this.rows = [];
      this.view.clear((e as Error).message);
      fill(this.finds); fill(this.detail);
      return;
    }
    const { plan, op } = xplanTree(this.rows);
    this.view.load({ plan, op, events: [], explainOnly: true } as unknown as RunResult);
    this.view.render({ i: 0, active: -1, ops: new Map([...op].map(([k, v]) => [k, { ...v, open: false }])) } as Frame, true);
    const fs = reviewXplan(this.rows);
    fill(this.finds, h('ul.finds', null, fs.map((f) => h('li.' + f.level, null, f.id !== null ? h('button.link', { onclick: () => this.show(f.id) }, `第 ${f.id} 步`) : null, f.text))));
    this.show(fs.find((f) => f.id !== null)?.id ?? 0);
  }
  private show(id: number | null) {
    const r = this.rows.find((x) => x.id === id);
    if (!r) return fill(this.detail);
    const [cn, about] = explainOp(r.op);
    const v = (n: number | null) => (n === null ? '—' : n.toLocaleString('en-US'));
    fill(this.detail, h('div.ophead', null, h('strong', null, `${r.id}  ${r.op}`), h('span', null, `${cn} ${r.name}`)), about ? h('p', null, about) : null,
      h('dl.facts', null, ([['估算行数', v(r.est)], ['实际行数', v(r.act)], ['启动次数', v(r.starts)], ['累计逻辑读', v(r.buffers)], ['累计物理读', v(r.reads)], ['代价', v(r.cost)]] as const).map(([k, x]) => h('div', null, h('dt', null, k), h('dd', null, x)))),
      r.preds.map((p) => h('div.pred', null, h('b', null, p.kind === 'access' ? '定位条件' : '过滤条件'), h('code', null, p.text))));
  }
}
