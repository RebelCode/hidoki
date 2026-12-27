import { t } from '../i18n/index.ts';

// The warm line with stations, for step progress. Stations before the current one are done.
// The visible labels and aria-current carry the state; the hidden line says the step in words.
export function StationLine({ label, stations, current }: { label: string; stations: string[]; current: number }) {
  const step = Math.min(Math.max(current, 0), stations.length - 1);
  return (
    <div className="station-wrap">
      <ol className="station-line" aria-label={label}>
        {stations.map((name, i) => (
          <li key={name} className={i < step ? 'station is-done' : 'station'} aria-current={i === step ? 'step' : undefined}>
            <span className="station-node" aria-hidden="true" />
            <span>{name}</span>
          </li>
        ))}
      </ol>
      <p className="visually-hidden">{t('ui.stationLine.step', { n: step + 1, total: stations.length, name: stations[step] ?? '' })}</p>
    </div>
  );
}
