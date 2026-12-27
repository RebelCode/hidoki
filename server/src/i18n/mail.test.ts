import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { afterEach, beforeEach, test } from 'node:test';
import { run } from '../db/db.ts';
import { digestText } from '../services/digest.ts';
import { makeTestApp } from '../testing.ts';
import { world } from '../routes/threads.testkit.ts';
import { composeMail, emailCatalogs, mailText, recipientLocale } from './mail.ts';

let t: ReturnType<typeof makeTestApp>;
beforeEach(() => (t = makeTestApp()));
afterEach(() => t.cleanup());

test('English mail reads exactly as it did before the catalog', () => {
  const mail = composeMail(t.deps.db, 'new@example.com', 'invite', { inviter: 'Ada', workspace: 'Acme', link: 'https://x.test/invite/abc' });
  assert.equal(mail.subject, 'Ada invited you to Acme on ' + mail.subject.split(' on ')[1]);
  assert.match(mail.text, /^Ada invited you to join Acme on .+\.\n\nAccept the invite: https:\/\/x\.test\/invite\/abc\n\nThe link expires in 7 days\.$/);
  assert.equal(composeMail(t.deps.db, 'a@example.com', 'passwordReset', { link: 'L' }).text, "Open this link to set a new password. It expires in one hour.\n\nL\n\nIf you didn't ask for this, ignore this email.");
});

test('an email goes out in the recipient\'s language, an address with no account in English', async () => {
  const w = await world(t);
  const bobEmail = (await w.bob.get('/auth/me')).json.user.email as string;
  assert.equal(recipientLocale(t.deps.db, bobEmail), 'en');
  await w.bob.patch('/me', { lang: 'de' });
  assert.equal(recipientLocale(t.deps.db, bobEmail), 'de');
  assert.equal(recipientLocale(t.deps.db, bobEmail.toUpperCase()), 'de', 'addresses match without regard to case');
  assert.equal(recipientLocale(t.deps.db, 'nobody@example.com'), 'en');
  run(t.deps.db, "INSERT INTO user_emails (user_id, email, added_at) VALUES (?, 'second@example.com', 0)", w.ids.bob);
  assert.equal(recipientLocale(t.deps.db, 'second@example.com'), 'de', 'a second address belongs to the same person');
});

test('a language without a catalog falls back to English, and a translated key is used', () => {
  assert.deepEqual(Object.keys(emailCatalogs.de), [], 'no translations yet');
  assert.equal(mailText('de', 'passwordReset.subject', { brand: 'Hidoki' }), 'Reset your Hidoki password');
  emailCatalogs.de['passwordReset.subject'] = 'Passwort für {brand} zurücksetzen';
  try {
    assert.equal(mailText('de', 'passwordReset.subject', { brand: 'Hidoki' }), 'Passwort für Hidoki zurücksetzen');
    assert.match(mailText('de', 'passwordReset.text', {}), /^Open this link to set a new password/, 'the other key still falls back');
  } finally {
    delete emailCatalogs.de['passwordReset.subject'];
  }
});

test('counts pick a plural form', () => {
  assert.equal(mailText('en', 'digest.subject', { brand: 'H', count: 1 }), 'H: 1 unread notification');
  assert.equal(mailText('en', 'digest.subject', { brand: 'H', count: 4 }), 'H: 4 unread notifications');
  const text = digestText({ publicUrl: 'https://x.test' }, new Map([[1, { name: 'Acme', rows: [] }]]));
  assert.match(text, /^0 unread notifications in Acme:/);
});

test('placeholders fill from the params object itself, never from its prototype', () => {
  const inherited = Object.assign(Object.create({ inviter: 'Mallory' }) as Record<string, string>, { workspace: 'Acme', brand: 'B' });
  assert.equal(mailText('en', 'invite.subject', inherited), '{inviter} invited you to Acme on B');
  assert.equal(mailText('en', 'invite.subject', { inviter: 'Ada', workspace: 'Acme', brand: 'B' }), 'Ada invited you to Acme on B', 'control: own params fill');
});

test('no email subject or body is written inline outside the catalog', () => {
  const root = path.resolve(import.meta.dirname, '..');
  const files: string[] = [];
  const walk = (dir: string) => {
    for (const name of readdirSync(dir)) {
      const p = path.join(dir, name);
      if (statSync(p).isDirectory()) { if (name !== 'i18n') walk(p); }
      else if (name.endsWith('.ts') && !name.includes('.test.') && !name.includes('testkit')) files.push(p);
    }
  };
  walk(root);
  assert.ok(files.length > 50);
  const inline = files.filter((f) => { const src = readFileSync(f, 'utf8'); return /mailer\.send|sendLater/.test(src) && /\bsubject:\s*[`'"]/.test(src); }).map((f) => path.relative(root, f));
  assert.deepEqual(inline, [], 'use composeMail() with a key in i18n/mail.ts');
});
