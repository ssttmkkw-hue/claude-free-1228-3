import { SqlError } from './types';

export type TokType = 'kw' | 'ident' | 'num' | 'str' | 'op' | 'hint' | 'eof';
export interface Token {
  type: TokType;
  /** 归一化文本：关键字和普通标识符转大写 */
  text: string;
  raw: string;
  pos: number;
  end: number;
}

/** 保留字：不能直接当别名或列名用。 */
export const RESERVED = new Set(
  `SELECT FROM WHERE GROUP BY HAVING ORDER INNER LEFT RIGHT FULL OUTER CROSS JOIN ON AS AND OR NOT IN IS NULL LIKE BETWEEN
  CASE WHEN THEN ELSE END DISTINCT INSERT INTO VALUES CREATE TABLE UNIQUE INDEX DROP DELETE UPDATE SET
  LIMIT OFFSET FETCH UNION INTERSECT MINUS EXCEPT ALL EXISTS WITH ASC DESC`.split(/\s+/),
);

const FULLWIDTH: Record<string, string> = {
  '，': ',', '（': '(', '）': ')', '；': ';', '＝': '=', '‘': "'", '’': "'", '“': '"', '”': '"', '＊': '*', '。': '.', '＜': '<', '＞': '>',
};

const isIdStart = (c: string) => /[A-Za-z_一-鿿]/.test(c);
const isId = (c: string) => /[A-Za-z0-9_$#一-鿿]/.test(c);

export function lex(src: string): Token[] {
  const out: Token[] = [];
  let i = 0;
  const push = (type: TokType, text: string, pos: number, end: number) =>
    out.push({ type, text, raw: src.slice(pos, end), pos, end });
  while (i < src.length) {
    const c = src[i];
    if (/\s/.test(c) || c === '　') { i++; continue; }
    if (src.startsWith('--', i)) {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (src.startsWith('/*', i)) {
      const e = src.indexOf('*/', i + 2);
      if (e < 0) throw new SqlError('注释没有结束', i, i + 2, '补上 */ 来结束这段注释。');
      if (src[i + 2] === '+') push('hint', src.slice(i + 3, e).trim().toUpperCase(), i, e + 2);
      i = e + 2;
      continue;
    }
    // q'[It's]'：自选定界符，里面的单引号不用写两遍
    if (/[qQ]/.test(c) && src[i + 1] === "'" && /[^\s']/.test(src[i + 2] ?? ' ')) {
      const open = src[i + 2], close = ({ '[': ']', '(': ')', '{': '}', '<': '>' } as Record<string, string>)[open] ?? open;
      const e = src.indexOf(close + "'", i + 3);
      if (e < 0) throw new SqlError(`q'${open} 开头的字符串没有结束`, i, src.length, `要用 ${close}' 收尾。`, 'ORA-01756');
      push('str', src.slice(i + 3, e), i, e + 2);
      i = e + 2;
      continue;
    }
    if (isIdStart(c)) {
      const s = i;
      while (i < src.length && isId(src[i])) i++;
      const up = src.slice(s, i).toUpperCase();
      push(RESERVED.has(up) ? 'kw' : 'ident', up, s, i);
      continue;
    }
    if (/[0-9]/.test(c) || (c === '.' && /[0-9]/.test(src[i + 1] ?? ''))) {
      const s = i;
      const m = /^(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?/.exec(src.slice(i))!;
      i += m[0].length;
      if (i < src.length && isIdStart(src[i]))
        throw new SqlError(`数字后面紧跟了字母“${src[i]}”`, s, i + 1, '标识符不能以数字开头；如果是字符串请加单引号。', 'ORA-00933');
      push('num', m[0], s, i);
      continue;
    }
    if (c === "'") {
      const s = i++;
      let v = '';
      for (;;) {
        if (i >= src.length)
          throw new SqlError('字符串缺少结尾的单引号', s, src.length, "每个字符串都要用一对英文单引号包住；字符串里的单引号要写成两个 ''。", 'ORA-01756');
        if (src[i] === "'") {
          if (src[i + 1] === "'") { v += "'"; i += 2; continue; }
          i++;
          break;
        }
        v += src[i++];
      }
      push('str', v, s, i);
      continue;
    }
    if (c === '"') {
      const e = src.indexOf('"', i + 1);
      if (e < 0) throw new SqlError('标识符缺少结尾的双引号', i, src.length, '双引号用来包住标识符；字符串请用单引号。', 'ORA-01740');
      push('ident', src.slice(i + 1, e), i, e + 1);
      i = e + 1;
      continue;
    }
    const two = src.slice(i, i + 2);
    if (['<=', '>=', '<>', '!=', '||'].includes(two)) {
      push('op', two === '!=' ? '<>' : two, i, i + 2);
      i += 2;
      continue;
    }
    if ('+-*/(),.;=<>'.includes(c)) { push('op', c, i, i + 1); i++; continue; }
    const fw = FULLWIDTH[c];
    if (fw)
      throw new SqlError(`这里用了中文标点“${c}”`, i, i + 1, `SQL 里要用英文标点，改成 ${fw} 即可。`, 'ORA-00911');
    throw new SqlError(`无法识别的字符“${c}”`, i, i + 1, '删掉它，或检查是不是粘贴时带进来的特殊字符。', 'ORA-00911');
  }
  push('eof', '', src.length, src.length);
  return out;
}

/** 把名字写进 SQL：保留字、小写或带特殊字符的名字要加双引号，例如从 order.csv 导入的表。 */
export const quoteName = (n: string) => (/^[A-Z_一-鿿][A-Z0-9_$#一-鿿]*$/.test(n) && !RESERVED.has(n) ? n.toLowerCase() : `"${n}"`);
