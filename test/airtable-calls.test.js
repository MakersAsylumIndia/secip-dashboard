// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
//
// Counts the Airtable calls each situation costs, with a pretend Airtable, a pretend shared
// store and a pretend clock. Nothing here touches the network. Run with: npm test
const { test, beforeEach } = require('node:test');
const assert = require('node:assert/strict');

Object.assign(process.env, {
  SESSION_SECRET: 'x'.repeat(40), AIRTABLE_BASE_ID: 'appTEST0000000000', AIRTABLE_TOKEN: 't', SITE_URL: 'https://example.org',
  RESEND_API_KEY: 'r', EMAIL_FROM: 'a@example.org', PAST_BASES: 'appPAST0000000001:Jan 2026,appPAST0000000002:July 2025',
});
const { sign } = require('../lib/util');
const store = require('../lib/store');
const fn = name => require(`../netlify/functions/${name}`).handler;
const MIN = 60e3, ATT = 'att00000000000001';

let now, calls, emails, down, db, blobs, etag, realNow = Date.now;
const fakeStore = {
  async get(k) { return blobs.has(k) ? JSON.parse(blobs.get(k).v) : null; },
  async getWithMetadata(k, { type }) { const b = blobs.get(k); return b ? { data: type === 'json' ? JSON.parse(b.v) : b.v, etag: b.etag } : null; },
  async set(k, v, o = {}) {
    const b = blobs.get(k);
    if ((o.onlyIfNew && b) || (o.onlyIfMatch && (!b || b.etag !== o.onlyIfMatch))) return { modified: false };
    blobs.set(k, { v, etag: `e${++etag}` }); return { modified: true };
  },
  setJSON(k, v, o) { return this.set(k, JSON.stringify(v), o); },
};
const reply = (status, body, type = 'application/json') => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status, headers: { 'content-type': type } });

global.fetch = async (u, o = {}) => {
  const url = new URL(u);
  if (url.host === 'api.resend.com') { emails++; return reply(200, {}); }
  if (url.host === 'files.example') return reply(200, 'png', 'image/png');
  assert.equal(url.host, 'api.airtable.com');
  calls.push(`${o.method || 'GET'} ${decodeURIComponent(url.pathname)}`);
  if (down) return reply(429, {});
  const [, , base, table, id] = decodeURIComponent(url.pathname).split('/');
  if (base.startsWith('appPAST')) {
    return table === 'Open House Submission' ? reply(200, { records: [{ id: 'rec1', fields: { 'Team name': 'T', Problem: 'P', Solution: 'S', Poster: [{ id: ATT, url: `https://files.example/full?${now}`, filename: 'deck.pdf', type: 'application/pdf', thumbnails: { large: { url: 'https://files.example/thumb' } } }] } }] }) : reply(404, {});
  }
  const rows = db[table] || [];
  if (o.method === 'PATCH') { const r = rows.find(x => x.id === id); Object.assign(r.fields, JSON.parse(o.body).fields); return reply(200, r); }
  if (o.method === 'POST') { rows.push({ id: 'recNEW', fields: JSON.parse(o.body).records[0].fields }); return reply(200, {}); }
  return reply(200, id ? rows.find(x => x.id === id) : { records: rows });
};

const as = (role, email, extra = {}) => ({ headers: { cookie: `secip_session=${sign({ email, role, t: 'session' }, 86400 * 60)}`, host: 'example.org' }, queryStringParameters: {}, ...extra });
const post = (ev, body) => ({ ...ev, httpMethod: 'POST', body: JSON.stringify(body) });
const count = async f => { const n = calls.length, r = await f(); return { n: calls.length - n, r }; };
const body = r => JSON.parse(r.body);
const anon = { headers: { host: 'example.org' } };
const TASK = 'rec00000000000001';

beforeEach(() => {
  now = Date.UTC(2027, 0, 11, 3, 30); Date.now = () => now;
  // Pauses between groups of reads are skipped, but move the pretend clock on.
  global.setTimeout = (f, ms) => { now += ms; setImmediate(f); };
  calls = []; emails = 0; down = false; blobs = new Map(); etag = 0; store._useStore(fakeStore); store._forget();
  db = {
    Students: [{ id: 's1', fields: { Name: 'Asha', 'Email address': 'asha@x.org', University: 'JGU' } }],
    'Steering Committee': [{ id: 'c1', fields: { Name: 'Jo', Email: 'jo@x.org', University: 'Monash', Role: 'Committee member' } }],
    'SC Tasks': [{ id: TASK, fields: { Task: 'Book room' } }],
    Agenda: [{ id: 'a1', fields: { Session: 'Welcome', Date: '2027-01-11', 'Zoom link': 'https://old' } }],
    'Lesson Quiz Questions': [{ id: 'q1', fields: { Lesson: 'Lesson 1', Question: '?', 'Option A': 'a', 'Option B': 'b', 'Correct answer': 'A', Active: true } }],
    'Lesson Quiz Results': [],
    Partners: [{ id: 'p1', fields: { Name: 'P' } }],
  };
});

test('first visit reads each table once; everyone else is free', async () => {
  const me = fn('me');
  assert.equal((await count(() => me(as('student', 'asha@x.org')))).n, 20);
  assert.equal((await count(() => me(as('student', 'asha@x.org')))).n, 0);
  assert.equal((await count(() => me(as('sc', 'jo@x.org')))).n, 0);
  store._forget(); // a new copy of the function
  const { n, r } = await count(() => me(as('sc', 'jo@x.org')));
  assert.equal(n, 0); assert.equal(r.headers['X-Data-Source'], 'shared');
});

test('after 11 minutes only the live tables are read; after an hour, all of them', async () => {
  const me = fn('me'); await me(as('student', 'asha@x.org'));
  now += 9 * MIN; assert.equal((await count(() => me(as('student', 'asha@x.org')))).n, 0);
  now += 2 * MIN; assert.equal((await count(() => me(as('student', 'asha@x.org')))).n, 10);
  now += 60 * MIN; assert.equal((await count(() => me(as('student', 'asha@x.org')))).n, 20);
});

test('public page reads only its own tier, at most hourly', async () => {
  const pub = fn('public');
  const { n, r } = await count(() => pub(anon));
  assert.equal(n, 7); assert.equal(body(r).partners.length, 1);
  now += 50 * MIN; assert.equal((await count(() => pub(anon))).n, 0);
});

test('unknown emails cannot run up calls, and a new student still gets in', async () => {
  const link = fn('request-link'), ask = email => link(post(anon, { email }));
  assert.equal((await count(() => ask('asha@x.org'))).n, 3); assert.equal(emails, 1);
  now += 11 * MIN;
  let { n } = await count(async () => { for (let i = 0; i < 50; i++) await ask(`bot${i}@x.org`); });
  assert.equal(n, 3); assert.equal(emails, 1);
  db.Students.push({ id: 's2', fields: { Name: 'New', 'Email address': 'new@x.org' } });
  now += 11 * MIN; await ask('new@x.org'); assert.equal(emails, 2);
});

test('a committee tick shows at once everywhere, and costs two calls', async () => {
  const me = fn('me'), jo = as('sc', 'jo@x.org'); await me(jo);
  assert.equal((await count(() => fn('task')(post(jo, { id: TASK, done: true })))).n, 2);
  const { n, r } = await count(() => me(jo));
  assert.equal(n, 0); assert.deepEqual(body(r).tasks[0].doneBy, ['Monash']);
});

test('a passed quiz is saved and counted without another read', async () => {
  const me = fn('me'), asha = as('student', 'asha@x.org'); await me(asha);
  const { n, r } = await count(() => fn('quiz')(post(asha, { lesson: 1, answers: { q1: 'A' } })));
  assert.equal(n, 1); assert.equal(body(r).saved, true);
  assert.deepEqual(body(await me(asha)).progress.lessons, [1]);
});

test('Refresh from Airtable: committee only, shows the edit, double presses are free', async () => {
  const me = fn('me'), refresh = fn('refresh'), jo = as('sc', 'jo@x.org'); await me(jo);
  now += 2 * MIN; db.Agenda[0].fields['Zoom link'] = 'https://new';
  assert.equal(body(await me(jo)).agenda[0].zoom, 'https://old');
  assert.equal((await refresh(post(as('student', 'asha@x.org'), {}))).statusCode, 403);
  const { n, r } = await count(() => refresh(post(jo, {})));
  assert.equal(n, 20); assert.equal(r.statusCode, 200);
  assert.equal(body(await me(jo)).agenda[0].zoom, 'https://new');
  assert.equal((await count(() => refresh(post(jo, {})))).n, 0);
});

test('if Airtable blocks us the dashboard keeps working and backs off', async () => {
  const me = fn('me'), asha = as('student', 'asha@x.org'); await me(asha);
  now += 24 * 60 * MIN; down = true;
  const { n, r } = await count(() => me(asha));
  assert.equal(r.statusCode, 200); assert.equal(r.headers['X-Data-Source'], 'stale'); assert.ok(n <= 5);
  store._forget(); assert.equal((await count(() => me(asha))).n, 0);
  now += 3 * MIN; down = false; assert.equal((await me(asha)).headers['X-Data-Source'], 'airtable');
});

test('works from memory when the shared store is unavailable', async () => {
  const broken = async () => { throw new Error('no store'); };
  store._useStore({ get: broken, getWithMetadata: broken, set: broken, setJSON: broken });
  const me = fn('me'), jo = as('sc', 'jo@x.org');
  assert.equal((await count(() => me(jo))).n, 20); assert.equal((await count(() => me(jo))).n, 0);
});

test('past projects: read monthly, files open with a current link, thumbnails are kept', async () => {
  const past = fn('past-projects'), asha = as('student', 'asha@x.org');
  const { n, r } = await count(() => past(asha)); const p = body(r).projects;
  assert.equal(n, 2); assert.equal(p.length, 2); assert.match(p[0].deck[0].url, /^\/api\/past-projects\?b=app/);
  const open = (u, who = asha) => past({ ...who, queryStringParameters: Object.fromEntries(new URL(u, 'https://x').searchParams) });
  let f = await count(() => open(p[0].deck[0].url));
  assert.equal(f.n, 0); assert.equal(f.r.statusCode, 302);
  assert.equal((await open(p[0].image)).headers['Content-Type'], 'image/png');
  now += 20 * 24 * 60 * MIN;
  assert.equal((await count(() => past(asha))).n, 0);
  assert.equal((await count(() => open(p[0].image))).n, 0);
  f = await count(() => open(p[0].deck[0].url));
  assert.equal(f.n, 1); assert.ok(Number(f.r.headers.Location.split('?')[1]) > now - MIN);
  assert.equal((await open(p[0].deck[0].url, { headers: {} })).statusCode, 401);
  assert.equal((await open(`/api/past-projects?b=appOTHER000000000&a=${ATT}`)).statusCode, 404);
  now += 11 * 24 * 60 * MIN; assert.equal((await count(() => past(asha))).n, 2);
});

test('a 3.5 hour session day with a visit every 30 seconds', async t => {
  const me = fn('me'), end = now + 210 * MIN;
  while (now < end) { await me(as('student', 'asha@x.org')); now += 30e3; }
  t.diagnostic(`${calls.length} Airtable calls in the day`);
  assert.ok(calls.length < 300);
});
