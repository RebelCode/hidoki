import { lazyDialog, lazyView } from '../lib/lazy.ts';

export const ApprovalsInbox = lazyView(() => import('./Approvals.tsx').then((m) => ({ default: m.ApprovalsInbox })));
export const ApprovalView = lazyView(() => import('./Approvals.tsx').then((m) => ({ default: m.ApprovalView })));

// Markdown (and markdown-it) stays out of the first bundle; the channel sheet shows it once opened.
export const LazyMarkdown = lazyView(() => import('../ui/Markdown.tsx').then((m) => ({ default: m.Markdown })));

export const ChannelBrowser = lazyDialog(() => import('./ChannelBrowser.tsx').then((m) => ({ default: m.ChannelBrowser })));
export const NewMessageDialog = lazyDialog(() => import('./NewMessageDialog.tsx').then((m) => ({ default: m.NewMessageDialog })));
export const ScheduledEditDialog = lazyDialog(() => import('./ScheduledEditDialog.tsx').then((m) => ({ default: m.ScheduledEditDialog })));
export const InviteDialog = lazyDialog(() => import('./MembersPane.tsx').then((m) => ({ default: m.InviteDialog })));
