import { useRef, type KeyboardEvent } from 'react';
import { t } from '../i18n/index.ts';
import { setTheme, THEME_CHOICES, useThemeChoice, type ThemeChoice } from '../lib/theme.ts';

const LABEL: Record<ThemeChoice, () => string> = {
  system: () => t('appearance.system'),
  light: () => t('appearance.light'),
  dark: () => t('appearance.dark'),
};

export function appearanceLabel(choice: ThemeChoice): string {
  return LABEL[choice]();
}

// System / Light / Dark as one segmented radio group, shared by the workspace menu and account
// settings so both always show the same value. Left and right arrows move between options and
// Space or Enter picks one; choosing never closes the menu around it, so the result is visible.
export function AppearanceControl({ className, labelledBy }: { className?: string; labelledBy?: string }) {
  const choice = useThemeChoice();
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    const step = e.key === 'ArrowRight' ? 1 : e.key === 'ArrowLeft' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    e.stopPropagation();
    const at = refs.current.findIndex((el) => el === document.activeElement);
    const from = at < 0 ? THEME_CHOICES.indexOf(choice) : at;
    refs.current[(from + step + THEME_CHOICES.length) % THEME_CHOICES.length]?.focus();
  };
  return (
    <div
      className={'seg appearance-seg' + (className ? ' ' + className : '')}
      role="radiogroup"
      aria-label={labelledBy ? undefined : t('appearance.label')}
      aria-labelledby={labelledBy}
      onKeyDown={onKeyDown}
    >
      {THEME_CHOICES.map((c, i) => (
        <button
          key={c}
          ref={(el) => { refs.current[i] = el; }}
          type="button"
          role="radio"
          aria-checked={c === choice}
          tabIndex={c === choice ? 0 : -1}
          className={'seg-item' + (c === choice ? ' is-active' : '')}
          onClick={() => setTheme(c)}
        >
          {appearanceLabel(c)}
        </button>
      ))}
    </div>
  );
}
