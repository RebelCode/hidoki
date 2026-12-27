import { useEffect, useRef, useState, type KeyboardEvent } from 'react';
import type { Id, Part, Poll } from '../api/types.ts';
import { intlLocale, t as tr } from '../i18n/index.ts';
import { laterLabel } from '../lib/laterTimes.ts';
import { useOnline } from '../lib/online.ts';
import { outcome, percent, voterFaces } from '../lib/polls.ts';
import { loadPoll, vote } from '../store/polls.ts';
import { useStore } from '../store/store.ts';
import { Avatar } from './Avatar.tsx';
import { Icon } from './Icon.tsx';

// A poll under a post, in the attachment-card style: 1px border, small radius, no shadow, no bar on
// the side. Results show before voting. A tap votes; one choice moves, several toggle.

type PollPartData = Extract<Part, { type: 'poll' }>;

const closedDay = (at: number) => new Intl.DateTimeFormat(intlLocale(), { weekday: 'short', day: 'numeric', month: 'short' }).format(new Date(at * 1000)).replace(/,/g, '');

// "5 of 8 voted · closes Fri 27 Dec, 17:00", "5 of 8 voted", or "Closed Fri 27 Dec · 7 of 8 voted".
export function pollFooter(p: Pick<Poll, 'voters' | 'eligible' | 'closed' | 'closedAt' | 'closesAt'>): string {
  const voted = tr('polls.nOfMVoted', { n: p.voters, m: Math.max(p.eligible, p.voters) });
  if (p.closed) return tr('polls.closedOn', { day: closedDay(p.closedAt ?? p.closesAt ?? Math.floor(Date.now() / 1000)) }) + ' · ' + voted;
  return p.closesAt ? voted + ' · ' + tr('polls.closesAt', { time: laterLabel(p.closesAt) }) : voted;
}

export function optionName(o: { label: string; count: number }, voters: number): string {
  return tr('polls.optionSpoken', { label: o.label, count: o.count, pct: percent(o.count, voters) });
}

export function PollCard({ part }: { part: PollPartData }) {
  const poll = useStore((s) => s.polls[part.pollId]);
  const users = useStore((s) => s.users);
  const [failed, setFailed] = useState(false);
  const [showVoters, setShowVoters] = useState(false);
  const [said, setSaid] = useState('');
  const online = useOnline();
  const rows = useRef<(HTMLDivElement | null)[]>([]);
  const [focus, setFocus] = useState(0);

  const load = () => {
    setFailed(false);
    loadPoll(part.pollId).catch(() => setFailed(true));
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(load, [part.pollId]);

  const qid = `poll-q-${part.pollId}`;
  if (!poll) {
    return (
      <section className="poll-card is-loading" aria-labelledby={qid} aria-busy={!failed}>
        <h3 className="poll-question" id={qid}>{part.question}</h3>
        <div className="poll-options">
          {part.options.map((label, i) => <div key={i} className="poll-option is-placeholder"><span className="poll-label">{label}</span></div>)}
        </div>
        {failed && (
          <p className="poll-footer" role="alert">
            {tr('polls.couldntLoad')} <button type="button" className="link-btn" onClick={load}>{tr('polls.tryAgain')}</button>
          </p>
        )}
      </section>
    );
  }

  const mine = new Set(poll.myOptionIds ?? []);
  const result = outcome(poll);
  const interactive = !poll.closed && online;
  const named = !poll.anonymous;
  const tap = async (id: Id) => {
    if (!interactive) return;
    if (!(await vote(poll.id, id))) return;
    // Cleared first, so saying it again is still a change a screen reader reads.
    setSaid('');
    requestAnimationFrame(() => setSaid(tr('polls.voteSaved')));
  };
  const onKey = (e: KeyboardEvent<HTMLDivElement>, i: number) => {
    const n = poll.options.length;
    const move = (to: number) => {
      e.preventDefault();
      setFocus(to);
      rows.current[to]?.focus();
    };
    if (e.key === 'ArrowDown' || e.key === 'ArrowRight') return move((i + 1) % n);
    if (e.key === 'ArrowUp' || e.key === 'ArrowLeft') return move((i - 1 + n) % n);
    if (e.key === 'Home') return move(0);
    if (e.key === 'End') return move(n - 1);
    if (e.key === ' ' || e.key === 'Enter') {
      e.preventDefault();
      void tap(poll.options[i]!.id);
    }
  };
  const nameOf = (id: Id) => users[id]?.name ?? tr('ui.avatar.unknown');
  const anyVoters = named && poll.options.some((o) => (o.voterIds?.length ?? 0) > 0);

  return (
    <section className={'poll-card' + (poll.closed ? ' is-closed' : '')} aria-labelledby={qid}>
      <h3 className="poll-question" id={qid}>{poll.question}</h3>
      <p className="poll-kind">{tr(poll.multiple ? 'polls.chooseAny' : 'polls.oneChoice')}{poll.anonymous ? ' · ' + tr('polls.anonymous') : ''}</p>
      <div className="poll-options" role={poll.multiple ? 'group' : 'radiogroup'} aria-labelledby={qid} aria-disabled={!interactive || undefined}>
        {poll.options.map((o, i) => {
          const on = mine.has(o.id);
          const pct = percent(o.count, poll.voters);
          const won = poll.closed && poll.winners.includes(o.id);
          const faces = voterFaces(o.voterIds);
          return (
            <div key={o.id} className="poll-option-wrap">
              <div
                ref={(el) => { rows.current[i] = el; }}
                className={'poll-option' + (on ? ' is-mine' : '') + (won ? ' is-winner' : '')}
                role={poll.multiple ? 'checkbox' : 'radio'}
                aria-checked={on}
                aria-disabled={!interactive || undefined}
                aria-label={optionName(o, poll.voters)}
                tabIndex={i === Math.min(focus, poll.options.length - 1) ? 0 : -1}
                onClick={() => { setFocus(i); void tap(o.id); }}
                onKeyDown={(e) => onKey(e, i)}
              >
                <span className="poll-bar" style={{ inlineSize: pct + '%' }} aria-hidden="true" />
                <span className={'poll-mark' + (poll.multiple ? ' is-box' : '')} aria-hidden="true">{on && <Icon name="check" />}</span>
                <span className="poll-label">{o.label}</span>
                {won && (
                  <span className="poll-winner">
                    <Icon name="check" /> {tr(result === 'tie' ? 'polls.tie' : 'polls.winner')}
                  </span>
                )}
                <span className="poll-count" aria-hidden="true" title={named && o.voterIds?.length ? o.voterIds.map(nameOf).join(', ') : undefined}>
                  {o.count} · {pct}%
                </span>
              </div>
              {named && faces.shown.length > 0 && (
                <div className="poll-faces" aria-hidden="true">
                  {faces.shown.map((id) => <Avatar key={id} user={users[id]} size="s" noAway />)}
                  {faces.more > 0 && <span className="poll-more">+{faces.more}</span>}
                </div>
              )}
              {showVoters && named && (o.voterIds?.length ?? 0) > 0 && (
                <p className="poll-voter-names">{o.voterIds!.map(nameOf).join(', ')}</p>
              )}
            </div>
          );
        })}
      </div>
      <p className="poll-footer">
        {result === 'none' && <span>{tr('polls.noVotes')} · </span>}
        {pollFooter(poll)}
        {!online && !poll.closed && <span> · {tr('polls.offline')}</span>}
        {anyVoters && (
          <>
            {' · '}
            <button type="button" className="link-btn" aria-expanded={showVoters} onClick={() => setShowVoters((v) => !v)}>
              {tr(showVoters ? 'polls.hideVoters' : 'polls.showVoters')}
            </button>
          </>
        )}
      </p>
      <span className="visually-hidden" role="status">{said}</span>
    </section>
  );
}
