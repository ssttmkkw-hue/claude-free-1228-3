import type { Database, RunResult } from '../engine';
import { walkPlan } from '../engine';

export interface LabStep {
  text: string;
  sql?: string;
  /** 跑到「计划对比」页的两条 SQL */
  compare?: [string, string];
  /** 判断这一步是否完成；对比步骤点击即完成 */
  check?: (r: RunResult) => boolean;
  after: string;
  /** 建议打开的面板 */
  tab?: 'storage' | 'tree' | 'op' | 'opt' | 'syntax' | 'log';
}
export interface Lab { id: string; title: string; goal: string; setup?: string[]; steps: LabStep[] }

const has = (r: RunResult, label: string, obj?: string) => !!r.plan && [...walkPlan(r.plan)].some((n) => n.label.startsWith(label) && (!obj || n.obj === obj));
const has2 = (r: RunResult, name: string) => r.stmt.k === 'createIndex' && r.stmt.name === name;
const on = (r: RunResult, re: RegExp) => re.test(r.sql.replace(/\s+/g, ' '));

/** setup 里的 DROP 允许失败：对象不存在时忽略即可。 */
export function prepareLab(db: Database, lab: Lab) {
  for (const s of lab.setup ?? []) { try { db.run(s); } catch { /* 对象本来就不存在 */ } }
}

export const LABS: Lab[] = [
  {
    id: 'first', title: '一条 SELECT 的一生', goal: '认识解析、优化、执行三个阶段，分清逻辑读和物理读。', setup: ['alter system flush buffer_cache'],
    steps: [
      { text: '先让最普通的一条查询跑起来。注意右侧计划树上的数字怎样一点点涨上去。', sql: "SELECT ename, job, sal\nFROM   emp\nWHERE  sal > 60000", tab: 'storage', check: (r) => has(r, 'TABLE ACCESS FULL', 'EMP') && r.physical > 40, after: 'EMP 有 44 个数据块，全表扫描把它们逐个读了一遍。缓冲池刚清空，所以 44 次逻辑读全都是红色的物理读。' },
      { text: '原样再运行一次，盯住物理读。', sql: "SELECT ename, job, sal\nFROM   emp\nWHERE  sal > 60000", tab: 'storage', check: (r) => has(r, 'TABLE ACCESS FULL', 'EMP') && r.physical === 0, after: '物理读变成 0，逻辑读仍是 44。缓存省掉的是磁盘等待，不是工作量。所以调优时先看逻辑读：它不会因为“刚好在内存里”而骗人。' },
      { text: '换一张比缓冲池还大的表。ORDERS 有 128 块，缓冲池默认只有 48 格。运行两遍，看看第二遍有没有变快。', sql: 'SELECT COUNT(*), SUM(amount) FROM orders', tab: 'storage', check: (r) => has(r, 'TABLE ACCESS FULL', 'ORDERS') && r.physical > 100, after: '第二遍照样是 128 次物理读：读到后面时，前面的块早被 LRU 淘汰了。真实的 Oracle 会让大表扫描绕开 LRU 热端，正是为了避免这种“冲刷”。' },
    ],
  },
  {
    id: 'index', title: '索引上场：128 块变成几块', goal: '亲手建一个索引，对比前后的读取次数。', setup: ['drop index idx_lab_cust', 'drop index idx_orders_cust'],
    steps: [
      { text: '查某位客户的订单。现在 CUSTOMER_ID 上没有索引。', sql: 'SELECT * FROM orders WHERE customer_id = 42', check: (r) => has(r, 'TABLE ACCESS FULL', 'ORDERS'), after: '为了几行数据读了 128 块。引擎没有别的办法知道这些行在哪里。' },
      { text: '建一个索引。', sql: 'CREATE INDEX idx_lab_cust ON orders (customer_id)', check: (r) => r.stmt.k === 'createIndex', after: '索引把所有 CUSTOMER_ID 排好序，每个键值后面挂着 ROWID，也就是那一行的门牌号。' },
      { text: '同一条查询再来一次，打开「索引树」面板，看它怎样从根一路走到叶子。', sql: 'SELECT * FROM orders WHERE customer_id = 42', tab: 'tree', check: (r) => has(r, 'INDEX RANGE SCAN') && r.logical < 20, after: '读取次数降到个位数：三层树各读一块，再按 ROWID 回表取整行。' },
      { text: '把两种走法放在一起比，点「开始赛跑」看差距。', compare: ['SELECT /*+ FULL(o) */ *\nFROM orders o WHERE customer_id = 42', 'SELECT /*+ INDEX(o) */ *\nFROM orders o WHERE customer_id = 42'], after: '两边都以相同速度读块，索引一侧几乎立刻到达终点。' },
    ],
  },
  {
    id: 'reject', title: '有索引，优化器偏不用', goal: '理解选择率和聚簇因子，知道索引什么时候会帮倒忙。',
    steps: [
      { text: '查一周的订单。ORDER_DATE 上有索引。', sql: "SELECT * FROM orders\nWHERE  order_date BETWEEN DATE '2024-03-01' AND DATE '2024-03-07'", tab: 'opt', check: (r) => has(r, 'INDEX RANGE SCAN', 'IDX_ORDERS_DATE'), after: '只取约 1.7% 的行，走索引很划算。「优化器」面板里能看到选择率是怎么估出来的。' },
      { text: '把范围放大到十个月，看看优化器还选不选索引。', sql: "SELECT * FROM orders\nWHERE  order_date >= DATE '2024-03-01'", tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'ORDERS'), after: '要取八成多的行，逐行回表的随机读比一口气读完整张表更贵，索引落选。落选理由就写在候选计划旁边。' },
      { text: '用提示强迫它走索引，验证优化器说得对不对。', sql: "SELECT /*+ INDEX(orders idx_orders_date) */ * FROM orders\nWHERE  order_date >= DATE '2024-03-01'", tab: 'storage', check: (r) => has(r, 'INDEX RANGE SCAN') && r.logical > 200, after: '逻辑读明显高于全表扫描的 128 次。「没走索引」不等于「优化器犯傻」。' },
      { text: '再看聚簇因子。按部门查员工，只取一个部门，却照样可能放弃索引。', sql: 'SELECT * FROM emp WHERE deptno = 30', tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'EMP'), after: '同部门的员工散落在各个块里，聚簇因子远大于块数，回表几乎每次都换一块。订单表按日期写入，同一天的行挨在一起，所以日期索引好用得多。' },
    ],
  },
  {
    id: 'broken', title: '索引失效的四种写法', goal: '学会诊断“明明有索引却没走”，并逐个改写。',
    steps: [
      { text: '手机号是字符串列，这里却拿数字去比。', sql: 'SELECT * FROM emp WHERE phone = 13800000001', tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'EMP') && !!r.opt?.rels[0].notes.length, after: '发生了隐式转换：每一行的 PHONE 都先被 TO_NUMBER，索引里存的却是原始字符串。看「优化器」里的诊断。' },
      { text: '加上引号，类型对齐。', sql: "SELECT * FROM emp WHERE phone = '13800000001'", tab: 'opt', check: (r) => has(r, 'INDEX UNIQUE SCAN', 'IDX_EMP_PHONE'), after: '唯一索引扫描，3 次逻辑读。只差一对引号。' },
      { text: '把函数套在列上，也会让索引失效。', sql: "SELECT * FROM orders\nWHERE  TO_CHAR(order_date, 'YYYY-MM-DD') = '2024-06-18'", tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'ORDERS'), after: '索引按 ORDER_DATE 排序，不按 TO_CHAR 的结果排序。' },
      { text: '把运算挪到常量一侧。', sql: "SELECT * FROM orders\nWHERE  order_date = DATE '2024-06-18'", tab: 'opt', check: (r) => has(r, 'INDEX RANGE SCAN', 'IDX_ORDERS_DATE'), after: '同样的语义，换个写法就能定位。原则：让索引列“裸着”站在比较符的一边。' },
      { text: '最后一种：通配符打头的 LIKE。', sql: "SELECT ename, phone FROM emp WHERE phone LIKE '%0001'", tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'EMP'), after: "开头未知，就没有起点可找，像查字典却只知道最后一个字。改成 LIKE '138%' 再试试，它能走范围扫描。" },
    ],
  },
  {
    id: 'order', title: '借索引的顺序省掉排序', goal: '看懂叶子链表、反向扫描和 STOPKEY 的配合。',
    steps: [
      { text: '取金额最高的 5 笔订单。AMOUNT 上没有索引。', sql: 'SELECT order_id, amount FROM orders\nORDER BY amount DESC\nFETCH FIRST 5 ROWS ONLY', tab: 'op', check: (r) => has(r, 'SORT ORDER BY STOPKEY'), after: '得看完全部 3000 行才知道谁是前 5。好在 STOPKEY 排序只保留 5 行，不用存下全部。' },
      { text: '换成取最近的 5 笔。ORDER_DATE 上有索引。', sql: 'SELECT * FROM orders\nORDER BY order_date DESC\nFETCH FIRST 5 ROWS ONLY', tab: 'tree', check: (r) => has(r, 'INDEX FULL SCAN DESCENDING') && r.logical < 15, after: '排序节点不见了。引擎直接走到最右边的叶子，沿链表往回拿 5 条就停工。分页查询的提速秘诀就在这里。' },
      { text: '看一次范围扫描怎样在叶子之间横向移动。用「单步」慢慢看。', sql: 'SELECT order_id FROM orders\nWHERE order_id BETWEEN 100 AND 160', tab: 'tree', check: (r) => has(r, 'INDEX RANGE SCAN', 'PK_ORDERS'), after: '只从根下降一次，之后沿叶子链表横着走。又因为只要 ORDER_ID，索引里已经有了，所以连回表都省掉：这叫覆盖索引。' },
    ],
  },
  {
    id: 'split', title: 'B+ 树的分裂与长高', goal: '亲眼看到一次 INSERT 怎样让叶子分裂、让树长高。',
    setup: ['drop table lab_split', 'create table lab_split (n number not null)', 'create index idx_lab_split on lab_split (n) fanout 4', 'insert into lab_split values (10),(20),(30),(40)'],
    steps: [
      { text: '准备好了一张小表，索引每个节点最多放 4 个键（FANOUT 是解剖室的扩展语法），现在正好放满。插入第 5 个。', sql: 'INSERT INTO lab_split VALUES (25)', tab: 'tree', check: (r) => r.stmt.k === 'insert' && r.events.some((e) => e.t === 'bt' && e.ev.b === 'grow'), after: '叶子装不下，一分为二，中间的键被推上去成了新的根。B+ 树是从底部往上长的，所以所有叶子永远一样深。' },
      { text: '一次插入多个递增的键。', sql: 'INSERT INTO lab_split\nVALUES (50),(60),(70),(80),(90),(100)', tab: 'tree', check: (r) => r.stmt.k === 'insert' && r.events.filter((e) => e.t === 'bt' && e.ev.b === 'split').length >= 1, after: '递增的键总落在最右边。引擎用了“90-10 分裂”，左边的叶子保持装满。用序列做主键空间利用率高，原因就在这里。' },
      { text: '再往中间插几个，看看分裂有什么不同。', sql: 'INSERT INTO lab_split\nVALUES (22),(24),(26),(28),(23),(27)', tab: 'tree', check: (r) => r.stmt.k === 'insert' && r.events.some((e) => e.t === 'bt' && e.ev.b === 'split' && !e.ev.rightmost), after: '中间的插入是对半分裂，叶子只剩半满。UUID 当主键的索引会更胖，道理相同。想继续玩，可以去「B+ 树标本」页。' },
    ],
  },
  {
    id: 'join', title: '嵌套循环，还是哈希连接', goal: '弄清两种连接各自适合什么场景。', setup: ['drop index idx_lab_cust', 'create index idx_lab_cust on orders (customer_id)'],
    steps: [
      { text: '查一位客户的订单，外层只有 1 行。', sql: 'SELECT c.name, o.order_id, o.amount\nFROM   customers c\nJOIN   orders o ON o.customer_id = c.customer_id\nWHERE  c.customer_id = 7', tab: 'opt', check: (r) => has(r, 'NESTED LOOPS'), after: '外层 1 行，内层沿索引找几行，嵌套循环几乎不花力气。' },
      { text: '去掉条件，统计每个城市的销售额。', sql: 'SELECT c.city, COUNT(*) 订单数, SUM(o.amount) 销售额\nFROM   customers c\nJOIN   orders o ON o.customer_id = c.customer_id\nGROUP  BY c.city\nORDER  BY 销售额 DESC', tab: 'op', check: (r) => has(r, 'HASH JOIN'), after: '两边都要读全。哈希连接把较小的客户表装进哈希表，订单表只扫一遍，逐行探测。' },
      { text: '强制用嵌套循环跑同样的连接，两边对比一下。', compare: ['SELECT c.city, SUM(o.amount)\nFROM customers c JOIN orders o ON o.customer_id = c.customer_id\nGROUP BY c.city', 'SELECT /*+ LEADING(c o) USE_NL(o) INDEX(o) */ c.city, SUM(o.amount)\nFROM customers c JOIN orders o ON o.customer_id = c.customer_id\nGROUP BY c.city'], after: '嵌套循环要对几百位客户各查一次索引、再随机回表几千次。小驱动表加高选择性索引时它最快，大批量时该让位给哈希连接。' },
      { text: '还有第三种：排序合并连接。订单和明细的主键都以 ORDER_ID 打头，两个索引天然有序。打开「算子」面板，看两侧指针轮流前进。', sql: 'SELECT /*+ LEADING(o) USE_MERGE(i) INDEX(o pk_orders) INDEX(i pk_order_items) */\n       o.order_id, i.line_no\nFROM   orders o\nJOIN   order_items i ON i.order_id = o.order_id\nWHERE  o.order_id <= 60', tab: 'op', check: (r) => has(r, 'MERGE JOIN') && !has(r, 'SORT JOIN'), after: '像拉拉链一样，谁的键小谁前进，两边各走一遍，不建哈希表也不排序。右边一超过 60 就提前收工。要是输入本来无序，就得先各自排序，那时通常不如哈希连接。' },
    ],
  },
  {
    id: 'funcidx', title: '改不了 SQL 时：函数索引', goal: '让索引直接存函数算好的结果，并知道它的限制。', setup: ['drop index idx_lab_month'],
    steps: [
      { text: '报表系统写死了这条 SQL，你没法改它。先看看现状。', sql: "SELECT COUNT(*), SUM(amount) FROM orders\nWHERE  TO_CHAR(order_date, 'YYYY-MM') = '2024-06'", tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'ORDERS'), after: '128 次逻辑读。估算行数也不靠谱：列被函数包住以后，优化器没有统计信息可用，只能按 1% 瞎猜。' },
      { text: '给函数的结果建索引。', sql: "CREATE INDEX idx_lab_month\nON orders (TO_CHAR(order_date, 'YYYY-MM'))", check: (r) => r.stmt.k === 'createIndex', after: '建索引时对每一行都算一次 TO_CHAR，把结果排好序存进叶子。以后每次修改数据，也要多算一次。' },
      { text: '原样再跑一遍，看看索引树里存的是什么。', sql: "SELECT COUNT(*), SUM(amount) FROM orders\nWHERE  TO_CHAR(order_date, 'YYYY-MM') = '2024-06'", tab: 'tree', check: (r) => has(r, 'INDEX RANGE SCAN', 'IDX_LAB_MONTH') && r.logical < 40, after: '叶子里的键就是 2024-06 这样的字符串，可以直接定位。索引还顺带提供了统计信息，估算行数也准了。' },
      { text: '换个格式，只按年份查，还能用上吗？', sql: "SELECT COUNT(*) FROM orders\nWHERE  TO_CHAR(order_date, 'YYYY') = '2024'", tab: 'opt', check: (r) => has(r, 'TABLE ACCESS FULL', 'ORDERS') && !!r.opt?.rels[0].notes.length, after: '用不上。函数索引只认写法完全一致的表达式，差一个参数都不行。所以能改 SQL 时，优先改写成日期范围，普通索引就够用，也更灵活。' },
    ],
  },
  {
    id: 'sets', title: 'UNION 还是 UNION ALL', goal: '看清集合运算各自多做了什么。',
    steps: [
      { text: '把客户所在城市和部门所在城市拼成一列。', sql: 'SELECT city FROM customers\nUNION ALL\nSELECT loc FROM dept', tab: 'op', check: (r) => has(r, 'UNION-ALL') && !has(r, 'HASH UNIQUE'), after: '一个查询跑完再跑下一个，结果首尾相接，共 408 行，重复的也都在。' },
      { text: '去掉 ALL 再看。', sql: 'SELECT city FROM customers\nUNION\nSELECT loc FROM dept', tab: 'op', check: (r) => has(r, 'HASH UNIQUE') && has(r, 'UNION-ALL'), after: '计划树上多了一个去重节点，每一行都要拿去和见过的值比对。明知不会重复时，写 UNION ALL 可以省掉这一步。' },
      { text: '求差集：哪些部门一个人都没有？', sql: 'SELECT deptno FROM dept\nMINUS\nSELECT deptno FROM emp', tab: 'op', check: (r) => has(r, 'MINUS HASH') && r.rows.length === 1, after: '员工表里有几个人的 DEPTNO 是 NULL，MINUS 照样得到正确答案。换成 NOT IN 会一行都查不到，因为集合运算把两个 NULL 视为相同，而 = 不会。' },
    ],
  },
  {
    id: 'tree', title: '层次查询：顺着上下级展开', goal: '看懂 CONNECT BY 怎样一层层往下找，以及索引为什么在这里格外重要。', setup: ['drop index idx_lab_mgr'],
    steps: [
      { text: '从总裁开始，展开整个公司的汇报关系。盯住计划树右下角的启动次数。', sql: "SELECT LPAD(' ', 4 * (LEVEL - 1)) || ename 姓名, job, LEVEL\nFROM   emp\nSTART  WITH mgr IS NULL\nCONNECT BY PRIOR empno = mgr\nORDER  SIBLINGS BY empno", tab: 'op', check: (r) => has(r, 'CONNECT BY') && r.logical > 20000, after: '左边的全表扫描找根，只跑 1 次。右边的要为树上每个人各跑一次，找他的直接下级：600 人就是 600 遍全表扫描，两万多次逻辑读。' },
      { text: '每次要找的都是“MGR 等于某人”的行。给它建索引。', sql: 'CREATE INDEX idx_lab_mgr ON emp (mgr)', check: (r) => r.stmt.k === 'createIndex' && has2(r, 'IDX_LAB_MGR'), after: '层次查询要建索引的是“下级”那一侧的列，也就是没有写 PRIOR 的那一侧。' },
      { text: '原样再跑一遍。', sql: "SELECT LPAD(' ', 4 * (LEVEL - 1)) || ename 姓名, job, LEVEL\nFROM   emp\nSTART  WITH mgr IS NULL\nCONNECT BY PRIOR empno = mgr\nORDER  SIBLINGS BY empno", tab: 'tree', check: (r) => has(r, 'INDEX RANGE SCAN', 'IDX_LAB_MGR') && r.logical < 5000, after: '还是 600 次查找，但每次只从根走到叶子。绝大多数人没有下级，看一眼索引就知道，连回表都省了。' },
      { text: '把 PRIOR 换到另一侧，方向就反了：从某个人往上，找到总裁为止。', sql: "SELECT LEVEL, ename, job, SYS_CONNECT_BY_PATH(ename, ' → ') 汇报线\nFROM   emp\nSTART  WITH empno = 1100\nCONNECT BY empno = PRIOR mgr", tab: 'op', check: (r) => has(r, 'CONNECT BY') && has(r, 'INDEX UNIQUE SCAN', 'PK_EMP') && r.rows.length === 3, after: '这次每一步都是主键查找，三步就到顶。记法：PRIOR 写在哪一列前面，就拿“刚找到的那一行”的哪一列去找下一行。' },
      { text: '同样的事，用标准 SQL 的递归 WITH 再写一遍。留意「算子」面板里的轮次。', sql: "WITH r (empno, ename, lv) AS (\n  SELECT empno, ename, 1 FROM emp WHERE mgr IS NULL\n  UNION ALL\n  SELECT e.empno, e.ename, r.lv + 1\n  FROM   r JOIN emp e ON e.mgr = r.empno\n)\nSELECT lv 层级, COUNT(*) 人数 FROM r GROUP BY lv ORDER BY lv", tab: 'op', check: (r) => has(r, 'UNION ALL (RECURSIVE WITH)') && r.rows.length === 3, after: 'CONNECT BY 一个人一个人地往下找，深度优先；递归 WITH 一层一层地找，每一轮把上一层的人整批拿去连接。第三轮找不到新的人，递归就结束了。' },
    ],
  },
  {
    id: 'rollup', title: '小计和总计：一次读完', goal: '用 ROLLUP 和 CUBE 代替一长串 UNION ALL。',
    steps: [
      { text: '各状态的订单数，再加一行总计。先用 UNION ALL 来拼，看看读了多少块。', sql: "SELECT status, COUNT(*) FROM orders GROUP BY status\nUNION ALL\nSELECT NULL, COUNT(*) FROM orders", tab: 'storage', check: (r) => has(r, 'UNION-ALL') && r.logical >= 256, after: 'ORDERS 有 128 块，明细读一遍，总计又读一遍，共 256 次。每多一种小计，就要多读一遍。' },
      { text: '换成 ROLLUP。', sql: 'SELECT status, COUNT(*)\nFROM   orders\nGROUP  BY ROLLUP (status)', tab: 'op', check: (r) => has(r, 'HASH GROUP BY ROLLUP') && r.logical === 128, after: '只读了一遍。每读到一行，就同时累加到它的分组和总计里。面板里的 ∑ 就是总计那一组。' },
      { text: '两列一起汇总：每个季度各状态的明细、季度小计、全年总计。用 GROUPING 给小计行写上名字。', sql: "SELECT DECODE(GROUPING(TO_CHAR(order_date, 'Q')), 1, '全年', TO_CHAR(order_date, 'Q')) 季度,\n       DECODE(GROUPING(status), 1, '小计', status) 状态,\n       COUNT(*) 订单数, SUM(amount) 金额\nFROM   orders\nGROUP  BY ROLLUP (TO_CHAR(order_date, 'Q'), status)\nORDER  BY GROUPING(TO_CHAR(order_date, 'Q')), 1, GROUPING(status), 4 DESC", tab: 'op', check: (r) => has(r, 'HASH GROUP BY ROLLUP') && r.rows.length === 25, after: 'ROLLUP (a, b) 从右往左逐列收起：先是 (a, b)，再是 (a)，最后是总计。小计行里被收起的列是 NULL，如果数据本身也有 NULL 就分不清了，所以要用 GROUPING 来判断。' },
      { text: '想要两个方向的小计都有，就用 CUBE。和四段 UNION ALL 比一比。', compare: ["SELECT status, TO_CHAR(order_date, 'Q') 季度, COUNT(*) FROM orders GROUP BY status, TO_CHAR(order_date, 'Q')\nUNION ALL SELECT status, NULL, COUNT(*) FROM orders GROUP BY status\nUNION ALL SELECT NULL, TO_CHAR(order_date, 'Q'), COUNT(*) FROM orders GROUP BY TO_CHAR(order_date, 'Q')\nUNION ALL SELECT NULL, NULL, COUNT(*) FROM orders", "SELECT status, TO_CHAR(order_date, 'Q') 季度, COUNT(*)\nFROM   orders\nGROUP  BY CUBE (status, TO_CHAR(order_date, 'Q'))"], after: '结果一行不差，读取次数是四分之一。只要其中几种组合时，可以用 GROUPING SETS 逐个列出来。' },
    ],
  },
  {
    id: 'merge', title: 'MERGE：有则更新，无则插入', goal: '看清一条 MERGE 怎样同时完成更新和插入。', setup: ['drop table arrivals', 'delete from products where product_id > 60'],
    steps: [
      { text: '仓库到了一批货：5 种是已有的商品，还有 1 种是新的。先用查询结果建一张到货表。', sql: 'CREATE TABLE arrivals AS\nSELECT product_id, 50 AS qty FROM products WHERE product_id <= 5\nUNION ALL\nSELECT 61, 80 FROM dual', check: (r) => r.stmt.k === 'createTable' && r.affected === 6, after: 'CREATE TABLE … AS SELECT 按查询的输出列建表，顺手把数据写进去，也收集好了统计信息。' },
      { text: '已有的加库存，没有的新建。先点「只看计划」，再点「运行」。', sql: 'MERGE INTO products p\nUSING arrivals a ON (p.product_id = a.product_id)\nWHEN MATCHED THEN\n  UPDATE SET p.stock = p.stock + a.qty\nWHEN NOT MATCHED THEN\n  INSERT (product_id, name, category, price, stock)\n  VALUES (a.product_id, \'新到商品\', \'待分类\', 0, a.qty)', tab: 'op', check: (r) => r.stmt.k === 'merge' && !r.explainOnly && /更新 5，插入 1/.test(r.message), after: 'MERGE 的下面就是一个普通的外连接：到货表的每一行都保留，去商品表里找匹配。找到的去更新，右边为空的去插入。所以优化 MERGE，其实就是优化这个连接。' },
      { text: '原样再执行一次，结果会怎样？', sql: 'MERGE INTO products p\nUSING arrivals a ON (p.product_id = a.product_id)\nWHEN MATCHED THEN\n  UPDATE SET p.stock = p.stock + a.qty\nWHEN NOT MATCHED THEN\n  INSERT (product_id, name, category, price, stock)\n  VALUES (a.product_id, \'新到商品\', \'待分类\', 0, a.qty)', tab: 'op', check: (r) => r.stmt.k === 'merge' && !r.explainOnly && /更新 6，插入 0/.test(r.message), after: '61 号商品已经存在，这次走了更新，不会重复插入。但库存又加了一遍：MERGE 只保证“不重复插入”，累加型的更新重跑一次就多加一次。' },
    ],
  },
  {
    id: 'left', title: 'LEFT JOIN 与 ROWNUM 的陷阱', goal: '避开两个最常见的“结果不对”。',
    steps: [
      { text: '列出每个部门里月薪超过 5 万的人，没有的部门也要显示。条件写在 ON 里。', sql: 'SELECT d.dname, e.ename, e.sal\nFROM   dept d\nLEFT JOIN emp e ON e.deptno = d.deptno AND e.sal > 50000\nORDER BY d.deptno', check: (r) => has(r, 'HASH JOIN OUTER') || has(r, 'NESTED LOOPS OUTER') || has(r, 'HASH JOIN RIGHT OUTER'), after: '「战略规划部」没有员工，以 NULL 补齐出现在结果里。' },
      { text: '把条件挪到 WHERE。结果会少几行，注意「优化器」里的改写说明。', sql: 'SELECT d.dname, e.ename, e.sal\nFROM   dept d\nLEFT JOIN emp e ON e.deptno = d.deptno\nWHERE  e.sal > 50000\nORDER BY d.deptno', tab: 'opt', check: (r) => !!r.opt?.rewrites.some((x) => x.startsWith('外连接消除')), after: 'WHERE 在连接之后执行，NULL > 50000 不成立，补出来的行全被丢掉。优化器看穿了这一点，直接把它改成内连接。' },
      { text: '想取工资最高的 5 个人，用 ROWNUM 这样写对吗？', sql: 'SELECT ename, sal FROM emp\nWHERE  ROWNUM <= 5\nORDER BY sal DESC', check: (r) => on(r, /rownum/i) && has(r, 'COUNT STOPKEY') && has(r, 'SORT ORDER BY'), after: '看计划树：COUNT STOPKEY 在 SORT 下面，先随便取了 5 行，再对这 5 行排序。' },
      { text: '正确的写法。', sql: 'SELECT ename, sal FROM emp\nORDER BY sal DESC\nFETCH FIRST 5 ROWS ONLY', check: (r) => has(r, 'SORT ORDER BY STOPKEY') && r.rows.length === 5, after: '这一次先排序，后截断。两个节点的上下次序，决定了结果的对错。恭喜完成全部实验！' },
    ],
  },
];

export const EXAMPLES: { group: string; title: string; sql: string }[] = [
  { group: '入门', title: '高薪员工', sql: 'SELECT ename, job, sal\nFROM   emp\nWHERE  sal > 60000\nORDER  BY sal DESC' },
  { group: '入门', title: '主键查询', sql: 'SELECT * FROM orders WHERE order_id = 1234' },
  { group: '入门', title: '一周订单（范围扫描）', sql: "SELECT order_id, order_date, amount\nFROM   orders\nWHERE  order_date BETWEEN DATE '2024-03-01' AND DATE '2024-03-07'" },
  { group: '连接与聚合', title: '各部门人数与平均薪资', sql: 'SELECT d.dname 部门, COUNT(*) 人数, ROUND(AVG(e.sal)) 平均月薪\nFROM   emp e\nJOIN   dept d ON d.deptno = e.deptno\nGROUP  BY d.dname\nHAVING COUNT(*) > 30\nORDER  BY 平均月薪 DESC' },
  { group: '连接与聚合', title: '四表连接：客户买过什么', sql: 'SELECT c.name, o.order_date, p.name 商品, i.qty\nFROM   customers c\nJOIN   orders o      ON o.customer_id = c.customer_id\nJOIN   order_items i ON i.order_id = o.order_id\nJOIN   products p    ON p.product_id = i.product_id\nWHERE  c.customer_id = 7\nORDER  BY o.order_date' },
  { group: '连接与聚合', title: '类目销售额排行', sql: 'SELECT p.category 类目, SUM(i.qty * i.price) 销售额\nFROM   order_items i\nJOIN   products p ON p.product_id = i.product_id\nGROUP  BY p.category\nORDER  BY 销售额 DESC' },
  { group: '连接与聚合', title: '从没下过单的客户', sql: 'SELECT c.customer_id, c.name\nFROM   customers c\nLEFT JOIN orders o ON o.customer_id = c.customer_id\nWHERE  o.order_id IS NULL' },
  { group: '连接与聚合', title: '两边都不丢（FULL JOIN）', sql: '-- 没分配部门的人、没有人的部门，都要列出来\nSELECT e.ename, d.dname\nFROM   emp e\nFULL JOIN dept d ON d.deptno = e.deptno\nWHERE  e.empno IS NULL OR d.deptno IS NULL' },
  { group: '连接与聚合', title: '旧式外连接 (+)', sql: '-- 老代码里常见：(+) 写在可以缺失的那一侧，等价于 LEFT JOIN\nSELECT d.dname, COUNT(e.empno) 人数\nFROM   dept d, emp e\nWHERE  e.deptno(+) = d.deptno\nGROUP  BY d.dname' },
  { group: '连接与聚合', title: '拼成一行（LISTAGG）', sql: "SELECT d.dname 部门, LISTAGG(e.ename, '、') WITHIN GROUP (ORDER BY e.sal DESC) 高薪员工\nFROM   emp e\nJOIN   dept d ON d.deptno = e.deptno\nWHERE  e.sal > 40000\nGROUP  BY d.dname" },
  { group: '层次与分页', title: '组织架构（CONNECT BY）', sql: "SELECT LPAD(' ', 4 * (LEVEL - 1)) || ename 姓名, job, LEVEL\nFROM   emp\nWHERE  LEVEL <= 2\nSTART  WITH mgr IS NULL\nCONNECT BY PRIOR empno = mgr\nORDER  SIBLINGS BY sal DESC" },
  { group: '层次与分页', title: '补齐没有订单的日期', sql: "-- CONNECT BY LEVEL 能凭空造出连续的行\nSELECT c.d 日期, COUNT(o.order_id) 订单数\nFROM  (SELECT DATE '2024-12-20' + LEVEL - 1 d FROM dual CONNECT BY LEVEL <= 10) c\nLEFT JOIN orders o ON o.order_date = c.d\nGROUP  BY c.d\nORDER  BY c.d" },
  { group: '层次与分页', title: '经典三层分页（ROWNUM）', sql: 'SELECT ename, sal, rn\nFROM  (SELECT t.*, ROWNUM rn\n       FROM  (SELECT ename, sal FROM emp ORDER BY sal DESC) t\n       WHERE  ROWNUM <= 20)\nWHERE  rn > 10' },
  { group: '层次与分页', title: '递归 WITH：逐层展开', sql: "WITH r (empno, ename, lv, path) AS (\n  SELECT empno, ename, 1, ename FROM emp WHERE mgr IS NULL\n  UNION ALL\n  SELECT e.empno, e.ename, r.lv + 1, r.path || ' / ' || e.ename\n  FROM   r JOIN emp e ON e.mgr = r.empno\n  WHERE  r.lv < 2\n)\nSELECT lv 层级, path 路径 FROM r ORDER BY path" },
  { group: '层次与分页', title: '并列也算（WITH TIES）', sql: '-- 第 10 名有并列时，结果会超过 10 行\nSELECT ename, job, sal\nFROM   emp\nWHERE  deptno = 30\nORDER  BY sal DESC\nFETCH FIRST 10 ROWS WITH TIES' },
  { group: '子查询与窗口', title: '每个部门薪资前三', sql: 'SELECT deptno, ename, sal, 名次\nFROM  (SELECT deptno, ename, sal,\n              RANK() OVER (PARTITION BY deptno ORDER BY sal DESC) 名次\n       FROM   emp\n       WHERE  deptno IS NOT NULL)\nWHERE  名次 <= 3\nORDER  BY deptno, 名次' },
  { group: '子查询与窗口', title: '月度销售与累计（WITH）', sql: "WITH m AS (\n  SELECT TO_CHAR(order_date, 'YYYY-MM') 月份, SUM(amount) 销售额\n  FROM   orders\n  GROUP  BY TO_CHAR(order_date, 'YYYY-MM')\n)\nSELECT 月份, 销售额,\n       SUM(销售额) OVER (ORDER BY 月份) 累计,\n       销售额 - LAG(销售额) OVER (ORDER BY 月份) 环比增减\nFROM   m\nORDER  BY 月份" },
  { group: '子查询与窗口', title: '半连接：退过款的客户', sql: "SELECT c.name, c.city\nFROM   customers c\nWHERE  c.customer_id IN (SELECT o.customer_id\n                         FROM   orders o\n                         WHERE  o.status = '退款中')" },
  { group: '子查询与窗口', title: 'NOT IN 碰上 NULL', sql: '-- 明明有空部门，却一行都查不到：子查询里混进了 NULL\n-- 把 NOT IN 换成 NOT EXISTS 再试试\nSELECT * FROM dept\nWHERE  deptno NOT IN (SELECT deptno FROM emp)' },
  { group: '子查询与窗口', title: '相关子查询：高于部门平均', sql: 'SELECT e.ename, e.deptno, e.sal\nFROM   emp e\nWHERE  e.sal > 1.8 * (SELECT AVG(x.sal)\n                      FROM   emp x\n                      WHERE  x.deptno = e.deptno)' },
  { group: '子查询与窗口', title: '各部门薪资最高的人（多列 IN）', sql: 'SELECT deptno, ename, sal\nFROM   emp\nWHERE  (deptno, sal) IN (SELECT deptno, MAX(sal)\n                         FROM   emp\n                         GROUP  BY deptno)\nORDER  BY deptno' },
  { group: '子查询与窗口', title: '比研发中心所有人都高（ALL）', sql: 'SELECT ename, job, sal\nFROM   emp\nWHERE  sal > ALL (SELECT sal FROM emp WHERE deptno = 20)' },
  { group: '连接与聚合', title: '类目小计与总计（ROLLUP）', sql: "SELECT DECODE(GROUPING(p.category), 1, '全部', p.category) 类目,\n       DECODE(GROUPING(p.name), 1, '小计', p.name) 商品,\n       SUM(i.qty) 销量\nFROM   order_items i\nJOIN   products p ON p.product_id = i.product_id\nGROUP  BY ROLLUP (p.category, p.name)\nORDER  BY GROUPING(p.category), p.category, GROUPING(p.name), 3 DESC" },
  { group: '连接与聚合', title: '薪资分布（中位数与标准差）', sql: 'SELECT deptno, COUNT(*) 人数, ROUND(AVG(sal)) 平均, MEDIAN(sal) 中位数, ROUND(STDDEV(sal)) 标准差\nFROM   emp\nWHERE  deptno IS NOT NULL\nGROUP  BY deptno\nORDER  BY 平均 DESC' },
  { group: '集合运算', title: '没有员工的部门（MINUS）', sql: 'SELECT deptno FROM dept\nMINUS\nSELECT deptno FROM emp' },
  { group: '集合运算', title: '明细加合计（UNION ALL）', sql: "SELECT d.dname 部门, SUM(e.sal) 月薪合计\nFROM   emp e\nJOIN   dept d ON d.deptno = e.deptno\nGROUP  BY d.dname\nUNION ALL\nSELECT '全公司', SUM(sal) FROM emp\nORDER  BY 月薪合计" },
  { group: '优化器', title: '函数索引：按手机尾号查', sql: "CREATE INDEX idx_phone_tail ON customers (SUBSTR(phone, -4));\nSELECT name, phone FROM customers WHERE SUBSTR(phone, -4) = '9734';" },
  { group: '优化器', title: '排序合并连接', sql: 'SELECT /*+ LEADING(d e) USE_MERGE(e) */ d.dname, e.ename\nFROM   dept d\nJOIN   emp e ON e.deptno = d.deptno' },
  { group: '优化器', title: '倾斜列：状态 = 退款中', sql: "-- 先看估算偏差，再执行下一行收集直方图，然后重跑\n-- ANALYZE TABLE orders COMPUTE STATISTICS FOR ALL COLUMNS\nSELECT * FROM orders WHERE status = '退款中'" },
  { group: '优化器', title: '强制哈希连接', sql: 'SELECT /*+ LEADING(d e) USE_HASH(e) */ d.dname, e.ename\nFROM   dept d\nJOIN   emp e ON e.deptno = d.deptno\nWHERE  d.deptno = 60' },
  { group: '修改数据', title: '有则更新，无则插入（MERGE）', sql: "-- 10 号部门已存在，走更新；90 号不存在，走插入\nMERGE INTO dept d\nUSING (SELECT 10 no, '总裁办公室' nm FROM dual\n       UNION ALL\n       SELECT 90, '海外事业部' FROM dual) s\nON (d.deptno = s.no)\nWHEN MATCHED THEN UPDATE SET d.dname = s.nm\nWHEN NOT MATCHED THEN INSERT (deptno, dname) VALUES (s.no, s.nm)" },
  { group: '修改数据', title: '默认值与检查约束', sql: "CREATE TABLE tasks (\n  id     NUMBER PRIMARY KEY,\n  title  VARCHAR2(40) NOT NULL,\n  prio   NUMBER(1) DEFAULT 3 CHECK (prio BETWEEN 1 AND 5),\n  added  DATE DEFAULT SYSDATE\n);\nINSERT INTO tasks (id, title) VALUES (1, '没写优先级，自动填 3');\nINSERT INTO tasks VALUES (2, '把 1 改成 9 试试', 1, DEFAULT);\nSELECT * FROM tasks;" },
  { group: '修改数据', title: '建表、建索引、插入', sql: "CREATE TABLE notes (\n  id    NUMBER PRIMARY KEY,\n  title VARCHAR2(40) NOT NULL,\n  score NUMBER\n);\nCREATE INDEX idx_notes_score ON notes (score) FANOUT 4;\nINSERT INTO notes VALUES (1,'甲',90),(2,'乙',75),(3,'丙',88),(4,'丁',60),(5,'戊',99);" },
];
