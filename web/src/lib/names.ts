// Twist's short form of a person's name in list snippets: first name and last initial ("Mark Z.").
export function shortForm(name: string | undefined): string {
  const parts = (name ?? '').trim().split(/\s+/);
  return parts.length > 1 ? parts[0] + ' ' + [...parts.at(-1)!][0] + '.' : (name ?? '').trim();
}
