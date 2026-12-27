import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

const css = readFileSync(new URL('./styles.css', import.meta.url), 'utf8');

function mediaBlocks(opener: string): string {
  let out = '';
  for (let start = css.indexOf(opener); start > -1; start = css.indexOf(opener, start + 1)) {
    let depth = 0;
    for (let i = css.indexOf('{', start); i < css.length; i++) {
      if (css[i] === '{') depth++;
      else if (css[i] === '}' && --depth === 0) {
        out += css.slice(start, i);
        break;
      }
    }
  }
  expect(out).not.toBe('');
  return out;
}

const rule = (block: string, selector: string) => {
  const at = block.indexOf('\n  ' + selector + ' {');
  return at < 0 ? '' : block.slice(at, block.indexOf('}', at));
};

describe('narrow layout', () => {
  it('gives a search result title the full row and puts the channel chip under it below 64rem', () => {
    const narrow = mediaBlocks('@media (max-width: 63.99rem) {');
    expect(rule(narrow, '.result')).toContain('display: grid');
    expect(rule(narrow, '.result-chip')).toContain('grid-row: 3');
    expect(rule(narrow, '.result-link')).toContain('grid-column: 2 / -1');
  });

  it('shows the inbox zero message once at every width', () => {
    expect(css).toMatch(/^\.page-sub\.is-zero \{ display: none; \}/m);
  });

  it('puts the tab bar only at phone width and keeps tablets on the drawer', () => {
    const phone = mediaBlocks('@media (max-width: 47.99rem) {');
    expect(rule(phone, '.tabbar')).toContain('position: fixed');
    expect(rule(phone, '.only-narrow')).toContain('display: none');
    expect(css).toMatch(/^\.tabbar \{ display: none; \}/m);
    const tablet = mediaBlocks('@media (max-width: 63.99rem) {');
    expect(tablet).not.toContain('.tabbar');
    expect(rule(tablet, '.only-narrow')).toContain('display: inline-grid');
  });

  it('styles only its own tabs, keeps the Join channel footer above it and leaves a conversation its Back button', () => {
    const phone = mediaBlocks('@media (max-width: 47.99rem) {');
    expect(rule(phone, '.tabbar .tab')).toContain('flex-direction: column');
    expect(phone).not.toMatch(/^\s*\.tab\b[^-]*\{/m);
    expect(phone).toContain('html.has-tabbar .channel-footer { margin-block-end: var(--tabbar-h); }');
    expect(phone).toContain('.only-narrow.only-mobile { display: inline-grid; }');
  });

  it('keeps toasts and the last list row clear of the tab bar', () => {
    const at = css.indexOf('\n.toasts {');
    expect(css.slice(at, css.indexOf('}', at))).toContain('var(--tabbar-h');
    const phone = mediaBlocks('@media (max-width: 47.99rem) {');
    expect(phone).toContain('html.has-tabbar .page-col { padding-block-end: calc(var(--space-6) + var(--tabbar-h)); }');
  });
});

describe('the side menu\'s resize handle', () => {
  it('exists only where the side menu is a column, and goes away with it', () => {
    expect(css).toMatch(/^\.side-resize \{ display: none; \}/m);
    expect(css.match(/\.side-resize \{ display: block;/g)).toHaveLength(1);
    expect(rule(mediaBlocks('@media (min-width: 64rem) {'), '.side-resize')).toContain('display: block');
    expect(css).toContain('.shell.sidebar-hidden > :is(.sidebar, .side-resize) { display: none; }');
  });
});

describe('phone width', () => {
  it('opens the new-thread form edge to edge, with no strip of the page showing', () => {
    const phone = mediaBlocks('@media (max-width: 47.99rem) {');
    const dialog = rule(phone, '.dialog.dialog-newthread');
    expect(dialog).toContain('inline-size: 100vw');
    expect(dialog).toContain('max-inline-size: 100vw');
    expect(dialog).toContain('background: var(--bg)');
    expect(rule(phone, '.dialog-newthread .composer')).toContain('border: 0');
  });
});

describe('touch screens', () => {
  it('always shows a channel\'s menu button in the side menu, with its count beside it', () => {
    const touch = mediaBlocks('@media (hover: none) {');
    expect(rule(touch, '.side-item-menu')).toContain('opacity: 1');
    expect(rule(touch, '.side-item-menu')).toContain('pointer-events: auto');
    expect(rule(touch, '.side-item > .side-link')).toContain('padding-inline-end: calc(var(--tap) + 0.25rem)');
  });

  it('gives the side menu\'s small buttons a full-size tap target', () => {
    const coarse = mediaBlocks('@media (pointer: coarse) {');
    expect(rule(coarse, '.sidebar .icon-btn-s')).toContain('inline-size: var(--tap)');
  });
});

describe('phone touch', () => {
  const touch = mediaBlocks('@media (max-width: 47.99rem) and (hover: none) {');
  it('hides the comment and message tool rows, keeping the ⋯ menu for TalkBack and keyboards', () => {
    expect(rule(touch, '.post-actions > :not(.menu-anchor), .msg-actions > :not(.menu-anchor)')).toContain('display: none');
    const hidden = rule(touch, '.post-actions:not(:has(:focus-visible, .menu)), .msg-actions:not(:has(:focus-visible, .menu))');
    expect(hidden).toContain('clip-path: inset(50%)');
    expect(hidden).toContain('position: absolute');
  });
  it('turns off text selection in comments and bubbles so a long-press opens the sheet', () => {
    const r = rule(touch, '.post-body, .msg-bubble');
    expect(r).toContain('user-select: none');
    expect(r).toContain('-webkit-touch-callout: none');
  });
  it('lays the sheet along the bottom with the safe area below it', () => {
    expect(css).toMatch(/\.sheet \{[^}]*max-block-size: 70dvh;[^}]*margin: auto 0 0;[^}]*padding: 0 0 env\(safe-area-inset-bottom, 0px\);/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: no-preference\) \{\n  \.sheet\[open\] \{ animation: sheet-up/);
  });
  it('wraps a channel row title to two lines and takes Done, Save and ⋯ off every thread row', () => {
    const link = rule(touch, '.trow-in-channel .trow-link');
    expect(link).toContain('-webkit-line-clamp: 2');
    expect(link).toContain('white-space: normal');
    expect(rule(touch, '.trow:not(.trow-conversation) .trow-done')).toContain('display: none');
    const menu = rule(touch, '.trow:not(.trow-conversation) .trow-menu:not(:focus-within, :has(.menu))');
    expect(menu).toContain('clip-path: inset(50%)');
    expect(menu).not.toContain('display: none');
    expect(rule(touch, '.trow:not(.trow-conversation)')).toContain('-webkit-touch-callout: none');
  });
  it('keeps the row rules out of the plain phone width block, so a narrow window with a mouse is unchanged', () => {
    const narrow = mediaBlocks('@media (max-width: 47.99rem) {');
    expect(narrow).not.toContain('line-clamp');
    expect(narrow).not.toContain('.trow-done { display: none');
    expect(narrow).not.toContain('display: contents');
  });
  it('puts the row rules after the touch rule that shows ⋯, so they win', () => {
    expect(css.indexOf('.trow:not(.trow-conversation) .trow-done { display: none')).toBeGreaterThan(css.indexOf('@media (hover: none), (max-width: 720px) {'));
  });
  it('makes Inbox and Saved rows two lines, with the icons, count and tag on the preview line', () => {
    expect(rule(touch, '.trow:not(.trow-conversation, .trow-in-channel) > .trow-main')).toContain('display: contents');
    const side = rule(touch, '.trow:not(.trow-conversation, .trow-in-channel) > .trow-side');
    expect(side).toContain('grid-row: 2');
    expect(side).toContain('grid-column: 4');
    expect(rule(touch, '.trow:not(.trow-conversation, .trow-in-channel) .trow-snippet')).toContain('grid-row: 2');
    expect(rule(touch, '.trow:not(.trow-conversation)')).toContain('padding-block: 0.625rem');
    expect(rule(touch, '.trow:not(.trow-conversation) .trow-channel')).toContain('max-inline-size: 7rem');
  });
  it('puts an assigned follow-up under both lines, and leaves the Saved page rows their own layout', () => {
    expect(rule(touch, '.trow:not(.trow-conversation, .trow-in-channel) .trow-assigned')).toContain('grid-column: 3 / -1; grid-row: 3');
    expect(rule(touch, '.trow.saved-row:not(.trow-conversation, .trow-in-channel) > .trow-main')).toContain('display: grid');
  });
  it('keeps the phone channel header to one short meta line', () => {
    expect(css).toMatch(/\.page-meta-compact \{[^}]*white-space: nowrap;/);
    expect(css).toMatch(/\.page-top-name \{[^}]*text-overflow: ellipsis;/);
  });
});

describe('phone direct messages', () => {
  const phone = mediaBlocks('@media (max-width: 47.99rem) {');
  it('widens bubbles to 85% and starts a new run 0.625rem below the last', () => {
    expect(rule(phone, '.msg-col')).toContain('max-inline-size: min(29.875rem, 85%)');
    expect(rule(phone, '.msg.is-first')).toContain('margin-block-start: 0.625rem');
    expect(rule(phone, '.msg')).toContain('gap: var(--space-2)');
  });
  it('shrinks the avatar to 1.75rem but keeps a 44px touch area', () => {
    expect(rule(phone, '.msg-avatar')).toContain('inline-size: 1.75rem');
    expect(rule(phone, '.msg-avatar .msg-avatar-btn .avatar')).toContain('block-size: 1.75rem');
    expect(rule(phone, '.msg-avatar .msg-avatar-btn::after')).toContain('inset: min(0px, (100% - 2.75rem) / 2)');
  });
  it('comes after the base message rules so it wins the cascade', () => {
    const base = css.indexOf('\n.msg-avatar-btn .avatar {');
    expect(base).toBeGreaterThan(-1);
    expect(css.indexOf('\n  .msg-col { max-inline-size: min(29.875rem, 85%); }')).toBeGreaterThan(base);
  });
  it('keeps messages in a run 0.125rem apart and the desktop width at 75%', () => {
    expect(css).toMatch(/^\.msg \{[^}]*margin-block-start: 0\.125rem;/m);
    expect(css).toMatch(/^\.msg-col \{[^}]*max-inline-size: min\(29\.875rem, 75%\);/m);
    expect(css).toMatch(/^\.msg\.is-first \{ margin-block-start: 0\.875rem; \}/m);
  });
});
