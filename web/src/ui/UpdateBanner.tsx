import { UPDATE_TEXT, useNewVersion } from '../lib/updateCheck.ts';

export function UpdateBanner() {
  const fresh = useNewVersion();
  if (!fresh) return null;
  return (
    <div className="update-banner" role="status">
      <span>{UPDATE_TEXT.title}</span>
      <button type="button" className="btn btn-primary btn-s" onClick={() => location.reload()}>{UPDATE_TEXT.action}</button>
    </div>
  );
}
