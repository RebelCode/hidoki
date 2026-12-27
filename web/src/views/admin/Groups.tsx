import { useEffect, useMemo, useState, type FormEvent } from 'react';
import { api } from '../../api/client.ts';
import type { Group, Id } from '../../api/types.ts';
import { readOnlyMessage } from '../../lib/billing.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useReadOnly } from '../../store/billing.ts';
import { setState, useStore } from '../../store/store.ts';
import { Dialog } from '../../ui/Dialog.tsx';
import { Icon } from '../../ui/Icon.tsx';
import { EmptyState } from '../ListStates.tsx';
import { PeoplePicker, Section, deferred } from '../settings/common.tsx';
import { formatList, joinList, t } from '../../i18n/index.ts';

const putGroups = (fn: (g: Group[]) => Group[]) => setState((s) => ({ ...s, groups: fn(s.groups) }));

function GroupDialog({ ws, group, onClose }: { ws: Id; group: Group | 'new' | null; onClose: () => void }) {
  const readOnly = useReadOnly();
  const users = useStore((s) => s.users);
  const people = useMemo(() => Object.values(users).filter((u) => !u.removed && !u.bot).sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const [name, setName] = useState('');
  const [description, setDescription] = useState('');
  const [members, setMembers] = useState<Id[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  useEffect(() => {
    if (!group) return;
    setName(group === 'new' ? '' : group.name);
    setDescription(group === 'new' ? '' : group.description ?? '');
    setMembers(group === 'new' ? [] : group.userIds);
    setError('');
  }, [group]);
  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setError('');
    try {
      if (group === 'new') {
        const g = await api.createGroup(ws, { name: name.trim(), description, userIds: members });
        putGroups((cur) => [...cur, g].sort((a, b) => a.name.localeCompare(b.name)));
        toast({ message: t('admin.groups.groupCreated', { name: g.name }) });
      } else if (group) {
        let g = await api.updateGroup(group.id, { name: name.trim(), description });
        const same = g.userIds.length === members.length && members.every((m) => g.userIds.includes(m));
        if (!same) g = await api.setGroupMembers(group.id, members);
        putGroups((cur) => cur.map((x) => (x.id === g.id ? g : x)));
        toast({ message: t('admin.groups.groupSaved') });
      }
      onClose();
    } catch (err) {
      setError(errorMessage(err));
    } finally {
      setBusy(false);
    }
  };
  return (
    <Dialog open={!!group} onClose={onClose} title={group === 'new' ? t('admin.groups.newGroup') : t('admin.groups.editGroup')} className="dialog-wide">
      <form className="stack" onSubmit={save}>
        <label className="field"><span className="field-label">{t('admin.groups.name')}</span><input className="input" value={name} onChange={(e) => setName(e.target.value)} required maxLength={100} autoFocus placeholder={t('admin.groups.eGDesign')} /></label>
        <label className="field"><span className="field-label">{t('admin.groups.description')}</span><input className="input" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={1000} placeholder={t('admin.groups.optional')} /></label>
        <PeoplePicker users={people} selected={members} onChange={setMembers} label={t('admin.groups.members')} />
        {error && <p className="field-error" role="alert">{error}</p>}
        <div className="row-end">
          <button type="button" className="btn" onClick={onClose}>{t('admin.groups.cancel')}</button>
          <button type="submit" className="btn btn-primary" disabled={busy || readOnly} title={readOnly ? readOnlyMessage() : undefined}>{busy ? t('admin.groups.saving') : group === 'new' ? t('admin.groups.createGroup') : t('admin.groups.save')}</button>
        </div>
      </form>
    </Dialog>
  );
}

export function Groups({ ws }: { ws: Id }) {
  const readOnly = useReadOnly();
  const groups = useStore((s) => s.groups);
  const users = useStore((s) => s.users);
  const [editing, setEditing] = useState<Group | 'new' | null>(null);
  const remove = (g: Group) => {
    putGroups((cur) => cur.filter((x) => x.id !== g.id));
    deferred(t('admin.groups.groupDeleted', { name: g.name }), () => api.deleteGroup(g.id),
      () => putGroups((cur) => [...cur, g].sort((a, b) => a.name.localeCompare(b.name))),
      (e) => {
        putGroups((cur) => [...cur, g].sort((a, b) => a.name.localeCompare(b.name)));
        toast({ tone: 'error', message: t('admin.groups.couldnTDeleteThe', { errorMessage: errorMessage(e) }) });
      });
  };
  return (
    <Section title={t('admin.groups.groups')} description={t('admin.groups.mentionOrNotifyA')}
      action={<button type="button" className="btn btn-primary" onClick={() => setEditing('new')} disabled={readOnly} title={readOnly ? readOnlyMessage() : undefined}><Icon name="plus" />{t('admin.groups.newGroup')}</button>}>
      {groups.length ? (
        <ul className="rows">
          {groups.map((g) => {
            const names = g.userIds.map((id) => users[id]?.shortName).filter(Boolean);
            return (
              <li key={g.id} className="item-row">
                <span className="group-badge" aria-hidden="true"><Icon name="users" /></span>
                <div className="item-main">
                  <span className="item-title">{g.name}</span>
                  <span className="muted small truncate">{t('admin.groups.personCount', { count: g.userIds.length })}{names.length ? ': ' + (names.length > 6 ? formatList([...names.slice(0, 6), t('admin.groups.more', { count: names.length - 6 })]) : joinList(names)) : ''}</span>
                </div>
                <div className="item-actions">
                  <button type="button" className="btn btn-s" onClick={() => setEditing(g)}>{t('admin.groups.edit')}</button>
                  <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => remove(g)}>{t('admin.groups.delete')}</button>
                </div>
              </li>
            );
          })}
        </ul>
      ) : (
        <EmptyState title={t('admin.groups.noGroupsYet')} action={<button type="button" className="btn" onClick={() => setEditing('new')}>{t('admin.groups.createAGroup')}</button>}>{t('admin.groups.groupsLikeSupportOr')}</EmptyState>
      )}
      <GroupDialog ws={ws} group={editing} onClose={() => setEditing(null)} />
    </Section>
  );
}
