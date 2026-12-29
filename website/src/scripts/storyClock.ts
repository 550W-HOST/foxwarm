// Timing of the homepage stories. A range list such as "0-2.5,6-" names the seconds something is shown.
export type Range = [from: number, to: number];

export const parseRanges = (text: string): Range[] => text.split(',').map(part => {
  const [from, to] = part.split('-');
  return [Number(from), to ? Number(to) : Infinity];
});

export const isOn = (ranges: Range[], time: number) => ranges.some(([from, to]) => time >= from && time < to);

/** How many characters of a text typed during `range` are there at `time`. */
export const typed = (length: number, [from, to]: Range, time: number) =>
  Math.round(length * Math.min(1, Math.max(0, (time - from) / (to - from))));

/** The latest step that has started, or -1. */
export const stepAt = (starts: number[], time: number) => starts.findLastIndex(start => time >= start);
