import { Fragment, useEffect, useRef, useState } from 'react';
import { api, ApiError } from '../api/client.ts';
import type { ActionElement, Approval, Id, InteractionTarget, Part, PartAccent } from '../api/types.ts';
import { controlNote, formatDuration, hostOf, INTERACTION_TIMEOUT_MS, knownParts, nextControlState, onInteractionEvent, webLink, type ControlEvent, type ControlState } from '../lib/interactions.ts';
import { openLink } from '../lib/native.ts';
import { errorMessage, toast } from '../store/actions.ts';
import { ApprovalCard } from './ApprovalCard.tsx';
import { ConfirmDialog } from './ConfirmDialog.tsx';
import { PollCard } from './PollCard.tsx';
import { Icon, type IconName } from './Icon.tsx';
import { Markdown } from './Markdown.tsx';
import { t as tr, type MessageKey } from '../i18n/index.ts';

export type PartsTarget = { type: InteractionTarget; id: Id; version: number | undefined; authorName: string; authorId: Id | null };

const json = (v: unknown) => (typeof v === 'string' ? v : JSON.stringify(v, null, 2));

const TOOL_STATUS: Record<string, string> = { get pending() { return tr('ui.parts.waiting'); }, get running() { return tr('ui.parts.running'); }, get done() { return tr('ui.parts.done'); }, get error() { return tr('ui.parts.failed'); } };

function ToolCall({ part }: { part: Extract<Part, { type: 'tool_call' }> }) {
  const hasDetail = part.input !== undefined || part.output !== undefined;
  const head = (
    <>
      <span className={'part-tool-dot is-' + part.status} aria-hidden="true" />
      <span className="part-tool-title">{tr('ui.parts.ran')} {part.title || part.name}</span>
      <span className="part-tool-meta">{TOOL_STATUS[part.status] ?? part.status}{part.durationMs != null ? ' · ' + formatDuration(part.durationMs) : ''}</span>
    </>
  );
  if (!hasDetail) return <div className="part-tool"><div className="part-tool-head">{head}</div></div>;
  return (
    <details className="part-tool">
      <summary className="part-tool-head">{head}</summary>
      {part.input !== undefined && <><p className="part-tool-label">{tr('ui.parts.input')}</p><pre className="part-pre">{json(part.input)}</pre></>}
      {part.output !== undefined && <><p className="part-tool-label">{tr('ui.parts.output')}</p><pre className="part-pre">{json(part.output)}</pre></>}
    </details>
  );
}

// A status accent always has a shape and a name too, never colour alone.
export const ACCENT_ICON: Partial<Record<PartAccent, [IconName, MessageKey]>> = {
  info: ['info', 'ui.parts.accentInfo'], success: ['check', 'ui.parts.accentSuccess'], warning: ['alert', 'ui.parts.accentWarning'], danger: ['stop', 'ui.parts.accentDanger'],
};

function Card({ part }: { part: Extract<Part, { type: 'card' }> }) {
  const status = part.accent ? ACCENT_ICON[part.accent] : undefined;
  return (
    <section className={'part-card is-' + (part.accent ?? 'default')}>
      <h3 className="part-card-title">{status && <Icon name={status[0]} label={tr(status[1])} />}{part.title}</h3>
      {part.subtitle && <p className="part-card-subtitle">{part.subtitle}</p>}
      {part.body && <Markdown content={part.body} />}
      {part.fields?.length ? (
        <dl className="part-fields">
          {part.fields.map((f, i) => <div key={i} className="part-field"><dt>{f.label}</dt><dd>{f.value}</dd></div>)}
        </dl>
      ) : null}
    </section>
  );
}

function Sources({ items }: { items: Extract<Part, { type: 'citation' }>[] }) {
  return (
    <ol className="part-sources" aria-label={tr('ui.parts.sources')}>
      {items.map((c) => {
        const href = webLink(c.url);
        return (
          <li key={c.id}>
            {href ? <a href={href} target="_blank" rel="noopener noreferrer" onClick={(e) => { e.preventDefault(); openLink(href); }}>{c.title || hostOf(href)}</a> : <span>{c.title}</span>}
            {href && <span className="part-host"> {hostOf(href)}</span>}
            {c.quote && <blockquote className="part-quote">{c.quote}</blockquote>}
          </li>
        );
      })}
    </ol>
  );
}

// A working card only for the post author's own request; anything else stays a plain note.
export const showsApprovalCard = (approval: Pick<Approval, 'requestedBy'> | null, authorId: Id | null) => !!approval && approval.requestedBy === authorId;

function ApprovalPart({ part, authorId }: { part: Extract<Part, { type: 'approval' }>; authorId: Id | null }) {
  const [approval, setApproval] = useState<Approval | null>(null);
  useEffect(() => {
    let live = true;
    api.approval(part.approvalId).then((a) => live && setApproval(a), () => {});
    return () => void (live = false);
  }, [part.approvalId]);
  if (!showsApprovalCard(approval, authorId)) return <p className="part-note">{tr('ui.parts.approvalRequested')} {part.title || '#' + part.approvalId}</p>;
  return <ApprovalCard approval={approval!} onChange={setApproval} />;
}

// One button or select: clicks go to the server bound to the post version, then wait for the agent.
function useControl(target: PartsTarget, actionId: string) {
  const [state, setState] = useState<ControlState>({ status: 'idle' });
  const stateRef = useRef(state);
  const send = (ev: ControlEvent) => setState((s) => (stateRef.current = nextControlState(s, ev)));
  useEffect(() => onInteractionEvent((i) => {
    if (i.targetType === target.type && i.targetId === target.id && i.actionId === actionId) send({ type: 'answered', interaction: i });
  }), [target.type, target.id, actionId]);
  useEffect(() => {
    if (state.status !== 'pending') return;
    const t = setTimeout(() => send({ type: 'timeout' }), INTERACTION_TIMEOUT_MS);
    return () => clearTimeout(t);
  }, [state.status]);
  const press = async (value?: string) => {
    if (target.version === undefined || stateRef.current.status === 'pending') return;
    send({ type: 'click' });
    try {
      const i = await api.interact({ targetType: target.type, targetId: target.id, targetVersion: target.version, actionId, ...(value !== undefined ? { value } : {}) });
      send({ type: 'accepted', interactionId: i.id });
    } catch (e) {
      if (e instanceof ApiError && e.status === 409) return send({ type: 'stale' });
      send({ type: 'failed' });
      toast({ tone: 'error', message: errorMessage(e) });
    }
  };
  return { state, press, note: controlNote(state, target.authorName) };
}

function Note({ state, note }: { state: ControlState; note: string | null }) {
  if (!note) return null;
  return <span className={'part-action-note' + (state.status === 'error' || state.status === 'stale' ? ' is-error' : '')} role="status">{note}</span>;
}

function ActionButton({ el, target }: { el: Extract<ActionElement, { type: 'button' }>; target: PartsTarget }) {
  const { state, press, note } = useControl(target, el.actionId);
  const [confirming, setConfirming] = useState(false);
  const busy = state.status === 'pending';
  const style = el.style === 'primary' ? ' btn-primary' : el.style === 'danger' ? ' btn-danger' : '';
  return (
    <span className="part-action">
      <button type="button" className={'btn btn-s' + style} aria-busy={busy} disabled={busy || target.version === undefined}
        onClick={() => (el.confirm ? setConfirming(true) : void press(el.value))}>
        {busy && <i className="part-spinner" aria-hidden="true" />}
        {el.label}
      </button>
      <Note state={state} note={note} />
      {el.confirm && (
        <ConfirmDialog open={confirming} onClose={() => setConfirming(false)} title={el.confirm.title} description={el.confirm.text}
          confirmLabel={el.confirm.confirm ?? el.label} destructive={el.style === 'danger'}
          onConfirm={() => { setConfirming(false); void press(el.value); }} />
      )}
    </span>
  );
}

function ActionSelect({ el, target }: { el: Extract<ActionElement, { type: 'select' }>; target: PartsTarget }) {
  const { state, press, note } = useControl(target, el.actionId);
  const busy = state.status === 'pending';
  return (
    <span className="part-action">
      <select className="input part-select" aria-label={el.placeholder ?? tr('ui.parts.chooseAnOption')} aria-busy={busy} disabled={busy || target.version === undefined}
        defaultValue="" onChange={(e) => e.target.value && void press(e.target.value)}>
        <option value="" disabled>{el.placeholder ?? tr('ui.parts.choose')}</option>
        {el.options.map((o) => <option key={o.value} value={o.value}>{o.label}</option>)}
      </select>
      {busy && <span className="part-spinner" aria-hidden="true" />}
      <Note state={state} note={note} />
    </span>
  );
}

function LinkButton({ el }: { el: Extract<ActionElement, { type: 'link_button' }> }) {
  const href = webLink(el.url);
  if (!href) return <button type="button" className="btn btn-s part-link" disabled>{el.label}</button>;
  const host = hostOf(href);
  return (
    <a className="btn btn-s part-link" href={href} target="_blank" rel="noopener noreferrer" title={href}
      onClick={(e) => { e.preventDefault(); openLink(href); }}>
      {el.label}{host && <small className="part-host">{host}</small>}
    </a>
  );
}

function Actions({ part, target }: { part: Extract<Part, { type: 'actions' }>; target: PartsTarget }) {
  return (
    <div className="part-actions">
      {part.elements.map((el, i) => el.type === 'button' ? <ActionButton key={el.actionId} el={el} target={target} />
        : el.type === 'select' ? <ActionSelect key={el.actionId} el={el} target={target} />
        : el.type === 'link_button' ? <LinkButton key={'l' + i} el={el} /> : null)}
    </div>
  );
}

// A post's parts in place of its Markdown, which stays the fallback for anything this can't draw.
export function Parts({ parts, content, target }: { parts: Part[] | undefined; content: string; target: PartsTarget }) {
  const known = knownParts(parts);
  if (!known.length) return content ? <Markdown content={content} /> : null;
  const citations = known.filter((p): p is Extract<Part, { type: 'citation' }> => p.type === 'citation');
  return (
    <div className="parts">
      {known.map((p, i) => {
        switch (p.type) {
          case 'text': return <Markdown key={i} content={p.markdown} />;
          case 'tool_call': return <ToolCall key={i} part={p} />;
          case 'card': return <Card key={i} part={p} />;
          case 'actions': return <Actions key={i} part={p} target={target} />;
          case 'approval': return <ApprovalPart key={i} part={p} authorId={target.authorId} />;
          case 'poll': return (
            <Fragment key={i}>
              {p.text && <Markdown content={p.text} />}
              <PollCard part={p} />
            </Fragment>
          );
          default: return null;
        }
      })}
      {citations.length > 0 && <Sources items={citations} />}
    </div>
  );
}
