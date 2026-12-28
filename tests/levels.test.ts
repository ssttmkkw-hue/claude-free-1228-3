import { describe, expect, it } from 'vitest';
import { judge, LEVELS } from '../src/data/levels';
import { buildSamples } from '../src/data/samples';

describe('慢查询闯关', () => {
  it.each(LEVELS.map((l) => [l.title, l] as const))('%s：原 SQL 不过关，参考答案过关', (_, l) => {
    const db = buildSamples(), base = new Set(db.indexes.keys());
    const a = judge(l, db.run(l.sql), db, base)!;
    expect(a.ok).toBe(false);
    expect(a.reads).toBeGreaterThan(l.budget * 1.5);
    const b = judge(l, db.runScript(l.answer).at(-1)!, db, base)!;
    expect(b, b.text).toMatchObject({ ok: true });
  });
  it('结果不对时不算过关', () => {
    const db = buildSamples();
    expect(judge(LEVELS[0], db.run('select count(*) from dept'), db, new Set(db.indexes.keys()))!.text).toMatch('不一样');
  });
});
