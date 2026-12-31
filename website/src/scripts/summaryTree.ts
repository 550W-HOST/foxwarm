// The summary tree of a long Session, computed from the compaction rule instead of drawn frames: every
// compaction adds one level-1 block, and while a level holds more than three blocks its two oldest merge into
// one block a level up (D-context-log-retention). Shared by the build, which renders the first picture, and
// the page script, which grows and zooms it.

export type Block = { id: number; level: number; start: number; end: number; born: number; parent?: Block; children?: [Block, Block] };

/** The illustrated context window, in thousands of tokens: default threshold (85%) and kept share (30% of it). */
export const budget = { limit: 300, line: 255, fixed: 15, keep: 76.5, during: 14 };
const blockTokens = (block: Block) => block.level === 1 ? 2.2 : 1.4;

export type Phase = 'grow' | 'write' | 'swap';
/** What fills the window at a moment of one round: messages grow, a summary is written meanwhile, then it moves in. */
export function fill(blocks: Block[], phase: Phase = 'grow', t = 0) {
  const summary = blocks.reduce((sum, block) => sum + blockTokens(block), 0);
  const full = budget.line - budget.fixed - summary;
  const fresh = budget.keep + budget.during;
  const round = full - budget.keep;
  const pending = phase === 'write' ? round : phase === 'swap' ? round * (1 - t) : 0;
  const raw = phase === 'grow' ? fresh + (full - fresh) * t : phase === 'write' ? budget.keep + budget.during * t : fresh;
  // One round's worth of messages is one step on the archive's axis.
  return { summary, pending, raw, recent: (raw + (phase === 'write' ? pending : 0)) / round };
}
export const blockShare = (block: Block) => blockTokens(block) / budget.limit * 100;

const perLevel = 3;
export const maxCompactions = 2500;

/** Every block created in `count` compactions. The merges of compaction n are born one by one between n - 0.5 and n. `start` and `end` count compactions, so a level-1 block spans 1. */
export function growTree(count = maxCompactions): Block[] {
  const all: Block[] = [];
  let context: Block[] = [];
  const add = (block: Omit<Block, 'id'>) => {
    const created = { id: all.length + 1, ...block };
    all.push(created);
    return created;
  };
  for (let n = 1; n <= count; n++) {
    context.push(add({ level: 1, start: n - 1, end: n, born: n - .5 }));
    const merges: Block[] = [];
    for (let level = 1; context.filter(block => block.level === level).length > perLevel; level++) {
      const at = context.findIndex(block => block.level === level);
      const [older, newer] = context.slice(at, at + 2);
      const merged = add({ level: level + 1, start: older.start, end: newer.end, born: n, children: [older, newer] });
      merges.push(merged);
      older.parent = newer.parent = merged;
      context = [...context.slice(0, at), merged, ...context.slice(at + 2)];
    }
    merges.forEach((merged, i) => { merged.born = n - .5 + .5 * (i + 1) / merges.length; });
  }
  return all;
}

const inContext = (block: Block, n: number) => block.born <= n && !(block.parent && block.parent.born <= n);

/** The blocks the model sees after `n` compactions, oldest first. */
export const contextBlocks = (all: Block[], n: number) =>
  all.filter(block => inContext(block, n)).sort((a, b) => a.start - b.start);

/** What the picture shows: a range of compactions, the messages after the last one, the level rows, and the opened block. */
export type View = { n: number; from: number; to: number; recent: number; rows: number; open?: Block };
export type Size = { width: number; height: number };

const rawHeight = 24;
const fan = 54;
// Narrower blocks are drawn together as one hatched run.
const legible = 5;

export const rowsFor = (blocks: Block[]) => Math.max(3, ...blocks.map(block => block.level));

export function geometry(view: View, { width, height }: Size) {
  const plot = width;
  const row = Math.min(52, (height - fan - rawHeight) / view.rows);
  return {
    plot, row,
    x: (at: number) => (at - view.from) / (view.to - view.from) * plot,
    y: (level: number) => height - rawHeight - level * row
  };
}

/** The enlarged row above the tree: the width of one block, in percent. */
export const cellShare = (count: number) => Math.min(100 / Math.max(1, count), 8);

export function drawTree(all: Block[], view: View, size: Size): string {
  const { width, height } = size;
  const { plot, row, x, y } = geometry(view, size);
  const context = contextBlocks(all, view.n);
  const out: string[] = [];
  const round = (value: number) => Math.round(value * 10) / 10;
  const span = (block: Block) => {
    const left = Math.max(0, x(block.start));
    return [left, Math.min(plot, x(block.end)) - left];
  };

  // Lines from the strip down to the range each block covers. They all settle above the tree, so none cross.
  const settle = round(y(view.rows));
  const mid = round(settle * .5);
  const cell = width * cellShare(context.length) / 100;
  context.forEach((block, i) => {
    if (view.open && !(block.start <= view.open.start && block.end >= view.open.end)) return;
    const [left, w] = span(block);
    const top = y(Math.min(block.level, view.rows)) + 1;
    const [a, b, c, d] = [i * cell + 2, (i + 1) * cell - 2, left + Math.max(w, 1), left].map(round);
    out.push(`<path class="st-fan" d="M${a} 0H${b}C${b} ${mid} ${c} ${mid} ${c} ${settle}V${round(top)}H${d}V${settle}C${d} ${mid} ${a} ${mid} ${a} 0Z"/>`);
  });

  // The way from a summary in context down to the first block, while that block is wide enough to point at.
  const target = all[0];
  let holder = target;
  while (holder.parent && holder.parent.born <= view.n) holder = holder.parent;
  const [targetLeft, targetWidth] = span(target);
  const trail = !view.open && holder !== target && targetWidth > 30;

  for (let level = 1; level <= view.rows; level++) {
    const top = round(y(level) + 1.5);
    const h = round(row - 3);
    let run: [number, number] | undefined;
    const flush = () => {
      if (run) out.push(`<rect class="st-run" x="${round(run[0])}" y="${top}" width="${round(Math.max(1, run[1] - run[0]))}" height="${h}"/>`);
      run = undefined;
    };
    for (const block of all) {
      if (block.level !== level || block.born > view.n || block.end <= view.from || block.start >= view.to) continue;
      const [left, w] = span(block);
      const live = inContext(block, view.n);
      if (w < legible && !live) {
        run = run ? [run[0], left + w] : [left, left + w];
        continue;
      }
      flush();
      const drawn = round(Math.max(1.4, w - (w < legible ? .4 : 2)));
      out.push(`<rect class="${live ? 'st-live' : 'st-old'}${block === view.open ? ' st-open' : ''}${trail && block === target ? ' st-target' : ''}" x="${round(left + (w < legible ? 0 : 1))}" y="${top}" width="${drawn}" height="${h}" rx="${w < 10 ? 1 : 4}"/>`);
      if (w > 30 && row > 15) out.push(`<text class="${live ? 'st-live-text' : 'st-old-text'}" x="${round(left + w / 2)}" y="${round(y(level) + row / 2 + 4)}">L${level}</text>`);
    }
    flush();
  }

  if (trail) {
    const at = round(targetLeft + targetWidth / 2);
    const from = round(y(holder.level) + row / 2);
    const to = round(y(1));
    out.push(`<path class="st-trail" d="M${at} ${from}V${to}M${at - 5} ${to - 6}l5 6 5-6"/><circle class="st-trail-end" cx="${at}" cy="${from}" r="4.5"/>`);
  }

  // The original messages: always complete, along the whole bottom. Those still in context are orange.
  const base = height - rawHeight + 5;
  const kept = view.open ? plot : x(Math.floor(view.n + .5));
  out.push(`<rect class="st-raw" x="0" y="${base}" width="${round(kept)}" height="${rawHeight - 7}"/>`);
  // Close enough up, the bar shows it is made of single messages.
  const compaction = plot / (view.to - view.from);
  if (compaction > 160) for (let at = 9; at < plot; at += 9) out.push(`<path class="st-gap" d="M${at} ${base}v${rawHeight - 7}"/>`);
  if (!view.open) out.push(`<rect class="st-raw st-recent" x="${round(kept)}" y="${base}" width="${round(Math.max(3, x(Math.floor(view.n + .5) + view.recent) - kept))}" height="${rawHeight - 7}"/>`);
  return out.join('');
}
