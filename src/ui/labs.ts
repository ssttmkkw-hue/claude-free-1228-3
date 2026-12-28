import { LABS, prepareLab, type Lab } from '../data/labs';
import { judge, LEVELS, type Level, type Verdict } from '../data/levels';
import type { Database, RunResult } from '../engine';
import { fill, h } from './dom';
import { getPref, setPref } from './store';

export interface LabHost { db(): Database; load(sql: string, run: boolean): void; compare(a: string, b: string): void; tab(t: string): void; changed(): void; layout(): void; /** 进入或离开关卡沙盒：沙盒里的改动不影响用户自己的数据 */ sandbox(on: boolean): void }

/** 引导实验：左侧一栏，跑出预期结果后自动打勾并给出解释。 */
export class LabsPanel {
  private lab: Lab | null = null;
  private step = 0;
  private ok = false;
  private level: { l: Level; base: Set<string>; verdict: Verdict | null; hints: number; answer: boolean } | null = null;
  private best: Record<string, number> = getPref('levels', {});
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
    const g = this.level;
    if (g) {
      const v = judge(g.l, r, this.host.db(), g.base);
      if (!v) return;
      g.verdict = v;
      if (v.ok && !(this.best[g.l.id] <= v.reads)) { this.best[g.l.id] = v.reads; setPref('levels', this.best); }
      this.render();
      return;
    }
    const s = this.lab?.steps[this.step];
    if (!s?.check || this.ok || !s.check(r)) return;
    this.pass();
  }
  private pass() {
    this.ok = true;
    if (this.step === this.lab!.steps.length - 1) { this.done[this.lab!.id] = true; setPref('labs', this.done); }
    this.render();
  }
  private play(l: Level) {
    this.host.sandbox(true);
    this.level = { l, base: new Set(this.host.db().indexes.keys()), verdict: null, hints: 0, answer: false };
    this.host.load(l.sql, false);
    this.render();
  }
  private leave() { this.level = null; this.host.sandbox(false); this.render(); }

  private renderLevel() {
    const g = this.level!, { l, verdict: v } = g;
    const i = LEVELS.indexOf(l), next = LEVELS[i + 1];
    fill(this.el,
      h('header', null, h('button.link', { onclick: () => this.leave() }, '← 离开关卡'), h('button.x', { 'aria-label': '收起实验栏', title: '收起', onclick: () => this.toggle(false) }, '×')),
      h('h2', null, `第 ${i + 1} 关：${l.title}`), h('p.goal', null, l.story),
      h('div.budget', null, h('div', null, h('b', null, l.budget), '逻辑读预算'), h('div', null, h('b', null, l.maxIndex), '可新建索引'), h('div', null, h('b', null, this.best[l.id] ?? '—'), '最好成绩')),
      h('p.goal', null, '改写 SQL、建索引或收集统计信息都可以，但结果必须和原来一致。这里是沙盒，不影响你自己的数据。'),
      v ? h('div.after' + (v.ok ? '' : '.fail'), { role: 'status' }, h('b', null, v.ok ? '成功' : '还差一点'), h('p', null, v.text)) : null,
      h('ol.hints', null, l.hints.slice(0, g.hints).map((x) => h('li', null, x))),
      g.answer ? h('pre', null, l.answer) : null,
      h('div.acts', null,
        g.hints < l.hints.length ? h('button', { onclick: () => { g.hints++; this.render(); } }, `看提示（${g.hints} / ${l.hints.length}）`) : g.answer ? h('button', { onclick: () => this.host.load(l.answer, true) }, '填入答案并运行') : h('button', { onclick: () => { g.answer = true; this.render(); } }, '看参考答案'),
        h('button', { onclick: () => this.play(l) }, '重来'),
        v?.ok && next ? h('button.primary', { onclick: () => this.play(next) }, `下一关：${next.title}`) : null));
  }

  private render() {
    if (this.level) return this.renderLevel();
    const l = this.lab;
    if (!l) {
      const n = LABS.filter((x) => this.done[x.id]).length;
      fill(this.el, h('header', null, h('h2', null, '引导实验'), h('button.x', { 'aria-label': '收起实验栏', title: '收起', onclick: () => this.toggle(false) }, '×')),
        h('p.goal', null, n === LABS.length ? '全部完成。可以自己写 SQL 继续探索了。' : `从第一个开始，每个几分钟。已完成 ${n} / ${LABS.length}。`),
        h('ol.lablist', null, LABS.map((x) => h('li' + (this.done[x.id] ? '.done' : ''), null, h('button', { onclick: () => this.start(x) }, h('b', null, x.title), h('span', null, x.goal))))),
        h('h2.sec', null, '慢查询闯关'), h('p.goal', null, `在读取次数预算内完成调优。已过 ${LEVELS.filter((x) => this.best[x.id]).length} / ${LEVELS.length} 关。`),
        h('ol.lablist', null, LEVELS.map((x) => h('li' + (this.best[x.id] ? '.done' : ''), null, h('button', { onclick: () => this.play(x) }, h('b', null, x.title), h('span', null, `预算 ${x.budget} 次逻辑读${this.best[x.id] ? `，最好成绩 ${this.best[x.id]} 次` : ''}`))))));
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
