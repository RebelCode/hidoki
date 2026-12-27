import { useEffect, useState, type FormEvent } from 'react';
import { useSearchParams } from 'react-router';
import { api } from '../../api/client.ts';
import type { Id, Invite, Role, WorkspaceUser } from '../../api/types.ts';
import { readOnlyMessage } from '../../lib/billing.ts';
import { errorMessage, toast } from '../../store/actions.ts';
import { useReadOnly } from '../../store/billing.ts';
import { guestChannelText } from '../../lib/guestChannels.ts';
import { parseEmails } from '../../lib/inviteEmails.ts';
import { invitableRoles } from '../../lib/invitePolicy.ts';
import { setState, useStore } from '../../store/store.ts';
import { AuthorBadge, userBadge } from '../../ui/AiBadge.tsx';
import { Avatar } from '../../ui/Avatar.tsx';
import { Dialog } from '../../ui/Dialog.tsx';
import { EmptyState } from '../ListStates.tsx';
import { ConfirmDialog, CopyField, ResourceView, formatDate, useResource, type Resource } from '../settings/common.tsx';
import { joinList, t } from '../../i18n/index.ts';

const ROLE_LABEL: Record<Role, string> = { get ADMIN() { return t('admin.members.admin'); }, get USER() { return t('admin.members.member'); }, get GUEST() { return t('admin.members.guest'); } };
const ROLES: Role[] = ['ADMIN', 'USER', 'GUEST'];
type Show = 'active' | 'pending' | 'removed';

function patchStoreUser(u: Partial<WorkspaceUser> & { id: Id }) {
  setState((s) => (s.users[u.id] ? { ...s, users: { ...s.users, [u.id]: { ...s.users[u.id], ...u } } } : s));
}

// Twist's Invite link: one link for the whole team that anyone who may invite can copy and an admin can reset.
function InviteLink({ ws, admin }: { ws: Id; admin: boolean }) {
  const r = useResource(() => api.inviteLink(ws), [ws]);
  const [busy, setBusy] = useState(false);
  const [asking, setAsking] = useState(false);
  const reset = async () => {
    setBusy(true);
    try {
      const link = await api.resetInviteLink(ws);
      r.set(() => link);
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
      throw e;
    } finally {
      setBusy(false);
    }
  };
  return (
    <ResourceView r={r} skeleton={1}>
      {(link) => (
        <section className="invite-bar" aria-label={t('admin.members.inviteLink')}>
          <h2 className="sub-head">{t('admin.members.inviteLink')}</h2>
          <p className="muted small">
            {link ? t('admin.members.shareThisLinkWith') : t('admin.members.thisTeamHasNo')}
            {admin && <> <button type="button" className="btn btn-s btn-quiet-danger" disabled={busy} onClick={() => (link ? setAsking(true) : void reset())}>{link ? t('admin.members.resetLink') : t('admin.members.createLink')}</button></>}
          </p>
          {link && <CopyField label={t('admin.members.inviteLink')} value={link} compact />}
          <ConfirmDialog open={asking} title={t('admin.members.resetLink')} confirmLabel={t('admin.members.resetLink')} onClose={() => setAsking(false)} onConfirm={reset}>
            {t('admin.members.theCurrentLinkStops')}
          </ConfirmDialog>
        </section>
      )}
    </ResourceView>
  );
}

type InviteLinks = { email: string; url: string }[];

function InviteDialog({ open, onClose, ws, roles, admin, r, links, setLinks }: { open: boolean; onClose: () => void; ws: Id; roles: Role[]; admin: boolean; r: Resource<Invite[]>; links: InviteLinks; setLinks: (f: (cur: InviteLinks) => InviteLinks) => void }) {
  const readOnly = useReadOnly();
  const channels = useStore((s) => s.channels);
  const choices = Object.values(channels).filter((c) => c.workspaceId === ws && !c.archived && (c.public || c.isMember)).sort((a, b) => a.name.localeCompare(b.name));
  const [text, setText] = useState('');
  const [role, setRole] = useState<Role>(roles.includes('USER') ? 'USER' : roles[0]!);
  const [picked, setPicked] = useState<Id[]>([]);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const parsed = parseEmails(text);
  const submit = async (e: FormEvent) => {
    e.preventDefault();
    if (!parsed.emails.length) return setError(t('admin.members.enterAtLeastOne'));
    if (role === 'GUEST' && !picked.length) return setError(t('admin.members.guestsMustBePart'));
    if (parsed.invalid.length) return setError(t('admin.members.theseDonTLook', { join: joinList(parsed.invalid) }));
    setBusy(true);
    setError('');
    setLinks(() => []);
    const failed: string[] = [];
    const sent: Invite[] = [];
    const shown: InviteLinks = [];
    for (const email of parsed.emails) {
      try {
        const res = await api.createInvite(ws, email, role, picked);
        sent.push(res.invite);
        if (res.link) shown.push({ email: res.invite.email, url: res.link });
      } catch (err) {
        failed.push(email + ': ' + errorMessage(err));
      }
    }
    if (admin && sent.length) r.set((cur) => [...sent.reverse(), ...cur]);
    setLinks(() => shown);
    if (sent.length && !shown.length) toast({ message: sent.length === 1 ? t('admin.members.inviteEmailedTo', { email: sent[0]!.email }) : t('admin.members.invitesEmailed', { count: sent.length }) });
    if (failed.length) setError(failed.join('\n'));
    else {
      setText('');
      if (!shown.length) onClose();
    }
    setBusy(false);
  };
  const count = parsed.emails.length;
  return (
    <Dialog open={open} onClose={onClose} title={t('admin.members.invitePeople')}>
      <div className="stack">
        <p className="muted small">{t('admin.members.invitesExpireAfter7')}</p>
        <form className="stack" onSubmit={submit}>
          <div className="inline-form">
            <label className="field grow"><span className="field-label">{t('admin.members.inviteByEmail')}</span><input className="input" value={text} onChange={(e) => setText(e.target.value)} placeholder={t('admin.members.separateMultipleEmailsWith')} /></label>
            <label className="field"><span className="field-label">{t('admin.members.newPeopleWillBe')}</span>
              <select className="input" value={role} onChange={(e) => setRole(e.target.value as Role)}>{ROLES.filter((x) => roles.includes(x)).map((x) => <option key={x} value={x}>{ROLE_LABEL[x]}</option>)}</select>
            </label>
          </div>
          {choices.length > 0 && (
            <fieldset className="choice-row">
              <legend className="field-label">{t('admin.members.addToChannels')}</legend>
              {choices.map((c) => (
                <label key={c.id} className="choice"><input type="checkbox" checked={picked.includes(c.id)} onChange={() => setPicked((cur) => (cur.includes(c.id) ? cur.filter((x) => x !== c.id) : [...cur, c.id]))} />{c.name}</label>
              ))}
              {role === 'GUEST' && <span className="field-hint">{t('admin.members.guestsMustBePart2')}</span>}
            </fieldset>
          )}
          <div className="row-end"><button type="submit" className="btn btn-primary" disabled={busy || readOnly} title={readOnly ? readOnlyMessage() : undefined}>{busy ? t('admin.members.inviting') : count === 1 ? t('admin.members.sendInvite') : count > 1 ? t('admin.members.sendInvitesCount', { count }) : t('admin.members.sendInvites')}</button></div>
        </form>
        {error && <p className="field-error" role="alert" style={{ whiteSpace: 'pre-line' }}>{error}</p>}
        {links.length > 0 && (
          <div className="reveal stack" role="status">
            {links.map((l) => <CopyField key={l.email} label={t('admin.members.inviteLinkFor', { email: l.email })} value={l.url} hint={t('admin.members.thisServerDoesnT')} />)}
            <div className="row-end"><button type="button" className="btn" onClick={() => { setLinks(() => []); onClose(); }}>{t('admin.members.done')}</button></div>
          </div>
        )}
      </div>
    </Dialog>
  );
}

function PendingInvites({ r, needle, setLinks, onLink }: { r: Resource<Invite[]>; needle: string; setLinks: (f: (cur: InviteLinks) => InviteLinks) => void; onLink: () => void }) {
  const channels = useStore((s) => s.channels);
  const names = (ids?: Id[]) => (ids ?? []).map((id) => channels[id]?.name).filter(Boolean) as string[];
  const revoke = async (inv: Invite) => {
    try {
      await api.revokeInvite(inv.id);
      r.set((cur) => cur.filter((x) => x.id !== inv.id));
      setLinks((cur) => cur.filter((l) => l.email !== inv.email));
      toast({ message: t('admin.members.inviteForRevokedInvite', { email: inv.email }) });
    } catch (err) {
      toast({ tone: 'error', message: t('admin.members.couldnTRevokeThe', { errorMessage: errorMessage(err) }) });
    }
  };
  const resend = async (inv: Invite) => {
    try {
      const res = await api.resendInvite(inv.id);
      r.set((cur) => cur.map((x) => (x.id === inv.id ? res.invite : x)));
      if (res.link) {
        setLinks((cur) => [...cur.filter((l) => l.email !== inv.email), { email: inv.email, url: res.link! }]);
        onLink();
      } else toast({ message: t('admin.members.inviteSentAgainTo', { email: inv.email }) });
    } catch (err) {
      toast({ tone: 'error', message: t('admin.members.couldnTResendThe', { errorMessage: errorMessage(err) }) });
    }
  };
  return (
    <ResourceView r={r} skeleton={2}>
      {(all) => {
        const invites = all.filter((inv) => !needle || inv.email.toLowerCase().includes(needle));
        return invites.length ? (
        <>
          <h3 className="sub-head">{t('admin.members.pending')}</h3>
          <ul className="rows">
            {invites.map((inv) => {
              const expired = inv.expiresAt * 1000 < Date.now();
              const into = names(inv.channelIds);
              return (
                <li key={inv.id} className="item-row">
                  <div className="item-main">
                    <span className="item-title">{inv.email}</span>
                    <span className="muted small">{ROLE_LABEL[inv.role]} · {expired ? t('admin.members.expired') : t('admin.members.expires')}{formatDate(inv.expiresAt)}{into.length ? ' · ' + joinList(into.map((n) => '#' + n)) : ''}</span>
                  </div>
                  <button type="button" className="btn btn-s" onClick={() => void resend(inv)}>{t('admin.members.resendInvite')}</button>
                  <button type="button" className="btn btn-s" onClick={() => revoke(inv)}>{t('admin.members.revoke')}</button>
                </li>
              );
            })}
          </ul>
        </>
        ) : null;
      }}
    </ResourceView>
  );
}

export function InviteLinkBar({ ws, admin }: { ws: Id; admin: boolean }) {
  const roles = invitableRoles(useStore((s) => s.workspaces.find((w) => w.id === ws)));
  return roles.length > 0 ? <InviteLink ws={ws} admin={admin} /> : null;
}

// A guest only sees the channels they were added to, so an admin can see that list and clear it.
function GuestChannels({ ws, user, onClose }: { ws: Id; user: WorkspaceUser | null; onClose: () => void }) {
  const [channels, setChannels] = useState<{ id: Id; name: string; public: boolean }[] | null>(null);
  const [failed, setFailed] = useState(false);
  const [confirm, setConfirm] = useState(false);
  useEffect(() => {
    setChannels(null);
    setFailed(false);
    if (!user) return;
    let live = true;
    api.guestChannels(ws, user.id).then((c) => live && setChannels(c), () => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [ws, user]);
  const text = user && channels ? guestChannelText(user.name, channels) : null;
  return (
    <>
      <Dialog open={!!user && !confirm} onClose={onClose} title={user ? t('admin.members.channelsFor', { name: user.name }) : ''}>
        <div className="stack">
          {failed && <p className="field-error" role="alert">{t('admin.members.couldnTLoadChannel')}</p>}
          {!failed && !channels && <p className="muted">{t('admin.members.loading')}</p>}
          {text && (
            <>
              <p>{text.summary}</p>
              {channels!.length > 0 && <p className="muted small">{text.detail}</p>}
              <ul className="rows">{channels!.map((c) => <li key={c.id} className="item-row"><span className="item-title">{c.public ? '#' : '🔒'} {c.name}</span></li>)}</ul>
            </>
          )}
          <div className="row-end">
            {channels && channels.length > 0 && <button type="button" className="btn btn-danger" onClick={() => setConfirm(true)}>{t('admin.members.removeFromAllChannels')}</button>}
            <button type="button" className="btn" onClick={onClose}>{t('admin.members.close')}</button>
          </div>
        </div>
      </Dialog>
      <ConfirmDialog open={confirm} title={t('admin.members.removeFromAllChannels2')} confirmLabel={t('admin.members.remove')} danger onClose={() => setConfirm(false)}
        onConfirm={async () => {
          try {
            setChannels(await api.removeGuestChannels(ws, user!.id));
          } catch (e) {
            toast({ tone: 'error', message: t('admin.members.guestCouldnTBe') });
            throw e;
          }
        }}>
        {text?.confirm}
      </ConfirmDialog>
    </>
  );
}

export function Members({ ws, admin }: { ws: Id; admin: boolean }) {
  const r = useResource(() => api.users(ws), [ws]);
  const meId = useStore((s) => s.me?.id);
  const roles = invitableRoles(useStore((s) => s.workspaces.find((w) => w.id === ws)));
  const [params, setParams] = useSearchParams();
  const q = params.get('q') ?? '';
  const show: Show = params.get('show') === 'pending' ? 'pending' : params.get('show') === 'removed' ? 'removed' : 'active';
  const [removing, setRemoving] = useState<WorkspaceUser | null>(null);
  const [guest, setGuest] = useState<WorkspaceUser | null>(null);
  const [inviting, setInviting] = useState(false);
  const [links, setLinks] = useState<InviteLinks>([]);
  // Only admins see who is still pending; a member who may invite just sends.
  const invites = useResource(() => (admin ? api.invites(ws) : Promise.resolve([] as Invite[])), [ws, admin]);
  const setParam = (k: string, v: string, replace = true) => {
    const next = new URLSearchParams(params);
    if (v) next.set(k, v);
    else next.delete(k);
    setParams(next, { replace });
  };

  const changeRole = async (u: WorkspaceUser, role: Role) => {
    const prev = u.role;
    r.set((cur) => cur.map((x) => (x.id === u.id ? { ...x, role } : x)));
    try {
      await api.setRole(ws, u.id, role);
      patchStoreUser({ id: u.id, role });
      toast({ message: t('admin.members.nowRole', { name: u.name, role: role === 'ADMIN' ? t('admin.members.roleAdmin') : role === 'USER' ? t('admin.members.roleMember') : t('admin.members.roleGuest') }) });
    } catch (e) {
      r.set((cur) => cur.map((x) => (x.id === u.id ? { ...x, role: prev } : x)));
      toast({ tone: 'error', message: t('admin.members.couldnTChangeThe', { errorMessage: errorMessage(e) }) });
    }
  };

  const sendLink = async (u: WorkspaceUser) => {
    try {
      if (!u.email) return;
      await api.requestPasswordReset(u.email);
      toast({ message: t('admin.members.ifEmailIsSet', { name: u.name }) });
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    }
  };

  return (
    <div className="stack-l">
      <section className="stack">
        <ResourceView r={r} skeleton={6}>
          {(users) => {
            const counts = {
              active: users.filter((u) => !u.removed && !u.pending).length,
              pending: users.filter((u) => !u.removed && u.pending).length + (admin ? invites.data?.length ?? 0 : 0),
              removed: users.filter((u) => u.removed).length,
            };
            const needle = q.trim().toLowerCase();
            const shownInvites = show === 'pending' && admin ? (invites.data ?? []).filter((inv) => !needle || inv.email.toLowerCase().includes(needle)).length : 0;
            const list = users
              .filter((u) => (show === 'removed' ? u.removed : show === 'pending' ? !u.removed && u.pending : !u.removed && !u.pending))
              .filter((u) => !needle || (u.name + ' ' + u.email).toLowerCase().includes(needle));
            return (
              <>
                <div className="list-tools">
                  <div className="tabs tabs-inline" role="tablist" aria-label={t('admin.members.memberFilter')}>
                    {(['active', 'pending', 'removed'] as Show[]).map((s) => (
                      <button key={s} type="button" role="tab" aria-selected={show === s} className={'tab' + (show === s ? ' is-active' : '')} onClick={() => setParam('show', s === 'active' ? '' : s)}>
                        {s === 'active' ? t('admin.members.members') : s === 'pending' ? t('admin.members.notJoinedYet') : t('admin.members.removed')}<span className="count">{counts[s]}</span>
                      </button>
                    ))}
                  </div>
                  <div className="list-tools-end">
                    <input className="input input-s" type="search" placeholder={t('admin.members.filterByNameOr')} value={q} onChange={(e) => setParam('q', e.target.value)} aria-label={t('admin.members.filterMembers')} />
                    {roles.length > 0 && <button type="button" className="btn btn-primary" onClick={() => setInviting(true)}>{t('admin.members.invitePeople')}</button>}
                  </div>
                </div>
                {show === 'pending' && admin && <PendingInvites r={invites} needle={needle} setLinks={setLinks} onLink={() => setInviting(true)} />}
                {list.length ? (
                  <ul className="rows">
                    {list.map((u) => (
                      <li key={u.id} className="item-row">
                        <Avatar user={u} />
                        <div className="item-main">
                          <span className="item-title">{u.name}{u.id === meId && <span className="muted"> {t('admin.members.you')}</span>}{u.kind === 'agent' ? <AuthorBadge kind={userBadge(u)} /> : u.bot && <span className="badge">{t('admin.members.bot')}</span>}</span>
                          <span className="muted small truncate">{userBadge(u) === 'app' ? t('ui.aiBadge.app') : u.kind === 'agent' ? t('admin.members.aiAgent') : u.email}{u.joinedAt ? t('admin.members.joined', { date: formatDate(u.joinedAt) }) : ''}</span>
                          {u.importUnconfirmed && <span className="small">{t('admin.members.importUnconfirmed')}</span>}
                        </div>
                        {admin && !u.removed ? (
                          <div className="item-actions">
                            {u.pending && !u.importUnconfirmed && <button type="button" className="btn btn-s" onClick={() => sendLink(u)}>{t('admin.members.emailSignInLink')}</button>}
                            {u.role === 'GUEST' && <button type="button" className="btn btn-s" onClick={() => setGuest(u)}>{t('admin.members.channels')}</button>}
                            <select className="input input-s" value={u.role} onChange={(e) => changeRole(u, e.target.value as Role)} aria-label={t('admin.members.roleFor', { name: u.name })}>
                              {ROLES.map((x) => <option key={x} value={x}>{ROLE_LABEL[x]}</option>)}
                            </select>
                            <button type="button" className="btn btn-s btn-quiet-danger" onClick={() => setRemoving(u)} disabled={u.id === meId} title={u.id === meId ? t('admin.members.youCanTRemove') : undefined}>{t('admin.members.remove')}</button>
                          </div>
                        ) : (
                          <span className="badge">{u.removed ? t('admin.members.removed') : ROLE_LABEL[u.role]}</span>
                        )}
                      </li>
                    ))}
                  </ul>
                ) : shownInvites > 0 ? null : needle ? (
                  <EmptyState title={t('admin.members.noOneMatches', { q })} action={<button type="button" className="btn" onClick={() => setParam('q', '')}>{t('admin.members.clearFilter')}</button>} />
                ) : (
                  <EmptyState title={show === 'removed' ? t('admin.members.noRemovedMembers') : show === 'pending' ? t('admin.members.everyoneHasJoined') : t('admin.members.noMembersYet')}>
                    {show === 'pending' ? t('admin.members.peopleBroughtInBy') : show === 'removed' ? t('admin.members.peopleYouRemoveFrom') : t('admin.members.inviteYourTeamAbove')}
                  </EmptyState>
                )}
                {list.length + shownInvites > 0 && <p className="list-end">{t('admin.members.showingOf', { shown: list.length + shownInvites, total: counts[show] })}</p>}
              </>
            );
          }}
        </ResourceView>
      </section>
      {roles.length > 0 && <InviteDialog open={inviting} onClose={() => setInviting(false)} ws={ws} roles={roles} admin={admin} r={invites} links={links} setLinks={setLinks} />}
      <GuestChannels ws={ws} user={guest} onClose={() => setGuest(null)} />
      <ConfirmDialog open={!!removing} title={t('admin.members.remove2', { value: (removing?.name ?? '') })} confirmLabel={t('admin.members.remove')} danger onClose={() => setRemoving(null)}
        onConfirm={async () => {
          const u = removing!;
          await api.removeMember(ws, u.id);
          r.set((cur) => cur.map((x) => (x.id === u.id ? { ...x, removed: true } : x)));
          patchStoreUser({ id: u.id, removed: true });
          toast({ message: t('admin.members.wasRemoved', { name: u.name }) });
        }}>
        {t('admin.members.theyLoseAccessTo')}
      </ConfirmDialog>
    </div>
  );
}
