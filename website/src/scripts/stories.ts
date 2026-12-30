// Plays the homepage stories: one clock, and every element says when it is shown.
import { isOn, parseRanges, stepAt, typed, type Range } from './storyClock';

type Cursor = readonly (readonly [start: number, spot: string, click: number])[];
const root = document.querySelector<HTMLElement>('[data-stories]');
const within = (element: Element) => element.getBoundingClientRect();

class Scene {
  readonly duration: number;
  private readonly cursorSteps: Cursor;
  private readonly shown: { element: HTMLElement; ranges: Range[] }[];
  private readonly active: { element: HTMLElement; ranges: Range[] }[];
  private readonly texts: { element: HTMLElement; text: string; range: Range }[];
  private readonly scrolls: { frame: HTMLElement; flow: HTMLElement; jump: number }[];
  private readonly stage: HTMLElement;
  private readonly cursor: HTMLElement;
  private time = 0;

  constructor(readonly element: HTMLElement) {
    const { duration, cursor } = JSON.parse(element.dataset.scene!) as { duration: number; cursor: Cursor };
    this.duration = duration;
    this.cursorSteps = cursor;
    const all = (selector: string) => [...element.querySelectorAll<HTMLElement>(selector)];
    this.shown = all('[data-at]').map(item => ({ element: item, ranges: parseRanges(item.dataset.at!) }));
    this.active = all('[data-active]').map(item => ({ element: item, ranges: parseRanges(item.dataset.active!) }));
    this.texts = all('[data-type]').map(item => ({ element: item, text: item.textContent!, range: parseRanges(item.dataset.type!)[0] }));
    this.scrolls = all('[data-scroll]').map(frame => ({ frame, flow: frame.querySelector<HTMLElement>('[data-flow]')!, jump: Number(frame.dataset.jump ?? Infinity) }));
    this.stage = element.querySelector('.story-stage')!;
    this.cursor = element.querySelector('[data-cursor]')!;
  }

  show(time: number, settle = false) {
    this.time = time;
    let changed = settle;
    for (const { element, ranges } of this.shown) if (element.hasAttribute('data-off') === isOn(ranges, time)) {
      element.toggleAttribute('data-off');
      changed = true;
    }
    for (const { element, ranges } of this.active) element.classList.toggle('is-active', isOn(ranges, time));
    for (const { element, text, range } of this.texts) {
      const part = text.slice(0, typed(text.length, range, time));
      if (element.textContent !== part) element.textContent = part;
    }
    if (settle) this.element.setAttribute('data-settle', '');
    if (changed || this.scrolls.some(({ jump, flow }) => time >= jump !== flow.hasAttribute('data-jumped'))) this.scroll();
    this.point();
    if (settle) { void this.element.offsetHeight; this.element.removeAttribute('data-settle'); }
  }

  /** Keeps the newest shown line in view, as the conversation does, or goes to the line a link names. */
  private scroll() {
    for (const { frame, flow, jump } of this.scrolls) {
      const jumped = this.time >= jump;
      flow.toggleAttribute('data-jumped', jumped);
      const top = flow.offsetTop;
      let end = 0;
      for (const line of flow.children as HTMLCollectionOf<HTMLElement>) if (!line.hasAttribute('data-off')) end = Math.max(end, line.offsetTop - top + line.offsetHeight);
      const target = flow.querySelector<HTMLElement>('[data-target]');
      const y = jumped && target ? target.offsetTop - top : end + 24 - frame.clientHeight;
      flow.style.transform = `translateY(${-Math.max(0, y)}px)`;
    }
  }

  private point() {
    const step = this.cursorSteps[stepAt(this.cursorSteps.map(([start]) => start), this.time)];
    // It leaves shortly after each press.
    const on = !!step && this.time < step[2] + .7;
    this.cursor.classList.toggle('is-on', on);
    this.cursor.classList.toggle('is-pressed', on && this.time >= step[2] - .12 && this.time < step[2] + .2);
    if (!on || this.time > step[2]) return;
    const spot = [...this.element.querySelectorAll<HTMLElement>(`[data-spot="${step[1]}"]`)].find(item => item.offsetParent && !item.closest('[data-off]'));
    if (!spot) return;
    const box = within(spot), stage = within(this.stage);
    this.cursor.style.transform = `translate(${Math.round(box.left - stage.left + Math.min(box.width / 2, 60))}px, ${Math.round(box.top - stage.top + box.height / 2)}px)`;
  }
}

if (root) {
  const scenes = [...root.querySelectorAll<HTMLElement>('[data-scene]')].map(element => new Scene(element));
  const tabs = [...root.querySelectorAll<HTMLButtonElement>('[data-story-tab]')];
  const toggle = root.querySelector<HTMLButtonElement>('[data-story-toggle]')!;
  const label = toggle.querySelector('span')!;
  let wanted = !matchMedia('(prefers-reduced-motion: reduce)').matches;
  let current = 0, time = 0, visible = false, frame = 0, last = 0;

  const draw = (settle = false) => {
    scenes[current].show(time, settle);
    tabs[current].style.setProperty('--at', String(time / scenes[current].duration));
  };
  const open = (index: number, at: number) => {
    current = index;
    time = at;
    scenes.forEach((scene, i) => scene.element.classList.toggle('is-current', i === index));
    tabs.forEach((tab, i) => { tab.toggleAttribute('aria-current', false); if (i === index) tab.setAttribute('aria-current', 'true'); });
    draw(true);
  };
  const tick = (now: number) => {
    frame = requestAnimationFrame(tick);
    time += Math.min(.1, (now - last) / 1000);
    last = now;
    if (time >= scenes[current].duration) open((current + 1) % scenes.length, 0);
    else draw();
  };
  const update = () => {
    label.textContent = (wanted ? toggle.dataset.pause : toggle.dataset.play)!;
    toggle.toggleAttribute('data-playing', wanted);
    const running = wanted && visible && !document.hidden;
    root.toggleAttribute('data-running', running);
    if (running && !frame) { last = performance.now(); frame = requestAnimationFrame(tick); }
    if (!running && frame) { cancelAnimationFrame(frame); frame = 0; }
  };

  root.setAttribute('data-live', '');
  toggle.hidden = false;
  toggle.addEventListener('click', () => {
    wanted = !wanted;
    if (wanted && time >= scenes[current].duration - .1) open(current, 0);
    update();
  });
  // While paused, a tab shows how its story ends.
  tabs.forEach((tab, index) => tab.addEventListener('click', () => open(index, wanted ? 0 : scenes[index].duration - .01)));
  document.addEventListener('visibilitychange', update);
  new ResizeObserver(() => draw(true)).observe(root.querySelector('.story-panels')!);
  new IntersectionObserver(([entry]) => { visible = entry.isIntersecting; update(); }, { threshold: .45 }).observe(root.querySelector('.story-panels')!);
  open(0, wanted ? 0 : scenes[0].duration - .01);
  update();
}
