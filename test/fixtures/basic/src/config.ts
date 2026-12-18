// Evaluated once, when the module loads: every mutant here is static.
export const STATUSES = [301, 302, 307, 308];
export const SEGMENT = /^[a-z]+$/u;
export const DEBUG = false;

export const isStatus = (code: number): boolean => STATUSES.includes(code);
