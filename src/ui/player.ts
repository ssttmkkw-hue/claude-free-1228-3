import type { RunResult } from '../engine';
import { h } from './dom';
import { Replay, type Frame, type Unit } from './replay';

const SPEEDS: [string, string, number][] = [['auto', '自动', 0], ['slow', '慢', 1.5], ['mid', '中', 8], ['fast', '快', 60], ['max', '极快', 1500]];

const icon = (d: string) => `<svg width="14" height="14" viewBox="0 0 14 14" fill="currentColor" aria-hidden="true"><path d="${d}"/></svg>`;
const I = { play: icon('M3 1l9 6-9 6z'), pause: icon('M3 1h3v12H3zM8 1h3v12H8z'), first: icon('M1 1h2v12H1zM13 1v12L4 7z'), last: icon('M11 1h2v12h-2zM1 1v12l9-6z'), prev: icon('M10 2v10L3 7z'), next: icon('M4 2v10l7-5z') };

/** 播放器：时间轴、播放、暂停、按粒度单步。画面由 onFrame 负责。 */
export class Player {
  el: HTMLElement;
  replay?: Replay;
  playing = false;
  private i = 0;
  private acc = 0;
  private t = 0;
  private btn: HTMLElement;
  private range: HTMLInputElement;
  private count: HTMLElement;
  private speed: HTMLSelectElement;
  private unit: HTMLSelectElement;

  constructor(private onFrame: (f: Frame, done: boolean) => void) {
    const b = (label: string, title: string, f: () => void, cls = '') => h('button.pb' + cls, { title, 'aria-label': title, onclick: f, html: label });
    this.btn = b(I.play, '播放（空格）', () => this.toggle(), '.main');
    this.range = h('input', { type: 'range', min: 0, max: 0, value: 0, 'aria-label': '播放进度', oninput: () => { this.pause(); this.go(Number(this.range.value)); } }) as HTMLInputElement;
    this.count = h('span.count');
    this.speed = h('select', { 'aria-label': '播放速度', title: '播放速度' }, SPEEDS.map(([v, l]) => h('option', { value: v }, '速度：' + l))) as HTMLSelectElement;
    this.unit = h('select', { 'aria-label': '单步粒度', title: '「上一步 / 下一步」每次走多远' }, [['event', '单步：每个动作'], ['page', '单步：每次读块'], ['row', '单步：每行结果']].map(([v, l]) => h('option', { value: v }, l))) as HTMLSelectElement;
    this.el = h('div.player', null,
      h('div.pbs', null, b(I.first, '回到开头', () => { this.pause(); this.go(0); }), b(I.prev, '上一步（←）', () => this.step(-1)), this.btn, b(I.next, '下一步（→）', () => this.step(1)), b(I.last, '跳到结尾', () => { this.pause(); this.go(this.replay?.n ?? 0); })),
      this.range, this.count, this.unit, this.speed);
    this.enable(false);
  }
  private enable(on: boolean) { this.el.classList.toggle('off', !on); this.el.querySelectorAll('button,input').forEach((e) => ((e as HTMLButtonElement).disabled = !on)); }

  load(res: RunResult, autoplay: boolean) {
    this.pause();
    this.replay = new Replay(res);
    this.range.max = String(this.replay.n);
    this.enable(this.replay.n > 0);
    this.go(0);
    if (this.replay.n && autoplay && !matchMedia('(prefers-reduced-motion: reduce)').matches) this.play();
    else this.go(this.replay.n);
  }
  unload() { this.pause(); this.replay = undefined; this.count.textContent = ''; this.enable(false); }
  go(i: number) {
    if (!this.replay) return;
    this.i = i;
    const f = this.replay.seek(i);
    this.range.value = String(i);
    this.count.textContent = `${i.toLocaleString('en-US')} / ${this.replay.n.toLocaleString('en-US')} 步${this.replay.res.truncated ? '（仅录制前段）' : ''}`;
    this.onFrame(f, i >= this.replay.n);
  }
  step(dir: 1 | -1) { if (!this.replay) return; this.pause(); this.go(this.replay.next(this.i, this.unit.value as Unit, dir)); }
  toggle() { this.playing ? this.pause() : this.play(); }
  pause() { this.playing = false; this.btn.innerHTML = I.play; this.btn.title = '播放（空格）'; }
  play() {
    if (!this.replay || !this.replay.n || this.playing) return;
    if (this.i >= this.replay.n) this.go(0);
    this.playing = true;
    this.btn.innerHTML = I.pause;
    this.btn.title = '暂停（空格）';
    this.acc = 0;
    this.t = performance.now();
    requestAnimationFrame(this.tick);
  }
  private tick = (now: number) => {
    if (!this.playing || !this.replay) return;
    const dt = Math.min(100, now - this.t) / 1000;
    this.t = now;
    // 自动档：短的语句看清每一步，长的语句大约 9 秒放完
    const n = this.replay.n;
    const rate = SPEEDS.find((s) => s[0] === this.speed.value)![2] || Math.max(5, n / 9);
    this.acc += rate * dt;
    const k = Math.floor(this.acc);
    if (k > 0) { this.acc -= k; this.go(Math.min(n, this.i + k)); }
    if (this.i >= n) this.pause();
    else requestAnimationFrame(this.tick);
  };
}
