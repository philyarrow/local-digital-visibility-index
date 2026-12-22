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

const notRead = (pillar) => NOT_READ.test(pillar?.error ?? '');

/* A bot check served with a 200. All three signs are needed: a few real
   homepages have no words and no viewport, but none of those says noindex.
   Raw collections from before homepageOnce made two requests, so where one was
   refused outright, the signs on the other are enough by themselves. */
export function isChallengePage(pillars, key) {
	const { technical, content } = pillars ?? {};
	const technicalSigns = technical?.hasViewportMeta === false && technical?.indexable === false;
	const contentSigns = content?.wordCount === 0;
	if (key === 'technical') return technicalSigns && (contentSigns || notRead(content));
	return contentSigns && (technicalSigns || notRead(technical));
}

const wasRead = (pillars, key) => Boolean(pillars?.[key]) && !pillars[key].error && !pillars[key].stub && !isChallengePage(pillars, key);

/* A reading beats a failure, whichever attempt got it. The second attempt wins
   when both reached the site, so it is the later one that is published. */
export function chooseReadings(first, second) {
	return Object.fromEntries(PILLARS.map((key) => (
		[key, wasRead(first, key) && !wasRead(second, key) ? first[key] : second[key]]
	)));
}

const needsLastReading = (pillars, key) => isChallengePage(pillars, key) || notRead(pillars?.[key]);

/* The one figure in a reading that counts from the day it was taken. */
function aged({ takenOn, reading }, today) {
	if (typeof reading.contentFreshnessDays !== 'number') return reading;
	const days = Math.round((Date.parse(today) - Date.parse(takenOn)) / 86400000);
	return { ...reading, contentFreshnessDays: reading.contentFreshnessDays + days };
}

/* score.mjs reads both of these as unmeasured, and leaves the pillar out. */
const unmeasured = (key, error) => (key === 'technical' ? { stub: true, error } : { error });

export function applyLastReadings(record, stored, period, today) {
	const due = PILLARS.filter((key) => stored?.[key] && needsLastReading(record.pillars, key));
	if (!due.length) return { record, carried: {}, reused: [] };

	const usable = due.filter((key) => monthsBetween(stored[key].period, period) <= MAX_CARRY_MONTHS);
	const replaced = Object.fromEntries(due.map((key) => [key, usable.includes(key)
		? aged(stored[key], today)
		: unmeasured(key, record.pillars[key].error ?? 'homepage was a bot check')]));
	return {
		record: {
			...record,
			pillars: { ...record.pillars, ...replaced },
			errors: (record.errors ?? []).filter((e) => !usable.some((key) => e.startsWith(`${key}: `))),
		},
		/* A release that stopped halfway can leave this month's own readings in
		   the store. Using one is right; dating it to an earlier month is not. */
		carried: Object.fromEntries(usable.filter((key) => stored[key].period !== period).map((key) => [key, stored[key].period])),
		reused: usable,
	};
}

/* The store is committed to a public repo. These two are collected for a future
   check and published nowhere, so they stay out of it. */
const publicReading = ({ sitePhone, sitePostcode, ...reading }) => reading;

/* `original` is the record before applyLastReadings, because replacing one half of
   a bot check hides the signs on the other.

   The store for the next release. A carried reading keeps the month it was
   really taken, or it would renew itself for ever. */
export function updateStore(store, entries, period, today) {
	const updates = entries.flatMap(({ slug, record, original = record, reused = [] }) => {
		const fresh = PILLARS.filter((key) => !reused.includes(key) && wasRead(original.pillars, key));
		if (!fresh.length) return [];
		const key = readingKey(slug, record.url);
		return [[key, { ...store[key], ...Object.fromEntries(fresh.map((p) => [p, { period, takenOn: today, reading: publicReading(record.pillars[p]) }])) }]];
	});
	return { ...store, ...Object.fromEntries(updates) };
}
