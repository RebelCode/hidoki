import { now } from '../db/db.ts';
import type { UpstreamResponse } from '../services/image-proxy.ts';
import { wporgNet } from './wporg.ts';
import type { FeedKind } from './wporg-feed.ts';

// A WordPress.org that lives in memory: plugins with topics and reviews, served as feeds shaped like
// the real ones (30 items, newest first by the date they were posted), with made-up people and text.

export type Topic = { slug: string; title: string; html: string; author: string; at: number; stars?: number; replies?: number; edited?: boolean };
type Reply = { status: number; headers?: Record<string, string>; body?: string } | 'hang' | 'refuse';

const xml = (text: string) => text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
const cdata = (html: string) => `<![CDATA[${html.replaceAll(']]>', ']]]]><![CDATA[>')}]]>`;

function item(t: Topic, plugin: string): string {
  const url = `https://wordpress.org/support/topic/${t.slug}/`;
  const stars = t.stars ? `${t.stars} star${t.stars === 1 ? '' : 's'}` : '';
  const edits = t.edited ? '\n\n<ul id="bbp-topic-revision-log-901" class="bbp-topic-revision-log">\n\n\t<li>This topic was modified 2 hours ago by <a href="https://wordpress.org/support/users/annbaker/">Ann Baker</a>.</li>\n</ul>' : '';
  return `
				<item>
					<guid>${url}</guid>
					<title>${xml(`[${plugin}] ${t.title}${stars && ` (${stars})`}`)}</title>
					<link>${url}</link>
					<pubDate>${new Date(t.at * 1000).toUTCString().replace('GMT', '+0000')}</pubDate>
					<dc:creator>${xml(t.author)}</dc:creator>

					<description>
						${cdata(`
						<p>
			Replies: ${t.replies ?? 0}		</p>${stars && `
						<p>Rating: ${stars}</p>`}
						${t.html}${edits}
						`)}
					</description>
				</item>`;
}

export function rss(kind: FeedKind, plugin: string, topics: Topic[]): string {
  return `<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
	xmlns:content="http://purl.org/rss/1.0/modules/content/"
	xmlns:dc="http://purl.org/dc/elements/1.1/"
	xmlns:atom="http://www.w3.org/2005/Atom"
	>
	<channel>
		<title>WordPress.org Forums » [${xml(plugin)}] ${kind === 'reviews' ? 'Reviews' : 'Support'}</title>
		<atom:link href="https://wordpress.org/support/plugin/x/feed/" rel="self" type="application/rss+xml" />
		<description></description>
		<language>en-US</language>
${topics.map((t) => item(t, plugin)).join('\n')}
	</channel>
</rss>
`;
}

let seq = 0;
export const topic = (given: Partial<Topic> = {}): Topic => {
  const n = ++seq;
  return { slug: `form-question-${n}`, title: `Form question ${n}`, html: `<p class="wp-block-paragraph">Question ${n} about the form.</p>`, author: 'Ann Baker', at: now() - 60, ...given };
};

// address is what its name resolves to, a public one, or the request is refused.
export function fakeWordpressOrg(address: string) {
  const before = { ...wporgNet };
  const plugins = new Map<string, { name: string; topics: Topic[]; reviews: Topic[] }>();
  const requests: { url: string; headers: Record<string, string>; ip: string }[] = [];
  const fake = {
    plugins,
    requests,
    busiest: 0,
    // Answers with this instead, for as long as it returns something.
    answer: null as null | ((url: string) => Reply | null),
    validators: null as null | ((url: string) => Record<string, string>),
    add(slug: string, name: string, topics: Topic[] = [], reviews: Topic[] = []) {
      const p = { name, topics, reviews };
      plugins.set(slug, p);
      return p;
    },
    paths: () => requests.map((r) => new URL(r.url).pathname),
    restore: () => void Object.assign(wporgNet, before),
  };
  let open = 0;
  wporgNet.gapMs = 0;
  wporgNet.timeoutMs = 200;
  wporgNet.lookup = async () => [{ address, family: 4 }];
  wporgNet.transport = async ({ url, pin, headers, signal }) => {
    requests.push({ url: url.href, headers, ip: pin.address });
    fake.busiest = Math.max(fake.busiest, ++open);
    let closed = false;
    const destroy = () => {
      if (!closed) open--;
      closed = true;
    };
    await new Promise((resolve) => setImmediate(resolve));
    const reply = (status: number, headers: Record<string, string>, body = ''): UpstreamResponse => ({
      status, headers, destroy, body: (async function* () { for (let i = 0; i < body.length; i += 5000) yield Buffer.from(body.slice(i, i + 5000)); })(),
    });
    const given = fake.answer?.(url.href);
    if (given === 'refuse' || given === 'hang') {
      if (given === 'hang') await new Promise((resolve) => signal.addEventListener('abort', resolve, { once: true }));
      destroy();
      throw new Error('connect failed');
    }
    if (given) return reply(given.status, given.headers ?? {}, given.body);
    const m = /^\/support\/plugin\/([^/]+)\/(reviews\/)?feed\/$/.exec(url.pathname);
    const plugin = m && plugins.get(m[1]!);
    if (!plugin) return reply(404, { 'content-type': 'application/rss+xml' }, '<?xml version="1.0"?><rss version="2.0"><channel><title>WordPress.org Forums » All Topics</title></channel></rss>');
    const validators = fake.validators?.(url.href) ?? {};
    if (validators.etag && headers['if-none-match'] === validators.etag) return reply(304, validators);
    const kind = m![2] ? 'reviews' : 'topics';
    const latest = [...plugin[kind]].sort((a, b) => b.at - a.at).slice(0, 30);
    return reply(200, { 'content-type': 'application/rss+xml; charset=UTF-8', ...validators }, rss(kind, plugin.name, latest));
  };
  return fake;
}
