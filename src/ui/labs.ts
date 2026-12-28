import { LABS, prepareLab, type Lab } from '../data/labs';
import type { Database, RunResult } from '../engine';
import { fill, h } from './dom';
import { getPref, setPref } from './store';

export interface LabHost { db(): Database; load(sql: string, run: boolean): void; compare(a: string, b: string): void; tab(t: string): void; changed(): void; layout(): void }

/** 引导实验：左侧一栏，跑出预期结果后自动打勾并给出解释。 */
export class LabsPanel {
  private lab: Lab | null = null;
  private step = 0;
  private ok = false;
  private done: Record<string, boolean> = getPref('labs', {});
  constructor(private el: HTMLElement, private host: LabHost) { this.render(); }
  get open() { return !this.el.hidden; }
  toggle(on = this.el.hidden) { this.el.hidden = !on; setPref('labsOpen', on); this.host.layout(); }
  start(l: Lab) {
    this.lab = l; this.step = 0; this.ok = false;
    prepareLab(this.host.db(), l);
    this.host.changed();
    this.render();
    if (l.steps[0].sql) this.host.load(l.steps[0].sql, false);
  }
  /** 每次执行 SQL 后调用，判断当前步骤是否达成。 */
  notify(r: RunResult) {
    const s = this.lab?.steps[this.step];
    if (!s?.check || this.ok || !s.check(r)) return;
    this.pass();
  }
  private pass() {
    this.ok = true;
    if (this.step === this.lab!.steps.length - 1) { this.done[this.lab!.id] = true; setPref('labs', this.done); }
    this.render();
  }
  private render() {
    const l = this.lab;
    if (!l) {
      const n = LABS.filter((x) => this.done[x.id]).length;
      fill(this.el, h('header', null, h('h2', null, '引导实验'), h('button.x', { 'aria-label': '收起实验栏', title: '收起', onclick: () => this.toggle(false) }, '×')),
        h('p.goal', null, n === LABS.length ? '全部完成。可以自己写 SQL 继续探索了。' : `从第一个开始，每个几分钟。已完成 ${n} / ${LABS.length}。`),
        h('ol.lablist', null, LABS.map((x) => h('li' + (this.done[x.id] ? '.done' : ''), null, h('button', { onclick: () => this.start(x) }, h('b', null, x.title), h('span', null, x.goal))))));
      return;
    }
    const s = l.steps[this.step], last = this.step === l.steps.length - 1;
    const next = LABS[LABS.indexOf(l) + 1];
    fill(this.el,
      h('header', null, h('button.link', { onclick: () => { this.lab = null; this.render(); } }, '← 全部实验'), h('button.x', { 'aria-label': '收起实验栏', title: '收起', onclick: () => this.toggle(false) }, '×')),
      h('h2', null, l.title), h('p.goal', null, l.goal),
      h('div.dots', { 'aria-label': `第 ${this.step + 1} 步，共 ${l.steps.length} 步` }, l.steps.map((_, i) => h('i' + (i < this.step || (i === this.step && this.ok) ? '.done' : i === this.step ? '.cur' : '')))),
      h('div.labstep', null, h('p', null, s.text), s.sql ? h('pre', null, s.sql) : null,
        h('div.acts', null, s.sql ? h('button.primary', { onclick: () => { if (s.tab) this.host.tab(s.tab); this.host.load(s.sql!, true); } }, '填入并运行') : null,
          s.compare ? h('button.primary', { onclick: () => { this.host.compare(...s.compare!); if (!this.ok) this.pass(); } }, '去对比') : null)),
      this.ok ? h('div.after', { role: 'status' }, h('b', null, '看到了什么'), h('p', null, s.after)) : null,
      h('div.acts.nav', null,
        h('button', { disabled: this.step === 0, onclick: () => { this.step--; this.ok = true; this.render(); } }, '上一步'),
        !last ? h('button' + (this.ok ? '.primary' : ''), { onclick: () => { this.step++; this.ok = false; this.render(); const n2 = l.steps[this.step]; if (n2.sql) this.host.load(n2.sql, false); } }, this.ok ? '下一步' : '跳过')
          : next && this.ok ? h('button.primary', { onclick: () => this.start(next) }, `下一个：${next.title}`) : null));
  }
}
