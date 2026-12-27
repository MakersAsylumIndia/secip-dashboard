// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
const { verify, readCookie, json } = require('../../lib/util');
const { snapshot } = require('../../lib/store');

// "Refresh from Airtable" in the committee's sidebar: reads every table now, for edits that
// cannot wait for the next refresh (a new Zoom link, say). It costs about 20 Airtable calls, so
// it is for the committee only, and presses within 30 seconds of each other share one refresh.
exports.handler = async event => {
  if (event.httpMethod !== 'POST') return json(405, { error: 'Use POST' });
  const s = verify(readCookie(event.headers));
  if (!s || s.t !== 'session') return json(401, { error: 'signed-out' });
  if (s.role !== 'sc') return json(403, { error: 'committee-only' });
  try {
    const { value: T } = await snapshot(event, { only: ['people'] });
    if (!T['Steering Committee'].some(x => (x.Email || '').trim().toLowerCase() === s.email)) return json(401, { error: 'signed-out' });
    const { layer } = await snapshot(event, { since: Date.now() - 30 * 1000 });
    return layer === 'stale' ? json(503, { error: 'busy' }) : json(200, { ok: true });
  } catch (err) {
    if (!err.busy) console.error(err);
    return json(503, { error: 'busy' });
  }
};
