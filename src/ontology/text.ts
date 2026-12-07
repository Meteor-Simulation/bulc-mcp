// Printing pack text safely: pack strings (labels, summaries, statements, notes — user packs above all) are data.
// A newline or control character inside them must not be able to start a new line of a tool result or a resource.

/**
 * Control characters (C0, DEL, C1), the Unicode line / paragraph separators and the bidirectional embedding / override /
 * isolate controls (which can make printed text read differently from what it is), built without escape literals.
 */
const CONTROL = new RegExp(
  "[" +
    String.fromCharCode(0) +
    "-" +
    String.fromCharCode(31) +
    String.fromCharCode(127) +
    "-" +
    String.fromCharCode(159) +
    String.fromCharCode(0x2028) +
    String.fromCharCode(0x2029) +
    String.fromCharCode(0x202a) +
    "-" +
    String.fromCharCode(0x202e) +
    String.fromCharCode(0x2066) +
    "-" +
    String.fromCharCode(0x2069) +
    "]+",
  "g",
);

/** One line: control characters and line breaks collapse to a single space; surrounding spaces trimmed. */
export function oneLine(v: unknown): string {
  if (v === undefined || v === null) return "";
  return String(v).replace(CONTROL, " ").replace(/ {2,}/g, " ").trim();
}

/** One line, at most n characters (with an ellipsis). */
export function clipLine(v: unknown, n: number): string {
  const t = oneLine(v);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** A markdown table cell: one line with '|' escaped. */
export function mdCell(v: unknown): string {
  return oneLine(v).split("|").join(String.fromCharCode(92) + "|");
}
