import labels from "./labels.json";

// Static, and no test reads it: it must survive, even with a JSON module on the import path.
export const FAREWELL = "Bye";

export const greet = (name: string): string => `${labels.greeting}, ${name}`;
