// Printing pack text safely: pack strings (labels, summaries, statements, notes — user packs above all) are data.
// A newline or control character inside them must not be able to start a new line of a tool result or a resource.

const ch = (c: number): string => String.fromCodePoint(c);
const range = (a: number, b: number): string => `${ch(a)}-${ch(b)}`;

/**
 * Control characters (C0, DEL, C1), the Unicode line / paragraph separators and the bidirectional embedding / override /
 * isolate controls (which can make printed text read differently from what it is), built without escape literals.
 */
const CONTROL = new RegExp(`[${range(0, 31)}${range(127, 159)}${ch(0x2028)}${ch(0x2029)}${range(0x202a, 0x202e)}${range(0x2066, 0x2069)}]+`, "gu");

/**
 * Invisible format characters: zero-width spaces and joiners, soft hyphen, the Arabic letter mark, word joiner and
 * invisible operators, deprecated format controls, byte-order mark, variation selectors, tag characters and the
 * Hangul fillers. They print as nothing, so a label could look like another one or hide words from search.
 */
const INVISIBLE = new RegExp(
  `[${ch(0xad)}${ch(0x34f)}${ch(0x61c)}${ch(0x115f)}${ch(0x1160)}${ch(0x17b4)}${ch(0x17b5)}${range(0x180b, 0x180f)}` +
    `${range(0x200b, 0x200f)}${range(0x2060, 0x2064)}${range(0x206a, 0x206f)}${ch(0x3164)}${range(0xfe00, 0xfe0f)}` +
    `${ch(0xfeff)}${ch(0xffa0)}${range(0xfff9, 0xfffb)}${range(0xe0000, 0xe007f)}${range(0xe0100, 0xe01ef)}]+`,
  "gu",
);

/** Any value as text, never throwing (an object whose toString is not a function would throw in String()). */
export function asText(v: unknown): string {
  if (typeof v === "string") return v;
  if (v === undefined || v === null) return "";
  try {
    return String(v);
  } catch {
    try {
      return JSON.stringify(v) ?? "";
    } catch {
      return "[object]";
    }
  }
}

/** Text without invisible format characters (labels, aliases and summaries are stored this way). */
export function stripInvisible(s: string): string {
  return s.replace(INVISIBLE, "");
}

/** One line: control characters and line breaks collapse to a single space, invisible characters go; surrounding spaces trimmed. */
export function oneLine(v: unknown): string {
  if (v === undefined || v === null) return "";
  return asText(v).replace(INVISIBLE, "").replace(CONTROL, " ").replace(/ {2,}/g, " ").trim();
}

/** One line, at most n characters (with an ellipsis). */
export function clipLine(v: unknown, n: number): string {
  const t = oneLine(v);
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
}

/** A markdown table cell: one line with '\' and '|' escaped (a backslash before a pipe must not cancel the escape). */
export function mdCell(v: unknown): string {
  const bs = String.fromCharCode(92);
  return oneLine(v).split(bs).join(bs + bs).split("|").join(bs + "|");
}

/** Pack text quoted for a message: one line, clipped, in single quotes. */
export function quoted(v: unknown, n = 60): string {
  return `'${clipLine(v, n)}'`;
}

const WORD = /^[\p{L}\p{N}][\p{L}\p{M}\p{N}_.:-]{0,63}$/u;

/**
 * A name from a pack (check kind, severity, source status) as printed: as it is when it is one word, otherwise quoted
 * and clipped — so a value with spaces cannot read as more of the line it is printed in.
 */
export function nameText(v: unknown, n = 40): string {
  const s = oneLine(v);
  return WORD.test(s) ? s : quoted(s, n);
}
