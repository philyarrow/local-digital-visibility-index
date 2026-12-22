/* Technical and Content must describe the same answer from the site.
   Run: node --test test/ */

import test from 'node:test';
import assert from 'node:assert/strict';
import { homepageOnce } from '../lib/common.mjs';

test('homepageOnce asks the site once and lets each caller read the whole answer', async () => {
	let calls = 0;
	const once = homepageOnce(async () => { calls += 1; return new Response('<p>hello</p>', { status: 200 }); });
	const [a, b] = [await once('https://alpha.example'), await once('https://alpha.example')];
	assert.equal(calls, 1);
	assert.equal(await a.text(), '<p>hello</p>');
	assert.equal(await b.text(), '<p>hello</p>');
});

test('homepageOnce gives every caller the same failure', async () => {
	let calls = 0;
	const once = homepageOnce(async () => { calls += 1; throw new Error('fetch failed'); });
	await assert.rejects(once('https://alpha.example'), /fetch failed/);
	await assert.rejects(once('https://alpha.example'), /fetch failed/);
	assert.equal(calls, 1);
});
