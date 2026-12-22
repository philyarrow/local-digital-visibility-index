/* Unit tests for lib/readings.mjs: which homepage reading a firm is scored on
   when the cloud machine could not read its site. Run: node --test test/ */

import test from 'node:test';
import assert from 'node:assert/strict';
import {
	MAX_CARRY_MONTHS, applyLastReadings, chooseReadings, isChallengePage, readingKey, updateStore,
} from '../lib/readings.mjs';

const TECH = { https: true, hasViewportMeta: true, indexable: true, error: null };
const CONTENT = { hasAboutLink: true, wordCount: 500, error: null };
const good = { technical: TECH, content: CONTENT };
const failed = (error) => ({ technical: { https: null, error }, content: { wordCount: null, error } });
const challenge = {
	technical: { https: true, hasViewportMeta: false, indexable: false, error: null },
	content: { wordCount: 0, error: null },
};
const record = (pillars) => ({ url: 'https://www.alpha.example/?utm=1', pillars: { speed: { x: 1 }, ...pillars }, errors: ['speed: slow', 'technical: homepage HTTP 403'] });
const KEY = readingKey('bath-vets', 'https://alpha.example');
const storeAt = (period) => ({ [KEY]: { technical: { period, takenOn: `${period}-03`, reading: TECH }, content: { period, takenOn: `${period}-03`, reading: CONTENT } } });

test('readingKey ignores scheme, www, query and trailing slash, and separates indices', () => {
	assert.equal(readingKey('bath-vets', 'http://www.Alpha.example/?utm=1'), KEY);
	assert.notEqual(readingKey('bristol-vets', 'https://alpha.example'), KEY);
});

test('isChallengePage needs no words, no viewport and a noindex together', () => {
	for (const key of ['technical', 'content']) {
		assert.equal(isChallengePage(challenge, key), true);
		assert.equal(isChallengePage({ ...challenge, technical: { ...challenge.technical, indexable: true } }, key), false, 'a genuinely empty homepage');
		assert.equal(isChallengePage({ ...challenge, content: { wordCount: 12 } }, key), false);
		assert.equal(isChallengePage(good, key), false);
		assert.equal(isChallengePage({}, key), false);
	}
});

test('chooseReadings prefers the second reading when both reached the site', () => {
	const second = { ...good, technical: { ...TECH, https: false } };
	assert.deepEqual(chooseReadings(good, second), second);
});

test('chooseReadings keeps the first reading when the second was refused or challenged', () => {
	assert.deepEqual(chooseReadings(good, failed('homepage HTTP 403')), good);
	assert.deepEqual(chooseReadings(good, challenge), good);
});

test('chooseReadings takes the second reading over a challenge page', () => {
	assert.deepEqual(chooseReadings(challenge, good), good);
});

test('chooseReadings decides each pillar separately when only one failed', () => {
	const second = { technical: TECH, content: { error: 'fetch failed' } };
	assert.deepEqual(chooseReadings(good, second), good);
});

test('chooseReadings records the second failure when neither reached the site', () => {
	assert.deepEqual(chooseReadings(failed('fetch failed'), failed('homepage HTTP 404')), failed('homepage HTTP 404'));
});

for (const error of ['homepage HTTP 403', 'homepage HTTP 429', 'fetch failed', 'homepage timeout']) {
	test(`applyLastReadings reuses and dates the last good reading after "${error}"`, () => {
		const { record: next, carried } = applyLastReadings(record(failed(error)), storeAt('2026-12')[KEY], '2027-01', '2027-01-03');
		assert.deepEqual(next.pillars.technical, TECH);
		assert.deepEqual(next.pillars.content, CONTENT);
		assert.deepEqual(next.pillars.speed, { x: 1 });
		assert.deepEqual(carried, { technical: '2026-12', content: '2026-12' });
		assert.deepEqual(next.errors, ['speed: slow'], 'the refusal no longer describes the figures used');
	});
}

test('applyLastReadings replaces a challenge page', () => {
	const { record: next } = applyLastReadings(record(challenge), storeAt('2026-12')[KEY], '2027-01', '2027-01-03');
	assert.deepEqual(next.pillars.technical, TECH);
});

for (const error of ['homepage HTTP 404', 'homepage HTTP 500']) {
	test(`applyLastReadings leaves "${error}" alone, because it is the site's own answer`, () => {
		const input = record(failed(error));
		const out = applyLastReadings(input, storeAt('2026-12')[KEY], '2027-01', '2027-01-03');
		assert.equal(out.record, input);
		assert.deepEqual(out.carried, {});
	});
}

test('applyLastReadings carries for exactly MAX_CARRY_MONTHS, across a year end', () => {
	assert.equal(MAX_CARRY_MONTHS, 3);
	const at = (period) => applyLastReadings(record(failed('homepage HTTP 403')), storeAt('2026-11')[KEY], period, `${period}-03`);
	assert.deepEqual(at('2027-02').carried, { technical: '2026-11', content: '2026-11' });
	const expired = at('2027-03');
	assert.deepEqual(expired.carried, {});
	assert.equal(expired.record.pillars.technical.stub, true, 'unmeasured, not zero');
	assert.equal(expired.record.pillars.content.error, 'homepage HTTP 403');
});

test('an expired challenge page scores neither pillar', () => {
	const { record: next } = applyLastReadings(record(challenge), storeAt('2026-01')[KEY], '2027-01', '2027-01-03');
	assert.equal(next.pillars.technical.stub, true);
	assert.equal(next.pillars.content.wordCount, undefined);
});

test('applyLastReadings leaves a firm never read as it was', () => {
	const input = record(failed('fetch failed'));
	assert.equal(applyLastReadings(input, undefined, '2027-01', '2027-01-03').record, input);
});

test('applyLastReadings does not mutate its input', () => {
	const input = record(failed('homepage HTTP 403'));
	const before = structuredClone(input);
	applyLastReadings(input, storeAt('2026-12')[KEY], '2027-01', '2027-01-03');
	assert.deepEqual(input, before);
});

test('updateStore saves fresh readings, and keeps the original month of a carried one', () => {
	const store = storeAt('2026-11');
	const fresh = updateStore(store, [{ slug: 'bath-vets', record: record(good) }], '2027-01', '2027-01-03');
	assert.equal(fresh[KEY].technical.period, '2027-01');
	const kept = updateStore(store, [{ slug: 'bath-vets', record: record(good), reused: ['technical', 'content'] }], '2027-01', '2027-01-03');
	assert.equal(kept[KEY].technical.period, '2026-11');
});

test('updateStore never saves a failure, a challenge page or an expired reading', () => {
	const store = storeAt('2026-11');
	const expired = { technical: { stub: true, error: 'homepage HTTP 403' }, content: { error: 'homepage HTTP 403' } };
	for (const pillars of [failed('homepage HTTP 404'), challenge, expired]) {
		assert.deepEqual(updateStore(store, [{ slug: 'bath-vets', record: record(pillars) }], '2027-01', '2027-01-03'), store);
	}
	assert.deepEqual(updateStore({}, [{ slug: 'bath-vets', record: record(challenge) }], '2027-01', '2027-01-03'), {});
});

test('updateStore leaves out contact details, because the store is public and they are not published', () => {
	const pillars = { technical: TECH, content: { ...CONTENT, sitePhone: '01225 000000', sitePostcode: 'BA1 1AA' } };
	const store = updateStore({}, [{ slug: 'bath-vets', record: record(pillars) }], '2027-01', '2027-01-03');
	assert.deepEqual(store[KEY].content.reading, CONTENT);
});

/* Technical and Content are two requests, so a site can bot-check one and refuse
   the other. Neither half may pass as a reading of the site. */
const refused = { wordCount: null, error: 'homepage HTTP 429' };
const MIXED = {
	'bot check on Technical, refusal on Content': { technical: challenge.technical, content: refused },
	'refusal on Technical, bot check on Content': { technical: { error: 'homepage HTTP 429' }, content: challenge.content },
};
for (const [name, pillars] of Object.entries(MIXED)) {
	test(`${name}: both pillars use the last good reading, and neither is stored`, () => {
		const { record: next } = applyLastReadings(record(pillars), storeAt('2026-12')[KEY], '2027-01', '2027-01-03');
		assert.deepEqual([next.pillars.technical, next.pillars.content], [TECH, CONTENT]);
		assert.deepEqual(updateStore({}, [{ slug: 'bath-vets', record: record(pillars) }], '2027-01', '2027-01-03'), {});
	});
	test(`${name}: does not outrank an honest failure on the second attempt`, () => {
		assert.deepEqual(chooseReadings(pillars, failed('homepage HTTP 403')), failed('homepage HTTP 403'));
	});
}

test('a reading stored earlier in the same month is used, but is not called an earlier month', () => {
	const { record: next, carried } = applyLastReadings(record(failed('homepage HTTP 403')), storeAt('2027-01')[KEY], '2027-01', '2027-01-05');
	assert.deepEqual(next.pillars.technical, TECH);
	assert.deepEqual(carried, {});
});

test('a carried reading ages: days since the last change keep counting', () => {
	const stored = { content: { period: '2026-12', takenOn: '2026-12-03', reading: { ...CONTENT, contentFreshnessDays: 80 } } };
	const { record: next } = applyLastReadings(record(failed('homepage HTTP 403')), stored, '2027-01', '2027-01-03');
	assert.equal(next.pillars.content.contentFreshnessDays, 111);
});

test('a half bot check is not stored after the other half has been replaced', () => {
	const pillars = { technical: challenge.technical, content: refused };
	const stored = { content: storeAt('2026-12')[KEY].content };
	const out = applyLastReadings(record(pillars), stored, '2027-01', '2027-01-03');
	const next = updateStore({ [KEY]: stored }, [{ slug: 'bath-vets', original: record(pillars), ...out }], '2027-01', '2027-01-03');
	assert.equal(next[KEY].technical, undefined);
});
