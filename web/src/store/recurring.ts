import { api } from '../api/client.ts';
import type { Id, RecurringInput, RecurringPatch, RecurringThread, TemplateInput, ThreadTemplate } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import { laterLabel } from '../lib/laterTimes.ts';
import { errorMessage, toast, undoToast } from './actions.ts';
import { sortRecurring, sortTemplates } from './state.ts';
import { getState, setState } from './store.ts';

// Thread templates and recurring threads, per channel. The server tells everyone who can see the
// channel about each change (thread_template.* and recurring_thread.* events); these call it and
// fold the answer in at once, so the person who acted sees it without waiting for the event.

const putTemplate = (tpl: ThreadTemplate) => setState((s) => ({
  ...s, templates: { ...s.templates, [tpl.channelId]: sortTemplates([...(s.templates[tpl.channelId] ?? []).filter((x) => x.id !== tpl.id), tpl]) },
}));
const dropTemplate = (channelId: Id, id: Id) => setState((s) => ({
  ...s, templates: { ...s.templates, [channelId]: (s.templates[channelId] ?? []).filter((x) => x.id !== id) },
}));
const putRecurring = (r: RecurringThread) => setState((s) => ({
  ...s, recurring: { ...s.recurring, [r.channelId]: sortRecurring([...(s.recurring[r.channelId] ?? []).filter((x) => x.id !== r.id), r]) },
}));
const dropRecurring = (channelId: Id, id: Id) => setState((s) => ({
  ...s, recurring: { ...s.recurring, [channelId]: (s.recurring[channelId] ?? []).filter((x) => x.id !== id) },
}));

const loadingTemplates = new Map<Id, Promise<void>>();
const loadingRecurring = new Map<Id, Promise<void>>();

export function loadTemplates(channelId: Id, force = false): Promise<void> {
  if (!force && getState().templates[channelId]) return Promise.resolve();
  const running = loadingTemplates.get(channelId);
  if (running) return running;
  const p = api.templates(channelId)
    .then((list) => setState((s) => ({ ...s, templates: { ...s.templates, [channelId]: sortTemplates(list) } })))
    .finally(() => loadingTemplates.delete(channelId));
  loadingTemplates.set(channelId, p);
  return p;
}

export function loadRecurring(channelId: Id, force = false): Promise<void> {
  if (!force && getState().recurring[channelId]) return Promise.resolve();
  const running = loadingRecurring.get(channelId);
  if (running) return running;
  const p = api.recurringThreads(channelId)
    .then((list) => setState((s) => ({ ...s, recurring: { ...s.recurring, [channelId]: sortRecurring(list) } })))
    .finally(() => loadingRecurring.delete(channelId));
  loadingRecurring.set(channelId, p);
  return p;
}

export async function createTemplate(channelId: Id, input: TemplateInput): Promise<ThreadTemplate> {
  const tpl = await api.createTemplate(channelId, input);
  putTemplate(tpl);
  toast({ message: tr('ui.templates.saved') });
  return tpl;
}

export async function updateTemplate(id: Id, input: Partial<TemplateInput>): Promise<ThreadTemplate> {
  const tpl = await api.updateTemplate(id, input);
  putTemplate(tpl);
  return tpl;
}

export async function deleteTemplate(tpl: ThreadTemplate): Promise<void> {
  try {
    await api.deleteTemplate(tpl.id);
    dropTemplate(tpl.channelId, tpl.id);
    toast({ message: tr('ui.templates.deleted') });
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
  }
}

// Sets one up from the new-thread form. The toast's Undo stops it and gives the text back.
export async function createRecurring(channelId: Id, input: RecurringInput, restore: () => void): Promise<RecurringThread> {
  const r = await api.createRecurringThread(channelId, input);
  putRecurring(r);
  undoToast(tr('ui.repeat.set', { time: r.nextAt ? laterLabel(r.nextAt) : '' }), () => {
    void api.deleteRecurringThread(r.id).then(() => {
      dropRecurring(channelId, r.id);
      restore();
    }).catch((e) => toast({ tone: 'error', message: errorMessage(e) }));
  });
  return r;
}

export async function updateRecurring(id: Id, patch: RecurringPatch): Promise<RecurringThread> {
  const r = await api.updateRecurringThread(id, patch);
  putRecurring(r);
  return r;
}

export async function setRecurringPaused(r: RecurringThread, paused: boolean): Promise<void> {
  try {
    const next = await updateRecurring(r.id, { paused });
    toast({ message: paused ? tr('recurring.pausedToast') : tr('recurring.resumedToast', { time: next.nextAt ? laterLabel(next.nextAt) : '' }) });
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
  }
}

export async function postRecurringNow(r: RecurringThread): Promise<Id | null> {
  try {
    const out = await api.postRecurringThreadNow(r.id);
    toast({ message: tr('recurring.posted') });
    return out.thread.id;
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
    return null;
  }
}

export async function stopRecurring(r: RecurringThread): Promise<void> {
  try {
    await api.deleteRecurringThread(r.id);
    dropRecurring(r.channelId, r.id);
    toast({ message: tr('recurring.stopped') });
  } catch (e) {
    toast({ tone: 'error', message: errorMessage(e) });
  }
}
