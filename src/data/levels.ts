import { BufferPool, type Database, type RunResult } from '../engine';

/** 慢查询闯关：结果必须和原 SQL 一致，逻辑读必须压进预算。 */
export interface Level { id: string; title: string; story: string; sql: string; budget: number; maxIndex: number; hints: string[]; answer: string }

export const LEVELS: Level[] = [
  {
    id: 'fn', title: '月度报表', story: '统计 2024 年 6 月的订单数。ORDER_DATE 上明明有索引，却把整张表读了一遍。',
    sql: "SELECT COUNT(*) FROM orders\nWHERE  TO_CHAR(order_date, 'YYYY-MM') = '2024-06'", budget: 20, maxIndex: 0,
    hints: ['打开「优化器」面板，看看索引为什么没用上。', '让 order_date 单独站在比较符的一边。', '一个月就是一段连续的日期范围。'],
    answer: "SELECT COUNT(*) FROM orders\nWHERE  order_date >= DATE '2024-06-01'\nAND    order_date <  DATE '2024-07-01'",
  },
  {
    id: 'or', title: '三张订单', story: '客服要查三张订单，主键查询应该飞快，结果却是全表扫描。',
    sql: 'SELECT * FROM orders\nWHERE  order_id = 100 OR order_id = 2000 OR order_id = 2999', budget: 15, maxIndex: 0,
    hints: ['这个优化器不会拆开 OR。', '多个等值条件有一种更紧凑的写法。'],
    answer: 'SELECT * FROM orders WHERE order_id IN (100, 2000, 2999)',
  },
  {
    id: 'join', title: '来电弹屏', story: '客户打进电话，系统按手机号找出客户和他的全部订单。来电高峰时数据库吃不消。',
    sql: "SELECT c.name, o.order_id, o.amount\nFROM   customers c\nJOIN   orders o ON o.customer_id = c.customer_id\nWHERE  c.phone = '17735399734'", budget: 25, maxIndex: 2,
    hints: ['计划树上有两处全表扫描，分别缺什么索引？', '驱动表要能按手机号定位，被驱动表要能按连接列定位。', '最多可以建两个索引。'],
    answer: "CREATE INDEX idx_c_phone ON customers (phone);\nCREATE INDEX idx_o_cust ON orders (customer_id);\nSELECT c.name, o.order_id, o.amount\nFROM   customers c\nJOIN   orders o ON o.customer_id = c.customer_id\nWHERE  c.phone = '17735399734'",
  },
  {
    id: 'page', title: '翻页', story: '订单列表按时间倒序，用户翻到第 3 页。每翻一页都要把 3000 行排一遍序。',
    sql: 'SELECT order_id, order_date, amount FROM orders\nORDER  BY order_date DESC, order_id DESC\nOFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY', budget: 30, maxIndex: 1,
    hints: ['让索引的顺序和 ORDER BY 完全一致，就不用排序了。', '现有索引只有 ORDER_DATE 一列，缺少第二个排序列。'],
    answer: 'CREATE INDEX idx_o_page ON orders (order_date, order_id);\nSELECT order_id, order_date, amount FROM orders\nORDER  BY order_date DESC, order_id DESC\nOFFSET 20 ROWS FETCH NEXT 10 ROWS ONLY',
  },
  {
    id: 'anti', title: '沉睡客户', story: '找出从没下过单的客户。对每个客户都数一遍订单，读了五万多块。',
    sql: 'SELECT c.customer_id, c.name\nFROM   customers c\nWHERE  (SELECT COUNT(*) FROM orders o\n        WHERE o.customer_id = c.customer_id) = 0', budget: 160, maxIndex: 0,
    hints: ['其实不关心有几张订单，只关心有没有。', 'NOT EXISTS 可以被展开成反连接，两张表各读一遍就够。'],
    answer: 'SELECT c.customer_id, c.name\nFROM   customers c\nWHERE  NOT EXISTS (SELECT 1 FROM orders o\n                   WHERE o.customer_id = c.customer_id)',
  },
  {
    id: 'window', title: '部门状元', story: '找出每个部门工资最高的人。同一张表被反复扫描了好几遍。',
    sql: 'SELECT e.deptno, e.ename, e.sal\nFROM   emp e\nWHERE  e.sal = (SELECT MAX(x.sal) FROM emp x\n                WHERE x.deptno = e.deptno)', budget: 50, maxIndex: 0,
    hints: ['只扫描一遍表，能不能给每行标出它在部门里的名次？', '用 RANK() OVER (PARTITION BY … ORDER BY …)，外面再套一层过滤。', '行数多了一行？原 SQL 里 DEPTNO 为 NULL 的人不会出现。'],
    answer: 'SELECT deptno, ename, sal\nFROM  (SELECT deptno, ename, sal,\n              RANK() OVER (PARTITION BY deptno ORDER BY sal DESC) rk\n       FROM   emp\n       WHERE  deptno IS NOT NULL)\nWHERE  rk = 1',
  },
  {
    id: 'cover', title: '只差回表', story: '查某位客户已完成订单的金额，已经能走索引，但预算只有 4 次读取。',
    sql: "SELECT order_date, amount FROM orders\nWHERE  customer_id = 42 AND status = '已完成'\nORDER  BY order_date", budget: 4, maxIndex: 1,
    hints: ['一个普通的 CUSTOMER_ID 索引还不够，回表也要读块。', '如果需要的列都在索引里，就不必回表。', '列的次序：先放等值条件的列，再放排序的列，最后放只是要显示的列。'],
    answer: "CREATE INDEX idx_o_cover ON orders (customer_id, status, order_date, amount);\nSELECT order_date, amount FROM orders\nWHERE  customer_id = 42 AND status = '已完成'\nORDER  BY order_date",
  },
  {
    id: 'tail', title: '手机尾号', story: '快递柜只让客户输入手机号后四位。这条 SQL 写死在设备固件里，条件一个字都不能动。',
    sql: "SELECT customer_id, name FROM customers\nWHERE  SUBSTR(phone, -4) = '9734'", budget: 6, maxIndex: 1,
    hints: ['在 PHONE 上建普通索引有用吗？看看「优化器」的诊断。', '索引里能不能直接存后四位？', '函数索引的写法：CREATE INDEX 名字 ON 表 (表达式)，表达式要和条件里的一模一样。'],
    answer: "CREATE INDEX idx_c_tail ON customers (SUBSTR(phone, -4));\nSELECT customer_id, name FROM customers\nWHERE  SUBSTR(phone, -4) = '9734'",
  },
  {
    id: 'skew', title: '估错的行数', story: '退款中的订单只有寥寥几张。索引已经建好，优化器却以为会命中五分之一的表，不肯用它。不准加提示。',
    sql: "SELECT * FROM orders WHERE status = '退款中'", budget: 40, maxIndex: 1,
    hints: ['建好索引再看「优化器」面板：估算行数和实际差多少？', '默认假设每个状态的订单一样多。怎样让优化器知道数据是倾斜的？', '收集直方图：ANALYZE TABLE orders COMPUTE STATISTICS FOR ALL COLUMNS'],
    answer: "CREATE INDEX idx_o_status ON orders (status);\nANALYZE TABLE orders COMPUTE STATISTICS FOR ALL COLUMNS;\nSELECT * FROM orders WHERE status = '退款中'",
  },
];

/** 标准答案按关卡沙盒缓存：原 SQL 都很慢，不必每次判题都重跑 */
const truth = new WeakMap<Database, Map<string, { rows: string; n: number }>>();

export interface Verdict { ok: boolean; reads: number; text: string }
/** baseline 是开局时的索引名单，用来数新建了几个。 */
export function judge(l: Level, r: RunResult, db: Database, baseline: Set<string>): Verdict | null {
  if (r.stmt.k !== 'select') return null;
  const out = (ok: boolean, text: string): Verdict => ({ ok, reads: r.logical, text });
  const ordered = /ORDER\s+BY/i.test(l.sql);
  const norm = (x: RunResult) => { const s = x.rows.map((y) => JSON.stringify(y)); return (ordered ? s : s.sort()).join('\n'); };
  let cache = truth.get(db);
  if (!cache) truth.set(db, (cache = new Map()));
  let want = cache.get(l.id);
  if (!want) { const w = db.run(l.sql, { pool: new BufferPool(db.pool.capacity) }); cache.set(l.id, (want = { rows: norm(w), n: w.affected })); }
  if (want.rows !== norm(r)) return out(false, `结果和原来的不一样：应当返回 ${want.n} 行，现在是 ${r.affected} 行${want.n === r.affected ? '，内容或顺序不同' : ''}。`);
  const made = [...db.indexes.keys()].filter((n) => !baseline.has(n)).length;
  if (made > l.maxIndex) return out(false, l.maxIndex ? `新建了 ${made} 个索引，这一关最多 ${l.maxIndex} 个。先 DROP INDEX 去掉多余的。` : '这一关不允许新建索引，只能改写 SQL。先 DROP INDEX 去掉它。');
  if (l.id === 'skew' && r.tokens.some((t) => t.type === 'hint')) return out(false, '这一关不准使用提示。');
  if (r.logical > l.budget) return out(false, `结果正确，但用了 ${r.logical} 次逻辑读，预算是 ${l.budget} 次。`);
  return out(true, `过关！只用了 ${r.logical} 次逻辑读，预算 ${l.budget} 次。`);
}
