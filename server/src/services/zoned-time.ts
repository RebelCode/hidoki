// Wall-clock times in a person's time zone, as epoch seconds. Built on Intl.DateTimeFormat like
// localMidnight (auto-read.ts), so it needs no time zone data of its own. Shared by scheduled posts
// (to check the clients' "morning" presets), recurring threads and follow-ups.

type Parts = { y: number; m: number; d: number; h: number; min: number; s: number };

const formatters = new Map<string, Intl.DateTimeFormat>();

function formatter(timezone: string): Intl.DateTimeFormat {
  let f = formatters.get(timezone);
  if (!f) {
    f = new Intl.DateTimeFormat('en-GB', {
      timeZone: timezone, hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', second: '2-digit',
    });
    formatters.set(timezone, f);
  }
  return f;
}

// The wall clock in `timezone` at epoch second `at`. An unknown zone reads as UTC.
export function localParts(timezone: string, at: number): Parts {
  let parts: Intl.DateTimeFormatPart[];
  try {
    parts = formatter(timezone).formatToParts(at * 1000);
  } catch {
    parts = formatter('UTC').formatToParts(at * 1000);
  }
  const n = (type: string) => Number(parts.find((p) => p.type === type)?.value ?? 0);
  return { y: n('year'), m: n('month'), d: n('day'), h: n('hour') % 24, min: n('minute'), s: n('second') };
}

// Seconds east of UTC in `timezone` at `at`.
export function zoneOffset(timezone: string, at: number): number {
  const p = localParts(timezone, at);
  return Date.UTC(p.y, p.m - 1, p.d, p.h, p.min, p.s) / 1000 - Math.floor(at);
}

// The instant the wall clock in `timezone` reads y-m-d h:min (month 1-12). Days and months out of
// range roll over like Date.UTC. A time skipped by a clock change lands just after the change.
export function zonedEpoch(timezone: string, y: number, m: number, d: number, h: number, min: number): number {
  const wall = Date.UTC(y, m - 1, d, h, min) / 1000;
  const first = wall - zoneOffset(timezone, wall);
  const second = wall - zoneOffset(timezone, first);
  return first === second ? first : Math.max(first, second);
}

// The next moment strictly after `after` that the clock in `timezone` reads hhmm ("09:00").
export function nextLocalTime(timezone: string, hhmm: string, after: number): number {
  const [h, min] = hhmm.split(':').map(Number) as [number, number];
  const today = localParts(timezone, after);
  for (let add = 0; add < 3; add++) {
    const at = zonedEpoch(timezone, today.y, today.m, today.d + add, h, min);
    if (at > after) return at;
  }
  throw new Error('nextLocalTime: no such time');
}
