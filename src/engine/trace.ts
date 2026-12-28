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
  /** 合并连接比较两侧当前的键：c < 0 左边前进，c > 0 右边前进，0 匹配 */
  | { t: 'merge'; op: number; l: string; r: string; c: number }
  | { t: 'stop'; op: number; n: number }
  /** 递归 WITH 开始新的一轮：n 是第几轮，rows 是上一轮留下的行数 */
  | { t: 'level'; op: number; n: number; rows: number }
  | { t: 'dml'; op: number; table: string; rid: number; action: '插入' | '删除' | '更新'; row: Row };

export const HASH_BUCKETS = 16;
/** 多列键拼成一个字符串。值里的分隔符要转义，否则 ('a|b','c') 和 ('a','b|c') 会被当成同一个键。 */
export function hashKey(vals: Value[]): string {
  return vals.map((v) => (typeof v === 'number' ? '#' + v : v === null ? '␀' : v.replace(/[\\|#␀]/g, '\\$&'))).join('|');
}
/** 给人看的键：去掉类型标记和转义。 */
export const showKey = (key: string) => key.replace(/\\?([\\|#␀])/g, (m, c) => (m.length > 1 ? c : c === '#' ? '' : c === '|' ? ', ' : 'NULL'));
export function bucketOf(key: string): number {
  let h = 2166136261;
  for (let i = 0; i < key.length; i++) h = Math.imul(h ^ key.charCodeAt(i), 16777619);
  h ^= h >>> 13;
  return (h >>> 0) % HASH_BUCKETS;
}
