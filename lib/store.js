// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
//
// Shared cache. When many people open the dashboard at once, Netlify starts many copies
// of each function, and each copy would otherwise read every Airtable table for itself.
// Airtable allows 5 requests a second per base, and its Free plan only 1,000 a month for the
// whole workspace. So the tables are read as rarely as possible (see TIERS), kept in Netlify
// Blobs, and every copy serves that one snapshot:
//
//   1. this copy's memory, if it was compared with the shared snapshot in the last few seconds
//   2. the shared snapshot in Netlify Blobs
//   3. Airtable, by whichever copy wins a short lock; the others keep serving the
//      previous snapshot meanwhile
//
// If Netlify Blobs is unavailable (local development, an outage), everything still works
// from memory and Airtable, just without the sharing.
const { airtable, digest, isPreview } = require('./util');
const { shape, EPORTFOLIO, LESSONS, QUIZ, QUIZ_RESULTS } = require('./schema');

let blobs = null;
try { blobs = require('@netlify/blobs'); } catch { /* not installed: memory only */ }
let injected = null; // tests put a fake store here
let warned = false;

function stores(event) {
  if (injected) return [injected];
  if (!blobs) return [];
  try { blobs.connectLambda(event); } catch { /* environment variables may already be set */ }
  const out = [];
  // Strong consistency so a fresh snapshot is seen everywhere at once; plain store as a fallback.
  for (const consistency of ['strong', 'eventual']) {
    try { out.push(blobs.getStore({ name: 'secip-cache', consistency })); } catch { /* try the next one */ }
  }
  return out;
}

// Runs one storage operation. Never throws: { ok: false } means "carry on without the shared store".
async function blobOp(event, fn) {
  let err = new Error('Netlify Blobs is not available');
  for (const store of stores(event)) {
    try { return { ok: true, value: await fn(store) }; } catch (e) { err = e; }
  }
  if (!warned && (blobs || injected)) { warned = true; console.error('Shared cache unavailable, using memory only:', err.message); }
  return { ok: false };
}

// BACKOFF_MS: after a failed refresh, how long everyone leaves Airtable alone while there is a
// previous copy to show. RETRY_MS is the same when there is nothing to show yet.
const LOCK_MS = 20 * 1000, RETRY_MS = 20 * 1000, BACKOFF_MS = 2 * 60 * 1000, WAIT_MS = 7 * 1000, RECHECK_MS = 5 * 1000;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const mem = new Map(), checkedAt = new Map(), failedAt = new Map(), loading = new Map();

// Only one copy of the function refreshes at a time. A lock older than LOCK_MS is taken over.
async function takeLock(event, key) {
  const name = `lock/${key}`;
  const r = await blobOp(event, async store => {
    const cur = await store.getWithMetadata(name, { type: 'text' });
    if (cur && Date.now() - Number(cur.data) < LOCK_MS) return false;
    const w = await store.set(name, String(Date.now()), cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
    return !w || w.modified !== false;
  });
  return r.ok ? r.value : true;
}

const setLock = (event, key, at) => blobOp(event, store => store.set(`lock/${key}`, String(at)));

// Previews keep their own copy, so code being tested there never writes into the live site's.
const keyFor = (event, key) => isPreview(event) ? `preview/${key}` : key;

// Returns { value, at, layer }. `load(previousValue)` fetches a new { value, ttl? }.
//   maxAge   how long a copy counts as current
//   staleAge how old a copy may be when nothing newer can be had
//   fresh, usable   replace those two age checks with a test of the copy itself
//   recheck  how long this copy's memory is trusted before looking at the shared copy again
//   insist   the caller needs a current copy, so wait for a refresh already under way
async function shared(event, key, { maxAge, staleAge, load, fresh, usable: canUse, recheck = RECHECK_MS, insist = false }) {
  key = keyFor(event, key);
  let copy = mem.get(key);
  const good = () => copy && (fresh ? fresh(copy) : Date.now() - copy.at < (copy.ttl || maxAge));
  const usable = () => copy && (canUse ? canUse(copy) : Date.now() - copy.at < staleAge);
  const give = layer => ({ value: copy.value, at: copy.at, layer });
  if (good() && Date.now() - (checkedAt.get(key) || 0) < recheck) return give('memory');

  const read = async () => {
    const r = await blobOp(event, store => store.get(key, { type: 'json' }));
    if (r.ok) checkedAt.set(key, Date.now());
    if (r.ok && r.value && (!copy || r.value.at >= copy.at)) { copy = r.value; mem.set(key, copy); }
    return r.ok;
  };
  const sharedStore = await read();
  if (good()) return give(sharedStore ? 'shared' : 'memory');

  // After a failed refresh, leave Airtable alone for a little while.
  if (Date.now() - (failedAt.get(key) || 0) < (usable() ? BACKOFF_MS : RETRY_MS)) {
    if (usable()) return give('stale');
    throw new Error(`${key}: Airtable is unavailable, trying again shortly`);
  }

  if (sharedStore) {
    if (!(await takeLock(event, key))) {
      // Another copy is refreshing. Serve what we have. With nothing usable (the very first
      // load), wait for that copy to finish rather than piling more reads onto Airtable;
      // if it still isn't there, ask the page to try again in a moment.
      if (usable() && !insist) return give('stale');
      const start = Date.now();
      while (Date.now() - start < WAIT_MS) { await sleep(500); await read(); if (good()) return give('shared'); }
      if (usable()) return give('stale');
      if (!(await takeLock(event, key))) throw Object.assign(new Error(`${key}: still loading`), { busy: true });
    }
    // Someone may have finished a refresh between our read and our lock.
    await read();
    if (good()) { await setLock(event, key, 0); return give('shared'); }
  }

  if (!loading.has(key)) {
    loading.set(key, (async () => {
      try {
        const { value, ttl } = await load(copy && copy.value);
        copy = { at: Date.now(), ttl, value };
        mem.set(key, copy); checkedAt.set(key, Date.now()); failedAt.delete(key);
        await blobOp(event, store => store.setJSON(key, copy));
        await setLock(event, key, 0);
        return give('airtable');
      } catch (err) {
        failedAt.set(key, Date.now());
        if (usable()) {
          console.error(`Serving the previous copy of ${key}:`, err.message);
          // A lock dated in the future keeps every other copy off Airtable for BACKOFF_MS too.
          await setLock(event, key, Date.now() + BACKOFF_MS - LOCK_MS);
          return give('stale');
        }
        throw err;
      } finally { loading.delete(key); }
    })());
  }
  return loading.get(key);
}

// Stores a value someone already has in hand, so the next reader does not fetch it again.
async function seed(event, key, value) {
  key = keyFor(event, key);
  const copy = { at: Date.now(), value };
  mem.set(key, copy); checkedAt.set(key, Date.now());
  await blobOp(event, store => store.setJSON(key, copy));
}

// Every table the dashboards read, in three tiers. Each page of 100 records in each table is one
// Airtable call, and calls are what Airtable's monthly limit counts, so a table belongs in the
// slowest tier that is good enough. Nothing is read unless someone visits, and a visit reads only
// the tiers it needs that are out of date. Committee members can read everything at once
// with "Refresh from Airtable" (netlify/functions/refresh.js).
//   tables  what to read; an optional table that a base does not have (Airtable answers 403
//           or 404) is skipped, any other error fails the load
//   keep    what shape() makes of those tables
const optional = { optional: true };
const MIN = 60 * 1000;
const TIERS = {
  // Changes during the programme: the agenda, links, updates, and what students have handed in
  live: {
    maxAge: 10 * MIN, keep: ['Agenda', 'Important Links', 'Updates', 'SC Tasks', 'Submissions'],
    tables: [
      ['Agenda'], ['Important Links'], ['Updates'], ['SC Tasks'],
      [EPORTFOLIO, optional], ['Open House Submission', optional], ['Learning Reflection', optional],
      ['Self Evaluation - Week 1', optional], ['Self Evaluation - Week 2', optional], [QUIZ_RESULTS, optional],
    ],
  },
  // Who may sign in, with teams and attendance. An unknown email also refreshes this (see withPerson).
  people: {
    maxAge: 60 * MIN, keep: ['Students', 'Steering Committee'],
    tables: [['Students'], ['Steering Committee'], ['Team Survey', optional]],
  },
  // Rarely changes. An hour also keeps logo and photo links working: Airtable's last about two.
  content: {
    maxAge: 60 * MIN, keep: ['Mentors', 'Partners', 'Universities', 'University partner requirements', 'Assessments', 'Lessons', 'Quiz'],
    tables: [
      ['Mentors'], ['Partners'], ['Universities'], ['University partner requirements', optional],
      ['Assessment Overview', optional], [LESSONS, optional], [QUIZ, optional],
    ],
  },
};
const ALL = Object.keys(TIERS);
// If Airtable cannot be reached (or its monthly limit is used up), the last copy is served for up
// to a week. Pictures stop loading after about two hours, but the dashboard keeps working.
const STALE_MS = 7 * 24 * 60 * MIN;

const missing = err => / returned (403|404)$/.test(err.message);
// Reads the given tiers in groups of five with a pause between groups, to stay inside Airtable's
// rate limit. No server-side sorting: field names differ between bases and Airtable rejects a sort
// on a field that does not exist, so lib/schema.js sorts instead.
async function loadTiers(names) {
  const list = names.flatMap(n => TIERS[n].tables), raw = {};
  for (let i = 0; i < list.length; i += 5) {
    if (i) await sleep(1100);
    const group = list.slice(i, i + 5);
    const got = await Promise.all(group.map(([table, o = {}]) =>
      o.optional ? airtable(table).catch(err => { if (missing(err)) return []; throw err; }) : airtable(table)));
    group.forEach(([table], j) => { raw[table] = got[j]; });
  }
  const T = shape(raw), at = Date.now();
  return Object.fromEntries(names.map(n => [n, { at, T: Object.fromEntries(TIERS[n].keep.map(k => [k, T[k]])) }]));
}

// The key includes the base, so switching AIRTABLE_BASE_ID never serves the old base's copy.
const snapshotKey = () => `tiers/${process.env.AIRTABLE_BASE_ID || 'base'}`;

// Returns { value: { table: records }, layer }.
//   only     the tiers this request needs (all of them by default)
//   since    also refresh those tiers if they were read before this time
//   recheck  0 to always look at the shared copy, so a change saved a moment ago shows
async function snapshot(event, { only = ALL, since = 0, recheck } = {}) {
  const current = (value, n) => !!(value && value[n]) && value[n].at >= Math.max(since, Date.now() - TIERS[n].maxAge);
  const snap = await shared(event, snapshotKey(), {
    recheck, insist: !!since,
    fresh: copy => only.every(n => current(copy.value, n)),
    usable: copy => only.every(n => copy.value[n] && Date.now() - copy.value[n].at < STALE_MS),
    load: async prev => ({ value: { ...prev, ...await loadTiers(only.filter(n => !current(prev, n))) } }),
  });
  // A refresh already under way in this copy may have been for other tiers: go round once more.
  if (!only.every(n => snap.value[n])) throw Object.assign(new Error('snapshot: still loading'), { busy: true });
  return { value: Object.assign({}, ...only.map(n => snap.value[n].T)), layer: snap.layer };
}

// Someone added to Airtable recently may not be in the snapshot yet, so before turning an unknown
// email away the people tables are read again, but at most once in ROSTER_MS for everybody
// together: otherwise every mistyped address (or a bot) would cost Airtable calls.
const ROSTER_MS = 10 * MIN;
async function withPerson(event, find, opts) {
  let snap = await snapshot(event, opts), who = find(snap.value);
  if (!who) {
    const people = await snapshot(event, { only: ['people'], since: Date.now() - ROSTER_MS });
    snap = { ...snap, value: { ...snap.value, ...people.value } };
    who = find(snap.value);
  }
  return { snap, who };
}

// Records a change this site just saved to Airtable in the shared snapshot as well, so it shows
// at once without reading Airtable again. `change` edits the tables of one tier in place.
async function patchSnapshot(event, tier, change) {
  const key = keyFor(event, snapshotKey());
  for (let attempt = 0; attempt < 4; attempt++) {
    const r = await blobOp(event, async store => {
      const cur = await store.getWithMetadata(key, { type: 'json' });
      if (!cur || !cur.data.value[tier]) return true;
      change(cur.data.value[tier].T);
      const w = await store.setJSON(key, cur.data, { onlyIfMatch: cur.etag });
      if (w && w.modified === false) return false;
      mem.set(key, cur.data); checkedAt.set(key, Date.now());
      return true;
    });
    if (r.ok && r.value) return;
    if (!r.ok) { const copy = mem.get(key); if (copy && copy.value[tier]) change(copy.value[tier].T); return; }
  }
}

// Sign-in links: at most LINK_MAX emails to one address per LINK_WINDOW. This caps emails,
// not devices: one link can be opened on a phone and a laptop. The address itself is not
// stored, only a fingerprint. Each request must win a conditional write, so a burst of
// requests cannot slip past the cap. If the store is unavailable, the email is allowed.
const LINK_MAX = 2, LINK_WINDOW = 30 * 60 * 1000;
async function allowLink(event, email) {
  const key = `links/${digest(email)}`;
  for (let attempt = 0; attempt < 3; attempt++) {
    const r = await blobOp(event, async store => {
      const cur = await store.getWithMetadata(key, { type: 'json' });
      const recent = (cur && Array.isArray(cur.data) ? cur.data : []).filter(t => Date.now() - t < LINK_WINDOW);
      if (recent.length >= LINK_MAX) return 'full';
      const w = await store.setJSON(key, [...recent, Date.now()], cur ? { onlyIfMatch: cur.etag } : { onlyIfNew: true });
      return !w || w.modified !== false ? 'ok' : 'retry';
    });
    if (!r.ok || r.value === 'ok') return true;
    if (r.value === 'full') return false;
  }
  return false; // kept losing to other requests for the same address: one of those sent the link
}

module.exports = { shared, seed, blobOp, snapshot, withPerson, patchSnapshot, allowLink, _useStore: s => { injected = s; warned = false; }, _forget: () => [mem, checkedAt, failedAt].forEach(m => m.clear()) };
