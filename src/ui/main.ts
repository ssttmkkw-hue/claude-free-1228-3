import './style.css';
import { EXAMPLES } from '../data/labs';
import { buildSamples } from '../data/samples';
import { Database, DEFAULT_POOL, parse, SqlError, walkPlan, type Plannable, type PlanNode, type RunResult, type Stmt } from '../engine';
import { CompareView } from './compare';
import { dictionaryView } from './dictionary';
import { clip, fill, h, toast } from './dom';
import { createEditor } from './editor';
import { LabsPanel } from './labs';
import { logPanel, opPanel, optPanel, resultTable, StoragePanel, syntaxPanel } from './panels';
import { PlanView } from './planview';
import { Player } from './player';
import { describe, type Frame } from './replay';
import { Specimen } from './specimen';
import { TxLab } from './txlab';
import { getPref, loadDump, saveDump, setPref, clearDump } from './store';
import { mountTree } from './treeview';
import { XplanView } from './xplanview';

const FIRST = `-- 按 Ctrl/⌘ + Enter 运行，光标在哪条语句就运行哪条
SELECT d.dname 部门, COUNT(*) 人数, ROUND(AVG(e.sal)) 平均月薪
FROM   emp e
JOIN   dept d ON d.deptno = e.deptno
WHERE  e.sal > 15000
GROUP  BY d.dname
ORDER  BY 平均月薪 DESC;`;

type TabId = 'storage' | 'tree' | 'op' | 'opt' | 'syntax' | 'log';
const TABS: [TabId, string][] = [['storage', '读块'], ['tree', '索引树'], ['op', '算子'], ['opt', '优化器'], ['syntax', '语法树'], ['log', '步骤']];
type ViewId = 'lab' | 'compare' | 'btree' | 'tx' | 'xplan' | 'dict';
const VIEWS: [ViewId, string][] = [['lab', '解剖台'], ['compare', '计划对比'], ['btree', 'B+ 树标本'], ['tx', '事务实验室'], ['xplan', '读计划'], ['dict', '数据字典']];

async function boot() {
  let pool = getPref('pool', DEFAULT_POOL);
  let db: Database;
  const dump = await loadDump();
  try { db = dump ? Database.restore(dump, pool) : buildSamples(pool); } catch { db = buildSamples(pool); toast('本地数据读取失败，已恢复示例数据', true); }

  let saving = 0;
  /** 闯关时换上的临时数据库；mine 是用户自己的，离开关卡后换回来 */
  let mine: Database | null = null;
  const persist = () => {
    if (mine) return;
    const d = db; // 记住此刻的库：等定时器触发时，db 可能已经换成闯关沙盒
    clearTimeout(saving);
    saving = window.setTimeout(() => saveDump(d.dump()).catch(() => toast('浏览器不允许保存数据，刷新后改动会丢失', true)), 250);
  };

  // ---------- 骨架 ----------
  let res: RunResult | undefined;
  let nodes = new Map<number, PlanNode>();
  let tab: TabId = 'storage';
  let frame: Frame | undefined;

  const edHost = h('div.editor'), outHost = h('div.output'), planHost = h('div'), say = h('p.say', { 'aria-live': 'off' }), stages = h('div.stages'), panel = h('div.panel', { role: 'tabpanel' });
  const tabBar = h('div.tabs', { role: 'tablist' }, TABS.map(([id, l]) => h('button', { role: 'tab', 'data-tab': id, onclick: () => setTab(id) }, l)));
  const labsEl = h('aside.labs');
  const example = h('select', { 'aria-label': '示例 SQL', onchange: () => { const e = EXAMPLES[Number(example.value)]; if (e) { ed.set(e.sql); ed.view.focus(); } example.value = ''; } },
    h('option', { value: '' }, '示例…'), [...new Set(EXAMPLES.map((e) => e.group))].map((g) => h('optgroup', { label: g }, EXAMPLES.map((e, i) => (e.group === g ? h('option', { value: i }, e.title) : null))))) as HTMLSelectElement;

  // ---------- 运行历史 ----------
  let history: string[] = getPref('history', []);
  const past = h('select', { 'aria-label': '运行历史', title: '最近运行过的 SQL', onchange: () => { const s = history[Number(past.value)]; if (s) { ed.set(s); ed.view.focus(); } past.value = ''; } }) as HTMLSelectElement;
  const drawHistory = () => {
    fill(past, h('option', { value: '' }, '历史…'), history.map((s, i) => h('option', { value: i }, clip(s.replace(/\s+/g, ' '), 60))));
    past.disabled = !history.length;
  };
  const remember = (s: string) => {
    s = s.trim();
    if (!s || s.length > 5000) return;
    history = [s, ...history.filter((x) => x !== s)].slice(0, 30);
    setPref('history', history);
    drawHistory();
  };
  drawHistory();

  const left = h('div.left', null,
    h('div.bar', null, h('button.primary', { onclick: () => run('cursor'), title: 'Ctrl/⌘ + Enter' }, '运行'), h('button', { onclick: () => run('all') }, '全部运行'), h('button', { onclick: () => run('explain'), title: '只生成执行计划，不执行' }, '只看计划'), example, past),
    edHost, outHost);
  const plan = new PlanView(planHost, () => renderPanel());
  const player = new Player((f, done) => onFrame(f, done));
  const right = h('div.right', null, stages, planHost, h('div.playbox', null, player.el, say), tabBar, panel);
  const bench = h('div.view.bench', null, labsEl, left, right);
  const cmpView = h('div.view.pad'), treeView = h('div.view.pad'), txView = h('div.view.pad'), xView = h('div.view.pad'), dictView = h('div.view.pad');
  const views: Record<ViewId, HTMLElement> = { lab: bench, compare: cmpView, btree: treeView, tx: txView, xplan: xView, dict: dictView };

  const nav = h('nav', { 'aria-label': '主导航' }, VIEWS.map(([id, l]) => h('button', { 'data-view': id, onclick: () => setView(id) }, l)));
  const poolSel = h('select', { title: '缓冲池能放多少个数据块', 'aria-label': '缓冲池大小', onchange: () => { pool = Number(poolSel.value); setPref('pool', pool); db.setPoolSize(pool); mine?.setPoolSize(pool); toast(`缓冲池改为 ${pool} 格，已清空`); } }, [8, 16, 32, 48, 96, 192, 384].map((n) => h('option', { value: n }, `缓冲池 ${n} 格`))) as HTMLSelectElement;
  poolSel.value = String(pool);
  const labBtn = h('button', { onclick: () => { setView('lab'); labs.toggle(); } }, '引导实验');
  document.querySelector('#app')!.append(
    h('header.top', null, h('h1', null, 'SQL 解剖室'), nav, h('div.tools', null, labBtn, poolSel,
      h('button', { onclick: () => { db.pool.flush(); toast('缓冲池已清空，接下来都是物理读'); }, title: '相当于 ALTER SYSTEM FLUSH BUFFER_CACHE' }, '清空缓冲池'),
      h('button.icon', { 'aria-label': '切换深浅色', title: '切换深浅色', onclick: () => { const t = document.documentElement.dataset.theme === 'dark' ? 'light' : 'dark'; document.documentElement.dataset.theme = t; try { localStorage.setItem('sqllab.theme', t); } catch { /* 忽略 */ } } }, '◐'))),
    h('main', null, Object.values(views)));

  const ed = createEditor(edHost, getPref('sql', FIRST), () => db, () => run('cursor'), (s) => setPref('sql', s));
  const storage = new StoragePanel(h('div'));
  let compare: CompareView | undefined, specimen: Specimen | undefined;

  const labs = new LabsPanel(labsEl, {
    db: () => db,
    load: (s, go) => { setView('lab'); ed.set(s); if (go) run('all'); },
    compare: (a, b) => { setView('compare'); compare!.set(a, b); },
    sandbox: (on) => {
      mine ??= db;
      if (on) db = buildSamples(pool); else { db = mine; mine = null; }
      document.body.classList.toggle('sandbox', on);
    },
    tab: (t) => setTab(t as TabId),
    changed: persist,
    layout: () => { bench.classList.toggle('with-labs', !labsEl.hidden); labBtn.classList.toggle('on', !labsEl.hidden); },
  });
  labs.toggle(getPref('labsOpen', true) && innerWidth > 1100);

  // ---------- 切换 ----------
  function setView(v: ViewId) {
    for (const [k, el] of Object.entries(views)) el.hidden = k !== v;
    nav.querySelectorAll('button').forEach((b) => { const on = b.dataset.view === v; b.classList.toggle('on', on); on ? b.setAttribute('aria-current', 'page') : b.removeAttribute('aria-current'); });
    if (v !== 'lab') player.pause();
    if (v === 'compare' && !compare) {
      const s = "SELECT * FROM orders\nWHERE  order_date BETWEEN DATE '2024-03-01'\n                     AND DATE '2024-03-07'";
      compare = new CompareView(() => db, () => pool, s, s);
      cmpView.append(compare.el);
    }
    if (v === 'btree' && !specimen) treeView.append((specimen = new Specimen()).el);
    if (v === 'tx' && !txView.childElementCount) txView.append(new TxLab().el);
    if (v === 'xplan' && !xView.childElementCount) xView.append(new XplanView(() => res).el);
    if (v === 'dict') renderDict();
  }
  const renderDict = () => dictionaryView(dictView, db, {
    run: (s) => { setView('lab'); ed.set(s); run('all'); },
    exec: (s) => { try { toast(db.run(s).message); persist(); renderDict(); } catch (e) { toast((e as Error).message, true); } },
    changed: (m) => { toast(m); persist(); renderDict(); },
    reset: async () => {
      if (mine) return toast('闯关沙盒里不能重置，请先离开关卡', true);
      if (!confirm('重置会删除你建的表、索引和全部改动，恢复成最初的示例数据。确定吗？')) return;
      await clearDump().catch(() => {});
      db = buildSamples(pool);
      persist();
      renderDict();
      toast('已恢复示例数据');
    },
  });
  function setTab(t: TabId) {
    tab = t;
    tabBar.querySelectorAll('button').forEach((b) => { b.classList.toggle('on', b.dataset.tab === t); b.setAttribute('aria-selected', String(b.dataset.tab === t)); });
    renderPanel(true);
  }

  // ---------- 执行 ----------
  function run(mode: 'cursor' | 'all' | 'explain') {
    const src = ed.get();
    ed.clear();
    const list: RunResult[] = [];
    try {
      let stmts: Stmt[] = parse(src);
      if (mode !== 'all' && stmts.length > 1) {
        const c = ed.cursor();
        stmts = [stmts.find((s) => c <= s.end + 1) ?? stmts[stmts.length - 1]];
      }
      for (const s of stmts) {
        // 「只看计划」绝不能动数据：没有计划可看的语句直接拒绝，而不是悄悄执行掉
        const can = ['select', 'insert', 'update', 'delete', 'merge'].includes(s.k);
        if (mode === 'explain' && !can && s.k !== 'explain') throw new SqlError('这条语句没有执行计划', s.pos, s.end, '「只看计划」适用于 SELECT、INSERT、UPDATE、DELETE 和 MERGE。它没有被执行。').locate(src);
        const st: Stmt = mode === 'explain' && can ? { k: 'explain', q: s as Plannable, pos: s.pos, end: s.end } : s;
        const r = db.runStmt(src, st);
        list.push(r);
        labs.notify(r);
      }
    } catch (e) { fail(e, list); return; } finally { if (list.some((r) => !['select', 'explain', 'flush'].includes(r.stmt.k))) persist(); }
    remember(mode === 'all' ? src : list.map((r) => r.sql).join(';\n'));
    show(list);
  }
  function fail(e: unknown, before: RunResult[]) {
    player.unload();
    res = undefined;
    fill(stages);
    say.textContent = '';
    plan.clear('修好左边的错误，这里会画出执行计划。');
    fill(panel);
    const ok = before.length ? h('p.msg', null, `前 ${before.length} 条语句已执行成功。`) : null;
    if (!(e instanceof SqlError)) { console.error(e); fill(outHost, ok, h('div.err', { role: 'alert' }, h('b', null, '引擎内部错误'), h('p', null, String(e)))); return; }
    ed.mark(e.pos, Math.max(e.end, e.pos + 1));
    fill(outHost, ok, h('div.err', { role: 'alert' }, h('b', null, `第 ${e.line} 行第 ${e.col} 列`, e.code ? h('small', null, e.code) : null), h('p', null, e.message), e.hint ? h('p.hint', null, e.hint) : null,
      h('button.link', { onclick: () => { ed.view.dispatch({ selection: { anchor: e.pos }, scrollIntoView: true }); ed.view.focus(); } }, '跳到出错位置')));
  }
  let resRows: HTMLCollection | undefined;
  function show(list: RunResult[]) {
    // 展示最后一条有执行计划的语句；其余语句只留一行消息
    const main = [...list].reverse().find((r) => r.plan) ?? list[list.length - 1];
    res = main;
    nodes = new Map(main.plan ? [...walkPlan(main.plan)].map((n) => [n.id, n]) : []);
    const others = list.filter((r) => r !== main);
    const io = main.plan && !main.explainOnly ? `，逻辑读 ${main.logical}，物理读 ${main.physical}，用时 ${main.ms.toFixed(1)} 毫秒` : '';
    fill(outHost, others.length ? h('ul.msgs', null, others.map((r) => h('li', null, r.message))) : null, h('p.msg.main', null, main.message + io), main.columns.length && !main.explainOnly ? resultTable(main) : null);
    resRows = outHost.querySelector('table.res tbody')?.children;
    if (!main.plan) { player.unload(); fill(stages); say.textContent = ''; plan.clear(main.message); fill(panel); return; }
    const opt = main.opt;
    fill(stages, [['syntax', '解析', `${main.tokens.length - 1} 个词`], ['opt', '优化', opt ? `比较 ${opt.considered} 个方案` : '无需优化'], ['storage', '执行', main.explainOnly ? '未执行' : `${main.totalEvents.toLocaleString('en-US')} 步`]].map(([t, a, b], i) => h('button', { onclick: () => setTab(t as TabId) }, h('b', null, `${i + 1} ${a}`), h('span', null, b))),
      opt?.warnings.length ? h('span.warnchip', { title: opt.warnings.join('\n') }, `${opt.warnings.length} 条提醒`) : null);
    plan.load(main);
    storage.load(main);
    if (main.explainOnly && tab !== 'syntax') setTab('opt');
    player.load(main, !main.explainOnly);
    renderPanel(true);
  }

  function onFrame(f: Frame, done: boolean) {
    frame = f;
    if (!res) return;
    plan.render(f, done);
    const e = res.events[f.i - 1];
    say.textContent = res.explainOnly ? '只生成了计划，没有执行。点「运行」看它真正跑起来。' : e ? (done ? `执行完毕。${res.message}，逻辑读 ${res.logical}，物理读 ${res.physical}。` : describe(e, res, nodes.get(e.op))) : '准备就绪，点播放或按 → 单步。';
    if (resRows) for (let i = 0; i < resRows.length; i++) resRows[i].classList.toggle('pending', i >= f.out && !done);
    renderPanel();
  }

  let shown: TabId | null = null;
  function renderPanel(fresh = false) {
    if (!res?.plan || !frame) { fill(panel, res ? null : h('p.empty', null, '运行一条 SQL，这里会显示每一步的细节。')); shown = null; return; }
    const first = fresh || shown !== tab;
    shown = tab;
    switch (tab) {
      case 'storage': if (first) fill(panel, storage.el); storage.render(frame, res); break;
      case 'tree': treePanel(first); break;
      case 'op': opPanel(panel, res, frame, plan.selected, plan.selected !== null); break;
      case 'opt': if (first) optPanel(panel, res.opt, (hint) => {
        const base = res!.sql.replace(/\/\*\+[\s\S]*?\*\/\s*/, '').replace(/^\s*EXPLAIN\s+PLAN\s+FOR\s+/i, '');
        if (!/^\s*SELECT/i.test(base)) return toast('只有 SELECT 可以对比', true);
        setView('compare');
        const win = res!.opt!.candidates[0].hint;
        compare!.set(base.replace(/SELECT/i, (m) => `${m} ${hint}`), base.replace(/SELECT/i, (m) => `${m} ${win}`));
      }); break;
      case 'syntax': if (first) syntaxPanel(panel, res, (at) => (at ? ed.mark(at[0], at[1], 'cm-peek') : ed.clear())); break;
      case 'log': logPanel(panel, res, frame, (i) => { player.pause(); player.go(i); }); break;
    }
  }
  let treePick = '';
  let treeKey = '';
  function treePanel(first: boolean) {
    const f = frame!;
    if (!f.trees.size) { fill(panel, h('p.empty', null, '这条语句没有用到索引。试试按主键查询：SELECT * FROM orders WHERE order_id = 1234')); return; }
    // 默认跟随正在访问的索引；手动选过就固定住
    const name = f.trees.has(treePick) ? treePick : f.hl?.index ?? [...f.trees.keys()][0];
    let host = panel.querySelector<HTMLElement>('.treehost');
    if (first || !host) {
      host = h('div.treehost');
      treeKey = '';
      fill(panel, h('div.treepick', null, [...f.trees.keys()].map((n) => h('button', { 'data-t': n, onclick: () => { treePick = treePick === n ? '' : n; treeKey = ''; renderPanel(); } }, n)), h('small', null, '橙色路径是本次下降经过的节点；窄条是没有访问到的叶子，悬停可看内容')), host);
    }
    panel.querySelectorAll<HTMLElement>('.treepick button').forEach((b) => b.classList.toggle('on', b.dataset.t === name));
    const hl = f.hl?.index === name ? f.hl : undefined;
    const key = `${name}|${hl?.node}|${hl?.pos}|${hl?.kind}|${f.trees.get(name)!.nodes.size}|${f.trees.get(name)!.root}`;
    if (key === treeKey) return;
    treeKey = key;
    mountTree(host, f.trees.get(name)!, hl);
  }

  addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement;
    if (bench.hidden || t.closest('.cm-editor,input,select,textarea,button,[role=button]') || e.ctrlKey || e.metaKey || e.altKey) return;
    if (e.key === ' ') { e.preventDefault(); player.toggle(); }
    else if (e.key === 'ArrowRight') { e.preventDefault(); player.step(1); }
    else if (e.key === 'ArrowLeft') { e.preventDefault(); player.step(-1); }
  });
  setTab('storage');
  setView('lab');
  // 开场自动演示一次；但上次留下的若是 INSERT 之类，绝不能替用户重复执行
  let safe = false;
  try { safe = parse(ed.get()).every((x) => x.k === 'select' || x.k === 'explain'); } catch { /* 上次没写完的 SQL，等用户继续 */ }
  if (safe) run('cursor');
  else { plan.clear('写一条 SQL，点「运行」，这里会画出它的执行计划。'); renderPanel(true); }
}
boot();
