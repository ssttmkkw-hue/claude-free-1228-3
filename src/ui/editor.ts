import { autocompletion, type CompletionContext } from '@codemirror/autocomplete';
import { indentWithTab } from '@codemirror/commands';
import { sql, PLSQL } from '@codemirror/lang-sql';
import { HighlightStyle, syntaxHighlighting } from '@codemirror/language';
import { Prec, StateEffect, StateField } from '@codemirror/state';
import { Decoration, EditorView, keymap, type DecorationSet } from '@codemirror/view';
import { tags as T } from '@lezer/highlight';
import { basicSetup } from 'codemirror';
import { FUNCTION_NAMES, quoteName, RESERVED, type Database } from '../engine';

/** 不是保留字、但写 SQL 时常要补全的词 */
const PHRASES = ['CONNECT BY', 'START WITH', 'PRIOR', 'NOCYCLE', 'ORDER SIBLINGS BY', 'LEVEL', 'CONNECT_BY_ISLEAF', 'CONNECT_BY_ISCYCLE', 'ROWNUM', 'USING', 'WITHIN GROUP', 'PARTITION BY', 'OVER', 'PRIMARY KEY', 'MERGE INTO', 'WHEN MATCHED THEN', 'WHEN NOT MATCHED THEN', 'ROLLUP', 'CUBE', 'GROUPING SETS', 'NATURAL JOIN', 'WITH TIES', 'DEFAULT', 'CHECK', 'TRUNCATE TABLE', 'EXPLAIN PLAN FOR', 'ANALYZE TABLE', 'SYSDATE'];

const setMark = StateEffect.define<{ from: number; to: number; cls: string } | null>();
const markField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(d, tr) {
    d = d.map(tr.changes);
    if (tr.docChanged) d = Decoration.none; // 一改动就撤掉旧的错误标记
    for (const e of tr.effects) if (e.is(setMark)) d = e.value && e.value.to > e.value.from ? Decoration.set([Decoration.mark({ class: e.value.cls }).range(e.value.from, e.value.to)]) : Decoration.none;
    return d;
  },
  provide: (f) => EditorView.decorations.from(f),
});

const style = HighlightStyle.define([
  { tag: [T.keyword, T.operatorKeyword, T.modifier], color: 'var(--syn-kw)', fontWeight: '600' },
  { tag: [T.string, T.special(T.string)], color: 'var(--syn-str)' },
  { tag: [T.number, T.bool, T.null], color: 'var(--syn-num)' },
  { tag: [T.comment, T.lineComment, T.blockComment], color: 'var(--ink-3)', fontStyle: 'italic' },
  { tag: [T.typeName, T.standard(T.name)], color: 'var(--syn-fn)' },
]);

export interface Editor { view: EditorView; get(): string; set(s: string): void; mark(from: number, to: number, cls?: string): void; clear(): void; cursor(): number }

export function createEditor(parent: HTMLElement, doc: string, db: () => Database, onRun: () => void, onChange?: (s: string) => void): Editor {
  const complete = (ctx: CompletionContext) => {
    const w = ctx.matchBefore(/[\w$一-鿿]+/);
    if (!w && !ctx.explicit) return null;
    const d = db();
    const opts = [
      ...[...d.tables.values()].map((t) => ({ label: t.name.toLowerCase(), apply: quoteName(t.name), type: 'class', detail: t.comment || '表', boost: 2 })),
      ...[...new Map([...d.tables.values()].flatMap((t) => t.columns.map((c) => [c.name, { label: c.name.toLowerCase(), apply: quoteName(c.name), type: 'property', detail: `${t.name} ${c.comment ?? ''}`, boost: 1 }] as const))).values()],
      ...[...RESERVED, ...PHRASES].map((k) => ({ label: k, type: 'keyword' })),
      ...FUNCTION_NAMES.map((f) => ({ label: f, type: 'function' })),
    ];
    return { from: w?.from ?? ctx.pos, options: opts, validFor: /^[\w$一-鿿]*$/ };
  };
  const view = new EditorView({
    parent, doc,
    extensions: [
      Prec.highest(keymap.of([{ key: 'Mod-Enter', run: () => (onRun(), true) }])),
      basicSetup, keymap.of([indentWithTab]), sql({ dialect: PLSQL }), autocompletion({ override: [complete] }), syntaxHighlighting(style), markField, EditorView.lineWrapping,
      EditorView.contentAttributes.of({ 'aria-label': 'SQL 编辑器' }),
      EditorView.updateListener.of((u) => { if (u.docChanged) onChange?.(u.state.doc.toString()); }),
    ],
  });
  const clampPos = (n: number) => Math.max(0, Math.min(view.state.doc.length, n));
  return {
    view,
    get: () => view.state.doc.toString(),
    set: (s) => view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: s }, selection: { anchor: s.length } }),
    mark: (from, to, cls = 'cm-bad') => view.dispatch({ effects: setMark.of({ from: clampPos(from), to: clampPos(to), cls }) }),
    clear: () => view.dispatch({ effects: setMark.of(null) }),
    cursor: () => view.state.selection.main.head,
  };
}
