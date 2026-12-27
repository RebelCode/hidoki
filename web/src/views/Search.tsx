import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import { Link, useNavigate, useSearchParams } from 'react-router';
import { api } from '../api/client.ts';
import type { Id, SearchResult } from '../api/types.ts';
import { hasFilters, isSearchable, oneRowPerThread, markTerms, parseSnippet, SEARCH_SORT_LABEL, SEARCH_TYPE_LABEL, searchStateFromParams, searchStateToParams, toApiParams, type SearchState, type SearchType } from '../lib/search.ts';
import { noConnection, offlineExplanation } from '../lib/offlineText.ts';
import { useOnline } from '../lib/online.ts';
import { errorMessage, startConversation, toast } from '../store/actions.ts';
import { useStore } from '../store/store.ts';
import { Avatar } from '../ui/Avatar.tsx';
import { ChannelIcon, Icon } from '../ui/Icon.tsx';
import { DateInput } from '../ui/DateInput.tsx';
import { RelativeTime } from '../ui/Time.tsx';
import { threadPath } from '../ui/nav.ts';
import { conversationTitle } from './ConversationDialogs.tsx';
import { EmptyState, ErrorState, Loading } from './ListStates.tsx';
import { PhoneLogo } from './PageTop.tsx';
import { useShell } from './shellContext.ts';
import { t as tr } from '../i18n/index.ts';

const PAGE = 30;

function resultPath(ws: Id, r: SearchResult): string | null {
  if (r.kind === 'message') return r.conversationId ? `/w/${ws}/msg/${r.conversationId}#m${r.id}` : null;
  if (!r.channelId || !r.threadId) return null;
  return threadPath(ws, r.channelId, r.threadId, undefined, r.kind === 'comment' ? '#c' + r.id : '');
}

function Snippet({ html, author }: { html: string; author: string }) {
  const parts = useMemo(() => parseSnippet(html), [html]);
  return <p className="result-snippet">{author}: {parts.map((p, i) => (p.mark ? <mark key={i}>{p.text}</mark> : p.text))}</p>;
}
function ResultRow({ ws, r, q }: { ws: Id; r: SearchResult; q: string }) {
  const author = useStore((s) => (r.creator ? s.users[r.creator] : undefined));
  const channel = useStore((s) => (r.channelId ? s.channels[r.channelId] : undefined));
  const conv = useStore((s) => (r.conversationId ? s.conversations[r.conversationId] : undefined));
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const to = resultPath(ws, r);
  const where = r.kind === 'message'
    ? conv ? conversationTitle(conv, users, meId) : tr('search.directMessage')
    : channel?.name ?? tr('search.channel');
  const title = r.kind === 'message' ? where : r.title || tr('search.untitledThread');
  const titleParts = markTerms(title, q);
  const titleNode = titleParts.map((p, i) => (p.mark ? <mark key={i}>{p.text}</mark> : p.text));
  const who = r.creator !== null && r.creator === meId ? tr('search.me') : author?.shortName ?? tr('search.formerMember');
  return (
    <li className="result">
      <Avatar user={author} size="l" />
      <div className="result-main">
        <div className="result-head">
          {to ? <Link className="result-link" to={to}>{titleNode}</Link> : <span className="result-link">{titleNode}</span>}
          <span className="result-time"><RelativeTime at={r.postedAt} /></span>
        </div>
        <Snippet html={r.snippet} author={who} />
      </div>
      <span className="result-chip">
        <span className="result-chip-label">{r.kind === 'message' ? tr('search.messages') : where}</span>
        {r.kind === 'message' ? <Icon name="message" /> : <ChannelIcon channel={channel} />}
      </span>
    </li>
  );
}

type Status = 'idle' | 'loading' | 'ready' | 'error';

function PeopleMatches({ ws, q }: { ws: Id; q: string }) {
  const users = useStore((s) => s.users);
  const meId = useStore((s) => s.me?.id);
  const navigate = useNavigate();
  const [busy, setBusy] = useState<Id | null>(null);
  const starting = useRef(false);
  const needle = q.trim().toLowerCase();
  const people = useMemo(() => needle.length < 2 ? [] : Object.values(users)
    .filter((u) => !u.bot && !u.removed && u.name.toLowerCase().includes(needle))
    .sort((a, b) => a.name.localeCompare(b.name))
    .slice(0, 5), [users, needle]);
  if (!people.length) return null;
  const message = async (id: Id) => {
    if (starting.current) return;
    starting.current = true;
    setBusy(id);
    try {
      const conv = await startConversation(id === meId ? [] : [id]);
      navigate(`/w/${ws}/msg/${conv.id}`);
    } catch (e) {
      toast({ tone: 'error', message: errorMessage(e) });
    } finally {
      starting.current = false;
      setBusy(null);
    }
  };
  return (
    <section className="people-results" aria-label={tr('search.people')}>
      <h2 className="result-count">{tr('search.people')}</h2>
      <ul className="result-list">
        {people.map((u) => (
          <li key={u.id} className="result person-result">
            <Avatar user={u} size="s" />
            <div className="result-main">
              <span className="person-result-name">{u.name}{u.id === meId ? tr('search.you') : ''}</span>
              {u.profession && <p className="result-meta">{u.profession}</p>}
            </div>
            <button type="button" className="btn btn-s" disabled={busy !== null} onClick={() => void message(u.id)} aria-label={tr('search.message2', { name: u.name })}>
              <Icon name="message" /> {tr('search.message')}
            </button>
          </li>
        ))}
      </ul>
    </section>
  );
}

export function SearchPage({ ws }: { ws: Id }) {
  const { openSidebar } = useShell();
  const [params, setParams] = useSearchParams();
  const state = useMemo(() => searchStateFromParams(params), [params]);
  const [draft, setDraft] = useState(state.q);
  const typed = useRef(state.q);
  const [results, setResults] = useState<SearchResult[]>([]);
  const [status, setStatus] = useState<Status>('idle');
  const [slow, setSlow] = useState(false);
  const [error, setError] = useState('');
  const [hasMore, setHasMore] = useState(false);
  const [more, setMore] = useState(false);
  const [retry, setRetry] = useState(0);
  const seq = useRef(0);
  const input = useRef<HTMLInputElement>(null);
  const list = useRef<HTMLUListElement>(null);

  const channels = useStore((s) => s.channels);
  const users = useStore((s) => s.users);
  const conversations = useStore((s) => s.conversations);
  const convIds = useStore((s) => s.conversationList.ids);
  const meId = useStore((s) => s.me?.id);

  const update = (patch: Partial<SearchState>, replace = true) => setParams(searchStateToParams({ ...state, ...patch }), { replace });

  useEffect(() => {
    if (state.q !== typed.current) {
      typed.current = state.q;
      setDraft(state.q);
    }
  }, [state.q]);

  useEffect(() => {
    if (draft === state.q) return;
    const id = setTimeout(() => {
      typed.current = draft;
      update({ q: draft });
    }, 250);
    return () => clearTimeout(id);
  });

  const apiParams = useMemo(() => toApiParams(state), [state]);
  const key = JSON.stringify(apiParams);

  useEffect(() => {
    const n = ++seq.current;
    setMore(false);
    if (!isSearchable(apiParams.q)) {
      setResults([]);
      setStatus('idle');
      return;
    }
    setStatus('loading');
    setSlow(false);
    const t = setTimeout(() => setSlow(true), 200);
    api.search(ws, { ...apiParams, limit: PAGE }).then(
      (r) => {
        if (n !== seq.current) return;
        setResults(r);
        setHasMore(r.length >= PAGE);
        setStatus('ready');
      },
      (e) => {
        if (n !== seq.current) return;
        setError(errorMessage(e));
        setStatus('error');
      },
    ).finally(() => clearTimeout(t));
    return () => clearTimeout(t);
  }, [ws, key, retry]);

  const loadMore = async () => {
    const last = results.at(-1);
    if (!last || status !== 'ready') return;
    const n = seq.current;
    setMore(true);
    try {
      const fetchBefore = async (cap: number, limit: number) => {
        const page = await api.search(ws, { ...apiParams, before: apiParams.before ? Math.min(apiParams.before, cap) : cap, limit });
        const seen = new Set(results.map((r) => r.kind + r.id));
        return { full: page.length >= limit, fresh: page.filter((r) => !seen.has(r.kind + r.id)) };
      };
      let res;
      if (state.sort === 'newest') {
        res = await fetchBefore(last.postedAt + 1, PAGE + 10);
        if (!res.fresh.length && res.full) res = await fetchBefore(last.postedAt + 1, 100);
        if (!res.fresh.length && res.full) res = await fetchBefore(last.postedAt, PAGE);
      } else {
        // Best match pages by position: the server's order is fixed for a given query.
        const page = await api.search(ws, { ...apiParams, offset: results.length, limit: PAGE });
        const seen = new Set(results.map((r) => r.kind + r.id));
        res = { full: page.length >= PAGE, fresh: page.filter((r) => !seen.has(r.kind + r.id)) };
      }
      if (n !== seq.current) return;
      setResults((cur) => [...cur, ...res.fresh]);
      setHasMore(res.full && res.fresh.length > 0);
    } catch (e) {
      setError(errorMessage(e));
    } finally {
      if (n === seq.current) setMore(false);
    }
  };

  const [titleDraft, setTitleDraft] = useState(state.title ?? '');
  // The title last written to the URL by this field; only a different value (back button, link) replaces what's typed.
  const committedTitle = useRef(state.title);
  useEffect(() => {
    if (state.title === committedTitle.current) return;
    committedTitle.current = state.title;
    setTitleDraft(state.title ?? '');
  }, [state.title]);
  const commitTitle = () => {
    const title = titleDraft.trim() || undefined;
    committedTitle.current = title;
    update({ title }, false);
  };
  const onInputKey = (e: KeyboardEvent<HTMLInputElement>) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      typed.current = draft;
      const title = titleDraft.trim() || undefined;
      committedTitle.current = title;
      update({ q: draft, title });
    } else if (e.key === 'ArrowDown') {
      const first = list.current?.querySelector<HTMLAnchorElement>('.result-link');
      if (first) {
        e.preventDefault();
        first.focus();
      }
    } else if (e.key === 'Escape' && draft) {
      e.preventDefault();
      e.stopPropagation();
      setDraft('');
      typed.current = '';
      update({ q: '' });
    }
  };

  const onListKey = (e: KeyboardEvent<HTMLUListElement>) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp' && e.key !== 'j' && e.key !== 'k') return;
    const links = [...(list.current?.querySelectorAll<HTMLAnchorElement>('.result-link') ?? [])];
    const i = links.indexOf(document.activeElement as HTMLAnchorElement);
    if (i < 0) return;
    e.preventDefault();
    e.stopPropagation();
    const down = e.key === 'ArrowDown' || e.key === 'j';
    if (!down && i === 0) input.current?.focus();
    else links[Math.max(0, Math.min(links.length - 1, i + (down ? 1 : -1)))]?.focus();
  };

  const sortedChannels = useMemo(() => Object.values(channels).sort((a, b) => Number(a.archived) - Number(b.archived) || a.name.localeCompare(b.name)), [channels]);
  const sortedUsers = useMemo(() => Object.values(users).filter((u) => !u.bot).sort((a, b) => a.name.localeCompare(b.name)), [users]);
  const where = state.channelId ? 'ch:' + state.channelId : state.conversationId ? 'cv:' + state.conversationId : '';
  const filtered = hasFilters(state);
  const online = useOnline();
  const rows = useMemo(() => oneRowPerThread(results), [results]);
  const clearFilters = () => {
    committedTitle.current = undefined;
    setTitleDraft('');
    update({ channelId: undefined, conversationId: undefined, authorId: undefined, after: undefined, before: undefined, type: undefined, title: undefined, toId: undefined });
  };

  return (
    <section className="pane pane-main" aria-label={tr('search.search')}>
      <div className="pane-scroll">
        <div className="search">
          <div className="search-head">
            <button type="button" className="icon-btn only-narrow" onClick={openSidebar} aria-label={tr('search.openNavigation')}><Icon name="menu" /></button>
            <PhoneLogo ws={ws} />
            <h1 className="search-title">{tr('search.search')}</h1>
          </div>
          <form className="search-form" role="search" onSubmit={(e) => { e.preventDefault(); if ((titleDraft.trim() || undefined) !== state.title) commitTitle(); }}>
            <label className="search-box">
              <Icon name="search" />
              <span className="visually-hidden">{tr('search.searchThreadsCommentsAnd')}</span>
              <input
                ref={input}
                data-search-input
                type="search"
                className="search-input"
                placeholder={tr('search.searchThreadsCommentsAnd')}
                value={draft}
                onChange={(e) => setDraft(e.target.value)}
                onKeyDown={onInputKey}
                autoFocus
                enterKeyHint="search"
                maxLength={500}
              />
            </label>
            <div className="search-filters">
              <label className="filter">
                <span className="field-label">{tr('search.searchIn')}</span>
                <select className="input" value={state.type ?? 'all'} onChange={(e) => update({ type: e.target.value === 'all' ? undefined : (e.target.value as SearchType) }, false)}>
                  {(['all', 'threads', 'messages'] as const).map((k) => <option key={k} value={k}>{SEARCH_TYPE_LABEL[k]}</option>)}
                </select>
              </label>
              <label className="filter">
                <span className="field-label">{tr('search.sort')}</span>
                <select className="input" value={state.sort ?? 'best'} onChange={(e) => update({ sort: e.target.value === 'newest' ? 'newest' : undefined }, false)}>
                  {(['best', 'newest'] as const).map((k) => <option key={k} value={k}>{SEARCH_SORT_LABEL[k]}</option>)}
                </select>
              </label>
              <label className="filter">
                <span className="field-label">{tr('search.in')}</span>
                <select className="input" value={where} onChange={(e) => {
                  const v = e.target.value;
                  update({ channelId: v.startsWith('ch:') ? Number(v.slice(3)) : undefined, conversationId: v.startsWith('cv:') ? Number(v.slice(3)) : undefined }, false);
                }}>
                  <option value="">{tr('search.anywhere')}</option>
                  <optgroup label={tr('search.channels')}>
                    {sortedChannels.map((c) => <option key={c.id} value={'ch:' + c.id}>{c.name}{c.archived ? tr('search.archived') : ''}</option>)}
                  </optgroup>
                  {convIds.length > 0 && (
                    <optgroup label={tr('search.messages')}>
                      {convIds.map((id) => conversations[id] && <option key={id} value={'cv:' + id}>{conversationTitle(conversations[id], users, meId)}</option>)}
                    </optgroup>
                  )}
                </select>
              </label>
              <label className="filter">
                <span className="field-label">{tr('search.from')}</span>
                <select className="input" value={state.authorId ?? ''} onChange={(e) => update({ authorId: e.target.value ? Number(e.target.value) : undefined }, false)}>
                  <option value="">{tr('search.anyone')}</option>
                  {sortedUsers.map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === meId ? tr('search.you') : u.removed ? tr('search.removed') : ''}</option>)}
                </select>
              </label>
              <label className="filter">
                <span className="field-label">{tr('search.to')}</span>
                <select className="input" value={state.toId ?? ''} onChange={(e) => update({ toId: e.target.value ? Number(e.target.value) : undefined }, false)}>
                  <option value="">{tr('search.anyone')}</option>
                  {sortedUsers.map((u) => <option key={u.id} value={u.id}>{u.name}{u.id === meId ? tr('search.you') : u.removed ? tr('search.removed') : ''}</option>)}
                </select>
              </label>
              <label className="filter">
                <span className="field-label">{tr('search.withThreadTitle')}</span>
                <input className="input" type="search" value={titleDraft} placeholder={tr('search.keywordsFromAThread')} maxLength={200} onChange={(e) => setTitleDraft(e.target.value)} onBlur={() => { if ((titleDraft.trim() || undefined) !== state.title) commitTitle(); }} onKeyDown={(e) => { if (e.key === 'Enter') { e.preventDefault(); commitTitle(); } }} />
              </label>
              <label className="filter filter-date">
                <span className="field-label">{tr('search.after')}</span>
                <DateInput value={state.after} max={state.before} onChange={(v) => update({ after: v }, false)} />
              </label>
              <label className="filter filter-date">
                <span className="field-label">{tr('search.before')}</span>
                <DateInput value={state.before} min={state.after} onChange={(v) => update({ before: v }, false)} />
              </label>
              {filtered && <button type="button" className="btn btn-ghost filter-clear" onClick={clearFilters}>{tr('search.clearFilters')}</button>}
            </div>
          </form>

          {!online && <p className="offline-note" role="status"><strong>{noConnection()}</strong> {offlineExplanation('search')}</p>}

          {status !== 'idle' && <PeopleMatches ws={ws} q={state.q} />}

          {status === 'idle' ? (
            <EmptyState title={tr('search.findAnythingYourTeam')}>
              {tr('search.searchCoversThreadTitles')} <kbd>/</kbd> {tr('search.anywhereToJumpHere')} <kbd>↓</kbd> {tr('search.toMoveIntoThe')}
            </EmptyState>
          ) : status === 'error' ? (
            <ErrorState message={error} onRetry={() => setRetry((n) => n + 1)} />
          ) : status === 'loading' && !results.length ? (
            slow ? <Loading label={tr('search.searching')} /> : null
          ) : !results.length ? (
            <EmptyState title={tr('search.noMatchesFor', { trim: state.q.trim() })} action={filtered ? <button type="button" className="btn" onClick={clearFilters}>{tr('search.clearFilters')}</button> : undefined}>
              {filtered ? tr('search.nothingMatchesWithThese') : tr('search.checkTheSpellingOr')}
            </EmptyState>
          ) : (
            <>
              <p className="visually-hidden" aria-live="polite">{status === 'loading' ? tr('search.searching2') : tr(state.sort === 'newest' ? 'search.showingNewest' : 'search.showingBest', { results: tr('search.results', { count: rows.length }) })}</p>
              <ul className="result-list" ref={list} onKeyDown={onListKey} aria-busy={status === 'loading'}>
                {rows.map((r) => <ResultRow key={r.kind + r.id} ws={ws} r={r} q={state.q} />)}
              </ul>
              {hasMore ? (
                <div className="list-end"><button type="button" className="btn" onClick={loadMore} disabled={more || status !== 'ready'}>{more ? tr('search.loading2') : tr(state.sort === 'newest' ? 'search.showOlderResults' : 'search.showMoreResults')}</button></div>
              ) : (
                <p className="list-end">{tr('search.thatSEveryMatch')}</p>
              )}
            </>
          )}
        </div>
      </div>
    </section>
  );
}
