import type { Database } from '../engine';
import { h, fill } from './dom';
import { mountTree } from './treeview';

export interface DictActions { run(sql: string): void; exec(sql: string): void; reset(): void }

/** 数据字典：表结构、统计信息、索引，以及索引的真实形状。 */
export function dictionaryView(el: HTMLElement, db: Database, act: DictActions) {
  const tables = [...db.tables.values()];
  fill(el,
    h('div.cmp-bar', null, h('button', { onclick: () => act.exec('ANALYZE') }, '收集全部统计信息'), h('button', { onclick: () => act.exec('ANALYZE COMPUTE STATISTICS FOR ALL COLUMNS') }, '收集统计信息和直方图'), h('button.danger', { onclick: () => act.reset() }, '重置为示例数据'),
      h('p', null, '数据保存在这个浏览器里。重置会丢掉你建的表、索引和改动。')),
    h('div.tables', null, tables.map((t) => {
      const ixs = [...db.indexes.values()].filter((x) => x.table === t.name);
      const pk = ixs.find((x) => x.primary)?.columns ?? [];
      const tree = h('div.treehost');
      tree.hidden = true;
      const chips = ixs.map((x) => h('tr', null,
        h('td', null, h('code', null, x.name), h('small', null, `(${x.columns.join(', ')})${x.primary ? ' 主键' : x.unique ? ' 唯一' : ''}`)),
        h('td.num', null, x.stats.height), h('td.num', null, x.stats.leafBlocks), h('td.num', null, x.stats.distinctKeys), h('td.num', { title: `越接近块数 ${t.pages.length} 越好，越接近行数 ${t.rowCount} 越差` }, x.stats.clustering),
        h('td', null, h('button.link', { onclick: () => { const same = tree.dataset.ix === x.name && !tree.hidden; tree.hidden = same; tree.dataset.ix = x.name; if (!same) mountTree(tree, { root: x.tree.root, nodes: x.tree.nodes }); } }, '看树'), x.primary ? null : h('button.link', { onclick: () => act.exec(`DROP INDEX ${x.name}`) }, '删除'))));
      return h('section.table', null,
        h('header', null, h('h2', null, t.name, h('small', null, t.comment)), h('button', { onclick: () => act.run(`SELECT * FROM ${t.name.toLowerCase()} FETCH FIRST 50 ROWS ONLY`) }, '看数据')),
        h('p.meta', null, `${t.rowCount.toLocaleString('en-US')} 行，${t.pages.length} 个数据块`, t.stats ? `，平均行长 ${t.stats.avgRow} 字节` : '，还没有统计信息', t.stats?.histogram ? '，有直方图' : '', t.modified ? h('b.warn', null, `，统计之后改动了 ${t.modified} 行`) : null),
        h('table.mini', null, h('tr', null, h('th', null, '列'), h('th', null, '类型'), h('th', null, '不同值'), h('th', null, 'NULL'), h('th', null, '范围')),
          t.columns.map((c) => { const s = t.stats?.cols[c.name]; return h('tr', null, h('td', null, h('code', null, c.name), pk.includes(c.name) ? h('span.tag', null, '主键') : null, h('small', null, c.comment ?? '')), h('td', null, c.type + (c.type === 'VARCHAR2' ? `(${c.size})` : ''), c.notNull ? h('small', null, '非空') : null), h('td.num', null, s?.ndv ?? '—'), h('td.num', null, s?.nulls ?? '—'), h('td', null, s && s.min !== null ? `${s.min} ～ ${s.max}` : '—')); })),
        ixs.length ? h('table.mini', null, h('tr', null, h('th', null, '索引'), h('th', null, '层高'), h('th', null, '叶子块'), h('th', null, '不同键'), h('th', null, '聚簇因子'), h('th')), chips) : null, tree);
    })), tables.length ? null : h('p.empty', null, '一张表都没有了。点上面的「重置为示例数据」恢复。'));
}
