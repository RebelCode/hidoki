import { assert, test } from 'vitest';
import { ApiError } from '../../api/client.ts';
import { canResume, kindsText, pluginStatus, wordpressOrgError, type WordpressOrgPlugin } from './wordpressOrg.ts';

const AT = 1_800_000_000;
const plugin = (over: Partial<WordpressOrgPlugin>): WordpressOrgPlugin => ({
  id: 1, channelId: 2, slug: 'example-form', name: 'Example Form', url: 'https://wordpress.org/plugins/example-form/', topics: true, reviews: true, paused: false,
  status: 'ok', onHold: null, checkedAt: AT - 300, failingSince: null, ...over,
});

test('a row says how the last check went, and stands out only when someone has to act', () => {
  const rows: [Partial<WordpressOrgPlugin>, string, string][] = [
    [{}, 'Checked 5m', 'ok'],
    [{ status: 'retrying', failingSince: AT - 900 }, 'Last check failed. The next one is on its way.', 'quiet'],
    [{ status: 'gone' }, 'This plugin isn’t on WordPress.org any more', 'warning'],
    [{ status: 'paused', paused: true }, 'Paused', 'quiet'],
    [{ status: 'on_hold', onHold: 'archived' }, 'Stopped: the channel is archived', 'warning'],
  ];
  for (const [over, text, tone] of rows) assert.deepEqual(pluginStatus(plugin(over), AT), { text, tone } as ReturnType<typeof pluginStatus>);
  assert.match(pluginStatus(plugin({ status: 'failing', failingSince: AT - 8 * 86_400 }), AT).text, /^Checks have failed since \d/);
});

test('Resume shows where saving it again is what it waits for', () => {
  assert.deepEqual([{ paused: true }, { onHold: 'author_removed' }, { onHold: 'not_allowed' }, { onHold: 'not_member' }, { onHold: 'archived' }, { onHold: 'read_only' }, {}]
    .map((over) => canResume(plugin(over as Partial<WordpressOrgPlugin>))), [true, true, true, true, false, false, false]);
});

test('what it posts, and what went wrong, in the reader’s own words', () => {
  assert.deepEqual([kindsText({ topics: true, reviews: true }), kindsText({ topics: true, reviews: false }), kindsText({ topics: false, reviews: true })], ['Support topics and reviews', 'Support topics', 'Reviews']);
  assert.equal(wordpressOrgError(new ApiError(404, 'wordpress_org_not_found', 'x')), 'WordPress.org has no plugin with that slug. It’s the last part of the plugin’s address there.');
  assert.equal(wordpressOrgError(new ApiError(403, 'forbidden', 'Admins only')), 'Admins only');
});
