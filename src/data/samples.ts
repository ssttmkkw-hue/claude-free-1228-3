import { Database, type Column, type ColType, type Row } from '../engine';

/** 固定种子的伪随机数：每次重置得到完全相同的数据，实验结论才能复现。 */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
const col = (name: string, type: ColType, size: number, comment: string, notNull = false): Column => ({ name, type, size, comment, notNull });
const day = (base: string, n: number) => new Date(Date.parse(base + 'T00:00:00Z') + n * 864e5).toISOString().slice(0, 10);

const SURNAMES = '王李张刘陈杨黄赵吴周徐孙马朱胡郭何高林罗郑梁谢宋唐许韩冯邓曹彭曾肖田董袁潘于蒋蔡余杜叶程苏魏吕丁任沈'.split('');
const GIVEN = '伟芳娜敏静磊洋艳勇军杰娟涛明超霞平刚桂兰欣怡梓涵浩宇轩晨曦子墨雨桐嘉豪思远若溪一诺俊熙可馨文博佳琪'.split('');

export function buildSamples(pool?: number): Database {
  const db = new Database(pool);
  const r = rng(20241228);
  const pick = <T>(xs: T[]) => xs[Math.floor(r() * xs.length)];
  const int = (a: number, b: number) => a + Math.floor(r() * (b - a + 1));
  const name = () => pick(SURNAMES) + pick(GIVEN) + (r() < 0.6 ? pick(GIVEN) : '');

  // ---------- 商店订单 ----------
  const cities = ['上海', '北京', '广州', '深圳', '杭州', '成都', '武汉', '南京', '西安', '苏州', '重庆', '长沙'];
  db.createTable('CUSTOMERS', [
    col('CUSTOMER_ID', 'NUMBER', 6, '客户编号', true), col('NAME', 'VARCHAR2', 20, '姓名', true), col('CITY', 'VARCHAR2', 20, '城市'),
    col('PHONE', 'VARCHAR2', 11, '手机号（字符串）'), col('LEVEL_NO', 'NUMBER', 2, '会员等级 1~5'), col('CREATED', 'DATE', 7, '注册日期'),
  ], ['CUSTOMER_ID'], [], '客户');
  const phones = new Set<string>();
  const phone = () => { for (;;) { const p = '1' + pick(['38', '39', '50', '86', '77']) + String(int(0, 99999999)).padStart(8, '0'); if (!phones.has(p)) { phones.add(p); return p; } } };
  db.load('CUSTOMERS', Array.from({ length: 400 }, (_, i): Row => [i + 1, name(), r() < 0.03 ? null : pick(cities), phone(), Math.min(5, 1 + Math.floor(-Math.log(1 - r()) * 1.3)), day('2021-01-01', Math.floor(i * 3.2) + int(0, 20))]));

  const cats: [string, string[], number, number][] = [
    ['数码', ['机械键盘', '无线鼠标', '显示器', '移动硬盘', '降噪耳机', '平板支架', '摄像头', '路由器', '充电宝', '扩展坞'], 59, 2999],
    ['图书', ['数据库系统概念', '算法导论', '设计模式', '深入理解计算机系统', '重构', '代码大全', '人月神话', '高性能 MySQL', '编译原理', '数据密集型应用'], 39, 169],
    ['食品', ['挂耳咖啡', '坚果礼盒', '燕麦片', '龙井茶', '黑巧克力', '苏打饼干', '蜂蜜', '牛肉干', '柠檬片', '果蔬脆'], 15, 268],
    ['家居', ['护眼台灯', '人体工学椅', '记忆枕', '收纳箱', '香薰机', '保温杯', '桌垫', '绿植盆栽', '挂钟', '加湿器'], 25, 1599],
    ['运动', ['瑜伽垫', '跑鞋', '哑铃', '跳绳', '护膝', '泳镜', '羽毛球拍', '登山包', '速干衣', '筋膜枪'], 19, 899],
    ['文具', ['钢笔', '笔记本', '便签', '荧光笔', '文件夹', '订书机', '马克笔', '日程本', '橡皮', '直尺'], 3, 199],
  ];
  db.createTable('PRODUCTS', [
    col('PRODUCT_ID', 'NUMBER', 6, '商品编号', true), col('NAME', 'VARCHAR2', 40, '商品名', true), col('CATEGORY', 'VARCHAR2', 10, '类目', true),
    col('PRICE', 'NUMBER', 6, '单价', true), col('STOCK', 'NUMBER', 6, '库存'),
  ], ['PRODUCT_ID'], [], '商品');
  let pid = 0;
  const prices: number[] = [];
  db.load('PRODUCTS', cats.flatMap(([c, names, lo, hi]) => names.map((n): Row => { const p = Math.round(lo + r() ** 2 * (hi - lo)); prices.push(p); return [++pid, n, c, p, int(0, 500)]; })));

  db.createTable('ORDERS', [
    col('ORDER_ID', 'NUMBER', 6, '订单号', true), col('CUSTOMER_ID', 'NUMBER', 6, '客户编号', true), col('ORDER_DATE', 'DATE', 7, '下单日期', true),
    col('STATUS', 'VARCHAR2', 10, '状态（分布倾斜）', true), col('AMOUNT', 'NUMBER', 8, '金额', true), col('REMARK', 'VARCHAR2', 40, '备注'),
  ], ['ORDER_ID'], [], '订单');
  db.createTable('ORDER_ITEMS', [
    col('ORDER_ID', 'NUMBER', 6, '订单号', true), col('LINE_NO', 'NUMBER', 3, '行号', true), col('PRODUCT_ID', 'NUMBER', 6, '商品编号', true),
    col('QTY', 'NUMBER', 4, '数量', true), col('PRICE', 'NUMBER', 6, '成交单价', true),
  ], ['ORDER_ID', 'LINE_NO'], [], '订单明细');
  const orders: Row[] = [], items: Row[] = [];
  const remarks = ['请工作日送达', '放门口即可', '需要开发票', '礼物包装', '请尽快发货'];
  for (let i = 1; i <= 3000; i++) {
    let amount = 0;
    const n = 1 + Math.floor(r() ** 2 * 3);
    for (let k = 1; k <= n; k++) { const p = int(1, pid), q = 1 + Math.floor(r() ** 3 * 5); items.push([i, k, p, q, prices[p - 1]]); amount += q * prices[p - 1]; }
    const x = r();
    const status = x < 0.9 ? '已完成' : x < 0.95 ? '已发货' : x < 0.98 ? '待付款' : x < 0.993 ? '已取消' : '退款中';
    // 订单号与日期同步增长，所以日期索引的聚簇因子很好；客户则完全随机
    orders.push([i, int(1, 380), day('2024-01-01', Math.floor((i / 3000) * 360) + int(0, 2)), status, amount, r() < 0.15 ? pick(remarks) : null]);
  }
  db.load('ORDERS', orders);
  db.load('ORDER_ITEMS', items);
  db.createIndex('IDX_ORDERS_DATE', 'ORDERS', ['ORDER_DATE']);

  // ---------- 员工部门 ----------
  db.createTable('DEPT', [col('DEPTNO', 'NUMBER', 4, '部门编号', true), col('DNAME', 'VARCHAR2', 20, '部门名', true), col('LOC', 'VARCHAR2', 20, '所在地')], ['DEPTNO'], [], '部门');
  const depts: Row[] = [[10, '总裁办', '北京'], [20, '研发中心', '上海'], [30, '销售部', '广州'], [40, '运维部', '上海'], [50, '财务部', '北京'], [60, '人力资源部', '北京'], [70, '产品部', '杭州'], [80, '战略规划部', '深圳']];
  db.load('DEPT', depts);
  db.createTable('EMP', [
    col('EMPNO', 'NUMBER', 6, '工号', true), col('ENAME', 'VARCHAR2', 20, '姓名', true), col('JOB', 'VARCHAR2', 20, '职位', true), col('MGR', 'NUMBER', 6, '上级工号'),
    col('HIREDATE', 'DATE', 7, '入职日期', true), col('SAL', 'NUMBER', 8, '月薪', true), col('COMM', 'NUMBER', 8, '奖金（仅销售）'), col('DEPTNO', 'NUMBER', 4, '部门编号'), col('PHONE', 'VARCHAR2', 11, '手机号（字符串）'),
  ], ['EMPNO'], [], '员工');
  const jobs: Record<number, [string, number, number][]> = {
    20: [['开发工程师', 12000, 32000], ['测试工程师', 10000, 22000], ['架构师', 35000, 60000]], 30: [['销售代表', 7000, 15000], ['大客户经理', 14000, 28000]],
    40: [['运维工程师', 11000, 25000], ['DBA', 18000, 40000]], 50: [['会计', 8000, 16000], ['出纳', 7000, 11000]], 60: [['招聘专员', 7500, 14000]], 70: [['产品经理', 15000, 35000]],
  };
  const emp: Row[] = [[1001, '周明远', '总裁', null, '2010-03-01', 88000, null, 10, '13800000001']];
  phones.add('13800000001');
  const heads: Record<number, number> = {};
  for (const d of [20, 30, 40, 50, 60, 70]) {
    const no = 1001 + emp.length;
    heads[d] = no;
    emp.push([no, name(), '部门经理', 1001, day('2012-01-01', int(0, 900)), int(38, 62) * 1000, null, d, phone()]);
  }
  for (let i = emp.length; i < 600; i++) {
    const x = r();
    const d = x < 0.42 ? 20 : x < 0.7 ? 30 : x < 0.82 ? 40 : x < 0.88 ? 50 : x < 0.93 ? 60 : 70;
    const [job, lo, hi] = pick(jobs[d]);
    const probation = r() < 0.015; // 少数新人还没分配部门，用来演示外连接
    emp.push([1001 + i, name(), job, heads[d], day('2013-01-01', Math.floor((i / 600) * 4100) + int(0, 60)), Math.round((lo + r() ** 1.5 * (hi - lo)) / 100) * 100, d === 30 ? int(0, 60) * 100 : null, probation ? null : d, phone()]);
  }
  db.load('EMP', emp);
  db.createIndex('IDX_EMP_DEPT', 'EMP', ['DEPTNO']);
  db.createIndex('IDX_EMP_PHONE', 'EMP', ['PHONE'], true);

  for (const n of db.indexes.keys()) db.rebuildIndex(n);
  db.analyze();
  db.pool.flush(); // 建库时碰过的块不算数，让用户从空缓冲池开始
  return db;
}
