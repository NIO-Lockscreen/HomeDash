// Daughter periods: the every-other-week pattern plus the one-off changes made
// to it. They used to live in each device's localStorage, so a period moved on
// the phone never reached the wall display. They now ride in events.json next
// to the tasks, which means every refresh a screen already does brings them
// along without spending a single extra Blob read.
//
// Stored shape:
//   { overrides: { 'YYYY-MM-DD': { start, end } | { deleted: true } },
//     extra:     { '<id>': { start, end } } }
// An override is keyed by the default start date of the generated period it
// changes. An extra is a period added by hand.

const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;
const EXTRA_ID = /^[A-Za-z0-9_-]{1,80}$/;
const EXTRA_PREFIX = 'extra:';
const MAX_ENTRIES = 1000;

function periodError(message) {
  const error = new Error(message);
  error.statusCode = 400;
  return error;
}

function cleanRange(value) {
  if (!value || typeof value !== 'object') return null;
  const start = String(value.start || '');
  const end = String(value.end || '');
  if (!DATE_KEY.test(start) || !DATE_KEY.test(end)) return null;
  return end < start ? { start: end, end: start } : { start, end };
}

function entriesOf(value) {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? Object.entries(value).slice(0, MAX_ENTRIES)
    : [];
}

export function normalizeDaughterPeriods(value) {
  const source = value && typeof value === 'object' ? value : {};
  const overrides = {};
  for (const [key, entry] of entriesOf(source.overrides)) {
    if (!DATE_KEY.test(key)) continue;
    if (entry?.deleted === true) {
      overrides[key] = { deleted: true };
      continue;
    }
    const range = cleanRange(entry);
    if (range) overrides[key] = range;
  }
  const extra = {};
  for (const [id, entry] of entriesOf(source.extra)) {
    if (!EXTRA_ID.test(id)) continue;
    const range = cleanRange(entry);
    if (range) extra[id] = range;
  }
  return { overrides, extra };
}

function entryFor(periods, key) {
  if (key.startsWith(EXTRA_PREFIX)) return periods.extra[key.slice(EXTRA_PREFIX.length)] ?? null;
  return periods.overrides[key] ?? null;
}

// Applies one change to whatever the store holds right now, rather than
// replacing the whole set, so two screens adjusting different periods at the
// same time both keep their edit.
//
//   set    { key, start, end }  move a generated period, or edit/add an extra
//   delete { key }              hide a generated period, or remove an extra
//   reset  { key }              put a generated period back to the pattern
//   import { overrides, extra } a device's old local-only edits; only fills
//                               periods the store has no entry for, so a
//                               device reloaded days late cannot overwrite
//                               newer edits made elsewhere
export function applyDaughterPeriodChange(current, change) {
  const periods = normalizeDaughterPeriods(current);
  const next = { overrides: { ...periods.overrides }, extra: { ...periods.extra } };
  const action = String(change?.action || '');

  if (action === 'import') {
    const incoming = normalizeDaughterPeriods(change);
    for (const [key, entry] of Object.entries(incoming.overrides)) {
      if (!(key in next.overrides)) next.overrides[key] = entry;
    }
    for (const [id, entry] of Object.entries(incoming.extra)) {
      if (!(id in next.extra)) next.extra[id] = entry;
    }
    return next;
  }

  const key = String(change?.key || '');
  if (key.startsWith(EXTRA_PREFIX)) {
    const id = key.slice(EXTRA_PREFIX.length);
    if (!EXTRA_ID.test(id)) throw periodError('That daughter period could not be found.');
    if (action === 'set') {
      const range = cleanRange(change);
      if (!range) throw periodError('Choose both a valid start date and end date.');
      next.extra[id] = range;
    } else if (action === 'delete') {
      delete next.extra[id];
    } else {
      throw periodError('Unknown change to a daughter period.');
    }
    return next;
  }

  if (!DATE_KEY.test(key)) throw periodError('That daughter period could not be found.');
  if (action === 'set') {
    const range = cleanRange(change);
    if (!range) throw periodError('Choose both a valid start date and end date.');
    next.overrides[key] = range;
  } else if (action === 'delete') {
    next.overrides[key] = { deleted: true };
  } else if (action === 'reset') {
    delete next.overrides[key];
  } else {
    throw periodError('Unknown change to a daughter period.');
  }
  return next;
}

// Is this change present in what the store kept?
export function daughterPeriodChangeSurvived(savedPeriods, change, expectedPeriods) {
  const saved = normalizeDaughterPeriods(savedPeriods);
  if (String(change?.action || '') === 'import') {
    const incoming = normalizeDaughterPeriods(change);
    return Object.keys(incoming.overrides).every(key => key in saved.overrides)
      && Object.keys(incoming.extra).every(id => id in saved.extra);
  }
  const key = String(change?.key || '');
  return JSON.stringify(entryFor(saved, key)) === JSON.stringify(entryFor(normalizeDaughterPeriods(expectedPeriods), key));
}

// Sofia's base schedule, for the server's own reads (the AI link, /api/ai).
// The wall works the periods out in the browser from its own copy,
// DAUGHTER_SCHEDULE in index.html; scripts/test-ai.mjs fails when the two
// differ, so change both together. Each part covers the periods that start
// from its `from` date until the next part takes over. A period runs from the
// day she comes to the day she goes back, and both count as her days.
export const DAUGHTER_PERIOD_INTERVAL_DAYS = 14;
export const DAUGHTER_SCHEDULE = [
  { from: null, start: '2026-05-13', end: '2026-05-20', label: 'every other Wednesday to Wednesday' },
  {
    from: '2026-11-19',
    label: 'the agreed Christmas and New Year handovers',
    periods: [
      ['2026-11-24', '2026-12-01'],
      ['2026-12-06', '2026-12-07'],
      ['2026-12-11', '2026-12-16'],
      ['2026-12-23', '2026-12-27'],
      ['2026-12-31', '2027-01-07'],
      ['2027-01-13', '2027-01-21']
    ]
  },
  { from: '2027-01-27', start: '2027-01-27', end: '2027-02-03', label: 'every other Wednesday to Wednesday (the 2027 weeks)' }
];

// Whole days, on date keys alone, so no time zone can shift a day.
export function dayNumber(key) {
  const [y, m, d] = String(key).split('-').map(Number);
  return Math.round(Date.UTC(y, m - 1, d) / 86400000);
}

export function dayKey(number) {
  return new Date(number * 86400000).toISOString().slice(0, 10);
}

// The schedule's own periods near a range, before any change made by hand:
// every listed period, and the pattern's periods with a few to spare on each
// side, so one moved by hand into the range is still found. The same rule as
// baseDaughterPeriods() in index.html.
function baseDaughterPeriods(fromDay, toDay) {
  const periods = [];
  DAUGHTER_SCHEDULE.forEach((part, i) => {
    const from = part.from ? dayNumber(part.from) : null;
    const nextFrom = DAUGHTER_SCHEDULE[i + 1]?.from ? dayNumber(DAUGHTER_SCHEDULE[i + 1].from) : null;
    const add = (start, end) => {
      if ((from !== null && start < from) || (nextFrom !== null && start >= nextFrom)) return;
      periods.push({ key: dayKey(start), start, end, label: part.label });
    };
    if (part.periods) {
      part.periods.forEach(([start, end]) => add(dayNumber(start), dayNumber(end)));
      return;
    }
    const anchorStart = dayNumber(part.start);
    const anchorEnd = dayNumber(part.end);
    const first = Math.floor((fromDay - anchorEnd) / DAUGHTER_PERIOD_INTERVAL_DAYS) - 3;
    const last = Math.ceil((toDay - anchorStart) / DAUGHTER_PERIOD_INTERVAL_DAYS) + 3;
    for (let index = first; index <= last; index += 1) {
      add(anchorStart + index * DAUGHTER_PERIOD_INTERVAL_DAYS, anchorEnd + index * DAUGHTER_PERIOD_INTERVAL_DAYS);
    }
  });
  return periods;
}

// Sofia's periods that touch fromKey..toKey (both 'YYYY-MM-DD', inclusive),
// with the changes made by hand in the month view applied: a moved period
// where it was moved to, a deleted one gone, the ones added by hand included.
// Returns [{ start, end, changed, added, label }], start/end as date keys.
export function daughterPeriodsInRange(stored, fromKey, toKey) {
  const periods = normalizeDaughterPeriods(stored);
  const fromDay = dayNumber(fromKey);
  const toDay = dayNumber(toKey);
  const list = [];
  for (const base of baseDaughterPeriods(fromDay, toDay)) {
    const override = periods.overrides[base.key];
    if (override?.deleted) continue;
    const start = override ? dayNumber(override.start) : base.start;
    const end = override ? dayNumber(override.end) : base.end;
    list.push({ start, end, changed: Boolean(override), added: false, label: base.label });
  }
  for (const entry of Object.values(periods.extra)) {
    list.push({ start: dayNumber(entry.start), end: dayNumber(entry.end), changed: false, added: true, label: 'added by hand' });
  }
  return list
    .filter(period => period.end >= fromDay && period.start <= toDay)
    .sort((a, b) => a.start - b.start || a.end - b.end)
    .map(period => ({ ...period, start: dayKey(period.start), end: dayKey(period.end) }));
}
