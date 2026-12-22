#!/usr/bin/env node
/* Publish the month's measurement, unattended.
 *
 * One workflow collects and pays. This runs afterwards in another
 * (.github/workflows/publish-release.yml), and spends nothing: it restores the
 * raw collection from the first workflow's artifacts, re-reads Technical and
 * Content, falls back to a firm's last good reading where its site refuses us
 * (lib/readings.mjs), scores, generates, checks, then commits and pushes.
 * Pushing the site repo's main is what deploys.
 *
 * It works ONLY in clones inside PUBLISHER_HOME, because it resets them hard.
 * assertOwnClones refuses to run anywhere else.
 *
 *   node publish-month.mjs                 # what the workflow runs daily
 *   node publish-month.mjs --dry-run       # everything except commit and push
 *   node publish-month.mjs --period 2026-11
 *   node publish-month.mjs --clear-hold    # try again, with every check still on
 *   node publish-month.mjs --accept-holds  # a person has read the holds; publish
 *
 * Anything found wrong becomes a hold: nothing is published, the measurement is
 * kept, and an issue on the private site repo emails Phil. The open issue IS the
 * hold: a runner keeps no files between days, so a daily run looks for it and
 * neither repeats the work nor the email. --clear-hold closes it.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, renameSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { loadManualIds } from './lib/identity.mjs';
import { applyLastReadings, normaliseUrl, readingKey, updateStore } from './lib/readings.mjs';
import {
	SCORING_FILES, carryForwardPaid, changelogEntry, findHolds, hasReleaseEntry,
	insertChangelogEntry, isPeriod, latestPriorSnapshot, releaseLabel, summariseRelease,
} from './lib/release.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const PIPELINE_REPO = resolve(HERE, '..');
const PIPELINE_SLUG = 'philyarrow/local-digital-visibility-index';
const SITE_SLUG = 'philyarrow/hub.philyarrow';
const LIVE_CHANGELOG = 'https://hub.pyc.agency/indices/changelog/';
const WORKFLOW = 'interim-measurement.yml';
/* main in normal use. Set only to rehearse a branch with --dry-run. */
const BRANCH = process.env.PUBLISHER_BRANCH ?? 'main';

const BUILD_IMAGE = 'node:22-bookworm';
const RECHECK_CONCURRENCY = 6;
const ALERT_IF_NOT_READY_AFTER_DAY = 5;
const LIVE_POLL_ATTEMPTS = 30;
const LIVE_POLL_MS = 60_000;

const argv = process.argv.slice(2);
const DRY_RUN = argv.includes('--dry-run');
const ACCEPT_HOLDS = argv.includes('--accept-holds');
const CLEAR_HOLD = argv.includes('--clear-hold');
const periodAt = argv.indexOf('--period');
const today = new Date().toISOString().slice(0, 10);
const PERIOD = periodAt === -1 ? today.slice(0, 7) : argv[periodAt + 1];

const PUBLISHER_HOME = process.env.PUBLISHER_HOME;
const SITE_REPO = PUBLISHER_HOME ? join(PUBLISHER_HOME, 'site') : null;
const DATA_DIR = join(HERE, 'data');
const SNAPSHOTS = join(PIPELINE_REPO, 'data');
/* Each firm's last good Technical and Content readings. Committed with the receipt. */
const READINGS_FILE = join(HERE, 'last-readings.json');

/* Nothing here should be able to spend money, whatever the shell has exported. */
const CHILD_ENV = Object.fromEntries(Object.entries(process.env)
	.filter(([k]) => !['DATAFORSEO_AUTH', 'PAGESPEED_API_KEY', 'COMPANIES_HOUSE_KEY', 'GH_TOKEN', 'SITE_GH_TOKEN'].includes(k)));

/* Only gh gets a token, and only the one for the repo it is asked about. With
   neither set, gh uses the login of whoever runs this. */
const PIPELINE_GH = { GH_TOKEN: process.env.GH_TOKEN };
const SITE_GH = { GH_TOKEN: process.env.SITE_GH_TOKEN ?? process.env.GH_TOKEN };

const log = (msg) => console.log(`[${new Date().toISOString()}] ${msg}`);

function sh(cmd, args, { cwd = HERE, allowFail = false, capture = true, env = {} } = {}) {
	const res = spawnSync(cmd, args, { cwd, env: { ...CHILD_ENV, ...env }, encoding: 'utf8', stdio: capture ? 'pipe' : 'inherit', maxBuffer: 1 << 28 });
	if (res.status !== 0 && !allowFail) {
		throw new Error(`${cmd} ${args.join(' ')} failed (exit ${res.status}): ${String(res.stderr ?? '').slice(-800)}`);
	}
	return allowFail ? { ok: res.status === 0, out: String(res.stdout ?? '').trim() } : String(res.stdout ?? '').trim();
}

function assertOwnClones() {
	if (!PUBLISHER_HOME) throw new Error('PUBLISHER_HOME is not set. This resets git clones hard, so it only runs in the ones publisher/install.sh made.');
	const own = realpathSync(PUBLISHER_HOME) + sep;
	if (!realpathSync(PIPELINE_REPO).startsWith(own)) throw new Error(`Refusing to run from ${PIPELINE_REPO}: not inside ${own}`);
	if (!existsSync(join(SITE_REPO, '.git'))) throw new Error(`No site clone at ${SITE_REPO}.`);
}

const HOLD_TITLE = `Index release held: ${releaseLabel(PERIOD)}`;
const LATE_TITLE = `Index release late: ${releaseLabel(PERIOD)}`;

/* Issue urls with exactly this title. Listed rather than searched: GitHub's
   search index lags, and a missed hold would publish what a check stopped. */
function issuesTitled(title, state) {
	const issues = JSON.parse(sh('gh', ['issue', 'list', '-R', SITE_SLUG, '--state', state, '--limit', '200', '--json', 'title,url'], { env: SITE_GH }));
	return issues.filter((i) => i.title === title).map((i) => i.url);
}

function clearHold() {
	for (const url of issuesTitled(HOLD_TITLE, 'open')) {
		if (DRY_RUN) log(`DRY RUN, would close ${url}`);
		else sh('gh', ['issue', 'close', url, '-R', SITE_SLUG], { env: SITE_GH });
	}
}

function alert(title, body, { close = false } = {}) {
	if (DRY_RUN) {
		log(`DRY RUN, would raise: ${title}\n${body}`);
		return;
	}
	const url = sh('gh', ['issue', 'create', '-R', SITE_SLUG, '--title', title, '--body', body], { env: SITE_GH });
	if (close) sh('gh', ['issue', 'close', url, '-R', SITE_SLUG], { allowFail: true, env: SITE_GH });
	log(`Raised ${url}`);
}

function hold(reasons, { canAccept = true } = {}) {
	const list = reasons.map((r) => `- ${r}`).join('\n');
	if (issuesTitled(HOLD_TITLE, 'open').length) return log(`Still held:\n${list}`);
	return alert(HOLD_TITLE, `Nothing was published, and the site still shows the previous release. The measurement is kept.\n\n${list}\n\nNothing more happens while this issue is open. Go to https://github.com/${PIPELINE_SLUG}/actions/workflows/publish-release.yml, choose Run workflow, set the period to ${PERIOD}, and pick:\n\n- **clear-hold** once the cause is fixed. Every check runs again.${canAccept ? '\n- **accept-holds** to publish anyway. The changelog states any scoring change.' : ''}`);
}

function freshClones() {
	for (const repo of [PIPELINE_REPO, SITE_REPO]) {
		sh('git', ['fetch', '--quiet', '--tags', '--force', 'origin'], { cwd: repo });
		sh('git', ['checkout', '--quiet', '-f', BRANCH], { cwd: repo });
		sh('git', ['reset', '--quiet', '--hard', `origin/${BRANCH}`], { cwd: repo });
		sh('git', ['clean', '-fdq', '-e', 'node_modules', '-e', 'pipeline/data'], { cwd: repo });
	}
}

function publishedSlugs() {
	const cfg = JSON.parse(readFileSync(join(HERE, 'config', 'indices.json'), 'utf8'));
	return Object.keys(cfg).filter((k) => !k.startsWith('_') && cfg[k]?.publish === true);
}

const changelogPath = () => join(SITE_REPO, 'new', 'src', 'content', 'docs', 'indices', 'changelog.md');

function alreadyPublished() {
	return hasReleaseEntry(readFileSync(changelogPath(), 'utf8'), PERIOD);
}

function findRun() {
	const runs = JSON.parse(sh('gh', ['run', 'list', '-R', PIPELINE_SLUG, '--workflow', WORKFLOW, '--limit', '20',
		'--json', 'databaseId,status,conclusion,createdAt,event'], { env: PIPELINE_GH }));
	return runs.find((r) => r.createdAt.startsWith(PERIOD) && r.event === 'schedule') ?? runs.find((r) => r.createdAt.startsWith(PERIOD)) ?? null;
}

function restoreRawData(runId, slugs) {
	const incoming = join(HERE, '.incoming');
	rmSync(incoming, { recursive: true, force: true });
	rmSync(DATA_DIR, { recursive: true, force: true });
	mkdirSync(incoming, { recursive: true });
	mkdirSync(DATA_DIR, { recursive: true });
	sh('gh', ['run', 'download', String(runId), '-R', PIPELINE_SLUG, '-D', incoming], { env: PIPELINE_GH });

	const missing = [];
	for (const slug of slugs) {
		const from = join(incoming, `raw-${slug}-${runId}`);
		if (existsSync(from)) renameSync(from, join(DATA_DIR, slug));
		else missing.push(slug);
	}
	rmSync(incoming, { recursive: true, force: true });
	return missing;
}

function priorSnapshot(slug) {
	const dir = join(SNAPSHOTS, slug);
	const file = existsSync(dir) ? latestPriorSnapshot(readdirSync(dir), { period: PERIOD }) : null;
	return file ? JSON.parse(readFileSync(join(dir, file), 'utf8')) : null;
}

const businessRecords = (slug) => readdirSync(join(DATA_DIR, slug))
	.filter((f) => f.endsWith('.json') && !f.startsWith('_'))
	.map((f) => ({ path: join(DATA_DIR, slug, f), record: JSON.parse(readFileSync(join(DATA_DIR, slug, f), 'utf8')) }));

function carryPaidEnrichment(slugs) {
	let carried = 0;
	for (const slug of slugs) {
		const prior = priorSnapshot(slug);
		if (!prior) continue;
		const label = prior.releaseLabel ?? prior.quarter;
		const byUrl = new Map(prior.businesses.map((b) => [normaliseUrl(b.url), b]));
		for (const { path, record } of businessRecords(slug)) {
			const next = carryForwardPaid(record, byUrl.get(normaliseUrl(record.url)), label);
			if (next === record) continue;
			writeFileSync(path, JSON.stringify(next, null, 2) + '\n');
			carried += 1;
		}
	}
	log(`Carried paid enrichment forward for ${carried} businesses`);
}

/* Returns how many businesses are scored on an earlier month's reading. */
function useLastReadings(slugs) {
	const store = JSON.parse(readFileSync(READINGS_FILE, 'utf8'));
	const entries = slugs.flatMap((slug) => businessRecords(slug).map(({ path, record }) => {
		const out = applyLastReadings(record, store[readingKey(slug, record.url)], PERIOD, today);
		if (out.record !== record) writeFileSync(path, JSON.stringify(out.record, null, 2) + '\n');
		return { slug, original: record, ...out };
	}));
	const carried = entries.filter((e) => Object.keys(e.carried).length);
	for (const slug of slugs) {
		const byUrl = Object.fromEntries(carried.filter((e) => e.slug === slug).map((e) => [e.record.url, e.carried]));
		writeFileSync(join(DATA_DIR, slug, '_carried.json'), JSON.stringify(byUrl, null, 2) + '\n');
	}
	writeFileSync(READINGS_FILE, JSON.stringify(updateStore(store, entries, PERIOD, today), null, 1) + '\n');
	log(`${carried.length} businesses keep an earlier reading`);
	return carried.length;
}

const receiptTagExists = () => sh('git', ['ls-remote', '--tags', 'origin', `refs/tags/${PERIOD}`], { cwd: PIPELINE_REPO }) !== '';

function scoringChangesSinceLastRelease() {
	const tags = sh('git', ['tag', '--list'], { cwd: PIPELINE_REPO }).split('\n').filter(Boolean);
	const last = latestPriorSnapshot(tags.map((t) => `${t}.json`), { period: PERIOD })?.replace(/\.json$/, '');
	if (!last) return ['no earlier release tag to compare against'];
	const changed = sh('git', ['diff', '--name-only', last, 'HEAD', '--', ...SCORING_FILES], { cwd: PIPELINE_REPO });
	return changed ? changed.split('\n') : [];
}

function staleScorecards(slugs) {
	const docs = join(SITE_REPO, 'new', 'src', 'content', 'docs', 'indices');
	return slugs.flatMap((slug) => {
		const ranked = JSON.parse(readFileSync(join(DATA_DIR, slug, '_ranked.json'), 'utf8'));
		const current = new Set(ranked.businesses.map((b) => b.slug));
		if (!existsSync(join(docs, slug))) return [];
		return readdirSync(join(docs, slug))
			.filter((f) => f.endsWith('.md') && f !== 'index.md')
			.map((f) => f.replace(/\.md$/, ''))
			.filter((s) => !current.has(s))
			.map((s) => `${slug}/${s}`);
	});
}

function technicalErrors(slug) {
	return Object.fromEntries(businessRecords(slug)
		.filter(({ record }) => record.pillars?.technical?.error)
		.map(({ record }) => [record.url, record.pillars.technical.error]));
}

function loadPairs(slugs) {
	const snapshot = (slug) => JSON.parse(readFileSync(join(SNAPSHOTS, slug, `${PERIOD}.json`), 'utf8'));
	return slugs
		.filter((slug) => existsSync(join(SNAPSHOTS, slug, `${PERIOD}.json`)) && priorSnapshot(slug))
		.map((slug) => {
			const current = snapshot(slug);
			const words = slug.replace(/-/g, ' ');
			const title = words[0].toUpperCase() + words.slice(1);
			return { slug, title, prior: priorSnapshot(slug), current, technicalErrors: technicalErrors(slug) };
		});
}

function measurementDates(pairs) {
	const dates = pairs.flatMap((p) => businessDates(p.slug));
	const sorted = [...new Set(dates)].sort();
	return { collectedFrom: sorted[0], collectedTo: sorted.at(-1) };
}

function businessDates(slug) {
	return businessRecords(slug).map(({ record }) => record.collectedAt?.slice(0, 10)).filter(Boolean);
}

function generateAll() {
	sh('./regenerate-all.sh', [SITE_REPO, '--release', PERIOD], { capture: false });
}

/* The build runs the site's npm dependencies, and on a runner this process and
   both clones hold tokens that can write to the live site. So there it happens
   in a container that sees a copy of the files, and no token, clone or process
   of ours. The cards it draws are the only thing taken back,
   and the font is for them: Liberation Sans stands in for Arial. */
function buildSite() {
	if (process.env.PUBLISHER_BUILD !== 'container') {
		const siteNew = join(SITE_REPO, 'new');
		sh('npm', ['ci', '--no-audit', '--no-fund'], { cwd: siteNew });
		return sh('npm', ['run', 'build'], { cwd: siteNew, allowFail: true });
	}
	const copy = join(PUBLISHER_HOME, 'build-copy');
	sh('rsync', ['-a', '--delete', '--exclude', '.git', '--exclude', 'node_modules', `${SITE_REPO}/`, `${copy}/`]);
	/* Setup and build run in one container but fail differently: a registry that is
	   down throws and is retried tomorrow, and only a site that does not build is a
	   hold for a person. */
	/* In a container "localhost" is both ::1 and 127.0.0.1. Astro's prerender server
	   listened on one and was called on the other, so every build failed. */
	const container = sh('docker', ['run', '--detach', '--rm', '-e', 'NODE_OPTIONS=--dns-result-order=ipv4first', '-v', `${copy}:/site`, '-w', '/site/new', BUILD_IMAGE, 'sleep', '3600']);
	const inside = (script, opts) => sh('docker', ['exec', container, 'sh', '-c', script], opts);
	inside('apt-get update -qq && apt-get install -qq -y fonts-liberation && npm ci --no-audit --no-fund');
	const build = inside('npm run build 2>&1', { allowFail: true });
	sh('docker', ['kill', container], { allowFail: true });
	if (build.ok) sh('rsync', ['-r', '--no-links', '--include', '*/', '--include', '*.png', '--exclude', '*', `${copy}/new/public/og/`, `${SITE_REPO}/new/public/og/`]);
	return build;
}

function checkSite() {
	const bridges = sh('node', ['generate.mjs', '--check-bridges', '--site-root', SITE_REPO], { allowFail: true });
	if (!bridges.ok) return [`Bridge links no longer resolve: ${bridges.out.slice(-400)}`];
	const build = buildSite();
	if (build.ok) return [];
	log(`The site does not build. Full output:\n${build.out}`);
	return [`The site does not build. The run's log has the full output, which ends: ${build.out.slice(-400)}`];
}

function commitReceipt() {
	sh('git', ['add', 'data', 'pipeline/last-readings.json'], { cwd: PIPELINE_REPO });
	const staged = sh('git', ['diff', '--cached', '--name-only'], { cwd: PIPELINE_REPO }).split('\n').filter(Boolean);
	const expected = new RegExp(`^(data/[^/]+/${PERIOD}\\.(json|csv)|pipeline/last-readings\\.json)$`);
	const strays = staged.filter((f) => !expected.test(f));
	if (strays.length) throw new Error(`A release may only add its own snapshots and readings. Also changed: ${strays.slice(0, 5).join(', ')}`);
	if (staged.length) {
		sh('git', ['commit', '--quiet', '-m', `Release ${PERIOD}: published snapshot`, '-m',
			`The figures on the site for ${releaseLabel(PERIOD)}, including Technical and Content & trust as re-read on ${today}. Automated.`], { cwd: PIPELINE_REPO });
	}
	/* Forced locally only: main() has checked the tag is not on the remote, and a
	   local one can be left behind by a push that failed. */
	sh('git', ['tag', '-f', PERIOD], { cwd: PIPELINE_REPO });
	/* Merged after tagging, never rebased: the tag must stay on the code that
	   scored this release, or next month's check would miss a scoring change
	   pushed while this was running. */
	sh('git', ['pull', '--quiet', '--no-rebase', '--no-edit', 'origin', 'main'], { cwd: PIPELINE_REPO });
	sh('git', ['push', '--quiet', '--atomic', 'origin', 'main', `refs/tags/${PERIOD}`], { cwd: PIPELINE_REPO });
}

function commitSite(summary) {
	sh('git', ['add', 'new/src/content/docs/indices', 'new/public/data', 'new/public/og'], { cwd: SITE_REPO });
	sh('git', ['commit', '--quiet', '-m', `${releaseLabel(PERIOD)}: every index re-measured`, '-m',
		`${summary.changed} of ${summary.firms} scores changed since ${summary.priorLabel}. Automated release; the receipt is tag ${PERIOD} in the pipeline repo.`], { cwd: SITE_REPO });
	/* Someone may have pushed to the site during the half hour this takes. */
	sh('git', ['pull', '--quiet', '--rebase', 'origin', 'main'], { cwd: SITE_REPO });
	sh('git', ['push', '--quiet', 'origin', 'main'], { cwd: SITE_REPO });
}

async function waitUntilLive() {
	const label = releaseLabel(PERIOD);
	for (let attempt = 0; attempt < LIVE_POLL_ATTEMPTS; attempt += 1) {
		await new Promise((r) => setTimeout(r, LIVE_POLL_MS));
		const res = await fetch(`${LIVE_CHANGELOG}?release=${PERIOD}`).catch(() => null);
		if (res?.ok && (await res.text()).includes(`${label}: `)) return true;
	}
	return false;
}

/* Returns false once a hold has been raised. Prepares everything and publishes nothing. */
function prepare(run, slugs, manualIds) {
	const missing = restoreRawData(run.databaseId, slugs);
	if (missing.length) {
		hold([`The collection left no raw data for: ${missing.join(', ')}`]);
		return null;
	}
	carryPaidEnrichment(slugs);
	log('Re-reading Technical and Content for every business');
	sh('node', ['backfill-technical.mjs', '--all', '--concurrency', String(RECHECK_CONCURRENCY)], { capture: false });
	const carriedFirms = useLastReadings(slugs);
	generateAll();

	const pairs = loadPairs(slugs);
	const summary = summariseRelease(pairs, { manualIds });
	const dates = measurementDates(pairs);
	const scoringChanges = scoringChangesSinceLastRelease();
	const holds = findHolds(summary, {
		expectedSlugs: slugs,
		period: PERIOD,
		measuredPeriod: dates.collectedTo?.slice(0, 7) ?? 'nothing',
		scoringChanges,
		staleScorecards: staleScorecards(slugs),
	});
	return { summary, dates, holds, scoringChanges, carriedFirms, expectedCount: slugs.length };
}

function writeChangelog({ summary, dates, scoringChanges, carriedFirms, expectedCount }) {
	const entry = changelogEntry(summary, { period: PERIOD, publishedOn: today, recheckedOn: today, scoringChanges, carriedFirms, expectedCount, ...dates });
	writeFileSync(changelogPath(), insertChangelogEntry(readFileSync(changelogPath(), 'utf8'), entry, today));
	return entry;
}

/* The measurement is not ready. Normal for the first days of a month, and worth
   one email after that. */
function notReady(reason) {
	const day = Number(today.slice(8, 10));
	if (day > ALERT_IF_NOT_READY_AFTER_DAY && !issuesTitled(LATE_TITLE, 'all').length) {
		alert(LATE_TITLE, `${reason}\n\nGitHub disables scheduled workflows on inactive repositories, so check the Actions tab of ${PIPELINE_SLUG} first.`);
	}
	log(reason);
}

async function main() {
	if (!isPeriod(PERIOD)) throw new Error(`--period must look like 2026-11, got '${PERIOD}'`);
	assertOwnClones();
	freshClones();
	/* A dry run may rehearse a month that is already out. */
	if (!DRY_RUN && alreadyPublished()) return log(`${PERIOD} is already published`);
	if (CLEAR_HOLD) clearHold();
	else if (!DRY_RUN && !ACCEPT_HOLDS && issuesTitled(HOLD_TITLE, 'open').length) return log(`${PERIOD} is held. See the issue, or run with --clear-hold or --accept-holds`);
	/* A public receipt with no matching page means an earlier run stopped halfway.
	   A re-read now would give different numbers, so a person decides. */
	if (!DRY_RUN && receiptTagExists()) return hold([`Tag ${PERIOD} is already on the pipeline repo, but the site has no ${releaseLabel(PERIOD)} release. An earlier run stopped between the two pushes. Check the tag, delete it if the receipt is wrong, then use clear-hold.`], { canAccept: false });

	const run = findRun();
	if (!run) return notReady(`No measurement run for ${releaseLabel(PERIOD)} yet`);
	if (run.status !== 'completed') return notReady(`Measurement run ${run.databaseId} is still ${run.status}`);
	if (run.conclusion !== 'success' && !ACCEPT_HOLDS) return hold([`The measurement run ${run.databaseId} finished as ${run.conclusion}`]);

	const slugs = publishedSlugs();
	const prepared = prepare(run, slugs, await loadManualIds());
	if (!prepared) return undefined;
	log(`Summary: ${JSON.stringify({ ...prepared.summary, medians: undefined, pillars: prepared.summary.pillars })}`);
	writeChangelog(prepared);

	const holds = [...prepared.holds, ...checkSite()];
	if (holds.length && !ACCEPT_HOLDS) return hold(holds);
	if (holds.length) log(`Publishing past holds a person accepted:\n${holds.join('\n')}`);

	if (DRY_RUN) return log(`DRY RUN complete. Nothing committed. Site clone left at ${SITE_REPO} for inspection.`);

	commitReceipt();
	commitSite(prepared.summary);
	clearHold();
	log('Pushed. Waiting for the deploy');

	const live = await waitUntilLive();
	if (!live) return alert(`Index release pushed but not live: ${releaseLabel(PERIOD)}`, `Pushed to ${SITE_SLUG}, but ${LIVE_CHANGELOG} did not show it within ${LIVE_POLL_ATTEMPTS} minutes. Check Workers Builds in Cloudflare.`);

	const s = prepared.summary;
	return alert(`Index published: ${releaseLabel(PERIOD)}`, `${s.changed} of ${s.firms} scores changed since ${s.priorLabel}: ${s.higher} higher, ${s.lower} lower. ${s.newFirstPlaces.length} new first places. ${s.newTechnicalZeros.length} firms newly at 0 on Technical.\n\n${LIVE_CHANGELOG}`, { close: true });
}

main().catch((e) => {
	console.error(e);
	/* A crash is not a verdict on the data, so it is not a hold: the next daily
	   run tries again. One alert per day at most, as the schedule is daily. */
	try { if (PUBLISHER_HOME) alert(`Index release failed: ${PERIOD}`, `The publisher crashed, so nothing further was published. It tries again on the next daily run, until the 28th, unless a hold issue for this month is open. If one is, run it by hand.\n\n\`\`\`\n${String(e.message ?? e).slice(0, 1500)}\n\`\`\``); } catch (alertError) { console.error(alertError); }
	process.exit(1);
});
