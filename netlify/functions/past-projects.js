// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
const { verify, readCookie, json } = require('../../lib/util');
const { shared, seed, blobOp } = require('../../lib/store');

// Past SECIP cohorts. Each base needs an "Open House Submission" table, and the
// AIRTABLE_TOKEN must have read access to the base. Override with PAST_BASES,
// e.g. "appXXXX:July 2025,appYYYY:Jan 2026".
const DEFAULT_BASES = [
  ['appzvTLfZ1yckRaK1', 'July 2026'], ['app8SU7rKoGrIiH9l', 'Jan 2026'],
  ['app5FQrFimArlEjQx', 'June 2025'], ['apppYdAtvxiSAGpc2', 'Jan 2025'],
  ['appLmzOE013gqQ0QG', 'July 2024'], ['appvnAcfxaC1ndVBK', 'Jan 2024'],
  ['appJIucNuST7nQcd5', 'July 2023'], ['appW45o4us5Vy46xG', 'Jan 2023'],
  ['appg6Yd2HTnBn78Jl', 'July 2022'], ['app3EmnsAeRAJRiQK', 'Jan 2022'],
  ['appdWjpKngSdLzij2', 'July 2021'], ['appYYgqHU41ORwoxP', 'Jan 2021'],
];
const bases = () => process.env.PAST_BASES
  ? process.env.PAST_BASES.split(',').map(x => x.trim().split(':')).filter(x => /^app\w{14}$/.test(x[0]))
  : DEFAULT_BASES;
const TABLES = ['Open House Submission', 'Open House Submissions', 'Open House'];

async function get(base, table, params = {}) {
  const url = new URL(`https://api.airtable.com/v0/${base}/${encodeURIComponent(table)}`);
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  let out = [], offset;
  do {
    if (offset) url.searchParams.set('offset', offset);
    const r = await fetch(url, { headers: { Authorization: `Bearer ${process.env.AIRTABLE_TOKEN}` } });
    if (!r.ok) { const e = new Error(`${base}/${table} ${r.status}`); e.status = r.status; throw e; }
    const j = await r.json();
    out = out.concat(j.records);
    offset = j.offset;
  } while (offset);
  return out;
}

// Column names differ between cohorts, so find columns by what they're called.
const pick = (keys, ...tests) => { for (const t of tests) { const k = keys.find(k => t.test(k)); if (k) return k; } return null; };
const isFiles = v => Array.isArray(v) && v.length && typeof v[0] === 'object' && v[0] && v[0].url;
const isLinks = v => Array.isArray(v) && v.length && typeof v[0] === 'string' && /^rec\w{14}$/.test(v[0]);
const text = v => Array.isArray(v) ? v.join(', ') : (v && typeof v === 'object' ? (v.name || '') : (v ?? ''));
const sdgNums = v => [...new Set((Array.isArray(v) ? v : [v]).flatMap(s => String(s || '').match(/\b(1[0-7]|[1-9])\b/g) || []).map(Number))];

// Airtable's own file links stop working after about two hours, so the page is given links to
// this function instead: ?b=<base>&a=<attachment id>, plus &t=1 for the thumbnail.
const fileUrl = (base, id, thumb) => `/api/past-projects?b=${base}&a=${id}${thumb ? '&t=1' : ''}`;
// { attachment id: current Airtable links } for everything attached in a base's submissions
const linksOf = recs => Object.fromEntries(recs.flatMap(r => Object.values(r.fields).filter(isFiles).flat())
  .filter(a => a.id).map(a => [a.id, { url: a.url, thumb: a.thumbnails?.large?.url || '' }]));

async function readBase(base) {
  for (const t of TABLES) {
    try { return await get(base, t); }
    catch (e) { if (e.status !== 404 && e.status !== 422) throw e; }
  }
  return [];
}

// Returns { projects, links }, or { failed: 'busy' | 'no access' }.
async function loadBase([base, cohort]) {
  let recs;
  try { recs = await readBase(base); }
  catch (e) {
    console.error('Past projects', cohort, e.message);
    return { failed: !e.status || e.status === 429 || e.status >= 500 ? 'busy' : 'no access' };
  }
  if (!recs.length) return { projects: [], links: {} };
  const keys = [...new Set(recs.flatMap(r => Object.keys(r.fields)))];
  const kName = pick(keys, /team name|project name|name of (your )?(team|project|solution|venture)|venture name|solution name/i, /^name$/i, /title/i);
  const kTeam = pick(keys, /^team( ?(number|no\.?|#))?$/i);
  const kProb = pick(keys, /problem/i, /how might we/i, /challenge/i);
  const kSol = pick(keys.filter(k => k !== kProb), /solution|idea|venture|what (did|have) you (build|create)/i);
  const kSdg = pick(keys, /sdg|sustainable development|goal/i);
  const kMem = pick(keys, /^name \(from .*(member|student|participant)/i, /member|student|participant|team mates?/i);
  const kDoc = pick(keys, /documentation|doc(s)? link|drive link|website/i);
  // Linked team members come back as record IDs: look their names up in Students.
  let names = {};
  if (kMem && recs.some(r => isLinks(r.fields[kMem]))) {
    try { (await get(base, 'Students')).forEach(s => { names[s.id] = s.fields.Name || s.fields['Full name'] || s.fields['Full Name'] || ''; }); } catch {}
  }
  const projects = recs.map(r => {
    const f = r.fields;
    const files = keys.filter(k => isFiles(f[k])).flatMap(k => f[k].map(a => ({ name: a.filename || 'File', url: fileUrl(base, a.id), type: a.type || '', thumb: a.thumbnails?.large?.url ? fileUrl(base, a.id, true) : '', col: k })));
    const deck = files.filter(a => /pitch|deck|present|slide|poster/i.test(a.name + ' ' + a.col) || /pdf|presentation|powerpoint/i.test(a.type));
    const docUrls = kDoc ? [...new Set(String(text(f[kDoc])).match(/https?:\/\/[^\s)\]>"']+/g) || [])].map(u => ({ name: 'Project documentation', url: u })) : [];
    const members = kMem ? (isLinks(f[kMem]) ? f[kMem].map(id => names[id]).filter(Boolean) : String(text(f[kMem])).split(/[,\n]/).map(s => s.trim()).filter(Boolean)) : [];
    return {
      id: `${base}:${r.id}`, cohort,
      name: text(kName && f[kName]) || text(kTeam && f[kTeam]) || 'Untitled project',
      team: text(kTeam && f[kTeam]), sdg: text(kSdg && f[kSdg]), sdgNums: sdgNums(kSdg && f[kSdg]),
      problem: text(kProb && f[kProb]), solution: text(kSol && f[kSol]), members,
      // Cards only need a thumbnail; the full files are linked from the project's own page.
      image: (img => img && (img.thumb || img.url))(files.find(a => /^image\//.test(a.type))) || (files.find(a => a.thumb) || {}).thumb || '',
      deck: deck.map(({ name, url }) => ({ name, url })),
      files: [...docUrls, ...files.filter(a => !deck.includes(a)).map(({ name, url }) => ({ name, url }))],
    };
  }).filter(p => p.problem || p.solution);
  return { projects, links: linksOf(recs) };
}

// Past cohorts are finished, so each one is read again only once a month. If Airtable was busy
// for a cohort, its last good copy is shown and it is tried again in 10 minutes; a base the
// token cannot open is tried again the next day.
const MINUTE = 60 * 1000, DAY = 24 * 60 * MINUTE, MONTH = 30 * DAY;
const RETRY = { busy: 10 * MINUTE, 'no access': DAY };

const loadAll = event => async prev => {
  const now = Date.now(), list = bases(), byBase = {}, old = (prev && prev.byBase) || {};
  await Promise.all(list.map(async b => {
    const id = b[0];
    if (old[id] && old[id].next > now) { byBase[id] = old[id]; return; }
    const r = await loadBase(b).catch(e => { console.error('Past projects', b[1], e.message); return { failed: 'busy' }; });
    if (r.failed) { byBase[id] = { data: (old[id] && old[id].data) || [], next: now + RETRY[r.failed] }; return; }
    byBase[id] = { data: r.projects, next: now + MONTH };
    await seed(event, `past/links/${id}`, r.links);
  }));
  return { value: { byBase }, ttl: Math.max(MINUTE, Math.min(...list.map(([id]) => byBase[id].next)) - now) };
};

// Current Airtable links for one base's files. Read again (one or two calls) only when someone
// opens a file and the last ones are over 90 minutes old.
const links = async (event, base) => (await shared(event, `past/links/${base}`, {
  maxAge: 90 * MINUTE, staleAge: 110 * MINUTE, load: async () => ({ value: linksOf(await readBase(base)) }),
})).value;

// Thumbnails are small, so each is copied into the site's private storage the first time it is
// shown and never fetched from Airtable again. Files can be large: those open from Airtable.
const MAX_THUMB = 1024 * 1024;
async function file(event, { b, a, t }) {
  if (!bases().some(([id]) => id === b) || !/^att\w{14}$/.test(a || '')) return json(404, { error: 'not-found' });
  const picture = ({ type, data }) => ({
    statusCode: 200, isBase64Encoded: true, body: data,
    headers: { 'Content-Type': type, 'Cache-Control': 'private, max-age=2592000, immutable' },
  });
  const key = `past/thumb/${a}`;
  if (t) {
    const saved = await blobOp(event, store => store.get(key, { type: 'json' }));
    if (saved.ok && saved.value) return picture(saved.value);
  }
  const link = (await links(event, b))[a];
  if (!link) return json(404, { error: 'not-found' });
  if (t && link.thumb) {
    const r = await fetch(link.thumb), type = (r.headers.get('content-type') || '').split(';')[0];
    const bytes = r.ok && /^image\/(png|jpe?g|webp|gif)$/.test(type) ? Buffer.from(await r.arrayBuffer()) : null;
    if (bytes && bytes.length <= MAX_THUMB) {
      const saved = { type, data: bytes.toString('base64') };
      await blobOp(event, store => store.setJSON(key, saved));
      return picture(saved);
    }
  }
  return { statusCode: 302, headers: { Location: (t && link.thumb) || link.url, 'Cache-Control': 'private, no-store' }, body: '' };
}

exports.handler = async event => {
  const s = verify(readCookie(event.headers));
  if (!s || s.t !== 'session') return json(401, { error: 'signed-out' });
  const q = event.queryStringParameters || {};
  if (q.a) {
    try { return await file(event, q); }
    catch (err) { if (!err.busy) console.error(err); return json(503, { error: 'This file could not be opened just now. Please try again in a minute.' }); }
  }
  try {
    const { value } = await shared(event, 'past/list', { maxAge: MONTH, staleAge: 12 * MONTH, load: loadAll(event) });
    // The browser may reuse the list for 10 minutes, so moving between pages doesn't call this again.
    return json(200, { projects: bases().flatMap(([id]) => (value.byBase[id] || { data: [] }).data) }, { 'Cache-Control': 'private, max-age=600' });
  } catch (err) {
    if (!err.busy) console.error(err);
    return json(200, { projects: [] }); // not cached by the browser, so the next visit tries again
  }
};
