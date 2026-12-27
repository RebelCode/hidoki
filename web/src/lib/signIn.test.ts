import { afterEach, assert, test, vi } from 'vitest';
import { canDisconnect, loginRows, readSignInError, signInErrorText, startSignIn, withoutSignInError } from './signIn.ts';

afterEach(() => {
  vi.unstubAllGlobals();
});

test("an unexplained failure uses Twist's wording for the provider", () => {
  assert.equal(signInErrorText('google', 'failed'), 'Something went wrong during Google Sign-In. Please try again.');
  assert.equal(signInErrorText('apple', 'anything'), 'Something went wrong during Apple Sign-In. Please try again.');
  assert.equal(signInErrorText('google', 'cancelled'), null);
  assert.match(signInErrorText('google', 'signup_disabled')!, /doesn't take new sign-ups/);
});

test('the error is read from the address and can be taken out of it', () => {
  assert.deepEqual(readSignInError('?signin_error=email_unverified&provider=apple'), {
    provider: 'apple',
    message: "Apple hasn't verified this email address, so it can't sign you in.",
  });
  assert.equal(readSignInError('?signin_error=failed&provider=github'), null);
  assert.equal(readSignInError(''), null);
  assert.equal(withoutSignInError('?signin_error=failed&provider=google&x=1'), '?x=1');
  assert.equal(withoutSignInError('?signin_error=failed&provider=google'), '');
});

test('settings list each provider that is on, and a connected one that was turned off', () => {
  const google = { provider: 'google', email: 'ada@example.com', connectedAt: 1, lastUsedAt: null };
  const apple = { provider: 'apple', email: 'x@privaterelay.appleid.com', connectedAt: 1, lastUsedAt: null };
  assert.deepEqual(loginRows({ available: ['google', 'apple'], hasPassword: true, logins: [google] }), [
    { provider: 'google', login: google, canConnect: true },
    { provider: 'apple', login: null, canConnect: true },
  ]);
  assert.deepEqual(loginRows({ available: ['google'], hasPassword: true, logins: [apple] }), [
    { provider: 'google', login: null, canConnect: true },
    { provider: 'apple', login: apple, canConnect: false },
  ]);
  assert.deepEqual(loginRows({ available: [], hasPassword: true, logins: [] }), []);
  assert.equal(canDisconnect({ available: [], hasPassword: false, logins: [google] }), false);
  assert.equal(canDisconnect({ available: [], hasPassword: false, logins: [google, apple] }), true);
  assert.equal(canDisconnect({ available: [], hasPassword: true, logins: [google] }), true);
});

test('starting asks the server for the address and goes there', async () => {
  const calls: { url: string; init: RequestInit }[] = [];
  vi.stubGlobal('fetch', async (url: string, init: RequestInit) => {
    calls.push({ url, init });
    return new Response(JSON.stringify({ url: 'https://accounts.google.com/o/oauth2/v2/auth?state=s' }), { status: 200, headers: { 'content-type': 'application/json' } });
  });
  let went = '';
  await startSignIn('google', { next: '/w/1/inbox', from: '/login' }, (u) => (went = u));
  assert.equal(went, 'https://accounts.google.com/o/oauth2/v2/auth?state=s');
  assert.equal(calls.length, 1);
  assert.ok(calls[0]!.url.endsWith('/api/v1/auth/oauth/google/start'));
  assert.equal(calls[0]!.init.method, 'POST');
  assert.deepEqual(JSON.parse(String(calls[0]!.init.body)), { next: '/w/1/inbox', from: '/login' });
});
