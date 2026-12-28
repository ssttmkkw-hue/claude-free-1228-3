type Child = Node | string | number | null | undefined | false | Child[];
/** 极简的元素构造器：h('div.panel#id', { onclick }, 子节点…) */
export function h<K extends string>(spec: K, props?: Record<string, any> | null, ...kids: Child[]): HTMLElement {
  const [, tag, rest] = /^([a-z0-9]*)(.*)$/.exec(spec)!;
  const el = document.createElement(tag || 'div');
  for (const m of rest.matchAll(/([.#])([^.#]+)/g)) m[1] === '.' ? el.classList.add(m[2]) : (el.id = m[2]);
  for (const [k, v] of Object.entries(props ?? {})) {
    if (v === undefined || v === null || v === false) continue;
    if (k.startsWith('on')) (el as any)[k] = v;
    else if (k === 'html') el.innerHTML = v;
    else if (k === 'value') (el as any).value = v;
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  add(el, kids);
  return el;
}
function add(el: Node, kids: Child[]) {
  for (const k of kids) {
    if (k === null || k === undefined || k === false) continue;
    if (Array.isArray(k)) add(el, k);
    else el.appendChild(k instanceof Node ? k : document.createTextNode(String(k)));
  }
}
export function fill(el: Element, ...kids: Child[]) { el.replaceChildren(); add(el, kids); }
export const esc = (s: unknown) => String(s).replace(/[&<>"]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;' })[c]!);
export const clip = (s: string, n: number) => ([...s].length > n ? [...s].slice(0, n - 1).join('') + '…' : s);

let timer = 0;
export function toast(msg: string, bad = false) {
  let t = document.querySelector<HTMLElement>('#toast');
  if (!t) document.body.append((t = h('div#toast', { role: 'status' })));
  t.textContent = msg;
  t.className = bad ? 'on bad' : 'on';
  clearTimeout(timer);
  timer = window.setTimeout(() => (t!.className = ''), 3200);
}
