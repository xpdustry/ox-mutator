import { LEVELS } from "./levels.ts";

// Breaks when `LEVELS` loses its second entry or that entry changes: an error only here.
export const top = (): "high" => LEVELS[1];
