/** 日期与数字的格式串，以及正则写法的转换。认不出来的格式一律报错：悄悄给出错误结果比报错更糟。 */
import { cleanNumber, SqlError, today } from './types';

const DAY = 86400000;
export const toDay = (s: string) => Date.parse(s + 'T00:00:00Z') / DAY;
/** 天数转日期；超出四位数年份时报错，否则会得到 RangeError 或 '+012345-…' 这样的怪值。 */
export const fromDay = (n: number): string => {
  const d = new Date(n * DAY), y = d.getUTCFullYear();
  if (!(y >= 1 && y <= 9999)) throw new SqlError('日期超出范围，年份要在 1 到 9999 之间', 0, 1, '检查加减的天数或月数是不是写大了。', 'ORA-01841');
  return d.toISOString().slice(0, 10);
};
export function isDate(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const d = new Date(s + 'T00:00:00Z');
  return !isNaN(+d) && d.toISOString().slice(0, 10) === s;
}
const parts = (s: string) => s.split('-').map(Number) as [number, number, number];
const ymd = (y: number, m: number, d = 1) => `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
const jan1 = (s: string) => toDay(s.slice(0, 4) + '-01-01');
/** 星期几，0 是星期日 */
export const weekday = (s: string) => (((toDay(s) + 4) % 7) + 7) % 7;
const WD = '日一二三四五六';
const MONTHS = ['JAN', 'FEB', 'MAR', 'APR', 'MAY', 'JUN', 'JUL', 'AUG', 'SEP', 'OCT', 'NOV', 'DEC'];

const DATE_FMT = /"([^"]*)"|SYYYY|YYYY|RRRR|YYY|YY|RR|Y|MONTH|MON|MM|DDD|DD|DAY|DY|D|HH24|HH12|HH|MI|SS|AM|PM|IYYY|IW|WW|W|Q|FM|[A-Z]+|[^A-Z"]+|"/gi;

/** 日期转文字。这里的 DATE 不含时间，时分秒一律是零点。 */
export function dateToChar(v: string, fmt = 'YYYY-MM-DD'): string {
  const [y, m, d] = v.split('-');
  const doy = toDay(v) - jan1(v) + 1;
  // ISO 周：以本周的星期四所在的年份为准
  const thu = fromDay(toDay(v) - ((weekday(v) + 6) % 7) + 3);
  let fm = false;
  const n = (s: string | number, w = 0) => (fm ? String(Number(s)) : String(s).padStart(w, '0'));
  return fmt.replace(DATE_FMT, (x, lit?: string) => {
    if (lit !== undefined) return lit;
    switch (x.toUpperCase()) {
      case 'FM': fm = !fm; return '';
      case 'YYYY': case 'RRRR': case 'SYYYY': return y;
      case 'YYY': return y.slice(1);
      case 'YY': case 'RR': return y.slice(2);
      case 'Y': return y.slice(3);
      case 'MM': return n(m);
      case 'MON': case 'MONTH': return `${Number(m)}月`;
      case 'DDD': return n(doy, 3);
      case 'DD': return n(d);
      case 'D': return String(weekday(v) + 1);
      case 'DAY': return '星期' + WD[weekday(v)];
      case 'DY': return WD[weekday(v)];
      case 'Q': return String(Math.ceil(Number(m) / 3));
      case 'W': return String(Math.ceil(Number(d) / 7));
      case 'WW': return n(Math.ceil(doy / 7), 2);
      case 'IW': return n(Math.floor((toDay(thu) - jan1(thu)) / 7) + 1, 2);
      case 'IYYY': return thu.slice(0, 4);
      case 'HH24': case 'MI': case 'SS': return n('00');
      case 'HH': case 'HH12': return '12';
      case 'AM': case 'PM': return '上午';
    }
    if (/^[A-Z"]/i.test(x)) throw new SqlError(`日期格式里不认识 ${x}`, 0, 1, '常用的有 YYYY、MM、DD、DAY、Q、WW、HH24、MI、SS；想原样输出文字，用双引号包住。', 'ORA-01821');
    return x;
  });
}

/** 文字转日期。没给格式时接受几种常见写法；给了格式就严格照着格式读。 */
export function charToDate(src: string, fmt?: string): string {
  const s = src.trim();
  const bad = (m: string, hint: string, code = 'ORA-01861'): never => { throw new SqlError(m, 0, 1, hint, code); };
  if (fmt === undefined) {
    let t = s.replace(/[/.]/g, '-');
    if (/^\d{8}$/.test(t)) t = ymd(+t.slice(0, 4), +t.slice(4, 6), +t.slice(6));
    if (/^\d{4}-\d{2}$/.test(t)) t += '-01';
    if (!isDate(t)) bad(`“${src}”无法转换成日期`, '支持 2024-01-31、2024/01/31、20240131；其他写法要在第二个参数里给出格式。');
    return t;
  }
  const now = today();
  let [y, m, d] = [Number(now.slice(0, 4)), Number(now.slice(5, 7)), 1], doy = 0, i = 0;
  for (const [x, lit] of fmt.matchAll(DATE_FMT)) {
    const num = (w: number) => {
      const g = new RegExp(`^\\d{1,${w}}`).exec(s.slice(i));
      if (!g) return bad(`“${src}”和格式 ${fmt} 对不上：${x} 的位置${i < s.length ? `是“${s.slice(i, i + 4)}”` : '已经没有内容了'}`, '格式要和字符串逐段对应，例如 TO_DATE(\'31/01/2024\', \'DD/MM/YYYY\')。', i < s.length ? 'ORA-01858' : 'ORA-01840');
      i += g[0].length;
      return Number(g[0]);
    };
    if (lit !== undefined) { if (s.startsWith(lit, i)) i += lit.length; else bad(`“${src}”里没有格式要求的“${lit}”`, ''); continue; }
    switch (x.toUpperCase()) {
      case 'FM': break;
      case 'YYYY': case 'SYYYY': y = num(4); break;
      case 'RRRR': case 'RR': { const k = num(x.length); y = k < 50 ? 2000 + k : k < 100 ? 1900 + k : k; break; }
      case 'YY': y = Math.floor(y / 100) * 100 + num(2); break;
      case 'MM': m = num(2); break;
      case 'MON': case 'MONTH': {
        const g = /^(\d{1,2})\s*月|^([A-Z]{3,9})/i.exec(s.slice(i)), k = g?.[1] ? Number(g[1]) : g ? MONTHS.indexOf(g[2].slice(0, 3).toUpperCase()) + 1 : 0;
        if (!g || !k) bad(`“${src}”里的月份无法识别`, '写成 5月 或 MAY。', 'ORA-01843');
        m = k; i += g![0].length; break;
      }
      case 'DDD': doy = num(3); break;
      case 'DD': d = num(2); break;
      case 'HH24': if (num(2) > 23) bad('小时要在 0 到 23 之间', '', 'ORA-01850'); break;
      case 'HH': case 'HH12': num(2); break;
      case 'MI': case 'SS': if (num(2) > 59) bad('分钟和秒要在 0 到 59 之间', '', 'ORA-01851'); break;
      default:
        if (/^[A-Z"]/i.test(x)) bad(`TO_DATE 的格式里不能用 ${x}`, '可以用 YYYY、MM、DD、MON、HH24、MI、SS 和分隔符。', 'ORA-01821');
        // 分隔符彼此通用，也可以省略，和 Oracle 一样宽松；汉字之类的文字必须一致
        for (const c of x) { if (s[i] === c) i++; else if (/[\s\-/.,:;]/.test(c)) { if (/[\s\-/.,:;]/.test(s[i] ?? '')) i++; } else bad(`“${src}”和格式 ${fmt} 对不上`, `格式里有“${c}”，字符串里没有。`); }
    }
  }
  if (i < s.length) bad(`“${src}”比格式 ${fmt} 长，多出“${s.slice(i)}”`, '把格式补完整，例如带时间的字符串要加上 HH24:MI:SS。', 'ORA-01830');
  if (m < 1 || m > 12) bad(`“${src}”里的月份是 ${m}，要在 1 到 12 之间`, '检查格式里 MM 和 DD 的先后。', 'ORA-01843');
  const out = doy ? fromDay(toDay(ymd(y, 1)) + doy - 1) : ymd(y, m, d);
  if (!isDate(out) || (doy && Number(out.slice(0, 4)) !== y)) bad(`“${src}”不是有效日期`, '', 'ORA-01847');
  return out;
}

/** 各种截断单位的起点。 */
export function truncDate(v: string, fmt = 'DD'): string {
  const [y, m] = parts(v), day = toDay(v);
  switch (fmt.toUpperCase()) {
    case 'DD': case 'DDD': case 'J': return v;
    case 'YYYY': case 'SYYYY': case 'YYY': case 'YY': case 'Y': case 'YEAR': case 'RRRR': return ymd(y, 1);
    case 'Q': return ymd(y, Math.floor((m - 1) / 3) * 3 + 1);
    case 'MM': case 'MON': case 'MONTH': case 'RM': return ymd(y, m);
    case 'D': case 'DY': case 'DAY': return fromDay(day - weekday(v)); // 一周从星期日开始
    case 'IW': return fromDay(day - ((weekday(v) + 6) % 7));
    case 'WW': return fromDay(day - ((day - jan1(v)) % 7));
    case 'W': return fromDay(day - ((parts(v)[2] - 1) % 7));
  }
  throw new SqlError(`不认识的日期单位 '${fmt}'`, 0, 1, "可以用 'YYYY'、'Q'、'MM'、'DAY'（本周日）、'IW'（本周一）、'DD'。", 'ORA-01898');
}
export function roundDate(v: string, fmt = 'DD'): string {
  const lo = truncDate(v, fmt), [y, m, d] = parts(v), [ly, lm] = parts(lo);
  const month = (k: number) => ymd(ly + Math.floor((lm - 1 + k) / 12), ((lm - 1 + k) % 12) + 1);
  switch (fmt.toUpperCase()) {
    case 'DD': case 'DDD': case 'J': return v;
    case 'Q': return m - lm === 2 || (m - lm === 1 && d >= 16) ? month(3) : lo;
    case 'MM': case 'MON': case 'MONTH': case 'RM': return d >= 16 ? month(1) : lo;
    case 'D': case 'DY': case 'DAY': case 'IW': case 'WW': case 'W': return toDay(v) - toDay(lo) >= 4 ? fromDay(toDay(lo) + 7) : lo;
    default: return m >= 7 ? ymd(y + 1, 1) : lo;
  }
}

/** 四舍五入到指定小数位，避开 1.005 这类二进制误差。 */
export const roundNum = (n: number, d = 0): number => { const p = 10 ** Math.trunc(d); return cleanNumber((Math.sign(n) * Math.round(cleanNumber(Math.abs(n) * p))) / p) || 0; };

/** 数字转文字。省略了 Oracle 在正数前面留的那个空格。 */
export function numToChar(v: number, fmt: string): string {
  const m = /^(FM)?([S$L]?)([09,G]*)(?:[.D]([09]*))?(MI)?$/i.exec(fmt.trim());
  if (!m || !/[09]/.test(m[3] + (m[4] ?? ''))) throw new SqlError(`数字格式 ${fmt} 无法识别`, 0, 1, "用 9 和 0 表示数位，例如 TO_CHAR(sal, 'FM999,990.00')。", 'ORA-01481');
  const [, fm, lead, int, frac = '', mi] = m, ds = int.replace(/[,G]/gi, '');
  let [ip, fp = ''] = Math.abs(roundNum(v, frac.length)).toFixed(frac.length).split('.');
  if (ip === '0' && !ds.includes('0')) ip = frac ? '' : '0';
  if (ip.length > Math.max(ds.length, ip === '0' ? 1 : 0)) return '#'.repeat(fmt.replace(/^FM/i, '').length + 1); // 位数不够时 Oracle 也是输出一串 #
  if (ds.includes('0')) ip = ip.padStart(ds.length - ds.indexOf('0'), '0');
  if (/[,G]/i.test(int)) ip = ip.replace(/\B(?=(\d{3})+$)/g, ',');
  if (fm) { const keep = frac.lastIndexOf('0') + 1; while (fp.length > keep && fp.endsWith('0')) fp = fp.slice(0, -1); }
  const neg = v < 0 && /[1-9]/.test(ip + fp), sign = neg ? '-' : lead.toUpperCase() === 'S' ? '+' : '';
  return (mi ? '' : sign) + (lead === '$' ? '$' : lead.toUpperCase() === 'L' ? '¥' : '') + ip + (m[4] !== undefined ? '.' + fp : '') + (mi && neg ? '-' : '');
}

const POSIX: Record<string, string> = { digit: '0-9', alpha: '\\p{L}', alnum: '\\p{L}\\p{N}', upper: '\\p{Lu}', lower: '\\p{Ll}', space: '\\s', blank: ' \\t', punct: '\\p{P}\\p{S}', cntrl: '\\p{Cc}', xdigit: '0-9A-Fa-f' };
/** Oracle 的正则转成 JavaScript 的：主要是 [[:digit:]] 这种字符类。 */
export function sqlRegex(pat: string, flags = '', global = false): RegExp {
  let f = global ? 'g' : '';
  if (/[^icnmx]/.test(flags)) throw new SqlError(`正则选项 '${flags}' 无法识别`, 0, 1, "可以用 'i'（不分大小写）、'c'、'n'（. 匹配换行）、'm'（多行）。", 'ORA-01760');
  if (flags.lastIndexOf('i') > flags.lastIndexOf('c')) f += 'i';
  if (flags.includes('n')) f += 's';
  if (flags.includes('m')) f += 'm';
  const src = pat.replace(/\[:(\w+):\]/g, (x, k) => POSIX[k] ?? x);
  try { return new RegExp(src, f + 'u'); } catch { /* u 模式不允许多余的转义，退一步再试 */ }
  try { return new RegExp(src, f); } catch { throw new SqlError(`正则表达式 ${pat} 写错了`, 0, 1, '检查括号和方括号是否成对，量词前面有没有内容。', 'ORA-12725'); }
}
