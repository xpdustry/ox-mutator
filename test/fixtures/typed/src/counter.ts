/** Counts up. */
export class Counter {
  count = 0;

  next(): number {
    return this.count + 1;
  }
}
