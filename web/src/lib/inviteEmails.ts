export interface ParsedEmails {
  emails: string[];
  invalid: string[];
}

// Twist's invite box takes several addresses separated by commas; spaces, semicolons and new lines
// work too. Duplicates (ignoring case) count once.
export function parseEmails(text: string): ParsedEmails {
  const seen = new Set<string>();
  const out: ParsedEmails = { emails: [], invalid: [] };
  for (const part of text.split(/[\s,;]+/)) {
    const e = part.trim();
    if (!e || seen.has(e.toLowerCase())) continue;
    seen.add(e.toLowerCase());
    (/^[^\s@]+@[^\s@.]+(\.[^\s@.]+)+$/.test(e) ? out.emails : out.invalid).push(e);
  }
  return out;
}
