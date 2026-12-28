import type { DbDump } from '../engine';

/** 数据库内容放 IndexedDB（可能有几百 KB），小设置放 localStorage。 */
const open = () => new Promise<IDBDatabase>((ok, no) => {
  const r = indexedDB.open('sql-anatomy-lab', 1);
  r.onupgradeneeded = () => r.result.createObjectStore('kv');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
async function tx<T>(mode: IDBTransactionMode, f: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((ok, no) => {
      const t = db.transaction('kv', mode), r = f(t.objectStore('kv'));
      t.oncomplete = () => ok(r.result);
      t.onerror = t.onabort = () => no(t.error);
    });
  } finally { db.close(); }
}
export const loadDump = async (): Promise<DbDump | null> => { try { const d = await tx<DbDump>('readonly', (s) => s.get('db')); return d?.v === 1 ? d : null; } catch { return null; } };
export const saveDump = (d: DbDump) => tx('readwrite', (s) => s.put(d, 'db'));
export const clearDump = () => tx('readwrite', (s) => s.delete('db'));

export function getPref<T>(k: string, d: T): T { try { const v = localStorage.getItem('sqllab.' + k); return v === null ? d : (JSON.parse(v) as T); } catch { return d; } }
export function setPref(k: string, v: unknown) { try { localStorage.setItem('sqllab.' + k, JSON.stringify(v)); } catch { /* 隐私模式下存不了就算了 */ } }
