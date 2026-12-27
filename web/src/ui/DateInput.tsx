import { useEffect, useState } from 'react';
import { DATE_FORMAT_LABEL, getDateFormat, usePref } from '../lib/prefs.ts';
import { formatDay, parseDay } from '../lib/time.ts';

function show(iso: string | undefined): string {
  const m = iso && /^(\d{4})-(\d{2})-(\d{2})$/.exec(iso);
  return m ? formatDay(new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]))) : '';
}

// A date field that reads and writes the person's Date format; the value outside is always YYYY-MM-DD.
export function DateInput({ value, onChange, min, max, className = 'input' }: { value: string | undefined; onChange: (iso: string | undefined) => void; min?: string; max?: string; className?: string }) {
  const format = usePref(getDateFormat);
  const [draft, setDraft] = useState(show(value));
  useEffect(() => setDraft(show(value)), [value, format]);
  const commit = () => {
    if (!draft.trim()) return value === undefined ? undefined : onChange(undefined);
    const iso = parseDay(draft, format);
    if (iso && (!min || iso >= min) && (!max || iso <= max)) return iso === value ? undefined : onChange(iso);
    setDraft(show(value));
  };
  return (
    <input
      className={className}
      type="text"
      inputMode="text"
      autoComplete="off"
      value={draft}
      placeholder={DATE_FORMAT_LABEL[format]}
      maxLength={10}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commit(); } }}
    />
  );
}
