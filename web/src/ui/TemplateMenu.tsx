import type { ThreadTemplate } from '../api/types.ts';
import { t as tr } from '../i18n/index.ts';
import type { MenuEntry } from './Menu.tsx';
import { PillMenu } from './PillMenu.tsx';

// "Template ▾" in the new-thread form: the channel's templates by name, then "Save as template…"
// (when there's something to save and the person may make templates) and "Manage templates…".

export interface TemplateMenuProps {
  templates: ThreadTemplate[];
  selected?: ThreadTemplate;
  canCreate: boolean;
  hasText: boolean;
  onPick: (tpl: ThreadTemplate) => void;
  onSaveAs: () => void;
  onManage: () => void;
}

export function templateMenuEntries(p: TemplateMenuProps): MenuEntry[] {
  return [
    ...p.templates.map((tpl): MenuEntry => ({ label: tpl.name, onSelect: () => p.onPick(tpl), checked: tpl.id === p.selected?.id })),
    ...(p.templates.length ? [{ separator: true } as const] : []),
    ...(p.canCreate ? [{ label: tr('ui.templates.saveAs'), onSelect: p.onSaveAs, disabled: !p.hasText }] : []),
    { label: tr('ui.templates.manage'), onSelect: p.onManage },
  ];
}

export function TemplateMenu(p: TemplateMenuProps) {
  const name = p.selected?.name;
  return (
    <PillMenu
      text={name ? tr('ui.templates.pillWith', { name }) : tr('ui.templates.pill')}
      label={name ? tr('ui.templates.pillLabel', { name }) : tr('ui.templates.pillNone')}
      title={tr('ui.templates.pill')}
      items={templateMenuEntries(p)}
      active={!!name}
    />
  );
}
