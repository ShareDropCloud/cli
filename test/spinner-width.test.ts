// #487 AC11: the spinner clears as many lines as its text takes up, which is
// text length / terminal width. A terminal that reports a width of 0 made that
// endless. Uses the real spinner library on a stand-in terminal.
import { PassThrough } from "node:stream";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { startSpinner } from "../src/output/spinner.js";

const realStderr = Object.getOwnPropertyDescriptor(process, "stderr")!;
let terminal: PassThrough & { columns?: number };
let clears: number;

beforeEach(() => {
  // The spinner draws nothing in CI or on a dumb terminal.
  vi.stubEnv("CI", undefined);
  vi.stubEnv("TERM", "xterm");
  clears = 0;
  terminal = Object.assign(new PassThrough(), {
    isTTY: true,
    cursorTo: () => true,
    moveCursor: () => true,
    clearLine: () => {
      clears += 1;
      // An endless loop would block the test's own timeout, so break out of it.
      if (clears > 100) throw new Error("the spinner never stops clearing lines");
      return true;
    },
  });
  Object.defineProperty(process, "stderr", { configurable: true, value: terminal });
});

afterEach(() => {
  Object.defineProperty(process, "stderr", realStderr);
  vi.unstubAllEnvs();
});

describe("spinner on a terminal that reports no width (#487)", () => {
  it.each([[0], [undefined]])("starts and stops when the width is %s", (columns) => {
    terminal.columns = columns;
    const spinner = startSpinner("Uploading...");
    spinner.stop();
    expect(process.stderr.columns).toBe(80);
    // It did draw and clear, so the loop under test ran.
    expect(clears).toBeGreaterThan(0);
  });

  it("copes with the width becoming 0 while it runs", () => {
    terminal.columns = 120;
    const spinner = startSpinner("Uploading...");
    expect(process.stderr.columns).toBe(120);
    terminal.columns = 0;
    spinner.text = "Still uploading...";
    spinner.render();
    spinner.stop();
    expect(process.stderr.columns).toBe(80);
  });
});
