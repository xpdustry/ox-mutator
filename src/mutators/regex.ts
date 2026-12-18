/**
 * Regular expression mutations from a small tokenizer, no full regex parser: drop the `^` and `$`
 * anchors, negate character classes, flip `\d`/`\w`/`\s`, drop quantifiers, and flip lookarounds.
 * Every result is compiled with the literal's flags and dropped when invalid.
 */

interface Edit {
  readonly start: number;
  readonly end: number;
  readonly text: string;
}

const QUANTIFIER_BRACES = /^\{\d+(,\d*)?\}/u;
const FLIPPED_ESCAPES: Readonly<Record<string, string>> = { d: "D", D: "d", w: "W", W: "w", s: "S", S: "s" };

/** The end of the escape at `index` (a backslash), including `\p{…}`, `\u{…}` and `\k<…>`. */
const escapeEnd = (pattern: string, index: number): number => {
  const letter = pattern[index + 1];
  const opener = pattern[index + 2];
  if ((letter === "p" || letter === "P" || letter === "u") && opener === "{") {
    const close = pattern.indexOf("}", index + 3);
    return close === -1 ? index + 2 : close + 1;
  }
  if (letter === "k" && opener === "<") {
    const close = pattern.indexOf(">", index + 3);
    return close === -1 ? index + 2 : close + 1;
  }
  return Math.min(index + 2, pattern.length);
};

/** The end of the character class at `index` (a `[`); nested classes only exist with `v`. */
const classEnd = (pattern: string, index: number, nested: boolean): number => {
  let depth = 0;
  for (let at = index; at < pattern.length; at++) {
    const char = pattern[at];
    if (char === "\\") at = escapeEnd(pattern, at) - 1;
    else if (char === "[" && (depth === 0 || nested)) depth++;
    else if (char === "]" && --depth === 0) return at + 1;
  }
  return pattern.length;
};

const edits = (pattern: string, flags: string): Edit[] => {
  const found: Edit[] = [];
  const nested = flags.includes("v");
  /** Whether the last token can take a quantifier. */
  let atom = false;
  let index = 0;
  if (pattern.startsWith("^")) {
    found.push({ start: 0, end: 1, text: "" });
    index = 1;
  }
  while (index < pattern.length) {
    const char = pattern[index] ?? "";
    if (char === "\\") {
      const end = escapeEnd(pattern, index);
      const flipped = FLIPPED_ESCAPES[pattern[index + 1] ?? ""];
      if (flipped !== undefined) found.push({ start: index + 1, end: index + 2, text: flipped });
      index = end;
      atom = true;
    } else if (char === "[") {
      const end = classEnd(pattern, index, nested);
      if (pattern[index + 1] === "^") found.push({ start: index + 1, end: index + 2, text: "" });
      else found.push({ start: index + 1, end: index + 1, text: "^" });
      index = end;
      atom = true;
    } else if (char === "(") {
      for (const [from, to] of [["(?=", "(?!"], ["(?!", "(?="], ["(?<=", "(?<!"], ["(?<!", "(?<="]] as const) {
        if (pattern.startsWith(from, index)) {
          found.push({ start: index, end: index + from.length, text: to });
          break;
        }
      }
      index++;
      atom = false;
    } else if (char === "*" || char === "+" || char === "?" || (char === "{" && QUANTIFIER_BRACES.test(pattern.slice(index)))) {
      const length = char === "{" ? (QUANTIFIER_BRACES.exec(pattern.slice(index))?.[0].length ?? 1) : 1;
      const end = index + length + (pattern[index + length] === "?" ? 1 : 0);
      if (atom) found.push({ start: index, end, text: "" });
      index = end;
      atom = false;
    } else if (char === "$" && index === pattern.length - 1) {
      found.push({ start: index, end: index + 1, text: "" });
      index++;
    } else {
      atom = char !== "|" && char !== "^" && char !== "$";
      index++;
    }
  }
  return found;
};

export const regexMutations = (pattern: string, flags: string): string[] => {
  const results = new Set<string>();
  for (const edit of edits(pattern, flags)) {
    const mutated = pattern.slice(0, edit.start) + edit.text + pattern.slice(edit.end);
    if (mutated === pattern || mutated === "") continue;
    try {
      new RegExp(mutated, flags);
    } catch {
      continue;
    }
    results.add(mutated);
  }
  return [...results];
};
