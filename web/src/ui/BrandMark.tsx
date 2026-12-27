import { useId } from 'react';
import { BRAND } from '../brand.ts';

// The hidoki.app mark (the same artwork as public/favicon.svg). Each instance needs its own
// gradient id, since a page can show the mark more than once.
export function BrandMark({ className = 'brand-mark' }: { className?: string }) {
  const id = `hk-sun-${useId().replace(/:/g, '')}`;
  return (
    <svg className={className} viewBox="0 0 32 32" aria-hidden="true" focusable="false">
      <defs>
        <linearGradient id={id} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#ffd84a" />
          <stop offset=".5" stopColor="#ff8f3f" />
          <stop offset="1" stopColor="#ff3d8b" />
        </linearGradient>
      </defs>
      <rect width="32" height="32" rx="8" fill="#170d2b" />
      <path d="M6.5 19a9.5 9.5 0 0 1 19 0z" fill={`url(#${id})`} />
      <path d="M5 14.1h22M5 16.3h22" stroke="#170d2b" strokeWidth="1" />
      <path d="M5 18.2h22" stroke="#170d2b" strokeWidth="1.3" />
      <path d="M3 19.6h26" stroke="#ff5fae" strokeWidth="1.4" />
      <path d="M16 20.4V29M12.2 20.4 7 29m12.8-8.6L25 29M5.2 23.4h21.6M3.4 26.6h25.2" stroke="#3fdcf7" strokeWidth="1" opacity=".9" />
    </svg>
  );
}

// The mark beside "Hidoki" in Fraunces. Screen readers hear the name once.
export function BrandLockup() {
  return (
    <span className="brand-lockup">
      <BrandMark />
      <span className="wordmark-text">{BRAND.name}</span>
    </span>
  );
}
