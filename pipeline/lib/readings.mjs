/* Which homepage reading a firm is scored on when its site could not be read.
 *
 * Technical and Content come from fetching the firm's homepage. Releases are
 * prepared on a GitHub machine, and some sites refuse one: in December 2026, 33
 * of 1,371 sites failed from GitHub and loaded from an ordinary connection, and
 * 11 more answered 200 with an empty holding page. Scoring those as they stand would
 * judge the firm on our access rather than on its website.
 *
 * So the last good reading is used instead, dated, for up to MAX_CARRY_MONTHS.
 * After that the pillar is unmeasured. A 404 or a 5xx is the site's own answer
 * and is never replaced.
 *
 * Pure: no file reads, no clock, no network. publish-month.mjs does the I/O.
 */

import { monthsBetween } from './release.mjs';

export const MAX_CARRY_MONTHS = 3;
const PILLARS = ['technical', 'content'];

/* A refusal, or no answer at all. "homepage HTTP 404" and 5xx are deliberately
   absent. From one machine a dead domain and a silent block look the same, so
   both are carried until the limit. */
const NOT_READ = /^(fetch failed|homepage timeout|homepage HTTP (401|403|418|429))$/;

export const normaliseUrl = (u) => String(u ?? '').toLowerCase()
	.replace(/^https?:\/\/(www\.)?/, '').replace(/[?#].*$/, '').replace(/\/$/, '');

/* Per index, because Content is read against the sector's own credentials. */
export const readingKey = (slug, url) => `${slug} ${normaliseUrl(url)}`;

/* A bot check served with a 200. All three signs are needed: a few real
   homepages have no words and no viewport, but none of those says noindex. */
export function isChallengePage(pillars) {
	const { technical, content } = pillars ?? {};
	return content?.wordCount === 0 && technical?.hasViewportMeta === false && technical?.indexable === false;
}

const wasRead = (pillars, key) => Boolean(pillars?.[key]) && !pillars[key].error && !pillars[key].stub && !isChallengePage(pillars);

/* A reading beats a failure, whichever attempt got it. The second attempt wins
   when both reached the site, so it is the later one that is published. */
export function chooseReadings(first, second) {
	return Object.fromEntries(PILLARS.map((key) => (
		[key, wasRead(first, key) && !wasRead(second, key) ? first[key] : second[key]]
	)));
}

function needsLastReading(pillars, key) {
	return isChallengePage(pillars) || NOT_READ.test(pillars?.[key]?.error ?? '');
}

/* score.mjs reads both of these as unmeasured, and leaves the pillar out. */
const unmeasured = (key, error) => (key === 'technical' ? { stub: true, error } : { error });

export function applyLastReadings(record, stored, period) {
	const due = PILLARS.filter((key) => stored?.[key] && needsLastReading(record.pillars, key));
	if (!due.length) return { record, carried: {} };

	const usable = due.filter((key) => monthsBetween(stored[key].period, period) <= MAX_CARRY_MONTHS);
	const replaced = Object.fromEntries(due.map((key) => [key, usable.includes(key)
		? stored[key].reading
		: unmeasured(key, record.pillars[key].error ?? 'homepage was a bot check')]));
	return {
		record: {
			...record,
			pillars: { ...record.pillars, ...replaced },
			errors: (record.errors ?? []).filter((e) => !usable.some((key) => e.startsWith(`${key}: `))),
		},
		carried: Object.fromEntries(usable.map((key) => [key, stored[key].period])),
	};
}

/* The store is committed to a public repo. These two are collected for a future
   check and published nowhere, so they stay out of it. */
const publicReading = ({ sitePhone, sitePostcode, ...reading }) => reading;

/* The store for the next release. A carried reading keeps the month it was
   really taken, or it would renew itself for ever. */
export function updateStore(store, entries, period) {
	const updates = entries.flatMap(({ slug, record, carried }) => {
		const fresh = PILLARS.filter((key) => !carried[key] && wasRead(record.pillars, key));
		if (!fresh.length) return [];
		const key = readingKey(slug, record.url);
		return [[key, { ...store[key], ...Object.fromEntries(fresh.map((p) => [p, { period, reading: publicReading(record.pillars[p]) }])) }]];
	});
	return { ...store, ...Object.fromEntries(updates) };
}
