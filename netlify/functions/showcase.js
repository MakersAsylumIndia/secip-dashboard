// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Maker's Asylum Foundation
const { json } = require('../../lib/util');
const { pastProjects } = require('./past-projects');

// Past projects for the public home page. Only what a team pitched in public at its Open House:
// project name, cohort, SDGs and a short problem and solution. No student names, team numbers,
// photos or files. Uses the same cached list as the signed-in Past projects page, and Netlify's
// CDN keeps each answer for an hour, so visitors almost never reach Airtable.
const SHOW = 9;
const clip = (s, n) => { s = String(s || '').replace(/\s+/g, ' ').trim(); return s.length > n ? s.slice(0, n).replace(/\s+\S*$/, '') + '…' : s; };

// Newest cohorts first, one or two projects from each, so the page shows range.
function toShowcase(projects) {
  // Skip placeholder names ("Project 3", "Team 12"): they say nothing and can point at a team.
  const placeholder = /^(untitled( project)?|(project|team|group)\s*#?\d+)$/i;
  const good = projects.filter(p => p.name && !placeholder.test(String(p.name).trim()) && p.problem && p.solution);
  const byCohort = new Map();
  for (const p of good) { if (!byCohort.has(p.cohort)) byCohort.set(p.cohort, []); byCohort.get(p.cohort).push(p); }
  const picks = [];
  for (let round = 0; picks.length < SHOW && round < 3; round++)
    for (const list of byCohort.values()) { if (list[round] && picks.length < SHOW) picks.push(list[round]); }
  return {
    total: good.length,
    cohorts: byCohort.size,
    projects: picks.map(p => ({ name: clip(p.name, 60), cohort: p.cohort, sdgs: p.sdgNums.slice(0, 3), problem: clip(p.problem, 170), solution: clip(p.solution, 170) })),
  };
}

exports.handler = async event => {
  try {
    const { value } = await pastProjects(event);
    return json(200, toShowcase(value.projects), {
      'Cache-Control': 'public, max-age=900',
      'Netlify-CDN-Cache-Control': 'public, durable, max-age=3600, stale-while-revalidate=7200',
    });
  } catch (err) {
    if (!err.busy) console.error('showcase:', err.message);
    return json(200, { total: 0, cohorts: 0, projects: [] });
  }
};
exports.toShowcase = toShowcase;
