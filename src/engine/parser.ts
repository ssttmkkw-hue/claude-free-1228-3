import type { Expr, Hier, Hint, OrderItem, Plannable, SelectItem, SelectStmt, SetItem, Stmt, TableRef, TypeSpec } from './ast';
import { AGGS, exprText, type FrameEdge, type SetOpName, type Window } from './ast';
import { isDate } from './format';
import { lex, RESERVED, type Token } from './lexer';
import { SqlError, suggest, type Column, type ColType } from './types';

/** 手写递归下降解析器。每个 parseXxx 对应一条语法规则，出错时尽量说人话。 */
export class Parser {
  private i = 0;
  private toks: Token[];
  hintToks: Token[];
  constructor(public src: string) {
    const all = lex(src);
    this.hintToks = all.filter((t) => t.type === 'hint');
    // 提示只在 SELECT/UPDATE/DELETE/MERGE 之后有意义，其余位置当注释忽略（与 Oracle 一致）
    this.toks = all.filter((t, i) => t.type !== 'hint' || ['SELECT', 'UPDATE', 'DELETE', 'MERGE'].includes(all[i - 1]?.text));
  }

  // ---------- 基础设施 ----------
  private get t(): Token { return this.toks[this.i]; }
  private atEnd() { return this.t.type === 'eof'; }
  private get prev() { return this.toks[Math.max(0, this.i - 1)]; }
  private peek(n = 1) { return this.toks[Math.min(this.i + n, this.toks.length - 1)]; }
  private is(...texts: string[]) {
    return (this.t.type === 'kw' || this.t.type === 'ident' || this.t.type === 'op') && this.t.raw[0] !== '"' && texts.includes(this.t.text);
  }
  private eat(text: string) { if (this.is(text)) { this.i++; return true; } return false; }
  private show(t: Token) { return t.type === 'eof' ? '语句结尾' : `“${t.raw}”`; }

  private fail(msg: string, hint = '', code = 'ORA-00933', t = this.t): never {
    // 遇到结尾时把错误标在最后一个词后面，避免波浪线落在空白处
    if (t.type === 'eof' && this.i > 0) throw new SqlError(msg, this.prev.pos, this.prev.end, hint, code);
    throw new SqlError(msg, t.pos, t.end, hint, code);
  }
  private expect(text: string, ctx = '') {
    if (this.eat(text)) return;
    let hint = '';
    if (this.t.type === 'ident' && /^[A-Z]/.test(text) && suggest(this.t.text, [text])) hint = `你是不是想写 ${text}？`;
    else if (text === ')') hint = '检查括号是否成对，或者前面漏了逗号、运算符。';
    else if (text === 'FROM') hint = 'SELECT 列表之后要跟 FROM；多个列之间用逗号分隔。';
    this.fail(`${ctx ? ctx + '：' : ''}此处应为 ${text}，却遇到${this.show(this.t)}`, hint, text === 'FROM' ? 'ORA-00923' : text === ')' ? 'ORA-00907' : text === '(' ? 'ORA-00906' : 'ORA-00933');
  }
  private ident(what: string) {
    const t = this.t;
    if (t.type === 'ident') { this.i++; return t; }
    if (t.type === 'kw') this.fail(`此处应为${what}，但 ${t.text} 是保留字`, `可能漏写了${what}；若确实要用它当名字，请加双引号。`, 'ORA-00903');
    this.fail(`此处应为${what}，却遇到${this.show(t)}`, '', what.includes('表') ? 'ORA-00903' : 'ORA-00904');
  }
  private int(what: string) {
    const t = this.t;
    if (t.type !== 'num' || !/^\d+$/.test(t.text)) this.fail(`${what}必须是非负整数，却遇到${this.show(t)}`);
    this.i++;
    return Number(t.text);
  }
  private hints(): Hint[] {
    const out: Hint[] = [];
    while (this.t.type === 'hint') {
      for (const m of this.t.text.matchAll(/([A-Z_]+)\s*(?:\(([^)]*)\))?/g))
        out.push({ name: m[1], args: (m[2] ?? '').split(/[\s,]+/).filter(Boolean) });
      this.i++;
    }
    return out;
  }

  // ---------- 语句 ----------
  parseScript(): Stmt[] {
    const out: Stmt[] = [];
    while (!this.atEnd()) {
      if (this.eat(';')) continue;
      out.push(this.statement());
      if (!this.atEnd() && !this.is(';')) this.trailing();
    }
    if (!out.length) throw new SqlError('还没有可执行的 SQL', 0, 1, '先写一条试试，例如 SELECT * FROM emp。', 'ORA-00900');
    return out;
  }

  private trailing(): never {
    const t = this.t;
    const s = t.type === 'ident' ? suggest(t.text, ['WHERE', 'GROUP', 'ORDER', 'HAVING', 'JOIN', 'LEFT', 'INNER', 'LIMIT', 'FETCH', 'AND', 'OR', 'ON', 'UNION', 'INTERSECT', 'MINUS']) : undefined;
    if (s) this.fail(`看不懂${this.show(t)}`, `你是不是想写 ${s}？`);
    if (this.is('WHERE', 'GROUP', 'HAVING', 'ORDER', 'JOIN', 'LEFT', 'INNER', 'FROM'))
      this.fail(`${t.text} 出现的位置不对`, '子句顺序是：SELECT → FROM → JOIN → WHERE → GROUP BY → HAVING → ORDER BY → FETCH FIRST。');
    this.fail(`语句到这里应该结束了，却遇到${this.show(t)}`, '多条语句之间用分号隔开；也可能是前面漏了逗号或 AND。');
  }

  private statement(): Stmt {
    const t = this.t;
    const pos = t.pos;
    const done = <T extends object>(s: T) => ({ ...s, pos, end: this.prev.end });
    if (this.is('SELECT', 'WITH') || (this.is('(') && ['SELECT', '('].includes(this.peek().text))) return this.query();
    if (this.eat('EXPLAIN')) {
      if (this.eat('PLAN')) this.expect('FOR');
      if (!this.is('SELECT', 'WITH', '(', 'INSERT', 'UPDATE', 'DELETE', 'MERGE')) this.fail('EXPLAIN PLAN 后面要跟查询或修改语句', '可以是 SELECT、INSERT、UPDATE、DELETE、MERGE。', 'ORA-00905');
      const q = this.statement() as Plannable;
      return done({ k: 'explain' as const, q });
    }
    if (this.eat('INSERT')) return done(this.insert());
    if (this.eat('DELETE')) {
      const hints = this.hints();
      this.eat('FROM');
      const from = this.tableRef('first');
      const where = this.eat('WHERE') ? this.expr() : undefined;
      return done({ k: 'delete' as const, from, where, hints });
    }
    if (this.eat('UPDATE')) {
      const hints = this.hints();
      const from = this.tableRef('first');
      this.expect('SET');
      const sets = this.sets();
      const where = this.eat('WHERE') ? this.expr() : undefined;
      return done({ k: 'update' as const, from, sets, where, hints });
    }
    if (this.eat('MERGE')) return done(this.merge());
    if (this.eat('CREATE')) {
      if (this.eat('TABLE')) return done(this.createTable());
      const unique = this.eat('UNIQUE');
      if (this.eat('INDEX')) return done(this.createIndex(unique));
      this.fail(`CREATE 后面应为 TABLE 或 INDEX，却遇到${this.show(this.t)}`, '目前支持 CREATE TABLE、CREATE INDEX、CREATE UNIQUE INDEX。', 'ORA-00901');
    }
    if (this.eat('DROP')) {
      if (this.eat('TABLE')) return done({ k: 'dropTable' as const, name: this.ident('表名').text });
      if (this.eat('INDEX')) return done({ k: 'dropIndex' as const, name: this.ident('索引名').text });
      this.fail(`DROP 后面应为 TABLE 或 INDEX，却遇到${this.show(this.t)}`, '', 'ORA-00950');
    }
    if (this.eat('TRUNCATE')) { this.expect('TABLE'); return done({ k: 'truncate' as const, name: this.ident('表名').text }); }
    if (this.eat('ANALYZE')) {
      this.eat('TABLE');
      const table = this.t.type === 'ident' && !this.is('COMPUTE', 'FOR') ? this.ident('表名').text : undefined;
      if (this.eat('COMPUTE')) this.expect('STATISTICS');
      let histogram = false;
      if (this.eat('FOR')) {
        this.expect('ALL'); this.expect('COLUMNS');
        if (this.eat('SIZE')) this.int('桶数');
        histogram = true;
      }
      return done({ k: 'analyze' as const, table, histogram });
    }
    if (this.eat('ALTER')) {
      if (this.is('TABLE')) this.fail('暂不支持 ALTER TABLE', '想改表结构，可以用 CREATE TABLE 新表 AS SELECT … FROM 旧表 重建一张。');
      this.expect('SYSTEM'); this.expect('FLUSH'); this.expect('BUFFER_CACHE');
      return done({ k: 'flush' as const });
    }
    if (this.is('COMMIT', 'ROLLBACK', 'SAVEPOINT', 'SET')) this.fail(`解剖台里每条语句执行完就自动提交，用不到 ${t.text}`, '想看事务、锁和隔离级别，请去「事务实验室」。', '');
    const verbs = ['SELECT', 'WITH', 'INSERT', 'CREATE', 'DROP', 'DELETE', 'UPDATE', 'MERGE', 'TRUNCATE', 'ANALYZE', 'EXPLAIN'];
    const s = t.type === 'ident' ? suggest(t.text, verbs) : undefined;
    this.fail(`不认识的语句开头${this.show(t)}`, s ? `你是不是想写 ${s}？` : `语句要以 ${verbs.join('、')} 之一开头。`, 'ORA-00900');
  }

  /** 可以带 WITH 的查询。 */
  private query(): SelectStmt {
    if (!this.is('WITH')) return this.compound();
    const pos = this.t.pos;
    this.i++;
    const ctes: NonNullable<SelectStmt['ctes']> = [];
    do {
      const n = this.ident('WITH 子查询的名字');
      if (n.text === 'RECURSIVE' && this.t.type === 'ident') this.fail('Oracle 的递归 WITH 不写 RECURSIVE', '直接删掉这个词；引用了自己的 WITH 子查询就是递归的。', 'ORA-00905', n);
      if (ctes.some((c) => c.name === n.text)) this.fail(`WITH 里的名字 ${n.raw} 重复`, '', 'ORA-32039', n);
      let cols: string[] | undefined;
      if (this.eat('(')) { cols = []; do cols.push(this.ident('列名').text); while (this.eat(',')); this.expect(')'); }
      this.expect('AS');
      this.expect('(');
      const q = this.query();
      this.expect(')');
      if (this.is('SEARCH', 'CYCLE')) this.fail(`暂不支持 ${this.t.text} 子句`, '可以自己拼一列路径，再用 ORDER BY 排出深度优先的次序。');
      ctes.push({ name: n.text, cols, q });
    } while (this.eat(','));
    if (!this.is('SELECT', '(')) this.fail(`WITH 子句之后应为 SELECT，却遇到${this.show(this.t)}`, '多个 WITH 子查询之间用逗号分隔，最后一个后面不要加逗号。', 'ORA-00928');
    const body = this.compound();
    // WITH 后面整个是一对括号，括号里又带着自己的 WITH：两层都要保留，内层同名的优先
    return { ...body, ctes: [...ctes, ...(body.ctes ?? [])], pos };
  }

  /** 用 UNION、INTERSECT、MINUS 连起来的若干查询。它们优先级相同，从左到右结合，与 Oracle 一致。 */
  private compound(): SelectStmt {
    const pos = this.t.pos;
    let paren = this.is('(');
    let q = this.operand();
    for (;;) {
      const t = this.t;
      if (!this.is('UNION', 'INTERSECT', 'MINUS', 'EXCEPT')) break;
      this.i++;
      const all = this.eat('ALL');
      if (all && t.text !== 'UNION') this.fail(`暂不支持 ${t.text} ALL`, `去掉 ALL。${t.text} 的结果总是去重的。`, 'ORA-00933', this.prev);
      if (this.eat('DISTINCT')) { /* UNION DISTINCT 就是 UNION */ }
      if (!this.is('SELECT', '(')) this.fail(`${t.text}${all ? ' ALL' : ''} 后面应为 SELECT，却遇到${this.show(this.t)}`, '集合运算的两边都是完整的查询。', 'ORA-00928');
      const op: SetOpName = t.text === 'EXCEPT' ? 'MINUS' : all ? 'UNION ALL' : (t.text as SetOpName);
      const r = this.operand();
      q = { k: 'select', set: { op, l: q, r, pos: t.pos, end: all ? t.end + 4 : t.end }, distinct: false, items: [], from: [], groupBy: [], orderBy: [], hints: [], pos, end: this.prev.end };
      paren = false;
    }
    const tail = this.tail();
    if (tail.orderBy.length || tail.limit !== undefined || tail.offset !== undefined) {
      if (paren) this.fail('ORDER BY 和行数限制要写在括号里面', '或者去掉这对括号。', 'ORA-00933', this.prev);
      q = { ...q, ...tail, end: this.prev.end };
      if (this.is('UNION', 'INTERSECT', 'MINUS', 'EXCEPT')) this.fail(`ORDER BY 和行数限制不能写在 ${this.t.text} 前面`, '它们作用于合并后的结果，写在最后一个查询后面即可；只想限制这一段，就用括号把它包起来。');
    }
    if (this.is('WHERE')) this.trailing();
    return q;
  }
  private operand(): SelectStmt {
    if (!this.is('(')) return this.select();
    const pos = this.t.pos;
    this.i++;
    if (!this.is('SELECT', 'WITH', '(')) this.fail(`括号里应当是一个查询，却遇到${this.show(this.t)}`, '', 'ORA-00928');
    const q = this.query();
    this.expect(')', '括号里的查询');
    return { ...q, pos, end: this.prev.end };
  }
  /** 括号里的子查询；左括号已经吃掉。 */
  private subquery(): { q: SelectStmt; text: string } {
    const from = this.t.pos;
    const q = this.query();
    if (!this.is(')')) this.expect(')', '子查询');
    this.i++;
    return { q, text: this.src.slice(from, q.end).replace(/\s+/g, ' ') };
  }

  private select(): SelectStmt {
    const pos = this.t.pos;
    this.expect('SELECT');
    const hints = this.hints();
    const distinct = this.eat('DISTINCT') || (this.eat('ALL'), false);
    const items: SelectItem[] = [];
    do {
      if (this.is('FROM')) this.fail('FROM 前面缺少列', items.length ? '最后一列后面多了一个逗号，删掉它。' : 'SELECT 后面要写列名，或者用 * 表示全部列。', 'ORA-00936');
      items.push(this.selectItem());
    } while (this.eat(','));
    if (this.t.type === 'str') this.fail('列别名不能用单引号', '去掉引号，或改成双引号。', 'ORA-00923');
    // 没有 FROM 等于 FROM dual（Oracle 23ai 起支持）
    const bare = this.atEnd() || this.is(';', ')', 'UNION', 'INTERSECT', 'MINUS', 'EXCEPT', 'ORDER', 'LIMIT', 'OFFSET', 'FETCH');
    const from: TableRef[] = [];
    if (bare) from.push({ name: 'DUAL', alias: 'DUAL', join: 'first', pos: this.prev.pos, end: this.prev.end });
    else { this.expect('FROM'); from.push(this.tableRef('first')); }
    while (!bare) {
      if (this.eat(',')) { from.push(this.tableRef('cross')); continue; }
      if (this.eat('CROSS')) { this.expect('JOIN'); from.push(this.tableRef('cross')); continue; }
      const natural = this.eat('NATURAL');
      let join: 'inner' | 'left' | 'right' | 'full' | undefined;
      if (this.eat('LEFT')) { this.eat('OUTER'); this.expect('JOIN', '左连接'); join = 'left'; }
      else if (this.eat('RIGHT')) { this.eat('OUTER'); this.expect('JOIN', '右连接'); join = 'right'; }
      else if (this.eat('FULL')) { this.eat('OUTER'); this.expect('JOIN', '全连接'); join = 'full'; }
      else if (this.eat('INNER')) { this.expect('JOIN', '内连接'); join = 'inner'; }
      else if (this.eat('JOIN')) join = 'inner';
      if (!join) { if (natural) this.expect('JOIN', 'NATURAL'); break; }
      const ref = this.tableRef(join);
      if (natural) {
        if (this.is('ON', 'USING')) this.fail(`NATURAL JOIN 不能再写 ${this.t.text}`, '它自动按两边所有同名的列连接。', 'ORA-00933');
        from.push({ ...ref, natural });
        continue;
      }
      if (this.eat('USING')) {
        this.expect('(', 'USING');
        ref.using = [];
        do { const c = this.ident('列名'); ref.using.push({ name: c.text, pos: c.pos, end: c.end }); } while (this.eat(','));
        this.expect(')', 'USING');
        from.push(ref);
        continue;
      }
      if (!this.is('ON')) this.fail(`JOIN ${ref.name} 缺少 ON 条件`, '写成 JOIN 表 别名 ON 左表.列 = 右表.列，两边列名相同时也可以写 USING (列)；想要笛卡尔积请用 CROSS JOIN。', 'ORA-00905');
      this.i++;
      ref.on = this.expr();
      from.push(ref);
    }
    const where = this.eat('WHERE') ? this.expr() : undefined;
    const hier = this.hier();
    if (hier && this.is('WHERE')) this.fail('WHERE 要写在 START WITH 和 CONNECT BY 前面', '不过它是在整棵树展开之后才过滤的：被滤掉的节点，下级仍然会出现。');
    let groupBy: Expr[] = [], gsets: SelectStmt['gsets'];
    if (this.eat('GROUP')) { this.expect('BY'); ({ groupBy, gsets } = this.groupBy()); }
    const having = this.eat('HAVING') ? this.expr() : undefined;
    if (having && this.is('GROUP')) this.fail('GROUP BY 要写在 HAVING 前面', '先分组，再用 HAVING 过滤分组。');
    if (this.is('ORDER') && this.peek().text === 'SIBLINGS') {
      if (!hier) this.fail('ORDER SIBLINGS BY 只能用在层次查询里', '普通查询用 ORDER BY。', 'ORA-30929');
      this.i += 2;
      hier.siblings = this.sortKeys();
    }
    return { k: 'select', distinct, items, from, where, hier, groupBy, gsets, having, orderBy: [], hints, pos, end: this.prev.end };
  }
  /** GROUP BY 后面的列表。普通列表直接返回；用到 ROLLUP 之类时，展开成一组组下标。 */
  private groupBy(): Pick<SelectStmt, 'groupBy' | 'gsets'> {
    const list: Expr[] = [], kinds: string[] = [];
    const one = () => { list.push(this.expr()); return list.length - 1; };
    /** (a, b)、() 或单个表达式。括号也可能只是表达式的一部分，例如 (a + b) * 2 */
    const group = (): number[] => {
      const back = this.i, n = list.length;
      if (this.eat('(')) {
        if (this.eat(')')) return [];
        const g: number[] = [];
        do g.push(one()); while (this.eat(','));
        if (this.eat(')') && (this.atEnd() || this.is(',', ')', ';', 'HAVING', 'ORDER', 'UNION', 'INTERSECT', 'MINUS', 'EXCEPT', 'FETCH', 'OFFSET', 'LIMIT'))) return g;
        this.i = back; list.length = n;
      }
      return [one()];
    };
    const element = (): number[][] => {
      const k = this.t.text;
      if (this.is('ROLLUP', 'CUBE') && this.peek().text === '(') {
        this.i += 2;
        kinds.push(k);
        const gs: number[][] = [];
        do gs.push(group()); while (this.eat(','));
        this.expect(')', k);
        if (k === 'ROLLUP') return [...gs.map((_, i) => gs.slice(0, gs.length - i).flat()), []];
        if (gs.length > 6) this.fail('CUBE 最多 6 组列', `${gs.length} 组列会展开成 ${2 ** gs.length} 种分组。`, 'ORA-30490', this.prev);
        return Array.from({ length: 2 ** gs.length }, (_, m) => gs.filter((_, i) => !(m & (1 << (gs.length - 1 - i)))).flat());
      }
      if (this.is('GROUPING') && this.peek().text === 'SETS') {
        this.i += 2;
        kinds.push('GROUPING SETS');
        this.expect('(', 'GROUPING SETS');
        const all: number[][] = [];
        do all.push(...element()); while (this.eat(','));
        this.expect(')', 'GROUPING SETS');
        return all;
      }
      return [group()];
    };
    let sets: number[][] = [[]];
    do { const e = element(); sets = sets.flatMap((a) => e.map((b) => [...a, ...b])); } while (this.eat(','));
    if (sets.length > 64) this.fail(`这些分组方式组合起来有 ${sets.length} 种，最多支持 64 种`, '', 'ORA-32036', this.prev);
    return { groupBy: list, gsets: kinds.length || !list.length ? { kind: [...new Set(kinds)].join(' ') || '()', sets } : undefined };
  }
  /** START WITH … CONNECT BY …，两者次序随意。 */
  private hier(): Hier | undefined {
    const pos = this.t.pos;
    let start: Expr | undefined, connect: Expr | undefined, nocycle = false;
    for (;;) {
      if (!start && this.is('START') && this.peek().text === 'WITH') { this.i += 2; start = this.expr(); }
      else if (!connect && this.is('CONNECT') && this.peek().text === 'BY') { this.i += 2; nocycle = this.eat('NOCYCLE'); connect = this.expr(); }
      else break;
    }
    if (!start && !connect) return undefined;
    if (!connect) this.fail('START WITH 之后还缺 CONNECT BY', '写法：START WITH 根的条件 CONNECT BY PRIOR 上级的列 = 下级的列。', 'ORA-01788');
    return { start, connect, nocycle, siblings: [], pos, end: this.prev.end };
  }
  /** 查询的收尾部分：ORDER BY 与行数限制。 */
  private tail(): Pick<SelectStmt, 'orderBy' | 'limit' | 'offset' | 'ties'> {
    const orderBy = this.is('ORDER') ? this.orderList() : [];
    let limit: number | undefined;
    let offset: number | undefined;
    let ties: boolean | undefined;
    if (this.eat('LIMIT')) {
      limit = this.int('LIMIT 行数');
      if (this.eat('OFFSET')) offset = this.int('OFFSET 行数');
    } else {
      if (this.eat('OFFSET')) { offset = this.int('OFFSET 行数'); if (!this.eat('ROWS')) this.expect('ROW'); }
      if (this.eat('FETCH')) {
        if (!this.eat('FIRST')) this.expect('NEXT');
        limit = this.is('ROW', 'ROWS') ? 1 : this.int('FETCH 行数');
        if (this.is('PERCENT')) this.fail('暂不支持按百分比取行', '先用 COUNT(*) 算出行数，或用 NTILE 分桶。');
        if (!this.eat('ROWS')) this.expect('ROW');
        if (this.eat('WITH')) { this.expect('TIES'); ties = true; } else this.expect('ONLY');
      }
    }
    return { orderBy, limit, offset, ties };
  }

  private orderList(): OrderItem[] {
    this.expect('ORDER');
    return this.sortKeys();
  }
  private sortKeys(): OrderItem[] {
    this.expect('BY');
    const out: OrderItem[] = [];
    do {
      const e = this.expr();
      const desc = this.eat('DESC') || (this.eat('ASC'), false);
      let nullsFirst: boolean | undefined;
      if (this.eat('NULLS')) {
        if (this.eat('FIRST')) nullsFirst = true;
        else { this.expect('LAST'); nullsFirst = false; }
      }
      out.push({ e, desc, nullsFirst });
    } while (this.eat(','));
    return out;
  }

  private selectItem(): SelectItem {
    const t = this.t;
    if (this.eat('*')) return { e: { k: 'star', pos: t.pos, end: t.end } };
    if (t.type === 'ident' && this.peek().text === '.' && this.peek(2).text === '*' && this.peek(2).type === 'op') {
      this.i += 3;
      return { e: { k: 'star', table: t.text, pos: t.pos, end: this.prev.end } };
    }
    const e = this.expr();
    let alias: string | undefined;
    if (this.eat('AS')) alias = this.ident('列别名').text;
    else if (this.t.type === 'ident') {
      // 「SELECT a FORM t」：把 FORM 误当别名会让后面的报错莫名其妙，提前拦截
      if (this.t.raw[0] !== '"' && suggest(this.t.text, ['FROM']) && this.peek().type === 'ident') this.expect('FROM');
      alias = this.ident('列别名').text;
    }
    return { e, alias };
  }

  private tableRef(join: TableRef['join']): TableRef {
    const start = this.t;
    let sub: SelectStmt | undefined;
    let t: Token;
    if (this.eat('(')) {
      if (!this.is('SELECT', 'WITH')) this.fail('括号里应当是一个 SELECT', '暂不支持用括号改变连接顺序。');
      sub = this.subquery().q;
      t = { ...start, text: `VW_${start.pos}`, end: this.prev.end };
    } else t = this.ident('表名');
    let alias = t.text;
    if (this.is('AS')) this.fail('表别名前不能写 AS', '在 Oracle 里直接写「表名 别名」即可。', 'ORA-00933');
    const next = this.peek().text;
    const clause = this.is('FETCH', 'NULLS') || (this.is('START') && next === 'WITH') || (this.is('CONNECT') && next === 'BY') || (this.is('USING') && (next === '(' || this.peek().type === 'ident')) || (this.is('NATURAL') && ['JOIN', 'INNER', 'LEFT', 'RIGHT', 'FULL'].includes(next));
    if (this.t.type === 'ident' && !clause) {
      const near = this.t.raw[0] !== '"' && suggest(this.t.text, ['WHERE', 'GROUP', 'ORDER', 'HAVING', 'INNER', 'JOIN']);
      // 「FROM emp WHER sal > 1」：WHER 后面还跟着东西，多半是关键字拼错
      if (near && this.t.text.length > 3 && !['eof', 'kw', 'op'].includes(this.peek().type)) this.fail(`看不懂${this.show(this.t)}`, `你是不是想写 ${near}？`);
      const setOp = this.t.raw[0] !== '"' && ['SELECT', 'ALL'].includes(this.peek().text) && suggest(this.t.text, ['UNION', 'INTERSECT', 'MINUS', 'EXCEPT']);
      if (setOp) this.fail(`看不懂${this.show(this.t)}`, `你是不是想写 ${setOp}？`);
      if (near && near !== 'JOIN' && this.peek().text === 'BY') this.fail(`看不懂${this.show(this.t)}`, `你是不是想写 ${near}？`);
      alias = this.ident('表别名').text;
    }
    return { name: t.text, alias, join, sub, pos: t.pos, end: t.end };
  }

  private insert() {
    this.expect('INTO');
    const t = this.ident('表名');
    let cols: { name: string; pos: number; end: number }[] | undefined;
    if (this.eat('(')) {
      cols = [];
      do { const c = this.ident('列名'); cols.push({ name: c.text, pos: c.pos, end: c.end }); } while (this.eat(','));
      this.expect(')');
    }
    if (this.is('SELECT', 'WITH', '(')) return { k: 'insert' as const, table: t.text, tpos: t.pos, cols, rows: [], q: this.query() };
    this.expect('VALUES');
    const rows: Expr[][] = [];
    do {
      this.expect('(');
      rows.push(this.values());
    } while (this.eat(','));
    return { k: 'insert' as const, table: t.text, tpos: t.pos, cols, rows };
  }
  /** VALUES 括号里的值，左括号已经吃掉。 */
  private values(): Expr[] {
    const r: Expr[] = [];
    do r.push(this.orDefault()); while (this.eat(','));
    this.expect(')');
    return r;
  }
  /** 赋值的右边：表达式，或者单独一个 DEFAULT。 */
  private orDefault(): Expr {
    const t = this.t;
    if (!this.is('DEFAULT') || ['(', '.'].includes(this.peek().text)) return this.expr();
    this.i++;
    return { k: 'lit', v: null, dflt: true, pos: t.pos, end: t.end };
  }
  /** SET a = 1, (b, c) = (SELECT …)。 */
  private sets(): SetItem[] {
    const out: SetItem[] = [];
    const name = () => {
      let c = this.ident('列名');
      if (this.eat('.')) c = this.ident('列名'); // 允许带上表别名：SET d.loc = …
      return { col: c.text, pos: c.pos, end: c.end };
    };
    do {
      if (!this.eat('(')) { const c = name(); this.expect('='); out.push({ ...c, e: this.orDefault() }); continue; }
      const cs = [];
      do cs.push(name()); while (this.eat(','));
      this.expect(')'); this.expect('=');
      const t = this.t;
      this.expect('(');
      if (!this.is('SELECT', 'WITH')) this.fail('多列一起赋值时，右边必须是子查询', '例如 SET (sal, comm) = (SELECT …)；不是子查询就分开写。', 'ORA-01767');
      const { q, text } = this.subquery();
      // 每一列各放一份同样的子查询，各取其中一列。不能把 SELECT 列表拆开：SELECT MAX(x), 1 拆成 SELECT 1 就不再是一行了
      cs.forEach((c, i) => out.push({ ...c, e: { k: 'sub', kind: 'scalar', not: false, pick: { at: i, of: cs.length }, q, text: `${text} 的第 ${i + 1} 列`, pos: t.pos, end: this.prev.end } }));
    } while (this.eat(','));
    return out;
  }

  private merge(): Omit<Extract<Stmt, { k: 'merge' }>, 'pos' | 'end'> {
    const hints = this.hints();
    this.expect('INTO', 'MERGE');
    const into = this.tableRef('first');
    if (into.sub) this.fail('MERGE INTO 后面要写表名', '', 'ORA-00903', this.prev);
    this.expect('USING', 'MERGE');
    const using = this.tableRef('first');
    this.expect('ON', 'MERGE');
    const on = this.expr();
    let matched: Extract<Stmt, { k: 'merge' }>['matched'], missing: Extract<Stmt, { k: 'merge' }>['missing'];
    const where = () => (this.eat('WHERE') ? this.expr() : undefined);
    while (this.eat('WHEN')) {
      const w = this.prev, not = this.eat('NOT');
      this.expect('MATCHED', 'WHEN'); this.expect('THEN', 'WHEN MATCHED');
      if (not ? missing : matched) this.fail(`WHEN ${not ? 'NOT ' : ''}MATCHED 只能写一次`, '', 'ORA-00933', w);
      if (not) {
        const pos = this.t.pos;
        this.expect('INSERT', 'WHEN NOT MATCHED THEN');
        let cols: { name: string; pos: number; end: number }[] | undefined;
        if (this.eat('(')) {
          cols = [];
          do { let c = this.ident('列名'); if (this.eat('.')) c = this.ident('列名'); cols.push({ name: c.text, pos: c.pos, end: c.end }); } while (this.eat(','));
          this.expect(')');
        }
        this.expect('VALUES', 'INSERT'); this.expect('(');
        const vals = this.values();
        missing = { cols, vals, pos, end: this.prev.end, where: where() };
      } else {
        if (this.is('DELETE')) this.fail('WHEN MATCHED THEN 后面要先写 UPDATE', 'Oracle 的写法是 UPDATE SET … DELETE WHERE 条件：先更新，再删掉满足条件的行。', 'ORA-00905');
        this.expect('UPDATE', 'WHEN MATCHED THEN'); this.expect('SET');
        matched = { sets: this.sets(), where: where() };
        if (this.eat('DELETE')) { this.expect('WHERE', 'DELETE'); matched.del = this.expr(); }
      }
    }
    if (!matched && !missing) this.fail('MERGE 至少要有一个 WHEN 分支', '写法：WHEN MATCHED THEN UPDATE SET …，或 WHEN NOT MATCHED THEN INSERT (…) VALUES (…)。', 'ORA-00905');
    return { k: 'merge', into, using, on, hints, matched, missing };
  }

  private createTable() {
    const name = this.ident('表名').text;
    const checks: { name?: string; e: Expr }[] = [];
    // CREATE TABLE t [(列名, …)] AS SELECT …
    let list: { name: string; pos: number; end: number }[] | undefined;
    if (this.is('(') && [',', ')'].includes(this.peek(2).text)) {
      this.i++;
      list = [];
      do { const c = this.ident('列名'); list.push({ name: c.text, pos: c.pos, end: c.end }); } while (this.eat(','));
      this.expect(')');
      if (!this.is('AS')) this.fail('列缺少数据类型', '例如 id NUMBER, name VARCHAR2(20)；如果要从查询建表，后面接 AS SELECT …。', 'ORA-02263', this.prev);
    }
    if (this.eat('AS')) return { k: 'createTable' as const, name, cols: [], uniques: [], checks, as: this.query(), names: list };
    this.expect('(');
    const cols: Column[] = [];
    let pk: string[] | undefined;
    const uniques: string[][] = [];
    const names = () => {
      const l: string[] = [];
      this.expect('(');
      do {
        const c = this.ident('列名');
        if (!cols.some((x) => x.name === c.text)) this.fail(`约束引用了不存在的列 ${c.raw}`, '', 'ORA-00904', c);
        l.push(c.text);
      } while (this.eat(','));
      this.expect(')');
      return l;
    };
    do {
      let cname = this.eat('CONSTRAINT') ? this.ident('约束名').text : undefined;
      if (this.is('FOREIGN')) this.fail('暂不支持外键', '去掉这一行即可建表。', '');
      if (this.is('CHECK') && this.peek().text === '(') { checks.push({ name: cname, e: this.check() }); continue; }
      if (this.is('PRIMARY')) {
        if (pk) this.fail('一张表只能有一个主键', '', 'ORA-02260');
        this.i++; this.expect('KEY'); pk = names(); continue;
      }
      if (this.eat('UNIQUE')) { uniques.push(names()); continue; }
      const c = this.ident('列名');
      if (cols.some((x) => x.name === c.text)) this.fail(`列 ${c.raw} 重复定义`, '', 'ORA-00957', c);
      const col: Column = { name: c.text, ...this.colType(), notNull: false };
      for (;;) {
        if (this.eat('CONSTRAINT')) { cname = this.ident('约束名').text; continue; }
        if (this.eat('NOT')) { this.expect('NULL'); col.notNull = true; }
        else if (this.eat('DEFAULT')) col.def = this.add();
        else if (this.is('CHECK')) { checks.push({ name: cname, e: this.check() }); cname = undefined; }
        else if (this.is('REFERENCES')) this.fail('暂不支持外键', '去掉 REFERENCES … 即可建表。', '');
        else if (this.eat('NULL')) continue;
        else if (this.is('PRIMARY')) {
          if (pk) this.fail('一张表只能有一个主键', '', 'ORA-02260');
          this.i++; this.expect('KEY'); pk = [c.text];
        } else if (this.eat('UNIQUE')) uniques.push([c.text]);
        else break;
      }
      cols.push(col);
    } while (this.eat(','));
    this.expect(')', '建表语句');
    if (!cols.length) this.fail('建表至少需要一列', '', 'ORA-00904', this.prev);
    for (const p of pk ?? []) cols.find((c) => c.name === p)!.notNull = true;
    return { k: 'createTable' as const, name, cols, pk, uniques, checks };
  }
  private check(): Expr {
    this.i++;
    this.expect('(', 'CHECK');
    const e = this.expr();
    this.expect(')', 'CHECK');
    return e;
  }

  private colType(): TypeSpec {
    const t = this.ident('数据类型');
    const map: Record<string, [ColType, number]> = {
      NUMBER: ['NUMBER', 6], INT: ['NUMBER', 6], INTEGER: ['NUMBER', 6], DECIMAL: ['NUMBER', 6], FLOAT: ['NUMBER', 6],
      VARCHAR2: ['VARCHAR2', 100], VARCHAR: ['VARCHAR2', 100], CHAR: ['VARCHAR2', 1], NVARCHAR2: ['VARCHAR2', 100], TEXT: ['VARCHAR2', 4000], DATE: ['DATE', 7],
    };
    const m = map[t.text];
    if (!m) {
      const s = suggest(t.text, Object.keys(map));
      this.fail(`不支持的数据类型 ${t.raw}`, s ? `你是不是想写 ${s}？` : '目前支持 NUMBER、VARCHAR2(n)、DATE。', 'ORA-00902', t);
    }
    let size = m[1];
    let prec: number | undefined, scale: number | undefined = t.text === 'INT' || t.text === 'INTEGER' ? 0 : undefined;
    if (this.eat('(')) {
      const n = this.int('长度');
      if (m[0] === 'VARCHAR2') { size = n; if (!this.eat('CHAR')) this.eat('BYTE'); }
      else if (m[0] === 'NUMBER' && t.text !== 'FLOAT') {
        if (n < 1 || n > 38) this.fail('NUMBER 的精度要在 1 到 38 之间', '', 'ORA-01727', this.prev);
        prec = n;
        scale = 0;
      }
      if (this.eat(',')) scale = this.int('小数位');
      this.expect(')');
    }
    return { type: m[0], size, prec, scale };
  }

  private createIndex(unique: boolean) {
    const name = this.ident('索引名').text;
    this.expect('ON');
    const t = this.ident('表名');
    this.expect('(');
    const cols: { name: string; e?: Expr; pos: number; end: number }[] = [];
    do {
      const e = this.add();
      cols.push({ name: e.k === 'col' ? e.name : exprText(e), e: e.k === 'col' ? undefined : e, pos: e.pos, end: e.end });
      if (this.is('DESC')) this.fail('暂不支持降序索引', '去掉 DESC。叶子链表是双向的，普通索引也能反向扫描。');
      this.eat('ASC');
    } while (this.eat(','));
    this.expect(')');
    let fanout: number | undefined;
    if (this.eat('FANOUT')) {
      const ft = this.t;
      fanout = this.int('FANOUT 键数');
      if (fanout < 3 || fanout > 200) this.fail('FANOUT 要在 3 到 200 之间', 'FANOUT 是解剖室的扩展语法：每个节点最多放几个键。', '', ft);
    }
    return { k: 'createIndex' as const, name, table: t.text, tpos: t.pos, cols, unique, fanout };
  }

  // ---------- 表达式：优先级从低到高 ----------
  expr(): Expr { return this.or(); }
  private bin(op: string, l: Expr, r: Expr): Expr { return { k: 'bin', op, l, r, pos: l.pos, end: r.end }; }
  private or(): Expr { let l = this.and(); while (this.eat('OR')) l = this.bin('OR', l, this.and()); return l; }
  private and(): Expr { let l = this.not(); while (this.eat('AND')) l = this.bin('AND', l, this.not()); return l; }
  private not(): Expr {
    const p = this.t.pos;
    if (this.is('NOT') && this.peek().text === 'EXISTS') { this.i++; return { ...(this.primary() as Expr & { k: 'sub' }), not: true, pos: p }; }
    if (this.eat('NOT')) { const e = this.not(); return { k: 'un', op: 'NOT', e, pos: p, end: e.end }; }
    return this.cmp();
  }
  /** 眼前的括号是不是 (a, b) IN 这种多列写法：括号里有逗号，后面跟着 IN。 */
  private tupleAhead(): boolean {
    if (!this.is('(') || ['SELECT', 'WITH'].includes(this.peek().text)) return false;
    for (let j = this.i, d = 0, comma = false; j < this.toks.length; j++) {
      const { type, text } = this.toks[j];
      if (type !== 'op') continue;
      if (text === '(') d++;
      else if (text === ',' && d === 1) comma = true;
      else if (text === ')' && --d === 0) return comma && (this.toks[j + 1].text === 'IN' || (this.toks[j + 1].text === 'NOT' && this.toks[j + 2]?.text === 'IN'));
    }
    return false;
  }
  private tuple(): Expr[] {
    this.expect('(');
    const xs: Expr[] = [];
    do xs.push(this.add()); while (this.eat(','));
    this.expect(')');
    return xs;
  }
  private tupleIn(): Expr {
    const pos = this.t.pos, xs = this.tuple(), not = this.eat('NOT');
    this.expect('IN'); this.expect('(');
    if (this.is('SELECT', 'WITH')) { const s = this.subquery(); return { k: 'sub', kind: 'in', xs, not, ...s, pos, end: this.prev.end }; }
    // 列表形式就是一串 (a = 1 AND b = 2) OR …，三值逻辑也完全一致
    let any: Expr | undefined;
    do {
      const at = this.t, ys = this.tuple();
      if (ys.length !== xs.length) this.fail(`左边有 ${xs.length} 列，这一组却有 ${ys.length} 个值`, '', ys.length < xs.length ? 'ORA-00947' : 'ORA-00913', at);
      const all = xs.map((x, i) => this.bin('=', x, ys[i])).reduce((a, b) => this.bin('AND', a, b));
      any = any ? this.bin('OR', any, all) : all;
    } while (this.eat(','));
    this.expect(')');
    const end = this.prev.end;
    return not ? { k: 'un', op: 'NOT', e: any, pos, end } : { ...any, pos, end };
  }
  /** x > ANY (…)、x <> ALL (…)：左边和比较符已经读完。 */
  private quantified(l: Expr, op: string): Expr {
    const any = this.t.text !== 'ALL';
    this.i += 2;
    if (this.is('SELECT', 'WITH')) {
      const s = this.subquery(), at = { pos: l.pos, end: this.prev.end };
      if (any ? op === '=' : op === '<>') return { k: 'sub', kind: 'in', x: l, not: !any, ...s, ...at };
      return { k: 'sub', kind: any ? 'any' : 'all', op, x: l, not: false, ...s, ...at };
    }
    let e: Expr | undefined;
    do { const c = this.bin(op, l, this.add()); e = e ? this.bin(any ? 'OR' : 'AND', e, c) : c; } while (this.eat(','));
    this.expect(')', any ? 'ANY' : 'ALL');
    return { ...e, pos: l.pos, end: this.prev.end };
  }
  private cmp(): Expr {
    if (this.tupleAhead()) return this.tupleIn();
    const l = this.add();
    for (const op of ['<=', '>=', '<>', '=', '<', '>'])
      if (this.eat(op)) {
        if (this.is('NULL')) this.fail(`不能用 ${op} 和 NULL 比较`, `结果永远是“未知”，查不到任何行。请改用 IS ${op === '<>' ? 'NOT ' : ''}NULL。`, '');
        if (this.is('ANY', 'SOME', 'ALL') && this.peek().text === '(') return this.quantified(l, op);
        return this.bin(op, l, this.add());
      }
    if (this.is('=', '>', '<')) this.fail(`多余的比较符${this.show(this.t)}`);
    if (this.eat('IS')) {
      const not = this.eat('NOT');
      this.expect('NULL');
      return { k: 'isnull', e: l, not, pos: l.pos, end: this.prev.end };
    }
    const not = this.is('NOT') && ['IN', 'LIKE', 'BETWEEN'].includes(this.peek().text) ? (this.i++, true) : false;
    if (this.eat('IN')) {
      this.expect('(');
      if (this.is('SELECT', 'WITH')) { const s = this.subquery(); return { k: 'sub', kind: 'in', x: l, not, ...s, pos: l.pos, end: this.prev.end }; }
      const list: Expr[] = [];
      do list.push(this.add()); while (this.eat(','));
      this.expect(')');
      return { k: 'in', e: l, list, not, pos: l.pos, end: this.prev.end };
    }
    if (this.eat('BETWEEN')) {
      const lo = this.add();
      this.expect('AND', 'BETWEEN 的写法是 BETWEEN 下界 AND 上界');
      const hi = this.add();
      return { k: 'between', e: l, lo, hi, not, pos: l.pos, end: hi.end };
    }
    if (this.eat('LIKE')) {
      const pat = this.add();
      if (!this.eat('ESCAPE')) return { k: 'like', e: l, pat, not, pos: l.pos, end: pat.end };
      const t = this.t;
      if (t.type !== 'str' || [...t.text].length !== 1) this.fail('ESCAPE 后面要跟单个字符', "例如 LIKE '50\\%%' ESCAPE '\\'，表示以 50% 开头。", 'ORA-01425');
      this.i++;
      return { k: 'like', e: l, pat, not, esc: t.text, pos: l.pos, end: t.end };
    }
    return l;
  }
  private add(): Expr {
    let l = this.mul();
    for (;;) {
      const op = ['+', '-', '||'].find((o) => this.is(o));
      if (!op) return l;
      this.i++;
      l = this.bin(op, l, this.mul());
    }
  }
  private mul(): Expr {
    let l = this.unary();
    for (;;) {
      const op = ['*', '/'].find((o) => this.is(o));
      if (!op) return l;
      this.i++;
      l = this.bin(op, l, this.unary());
    }
  }
  private unary(): Expr {
    const p = this.t.pos;
    if (this.eat('-')) {
      const e = this.unary();
      if (e.k === 'lit' && typeof e.v === 'number') return { ...e, v: -e.v, pos: p };
      return { k: 'un', op: '-', e, pos: p, end: e.end };
    }
    if (this.eat('+')) return this.unary();
    // PRIOR 不是保留字，后面紧跟着列或括号时才当运算符看
    if (this.is('PRIOR', 'CONNECT_BY_ROOT') && (this.peek().type === 'ident' || (this.is('PRIOR') && this.peek().text === '('))) {
      const root = this.t.text === 'CONNECT_BY_ROOT';
      this.i++;
      const e = this.unary();
      return root ? { k: 'fn', name: 'CONNECT_BY_ROOT', args: [e], pos: p, end: e.end } : { k: 'un', op: 'PRIOR', e, pos: p, end: e.end };
    }
    return this.primary();
  }

  private primary(): Expr {
    const t = this.t;
    const at = { pos: t.pos, end: t.end };
    if (t.type === 'num') { this.i++; return { k: 'lit', v: Number(t.text), ...at }; }
    // 空串即 NULL，与 Oracle 相同
    if (t.type === 'str') { this.i++; return { k: 'lit', v: t.text === '' ? null : t.text, ...at }; }
    if (this.eat('NULL')) return { k: 'lit', v: null, ...at };
    if (this.eat('(')) {
      if (this.is('SELECT', 'WITH')) return { k: 'sub', kind: 'scalar', not: false, ...this.subquery(), pos: t.pos, end: this.prev.end };
      const e = this.expr();
      this.expect(')');
      return { ...e, pos: t.pos, end: this.prev.end };
    }
    if (this.eat('EXISTS')) {
      this.expect('(');
      if (!this.is('SELECT', 'WITH')) this.fail('EXISTS 后面要跟一个子查询', '写法：EXISTS (SELECT 1 FROM 表 WHERE …)。', 'ORA-00936');
      return { k: 'sub', kind: 'exists', not: false, ...this.subquery(), pos: t.pos, end: this.prev.end };
    }
    if (this.eat('CASE')) {
      const operand = this.is('WHEN') ? undefined : this.expr();
      const whens: { c: Expr; v: Expr }[] = [];
      while (this.eat('WHEN')) {
        const c = this.expr();
        this.expect('THEN', 'CASE 表达式');
        whens.push({ c: operand ? this.bin('=', operand, c) : c, v: this.expr() });
      }
      if (!whens.length) this.fail('CASE 至少要有一个 WHEN', '写法：CASE WHEN 条件 THEN 值 ELSE 值 END。', 'ORA-00905');
      const els = this.eat('ELSE') ? this.expr() : undefined;
      this.expect('END', 'CASE 表达式');
      return { k: 'case', whens, els, pos: t.pos, end: this.prev.end };
    }
    if (t.type === 'ident') {
      this.i++;
      if (t.raw[0] !== '"') {
        if (t.text === 'DATE' && this.t.type === 'str') {
          const s = this.t;
          this.i++;
          if (!isDate(s.text)) this.fail(`“${s.text}”不是有效日期`, "日期要写成 DATE '2024-01-31' 的形式。", 'ORA-01861', s);
          return { k: 'lit', v: s.text, type: 'DATE', pos: t.pos, end: s.end };
        }
        if (this.is('(') && this.peek().text !== '+') return this.call(t);
      }
      if (this.eat('.')) {
        const c = this.ident('列名');
        return { k: 'col', table: t.text, name: c.text, plus: this.plus(), pos: t.pos, end: c.end };
      }
      return { k: 'col', name: t.text, plus: this.plus(), ...at };
    }
    if (t.type === 'eof') this.fail('语句不完整，后面还应该有一个表达式', '补上列名、数字或字符串。', 'ORA-00936');
    if (RESERVED.has(t.text)) this.fail(`此处应为表达式，却遇到 ${t.text}`, this.prev.text === ',' ? '前面多了一个逗号。' : '前面可能漏写了列名或值。', 'ORA-00936');
    this.fail(`此处应为表达式，却遇到${this.show(t)}`, '', 'ORA-00936');
  }

  /** Oracle 旧式外连接记号：列名后面紧跟 (+)。 */
  private plus(): true | undefined {
    if (!this.is('(') || this.peek().text !== '+' || this.peek(2).text !== ')') return undefined;
    this.i += 3;
    return true;
  }

  private call(t: Token): Expr {
    let e = this.callBody(t);
    if (this.is('WITHIN') && e.k === 'fn') {
      if (e.name !== 'LISTAGG') this.fail(`${e.name} 后面不能跟 WITHIN GROUP`, '目前只有 LISTAGG 用得到它。', 'ORA-00923');
      this.i++;
      this.expect('GROUP', 'WITHIN');
      this.expect('(', 'WITHIN GROUP');
      e = { ...e, within: this.orderList() };
      this.expect(')', 'WITHIN GROUP');
      e.end = this.prev.end;
    }
    if (!this.is('OVER') || e.k !== 'fn') return e;
    this.i++;
    this.expect('(', 'OVER');
    const w: Window = { partition: [], order: [] };
    if (this.eat('PARTITION')) { this.expect('BY'); do w.partition.push(this.expr()); while (this.eat(',')); }
    if (this.is('ORDER')) w.order = this.orderList();
    if (this.is('RANGE')) this.fail('窗口范围目前只支持 ROWS', '写成 ROWS BETWEEN … AND …。');
    if (this.eat('ROWS')) {
      const edge = (): [FrameEdge, 1 | -1] => {
        if (this.eat('CURRENT')) { this.expect('ROW'); return [{ at: 'current' }, 1]; }
        const f: FrameEdge = this.eat('UNBOUNDED') ? { at: 'unbounded' } : { at: 'offset', n: this.int('窗口偏移') };
        if (this.eat('PRECEDING')) return [f, -1];
        this.expect('FOLLOWING');
        return [f, 1];
      };
      const between = this.eat('BETWEEN');
      const [lo, loDir] = edge();
      let hi: FrameEdge = { at: 'current' }, hiDir: 1 | -1 = 1;
      if (between) { this.expect('AND'); [hi, hiDir] = edge(); }
      w.frame = { lo, hi, loDir, hiDir };
    }
    this.expect(')', 'OVER 子句');
    return { ...e, over: w, end: this.prev.end };
  }

  private callBody(t: Token): Expr {
    this.expect('(');
    if (this.is('*')) {
      if (t.text !== 'COUNT') this.fail(`${t.text}(*) 不合法`, '只有 COUNT 可以写成 COUNT(*)。', 'ORA-00936');
      this.i++;
      this.expect(')');
      return { k: 'fn', name: 'COUNT', args: [], star: true, pos: t.pos, end: this.prev.end };
    }
    if (t.text === 'EXTRACT') {
      const part = this.ident('YEAR、MONTH 或 DAY');
      if (!['YEAR', 'MONTH', 'DAY'].includes(part.text)) this.fail('EXTRACT 只支持 YEAR、MONTH、DAY', '', 'ORA-00907', part);
      this.expect('FROM');
      const e = this.expr();
      this.expect(')');
      return { k: 'fn', name: 'EXTRACT', args: [{ k: 'lit', v: part.text, pos: part.pos, end: part.end }, e], pos: t.pos, end: this.prev.end };
    }
    if (t.text === 'CAST') {
      const e = this.expr();
      this.expect('AS', 'CAST');
      const cast = this.colType();
      this.expect(')', 'CAST');
      return { k: 'fn', name: 'CAST', args: [e], cast, pos: t.pos, end: this.prev.end };
    }
    const distinct = this.eat('DISTINCT') || (AGGS.has(t.text) && this.eat('ALL'), false);
    if (distinct && !AGGS.has(t.text)) this.fail(`${t.text} 里不能写 DISTINCT`, '', 'ORA-00936', this.prev);
    const args: Expr[] = [];
    if (!this.is(')')) do args.push(this.expr()); while (this.eat(','));
    this.expect(')', `函数 ${t.text}`);
    return { k: 'fn', name: t.text, args, distinct: distinct || undefined, pos: t.pos, end: this.prev.end };
  }
}

/** 解析整段脚本；抛出的 SqlError 已带行列。 */
export function parse(src: string): Stmt[] {
  try {
    return new Parser(src).parseScript();
  } catch (e) {
    if (e instanceof SqlError) e.locate(src);
    throw e;
  }
}
