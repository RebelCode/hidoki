import { assert, test } from 'vitest';
import { ApiError } from '../../api/client.ts';
import { privateSiteError } from './privateSites.ts';

test('what went wrong with a private site, in the reader’s own words', () => {
  assert.equal(privateSiteError(new ApiError(400, 'private_site_address', 'x')), 'Enter the https address with nothing after it, such as https://desk.example.com.');
  assert.equal(privateSiteError(new ApiError(409, 'private_site_exists', 'x')), 'That site is already here. Remove it first to change its name or token.');
  assert.equal(privateSiteError(new ApiError(403, 'forbidden', 'Admins only')), 'Admins only');
});
