import { fmtNum, walkPlan, type PlanNode, type RunResult } from '../engine';
import { clip, esc } from './dom';
import type { Frame } from './replay';

const W = 262, H = 61, GX = 18, GY = 20;
interface Pos { n: PlanNode; x: number; y: number }

/** 画在下方的节点：输入子树，以及表达式里的子查询。 */
const below = (n: PlanNode) => [...n.children, ...(n.subs ?? []).map((s) => s.plan)];

/** 自底向上的整齐树布局：叶子依次排开，父节点居中。 */
function layout(root: PlanNode): { pos: Map<number, Pos>; w: number; h: number } {
  const pos = new Map<number, Pos>();
  let next = 0, deep = 0;
  const go = (n: PlanNode, d: number): number => {
    deep = Math.max(deep, d);
    const xs = below(n).map((c) => go(c, d + 1));
    const x = xs.length ? (xs[0] + xs[xs.length - 1]) / 2 : next++ * (W + GX);
    pos.set(n.id, { n, x, y: d * (H + GY) });
    return x;
  };
  go(root, 0);
  return { pos, w: Math.max(1, next) * (W + GX) - GX, h: (deep + 1) * (H + GY) - GY };
}

/** 节点里空间有限，上万的数字缩写成「8.1万」。 */
const short = (n: number) => (n >= 1e8 ? `${(n / 1e8).toFixed(1)}亿` : n >= 1e4 ? `${(n / 1e4).toFixed(n >= 1e5 ? 0 : 1)}万` : n.toLocaleString('en-US'));

/** 估算与实际差多少倍；用来提醒“坏计划往往始于错误的估算”。 */
export function misestimate(est: number, act: number): number {
  const a = Math.max(1, est), b = Math.max(1, act);
  return Math.max(a / b, b / a);
}

export class PlanView {
  private el: HTMLElement;
  private svg!: SVGSVGElement;
  private res?: RunResult;
  selected: number | null = null;
  private parent = new Map<number, number>();
  constructor(host: HTMLElement, private onSelect?: (id: number | null) => void) {
    this.el = host;
    host.classList.add('planview');
    new ResizeObserver(() => this.fit()).observe(host);
    host.addEventListener('click', (e) => {
      const g = (e.target as Element).closest<SVGGElement>('g.node');
      const id = g ? Number(g.dataset.id) : null;
      this.selected = id === this.selected ? null : id;
      this.svg?.querySelectorAll('g.node').forEach((x) => x.classList.toggle('sel', Number((x as SVGGElement).dataset.id) === this.selected));
      this.onSelect?.(this.selected);
    });
    host.addEventListener('keydown', (e) => { if ((e.key === 'Enter' || e.key === ' ') && (e.target as Element).matches('g.node')) { e.preventDefault(); (e.target as Element).dispatchEvent(new MouseEvent('click', { bubbles: true })); } });
  }
  clear(msg: string) { this.res = undefined; this.el.innerHTML = `<p class="empty">${esc(msg)}</p>`; }

  load(res: RunResult) {
    this.res = res;
    this.selected = null;
    this.parent.clear();
    const { pos, w, h } = layout(res.plan!);
    const pad = 14;
    let edges = '', nodes = '';
    for (const { n, x, y } of pos.values()) {
      for (const c of below(n)) {
        const sub = !n.children.includes(c);
        this.parent.set(c.id, n.id);
        const p = pos.get(c.id)!;
        const x1 = p.x + W / 2, y1 = p.y, x2 = x + W / 2, y2 = y + H, m = (y1 + y2) / 2;
        // 数据从下往上流，所以路径从孩子画到父亲
        edges += `<path class="edge${sub ? ' sub' : ''}" data-from="${c.id}" d="M${x1} ${y1} C${x1} ${m} ${x2} ${m} ${x2} ${y2}"/><text class="edge-n" data-edge="${c.id}" x="${(x1 + x2) / 2 + 8}" y="${m + 4}"></text>`;
      }
      const noEst = n.op === 'INSERT';
      nodes += `<g class="node op-${n.op}" data-id="${n.id}" tabindex="0" role="button" aria-label="${esc(n.cn)}" transform="translate(${x} ${y})">
        <rect class="box" width="${W}" height="${H}" rx="5"/>
        <text class="op" x="10" y="18">${esc(clip(n.label, 32))}</text>
        <text class="cn" x="10" y="36">${esc(n.cn)}${n.obj ? `<tspan class="obj" dx="5">${esc(clip(n.obj + (n.alias && n.alias !== n.obj ? ' ' + n.alias : ''), 17))}</tspan>` : ''}</text>
        <text class="cost" x="${W - 10}" y="18" text-anchor="end">${noEst || n.label.length > 24 || !Number.isFinite(n.cost) ? '' : `代价 ${fmtNum(n.cost)}`}</text>
        <text class="est" x="10" y="54">${noEst || !Number.isFinite(n.rows) ? '' : `估 ${fmtNum(n.rows)} 行`}<tspan class="act" dx="8"></tspan></text><text class="io" x="${W - 10}" y="54" text-anchor="end"></text>
      </g>`;
    }
    this.el.innerHTML = `<svg class="plan" viewBox="${-pad} ${-pad} ${w + pad * 2} ${h + pad * 2}" role="group" aria-label="执行计划树">${edges}${nodes}</svg>`;
    this.svg = this.el.querySelector('svg')!;
    this.size = [w + pad * 2, h + pad * 2];
    this.fit();
  }
  private size: [number, number] = [1, 1];
  /** 尽量整棵放进可视区；缩到 0.8 还放不下就滚动，保证字能看清。 */
  private fit() {
    if (!this.res || !this.el.clientWidth) return;
    const k = Math.max(0.8, Math.min(1.1, (this.el.clientWidth - 18) / this.size[0], (this.el.clientHeight - 10) / this.size[1]));
    this.svg.setAttribute('width', String(this.size[0] * k));
    this.svg.setAttribute('height', String(this.size[1] * k));
  }
  /** 播放时让正在干活的节点保持可见。 */
  private follow(g: Element) {
    const a = g.getBoundingClientRect(), b = this.el.getBoundingClientRect();
    if (a.top < b.top) this.el.scrollTop -= b.top - a.top + 12;
    else if (a.bottom > b.bottom) this.el.scrollTop += a.bottom - b.bottom + 12;
    if (a.left < b.left) this.el.scrollLeft -= b.left - a.left + 12;
    else if (a.right > b.right) this.el.scrollLeft += a.right - b.right + 12;
  }

  render(f: Frame, done: boolean) {
    if (!this.res?.plan || !this.svg) return;
    const ev = this.res.events[f.i - 1];
    for (const n of walkPlan(this.res.plan)) {
      const g = this.svg.querySelector<SVGGElement>(`g.node[data-id="${n.id}"]`)!;
      const o = f.ops.get(n.id);
      const on = !done && f.active === n.id;
      // 上下来回跳会晃眼，所以只在真的需要滚动时跟随，且只跟随读块的节点
      if (on && ev?.t === 'page') this.follow(g);
      g.classList.toggle('active', on);
      g.classList.toggle('idle', !o && !this.res.explainOnly);
      const act = g.querySelector('.act')!;
      if (o) {
        const bad = done && n.op !== 'INSERT' ? misestimate(n.rows * Math.max(1, o.starts), o.rows) : 1;
        // STOPKEY 提前收工时，下层没跑完是正常的，不算估错
        const cut = o.rows < n.rows * o.starts && [...walkPlan(this.res.plan)].some((x) => x.op === 'STOPKEY' && x.limit !== Infinity && x !== n && [...walkPlan(x)].includes(n));
        act.textContent = `实 ${short(o.rows)}${o.starts > 1 ? ` / ${short(o.starts)} 次` : ' 行'}`;
        act.classList.toggle('bad', bad >= 8 && !cut);
        g.querySelector('.io')!.innerHTML = o.logical ? `<tspan class="lr">读 ${short(o.logical)}</tspan>${o.physical ? `<tspan class="pr" dx="5">物理 ${short(o.physical)}</tspan>` : ''}` : '';
      } else { act.textContent = ''; g.querySelector('.io')!.textContent = ''; }
      const edge = this.svg.querySelector<SVGPathElement>(`path[data-from="${n.id}"]`);
      if (edge) {
        edge.style.strokeWidth = String(o?.rows ? Math.min(9, 1.5 + Math.log10(o.rows + 1) * 2) : 1.5);
        edge.classList.toggle('flow', !done && ev?.t === 'row' && ev.op === n.id);
        edge.classList.toggle('used', !!o?.rows);
        this.svg.querySelector(`[data-edge="${n.id}"]`)!.textContent = o?.rows ? o.rows.toLocaleString('en-US') : '';
      }
    }
  }
}
