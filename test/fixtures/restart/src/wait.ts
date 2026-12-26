import { open } from "./gate.ts";

// Hangs the import of whatever loads it.
while (!open) {
  // busy
}
