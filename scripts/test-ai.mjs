// Tests for what the AI link reads out and how it reads what an AI sends
// (api/_ai-calendar.js, and Sofia's schedule in api/_daughter-periods.js).
// Pure functions, so plain node runs them with nothing installed:
//
//   node --test scripts/test-ai.mjs
//
// The endpoint itself, with Vercel Blob faked, is scripts/test-ai-endpoint.mjs.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { DAUGHTER_SCHEDULE, daughterPeriodsInRange } from '../api/_daughter-periods.js';
import {
  parseWhen,
  readRange,
  expandOccurrences,
  sofiaDays,
  taskFromInput,
  findSameTask,
  overviewText,
  overviewJson,
  helpLines,
  cleanRepeat,
  namesSofia,
  eventScope,
  describeTask
} from '../api/_ai-calendar.js';
import { WORK_HOURS, sofiaJoinsWork, scopeForNewTask } from '../api/_sofia-work.js';

const TZ = 'Europe/Oslo';
const span = periods => periods.map(p => `${p.start}..${p.end}`);

test("the server's copy of Sofia's schedule is the wall's", () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const match = /const DAUGHTER_SCHEDULE = (\[[\s\S]*?\n {4}\]);/.exec(html);
  assert.ok(match, 'DAUGHTER_SCHEDULE not found in index.html');
  const wall = new Function(`return ${match[1]};`)();
  assert.deepEqual(DAUGHTER_SCHEDULE, wall);
  assert.match(html, /const DAUGHTER_PERIOD_INTERVAL_DAYS = 14;/);
});

test("Sofia's periods follow the three parts of the schedule", () => {
  // Every other Wednesday from 13 May, until the handovers take over on 19 Nov.
  assert.deepEqual(span(daughterPeriodsInRange(null, '2026-10-22', '2026-11-30')), [
    '2026-10-28..2026-11-04',
    '2026-11-11..2026-11-18',
    '2026-11-24..2026-12-01'
  ]);
  assert.deepEqual(span(daughterPeriodsInRange(null, '2026-12-01', '2026-12-31')), [
    '2026-11-24..2026-12-01',
    '2026-12-06..2026-12-07',
    '2026-12-11..2026-12-16',
    '2026-12-23..2026-12-27',
    '2026-12-31..2027-01-07'
  ]);
  // The opposite weeks from 27 January 2027.
  assert.deepEqual(span(daughterPeriodsInRange(null, '2027-01-20', '2027-02-20')), [
    '2027-01-13..2027-01-21',
    '2027-01-27..2027-02-03',
    '2027-02-10..2027-02-17'
  ]);
});

test('changes made by hand in the month view win over the schedule', () => {
  const stored = {
    overrides: {
      '2026-12-06': { start: '2026-12-05', end: '2026-12-08' },
      '2026-12-11': { deleted: true },
      // Keyed by a start the schedule does not have: ignored, as on the wall.
      '2026-12-02': { start: '2026-12-02', end: '2026-12-03' }
    },
    extra: { trip: { start: '2026-12-19', end: '2026-12-20' } }
  };
  const periods = daughterPeriodsInRange(stored, '2026-12-02', '2026-12-22');
  assert.deepEqual(span(periods), ['2026-12-05..2026-12-08', '2026-12-19..2026-12-20']);
  assert.equal(periods[0].changed, true);
  assert.equal(periods[1].added, true);
});

test('times an AI sends are local Oslo time unless they carry an offset', () => {
  assert.equal(parseWhen('2026-12-05T14:00', TZ).date.toISOString(), '2026-12-05T13:00:00.000Z');
  assert.equal(parseWhen('2026-07-05 14:00', TZ).date.toISOString(), '2026-07-05T12:00:00.000Z');
  assert.equal(parseWhen('2026-12-05T14:00:30', TZ).date.toISOString(), '2026-12-05T13:00:00.000Z');
  const dateOnly = parseWhen('2026-12-05', TZ);
  assert.equal(dateOnly.date.toISOString(), '2026-12-05T08:00:00.000Z');
  assert.equal(dateOnly.dateOnly, true);
  assert.equal(parseWhen('2026-12-05T14:00Z', TZ).date.toISOString(), '2026-12-05T14:00:00.000Z');
  assert.equal(parseWhen('2026-12-05T14:00+05:00', TZ).date.toISOString(), '2026-12-05T09:00:00.000Z');
  for (const bad of ['', 'tomorrow', '2026-02-30', '2026-12-05T25:00', '2026-12-05T14:61', '05.12.2026 14:00']) {
    assert.equal(parseWhen(bad, TZ), null, bad);
  }
});

test('a read covers whole local days', () => {
  const now = new Date('2026-12-02T23:30:00Z'); // 00:30 on 3 Dec in Oslo
  const range = readRange({}, now, TZ);
  assert.equal(range.today, '2026-12-03');
  assert.equal(range.from, '2026-12-03');
  assert.equal(range.to, '2027-01-01');
  assert.equal(range.start.toISOString(), '2026-12-02T23:00:00.000Z');
  assert.equal(range.end.toISOString(), '2027-01-01T22:59:59.999Z');
  assert.equal(readRange({ from: '2026-12-24', days: '3' }, now, TZ).to, '2026-12-26');
  assert.equal(readRange({ from: '2026-01-01', to: '2030-01-01' }, now, TZ).to, '2027-02-04');
  assert.throws(() => readRange({ from: '2026-12-24', to: '2026-12-01' }, now, TZ), /before/);
  assert.throws(() => readRange({ from: 'soon' }, now, TZ), /from/);
  assert.throws(() => readRange({ days: '0' }, now, TZ), /days/);
});

test('repeating tasks are expanded in local time, across daylight saving', () => {
  const events = [
    // Tuesday 20 Oct 2026 10:00 in Oslo (summer time); clocks go back on 25 Oct.
    { id: 'gym', title: 'Gym', start: '2026-10-20T08:00:00.000Z', end: '2026-10-20T09:00:00.000Z', repeat: 'weekly', excludedDates: ['2026-11-03'], completedDates: ['2026-10-27'] },
    { id: 'leap', title: 'Leap day', start: '2024-02-29T11:00:00.000Z', repeat: 'yearly' },
    { id: 'once', title: 'Meeting', start: '2026-10-28T13:00:00.000Z', scope: 'work', completed: true },
    { id: 'kid', title: 'Hente Sofia', start: '2026-10-29T14:00:00.000Z', scope: 'family' }
  ];
  const range = readRange({ from: '2026-10-20', to: '2026-11-10' }, new Date('2026-10-20T06:00:00Z'), TZ);
  const all = expandOccurrences(events, range.start, range.end, { timeZone: TZ });
  const gym = all.filter(o => o.id === 'gym');
  assert.deepEqual(gym.map(o => `${o.date} ${o.time}-${o.endTime}`), [
    '2026-10-20 10:00-11:00',
    '2026-10-27 10:00-11:00',
    '2026-11-10 10:00-11:00'
  ]);
  assert.equal(gym[1].start, '2026-10-27T09:00:00.000Z');
  assert.deepEqual(gym.map(o => o.completed), [false, true, false]);
  assert.equal(all.find(o => o.id === 'once').completed, true);
  assert.equal(all.find(o => o.id === 'kid').sofia, true);
  assert.deepEqual(expandOccurrences(events, range.start, range.end, { timeZone: TZ, scope: 'work' }).map(o => o.id), ['once']);
  assert.ok(!expandOccurrences(events, range.start, range.end, { timeZone: TZ, scope: 'family' }).some(o => o.id === 'once'));

  const leapIn = (from, to) => {
    const r = readRange({ from, to }, new Date(`${from}T12:00:00Z`), TZ);
    return expandOccurrences(events, r.start, r.end, { timeZone: TZ }).filter(o => o.id === 'leap').map(o => `${o.date} ${o.time}`);
  };
  assert.deepEqual(leapIn('2027-01-01', '2027-12-31'), []);
  assert.deepEqual(leapIn('2028-01-01', '2028-12-31'), ['2028-02-29 12:00']);
});

test('a task on both calendars is read with either one', () => {
  const events = [
    { id: 'fam', title: 'Middag', start: '2026-12-05T17:00:00.000Z', scope: 'family' },
    { id: 'job', title: 'Standup', start: '2026-12-05T08:00:00.000Z', scope: 'work' },
    { id: 'both', title: 'Julebord', start: '2026-12-05T18:00:00.000Z', scope: 'both' }
  ];
  const now = new Date('2026-12-05T06:00:00Z');
  const range = readRange({ from: '2026-12-05', to: '2026-12-05' }, now, TZ);
  const ids = scope => expandOccurrences(events, range.start, range.end, { timeZone: TZ, scope }).map(o => o.id).sort();
  assert.deepEqual(ids('family'), ['both', 'fam']);
  assert.deepEqual(ids('work'), ['both', 'job']);
  assert.deepEqual(ids('all'), ['both', 'fam', 'job']);
  assert.equal(eventScope({ scope: 'both' }), 'both');
  assert.equal(eventScope({ scope: 'school' }), 'family');
  assert.equal(taskFromInput({ title: 'Julebord', start: '2026-12-05T19:00', scope: 'Both' }, TZ).event.scope, 'both');
  assert.match(describeTask({ title: 'Julebord', start: '2026-12-05T18:00:00.000Z', scope: 'both' }, TZ), /\(family \+ work\)/);
  const text = overviewText({
    occurrences: expandOccurrences(events, range.start, range.end, { timeZone: TZ }),
    sofia: sofiaDays(null, range), range, scope: 'all', now, timeZone: TZ,
    link: { base: 'https://home.example/api/ai', key: 'k'.repeat(20), canWrite: false }
  });
  assert.match(text, /19:00 Julebord \[family \+ work\]/);
});

test('Sofia is named as the wall names her', () => {
  for (const title of ['Hente Sofia', 'Sofias bursdag', "Sofia's party", 'sofia']) assert.equal(namesSofia({ title }), true, title);
  for (const title of ['Sofiahallen', 'Sofie', 'Sophia']) assert.equal(namesSofia({ title }), false, title);
});

test("today's place in Sofia's schedule", () => {
  const inside = sofiaDays(null, readRange({}, new Date('2026-12-06T10:00:00Z'), TZ));
  assert.equal(inside.today, true);
  assert.deepEqual([inside.current.start, inside.current.end], ['2026-12-06', '2026-12-07']);
  assert.equal(inside.next.start, '2026-12-11');
  assert.ok(inside.days.has('2026-12-07') && !inside.days.has('2026-12-08'));

  const outside = sofiaDays(null, readRange({}, new Date('2026-12-02T10:00:00Z'), TZ));
  assert.equal(outside.today, false);
  assert.equal(outside.current, null);
  assert.equal(outside.next.start, '2026-12-06');
});

test('a task from an AI is checked and cleaned', () => {
  const { event, notes } = taskFromInput({ title: '  Tannlege  Sofia ', start: '2026-12-05', end: '2026-12-05T10:00', repeat: 'every other week', location: 'Storgata 3' }, TZ);
  assert.deepEqual(event, {
    title: 'Tannlege Sofia',
    start: '2026-12-05T08:00:00.000Z',
    end: '2026-12-05T09:00:00.000Z',
    repeat: 'biweekly',
    scope: 'family',
    location: 'Storgata 3',
    note: ''
  });
  assert.match(notes.join(' '), /09:00/);
  assert.equal(taskFromInput({ title: 'Q4', start: '2026-12-05T14:00', scope: 'WORK' }, TZ).event.scope, 'work');
  assert.match(taskFromInput({ title: 'x'.repeat(100), start: '2026-12-05T14:00' }, TZ).notes.join(' '), /cut to 80/);
  assert.throws(() => taskFromInput({ start: '2026-12-05T14:00' }, TZ), /title/);
  assert.throws(() => taskFromInput({ title: 'A', start: 'friday' }, TZ), /start/);
  assert.throws(() => taskFromInput({ title: 'A', start: '2026-12-05T14:00', end: '2026-12-05T13:00' }, TZ), /after/);
  assert.throws(() => taskFromInput({ title: 'A', start: '2026-12-05T14:00', repeat: 'daily' }, TZ), /repeat/);
  assert.throws(() => taskFromInput({ title: 'A', start: '2026-12-05T14:00', scope: 'school' }, TZ), /scope/);
  assert.equal(cleanRepeat(''), 'none');
  assert.equal(cleanRepeat('Yearly'), 'yearly');
});

test('the same add twice finds the first one', () => {
  const events = [{ id: 'a', title: 'Tannlege', start: '2026-12-05T13:00:00.000Z', scope: 'family' }];
  assert.equal(findSameTask(events, { title: 'tannlege', start: '2026-12-05T13:00:00.000Z', scope: 'family' })?.id, 'a');
  assert.equal(findSameTask(events, { title: 'Tannlege', start: '2026-12-05T13:00:00.000Z', scope: 'work' }), null);
  assert.equal(findSameTask(events, { title: 'Tannlege', start: '2026-12-05T14:00:00.000Z', scope: 'family' }), null);
});

test('the text read has the days, Sofia, and how to add only for the write key', () => {
  const now = new Date('2026-12-06T08:15:00Z');
  const range = readRange({ days: '7' }, now, TZ);
  const events = [
    { id: 'e1', title: 'Hente Sofia', start: '2026-12-06T14:00:00.000Z', end: '2026-12-06T15:00:00.000Z', location: 'Skolen', note: 'Ta med\nlue' },
    { id: 'e2', title: 'Standup', start: '2026-12-08T08:00:00.000Z', repeat: 'weekly', scope: 'work', imageUrl: 'https://x/y.jpg' }
  ];
  const read = { occurrences: expandOccurrences(events, range.start, range.end, { timeZone: TZ }), sofia: sofiaDays(null, range), range, scope: 'all', now, timeZone: TZ };
  const base = 'https://home.example/api/ai';
  const text = overviewText({ ...read, link: { base, key: 'k'.repeat(20), canWrite: true } });
  assert.match(text, /Now: Sun 6 Dec 2026 09:15 \(Europe\/Oslo\)/);
  assert.match(text, /Today is one of Sofia's days: Sun 6 Dec – Mon 7 Dec 2026 \(2 days\)/);
  assert.match(text, /### Sun 6 Dec 2026 · today · Sofia's day\n- 15:00–16:00 Hente Sofia @ Skolen \[Sofia\] — Ta med lue \(id: e1\)/);
  assert.match(text, /### Tue 8 Dec 2026\n- 09:00 Standup \[work, repeats weekly\] \(id: e2, has a picture\)/);
  assert.match(text, /## Adding \(this key can write\)/);
  assert.match(text, /action=add&title=Dentist&start=2026-12-05T14:00/);
  const readOnly = overviewText({ ...read, link: { base, key: 'r'.repeat(20), canWrite: false } });
  assert.doesNotMatch(readOnly, /Adding \(this key can write\)/);
  assert.match(helpLines({ base, key: 'r'.repeat(20), canWrite: false }).join('\n'), /can only read/);

  const json = overviewJson(read);
  assert.equal(json.sofia.today, true);
  assert.equal(json.events[0].sofiaDay, true);
  assert.equal(json.events.find(e => e.id === 'e2').sofiaDay, false);
});

// Oslo wall-clock times. 11 Jan 2027 is a Monday, 15 Jan a Friday, 16 Jan a
// Saturday; 14 Jun 2027 is a Monday in summer time.
const SOFIA_WORK_CASES = [
  // [what, task, joins the work calendar]
  ['a pickup at 14:00 on a Monday', { title: 'Hente Sofia', start: '2027-01-11T14:00:00+01:00' }, true],
  ['the first minute of work', { title: 'Sofia lege', start: '2027-01-11T08:00:00+01:00' }, true],
  ['the last minute of work', { title: 'Sofia lege', start: '2027-01-11T15:59:00+01:00' }, true],
  ['16:00 sharp, with no end', { title: 'Sofia lege', start: '2027-01-11T16:00:00+01:00' }, false],
  ['07:59, with no end', { title: 'Levere Sofia', start: '2027-01-11T07:59:00+01:00' }, false],
  ['07:30 to 08:30, into the morning', { title: 'Levere Sofia', start: '2027-01-11T07:30:00+01:00', end: '2027-01-11T08:30:00+01:00' }, true],
  ['07:00 to 08:00, ending as work starts', { title: 'Levere Sofia', start: '2027-01-11T07:00:00+01:00', end: '2027-01-11T08:00:00+01:00' }, false],
  ['15:30 to 16:30, out of the afternoon', { title: 'Sofia tannlege', start: '2027-01-15T15:30:00+01:00', end: '2027-01-15T16:30:00+01:00' }, true],
  ['16:00 to 17:00', { title: 'Sofia trening', start: '2027-01-15T16:00:00+01:00', end: '2027-01-15T17:00:00+01:00' }, false],
  ['a Saturday morning', { title: 'Sofia fotball', start: '2027-01-16T10:00:00+01:00' }, false],
  ['summer time, 08:30 Oslo', { title: 'Hente Sofia', start: '2027-06-14T08:30:00+02:00' }, true],
  ['15:30 UTC on a winter Friday is 16:30 in Oslo', { title: 'Hente Sofia', start: '2027-01-15T15:30:00Z' }, false],
  ['23:30 UTC on Sunday is Monday 00:30 in Oslo', { title: 'Hente Sofia', start: '2027-01-10T23:30:00Z' }, false],
  ['past midnight, from the evening before', { title: 'Sofia overnatting', start: '2027-01-11T20:00:00+01:00', end: '2027-01-12T10:00:00+01:00' }, false],
  ['from the afternoon into the next day', { title: 'Sofia tur', start: '2027-01-11T15:00:00+01:00', end: '2027-01-12T10:00:00+01:00' }, true],
  ['Sofia only in the place', { title: 'Foreldremøte', location: "Sofia's skole", start: '2027-01-11T12:00:00+01:00' }, true],
  ['Sofia only in the note', { title: 'Tannlege', note: 'Ta med sofia', start: '2027-01-11T12:00:00+01:00' }, true],
  ['a task that does not name her', { title: 'Tannlege', start: '2027-01-11T12:00:00+01:00' }, false],
  ['a longer word that starts with her name', { title: 'Sofiahallen', start: '2027-01-11T12:00:00+01:00' }, false],
  ['a yearly task (a birthday)', { title: 'Sofias bursdag', start: '2027-01-11T10:00:00+01:00', repeat: 'yearly' }, false],
  ['a weekly task', { title: 'Hente Sofia', start: '2027-01-11T14:00:00+01:00', repeat: 'weekly' }, true],
  ['no valid start', { title: 'Hente Sofia', start: 'soon' }, false]
];

test("Sofia's tasks in work hours join the work calendar", () => {
  for (const [what, task, joins] of SOFIA_WORK_CASES) {
    assert.equal(sofiaJoinsWork(task, TZ), joins, what);
  }
  const pickup = { title: 'Hente Sofia', start: '2027-01-11T14:00:00+01:00' };
  assert.equal(scopeForNewTask('family', pickup, TZ), 'both');
  assert.equal(scopeForNewTask('work', pickup, TZ), 'work');
  assert.equal(scopeForNewTask('both', pickup, TZ), 'both');
  assert.equal(scopeForNewTask('family', { ...pickup, title: 'Tannlege' }, TZ), 'family');
});

test("the wall's copy of the work-hours rule is the server's", () => {
  const html = fs.readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  const name = /\n {4}(const SOFIA_NAME = .*;)\n/.exec(html);
  const block = /\n {4}(const SOFIA_WORK_HOURS = [\s\S]*?\n {4}function sofiaJoinsWork\(event\) \{[\s\S]*?\n {4}\})\n/.exec(html);
  assert.ok(name && block, 'sofiaJoinsWork not found in index.html');
  const wall = new Function(`${name[1]}\n${block[1]}\nreturn { SOFIA_WORK_HOURS, sofiaJoinsWork };`)();
  assert.deepEqual(wall.SOFIA_WORK_HOURS, WORK_HOURS);
  for (const [what, task, joins] of SOFIA_WORK_CASES) {
    assert.equal(wall.sofiaJoinsWork(task), joins, `wall: ${what}`);
  }
});
