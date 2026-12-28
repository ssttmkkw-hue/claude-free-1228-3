import { cleanName, decodeText, exprText, inferCsv, quoteName, typeText, type Database } from '../engine';
import { h, fill, toast } from './dom';
import { mountTree } from './treeview';

export interface DictActions { run(sql: string): void; exec(sql: string): void; reset(): void; changed(msg: string): void }

const MAX_CSV = 30000;
async function importCsv(file: File, db: Database, act: DictActions) {
  try {
    const { columns, rows } = inferCsv(decodeText(await file.arrayBuffer()));
    if (rows.length > MAX_CSV) throw new Error(`共 ${rows.length} 行，最多支持 ${MAX_CSV} 行。先截取一部分再导入。`);
    let name = cleanName(file.name.replace(/\.[^.]*$/, ''), 'IMPORTED');
    for (let k = 2, base = name; db.tables.has(name) || db.indexes.has(name); k++) name = `${base}_${k}`;
    db.importTable(name, columns, rows, `导入自 ${file.name}`);
    act.changed(`已导入 ${rows.length} 行到表 ${name}`);
  } catch (e) { toast('导入失败：' + (e as Error).message, true); }
}

/** 数据字典：表结构、统计信息、索引，以及索引的真实形状。 */
export function dictionaryView(el: HTMLElement, db: Database, act: DictActions) {
  const tables = [...db.tables.values()];
  const file = h('input', { type: 'file', accept: '.csv,.tsv,.txt', 'aria-label': '选择 CSV 文件', onchange: () => { const f = file.files?.[0]; if (f) importCsv(f, db, act); file.value = ''; } }) as HTMLInputElement;
  file.hidden = true;
  fill(el,
    h('div.cmp-bar', null, h('button', { onclick: () => act.exec('ANALYZE') }, '收集全部统计信息'), h('button', { onclick: () => act.exec('ANALYZE COMPUTE STATISTICS FOR ALL COLUMNS') }, '收集统计信息和直方图'), h('button', { onclick: () => file.click(), title: '第一行为表头，自动识别类型和编码（UTF-8 或 GBK）' }, '导入 CSV'), file, h('button.danger', { onclick: () => act.reset() }, '重置为示例数据'),
      h('p', null, '数据保存在这个浏览器里。重置会丢掉你建的表、索引和改动。')),
    h('div.tables', null, tables.map((t) => {
      const ixs = [...db.indexes.values()].filter((x) => x.table === t.name);
      const pk = ixs.find((x) => x.primary)?.columns ?? [];
      const tree = h('div.treehost');
      tree.hidden = true;
      const chips = ixs.map((x) => h('tr', null,
        h('td', null, h('code', null, x.name), h('small', null, `(${x.columns.join(', ')})${x.primary ? ' 主键' : x.unique ? ' 唯一' : ''}`)),
        h('td.num', null, x.stats.height), h('td.num', null, x.stats.leafBlocks), h('td.num', null, x.stats.distinctKeys), h('td.num', { title: `越接近块数 ${t.pages.length} 越好，越接近行数 ${t.rowCount} 越差` }, x.stats.clustering),
        h('td', null, h('button.link', { onclick: () => { const same = tree.dataset.ix === x.name && !tree.hidden; tree.hidden = same; tree.dataset.ix = x.name; if (!same) mountTree(tree, { root: x.tree.root, nodes: x.tree.nodes }); } }, '看树'), x.primary ? null : h('button.link', { onclick: () => act.exec(`DROP INDEX ${quoteName(x.name)}`) }, '删除'))));
      return h('section.table', null,
        h('header', null, h('h2', null, t.name, h('small', null, t.comment)), h('button', { onclick: () => act.run(`SELECT * FROM ${quoteName(t.name)} FETCH FIRST 50 ROWS ONLY`) }, '看数据')),
        h('p.meta', null, `${t.rowCount.toLocaleString('en-US')} 行，${t.pages.length} 个数据块`, t.stats ? `，平均行长 ${t.stats.avgRow} 字节` : '，还没有统计信息', t.stats?.histogram ? '，有直方图' : '', t.modified ? h('b.warn', null, `，统计之后改动了 ${t.modified} 行`) : null),
        h('table.mini', null, h('tr', null, h('th', null, '列'), h('th', null, '类型'), h('th', null, '不同值'), h('th', null, 'NULL'), h('th', null, '范围')),
          t.columns.map((c) => { const s = t.stats?.cols[c.name]; return h('tr', null, h('td', null, h('code', null, c.name), pk.includes(c.name) ? h('span.tag', null, '主键') : null, h('small', null, c.comment ?? '')), h('td', null, typeText(c), c.notNull ? h('small', null, '非空') : null, c.def ? h('small', null, `默认 ${exprText(c.def)}`) : null), h('td.num', null, s?.ndv ?? '—'), h('td.num', null, s?.nulls ?? '—'), h('td', null, s && s.min !== null ? `${s.min} ～ ${s.max}` : '—')); })),
        t.checks?.length ? h('p.meta', null, '检查约束：', t.checks.map((c) => h('code', { title: c.name }, exprText(c.e) + ' '))) : null,
        ixs.length ? h('table.mini', null, h('tr', null, h('th', null, '索引'), h('th', null, '层高'), h('th', null, '叶子块'), h('th', null, '不同键'), h('th', null, '聚簇因子'), h('th')), chips) : null, tree);
    })), tables.length ? null : h('p.empty', null, '一张表都没有了。点上面的「重置为示例数据」恢复。'));
}
