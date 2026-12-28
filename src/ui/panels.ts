import { BLOCK_SIZE, COST, exprText, toCsv, fmtNum, HASH_BUCKETS, typeText, walkPlan, type Expr, type OptTrace, type PlanNode, type RunResult, type SelectStmt, type Stmt, type Token } from '../engine';
import { clip, esc, fill, h, toast } from './dom';
import { describe, type Frame } from './replay';

const pct = (x: number) => (x === 0 ? '0' : x >= 0.1 ? (x * 100).toFixed(0) : x >= 0.001 ? (x * 100).toFixed(1) : (x * 100).toFixed(3)) + '%';

// ---------- 存储：缓冲池 + 数据文件地图 ----------
export class StoragePanel {
  private owner = new Map<number, { obj: string; no: number; kind: 'heap' | 'index' }>();
  private cells = new Map<number, HTMLElement>();
  private frames: HTMLElement[] = [];
  private sum!: HTMLElement;
  constructor(public el: HTMLElement) {}
  load(res: RunResult) {
    this.owner.clear();
    this.cells.clear();
    const files: { name: string; kind: 'heap' | 'index'; ids: number[] }[] = [];
    // 执行中新分配的块也要有位置，所以把事件里出现过的块一并登记
    const extra = new Map<string, Set<number>>();
    for (const e of res.events) if (e.t === 'page') { let s = extra.get(e.obj); if (!s) extra.set(e.obj, (s = new Set())); s.add(e.page); }
    for (const p of res.before.heaps) files.push({ name: p.name, kind: 'heap', ids: [...new Set([...p.pages.map((x) => x.id), ...(extra.get(p.name) ?? [])])] });
    for (const t of res.before.trees) files.push({ name: t.name, kind: 'index', ids: [...new Set([...[...t.nodes.keys()], ...(extra.get(t.name) ?? [])])].sort((a, b) => a - b) });
    this.sum = h('div.iosum');
    this.frames = res.before.frames.map(() => h('div.frame'));
    const map = files.map((f) => {
      const strip = h('div.blocks');
      f.ids.forEach((id, i) => { this.owner.set(id, { obj: f.name, no: i + 1, kind: f.kind }); const c = h('i', { title: `${f.name} 第 ${i + 1} 块（#${id}）` }); this.cells.set(id, c); strip.append(c); });
      return h('div.file.' + f.kind, null, h('div.fname', null, h('b', null, f.name), ` ${f.kind === 'heap' ? '表' : '索引'}，${f.ids.length} 块`), strip);
    });
    fill(this.el,
      this.sum,
      h('div.cols2', null,
        h('section', null, h('h3', null, '缓冲池', h('small', null, `${res.before.frames.length} 格，LRU 淘汰，颜色越淡越久没用`)), h('div.pool', null, this.frames)),
        h('section', null, h('h3', null, '磁盘上的文件', h('small', null, `每格一个 ${BLOCK_SIZE} 字节的数据块`)), map.length ? map : h('p.empty', null, '这条语句没有读任何表。'))),
      h('p.legend', null, h('i.k.phys'), '刚从磁盘读入', h('i.k.hit'), '缓存命中', h('i.k.cached'), '在缓冲池里', h('i.k.gone'), '读过但已被淘汰', h('i.k'), '没碰过'));
  }
  render(f: Frame, res: RunResult) {
    if (!this.sum) return;
    const hit = f.logical ? 1 - f.physical / f.logical : 0;
    fill(this.sum, h('span.big.lr', null, f.logical), '逻辑读', h('span.big.pr', null, f.physical), '物理读', h('span.big', null, f.logical ? pct(hit) : '—'), '命中率', res.writes ? [h('span.big', null, res.writes), '脏块写回'] : null);
    const rank = new Map([...f.lru.keys()].map((p, i) => [p, (i + 1) / f.lru.size]));
    this.frames.forEach((el, i) => {
      const p = f.frames[i];
      const o = p === null ? undefined : this.owner.get(p);
      const cur = p !== null && f.last?.page === p;
      el.className = 'frame' + (p === null ? ' none' : o ? ' ' + o.kind : ' other') + (cur ? (f.last!.hit ? ' hit' : ' phys') : '');
      el.style.setProperty('--age', p === null ? '0' : String(0.25 + 0.75 * (rank.get(p) ?? 0)));
      el.textContent = p === null ? '' : o ? String(o.no) : '·';
      el.title = p === null ? '空闲' : o ? `${o.obj} 第 ${o.no} 块（#${p}）` : `其他对象的块 #${p}`;
    });
    for (const [id, el] of this.cells) {
      const cur = f.last?.page === id;
      const n = f.reads.get(id);
      el.className = cur ? (f.last!.hit ? 'hit' : 'phys') : f.lru.has(id) ? 'cached' : n ? 'gone' : '';
    }
  }
}

// ---------- 算子详情 ----------
export function opPanel(el: HTMLElement, res: RunResult, f: Frame, id: number | null, pinned: boolean) {
  const nodes = [...walkPlan(res.plan!)];
  const n = nodes.find((x) => x.id === (id ?? f.active)) ?? nodes[0];
  const o = f.ops.get(n.id);
  const facts: [string, string][] = [];
  if (n.op !== 'INSERT') facts.push(['估算行数', `${fmtNum(n.rows)}${(o?.starts ?? 1) > 1 ? ' / 次' : ''}`], ['累计代价', fmtNum(n.cost)], ['自身代价', fmtNum(Math.max(0, n.self))]);
  if (o) facts.push(['实际行数', o.rows.toLocaleString('en-US')], ['启动次数', String(o.starts)], ['丢弃行数', String(o.skipped)], ['逻辑 / 物理读', `${o.logical} / ${o.physical}`]);
  const list = (t: string, xs: Expr[]) => (xs.length ? h('div.pred', null, h('b', null, t), xs.map((x) => h('code', null, exprText(x)))) : null);
  const live: Node[] = [];
  const hb = f.hash.get(n.id);
  if (n.op === 'HASH_JOIN' || n.op === 'SET_HASH') {
    const b = hb ?? Array(HASH_BUCKETS).fill(0), max = Math.max(1, ...b);
    live.push(h('h4', null, `哈希表：${b.reduce((x, y) => x + y, 0)} 行，分在 ${HASH_BUCKETS} 个桶里`),
      h('div.buckets', null, b.map((v, i) => h('div.bucket' + (f.bucket?.op === n.id && f.bucket.b === i ? (f.bucket.probe ? '.probe' : '.build') : ''), { title: `${i + 1} 号桶：${v} 行` }, h('span', { style: `height:${(v / max) * 100}%` }), h('em', null, v || '')))));
  }
  const g = f.groups.get(n.id);
  if (g) {
    const rows = [...g].slice(-60), max = Math.max(...g.values());
    live.push(h('h4', null, `${n.op === 'DISTINCT' ? '不同的值' : '分组'}：${g.size} 个${g.size > 60 ? '（显示最新 60 个）' : ''}`),
      h('div.groups', null, rows.map(([k, v]) => h('div' + (f.group?.op === n.id && f.group.key === k ? '.on' : ''), null, h('span', null, clip(k, 24)), h('i', { style: `width:${(v / max) * 100}%` }), h('em', null, v)))));
  }
  const m = f.merge.get(n.id);
  if (m) live.push(h('h4', null, '两侧指针'), h('div.merge', null, h('b' + (m.c < 0 ? '.on' : ''), null, clip(m.l, 24)), h('em', null, m.c === 0 ? '= 匹配' : m.c < 0 ? '< 左边前进' : '> 右边前进'), h('b' + (m.c > 0 ? '.on' : ''), null, clip(m.r, 24))));
  const lv = f.level.get(n.id);
  if (lv) {
    const max = Math.max(...lv.rows), from = lv.n - lv.rows.length;
    live.push(h('h4', null, `已经跑了 ${lv.n} 轮，每轮送进去的行数`), h('div.groups', null, lv.rows.map((v, i) => h('div' + (from + i === lv.n - 1 ? '.on' : ''), null, h('span', null, `第 ${from + i + 1} 轮`), h('i', { style: `width:${(v / max) * 100}%` }), h('em', null, v)))));
  }
  const s = f.sort.get(n.id);
  if (s) live.push(h('h4', null, s.done ? '排序完成，正在输出' : '正在收集待排序的行'), h('p', null, `排序区里有 ${s.n} 行${n.topN !== undefined ? `，上限 ${n.topN} 行，多出来的立刻丢弃` : ''}。`));
  fill(el,
    h('div.ophead', null, h('strong', null, n.label), h('span', null, `${n.cn}${n.obj ? ' ' + n.obj : ''}`), h('small', null, pinned ? '已固定；再点一次节点取消' : '跟随播放；点击计划树节点可固定')),
    h('dl.facts', null, facts.map(([k, v]) => h('div', null, h('dt', null, k), h('dd', null, v)))),
    list('定位条件（access）', n.access), list('过滤条件（filter）', n.filters),
    n.sort ? h('div.pred', null, h('b', null, '排序键'), n.sort.map((x) => h('code', null, exprText(x.e) + (x.desc ? ' DESC' : '')))) : null,
    n.windows?.length ? list('窗口', n.windows) : null, n.groups?.length ? list('分组键', n.groups) : null, n.aggs?.length ? list('聚合', n.aggs) : null, n.merge ? mergeInfo(n) : null,
    n.notes.length ? h('ul.notes', null, n.notes.map((x) => h('li', null, x))) : null, live);
}

const mergeInfo = (n: PlanNode) => {
  const { matched, missing } = n.merge!, line = (t: string, ...xs: (string | undefined)[]) => h('div.pred', null, h('b', null, t), xs.map((x) => x && h('code', null, x)));
  return [
    matched ? line('匹配上：更新', ...n.items!.map((i) => `${i.name} = ${exprText(i.e)}`), matched.where && `WHERE ${exprText(matched.where)}`) : null,
    matched?.del ? line('更新后删除', exprText(matched.del)) : null,
    missing ? line('没匹配上：插入', missing.vals.map(exprText).join(', '), missing.where && `WHERE ${exprText(missing.where)}`) : null,
  ];
};

// ---------- 优化器 ----------
export function optPanel(el: HTMLElement, opt: OptTrace | undefined, onCompare: (hint: string) => void) {
  if (!opt) return fill(el, h('p.empty', null, '这条语句不经过优化器。试试 SELECT。'));
  const max = Math.max(...opt.candidates.map((c) => c.cost), 0.01);
  fill(el,
    opt.warnings.length ? h('ul.notes.warn', null, opt.warnings.map((w) => h('li', null, w))) : null,
    h('h3', null, '候选计划', h('small', null, `一共比较了 ${opt.considered} 个局部方案，列出代价最低的 ${opt.candidates.length} 个`)),
    h('ol.cands', null, opt.candidates.map((c, i) => h('li' + (c.chosen ? '.win' : ''), null,
      h('div.cbar', { style: `width:${Math.max(1.5, (Math.log1p(c.cost) / Math.log1p(max)) * 100)}%` }),
      h('div.cmain', null, h('b', null, fmtNum(c.cost)), h('code', null, c.summary), i > 0 ? h('button.link', { onclick: () => onCompare(c.hint), title: c.hint }, '与胜者对比') : h('span.tag', null, '选中')),
      h('p', null, c.reason)))),
    h('p.legend', null, '记号：⟳ 嵌套循环（左驱动右），# 哈希连接（左侧建表），⋈ 排序合并连接，↳ 逐层找下级。横条按对数刻度。'),
    opt.rewrites.length ? [h('h3', null, '查询改写'), h('ul.notes', null, opt.rewrites.map((w) => h('li', null, w)))] : null,
    opt.rels.map((r) => [
      h('h3', null, `${r.table}${r.alias !== r.table ? ' ' + r.alias : ''} 的访问路径`, h('small', null, `${r.rows.toLocaleString('en-US')} 行，${r.blocks} 块；过滤后预计剩 ${fmtNum(r.estRows)} 行`)),
      r.preds.length ? h('table.mini', null, h('tr', null, h('th', null, '条件'), h('th', null, '选择率'), h('th', null, '估算依据')), r.preds.map((p) => h('tr', null, h('td', null, h('code', null, p.text)), h('td.num', null, pct(p.sel)), h('td', null, p.how)))) : null,
      h('table.mini', null, h('tr', null, h('th', null, '路径'), h('th', null, '代价'), h('th', null, '评语')), r.paths.map((p) => h('tr' + (p.chosen ? '.win' : ''), null, h('td', null, p.desc), h('td.num', null, fmtNum(p.cost)), h('td', null, p.reason)))),
      r.notes.length ? h('div.diag', null, h('b', null, '索引为什么没用上'), h('ul', null, r.notes.map((x) => h('li', null, x)))) : null,
    ]),
    h('details', null, h('summary', null, '代价是怎么算的'), h('p', null, `单位 1 等于一次随机单块读。全表扫描用多块读，每块 ${COST.seqRead}；块已在缓冲池时每次 ${COST.cached}；每处理一行 ${COST.cpuRow}；哈希建表每行 ${COST.hashRow}。选择率来自统计信息，多个条件按相互独立处理，直接相乘。`)));
}

// ---------- 语法：词法单元 + 语法树 ----------
const TOK: Record<Token['type'], string> = { kw: '关键字', ident: '标识符', num: '数字', str: '字符串', op: '符号', hint: '提示', eof: '' };
interface T { t: string; v?: string; c?: T[]; at?: [number, number] }
function exprTree(e: Expr): T {
  const at: [number, number] = [e.pos, e.end];
  switch (e.k) {
    case 'lit': return { t: '常量', v: exprText(e), at };
    case 'col': return { t: '列', v: exprText(e), at };
    case 'star': return { t: '全部列', v: exprText(e), at };
    case 'bin': return { t: ['AND', 'OR'].includes(e.op) ? '逻辑' : '+-*/||'.includes(e.op) ? '运算' : '比较', v: e.op, c: [exprTree(e.l), exprTree(e.r)], at };
    case 'un': return { t: '一元', v: e.op, c: [exprTree(e.e)], at };
    case 'in': return { t: '列表', v: e.not ? 'NOT IN' : 'IN', c: [e.e, ...e.list].map(exprTree), at };
    case 'between': return { t: '范围', v: e.not ? 'NOT BETWEEN' : 'BETWEEN', c: [e.e, e.lo, e.hi].map(exprTree), at };
    case 'like': return { t: '模式', v: e.not ? 'NOT LIKE' : 'LIKE', c: [e.e, e.pat].map(exprTree), at };
    case 'isnull': return { t: '判空', v: e.not ? 'IS NOT NULL' : 'IS NULL', c: [exprTree(e.e)], at };
    case 'case': return { t: '分支', v: 'CASE', c: [...e.whens.map((w): T => ({ t: 'WHEN', c: [exprTree(w.c), exprTree(w.v)] })), ...(e.els ? [{ t: 'ELSE', c: [exprTree(e.els)] }] : [])], at };
    case 'fn': return { t: '函数', v: e.cast ? `CAST AS ${typeText(e.cast)}` : e.name + (e.star ? '(*)' : e.distinct ? ' DISTINCT' : ''), c: [...e.args.map(exprTree), ...(e.within ? [{ t: '组内排序', v: 'WITHIN GROUP', c: e.within.map((o): T => ({ t: o.desc ? '降序' : '升序', c: [exprTree(o.e)] })) }] : []), ...(e.over ? [{ t: '窗口', v: 'OVER', c: [...(e.over.partition.length ? [{ t: '分区', v: 'PARTITION BY', c: e.over.partition.map(exprTree) }] : []), ...(e.over.order.length ? [{ t: '排序', v: 'ORDER BY', c: e.over.order.map((o): T => ({ t: o.desc ? '降序' : '升序', c: [exprTree(o.e)] })) }] : [])] }] : [])], at };
    case 'sub': return { t: '子查询', v: e.op ? `${e.op} ${e.kind.toUpperCase()}` : e.kind === 'scalar' ? '取一个值' : (e.not ? 'NOT ' : '') + e.kind.toUpperCase(), c: [...(e.x ? [exprTree(e.x)] : []), ...(e.xs ? [{ t: '多列', c: e.xs.map(exprTree) }] : []), selTree(e.q)], at };
  }
}
const tailTree = (q: SelectStmt): T[] => [
  ...(q.orderBy.length ? [{ t: '排序', v: 'ORDER BY', c: q.orderBy.map((o): T => ({ t: o.desc ? '降序' : '升序', c: [exprTree(o.e)] })) }] : []),
  ...(q.limit !== undefined || q.offset ? [{ t: '限制行数', v: `${q.offset ? `跳过 ${q.offset}，` : ''}取 ${q.limit ?? '全部'}${q.ties ? '，含并列' : ''}` }] : []),
];
const withTree = (q: SelectStmt): T[] => (q.ctes ?? []).map((c) => ({ t: 'WITH', v: c.name, c: [selTree(c.q)] }));
const selTree = (q: SelectStmt): T => (q.set ? { t: '集合运算', v: q.set.op, at: [q.pos, q.end], c: [...withTree(q), selTree(q.set.l), selTree(q.set.r), ...tailTree(q)] } : {
  t: '查询', v: q.distinct ? 'SELECT DISTINCT' : 'SELECT', at: [q.pos, q.end], c: [
    ...withTree(q),
    ...(q.hints.length ? [{ t: '提示', v: q.hints.map((x) => `${x.name}(${x.args.join(' ')})`).join(' ') }] : []),
    { t: '输出列', c: q.items.map((i) => (i.alias ? { t: '别名', v: i.alias, c: [exprTree(i.e)] } : exprTree(i.e))) },
    { t: '来源', v: 'FROM', c: q.from.map((f): T => ({ t: (f.natural ? '自然' : '') + JOIN[f.join], v: f.sub ? `内联视图 ${f.alias.startsWith('VW_') ? '' : f.alias}` : f.alias === f.name ? f.name : `${f.name} ${f.alias}`, at: [f.pos, f.end], c: [...(f.sub ? [selTree(f.sub)] : []), ...(f.on ? [{ t: '连接条件', v: 'ON', c: [exprTree(f.on)] }] : []), ...(f.using ? [{ t: '同名列', v: `USING (${f.using.map((c) => c.name).join(', ')})` }] : [])] })) },
    ...(q.where ? [{ t: '行过滤', v: 'WHERE', c: [exprTree(q.where)] }] : []),
    ...(q.hier ? [{ t: '层次', v: q.hier.nocycle ? 'CONNECT BY NOCYCLE' : 'CONNECT BY', at: [q.hier.pos, q.hier.end] as [number, number], c: [...(q.hier.start ? [{ t: '根', v: 'START WITH', c: [exprTree(q.hier.start)] }] : []), { t: '上下级关系', c: [exprTree(q.hier.connect)] }, ...(q.hier.siblings.length ? [{ t: '同级排序', v: 'ORDER SIBLINGS BY', c: q.hier.siblings.map((o): T => ({ t: o.desc ? '降序' : '升序', c: [exprTree(o.e)] })) }] : [])] }] : []),
    ...(q.gsets ? [{ t: '多级分组', v: `GROUP BY ${q.gsets.kind}`, c: q.gsets.sets.map((s): T => ({ t: s.length ? '一种分组' : '总计', c: s.map((i) => exprTree(q.groupBy[i])) })) }] : q.groupBy.length ? [{ t: '分组', v: 'GROUP BY', c: q.groupBy.map(exprTree) }] : []),
    ...(q.having ? [{ t: '组过滤', v: 'HAVING', c: [exprTree(q.having)] }] : []),
    ...tailTree(q),
  ],
});
const JOIN = { first: '主表', cross: '交叉连接', inner: '内连接', left: '左连接', right: '右连接', full: '全连接' };
function stmtTree(s: Stmt): T {
  const at: [number, number] = [s.pos, s.end];
  switch (s.k) {
    case 'select': return selTree(s);
    case 'explain': return { t: '只看计划', v: 'EXPLAIN', at, c: [stmtTree(s.q)] };
    case 'merge': return {
      t: '合并', v: `MERGE INTO ${s.into.name}`, at, c: [
        { t: '来源', v: s.using.sub ? '内联视图' : s.using.name, at: [s.using.pos, s.using.end], c: s.using.sub ? [selTree(s.using.sub)] : [] }, { t: '匹配条件', v: 'ON', c: [exprTree(s.on)] },
        ...(s.matched ? [{ t: '匹配上', v: 'UPDATE', c: [...s.matched.sets.map((x): T => ({ t: '赋值', v: x.col, c: [exprTree(x.e)] })), ...(s.matched.where ? [{ t: '条件', v: 'WHERE', c: [exprTree(s.matched.where)] }] : []), ...(s.matched.del ? [{ t: '更新后删除', v: 'DELETE WHERE', c: [exprTree(s.matched.del)] }] : [])] }] : []),
        ...(s.missing ? [{ t: '没匹配上', v: 'INSERT', c: [...(s.missing.cols ? [{ t: '目标列', v: s.missing.cols.map((c) => c.name).join(', ') }] : []), ...s.missing.vals.map(exprTree), ...(s.missing.where ? [{ t: '条件', v: 'WHERE', c: [exprTree(s.missing.where)] }] : [])] }] : []),
      ],
    };
    case 'insert': return { t: '插入', v: s.table, at, c: [...(s.cols ? [{ t: '目标列', v: s.cols.map((c) => c.name).join(', ') }] : []), ...(s.q ? [selTree(s.q)] : []), ...s.rows.slice(0, 20).map((r, i): T => ({ t: `第 ${i + 1} 行`, c: r.map(exprTree) }))] };
    case 'delete': return { t: '删除', v: s.from.name, at, c: s.where ? [{ t: '行过滤', v: 'WHERE', c: [exprTree(s.where)] }] : [] };
    case 'update': return { t: '更新', v: s.from.name, at, c: [...s.sets.map((x): T => ({ t: '赋值', v: x.col, c: [exprTree(x.e)] })), ...(s.where ? [{ t: '行过滤', v: 'WHERE', c: [exprTree(s.where)] }] : [])] };
    case 'createTable': return { t: '建表', v: s.name, at, c: s.as ? [{ t: '数据来源', v: 'AS SELECT', c: [selTree(s.as)] }] : [...s.cols.map((c): T => ({ t: '列', v: `${c.name} ${typeText(c)}${c.def ? ` DEFAULT ${exprText(c.def)}` : ''}${c.notNull ? ' NOT NULL' : ''}` })), ...s.checks.map((c): T => ({ t: '检查约束', v: c.name, c: [exprTree(c.e)] }))] };
    case 'createIndex': return { t: s.unique ? '建唯一索引' : '建索引', v: s.name, at, c: [{ t: '表', v: s.table }, { t: '列', v: s.cols.map((c) => c.name).join(', ') }] };
    default: return { t: '命令', v: s.k, at };
  }
}
/** hover 时回调源码区间，编辑器据此高亮。 */
export function syntaxPanel(el: HTMLElement, res: RunResult, hover: (at: [number, number] | null) => void) {
  const off = res.stmt.pos;
  const tree = (t: T): HTMLElement => {
    const lab = h('span.tnode', { onmouseenter: () => t.at && hover(t.at), onmouseleave: () => hover(null) }, h('small', null, t.t), t.v ? h('b', null, clip(t.v, 60)) : null);
    return h('li', null, lab, t.c?.length ? h('ul', null, t.c.map(tree)) : null);
  };
  fill(el,
    h('h3', null, '第一步：切成词', h('small', null, `${res.tokens.length - 1} 个词法单元；指向任意一个，编辑器里会高亮对应位置`)),
    h('div.toks', null, res.tokens.filter((t) => t.type !== 'eof').map((t) => h('span.tok.' + t.type, { title: TOK[t.type], onmouseenter: () => hover([t.pos + off, t.end + off]), onmouseleave: () => hover(null) }, clip(t.raw, 30)))),
    h('h3', null, '第二步：组成语法树'), h('ul.ast', null, tree(stmtTree(res.stmt))));
}

// ---------- 步骤记录 ----------
export function logPanel(el: HTMLElement, res: RunResult, f: Frame, go: (i: number) => void) {
  const nodes = new Map([...walkPlan(res.plan!)].map((n) => [n.id, n]));
  const half = 14;
  const a = Math.max(0, Math.min(f.i - half, res.events.length - half * 2)), b = Math.min(res.events.length, Math.max(a, 0) + half * 2);
  fill(el, h('ol.log', null, res.events.slice(a, b).map((e, k) => {
    const i = a + k + 1;
    const kind = e.t === 'page' ? (e.hit ? 'hit' : 'phys') : e.t;
    return h('li' + (i === f.i ? '.cur' : i > f.i ? '.later' : ''), { onclick: () => go(i), value: i }, h('i.dot.' + kind), h('span', null, describe(e, res, nodes.get(e.op))));
  })));
}

// ---------- 结果表 ----------
export function resultTable(res: RunResult): HTMLElement {
  if (!res.columns.length) return h('p.msg', null, res.message);
  const MAX = 500;
  const num = res.columns.map((c) => c.type === 'NUMBER');
  const html = res.rows.slice(0, MAX).map((r) => `<tr>${r.map((v, i) => `<td${num[i] ? ' class="num"' : ''}>${v === null ? '<i class="nul">NULL</i>' : esc(v)}</td>`).join('')}</tr>`).join('');
  const t = h('table.res', { html: `<thead><tr>${res.columns.map((c, i) => `<th${num[i] ? ' class="num"' : ''}>${esc(c.name)}</th>`).join('')}</tr></thead><tbody>${html}</tbody>` });
  const copy = async () => { try { await navigator.clipboard.writeText(toCsv(res.columns, res.rows, '\t')); toast(`已复制 ${res.rows.length} 行，可以直接粘贴进表格`); } catch { toast('浏览器不允许访问剪贴板，请改用导出', true); } };
  const save = () => {
    // 开头的 BOM 让中文 Excel 认出 UTF-8
    const url = URL.createObjectURL(new Blob(['\ufeff' + toCsv(res.columns, res.rows)], { type: 'text/csv;charset=utf-8' }));
    const a = h('a', { href: url, download: '查询结果.csv' });
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
    if (res.affected > res.rows.length) toast(`结果共 ${res.affected} 行，只保留并导出了前 ${res.rows.length} 行`);
  };
  const acts = res.rows.length ? h('p.resacts', null, h('button.link', { onclick: copy }, '复制结果'), h('button.link', { onclick: save }, '导出 CSV')) : null;
  return h('div.reswrap', null, acts, t, res.affected > MAX ? h('p.msg', null, `共 ${res.affected} 行，只显示前 ${MAX} 行。`) : null);
}
export function planLines(n: PlanNode): number { return [...walkPlan(n)].length; }
