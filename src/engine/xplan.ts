import { exprText } from './ast';
import { walkPlan, type PlanNode } from './plan';
import type { OpStats, RunResult } from './database';

/** 从 DBMS_XPLAN 文本读出来的一行。数值缺失时为 null。 */
export interface XRow {
  id: number;
  depth: number;
  op: string;
  name: string;
  est: number | null;
  act: number | null;
  starts: number | null;
  cost: number | null;
  buffers: number | null;
  reads: number | null;
  parent: number | null;
  preds: { kind: string; text: string }[];
}
export interface Finding { id: number | null; level: 'bad' | 'warn' | 'info'; text: string }

const UNIT: Record<string, number> = { K: 1e3, M: 1e6, G: 1e9, T: 1e12 };
function num(s: string | undefined): number | null {
  const m = /^\s*([\d,.]+)\s*([KMGT])?/i.exec(s ?? '');
  return m ? Number(m[1].replace(/,/g, '')) * (m[2] ? UNIT[m[2].toUpperCase()] : 1) : null;
}

/** 解析 DBMS_XPLAN.DISPLAY / DISPLAY_CURSOR 的输出。列的多少和次序不固定，一律按表头识别。 */
export function parseXplan(text: string): XRow[] {
  const lines = text.replace(/\t/g, '    ').split(/\r?\n/);
  const h = lines.findIndex((l) => /\|\s*Operation\s*\|/i.test(l) && /\|\s*Id\s*\|/i.test(l));
  if (h < 0) throw new Error('没有找到执行计划的表头。请连同“| Id | Operation | Name | …”这一行一起粘贴。');
  const cells = (l: string) => l.slice(l.indexOf('|') + 1).split('|');
  const head = cells(lines[h]).map((c) => c.trim().toLowerCase());
  const at = (...names: string[]) => head.findIndex((c) => names.some((n) => c === n || c.startsWith(n + ' ')));
  const col = { id: at('id'), op: at('operation'), name: at('name'), est: at('e-rows', 'rows'), act: at('a-rows'), starts: at('starts'), cost: at('cost'), buf: at('buffers'), reads: at('reads') };
  const rows: XRow[] = [];
  let i = h + 1;
  for (; i < lines.length; i++) {
    if (!lines[i].includes('|')) { if (rows.length && !/^\s*-*\s*$/.test(lines[i])) break; if (rows.length) { i++; break; } continue; }
    const c = cells(lines[i]);
    const id = /(\d+)/.exec(c[col.id] ?? '');
    if (!id) continue;
    const raw = c[col.op] ?? '';
    const get = (k: number) => (k < 0 ? null : num(c[k]));
    rows.push({ id: Number(id[1]), depth: raw.length - raw.trimStart().length, op: raw.trim(), name: (c[col.name] ?? '').trim(), est: get(col.est), act: get(col.act), starts: get(col.starts), cost: get(col.cost), buffers: get(col.buf), reads: get(col.reads), parent: null, preds: [] });
  }
  if (!rows.length) throw new Error('表头下面没有计划行，粘贴的内容可能不完整。');
  // 缩进决定父子关系
  const stack: XRow[] = [];
  for (const r of rows) {
    while (stack.length && stack[stack.length - 1].depth >= r.depth) stack.pop();
    r.parent = stack[stack.length - 1]?.id ?? null;
    stack.push(r);
  }
  // 谓词段：“   2 - access("A"."ID"=1)”，长条件会折行
  const p = lines.findIndex((l, k) => k >= h && /Predicate Information/i.test(l));
  if (p >= 0) {
    let cur: XRow | undefined;
    for (const l of lines.slice(p + 1)) {
      if (/^\s*-+\s*$/.test(l)) continue;
      if (/^\s*(Note|Column Projection|Hint Report|Statistics)\b/i.test(l)) break;
      const m = /^\s*(\d+)\s+-\s+(.*)$/.exec(l);
      const body = (m ? m[2] : l).trim();
      if (m) cur = rows.find((r) => r.id === Number(m[1]));
      if (!cur || !body) continue;
      const k = /^(access|filter|storage)\((.*)$/i.exec(body);
      if (k) cur.preds.push({ kind: k[1].toLowerCase(), text: k[2] });
      else if (cur.preds.length) cur.preds[cur.preds.length - 1].text += ' ' + body;
    }
    for (const r of rows) for (const x of r.preds) x.text = x.text.replace(/\)\s*$/, '');
  }
  return rows;
}

const CN: [RegExp, string, string][] = [
  [/^SELECT STATEMENT/, '返回结果', '整条语句的出口。'],
  [/^(INSERT|UPDATE|DELETE|MERGE) STATEMENT/, '修改数据', '整条语句的出口。'],
  [/^TABLE ACCESS (STORAGE )?FULL/, '全表扫描', '从头到尾读完高水位线以下的所有块，用多块读。取大部分行时合适，取少量行时浪费。'],
  [/^TABLE ACCESS BY (GLOBAL |LOCAL )?INDEX ROWID BATCHED/, '批量回表', '先攒一批 ROWID，再按块的次序回表，减少来回跳。12c 起常见。'],
  [/^TABLE ACCESS BY (GLOBAL |LOCAL )?INDEX ROWID/, '按 ROWID 回表', '拿索引给出的 ROWID 去表里取整行，每行一次随机读。'],
  [/^TABLE ACCESS BY USER ROWID/, '按指定 ROWID 取行', '最快的单行访问方式。'],
  [/^TABLE ACCESS/, '访问表', '读取表中的行。'],
  [/^INDEX UNIQUE SCAN/, '索引唯一扫描', '在唯一索引里等值定位，最多一行。'],
  [/^INDEX RANGE SCAN/, '索引范围扫描', '先定位起点，再沿叶子链表读到终点。'],
  [/^INDEX FULL SCAN/, '索引全扫描', '沿叶子链表从头走到尾，单块读，结果有序。'],
  [/^INDEX (STORAGE )?FAST FULL SCAN/, '索引快速全扫描', '把索引当成一张瘦表，用多块读，结果无序。'],
  [/^INDEX SKIP SCAN/, '索引跳跃扫描', '条件里缺少最左列，只好对它的每个取值各找一遍。最左列取值很少时才划算。'],
  [/^BITMAP/, '位图操作', '用位图合并多个条件，再转换成 ROWID。'],
  [/^NESTED LOOPS/, '嵌套循环', '外层每来一行，就去内层找一次。外层行数少、内层有好索引时最快。'],
  [/^HASH JOIN/, '哈希连接', '第一个子节点建哈希表，第二个逐行探测。适合大批量等值连接。'],
  [/^MERGE JOIN CARTESIAN/, '笛卡尔积', '两边每一行都两两组合。'],
  [/^MERGE JOIN/, '排序合并连接', '两边都按连接列排好序，再像拉链一样合并。'],
  [/^(HASH|SORT) GROUP BY (ROLLUP|CUBE|GROUPING)/, '多级分组', '同时算出明细分组、小计和总计，下层只读一遍。'],
  [/^UNION ALL \(RECURSIVE WITH\)/, '递归 WITH', '先跑第一个子节点，再反复跑第二个，每次只看上一轮的结果。'],
  [/^RECURSIVE WITH PUMP/, '取上一轮的行', '递归查询里引用自己的地方。'],
  [/^LOAD AS SELECT/, '建表并写入', 'CREATE TABLE … AS SELECT，把查询结果直接写进新表。'],
  [/^MERGE$/, '合并', '匹配上的更新，没匹配上的插入。'],
  [/^HASH GROUP BY/, '哈希分组', '用哈希表累计每个分组。'],
  [/^HASH UNIQUE/, '哈希去重', '用哈希表去掉重复行。'],
  [/^SORT AGGREGATE/, '整体聚合', '没有 GROUP BY 的聚合，只输出一行，其实不排序。'],
  [/^SORT ORDER BY/, '排序', '要等下层全部输出完，才能吐出第一行。'],
  [/^SORT GROUP BY/, '排序分组', '先排序再分组。'],
  [/^SORT JOIN/, '为合并连接排序', '按连接列排序。'],
  [/^SORT/, '排序', '对输入排序。'],
  [/^BUFFER SORT/, '缓存中间结果', '把结果存进内存以便反复读取，不一定真的排序。'],
  [/^WINDOW/, '窗口计算', '计算分析函数，行数不变。'],
  [/^CONNECT BY/, '层次展开', '先找根，再对每一行找直接下级，一层层展开成树。'],
  [/^COUNT STOPKEY/, '取够就停', 'ROWNUM 条件满足后立即停止。'],
  [/^FILTER/, '过滤', '有两个以上子节点时，后面的子节点会对每个不同取值反复执行。'],
  [/^VIEW/, '视图', '里面的查询单独算出来，没有合并到外层。'],
  [/^PARTITION/, '分区迭代', '逐个访问需要的分区，对照 Pstart 和 Pstop 看裁剪效果。'],
  [/^PX/, '并行执行', '并行进程之间传递数据。'],
  [/^(UNION|CONCATENATION|INTERSECT|MINUS)/, '集合运算', '依次执行各个子节点并合并结果。'],
  [/^INLIST ITERATOR/, 'IN 列表迭代', '对列表中的每个值各执行一次下层。'],
  [/^TEMP TABLE TRANSFORMATION/, '物化 WITH', 'WITH 子查询先写进临时表，供多次引用。'],
];
export const explainOp = (op: string): [string, string] => { const m = CN.find((c) => c[0].test(op.toUpperCase())); return m ? [m[1], m[2]] : ['其他操作', '']; };
const f = (n: number) => Math.round(n).toLocaleString('en-US');

/** 按常见调优经验点评一份计划。没有实际行数时只做能做的检查。 */
export function reviewXplan(rows: XRow[]): Finding[] {
  const out: Finding[] = [];
  const by = new Map(rows.map((r) => [r.id, r]));
  const kids = (id: number) => rows.filter((r) => r.parent === id);
  const up = (r: XRow, g: (p: XRow) => boolean) => { for (let p = r.parent; p !== null; p = by.get(p)!.parent) if (g(by.get(p)!)) return true; return false; };
  const measured = rows.some((r) => r.act !== null);
  if (!measured) out.push({ id: null, level: 'info', text: '这份计划只有估算值。想看实际行数，请加提示 /*+ GATHER_PLAN_STATISTICS */ 执行，再用 DBMS_XPLAN.DISPLAY_CURSOR(NULL, NULL, \'ALLSTATS LAST\') 导出。' });

  // 估算失准：最深处那个往往是源头，上面的误差多半由它传上去
  const wrong = rows.filter((r) => {
    if (r.est === null || r.act === null) return false;
    const e = Math.max(1, r.est * Math.max(1, r.starts ?? 1)), a = Math.max(1, r.act);
    // 上层取够就停，会让下层实际行数偏少；但绝不会让它偏多
    if (a < e && up(r, (p) => /STOPKEY/i.test(p.op))) return false;
    return Math.max(e / a, a / e) >= 10;
  });
  const root = [...wrong].sort((a, b) => b.depth - a.depth)[0];
  if (root) {
    const e = root.est! * Math.max(1, root.starts ?? 1);
    out.push({ id: root.id, level: 'bad', text: `估算 ${f(e)} 行，实际 ${f(root.act!)} 行。${wrong.length > 1 ? `共有 ${wrong.length} 处估算偏差超过 10 倍，这一处最深，通常是源头。` : ''}检查统计信息是否过期、列是否倾斜需要直方图、多个条件的列之间是否相关。` });
  }
  for (const r of rows) {
    const op = r.op.toUpperCase();
    if (op.startsWith('MERGE JOIN CARTESIAN')) out.push({ id: r.id, level: 'bad', text: '出现笛卡尔积。先确认有没有漏写连接条件；如果没漏，多半是某一侧被误估成 1 行。' });
    if (/^TABLE ACCESS .*FULL/.test(op) && (r.starts ?? 1) > 10) out.push({ id: r.id, level: 'bad', text: `${r.name} 被反复全表扫描 ${f(r.starts!)} 次。考虑给连接列建索引，或改用哈希连接。` });
    if (op.startsWith('NESTED LOOPS')) {
      const [a, b] = kids(r.id);
      const outer = a?.act ?? a?.est;
      if (outer && outer > 10000 && b) out.push({ id: r.id, level: 'warn', text: `外层有 ${f(outer)} 行，内层就要访问这么多次。行数这么多时，哈希连接通常更合适。` });
    }
    if (/^TABLE ACCESS BY .*ROWID/.test(op)) {
      const k = kids(r.id)[0];
      if (k?.act != null && r.act !== null && k.act > 1000 && r.act < k.act * 0.1) out.push({ id: r.id, level: 'warn', text: `索引找到 ${f(k.act)} 行，回表后只留下 ${f(r.act)} 行，大量回表白做了。把过滤条件里的列加进索引，可以在回表之前就排除。` });
    }
    if (op.startsWith('INDEX SKIP SCAN')) out.push({ id: r.id, level: 'warn', text: `${r.name} 走的是跳跃扫描，说明条件缺少最左列。如果这条语句很频繁，值得单独建一个索引。` });
    for (const p of r.preds) {
      if (p.kind === 'filter' && /TO_NUMBER\(|INTERNAL_FUNCTION\(|SYS_OP_C2C\(/i.test(p.text)) out.push({ id: r.id, level: 'warn', text: `过滤条件里出现了 ${/(TO_NUMBER|INTERNAL_FUNCTION|SYS_OP_C2C)/i.exec(p.text)![1]}，很可能是隐式类型转换，会让列上的索引失效。检查绑定变量和列的类型是否一致。` });
    }
  }
  // Buffers 是累计值，减去子节点才是自己的
  if (rows.some((r) => r.buffers !== null)) {
    const self = rows.map((r) => ({ r, n: (r.buffers ?? 0) - kids(r.id).reduce((s, k) => s + (k.buffers ?? 0), 0) })).sort((a, b) => b.n - a.n)[0];
    const total = Math.max(1, ...rows.map((r) => r.buffers ?? 0));
    if (self.n > 0) out.push({ id: self.r.id, level: 'info', text: `读取最多的是这一步：自身 ${f(self.n)} 次逻辑读，占全部的 ${Math.round((self.n / total) * 100)}%。调优先从这里下手。` });
  }
  if (measured && !out.some((x) => x.level !== 'info')) out.push({ id: null, level: 'info', text: '没有发现明显的问题：估算与实际接近，也没有反复扫描。' });
  return out;
}

/** 转成界面通用的计划节点。 */
export function xplanTree(rows: XRow[]): { plan: PlanNode; op: Map<number, OpStats> } {
  const make = (r: XRow): PlanNode => {
    const children = rows.filter((k) => k.parent === r.id).map(make);
    return { id: r.id, op: 'SELECT', label: r.op, cn: explainOp(r.op)[0], obj: r.name || undefined, children, schema: [], rows: r.est ?? NaN, cost: r.cost ?? NaN, startup: 0, self: 0, access: [], filters: [], notes: [] };
  };
  const op = new Map<number, OpStats>();
  for (const r of rows) if (r.act !== null) {
    const below = (k: 'buffers' | 'reads') => Math.max(0, (r[k] ?? 0) - rows.filter((x) => x.parent === r.id).reduce((s, x) => s + (x[k] ?? 0), 0));
    op.set(r.id, { rows: r.act, starts: Math.max(1, r.starts ?? 1), logical: below('buffers'), physical: below('reads'), skipped: 0 });
  }
  return { plan: make(rows[0]), op };
}

/** 反过来：把本引擎的计划写成 DBMS_XPLAN 的样子，方便复制出去。 */
export function formatXplan(res: RunResult): string {
  const live = !res.explainOnly;
  const total = (n: PlanNode, k: 'logical' | 'physical'): number => [...walkPlan(n)].reduce((s, x) => s + (res.op.get(x.id)?.[k] ?? 0), 0);
  const rows: string[][] = [['Id', 'Operation', 'Name', ...(live ? ['Starts', 'E-Rows', 'Cost', 'A-Rows', 'Buffers', 'Reads'] : ['Rows', 'Cost'])]];
  const preds: string[] = [];
  const go = (n: PlanNode, d: number) => {
    const o = res.op.get(n.id);
    const mark = n.access.length || n.filters.length ? '*' : ' ';
    const est = String(Math.max(n.rows > 0 ? 1 : 0, Math.round(n.rows))), cost = String(Math.round(n.cost));
    rows.push([`${mark}${String(n.id).padStart(3)}`, ' '.repeat(d) + n.label, n.obj ?? '', ...(live ? [String(o?.starts ?? 0), est, cost, String(o?.rows ?? 0), String(total(n, 'logical')), String(total(n, 'physical'))] : [est, cost])]);
    const lines = [...(n.access.length ? [`access(${n.access.map(exprText).join(' AND ')})`] : []), ...(n.filters.length ? [`filter(${n.filters.map(exprText).join(' AND ')})`] : [])];
    lines.forEach((l, i) => preds.push(i ? `       ${l}` : `${String(n.id).padStart(4)} - ${l}`));
    n.children.forEach((c) => go(c, d + 1));
    n.subs?.forEach((s) => go(s.plan, d + 1));
  };
  go(res.plan!, 0);
  const w = rows[0].map((_, i) => Math.max(...rows.map((r) => r[i].length)));
  const line = (r: string[]) => '| ' + r.map((c, i) => (i === 1 || i === 2 ? c.padEnd(w[i]) : c.padStart(w[i]))).join(' | ') + ' |';
  const bar = '-'.repeat(line(rows[0]).length);
  return [bar, line(rows[0]), bar, ...rows.slice(1).map(line), bar, ...(preds.length ? ['', 'Predicate Information (identified by operation id):', '---------------------------------------------------', '', ...preds] : [])].join('\n');
}
