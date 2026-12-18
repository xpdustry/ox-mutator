export const clamp = (value: number, low: number, high: number): number => {
  if (value < low) return low;
  if (value > high) return high;
  return value;
};

export const total = (values: ReadonlyArray<number>): number => {
  let sum = 0;
  for (const value of values) sum += value;
  return sum;
};

export const slug = (title: string): string => title.trim().toLowerCase();
