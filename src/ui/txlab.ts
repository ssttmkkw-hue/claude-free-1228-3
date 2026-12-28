import { initialState, SCENARIOS, SIM_NAME, simValue, TxSim, type TxEntry, type Scenario, type Sid, type SimState } from '../engine';
import { fill, h } from './dom';

/** 事务实验室：两个会话并排，下面是数据块里的版本链。每走一步存一份快照，可以任意回退。 */
export class TxLab {
  el: HTMLElement;
  private sc: Scenario | null = SCENARIOS[0];
  private at = 0;
  private hist: SimState[] = [initialState()];
  private grid = h('div.txgrid');
  private rowsEl = h('div.versions');
  private guide = h('div.txguide');
  private pick = h('div.txpick', { role: 'group', 'aria-label': '选择剧本' });
  private inputs: Record<Sid, HTMLInputElement>;
  private focus: number | null = null;

  constructor() {
    const input = (s: Sid) => h('input', { type: 'text', 'aria-label': `${SIM_NAME[s]}的 SQL`, placeholder: `在${SIM_NAME[s]}里执行一条 SQL，回车运行`, spellcheck: 'false', onkeydown: (e: KeyboardEvent) => { if (e.key === 'Enter' && !e.isComposing) this.free(s, this.inputs[s].value); } }) as HTMLInputElement;
    this.inputs = { A: input('A'), B: input('B') };
    const manual = (s: Sid) => h('div.txinput.' + s, null, this.inputs[s], h('div', null,
      h('button', { onclick: () => this.free(s, this.inputs[s].value) }, '执行'), h('button', { onclick: () => this.free(s, 'COMMIT') }, '提交'), h('button', { onclick: () => this.free(s, 'ROLLBACK') }, '回滚'),
      h('select', { 'aria-label': `${SIM_NAME[s]}常用语句`, onchange: (e: Event) => { const t = e.target as HTMLSelectElement; if (t.value) { this.inputs[s].value = t.value; this.inputs[s].focus(); } t.value = ''; } },
        h('option', { value: '' }, '常用…'), ['SELECT * FROM account', 'SELECT * FROM account WHERE id = 1 FOR UPDATE', 'SELECT * FROM account WHERE id = 1 FOR UPDATE NOWAIT', 'UPDATE account SET balance = balance + 100 WHERE id = 1', 'UPDATE account SET balance = balance - 100 WHERE id = 2', "INSERT INTO account VALUES (4, '小王', 800)", 'DELETE FROM account WHERE id = 3', 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE'].map((x) => h('option', { value: x }, x)))));
    this.el = h('div.txlab', null, this.pick,
      h('div.txcols', null,
        h('section', null, this.guide, this.grid, h('div.txinputs', null, manual('A'), manual('B'))),
        h('section.block', null, h('h2', null, '数据块与 UNDO', h('small', null, '最左边是块里的当前值，往右是能找回的旧版本')), this.rowsEl)));
    this.render();
  }
  private get s() { return this.hist[this.hist.length - 1]; }
  private load(sc: Scenario | null) { this.sc = sc; this.at = 0; this.focus = null; this.hist = [initialState()]; this.render(); }
  private push(sid: Sid, sql: string) {
    const sim = new TxSim(structuredClone(this.s));
    sim.exec(sid, sql);
    this.hist.push(sim.s);
    this.focus = null;
  }
  private next() { const x = this.sc?.steps[this.at]; if (!x) return; this.at++; this.push(x.sid, x.sql); this.render(true); }
  private back() { if (this.hist.length < 2) return; this.hist.pop(); this.focus = null; if (this.sc) this.at = Math.max(0, this.at - 1); this.render(); }
  /** 自己输入语句：剧本就此作废，但现场保留，方便从中途岔开试验。 */
  private free(sid: Sid, sql: string) { if (!sql.trim()) return; this.sc = null; this.push(sid, sql); this.inputs[sid].value = ''; this.render(true); }

  private render(scroll = false) {
    const s = this.s, sc = this.sc;
    fill(this.pick, SCENARIOS.map((x) => h('button' + (x === sc ? '.on' : ''), { onclick: () => this.load(x) }, x.title)), h('button' + (sc ? '' : '.on'), { onclick: () => this.load(null) }, '自由操作'));
    const done = sc && this.at >= sc.steps.length;
    fill(this.guide,
      h('p.goal', null, sc ? sc.goal : '两个会话随你操作。下面输入 SQL，看看会发生什么。'),
      h('p.txsay', { 'aria-live': 'polite' }, sc ? (this.at ? sc.steps[this.at - 1].say : `一共 ${sc.steps.length} 步，点「下一步」开始。`) : '表名 ACCOUNT，列有 ID、OWNER、BALANCE。支持增删改查、FOR UPDATE [NOWAIT] 和隔离级别设置。'),
      h('div.acts', null, sc ? h('button.primary', { disabled: !!done, onclick: () => this.next() }, done ? '演完了' : `下一步：${SIM_NAME[sc.steps[this.at].sid]}`) : null,
        h('button', { disabled: this.hist.length < 2, onclick: () => this.back() }, '退一步'), h('button', { onclick: () => this.load(sc) }, '重来'),
        done && SCENARIOS[SCENARIOS.indexOf(sc!) + 1] ? h('button.primary', { onclick: () => this.load(SCENARIOS[SCENARIOS.indexOf(sc!) + 1]) }, `下一个：${SCENARIOS[SCENARIOS.indexOf(sc!) + 1].title}`) : null));

    const head = (sid: Sid) => {
      const x = s.sessions[sid];
      return h('div.txhead.' + sid, null, h('h2', null, SIM_NAME[sid]), h('span', null, x.iso === 'SER' ? '可串行化' : '读已提交'), h('span', null, x.wait ? h('b.waiting', null, `等待事务 ${x.wait.holder}`) : x.tx ? h('b', null, `事务 ${x.tx.id} 进行中`) : '没有事务'));
    };
    fill(this.grid, head('A'), h('div.txscn', null, h('small', null, '当前 SCN'), h('b', null, s.scn)), head('B'),
      s.log.length ? s.log.flatMap((e) => this.entry(e)) : h('p.empty', null, '时间从上往下走，还没有语句。'));
    if (scroll) this.grid.lastElementChild?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
    this.versions();
  }

  private entry(e: TxEntry): HTMLElement[] {
    const pending = e.kind === 'wait' && e.resumed === undefined;
    const on = this.focus === e.n || (this.focus === null && e.n === this.s.log.length - 1);
    const card = h(`div.txe.${e.sid}.k-${e.kind}${on ? '.on' : ''}${pending ? '.pending' : ''}`, { tabindex: e.seen ? 0 : undefined, onclick: () => { if (e.seen) { this.focus = e.n; this.render(); } }, title: e.seen ? '点击查看它读到了哪些版本' : undefined },
      h('code', null, e.from !== undefined ? '（等待结束，继续执行）' : null, e.sql),
      e.rows ? h('table.mini', null, h('tr', null, e.cols!.map((c) => h('th', null, c))), e.rows.slice(0, 8).map((r) => h('tr', null, r.map((v) => h('td', null, simValue(v)))))) : null,
      h('p', null, e.text));
    const mid = h('div.txtick', null, String(e.scn));
    return e.sid === 'A' ? [card, mid, h('div')] : [h('div'), mid, card];
  }

  private versions() {
    const s = this.s;
    const look = s.log[this.focus ?? s.log.length - 1];
    const owner = (tx: number): Sid | null => (s.sessions.A.tx?.id === tx ? 'A' : s.sessions.B.tx?.id === tx ? 'B' : null);
    const waits = (['A', 'B'] as Sid[]).filter((x) => s.sessions[x].wait);
    fill(this.rowsEl,
      look?.seen ? h('p.meta', null, `橙框是${SIM_NAME[look.sid]}「${look.sql.length > 34 ? look.sql.slice(0, 34) + '…' : look.sql}」读到的版本，快照 SCN ${look.snap}。`) : null,
      [...s.rows].sort((a, b) => a.id - b.id).map((r) => {
        const lk = r.lock !== null ? owner(r.lock) : null;
        const q = waits.filter((x) => s.sessions[x].wait!.row === r.id);
        const seen = look?.seen?.[r.id];
        return h('div.vrow', null,
          h('div.vlock', null, h('b', null, `${r.id} 号`), lk ? h('span.lock.' + lk, null, `${SIM_NAME[lk].slice(2)}持锁`) : h('small', null, '无锁'), q.map((x) => h('span.queue.' + x, null, `${SIM_NAME[x].slice(2)}在等`))),
          h('div.chain-row', null, r.versions.slice(0, 5).flatMap((v, i) => [
            i ? h('i.arrow', { 'aria-hidden': 'true' }, '←') : null,
            h(`div.ver${i ? '.old' : ''}${v.scn === null ? '.dirty.' + (owner(v.tx) ?? '') : ''}${seen === i && look && s.log.length ? '.seen' : ''}`, null,
              h('b', null, v.data ? simValue(v.data[2]) : '已删除'), h('small', null, v.data ? simValue(v.data[1]) : ''), h('em', null, v.scn === null ? `事务 ${v.tx} 未提交` : `SCN ${v.scn}`)),
          ])));
      }),
      waits.length ? h('div.waitgraph', { role: 'status' }, waits.map((x) => h('p', null, `${SIM_NAME[x]} 在等 ${SIM_NAME[x === 'A' ? 'B' : 'A']} 放开 ${s.sessions[x].wait!.row} 号账户的行锁`))) : null,
      h('p.legend', null, '虚线框：未提交。SCN 是数据库的时钟，每次提交加 1；读取时只认 SCN 不大于快照的版本。'));
  }
}
