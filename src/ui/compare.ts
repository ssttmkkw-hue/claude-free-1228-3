import { BufferPool, fmtNum, parse, SqlError, type Database, type PlanOptions, type RunResult } from '../engine';
import { createEditor, type Editor } from './editor';
import { fill, h, toast } from './dom';
import { PlanView } from './planview';
import { Replay } from './replay';

const MODES: [string, string, PlanOptions][] = [['auto', '由优化器决定', {}], ['noidx', '忽略所有索引', { noIndex: true }], ['nl', '只用嵌套循环', { join: 'nl' }], ['hash', '优先哈希连接', { join: 'hash' }], ['merge', '优先合并连接', { join: 'merge' }]];
interface Side { ed: Editor; mode: HTMLSelectElement; view: PlanView; el: HTMLElement; prog: HTMLElement; res?: RunResult; rp?: Replay; cum?: Float64Array }

/** 两套计划并排：各用一个全新的空缓冲池，互不影响，也不打扰主缓冲池。 */
export class CompareView {
  el: HTMLElement;
  private sides: Side[] = [];
  private table = h('div.cmp-table');
  private btn: HTMLButtonElement;
  private token = 0;
  constructor(private db: () => Database, private poolSize: () => number, a: string, b: string) {
    const side = (label: string, sql: string, mode: string): Side => {
      const host = h('div.editor.small'), pv = h('div'), prog = h('div.prog', null, h('i'));
      const sel = h('select', { 'aria-label': '执行方式' }, MODES.map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement;
      sel.value = mode;
      const el = h('section.side', null, h('header', null, h('h2', null, label), sel), host, prog, pv);
      return { ed: createEditor(host, sql, this.db, () => this.run()), mode: sel, view: new PlanView(pv), el, prog };
    };
    this.sides = [side('方案甲', a, 'noidx'), side('方案乙', b, 'auto')];
    this.btn = h('button.primary', { onclick: () => this.run() }, '开始赛跑') as HTMLButtonElement;
    this.el = h('div.compare', null,
      h('div.cmp-bar', null, this.btn, h('button', { onclick: () => { const [x, y] = this.sides; const s = x.ed.get(); x.ed.set(y.ed.get()); y.ed.set(s); } }, '交换'), h('button', { onclick: () => this.sides[1].ed.set(this.sides[0].ed.get()) }, '甲复制到乙'),
        h('p', null, '两边都从空缓冲池起步，按同样的读块速度前进。可以改 SQL、加提示，或直接切换执行方式。')),
      this.table, h('div.sides', null, this.sides.map((s) => s.el)));
    this.sides.forEach((s) => s.view.clear('还没有运行'));
  }
  set(a: string, b: string) { this.sides[0].ed.set(a); this.sides[1].ed.set(b); this.sides.forEach((s) => (s.mode.value = 'auto')); this.run(); }

  run() {
    const my = ++this.token;
    fill(this.table);
    for (const s of this.sides) {
      s.res = undefined;
      try {
        const st = parse(s.ed.get());
        if (st[0].k !== 'select') throw new SqlError('对比只支持 SELECT', st[0].pos, st[0].end).locate(s.ed.get());
        s.res = this.db().run(s.ed.get(), { ...MODES.find((m) => m[0] === s.mode.value)![2], pool: new BufferPool(this.poolSize()) });
      } catch (e) {
        const x = e as SqlError;
        s.ed.mark(x.pos ?? 0, x.end ?? 1);
        s.view.clear(e instanceof SqlError ? `第 ${x.line} 行第 ${x.col} 列：${x.message}。${x.hint}` : String(e));
        continue;
      }
      s.ed.clear();
      s.view.load(s.res);
      s.rp = new Replay(s.res);
      // 时间模型：物理读最慢，逻辑读次之，处理一行最快
      let t = 0;
      s.cum = Float64Array.from(s.res.events, (e) => (t += e.t === 'page' ? (e.hit ? 0.25 : 1) : 0.01));
    }
    const [a, b] = this.sides;
    if (!a.res || !b.res) return;
    const total = Math.max(a.cum!.at(-1) ?? 0, b.cum!.at(-1) ?? 0);
    const t0 = performance.now(), dur = matchMedia('(prefers-reduced-motion: reduce)').matches ? 1 : Math.min(7000, 1500 + total * 12);
    const at = [0, 0];
    const tick = (now: number) => {
      if (my !== this.token) return;
      const clock = ((now - t0) / dur) * total;
      let alive = false;
      this.sides.forEach((s, k) => {
        const c = s.cum!;
        while (at[k] < c.length && c[at[k]] <= clock) at[k]++;
        const done = at[k] >= c.length;
        const f = s.rp!.seek(at[k]);
        s.view.render(f, done);
        (s.prog.firstElementChild as HTMLElement).style.width = `${c.length ? (at[k] / c.length) * 100 : 100}%`;
        s.prog.classList.toggle('done', done);
        s.prog.dataset.t = `逻辑读 ${f.logical}，物理读 ${f.physical}${done ? '，完成' : ''}`;
        if (!done) alive = true;
      });
      if (alive) requestAnimationFrame(tick);
      else this.summary(a.res!, b.res!);
    };
    requestAnimationFrame(tick);
  }

  private summary(a: RunResult, b: RunResult) {
    const rows: [string, number, number][] = [['估算代价', a.plan!.cost, b.plan!.cost], ['逻辑读', a.logical, b.logical], ['物理读', a.physical, b.physical], ['执行步骤', a.totalEvents, b.totalEvents], ['返回行数', a.affected, b.affected]];
    const same = a.affected === b.affected && (a.affected > 5000 || JSON.stringify(a.rows.map((r) => JSON.stringify(r)).sort()) === JSON.stringify(b.rows.map((r) => JSON.stringify(r)).sort()));
    const [w, l] = a.logical <= b.logical ? [a, b] : [b, a];
    const x = l.logical / Math.max(1, w.logical);
    const verdict = x < 1.05 ? '两套方案的逻辑读几乎一样。' : `方案${w === a ? '甲' : '乙'}的逻辑读更少：${w.logical} 次对 ${l.logical} 次，相差 ${fmtNum(x)} 倍。`;
    fill(this.table, h('p.verdict', null, verdict, same ? '结果完全相同。' : '注意：两边返回的结果不同，它们不是等价的查询。'),
      h('table.mini.cmp', null, h('tr', null, h('th', null, '指标'), h('th', null, '方案甲'), h('th', null, '方案乙')), rows.map(([n, p, q]) => {
        const m = Math.max(p, q, 0.01);
        const cell = (v: number, o: number) => h('td' + (v < o && n !== '返回行数' ? '.better' : ''), null, h('span', null, fmtNum(v)), h('i', { style: `width:${(v / m) * 100}%` }));
        return h('tr', null, h('td', null, n), cell(p, q), cell(q, p));
      })));
    if (a.truncated || b.truncated) toast('步骤太多，动画只播放了前段，统计数字仍是完整的');
  }
}
