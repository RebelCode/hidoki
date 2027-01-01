import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { parseSync } from 'rolldown/utils';
import { describe, expect, it } from 'vitest';

// A lint-style guard: user-facing text in JSX has to come from the catalog through t().
// Add a "file: text" entry to ALLOWED only for text that is the same in every language, such as a brand name.

const SRC = join(import.meta.dirname, '..');

// Text that is the same in every language, or data rather than interface copy. Same "file: text" form as ALLOWED.
const ALLOWED_STRINGS = new Set<string>([
  "views/admin/Integrations.tsx: curl -X POST {} \\ -H 'Content-Type: application/json' \\ -d '{}'",
  'views/admin/Integrations.tsx: {"title":"Build passed","content":"All checks are green."}',
  'views/admin/Integrations.tsx: {"content":"All checks are green."}',
  'lib/markdown.ts: noopener noreferrer',
  'ui/Markdown.tsx: noopener noreferrer',
  // GitHub's webhook form is in English for everyone.
  'views/admin/githubEvents.ts: Pull requests',
  'views/admin/githubEvents.ts: Pull request reviews',
  'views/admin/githubEvents.ts: Issue comments',
  'views/admin/githubEvents.ts: Workflow runs',
]);

// English search aliases for emoji: matched against what people type, not shown.
const ALLOWED_FILES = new Set<string>(['lib/emoji.ts', 'lib/emoji-data.ts']);

const ALLOWED = new Set<string>([
  'views/admin/Integrations.tsx: https://example.com/hooks/team',
  // Header names the server sends, the same in every language.
  'views/admin/Integrations.tsx: webhook-signature',
  'views/admin/Integrations.tsx: webhook-timestamp',
  'views/admin/WebhookDeliveries.tsx: webhook-id',
  'views/admin/GithubEvents.tsx: application/json',
]);

const TEXT_ATTRS = new Set([
  'title', 'aria-label', 'aria-description', 'placeholder', 'alt', 'label', 'description', 'confirmLabel', 'cancelLabel',
  'submitLabel', 'lead', 'hint', 'message', 'wrongPassword', 'heading', 'tooltip', 'emptyText', 'subtitle', 'summary',
]);

const LETTERS = /\p{L}{2}/u;

function sourceFiles(dir: string, out: string[] = [], ext: RegExp = /\.tsx$/): string[] {
  for (const name of readdirSync(dir)) {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      if (name !== 'node_modules' && name !== 'i18n' && name !== 'mock') sourceFiles(path, out, ext);
    } else if (ext.test(name) && !name.includes('.test.')) out.push(path);
  }
  return out;
}

type Node = { type: string; start: number; [key: string]: unknown };

function walk(node: unknown, visit: (n: Node, parent: Node | null) => void, parent: Node | null = null): void {
  if (Array.isArray(node)) {
    for (const child of node) walk(child, visit, parent);
  } else if (node && typeof node === 'object') {
    const n = node as Node;
    if (typeof n.type === 'string') {
      visit(n, parent);
      parent = n;
    }
    for (const key of Object.keys(n)) if (key !== 'parent') walk(n[key], visit, parent);
  }
}

// The strings an expression can render: literals and templates, through either branch of a
// conditional, both sides of && / || / ??, parentheses, casts and nested templates.
function stringLeaves(expr: Node | undefined): string[] {
  if (!expr) return [];
  switch (expr.type) {
    case 'Literal':
      return typeof expr.value === 'string' ? [expr.value] : [];
    case 'TemplateLiteral': {
      const quasis = expr.quasis as { value: { cooked: string } }[];
      return [quasis.map((q) => q.value.cooked).join(''), ...(expr.expressions as Node[]).flatMap(stringLeaves)];
    }
    case 'JSXExpressionContainer':
    case 'ParenthesizedExpression':
    case 'TSAsExpression':
    case 'TSNonNullExpression':
      return stringLeaves(expr.expression as Node);
    case 'ConditionalExpression':
      return [...stringLeaves(expr.consequent as Node), ...stringLeaves(expr.alternate as Node)];
    case 'LogicalExpression':
      return [...stringLeaves(expr.left as Node), ...stringLeaves(expr.right as Node)];
    default:
      return [];
  }
}

export function hardcodedText(source: string, file = 'x.tsx'): { line: number; text: string }[] {
  const { program } = parseSync(file, source, { lang: 'tsx' });
  const found: { line: number; text: string }[] = [];
  const lineAt = (offset: number) => source.slice(0, offset).split('\n').length;
  walk(program, (n, parent) => {
    let texts: string[] = [];
    if (n.type === 'JSXText') texts = [(n.value as string).trim()];
    else if (n.type === 'JSXAttribute') {
      const name = (n.name as { name?: string }).name ?? '';
      if (TEXT_ATTRS.has(name) && n.value) texts = stringLeaves(n.value as Node);
    } else if (n.type === 'JSXExpressionContainer' && parent && (parent.type === 'JSXElement' || parent.type === 'JSXFragment')) {
      texts = stringLeaves(n.expression as Node);
    }
    for (const text of texts) if (LETTERS.test(text)) found.push({ line: lineAt(n.start), text: text.replace(/\s+/g, ' ').trim() });
  });
  return found;
}

const TEXT_KEYS = new Set([
  'label', 'title', 'message', 'description', 'placeholder', 'hint', 'text', 'tooltip', 'heading', 'subtitle', 'summary', 'lead',
  'confirmLabel', 'cancelLabel', 'emptyText', 'ariaLabel', 'caption', 'name',
]);
const TRANSLATORS = new Set(['t', 'tr']);

// A string that is not an argument of t(): a sentence, or any value of a text-like key, error message or aria prop.
export function hardcodedStrings(source: string, file = 'x.ts', strict = false): { line: number; text: string }[] {
  const { program } = parseSync(file, source, { lang: file.endsWith('x') ? 'tsx' : 'ts' });
  const found: { line: number; text: string }[] = [];
  const lineAt = (offset: number) => source.slice(0, offset).split('\n').length;
  const calleeName = (c: Node | undefined): string => {
    const callee = c?.callee as Node | undefined;
    if (callee?.type === 'Identifier') return callee.name as string;
    if (callee?.type === 'MemberExpression') return ((callee.property as Node).name as string) ?? '';
    return '';
  };
  const visit = (node: unknown, chain: Node[]): void => {
    if (Array.isArray(node)) {
      for (const c of node) visit(c, chain);
      return;
    }
    if (!node || typeof node !== 'object') return;
    const n = node as Node;
    if (typeof n.type !== 'string') {
      for (const k of Object.keys(n)) visit(n[k], chain);
      return;
    }
    const parent = chain[chain.length - 1];
    const text = n.type === 'Literal' && typeof n.value === 'string' ? n.value : n.type === 'TemplateLiteral' ? (n.quasis as { value: { cooked: string } }[]).map((q) => q.value.cooked).join('{}') : null;
    const skip =
      !parent ||
      ['ImportDeclaration', 'ExportAllDeclaration', 'ExportNamedDeclaration', 'TSLiteralType', 'SwitchCase', 'JSXAttribute', 'TSImportType'].includes(parent.type) ||
      (parent.type === 'Property' && parent.key === n && !parent.computed) ||
      (parent.type === 'BinaryExpression' && ['===', '!==', '==', '!='].includes(parent.operator as string)) ||
      chain.some((a) => a.type === 'CallExpression' && TRANSLATORS.has(calleeName(a)));
    if (text !== null && !skip && /\p{L}{2}/u.test(text) && !/[<\[=]/.test(text)) {
      const plainWords = text.split(/\s+/).filter((w) => /^\p{L}{2,}$/u.test(w)).length;
      const keyed = parent && parent.type === 'Property' && TEXT_KEYS.has(((parent.key as Node).name ?? (parent.key as Node).value) as string);
      const failing = parent && parent.type === 'NewExpression' && ((parent.callee as Node).name === 'Error' || ((parent.callee as Node).name === 'ApiError' && (parent.arguments as Node[])[2] === n));
      if (strict || plainWords >= 2 || keyed || failing) found.push({ line: lineAt(n.start), text: text.replace(/\s+/g, ' ') });
    }
    if (n.type === 'JSXAttribute' && TEXT_ATTRS.has(((n.name as Node).name as string) ?? '') && n.value && (n.value as Node).type === 'JSXExpressionContainer') {
      for (const hit of hardcodedStrings('x(' + source.slice((n.value as Node).start + 1, (n.value as Node & { end: number }).end - 1) + ')', 'x.ts', true)) {
        found.push({ line: lineAt(n.start), text: hit.text });
      }
      return;
    }
    for (const k of Object.keys(n)) if (k !== 'parent') visit(n[k], [...chain, n]);
  };
  visit(program, []);
  return found;
}

describe('hard-coded user-facing text', () => {
  it('finds literal JSX text, text attributes and string children', () => {
    const src = [
      'const a = <p title="Hello there">Plain words</p>;',
      "const b = <p>{'Quoted words'}</p>;",
      "const c = <p className=\"x\">{t('a.b')} {count}</p>;",
    ].join('\n');
    expect(hardcodedText(src).map((f) => f.text)).toEqual(['Hello there', 'Plain words', 'Quoted words']);
  });

  it('finds text behind a condition and in expression-valued text attributes', () => {
    const src = [
      'const a = <p>{ok ? "Save changes" : "Cancel"}</p>;',
      'const b = <p>{ok && "Try again"}</p>;',
      'const c = <p>{name ?? `Someone`}</p>;',
      'const d = <p title={"Saved it"} aria-label={`Close panel`} />;',
      "const e = <p title={ok ? t('a.b') : 'Not yet'}>{x === 'closed' && t('a.c')}</p>;",
    ].join('\n');
    expect(hardcodedText(src).map((f) => f.text)).toEqual(['Save changes', 'Cancel', 'Try again', 'Someone', 'Saved it', 'Close panel', 'Not yet']);
  });

  it('reports long text whole, so an allowed entry can match it', () => {
    const long = 'This sentence is much longer than sixty characters, so a cut copy would never match';
    expect(hardcodedText('const a = <p>' + long + '</p>;').map((f) => f.text)).toEqual([long]);
    expect(hardcodedStrings("const a = '" + long + "';").map((f) => f.text)).toEqual([long]);
  });

  it('is clean for every component under web/src', () => {
    const files = sourceFiles(SRC);
    expect(files.length).toBeGreaterThan(40);
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(SRC, file);
      for (const f of hardcodedText(readFileSync(file, 'utf8'), file)) {
        if (!ALLOWED.has(rel + ': ' + f.text)) violations.push(rel + ':' + f.line + ': ' + f.text.slice(0, 80));
      }
    }
    expect(violations, 'Move this text into web/src/i18n/locales/en.ts and render it with t()').toEqual([]);
  });

  it('finds sentences, text-keyed values and error messages outside JSX, and ignores t() arguments', () => {
    const src = [
      "toast({ message: 'Saved it', tone: 'error' });",
      "const a = { label: 'Done' };",
      "throw new Error('Something broke');",
      "const b = 'You are all caught up';",
      "const c = t('some.key', { name: 'Ada Lovelace' });",
      "const d = x === 'closed' ? 1 : 2;",
      "const e = { kind: 'Command' };",
    ].join('\n');
    expect(hardcodedStrings(src).map((f) => f.text)).toEqual(['Saved it', 'Done', 'Something broke', 'You are all caught up']);
  });

  it('finds text built inside a JSX text attribute', () => {
    expect(hardcodedStrings("const a = <p aria-label={title + ' sections'} />;", 'x.tsx').map((f) => f.text)).toEqual([' sections']);
  });

  it('is clean for every module under web/src', () => {
    const files = sourceFiles(SRC, [], /\.tsx?$/);
    expect(files.length).toBeGreaterThan(100);
    const violations: string[] = [];
    for (const file of files) {
      const rel = relative(SRC, file);
      if (ALLOWED_FILES.has(rel)) continue;
      for (const f of hardcodedStrings(readFileSync(file, 'utf8'), file)) {
        if (!ALLOWED_STRINGS.has(rel + ': ' + f.text)) violations.push(rel + ':' + f.line + ': ' + f.text.slice(0, 80));
      }
    }
    expect(violations, 'Move this text into web/src/i18n/locales/en.ts and render it with t()').toEqual([]);
  });
});
