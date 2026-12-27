// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
const { json } = require('../../lib/util');
const { snapshot } = require('../../lib/store');

// What the public home page shows to anyone, signed in or not: partner logos and the
// participating universities. Nothing about people. Netlify's CDN keeps each answer for ten
// minutes, so visitors almost never run this function (logo links from Airtable last about
// two hours, so a cached answer never shows broken logos).
const photo = att => (att && att[0] && ((att[0].thumbnails && att[0].thumbnails.large && att[0].thumbnails.large.url) || att[0].url)) || null;

exports.handler = async event => {
  try {
    const T = (await snapshot(event, { only: ['content'] })).value;
    const body = {
      partners: (T.Partners || []).filter(p => p.Name).map(p => ({ name: p.Name, logo: photo(p.Logo), url: p.Website || '' })),
      // Every university in the table counts, including ones still marked Pending.
      universities: (T.Universities || []).filter(u => u.Name).map(u => ({ name: u.Name, country: u.Country || '' })),
    };
    return json(200, body, {
      'Cache-Control': 'public, max-age=300',
      'Netlify-CDN-Cache-Control': 'public, durable, max-age=600, stale-while-revalidate=1200',
    });
  } catch (err) {
    console.error('public:', err.message);
    return json(err.busy ? 503 : 500, { partners: [], universities: [] });
  }
};
