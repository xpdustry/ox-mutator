// Not mutated: once `flag.done` is false this loop never reaches instrumented code again.
export const spin = (flag: { done: boolean }): string => {
  while (!flag.done) {
    // busy
  }
  return "done";
};
