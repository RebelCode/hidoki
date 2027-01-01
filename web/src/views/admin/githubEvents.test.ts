import { assert, test } from 'vitest';
import { ApiError } from '../../api/client.ts';
import { DEFAULT_EVENTS, githubEventsError, editChannel, githubNames, needsNewSecret, newSecretError, repoStatus, savedMessage, showOnce, withReveal, type GithubRepo } from './githubEvents.ts';
import { resetSession } from '../../store/actions.ts';
import { keepReveals, keptReveals } from '../../store/shownOnce.ts';

const AT = 1_800_000_000;
const repo = (over: Partial<GithubRepo> = {}): GithubRepo => ({
  id: 1, workspaceId: 1, channelId: 2, repo: 'acme/web', url: 'https://github.com/acme/web', events: DEFAULT_EVENTS, paused: false,
  status: 'ok', onHold: null, lastDeliveryAt: AT - 300, createdBy: 1, createdAt: AT - 900, ...over,
});

test('everything but comments is on to begin with', () => {
  assert.deepEqual(DEFAULT_EVENTS, ['pull_requests', 'reviews', 'issues', 'releases', 'builds']);
  assert.deepEqual(githubNames(['builds', 'comments']), ['Issue comments', 'Workflow runs']);
});

test('the last delivery reads as a time gone by', () => {
  const at = (seconds: number) => repoStatus(repo({ lastDeliveryAt: AT - seconds }), AT).text.replace('Working. Last delivery: ', '');
  assert.deepEqual([at(5), at(7200), at(90_000)], ['now', '2 hr. ago', '1 day ago']);
  assert.match(at(3 * 86_400), /^\d\d.\d\d.\d\d$/);
});

test('each status says how it is going, and a held one why and what fixes it', () => {
  assert.equal(repoStatus(repo(), AT).text, 'Working. Last delivery: 5 min. ago');
  assert.equal(repoStatus(repo({ status: 'waiting', lastDeliveryAt: null })).text, 'Waiting for the first delivery');
  assert.equal(repoStatus(repo({ status: 'paused', paused: true })).text, 'Paused');
  const held = (['author_removed', 'not_allowed', 'not_member', 'archived', 'read_only', 'secret_holder_left'] as const)
    .map((onHold) => ({ onHold, ...repoStatus(repo({ status: 'on_hold', onHold })), renew: needsNewSecret(repo({ status: 'on_hold', onHold })) }));
  assert.equal(new Set(held.map((h) => h.text)).size, held.length);
  for (const h of held) {
    assert.match(h.text, /^Stopped/);
    assert.equal(h.tone, 'warning');
    assert.equal(h.renew, h.help === 'Make a new secret and paste it into the webhook on GitHub.', h.onHold);
  }
  assert.deepEqual(held.filter((h) => !h.renew).map((h) => h.onHold), ['archived', 'read_only']);
});

test('what is shown once stays on screen until it is dismissed', () => {
  const added = withReveal([], { ...repo(), payloadUrl: 'https://chat.example.com/hook', secret: 'first' }, true);
  assert.deepInclude(added[0], { payloadUrl: 'https://chat.example.com/hook', secret: 'first', added: true });
  const renewed = withReveal(added, { ...repo(), secret: 'second' }, false);
  assert.lengthOf(renewed, 1);
  assert.deepInclude(renewed[0], { payloadUrl: 'https://chat.example.com/hook', secret: 'second', added: true });
  assert.lengthOf(withReveal(renewed, { ...repo({ id: 2 }), secret: 'other' }, false), 2);
  assert.deepInclude(withReveal([], { ...repo(), payloadUrl: null, secret: null, secretShownOnce: true }, true)[0], { payloadUrl: null, secret: null });
});

test('reveals are kept for the person and workspace they belong to, until the session ends', async () => {
  const shown = await showOnce('1:1', async () => ({ ...repo(), secret: 'first' }), false);
  assert.deepInclude(shown!.reveals[0], { secret: 'first' });
  assert.notProperty(shown!.repo, 'secret');
  assert.lengthOf(keptReveals('1:1'), 1);
  assert.lengthOf(keptReveals('2:1'), 0);
  keepReveals('1:1', []);
  assert.lengthOf(keptReveals('1:1'), 0);
  await showOnce('1:1', async () => ({ ...repo(), secret: 'first' }), false);
  resetSession('anon');
  assert.lengthOf(keptReveals('1:1'), 0);
});

test('an answer that arrives after signing out is dropped', async () => {
  for (const added of [true, false]) {
    let answer = () => {};
    const pending = showOnce('1:1', () => new Promise((done) => { answer = () => done({ ...repo(), payloadUrl: 'https://chat.example.com/hook', secret: 'late' }); }), added);
    resetSession('anon');
    answer();
    assert.isNull(await pending);
    assert.lengthOf(keptReveals('1:1'), 0);
  }
});

test('an edit starts with no channel when the one it posts to isn’t one to pick from', () => {
  const channels = [{ id: 2 }, { id: 3 }] as Parameters<typeof editChannel>[1];
  assert.equal(editChannel(repo(), channels), 2);
  assert.isNull(editChannel(repo({ channelId: 9 }), channels));
});

test('what went wrong, in the reader’s own words', () => {
  assert.equal(githubEventsError(new ApiError(409, 'github_events_exists', 'x')), 'This repository already posts to that channel.');
  assert.equal(githubEventsError(new ApiError(400, 'github_repo_name', 'x')), 'Enter the repository as owner/name, or paste its address on GitHub.');
  assert.equal(githubEventsError(new ApiError(403, 'forbidden', 'Admins only')), 'Admins only');
});

test('after an edit it says how things stand, and what fixes a hold', () => {
  assert.equal(savedMessage(repo(), AT), 'Saved. Working. Last delivery: 5 min. ago');
  assert.equal(savedMessage(repo({ status: 'on_hold', onHold: 'secret_holder_left' })),
    'Saved. Stopped: the person who was shown the secret can’t post there any more. Make a new secret and paste it into the webhook on GitHub.');
});

test('a new secret for a channel out of sight says who can make it', () => {
  assert.equal((newSecretError(new ApiError(404, 'not_found', 'Not found')) as ApiError).message, 'You can’t open this repository’s channel. Ask someone in it to make the new secret.');
  const other = new ApiError(403, 'forbidden', 'Admins only');
  assert.equal(newSecretError(other), other);
});
