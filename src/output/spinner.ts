import ora, { type Ora } from "ora";

/**
 * #487: start a spinner. It divides by the terminal width to know how many
 * lines to clear, so a terminal that reports 0 (some CI and embedded terminals)
 * would hang the command. Report 80 instead, also after a resize to 0.
 */
export function startSpinner(text: string): Ora {
  let width = process.stderr.columns;
  Object.defineProperty(process.stderr, "columns", {
    configurable: true,
    enumerable: true,
    get: () => width || 80,
    set: (columns: number) => {
      width = columns;
    },
  });
  return ora(text).start();
}
