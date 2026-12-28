import type { BtEvent } from './btree';
import type { Row, Value } from './types';

/** 执行过程中的原子事件。算子（生成器）逐个吐出，播放器逐个重放。 */
export type Ev =
  | { t: 'open'; op: number }
  | { t: 'close'; op: number }
  | { t: 'page'; op: number; page: number; obj: string; kind: 'heap' | 'index'; hit: boolean; frame: number; evicted?: number; flushed?: boolean; write?: boolean }
  | { t: 'row'; op: number; row: Row }
  | { t: 'skip'; op: number; row: Row }
  | { t: 'bt'; op: number; index: string; ev: BtEvent }
  | { t: 'build'; op: number; bucket: number; key: string }
  | { t: 'probe'; op: number; bucket: number; key: string; found: number }
  | { t: 'group'; op: number; key: string; fresh: boolean; n: number }
  | { t: 'sort'; op: number; n: number; done: boolean }
  | { t: 'stop'; op: number; n: number }
  | { t: 'dml'; op: number; table: string; rid: number; action: '插入' | '删除' | '更新'; row: Row };

export const HASH_BUCKETS = 16;
export function hashKey(vals: Value[]): string {
  return vals.map((v) => (typeof v === 'number' ? '#' + v : String(v))).join('|');
}
export function bucketOf(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  h ^= h >>> 13;
  return (h >>> 0) % HASH_BUCKETS;
}
