import { describe, expect, it } from 'vitest';
import { BPlusTree, BufferPool, cmpEntry, type Bound, type Entry } from '../src/engine';

let seed = 7;
const rnd = (n: number) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
const mk = (n: number) => { let id = 1; return new BPlusTree(n, () => id++); };
const run = (g: Iterable<unknown>) => [...g];
const scan = (t: BPlusTree, lo?: Bound, hi?: Bound, desc = false) => { const o: Entry[] = []; for (const e of t.scan(lo, hi, desc)) if (e.b === 'entry') o.push(e.entry); return o; };

describe('B+ 树', () => {
  it.each([3, 4, 5, 32])('随机插入、删除后保持不变式（容量 %i）', (cap) => {
    const t = mk(cap);
    const live: Entry[] = [];
    for (let i = 0; i < 1200; i++) {
      if (live.length && rnd(4) === 0) { const [e] = live.splice(rnd(live.length), 1); run(t.delete(e)); }
      else { const e = { key: [rnd(200), rnd(5) === 0 ? null : 'k' + rnd(9)], rid: i }; live.push(e); run(t.insert(e)); }
      if (i % 50 === 0) expect(t.check()).toEqual([]);
    }
    expect(t.check()).toEqual([]);
    expect([...t.all()]).toEqual([...live].sort(cmpEntry));
    // 正反向范围扫描都与暴力过滤一致，覆盖开闭区间
    for (let k = 0; k < 200; k++) {
      const a = rnd(210), b = a + rnd(30), li = !rnd(2), hi = !rnd(2);
      const want = live.filter((e) => { const v = e.key[0] as number; return (li ? v >= a : v > a) && (hi ? v <= b : v < b); }).sort(cmpEntry);
      expect(scan(t, { key: [a], inc: li }, { key: [b], inc: hi })).toEqual(want);
      expect(scan(t, { key: [a], inc: li }, { key: [b], inc: hi }, true)).toEqual(want.reverse());
    }
  });
  it.each([0, 1, 2, 28, 29, 1000])('批量建树 %i 条', (n) => {
    let id = 1;
    const t = BPlusTree.build(Array.from({ length: n }, (_, i) => ({ key: [n - i], rid: i })), 32, () => id++);
    expect(t.check()).toEqual([]);
    expect([...t.all()].length).toBe(n);
  });
  it('递增插入走 90-10 分裂，叶子保持装满', () => {
    const t = mk(4);
    for (let i = 0; i < 40; i++) run(t.insert({ key: [i], rid: i }));
    const sizes = [...t.leaves()].map((l) => l.entries.length);
    expect(sizes.slice(0, -1).every((s) => s === 4)).toBe(true);
  });
  it('根分裂时树长高一层', () => {
    const t = mk(3);
    const evs = [5, 1, 9, 3].flatMap((k) => [...t.insert({ key: [k], rid: k })]);
    expect(evs.map((e) => e.b)).toContain('grow');
    expect(t.height).toBe(2);
  });
});

describe('LRU 缓冲池', () => {
  it('淘汰最久未用的块', () => {
    const p = new BufferPool(3);
    [1, 2, 3, 1].forEach((x) => p.access(x));
    expect(p.access(4)).toMatchObject({ hit: false, evicted: 2 });
    expect(p.order()).toEqual([3, 1, 4]);
    expect([p.logical, p.physical]).toEqual([5, 4]);
  });
  it('淘汰脏块时写盘', () => {
    const p = new BufferPool(1);
    p.access(1, true);
    expect(p.access(2).flushed).toBe(true);
    expect(p.writes).toBe(1);
  });
});
