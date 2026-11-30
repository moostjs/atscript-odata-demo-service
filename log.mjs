// What the service logs, one line an entry: at most LOG.length characters, an error as its name and
// message (no stack), and at most LOG.lines lines a minute in all, then one line that says so. The
// mock's parsers print a whole error object (~7 KB) for each expression they cannot parse: a visitor
// could fill the disk.
import { inspect } from "node:util";

export const LOG = { length: 300, lines: 60 };

/** An argument as text: an error as its name and message, without its stack. */
const textOf = (arg) => {
  if (arg instanceof Error) return `${arg.name}: ${arg.message}`;
  return typeof arg === "string" ? arg : inspect(arg, { depth: 1 });
};

let minute = 0;
let lines = 0;
let dropped = 0;

/** A console method that writes each call to `stream` as one line, within LOG. */
export function lineLogger(stream = process.stderr) {
  return (...args) => {
    const now = Math.floor(Date.now() / 60_000);
    if (now !== minute) {
      if (dropped) stream.write(`log: ${dropped} lines left out in the minute before\n`);
      [minute, lines, dropped] = [now, 0, 0];
    }
    if (++lines > LOG.lines) {
      if (dropped++ === 0) stream.write(`log: over ${LOG.lines} lines this minute; the rest of it is left out\n`);
      return;
    }
    const text = args.map(textOf).join(" ");
    stream.write(`${text.slice(0, LOG.length * 4).replace(/\s+/g, " ").slice(0, LOG.length)}\n`);
  };
}
