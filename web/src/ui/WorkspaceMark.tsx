import type { Workspace } from '../api/types.ts';

// The team's logo when it has one, otherwise its first letter.
export function WorkspaceMark({ workspace, small, xl }: { workspace?: Pick<Workspace, 'name' | 'avatarUrl'>; small?: boolean; xl?: boolean }) {
  const name = workspace?.name ?? '';
  const cls = 'ws-mark' + (small ? ' ws-mark-s' : '') + (xl ? ' ws-mark-xl' : '');
  return workspace?.avatarUrl
    ? <span className={cls + ' ws-mark-img'} aria-hidden="true"><img src={workspace.avatarUrl} alt="" /></span>
    : <span className={cls} aria-hidden="true">{name.slice(0, 1)}</span>;
}
