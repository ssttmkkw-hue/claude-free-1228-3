import { isDate } from './format';
import type { ColType, Column, Row, Value } from './types';

/** 按 RFC 4180 切分：引号内可以有逗号、换行和成对的引号。分隔符自动识别。 */
export function splitCsv(text: string): string[][] {
  text = text.replace(/^﻿/, '');
  const first = text.slice(0, text.search(/\r?\n|$/));
  const sep = [',', '\t', ';', '，'].map((s) => [s, first.split(s).length] as const).sort((a, b) => b[1] - a[1])[0][0];
  const rows: string[][] = [];
  let row: string[] = [], cell = '', quoted = false;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c !== '"') cell += c;
      else if (text[i + 1] === '"') { cell += '"'; i++; }
      else quoted = false;
    } else if (c === '"' && cell.trim() === '') { quoted = true; cell = ''; }
    else if (c === sep) { row.push(cell); cell = ''; }
    else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell); rows.push(row); row = []; cell = '';
    } else cell += c;
  }
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  return rows.filter((r) => r.some((c) => c.trim() !== ''));
}

const asDate = (s: string): string | null => {
  const m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[ T]00:00(?::00)?)?$/.exec(s);
  const d = m && `${m[1]}-${m[2].padStart(2, '0')}-${m[3].padStart(2, '0')}`;
  return d && isDate(d) ? d : null;
};
// 前导零说明它是编号而不是数量（工号、邮编），按字符串保存；过长的数字也会丢精度
const isNum = (s: string) => /^-?(0|[1-9]\d*)(\.\d+)?$/.test(s) && s.replace(/\D/g, '').length <= 15;

export const cleanName = (s: string, fallback: string) => {
  const n = s.trim().toUpperCase().replace(/[^A-Z0-9_$#一-鿿]+/g, '_').replace(/^_+|_+$/g, '');
  return !n ? fallback : /^[A-Z一-鿿]/.test(n) ? n : 'C_' + n;
};

/** 第一行当表头，逐列推断类型：全是数字、全是日期，否则就是字符串。 */
export function inferCsv(text: string): { columns: Column[]; rows: Row[] } {
  const [head, ...body] = splitCsv(text);
  if (!head || !body.length) throw new Error('至少需要一行表头和一行数据。');
  if (head.length > 60) throw new Error(`一共 ${head.length} 列，太多了，最多 60 列。`);
  const used = new Set<string>();
  const columns = head.map((h, i): Column => {
    let name = cleanName(h, `COL${i + 1}`);
    for (let k = 2, base = name; used.has(name); k++) name = `${base}_${k}`;
    used.add(name);
    const vals = body.map((r) => (r[i] ?? '').trim()).filter((v) => v !== '');
    const type: ColType = vals.length && vals.every(isNum) ? 'NUMBER' : vals.length && vals.every(asDate) ? 'DATE' : 'VARCHAR2';
    const size = type === 'VARCHAR2' ? Math.max(10, vals.reduce((m, v) => Math.max(m, [...v].length), 0)) : 7;
    return { name, type, size, notNull: vals.length === body.length, comment: h.trim().toUpperCase() === name ? '' : h.trim() };
  });
  const rows = body.map((r) => columns.map((c, i): Value => { const v = (r[i] ?? '').trim(); return v === '' ? null : c.type === 'NUMBER' ? Number(v) : c.type === 'DATE' ? asDate(v) : v; }));
  return { columns, rows };
}

/** 中文 Excel 默认导出 GBK：先按 UTF-8 严格解码，失败再退回 GB18030。 */
export function decodeText(buf: ArrayBuffer | Uint8Array): string {
  try { return new TextDecoder('utf-8', { fatal: true }).decode(buf); } catch { return new TextDecoder('gb18030').decode(buf); }
}

/** 写成 CSV：含分隔符、引号、换行或首尾空白的格子加引号，NULL 留空。 */
export function toCsv(columns: { name: string }[], rows: Row[], sep = ','): string {
  const cell = (v: Value) => { const s = v === null ? '' : String(v); return s.includes(sep) || /["\r\n]|^\s|\s$/.test(s) ? `"${s.replace(/"/g, '""')}"` : s; };
  return [columns.map((c) => c.name), ...rows].map((r) => r.map(cell).join(sep)).join('\r\n') + '\r\n';
}
