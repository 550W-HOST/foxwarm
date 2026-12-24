// Illustrative data for the chart on the features page, and the trailing mean Foxwarm's charts use.
export const checkoutTimes = Array.from({ length: 60 }, (_, day) => {
  const noise = Math.sin(day * 12.9) * 34 + Math.sin(day * 4.1 + 1) * 26 + Math.sin(day * 27.3) * 16;
  return Math.round((day < 38 ? 420 : 300) + noise);
});

export const smooth = (values: number[], window: number) => values.map((_, i) => {
  const part = values.slice(Math.max(0, i - window + 1), i + 1);
  return part.reduce((sum, value) => sum + value, 0) / part.length;
});

const y = (value: number) => 180 - (value - 180) * .5;
export const linePath = Object.assign(
  (values: number[]) => values.map((value, i) => `${i ? 'L' : 'M'}${(40 + i * 7.35).toFixed(1)} ${y(value).toFixed(1)}`).join(''),
  { y }
);
