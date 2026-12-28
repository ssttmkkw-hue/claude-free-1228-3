/**
 * 无头浏览器冒烟测试：直接以 file:// 打开构建产物，走一遍主要功能。
 * 用法：npm run build && npm run e2e [截图目录]
 * 默认使用系统里的 Chrome；也可以用环境变量 CHROME 指定可执行文件。
 */
import { existsSync, mkdirSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';

const file = resolve(process.env.PAGE ?? 'dist/index.html');
const shots = process.argv[2];
if (shots) mkdirSync(shots, { recursive: true });
if (!existsSync(file)) { console.error('先执行 npm run build'); process.exit(1); }

const browser = await chromium.launch(process.env.CHROME ? { executablePath: process.env.CHROME } : { channel: 'chrome' });
const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await ctx.newPage();
const errors = [];
page.on('pageerror', (e) => errors.push('页面异常：' + e.message));
page.on('console', (m) => m.type() === 'error' && errors.push('控制台：' + m.text()));
page.on('request', (r) => { if (/^https?:/.test(r.url())) errors.push('不该有网络请求：' + r.url()); });
page.on('dialog', (d) => d.accept());

let pass = 0;
const ok = (cond, name, extra = '') => { if (cond) { pass++; console.log('  ✓', name); } else { errors.push(`${name} ${extra}`); console.log('  ✗', name, extra); } };
const shot = (n) => shots && page.screenshot({ path: `${shots}/${n}.png` });
const text = (s) => page.locator(s).first().innerText();
const setSql = async (s) => { await page.locator('.bench .cm-content').click(); await page.keyboard.press('ControlOrMeta+a'); await page.keyboard.press('Delete'); await page.evaluate((t) => navigator.clipboard?.writeText?.(t).catch(() => {}), s); await page.keyboard.insertText(s); await page.keyboard.press('Escape'); };
const run = async (s) => { await setSql(s); await page.getByRole('button', { name: '运行', exact: true }).click(); };
const end = () => page.getByRole('button', { name: '跳到结尾' }).click();
const tab = (n) => page.getByRole('tab', { name: n }).click();
const view = (n) => page.getByRole('navigation').getByRole('button', { name: n }).click();

await page.goto(pathToFileURL(file).href);
await page.waitForSelector('svg.plan');
await page.waitForTimeout(1500);
await shot('01-首屏播放中');
ok((await page.locator('.plan .node').count()) >= 5, '首屏自动运行并画出计划树');
await end();
ok((await page.locator('table.res tbody tr').count()) > 3, '显示查询结果');
ok(/执行完毕/.test(await text('.say')), '播放到结尾');
for (const [t, n] of [['算子', '02-算子'], ['优化器', '03-优化器'], ['语法树', '04-语法树'], ['步骤', '05-步骤']]) { await tab(t); await page.waitForTimeout(100); await shot(n); ok((await page.locator('.panel').innerText()).length > 40, `面板「${t}」有内容`); }

await tab('索引树');
await run('SELECT * FROM orders WHERE order_id = 1234');
await end();
ok((await page.locator('.btree .tn.on').count()) === 3, '索引树高亮三层路径');
await shot('06-索引树');
await page.getByRole('button', { name: '上一步' }).click();
ok(/步/.test(await text('.count')), '可以后退单步');

await run('SELECT ename\nFORM emp');
ok(/第 2 行第 1 列/.test(await text('.err')) && /FROM/.test(await text('.err')), '语法错误定位到行列', await text('.err'));
ok((await page.locator('.cm-bad').count()) > 0, '编辑器标出错误');
await shot('07-语法错误');

await run("CREATE TABLE t1 (id NUMBER PRIMARY KEY, name VARCHAR2(10))");
await run("INSERT INTO t1 VALUES (1,'甲'),(2,'乙')");
await end();
await page.waitForTimeout(700);
await page.reload();
await page.waitForSelector('.planview .empty');
ok((await page.locator('.err').count()) === 0, '重新打开时不会重复执行 INSERT');
await run('SELECT * FROM t1');
await end();
ok((await page.locator('table.res tbody tr').count()) === 2, '刷新后数据仍在（IndexedDB）');

await run('SELECT deptno FROM dept MINUS SELECT deptno FROM emp');
await end();
ok((await text('table.res tbody')).trim() === '80' && /MINUS HASH/.test(await text('.planview')), '集合运算：画出计划并得到差集');
await run('SELECT e.ename, d.dname FROM emp e FULL JOIN dept d ON d.deptno = e.deptno WHERE e.empno IS NULL OR d.deptno IS NULL');
await end();
ok(/HASH JOIN FULL OUTER/.test(await text('.planview')) && /战略规划部/.test(await text('table.res')), '全连接：两侧没匹配的行都在');
await shot('18-全连接');
await run("SELECT LPAD(' ', 4 * (LEVEL - 1)) || ename 姓名, LEVEL FROM emp START WITH mgr IS NULL CONNECT BY PRIOR empno = mgr AND LEVEL <= 2 ORDER SIBLINGS BY sal DESC");
await end();
ok((await page.locator('table.res tbody tr').count()) === 7 && /CONNECT BY/.test(await text('.planview')), '层次查询：画出计划并展开两层');
ok((await page.locator('table.res tbody td').nth(2).evaluate((e) => getComputedStyle(e).whiteSpace)).startsWith('pre'), '结果里的缩进空格不会被浏览器吃掉');
await tab('语法树');
ok(/START WITH/.test(await text('.ast')), '层次查询的语法树');
await shot('19-层次查询');
await setSql('DELETE FROM emp');
await page.getByRole('button', { name: '只看计划' }).click();
ok(/DELETE STATEMENT/.test(await text('.planview')) && /没有执行/.test(await text('.output')), '只看计划：DELETE 画出计划');
await run('SELECT COUNT(*) FROM emp');
await end();
ok((await text('table.res tbody')).trim() === '600', '只看计划不会真的删掉数据');
await setSql('DROP TABLE emp');
await page.getByRole('button', { name: '只看计划' }).click();
ok(/没有执行计划/.test(await text('.err')), '只看计划：拒绝没有计划的语句');
await run("MERGE INTO dept d USING (SELECT 10 no, 'A' nm FROM dual UNION ALL SELECT 90, 'B' FROM dual) s ON (d.deptno = s.no) WHEN MATCHED THEN UPDATE SET d.dname = s.nm WHEN NOT MATCHED THEN INSERT (deptno, dname) VALUES (s.no, s.nm)");
await end();
ok(/更新 1，插入 1/.test(await text('.output')) && /MERGE STATEMENT/.test(await text('.planview')), 'MERGE：更新一行，插入一行');
await tab('语法树');
ok(/没匹配上/.test(await text('.ast')), 'MERGE 的语法树');
await tab('算子');
await page.locator('.plan .node.op-MERGE').click();
ok(/匹配上：更新/.test(await text('.panel')), 'MERGE 的算子详情');
await shot('20-MERGE');
await run("WITH r (empno, ename, lv) AS (SELECT empno, ename, 1 FROM emp WHERE mgr IS NULL UNION ALL SELECT e.empno, e.ename, r.lv + 1 FROM r JOIN emp e ON e.mgr = r.empno) SELECT lv, COUNT(*) FROM r GROUP BY lv ORDER BY lv");
await end();
await page.locator('.plan .node.op-RECURSIVE').click();
ok(/已经跑了 3 轮/.test(await text('.panel')) && (await page.locator('table.res tbody tr').count()) === 3, '递归 WITH：显示每一轮的行数');
await shot('21-递归');
await run("SELECT status, TO_CHAR(order_date, 'Q') q, COUNT(*) FROM orders GROUP BY ROLLUP (status, TO_CHAR(order_date, 'Q'))");
await end();
await page.locator('.plan .node.op-HASH_AGG').click();
ok(/∑/.test(await text('.panel')) && /HASH GROUP BY ROLLUP/.test(await text('.planview')), 'ROLLUP：分组面板标出小计');
await shot('22-ROLLUP');
await tab('语法树');
ok(/总计/.test(await text('.ast')), 'ROLLUP 的语法树');
await run('CREATE TABLE tk (id NUMBER, pr NUMBER DEFAULT 3 CHECK (pr < 9))');
ok(/已创建/.test(await text('.output')), '建表：默认值与检查约束');

await run('SELECT deptno FROM dept MINUS SELECT deptno FROM emp');
await tab('语法树');
ok(/集合运算/.test(await text('.ast')), '集合运算的语法树');
await tab('算子');
await run('SELECT /*+ LEADING(d e) USE_MERGE(e) */ d.dname, e.ename FROM dept d JOIN emp e ON e.deptno = d.deptno');
await page.getByLabel('播放进度').fill('1600');
await page.locator('.plan .node.op-MERGE_JOIN').click();
ok(/两侧指针/.test(await text('.panel')), '合并连接显示两侧指针');
await shot('17-合并连接');
const [dl] = await Promise.all([page.waitForEvent('download'), page.getByRole('button', { name: '导出 CSV' }).click()]);
ok(/DNAME,ENAME/.test(readFileSync(await dl.path(), 'utf8')), '结果导出为 CSV');
await page.getByLabel('运行历史').selectOption({ index: 2 });
ok(/MINUS/.test(await text('.bench .cm-content')), '从历史里取回 SQL');

await view('计划对比');
await page.getByRole('button', { name: '开始赛跑' }).click();
await page.waitForSelector('.verdict', { timeout: 15000 });
ok(/倍/.test(await text('.verdict')), '两套计划对比出结论', await text('.verdict'));
await shot('08-计划对比');

await view('B+ 树标本');
await page.getByLabel('动画速度').selectOption('0');
await page.getByRole('button', { name: '随机插 10 个' }).click();
await page.getByRole('button', { name: '范围扫描' }).click();
await page.waitForTimeout(300);
ok((await page.locator('.specimen .tn').count()) > 5, 'B+ 树标本可插入与扫描');
await shot('09-标本');

await view('事务实验室');
await page.getByRole('button', { name: '死锁' }).click();
for (let i = 0; i < 4; i++) await page.getByRole('button', { name: /^下一步/ }).click();
ok(/ORA-00060/.test(await text('.txgrid')), '事务实验室演示死锁');
await shot('14-事务');

await view('读计划');
ok(/隐式类型转换/.test(await text('.finds')) && (await page.locator('.xplan .node').count()) === 8, '读计划：示例画出 8 个节点并给出点评');
await shot('16-读计划');
await page.getByRole('button', { name: '取解剖台最近的计划' }).click();
ok(/MERGE JOIN/.test(await text('.xplan .planview')), '读计划：可接收解剖台的计划');

await view('数据字典');
ok(/默认 3/.test(await text('.tables')) && /PR < 9/.test(await text('.tables')), '数据字典显示默认值和检查约束');
await page.getByLabel('选择 CSV 文件').setInputFiles({ name: '城市.csv', mimeType: 'text/csv', buffer: Buffer.from([0xb3, 0xc7, 0xca, 0xd0, 0x2c, 0x6e, 0x0a, 0xb1, 0xb1, 0xbe, 0xa9, 0x2c, 0x31, 0x0a]) });
await page.waitForFunction(() => /北京/.test(document.querySelector('.tables')?.textContent ?? ''));
ok(true, '导入 GBK 编码的 CSV');
await page.getByRole('button', { name: '重置为示例数据' }).click();
await page.waitForTimeout(400);
ok((await page.locator('section.table').count()) === 6, '一键重置，恢复 6 张表');
await page.getByRole('button', { name: '看树' }).first().click();
await shot('10-数据字典');
await view('解剖台');
if (await page.locator('.labs').isHidden()) await page.getByRole('button', { name: '引导实验' }).click();
await page.getByRole('button', { name: /B\+ 树的分裂与长高/ }).click();
await page.getByRole('button', { name: '填入并运行' }).click();
ok(await page.locator('.after').isVisible(), '实验步骤自动判定通过');
await end();
await shot('11-实验');

await page.getByRole('button', { name: '← 全部实验' }).click();
await page.getByRole('button', { name: /三张订单/ }).click();
await page.getByRole('button', { name: '运行', exact: true }).click();
ok(/预算是 15/.test(await text('.after')), '闯关：原 SQL 超出预算');
await run('SELECT * FROM orders WHERE order_id IN (100, 2000, 2999)');
ok(/过关/.test(await text('.after')), '闯关：改写后过关');
await end();
await shot('15-闯关');
await page.getByRole('button', { name: '← 离开关卡' }).click();

await page.getByRole('button', { name: '切换深浅色' }).click();
await shot('12-换主题');
await page.setViewportSize({ width: 390, height: 844 });
await page.waitForTimeout(200);
const over = await page.evaluate(() => document.documentElement.scrollWidth - innerWidth);
ok(over <= 1, '手机宽度没有横向溢出', `多出 ${over}px`);
if (shots) await page.screenshot({ path: `${shots}/13-手机.png`, fullPage: true });

await browser.close();
console.log(errors.length ? '\n失败：\n' + errors.join('\n') : `\n全部通过（${pass} 项）`);
process.exit(errors.length ? 1 : 0);
