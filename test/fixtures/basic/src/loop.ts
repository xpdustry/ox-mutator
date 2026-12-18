export const countUp = (limit: number): number => {
  let count = 0;
  while (count < limit) {
    count++;
  }
  return count;
};

/** Resolves once `ready` says so; a mutant that never says so hangs the promise. */
export const waitFor = (ready: () => boolean): Promise<string> =>
  new Promise((resolve) => {
    const poll = () => (ready() ? resolve("ready") : setTimeout(poll, 5));
    poll();
  });

export const isReady = (): boolean => true;
