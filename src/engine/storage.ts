import type { Row, Value } from './types';

/** 数据块大小（字节）。取 1 KB 是为了让几千行的表也能摊开成一百来块，看得清楚。 */
export const BLOCK_SIZE = 1024;
const BLOCK_HEADER = 48;
const ROW_HEADER = 5;

export interface HeapPage { id: number; rows: (Row | null)[]; used: number }

/** 行地址：块号与槽号压进一个数字，方便比较和存放。 */
export const makeRid = (page: number, slot: number) => page * 1000 + slot;
export const ridPage = (rid: number) => Math.floor(rid / 1000);
export const ridSlot = (rid: number) => rid % 1000;

/** 粗略估算一个值占的字节数；汉字按 3 字节（UTF-8）计。 */
export function valueBytes(v: Value): number {
  if (v === null) return 1;
  if (typeof v === 'number') return 2 + Math.ceil(String(Math.abs(v)).replace('.', '').length / 2);
  let n = 1;
  for (const c of v) n += c.charCodeAt(0) < 128 ? 1 : 3;
  return n;
}
export const rowBytes = (r: Row) => ROW_HEADER + r.reduce<number>((s, v) => s + valueBytes(v), 0);
export const newHeapPage = (id: number): HeapPage => ({ id, rows: [], used: BLOCK_HEADER });
export const fits = (p: HeapPage, bytes: number) => (p.used + bytes <= BLOCK_SIZE && p.rows.length < 900) || p.rows.length === 0;

export interface PoolAccess { hit: boolean; frame: number; evicted?: number; flushed?: boolean }

/**
 * LRU 缓冲池。只模拟「哪些块在内存里」，块的内容仍由目录对象持有。
 * Map 的插入顺序就是 LRU 链：最前面最久未用，最后面最近使用。
 */
export class BufferPool {
  frames: (number | null)[];
  private lru = new Map<number, number>();
  private dirty = new Set<number>();
  logical = 0;
  physical = 0;
  writes = 0;
  constructor(public capacity: number) {
    this.frames = Array(capacity).fill(null);
  }

  access(page: number, write = false): PoolAccess {
    this.logical++;
    if (write) this.dirty.add(page);
    const f = this.lru.get(page);
    if (f !== undefined) {
      this.lru.delete(page);
      this.lru.set(page, f);
      return { hit: true, frame: f };
    }
    this.physical++;
    let frame = this.frames.indexOf(null);
    let evicted: number | undefined;
    let flushed = false;
    if (frame < 0) {
      [evicted, frame] = this.lru.entries().next().value!;
      this.lru.delete(evicted);
      if (this.dirty.delete(evicted)) { flushed = true; this.writes++; }
    }
    this.frames[frame] = page;
    this.lru.set(page, frame);
    return { hit: false, frame, evicted, flushed };
  }

  /** 从最久未用到最近使用的块号。 */
  order(): number[] { return [...this.lru.keys()]; }
  has(page: number) { return this.lru.has(page); }
  flush() {
    this.writes += this.dirty.size;
    this.dirty.clear();
    this.lru.clear();
    this.frames.fill(null);
  }
  /** 表或索引被删除时，把它的块请出缓冲池。 */
  discard(pages: Iterable<number>) {
    for (const p of pages) {
      const f = this.lru.get(p);
      if (f !== undefined) { this.frames[f] = null; this.lru.delete(p); }
      this.dirty.delete(p);
    }
  }
}
