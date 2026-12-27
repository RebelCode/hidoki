import { useEffect, useState } from 'react';
import { formatDay, fullDate, relativeTime } from '../lib/time.ts';

let subscribers = new Set<() => void>();
let timer: ReturnType<typeof setInterval> | null = null;

function useMinuteTick(): void {
  const [, setN] = useState(0);
  useEffect(() => {
    const fn = () => setN((n) => n + 1);
    subscribers.add(fn);
    timer ??= setInterval(() => subscribers.forEach((s) => s()), 60_000);
    return () => {
      subscribers.delete(fn);
      if (!subscribers.size && timer) {
        clearInterval(timer);
        timer = null;
        subscribers = new Set();
      }
    };
  }, []);
}

export function RelativeTime({ at, className = 'reltime' }: { at: number; className?: string }) {
  useMinuteTick();
  return (
    <time className={className} dateTime={new Date(at * 1000).toISOString()} title={fullDate(at)}>
      {relativeTime(at)}
    </time>
  );
}

export function shortDate(at: number): string {
  return formatDay(at, { shortYear: true });
}

// A comment's time: "25m", "2h", "1d" while it's recent, the short date from two days on, the full date on hover.
export function PostTime({ at }: { at: number }) {
  return <RelativeTime at={at} className="post-time" />;
}
