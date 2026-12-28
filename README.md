# SQL 解剖室：看得见的数据库引擎

写一条 SQL，逐帧看它如何被解析、优化、走索引、读数据块。

这不是 SQL 练习题网站，而是一个从零实现、可以单步调试的迷你数据库。语法、报错编号和执行计划的叫法都尽量贴近 Oracle，方便把这里看到的东西对应到日常工作里。

![解剖台：左边写 SQL，右边看执行计划和数据块](docs/screenshot.png)

## 立刻试用

**最快的办法：** 下载仓库，双击 [`docs/index.html`](docs/index.html)。它是一个自带全部代码的网页，不需要安装、联网或启动服务器。

**从源码运行**（需要 Node.js 20 以上，跑对照测试需要 22.13 以上）：

```bash
npm install
npm run dev        # 打开终端里显示的地址
```

构建静态网页：

```bash
npm run build      # 产物是 dist/index.html，单个文件，可放到任何静态服务器
```

## 怎么玩

1. 打开后会自动演示一条连接加分组的查询。看计划树上的行数怎样涨起来，下面的数据块怎样一格格变色。
2. 左侧「引导实验」有 13 个小实验，每个几分钟。跑出预期结果会自动打勾，并解释刚才看到了什么。
3. 往下是「慢查询闯关」的 9 关：在读取次数预算内调优，结果还必须和原来一致。关卡在沙盒里进行，不影响你自己的数据。
4. 自己写 SQL，按 `Ctrl/⌘ + Enter` 运行。「只看计划」对增删改和 `MERGE` 同样可用，只画计划，不动数据。编辑器里有多条语句时，运行光标所在的那条。最近 30 次运行可以从「历史…」取回，结果可以复制或导出成 CSV。
5. 用播放条控制节奏：空格播放或暂停，`←` `→` 单步。单步可以按“每个动作”“每次读块”或“每行结果”走。

颜色含义：**红色是物理读**（从磁盘读入），**蓝色是逻辑读**（缓冲池命中），**橙色是正在动的地方**。

| 页面 | 能看到什么 |
| --- | --- |
| 解剖台 · 读块 | 缓冲池每一格装着哪个块、谁被 LRU 淘汰，磁盘文件里哪些块被碰过 |
| 解剖台 · 索引树 | 从根下降到叶子的路径，沿叶子链表的横向移动，INSERT 引起的分裂 |
| 解剖台 · 算子 | 哈希桶、分组、排序区的实时内容，以及定位条件和过滤条件 |
| 解剖台 · 优化器 | 候选计划和落选原因、选择率怎么估出来的、索引为什么没用上 |
| 解剖台 · 语法树 | 词法单元和语法树，鼠标指向哪里，编辑器就高亮哪里 |
| 解剖台 · 步骤 | 每一步的中文说明，点击可跳转 |
| 计划对比 | 两条 SQL 或两种走法并排赛跑，比较代价、逻辑读和物理读 |
| B+ 树标本 | 不写 SQL，直接插入、查找、删除、范围扫描一棵树 |
| 事务实验室 | 两个会话并排操作，看版本链、行锁、等待和死锁；六个剧本，也可自由输入 |
| 读计划 | 粘贴真实 Oracle 的 `DBMS_XPLAN` 文本，画成计划树并自动点评；也能把这里的计划导出成同样格式 |
| 数据字典 | 表结构、统计信息、索引和聚簇因子，一键重置数据 |

可以先试这几条：

```sql
-- 隐式转换让索引失效：手机号是字符串列
SELECT * FROM emp WHERE phone = 13800000001;

-- 借索引顺序省掉排序，读几块就停
SELECT * FROM orders ORDER BY order_date DESC FETCH FIRST 5 ROWS ONLY;

-- 用提示强迫优化器换一种走法
SELECT /*+ LEADING(d e) USE_NL(e) INDEX(e) */ d.dname, e.ename
FROM dept d JOIN emp e ON e.deptno = d.deptno;

-- 改不了 SQL？让索引直接存函数的结果（用「全部运行」）
CREATE INDEX idx_month ON orders (TO_CHAR(order_date, 'YYYY-MM'));
SELECT COUNT(*) FROM orders WHERE TO_CHAR(order_date, 'YYYY-MM') = '2024-06';

-- 集合运算：哪些部门一个人都没有
SELECT deptno FROM dept MINUS SELECT deptno FROM emp;

-- 全连接：没分配部门的人、没有人的部门，一次列全
SELECT e.ename, d.dname FROM emp e FULL JOIN dept d ON d.deptno = e.deptno
WHERE e.empno IS NULL OR d.deptno IS NULL;

-- 层次查询：从总裁往下展开两层
SELECT LPAD(' ', 4 * (LEVEL - 1)) || ename, job FROM emp
START WITH mgr IS NULL CONNECT BY PRIOR empno = mgr AND LEVEL <= 2;

-- 递归 WITH：看它一轮一轮地往下找
WITH r (empno, lv) AS (
  SELECT empno, 1 FROM emp WHERE mgr IS NULL
  UNION ALL
  SELECT e.empno, r.lv + 1 FROM r JOIN emp e ON e.mgr = r.empno
)
SELECT lv, COUNT(*) FROM r GROUP BY lv;

-- 明细、小计、总计，只读一遍表
SELECT deptno, job, COUNT(*), SUM(sal) FROM emp GROUP BY ROLLUP (deptno, job);

-- 有则更新，无则插入
MERGE INTO dept d
USING (SELECT 10 no, '总裁办公室' nm FROM dual UNION ALL SELECT 90, '海外事业部' FROM dual) s
ON (d.deptno = s.no)
WHEN MATCHED THEN UPDATE SET d.dname = s.nm
WHEN NOT MATCHED THEN INSERT (deptno, dname) VALUES (s.no, s.nm);
```

## 已实现

**SQL**
- 查询：`SELECT [DISTINCT]`、`WHERE`、`INNER / LEFT / RIGHT / FULL / CROSS JOIN`（`ON`、`USING` 或 `NATURAL`，也认识旧式的 `(+)`）、`GROUP BY`、`HAVING`、`ORDER BY … NULLS FIRST/LAST`、`FETCH FIRST … [WITH TIES]`、`OFFSET`、`LIMIT`、`ROWNUM`（截断和编号，经典三层分页可用）、`EXPLAIN PLAN FOR`
- 多级分组：`ROLLUP`、`CUBE`、`GROUPING SETS`，配合 `GROUPING`、`GROUPING_ID`
- 集合运算：`UNION`、`UNION ALL`、`INTERSECT`、`MINUS`（或 `EXCEPT`），从左到右结合，可用括号改变次序
- 层次查询：`START WITH`、`CONNECT BY [NOCYCLE]`、`PRIOR`、`LEVEL`、`ORDER SIBLINGS BY`、`SYS_CONNECT_BY_PATH`、`CONNECT_BY_ROOT`、`CONNECT_BY_ISLEAF`、`CONNECT_BY_ISCYCLE`，也能用 `CONNECT BY LEVEL <= n` 造行
- 子查询：`IN`（可多列）、`ANY` / `SOME` / `ALL`、`EXISTS`、标量子查询（可关联外层）、`FROM` 里的内联视图、`WITH`（可递归，能发现死循环）
- 窗口函数：`ROW_NUMBER`、`RANK`、`DENSE_RANK`、`NTILE`、`LAG`、`LEAD`、`FIRST_VALUE`、`LAST_VALUE` 和各聚合函数的 `OVER (PARTITION BY … ORDER BY … ROWS …)`
- 修改：`INSERT`（可多行，也可 `INSERT … SELECT`）、`UPDATE`（可多列一起赋值）、`DELETE`、`MERGE`，出错时整条语句回滚
- 定义：`CREATE TABLE`（主键、唯一、非空、`DEFAULT`、`CHECK`，`NUMBER(p, s)` 会检查精度并四舍五入）、`CREATE TABLE … AS SELECT`、`CREATE [UNIQUE] INDEX`（可复合，也可以是函数索引）、`DROP`、`TRUNCATE TABLE`、`ANALYZE TABLE … [FOR ALL COLUMNS]`、`ALTER SYSTEM FLUSH BUFFER_CACHE`
- 表达式：三值逻辑、`CASE`、`LIKE … ESCAPE`、`IN`、`BETWEEN`、日期运算、`CAST` 和六十多个常用函数（含正则、中位数与标准差、 `DECODE`、`NVL2`、`LISTAGG … WITHIN GROUP`）；空串等同 NULL
- 报错定位到行列，附 ORA 编号和中文修改建议，能识别拼错的关键字和中文标点

**引擎**
- 1 KB 页式存储，LRU 缓冲池，区分逻辑读和物理读，脏块淘汰时写回
- 真实的 B+ 树：批量建树、插入、对半分裂与 90-10 分裂、删除、正反向范围扫描
- 算子：全表扫描、索引唯一 / 范围 / 全 / IN 列表扫描、回表、嵌套循环、哈希连接、排序合并连接、集合运算、层次展开、递归、多级分组、过滤、排序、Top-N 排序、哈希分组、去重、提前停止
- 代价优化器：连接顺序枚举、选择率估算、聚簇因子、覆盖索引、函数索引（按表达式匹配，并为它收集统计信息）、借索引免排序、谓词下推、外连接消除（`FULL` 逐级降为 `LEFT`、`RIGHT` 或内连接）、子查询展开（半连接、反连接，正确处理 `NOT IN` 遇到 NULL）、可选直方图
- Oracle 风格提示：`FULL`、`INDEX`、`NO_INDEX`、`USE_NL`、`USE_HASH`、`USE_MERGE`、`LEADING`、`NO_UNNEST`

**事务**（在独立的「事务实验室」里）
- 多版本读：SCN 快照，沿 UNDO 链找旧版本；读不加锁，写加行锁
- 读已提交与可串行化，`SELECT … FOR UPDATE [NOWAIT]`，等锁后按新值重新执行
- 死锁检测（ORA-00060 只回滚一条语句）、无法串行化（ORA-08177），行为与 Oracle 一致

**数据**
- 内置商店订单（客户、商品、订单、明细）和员工部门两套中文示例，共六张表
- 可以导入 CSV（自动识别类型，兼容 UTF-8 和 GBK），最多 3 万行
- 所有改动自动保存在浏览器本地，可以一键重置

## 和真实 Oracle 的差别

这是教学用的模型，读取次数的相对大小有参考意义，绝对数值没有。

- 数据块是 1 KB（Oracle 默认 8 KB），每个索引节点默认最多 32 个键，这样几千行数据就能看出层次
- 代价公式是简化版，常数写在 [`src/engine/plan.ts`](src/engine/plan.ts)，「优化器」面板底部也有说明
- `CREATE INDEX … FANOUT n` 是这里特有的写法，用来指定每个节点最多几个键，方便观察分裂
- 解剖台里每条语句自动提交，事务只在「事务实验室」里模拟
- 数字按双精度浮点保存，约 14 位有效数字
- 层次查询的 `FROM` 里只能有一张表或一个内联视图；`CONNECT BY` 条件里不能用子查询
- 排序合并连接只用于内连接的等值条件
- `RIGHT / FULL JOIN` 左边有多张表时，先整体连好左边，再做外连接，不参与次序调换
- `DATE` 只有日期，没有时分秒；`TO_CHAR` 不输出 Oracle 在正数前留的那个空格
- 递归 `WITH` 按层推进（广度优先），不支持 `SEARCH` 和 `CYCLE` 子句；超过 2 万轮会中止
- 暂不支持外键、视图、`ALTER TABLE` 和降序索引

## 测试

```bash
npm test           # 单元测试 + 与 SQLite 的随机对照测试
FUZZ=400 npm test  # 加大随机量
npm run build && npm run e2e   # 用本机 Chrome 走一遍界面
```

对照测试会随机生成表、索引和查询，同一条 SQL 分别交给本引擎和 Node 自带的 SQLite，覆盖各种连接、子查询、窗口函数和集合运算；`CONNECT BY` 与 SQLite 的递归 `WITH` 对照，`(+)` 与 `LEFT JOIN` 对照，`ROLLUP` 等与逐个分组再拼接对照，`MERGE` 与分步的更新、删除、插入对照，执行后还会检查索引有没有错乱。每条查询还会强制换用多种执行计划各跑一遍，所有结果都必须一致。

## 代码结构

```
src/engine/   数据库引擎，零依赖，可单独使用
  lexer → parser → planner → executor     一条 SQL 的必经之路
  btree.ts  storage.ts  catalog.ts        索引、数据块与缓冲池、表和统计信息
  mvcc.ts                                 事务模拟器
src/data/     示例数据和引导实验
src/ui/       界面；replay.ts 负责把执行事件重放成画面
tests/        测试
```

每个算子都是一个生成器函数，层层嵌套。每读一个块、交出一行，都会 `yield` 一个事件。录下这些事件就能随意快进、后退和单步，这是整个项目的核心做法。

## 后续计划

- `ALTER TABLE`、视图、外键
- 重做日志与崩溃恢复动画
