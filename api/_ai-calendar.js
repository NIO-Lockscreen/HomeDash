// What the AI link (/api/ai) reads out and how it reads what an AI sends.
// Pure functions with no Blob access, so plain node tests them:
//
//   node --test scripts/test-ai.mjs
//
// The task list stores one master task per repeating task, as the screens do;
// this expands it into the dates it falls on, in the organizer's time zone,
// the way expandEventsInRange() in index.html does in the browser.
import { daughterPeriodsInRange, dayNumber, dayKey } from './_daughter-periods.js';

export const DEFAULT_TIME_ZONE = 'Europe/Oslo';
export const DEFAULT_DAYS = 30;
export const MAX_DAYS = 400;
export const REPEATS = ['none', 'weekly', 'biweekly', 'yearly'];
export const SCOPES = ['family', 'work', 'both'];
// A task with no time given is put at this hour.
export const DATE_ONLY_HOUR = 9;
// The same rule as SOFIA_NAME in index.html: the word Sofia, or Sofias /
// Sofia's, but not a longer word that starts with it.
const SOFIA_NAME = /(^|[^\p{L}])sofia(?:s|['’]s)?(?![\p{L}])/iu;
const DATE_KEY = /^\d{4}-\d{2}-\d{2}$/;

export function organizerTimeZone() {
  return process.env.ORGANIZER_TIME_ZONE || DEFAULT_TIME_ZONE;
}

export function zonedParts(dateLike, timeZone = organizerTimeZone()) {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    weekday: 'short',
    hourCycle: 'h23'
  }).formatToParts(new Date(dateLike));
  const byType = Object.fromEntries(parts.map(part => [part.type, part.value]));
  return {
    year: Number(byType.year),
    month: Number(byType.month),
    day: Number(byType.day),
    hour: Number(byType.hour),
    minute: Number(byType.minute),
    weekday: byType.weekday
  };
}

export function dateKeyIn(dateLike, timeZone = organizerTimeZone()) {
  const p = zonedParts(dateLike, timeZone);
  return `${p.year}-${String(p.month).padStart(2, '0')}-${String(p.day).padStart(2, '0')}`;
}

// The instant a wall clock in the time zone shows this date and time. Day and
// month may overflow (day 32 is the 1st of the next month), as with Date.UTC.
export function zonedToUtc(year, month, day, hour = 0, minute = 0, timeZone = organizerTimeZone()) {
  const target = Date.UTC(year, month - 1, day, hour, minute, 0, 0);
  let guess = target;
  for (let i = 0; i < 4; i += 1) {
    const p = zonedParts(guess, timeZone);
    const shown = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, 0, 0);
    const diff = shown - target;
    if (diff === 0) break;
    guess -= diff;
  }
  return new Date(guess);
}

export function isDateKey(value) {
  if (!DATE_KEY.test(String(value || ''))) return false;
  return dayKey(dayNumber(value)) === value;
}

export function addDays(key, days) {
  return dayKey(dayNumber(key) + days);
}

// A date and time an AI sent. Without an offset it is the organizer's local
// time ('2026-12-05T14:00', '2026-12-05 14:00'); with one ('Z', '+01:00') it
// is that instant. A date alone is put at DATE_ONLY_HOUR.
// Returns { date, dateOnly } or null.
export function parseWhen(value, timeZone = organizerTimeZone()) {
  const text = String(value ?? '').trim();
  if (!text) return null;
  const local = /^(\d{4})-(\d{2})-(\d{2})(?:[T ](\d{1,2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?)?$/.exec(text);
  if (local) {
    const [, y, m, d, hh, mm] = local;
    if (!isDateKey(`${y}-${m}-${d}`)) return null;
    const hour = hh === undefined ? DATE_ONLY_HOUR : Number(hh);
    const minute = mm === undefined ? 0 : Number(mm);
    if (hour > 23 || minute > 59) return null;
    return { date: zonedToUtc(Number(y), Number(m), Number(d), hour, minute, timeZone), dateOnly: hh === undefined };
  }
  if (!/^\d{4}-\d{2}-\d{2}T\d{1,2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})$/i.test(text)) return null;
  const date = new Date(text);
  return Number.isNaN(date.getTime()) ? null : { date, dateOnly: false };
}

export function cleanRepeat(value) {
  const text = String(value ?? '').trim().toLowerCase().replace(/[\s_]+/g, '-');
  if (!text || text === 'no' || text === 'never' || text === 'once') return 'none';
  if (text === 'every-other-week' || text === 'fortnightly' || text === 'every-2-weeks') return 'biweekly';
  if (text === 'annually' || text === 'every-year') return 'yearly';
  if (text === 'every-week') return 'weekly';
  return REPEATS.includes(text) ? text : null;
}

export function cleanScope(value) {
  const text = String(value ?? '').trim().toLowerCase();
  if (!text) return 'family';
  return SCOPES.includes(text) ? text : null;
}

// 'family', 'work' or 'both' (on both calendars). A task without one is family.
export function eventScope(event) {
  const scope = String(event?.scope || '');
  return scope === 'work' || scope === 'both' ? scope : 'family';
}

// One calendar's tasks: its own and those on both.
function onCalendar(event, scope) {
  const own = eventScope(event);
  return own === scope || own === 'both';
}

export function namesSofia(event) {
  return SOFIA_NAME.test([event?.title, event?.location, event?.note].filter(Boolean).join(' '));
}

function parseDate(value) {
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? null : date;
}

function durationMs(event) {
  const start = parseDate(event.start);
  const end = parseDate(event.end);
  return start && end && end > start ? end - start : 0;
}

// Every date the tasks fall on between two instants (inclusive), completed
// ones included and marked. Each occurrence:
//   { id, title, start, end, date, time, endTime, repeat, scope, completed,
//     location, note, imageUrl, sofia }
export function expandOccurrences(events, rangeStart, rangeEnd, { timeZone = organizerTimeZone(), scope = 'all' } = {}) {
  const from = rangeStart.getTime();
  const to = rangeEnd.getTime();
  const out = [];
  const list = (Array.isArray(events) ? events : [])
    .filter(event => scope === 'all' || onCalendar(event, scope));

  for (const event of list) {
    const start = parseDate(event?.start);
    if (!start || !event?.title) continue;
    const repeat = REPEATS.includes(event.repeat) ? event.repeat : 'none';
    const excluded = new Set(Array.isArray(event.excludedDates) ? event.excludedDates : []);
    const completedDates = new Set(Array.isArray(event.completedDates) ? event.completedDates : []);
    const length = durationMs(event);
    const push = when => {
      if (when.getTime() < from || when.getTime() > to) return;
      const key = dateKeyIn(when, timeZone);
      if (repeat !== 'none' && excluded.has(key)) return;
      const end = length ? new Date(when.getTime() + length) : null;
      const p = zonedParts(when, timeZone);
      const e = end ? zonedParts(end, timeZone) : null;
      const hhmm = parts => `${String(parts.hour).padStart(2, '0')}:${String(parts.minute).padStart(2, '0')}`;
      out.push({
        id: String(event.id || ''),
        title: String(event.title || ''),
        start: when.toISOString(),
        end: end ? end.toISOString() : '',
        date: key,
        time: hhmm(p),
        endDate: e ? dateKeyIn(end, timeZone) : '',
        endTime: e ? hhmm(e) : '',
        repeat,
        scope: eventScope(event),
        completed: repeat === 'none' ? Boolean(event.completed) : completedDates.has(key),
        location: String(event.location || ''),
        note: String(event.note || ''),
        imageUrl: String(event.imageUrl || ''),
        sofia: namesSofia(event)
      });
    };

    if (repeat === 'none') {
      push(start);
      continue;
    }
    // Repeats keep the task's clock time in the organizer's time zone, so a
    // daylight-saving change does not move them an hour.
    const local = zonedParts(start, timeZone);
    if (repeat === 'weekly' || repeat === 'biweekly') {
      const step = repeat === 'biweekly' ? 14 : 7;
      let index = Math.max(0, Math.floor((from - start.getTime()) / (step * 86400000)) - 1);
      for (let i = 0; i < 200; i += 1, index += 1) {
        const when = zonedToUtc(local.year, local.month, local.day + index * step, local.hour, local.minute, timeZone);
        if (when.getTime() > to) break;
        push(when);
      }
      continue;
    }
    const firstYear = zonedParts(rangeStart, timeZone).year - 1;
    const lastYear = zonedParts(rangeEnd, timeZone).year + 1;
    for (let year = Math.max(firstYear, local.year); year <= lastYear; year += 1) {
      const when = zonedToUtc(year, local.month, local.day, local.hour, local.minute, timeZone);
      if (zonedParts(when, timeZone).month !== local.month) continue; // 29 February in a common year
      if (when < start) continue;
      push(when);
    }
  }
  return out.sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
}

// Which days to read: from `from` (default today) to `to`, or `days` days on
// from `from`. Both ends inclusive, as date keys. Throws a 400 on nonsense.
export function readRange({ from, to, days } = {}, now = new Date(), timeZone = organizerTimeZone()) {
  const bad = message => Object.assign(new Error(message), { statusCode: 400 });
  const today = dateKeyIn(now, timeZone);
  const fromKey = from ? String(from).trim() : today;
  if (!isDateKey(fromKey)) throw bad('`from` must be a date like 2026-12-24.');
  let toKey;
  if (to) {
    toKey = String(to).trim();
    if (!isDateKey(toKey)) throw bad('`to` must be a date like 2026-12-31.');
  } else {
    const count = days === undefined || days === null || days === '' ? DEFAULT_DAYS : Number(days);
    if (!Number.isFinite(count) || count < 1) throw bad('`days` must be a number from 1 to 400.');
    toKey = addDays(fromKey, Math.min(MAX_DAYS, Math.round(count)) - 1);
  }
  if (dayNumber(toKey) < dayNumber(fromKey)) throw bad('`to` is before `from`.');
  if (dayNumber(toKey) - dayNumber(fromKey) + 1 > MAX_DAYS) toKey = addDays(fromKey, MAX_DAYS - 1);
  const [fy, fm, fd] = fromKey.split('-').map(Number);
  const [ty, tm, td] = toKey.split('-').map(Number);
  return {
    from: fromKey,
    to: toKey,
    today,
    start: zonedToUtc(fy, fm, fd, 0, 0, timeZone),
    end: new Date(zonedToUtc(ty, tm, td + 1, 0, 0, timeZone).getTime() - 1)
  };
}

// Sofia's days in a range, and where today stands: the period she is in now,
// or the next one (looked for up to a year on, past the range if need be).
export function sofiaDays(daughterPeriods, range) {
  const periods = daughterPeriodsInRange(daughterPeriods, range.from, range.to);
  const ahead = daughterPeriodsInRange(daughterPeriods, range.today, addDays(range.today, 366));
  const today = dayNumber(range.today);
  const current = ahead.find(p => dayNumber(p.start) <= today && dayNumber(p.end) >= today) || null;
  const next = ahead.find(p => dayNumber(p.start) > today) || null;
  const days = new Set();
  for (const p of periods) {
    for (let d = Math.max(dayNumber(p.start), dayNumber(range.from)); d <= Math.min(dayNumber(p.end), dayNumber(range.to)); d += 1) days.add(dayKey(d));
  }
  return { today: Boolean(current), current, next, periods, days };
}

// 'Sun 6 Dec 2026' (or 'Sun 6 Dec'), the same in every Node build.
function formatDay(key, withYear = true) {
  const parts = Object.fromEntries(new Intl.DateTimeFormat('en-GB', {
    timeZone: 'UTC',
    weekday: 'short',
    day: 'numeric',
    month: 'short',
    year: 'numeric'
  }).formatToParts(new Date(`${key}T12:00:00Z`)).map(part => [part.type, part.value]));
  return [parts.weekday, parts.day, parts.month, withYear ? parts.year : ''].filter(Boolean).join(' ');
}

function formatPeriod(p) {
  const span = p.start === p.end ? formatDay(p.start) : `${formatDay(p.start, p.start.slice(0, 4) !== p.end.slice(0, 4))} – ${formatDay(p.end)}`;
  const nights = dayNumber(p.end) - dayNumber(p.start);
  const notes = [nights ? `${nights + 1} days` : '1 day'];
  if (p.changed) notes.push('moved by hand');
  if (p.added) notes.push('added by hand');
  return `${span} (${notes.join(', ')})`;
}

function oneLine(text) {
  return String(text || '').replace(/\s+/g, ' ').trim();
}

function occurrenceLine(o) {
  const time = o.endTime ? `${o.time}–${o.endDate && o.endDate !== o.date ? `${formatDay(o.endDate, false)} ` : ''}${o.endTime}` : o.time;
  const tags = [];
  if (o.scope === 'work') tags.push('work');
  if (o.scope === 'both') tags.push('family + work');
  if (o.repeat !== 'none') tags.push({ weekly: 'repeats weekly', biweekly: 'repeats every other week', yearly: 'repeats yearly' }[o.repeat]);
  if (o.completed) tags.push('done');
  if (o.sofia) tags.push('Sofia');
  let line = `- ${time} ${oneLine(o.title)}`;
  if (o.location) line += ` @ ${oneLine(o.location)}`;
  if (tags.length) line += ` [${tags.join(', ')}]`;
  if (o.note) line += ` — ${oneLine(o.note)}`;
  return `${line} (id: ${o.id}${o.imageUrl ? ', has a picture' : ''})`;
}

const SCOPE_TEXT = { all: 'family and work tasks', family: 'the family calendar only', work: 'the work calendar only' };

// The read as text an AI (or a person) can take in at a glance. Markdown.
export function overviewText({ occurrences, sofia, range, scope, now, timeZone, link }) {
  const p = zonedParts(now, timeZone);
  const clock = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  const lines = [
    '# HomeDash calendar',
    '',
    `Now: ${formatDay(range.today)} ${clock} (${timeZone}). All times are local ${timeZone} time.`,
    `Showing ${formatDay(range.from)} to ${formatDay(range.to)} · ${SCOPE_TEXT[scope] || SCOPE_TEXT.all}.`,
    '',
    "## Sofia's days",
    '',
    "Sofia's days are the days Sofia stays here: the day she arrives and the day she goes back both count.",
    ''
  ];
  if (sofia.current) lines.push(`- Today is one of Sofia's days: ${formatPeriod(sofia.current)}.`);
  else lines.push(`- Today is not one of Sofia's days.${sofia.next ? ` Next: ${formatPeriod(sofia.next)}.` : ''}`);
  if (sofia.periods.length) {
    lines.push('', 'In this range:');
    for (const period of sofia.periods) lines.push(`- ${formatPeriod(period)}`);
  } else {
    lines.push('- None in this range.');
  }

  lines.push('', '## Events', '');
  if (!occurrences.length) lines.push('No events in this range.');
  const byDay = new Map();
  for (const o of occurrences) {
    if (!byDay.has(o.date)) byDay.set(o.date, []);
    byDay.get(o.date).push(o);
  }
  for (const [key, list] of byDay) {
    const marks = [];
    if (key === range.today) marks.push('today');
    if (sofia.days.has(key)) marks.push("Sofia's day");
    lines.push(`### ${formatDay(key)}${marks.length ? ` · ${marks.join(' · ')}` : ''}`);
    for (const o of list) lines.push(occurrenceLine(o));
    lines.push('');
  }

  if (link) lines.push('', ...helpLines(link));
  return `${lines.join('\n').replace(/\n{3,}/g, '\n\n').trim()}\n`;
}

// How to read more, and - with the write key - how to add. `link` is
// { base, key, canWrite }: the URL of this endpoint and the key in use.
export function helpLines({ base, key, canWrite }) {
  const at = params => `${base}?${new URLSearchParams({ key, ...params }).toString().replace(/%3A/gi, ':').replace(/%2F/gi, '/')}`;
  const lines = [
    '## Using this link',
    '',
    `- Other days: add \`from\` and \`to\` (YYYY-MM-DD) or \`days\` (up to ${MAX_DAYS}). Example: ${at({ from: '2027-01-01', days: '14' })}`,
    '- Only one calendar: `scope=family` or `scope=work` (default: both). Tasks on both calendars show in either.',
    '- JSON instead of text: `format=json`.'
  ];
  if (!canWrite) {
    lines.push('- This key can only read. Adding and deleting need the write key.');
    return lines;
  }
  lines.push(
    '',
    '## Adding (this key can write)',
    '',
    'Add an event by opening a link (for AIs that can only open links):',
    '',
    at({ action: 'add', title: 'Dentist', start: '2026-12-05T14:00', end: '2026-12-05T15:00', location: 'Storgata 3', image: 'https://example.com/photo.jpg' }),
    '',
    'or by POSTing JSON to the same URL: {"title": "...", "start": "...", "end": "...", "location": "...", "note": "...", "repeat": "none|weekly|biweekly|yearly", "scope": "family|work|both", "imageUrl": "https://...", "imageBase64": "<base64 or data: URI>"}.',
    '',
    `- \`start\`/\`end\` without an offset are local ${organizerTimeZone()} time. A date alone is put at ${String(DATE_ONLY_HOUR).padStart(2, '0')}:00.`,
    '- Only `title` and `start` are needed. `scope` defaults to family; `both` puts it on the family and the work calendar. A family event that names Sofia and falls in work hours (Monday to Friday, 08:00–16:00) goes on both by itself. Adding the same title at the same time again changes nothing.',
    '- Pictures: JPEG, PNG, WebP or GIF up to 4 MB, from a public URL (`image`/`imageUrl`) or as base64 (`imageBase64`, POST only). A task without one may get a stock picture by its title.',
    `- A picture for a task already there: ${at({ action: 'picture', id: '<id>', image: 'https://example.com/photo.jpg' })} (or POST {"action": "picture", "id": "...", "imageUrl": "..."}).`,
    '',
    '## Deleting (this key can write)',
    '',
    `- Delete a task by its id from the read: ${at({ action: 'delete', id: '<id>' })} (or POST {"action": "delete", "id": "..."}, or an HTTP DELETE to this URL with \`&id=...\`).`,
    `- A repeating task needs one more word: \`date=YYYY-MM-DD\` deletes only that date, \`series=1\` deletes every date. Example: ${at({ action: 'delete', id: '<id>', date: '2026-12-07' })}`,
    '- A read right after a delete can still show the task for up to a minute. Deleting it again then answers that no task has that id: it is gone.',
    '',
    '## Suggesting (this key can write)',
    '',
    '- Adding (above) is for plans somebody has confirmed. A tip nobody has said yes to yet (NIO Day, a big game night) is suggested instead: it waits in the private Kalenderforslag list on the wall, and only becomes a family event when somebody picks it there and presses "Legg til valgte". No invitation or email is sent.',
    `- POST {"action": "suggest", "title": "...", "start": "...", "end": "...", "location": "...", "why": "why it is worth adding", "url": "https://... (public page)", "imageUrl": "https://... (public picture)", "expires": "..."} or open ${at({ action: 'suggest', title: 'NIO Day', start: '2027-01-09T19:00', why: 'The yearly NIO launch event', url: 'https://example.com/event' })}`,
    '- `title`, `start` and `why` are needed. The same event again changes nothing, whatever became of it (a dismissed tip stays dismissed): the same name, ignoring case, punctuation and the year, starting at most two hours apart, or on the same day when either has no time. A different day, or more than two hours apart, is a new tip. A tip already in the calendar is not suggested.',
    `- What became of them (pending, approved with the event id, dismissed, expired): ${at({ action: 'suggestions' })}`,
    '',
    '- MCP: this URL is also an MCP server (Streamable HTTP) with the tools get_calendar, get_sofia_days, add_event, set_event_picture, delete_event, suggest_event and list_suggestions.'
  );
  return lines;
}

// The same read as JSON.
export function overviewJson({ occurrences, sofia, range, scope, now, timeZone }) {
  return {
    calendar: 'HomeDash',
    timeZone,
    now: now.toISOString(),
    today: range.today,
    range: { from: range.from, to: range.to },
    scope,
    sofia: {
      today: sofia.today,
      current: sofia.current,
      next: sofia.next,
      periods: sofia.periods,
      days: [...sofia.days].sort()
    },
    events: occurrences.map(o => ({ ...o, sofiaDay: sofia.days.has(o.date) }))
  };
}

// The task an AI asked for, checked, in the shape /api/events takes. Throws a
// 400 that says what is wrong. Returns { event, notes } where notes are things
// worth telling the AI (a date with no time, a title cut short).
export function taskFromInput(input, timeZone = organizerTimeZone()) {
  const bad = message => Object.assign(new Error(message), { statusCode: 400 });
  const source = input && typeof input === 'object' ? input : {};
  const notes = [];
  const title = oneLine(source.title);
  if (!title) throw bad('`title` is required.');
  if (title.length > 80) notes.push('The title was cut to 80 characters.');
  const start = parseWhen(source.start, timeZone);
  if (!start) throw bad('`start` is required, as a date and time like 2026-12-05T14:00 (local time) or 2026-12-05.');
  if (start.dateOnly) notes.push(`No time was given, so it is at ${String(DATE_ONLY_HOUR).padStart(2, '0')}:00.`);
  let end = null;
  if (source.end !== undefined && source.end !== null && String(source.end).trim()) {
    end = parseWhen(source.end, timeZone);
    if (!end) throw bad('`end` must be a date and time like 2026-12-05T15:00.');
    if (end.date <= start.date) throw bad('`end` must be after `start`.');
  }
  const repeat = cleanRepeat(source.repeat);
  if (!repeat) throw bad('`repeat` must be none, weekly, biweekly or yearly.');
  const scope = cleanScope(source.scope);
  if (!scope) throw bad('`scope` must be family, work or both.');
  const location = oneLine(source.location);
  const note = String(source.note ?? '').trim();
  if (location.length > 90) notes.push('The location was cut to 90 characters.');
  if (note.length > 300) notes.push('The note was cut to 300 characters.');
  return {
    event: {
      title: title.slice(0, 80),
      start: start.date.toISOString(),
      end: end ? end.date.toISOString() : '',
      repeat,
      scope,
      location: location.slice(0, 90),
      note: note.slice(0, 300)
    },
    notes
  };
}

// An add that is already there: same title (any case), same start, same
// calendar. A retried or repeated add then changes nothing.
export function findSameTask(events, task) {
  const title = oneLine(task.title).toLowerCase();
  const at = Date.parse(task.start);
  return (Array.isArray(events) ? events : []).find(event => oneLine(event?.title).toLowerCase() === title
    && Date.parse(event?.start) === at
    && eventScope(event) === task.scope) || null;
}

// What an added or changed task reads as, for the reply.
export function describeTask(event, timeZone = organizerTimeZone()) {
  const start = new Date(event.start);
  const p = zonedParts(start, timeZone);
  const time = `${String(p.hour).padStart(2, '0')}:${String(p.minute).padStart(2, '0')}`;
  const end = event.end ? zonedParts(event.end, timeZone) : null;
  const span = end ? `${time}–${String(end.hour).padStart(2, '0')}:${String(end.minute).padStart(2, '0')}` : time;
  const bits = [`${oneLine(event.title)}, ${formatDay(dateKeyIn(start, timeZone))} ${span}`];
  if (event.location) bits.push(`@ ${oneLine(event.location)}`);
  bits.push(`(${eventScope(event) === 'both' ? 'family + work' : eventScope(event)}${event.repeat && event.repeat !== 'none' ? `, repeats ${event.repeat}` : ''})`);
  return bits.join(' ');
}
