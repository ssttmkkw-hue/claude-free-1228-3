import type { SelectStmt, Stmt } from './ast';
import { Database } from './database';
import { parse } from './parser';
import { SqlError, type Column, type Row, type Value } from './types';

/**
 * 事务模拟器：Oracle 风格的多版本并发控制。
 * 每行保存一条版本链，最新版本在前，旧版本相当于 UNDO 里的前镜像。
 * 读不加锁，写加行锁；读到“太新”的版本时，沿链往回找。
 */
export interface Version { data: Row | null; /** 提交时的 SCN；null 表示尚未提交 */ scn: number | null; tx: number }
export interface SimRow { id: number; versions: Version[]; lock: number | null }
export type Sid = 'A' | 'B';
export type Iso = 'RC' | 'SER';
export interface Tx { id: number; sid: Sid; snap: number | null }
export interface Session { tx: Tx | null; iso: Iso; /** SET TRANSACTION 只管一个事务，结束后恢复成这个级别 */ base: Iso; wait: { row: number; sql: string; holder: number; entry: number } | null }
export interface TxEntry {
  n: number;
  sid: Sid;
  sql: string;
  kind: 'ok' | 'rows' | 'wait' | 'error';
  text: string;
  scn: number;
  /** 本次读取所用的快照 SCN，以及每行读到了第几个版本（0 为最新） */
  snap?: number;
  seen?: Record<number, number>;
  cols?: string[];
  rows?: Row[];
  /** 等待结束后，由哪一条记录接续 */
  resumed?: number;
  /** 本条是前面某条等待语句的后续 */
  from?: number;
}
export interface SimState { scn: number; nextTx: number; rows: SimRow[]; sessions: Record<Sid, Session>; log: TxEntry[] }

const num = (name: string, comment: string): Column => ({ name, type: 'NUMBER', size: 6, notNull: name === 'ID', comment });
export const SIM_TABLE = 'ACCOUNT';
export const SIM_COLS: Column[] = [num('ID', '账户号'), { name: 'OWNER', type: 'VARCHAR2', size: 20, notNull: false, comment: '户主' }, num('BALANCE', '余额')];
export const SIM_NAME: Record<Sid, string> = { A: '会话甲', B: '会话乙' };
const other = (s: Sid): Sid => (s === 'A' ? 'B' : 'A');

export function initialState(rows: Row[] = [[1, '小周', 1000], [2, '小吴', 1000], [3, '小郑', 500]]): SimState {
  return {
    scn: 100, nextTx: 1, log: [],
    rows: rows.map((r) => ({ id: r[0] as number, versions: [{ data: r, scn: 100, tx: 0 }], lock: null })),
    sessions: { A: { tx: null, iso: 'RC', base: 'RC', wait: null }, B: { tx: null, iso: 'RC', base: 'RC', wait: null } },
  };
}

class Blocked { constructor(public row: SimRow) {} }

export class TxSim {
  constructor(public s: SimState = initialState()) {}

  // ---------- 版本可见性 ----------
  /** 快照 snap 下，事务 tx 能看到的版本下标；看不到这一行时返回 -1。 */
  static visible(r: SimRow, snap: number, tx: number | null): number {
    return r.versions.findIndex((v) => (v.scn === null ? v.tx === tx : v.scn <= snap));
  }
  private snapshot(snap: number, tx: number | null) {
    const seen: Record<number, number> = {};
    const db = new Database(16);
    db.createTable(SIM_TABLE, SIM_COLS);
    const rows: Row[] = [];
    for (const r of [...this.s.rows].sort((a, b) => a.id - b.id)) {
      const i = TxSim.visible(r, snap, tx);
      if (i < 0) continue;
      seen[r.id] = i;
      if (r.versions[i].data) rows.push(r.versions[i].data!);
    }
    db.load(SIM_TABLE, rows);
    return { db, seen };
  }

  // ---------- 入口 ----------
  exec(sid: Sid, sql: string): void {
    const ses = this.s.sessions[sid];
    const text = sql.trim().replace(/;\s*$/, '');
    if (!text) return;
    if (ses.wait) { this.log(sid, text, 'error', '这个会话正在等锁，等到结果之前不能执行别的语句。'); return; }
    this.run(sid, text);
  }

  private log(sid: Sid, sql: string, kind: TxEntry["kind"], text: string, more: Partial<TxEntry> = {}): TxEntry {
    const e: TxEntry = { n: this.s.log.length, sid, sql, kind, text, scn: this.s.scn, ...more };
    this.s.log.push(e);
    return e;
  }

  private run(sid: Sid, sql: string, from?: number) {
    const ses = this.s.sessions[sid];
    const up = sql.toUpperCase().replace(/\s+/g, ' ');
    try {
      if (up === 'COMMIT' || up === 'ROLLBACK') { this.finish(sid, up === 'COMMIT', sql); return; }
      const iso = /^(?:SET TRANSACTION|ALTER SESSION SET) ISOLATION[_ ]LEVEL ?=? ?(SERIALIZABLE|READ COMMITTED)$/.exec(up);
      if (iso) {
        if (ses.tx) throw new SqlError('SET TRANSACTION 必须是事务的第一条语句', 0, 1, '先提交或回滚当前事务。', 'ORA-01453');
        ses.iso = iso[1] === 'SERIALIZABLE' ? 'SER' : 'RC';
        if (up.startsWith('ALTER')) ses.base = ses.iso;
        this.log(sid, sql, 'ok', ses.iso === 'SER' ? '改为可串行化：整个事务只看开始那一刻的数据。' : '改为读已提交：每条语句各取一次快照。');
        return;
      }
      const lockTail = /\s+FOR\s+UPDATE(\s+NOWAIT)?\s*$/i.exec(sql);
      const stmt = parse(lockTail ? sql.slice(0, lockTail.index) : sql)[0];
      this.statement(sid, sql, stmt, lockTail ? (lockTail[1] ? 'nowait' : 'wait') : null, from);
    } catch (e) {
      if (e instanceof Blocked) { this.block(sid, sql, e.row, from); return; }
      if (!(e instanceof SqlError)) throw e;
      this.log(sid, sql, 'error', `${e.code ? e.code + '：' : ''}${e.message}${e.hint ? '。' + e.hint : ''}`, { from });
    }
  }

  private begin(sid: Sid): Tx {
    const ses = this.s.sessions[sid];
    return (ses.tx ??= { id: this.s.nextTx++, sid, snap: null });
  }

  private statement(sid: Sid, sql: string, stmt: Stmt, lock: 'wait' | 'nowait' | null, from?: number) {
    const ses = this.s.sessions[sid];
    // 可串行化：第一条语句定下快照，之后一直用它。读已提交：每条语句都取当前 SCN
    let snap = this.s.scn;
    if (ses.iso === 'SER') { const tx = this.begin(sid); tx.snap ??= this.s.scn; snap = tx.snap; }
    const { db, seen } = this.snapshot(snap, ses.tx?.id ?? null);
    const only = (name: string) => { if (name !== SIM_TABLE) throw new SqlError(`这里只有一张表 ${SIM_TABLE}`, 0, 1, '列有 ID、OWNER、BALANCE。', 'ORA-00942'); };

    /** 逐行检查能否加锁：被别人锁住就等；可串行化下，行在快照之后被改过就报错。 */
    const claim = (id: number, mode: 'wait' | 'nowait' = 'wait'): SimRow => {
      const r = this.s.rows.find((x) => x.id === id)!;
      const me = ses.tx?.id;
      if (r.lock !== null && r.lock !== me) {
        if (mode === 'nowait') throw new SqlError(`第 ${id} 号账户的行正被别人锁着，NOWAIT 不等待，直接返回`, 0, 1, '', 'ORA-00054');
        throw new Blocked(r);
      }
      const latest = r.versions.find((v) => v.scn !== null);
      if (ses.iso === 'SER' && latest && latest.scn! > snap) throw new SqlError('无法串行化访问：这一行在本事务开始之后被别人改过并提交', 0, 1, '只能回滚后重试整个事务。', 'ORA-08177');
      return r;
    };
    const ids = (q: SelectStmt) => db.runStmt('', q).rows;
    const idItem = { e: { k: 'col' as const, name: 'ID', pos: 0, end: 0 } };
    const pick = (from: SelectStmt['from'][0], where: SelectStmt['where'], items: SelectStmt['items']): SelectStmt =>
      ({ k: 'select', distinct: false, items, from: [from], where, groupBy: [], orderBy: [{ e: { k: 'lit', v: 1, pos: 0, end: 0 }, desc: false }], hints: [], pos: 0, end: 0 });

    switch (stmt.k) {
      case 'select': {
        if (lock && stmt.set) throw new SqlError('FOR UPDATE 不能和集合运算一起用', 0, 1, '', 'ORA-02014');
        for (const f of stmt.from) if (!f.sub && !stmt.ctes) only(f.name);
        const res = db.runStmt(sql, stmt);
        if (lock) {
          if (stmt.from.length !== 1 || stmt.groupBy.length || stmt.distinct) throw new SqlError('FOR UPDATE 只能用在单表的简单查询上', 0, 1, '', 'ORA-02014');
          const rows = ids(pick(stmt.from[0], stmt.where, [idItem])).map((r) => claim(r[0] as number, lock));
          const tx = this.begin(sid);
          rows.forEach((r) => (r.lock = tx.id));
        }
        const old = Object.values(seen).filter((i) => i > 0).length;
        this.log(sid, sql, 'rows', `读到 SCN ${snap} 时刻的数据${old ? `，其中 ${old} 行要从 UNDO 找回旧版本` : ''}${lock ? '，并给这些行加了锁' : ''}。`, { snap, seen, cols: res.columns.map((c) => c.name), rows: res.rows, from });
        return;
      }
      case 'update': {
        only(stmt.from.name);
        if (stmt.sets.some((x) => x.col === 'ID')) throw new SqlError('这个实验里不能修改 ID', 0, 1, '');
        const at = stmt.sets.map((x) => { const i = SIM_COLS.findIndex((c) => c.name === x.col); if (i < 0) throw new SqlError(`列 ${x.col} 不存在`, x.pos, x.end, '列有 ID、OWNER、BALANCE。', 'ORA-00904'); return i; });
        const hit = ids(pick(stmt.from, stmt.where, [idItem, ...stmt.sets.map((x) => ({ e: x.e }))]));
        const rows = hit.map((h) => claim(h[0] as number)); // 全部能锁住才动手
        if (rows.length) {
          const tx = this.begin(sid);
          rows.forEach((r, i) => {
            const cur = r.versions[TxSim.visible(r, snap, tx.id)].data!;
            const data = [...cur];
            at.forEach((c, k) => (data[c] = hit[i][k + 1]));
            this.write(r, tx.id, data);
          });
        }
        this.log(sid, sql, 'ok', `已更新 ${rows.length} 行。${rows.length ? '新值已写进数据块，旧值进了 UNDO，尚未提交。' : ''}`, { snap, seen, from });
        return;
      }
      case 'delete': {
        only(stmt.from.name);
        const rows = ids(pick(stmt.from, stmt.where, [idItem])).map((r) => claim(r[0] as number));
        if (rows.length) { const tx = this.begin(sid); rows.forEach((r) => this.write(r, tx.id, null)); }
        this.log(sid, sql, 'ok', `已删除 ${rows.length} 行，尚未提交。`, { snap, seen, from });
        return;
      }
      case 'insert': {
        only(stmt.table);
        if (stmt.q) throw new SqlError('这里的 INSERT 请使用 VALUES', 0, 1, '');
        const tmp = new Database(16);
        tmp.createTable(SIM_TABLE, SIM_COLS, ['ID']);
        tmp.runStmt(sql, stmt);
        const fresh = tmp.run(`SELECT * FROM ${SIM_TABLE}`).rows;
        for (const row of fresh) {
          const r = this.s.rows.find((x) => x.id === row[0]);
          if (!r) continue;
          if (r.lock !== null && r.lock !== ses.tx?.id) throw new Blocked(r); // 同一主键：要等对方决定去留
          if (r.versions[0].data) throw new SqlError(`违反唯一约束：ID ${row[0]} 已存在`, 0, 1, '', 'ORA-00001');
        }
        const tx = this.begin(sid);
        for (const row of fresh) {
          let r = this.s.rows.find((x) => x.id === row[0]);
          if (!r) this.s.rows.push((r = { id: row[0] as number, versions: [], lock: null }));
          this.write(r, tx.id, row);
        }
        this.log(sid, sql, 'ok', `已插入 ${fresh.length} 行，尚未提交，别的会话看不见。`, { from });
        return;
      }
      default: throw new SqlError('这里支持 SELECT、INSERT、UPDATE、DELETE、COMMIT、ROLLBACK', 0, 1, '');
    }
  }

  private write(r: SimRow, tx: number, data: Row | null) {
    r.lock = tx;
    // 同一事务多次改同一行：现实中也会产生多条 UNDO，这里只留最终版本，链条更清楚
    if (r.versions[0]?.scn === null && r.versions[0].tx === tx) r.versions[0] = { data, scn: null, tx };
    else r.versions.unshift({ data, scn: null, tx });
  }

  // ---------- 等待与死锁 ----------
  private block(sid: Sid, sql: string, row: SimRow, from?: number) {
    const holder = row.lock!;
    const e = this.log(sid, sql, 'wait', `第 ${row.id} 号账户的行被事务 ${holder} 锁住，等待中……`, { from });
    this.s.sessions[sid].wait = { row: row.id, sql, holder, entry: e.n };
    // 两边互相等就是死锁。Oracle 会让先等待的一方报错，并且只回滚那一条语句，事务本身还在
    const o = other(sid), ow = this.s.sessions[o].wait;
    if (ow && ow.holder === this.s.sessions[sid].tx?.id) {
      this.s.sessions[o].wait = null;
      const x = this.log(o, ow.sql, 'error', `ORA-00060：等待资源时检测到死锁。只有这一条语句被回滚，之前的修改和锁都还在，需要自己决定提交还是回滚。`, { from: ow.entry });
      this.s.log[ow.entry].resumed = x.n;
    }
  }

  private finish(sid: Sid, commit: boolean, sql: string) {
    const ses = this.s.sessions[sid];
    const tx = ses.tx;
    ses.iso = ses.base;
    if (!tx) { this.log(sid, sql, 'ok', '没有进行中的事务。'); return; }
    const touched = this.s.rows.filter((r) => r.versions[0]?.scn === null && r.versions[0].tx === tx.id);
    if (commit) { if (touched.length) this.s.scn++; for (const r of touched) r.versions[0].scn = this.s.scn; }
    else for (const r of touched) r.versions.shift();
    for (const r of this.s.rows) if (r.lock === tx.id) r.lock = null;
    this.s.rows = this.s.rows.filter((r) => r.versions.length);
    ses.tx = null;
    this.log(sid, sql, 'ok', commit ? (touched.length ? `提交成功，这些修改盖上了 SCN ${this.s.scn}，锁已释放。` : '提交成功，没有修改过数据。') : `已回滚 ${touched.length} 行，旧值从 UNDO 恢复，锁已释放。`);
    // 唤醒等在这个事务上的会话：整条语句按新快照重新执行
    const o = other(sid), w = this.s.sessions[o].wait;
    if (w && w.holder === tx.id) {
      this.s.sessions[o].wait = null;
      const n = this.s.log.length;
      this.run(o, w.sql, w.entry);
      this.s.log[w.entry].resumed = n;
    }
  }
}

export interface SimStep { sid: Sid; sql: string; say: string }
export interface Scenario { id: string; title: string; goal: string; steps: SimStep[] }
const U = (id: number, d: string) => `UPDATE account SET balance = balance ${d} WHERE id = ${id}`;
export const SCENARIOS: Scenario[] = [
  {
    id: 'read', title: '读不挡写，写不挡读', goal: '别人还没提交的修改，我看不见，也不用等。',
    steps: [
      { sid: 'A', sql: U(1, '- 300'), say: '甲给 1 号账户扣款。注意数据块里出现了新版本，旧值进了 UNDO，行上多了一把锁。' },
      { sid: 'B', sql: 'SELECT * FROM account', say: '乙照样能查，立刻返回，读到的是 1000。它沿版本链退回到已提交的那个版本。' },
      { sid: 'A', sql: 'COMMIT', say: '甲提交，新版本盖上了更大的 SCN。' },
      { sid: 'B', sql: 'SELECT * FROM account', say: '乙再查一次就看到 700 了。读已提交级别下，每条语句都取最新的快照。' },
    ],
  },
  {
    id: 'nonrep', title: '不可重复读，与可串行化', goal: '同一个事务里查两次，结果应不应该一样？',
    steps: [
      { sid: 'B', sql: 'SET TRANSACTION ISOLATION LEVEL SERIALIZABLE', say: '上一个实验里，乙两次查询结果不同，这叫“不可重复读”。这次把乙改成可串行化。' },
      { sid: 'B', sql: 'SELECT SUM(balance) FROM account', say: '乙的第一条语句定下了整个事务的快照。' },
      { sid: 'A', sql: "INSERT INTO account VALUES (4, '小王', 800)", say: '甲插入一个新账户。' },
      { sid: 'A', sql: 'COMMIT', say: '并且提交。' },
      { sid: 'B', sql: 'SELECT SUM(balance) FROM account', say: '乙看到的合计没变，新账户也不会冒出来（没有幻读）。做对账、出报表时正需要这样。' },
      { sid: 'B', sql: 'COMMIT', say: '乙结束事务。' },
      { sid: 'B', sql: 'SELECT SUM(balance) FROM account', say: '新事务用新快照，这回多了 800。' },
    ],
  },
  {
    id: 'lost', title: '丢失更新', goal: '先查出来、在程序里算好、再写回去，为什么会丢钱。',
    steps: [
      { sid: 'A', sql: 'SELECT balance FROM account WHERE id = 1', say: '甲查到余额 1000，打算存入 200。' },
      { sid: 'B', sql: 'SELECT balance FROM account WHERE id = 1', say: '乙也查到 1000，打算存入 500。' },
      { sid: 'A', sql: 'UPDATE account SET balance = 1200 WHERE id = 1', say: '甲把自己算好的 1200 写回去。' },
      { sid: 'A', sql: 'COMMIT', say: '甲提交。' },
      { sid: 'B', sql: 'UPDATE account SET balance = 1500 WHERE id = 1', say: '乙把 1500 写回去，覆盖了甲的结果。' },
      { sid: 'B', sql: 'COMMIT', say: '应有 1700，实际 1500，甲存的 200 凭空消失，而且没有任何报错。解决办法见下一个实验。' },
    ],
  },
  {
    id: 'lock', title: '行锁与等待', goal: '用 SELECT … FOR UPDATE 或原子更新避免丢失更新。',
    steps: [
      { sid: 'A', sql: 'SELECT balance FROM account WHERE id = 1 FOR UPDATE', say: '甲查询时顺手锁住这一行。' },
      { sid: 'B', sql: U(2, '+ 100'), say: '乙改 2 号账户，不受影响。锁是加在行上的，不是整张表。' },
      { sid: 'B', sql: U(1, '+ 500'), say: '乙要改 1 号账户，只能排队等。' },
      { sid: 'A', sql: 'UPDATE account SET balance = 1200 WHERE id = 1', say: '甲放心地写回去。' },
      { sid: 'A', sql: 'COMMIT', say: '甲一提交，乙立刻被唤醒，并按最新的 1200 重新计算，得到 1700。写成 balance = balance + 500 让数据库来算，本身就是安全的。' },
      { sid: 'B', sql: 'COMMIT', say: '两笔存款都在。' },
    ],
  },
  {
    id: 'dead', title: '死锁', goal: '互相等对方，谁也走不动。',
    steps: [
      { sid: 'A', sql: U(1, '- 100'), say: '甲从 1 号转出，锁住 1 号。' },
      { sid: 'B', sql: U(2, '- 100'), say: '乙从 2 号转出，锁住 2 号。' },
      { sid: 'A', sql: U(2, '+ 100'), say: '甲要转入 2 号，等乙。' },
      { sid: 'B', sql: U(1, '+ 100'), say: '乙要转入 1 号，等甲。圈合上了！Oracle 发现后让先等待的甲报错，但只回滚那一条语句。注意乙还在等，因为甲对 1 号的锁还没放。' },
      { sid: 'A', sql: 'ROLLBACK', say: '甲主动回滚，乙才得以继续。所以程序收到 ORA-00060 后必须回滚，不能假装没事。' },
      { sid: 'B', sql: 'COMMIT', say: '预防办法：所有程序都按同样的顺序加锁，比如总是先锁编号小的账户。' },
    ],
  },
  {
    id: 'ser', title: 'ORA-08177：无法串行化访问', goal: '可串行化不是免费的：冲突时要准备好重试。',
    steps: [
      { sid: 'A', sql: 'ALTER SESSION SET ISOLATION_LEVEL = SERIALIZABLE', say: '甲把整个会话设为可串行化（SET TRANSACTION 只管一个事务，这条管之后的所有事务）。' },
      { sid: 'A', sql: 'SELECT balance FROM account WHERE id = 1', say: '快照就此固定。' },
      { sid: 'B', sql: U(1, '+ 500'), say: '乙修改了同一行。' },
      { sid: 'B', sql: 'COMMIT', say: '并提交。' },
      { sid: 'A', sql: U(1, '+ 200'), say: '甲看到的还是旧值，如果照着写就会丢失乙的更新。Oracle 宁可报错。对比「丢失更新」那个实验，这次至少不会悄悄丢钱。' },
      { sid: 'A', sql: 'ROLLBACK', say: '回滚，换一个新快照重试。' },
      { sid: 'A', sql: U(1, '+ 200'), say: '重试成功，结果是 1700。' },
    ],
  },
];
export const simValue = (v: Value) => (v === null ? 'NULL' : String(v));
