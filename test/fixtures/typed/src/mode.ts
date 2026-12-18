export type Mode = "fast" | "slow";

/** Fast when asked, slow otherwise. */
export const modeOf = (fast: boolean | undefined): Mode => ((fast ?? false) ? "fast" : "slow");

export const label = (mode: Mode): string => (mode === "fast" ? "quick" : "steady");

/** At most `limit` attempts. */
export const attemptsOf = (asked: number): number => {
  const limit = 3;
  if (asked > limit) return limit;
  return asked;
};
