// Calendar suggestions: proactive tips an AI puts forward (NIO Day, a big
// game night) that only become calendar events once somebody picks them on
// the wall or the phone and presses "Legg til valgte".
//
// They are kept apart from the calendar on purpose:
//
// - A plan somebody has confirmed ("I'm going") is added straight to the
//   calendar through the AI link's `add`, as before. Only tips go here.
// - The queue is NOT in events.json. events.json is public to read (the store's
//   address reaches every screen through `versionUrl`), and a tip, its reason
//   and the links behind it are nobody else's business. The queue is a blob of
//   its own, sealed with AES-256-GCM (see _suggestion-store.js), and is only
//   read out to the admin PIN and the AI write key.
// - Nothing here sends anything: no invitation, no email, no Google. An
//   approved tip becomes a family event marked `homeOnly`, which keeps it out
//   of the email digests and the TV album as well.
//
// Stored shape (inside the seal):
//   { v: 1, updatedAt, items: { '<id>': Suggestion } }
//   Suggestion = { id, eventId, title, start, end, dateOnly, location, why,
//                  url, imageUrl, expiresAt, status, createdAt, decidedAt,
//                  linkedEventId }
//   status: 'pending' | 'approved' | 'dismissed'
//
// The id is worked out from the title and the start, so the same tip sent
// twice is one tip, and `eventId` from the id, so approving it twice, or
// retrying an approval that half went through, can only ever make one event.
//
// Everything here is pure: no Blob calls and no clock of its own (`now` is
// passed in), so it runs under plain node for testing.
import crypto from 'node:crypto';
import { parseWhen, dateKeyIn, zonedToUtc, organizerTimeZone } from './_ai-calendar.js';

export const SUGGESTION_MAX_PENDING = 100;
export const SUGGESTION_MAX_ITEMS = 400;
export const SUGGESTION_MAX_BATCH = 50;
export const SUGGESTION_MAX_TITLE = 80;
export const SUGGESTION_MAX_WHY = 500;
export const SUGGESTION_MAX_LOCATION = 90;
export const SUGGESTION_MAX_URL = 1000;
// A tip that was approved or turned down is remembered this long, so the AI
// suggesting it again does not bring it back.
export const SUGGESTION_KEEP_DECIDED_MS = 120 * 24 * 60 * 60 * 1000;
// A tip whose time has passed is hidden at once and forgotten after this.
export const SUGGESTION_KEEP_EXPIRED_MS = 30 * 24 * 60 * 60 * 1000;

const STATUSES = new Set(['pending', 'approved', 'dismissed']);
const ID = /^sg[0-9a-f]{16}$/;
const EVENT_ID = /^sugg-[0-9a-f]{16}$/;
const ISO = /^\d{4}-\d{2}-\d{2}T/;

function bad(message, status = 400) {
  return Object.assign(new Error(message), { statusCode: status });
}

function oneLine(value) {
  return String(value ?? '').replace(/\s+/g, ' ').trim();
}

function cleanStamp(value) {
  const text = String(value || '').trim();
  return ISO.test(text) && Number.isFinite(Date.parse(text)) ? new Date(text).toISOString() : '';
}

// Is this a host anybody on the internet can reach? Links to a private or
// local address are refused: the wall would open them, and the server fetches
// the picture when the tip is approved.
export function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  if (!host.includes('.') && !host.includes(':')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (host.includes(':')) return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:');
  return false;
}

// A public web address, or '' for none. Throws a 400 naming the field when it
// is something else: a tip with a link that cannot be opened is worth less
// than one with none, and the AI should hear about it.
export function cleanPublicUrl(value, field = 'url') {
  const text = String(value ?? '').trim();
  if (!text) return '';
  if (text.length > SUGGESTION_MAX_URL) throw bad(`\`${field}\` is too long (at most ${SUGGESTION_MAX_URL} characters).`);
  let url;
  try {
    url = new URL(text);
  } catch {
    throw bad(`\`${field}\` must be a web address starting with https://.`);
  }
  if (!['https:', 'http:'].includes(url.protocol)) throw bad(`\`${field}\` must start with https:// or http://.`);
  if (url.username || url.password) throw bad(`\`${field}\` must not carry a user name or password.`);
  if (isPrivateHost(url.hostname)) throw bad(`\`${field}\` points at a private address.`);
  return url.toString();
}

// The id a tip is known by: the same title (any case, any spacing) at the
// same instant is the same tip.
export function suggestionId(title, startIso) {
  const key = `${oneLine(title).toLowerCase()}|${new Date(startIso).toISOString()}`;
  return `sg${crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16)}`;
}

// The id the calendar event gets when the tip is approved. Fixed in advance,
// so whatever happens between the calendar write and the queue write, a retry
// finds the event already there instead of adding a second one.
export function eventIdFor(id) {
  return `sugg-${String(id).slice(2)}`;
}

// The end of the day `instant` falls on, in the organizer's time zone.
function endOfLocalDay(instant, timeZone) {
  const [y, m, d] = dateKeyIn(instant, timeZone).split('-').map(Number);
  return new Date(zonedToUtc(y, m, d + 1, 0, 0, timeZone).getTime() - 1000);
}

// When a tip stops being worth showing: the `expires` the AI gave, else its
// end, else - with no end - the end of the day it starts on.
export function expiryFor({ start, end, expires }, timeZone = organizerTimeZone()) {
  if (expires) return new Date(expires).toISOString();
  if (end) return new Date(end).toISOString();
  return endOfLocalDay(new Date(start), timeZone).toISOString();
}

// A tip, checked: one an AI sent through /api/ai, or one sent to
// /api/suggestions with the admin PIN (`suggest`). Throws a 400
// that says what is wrong. Returns { suggestion, notes }; notes are things
// worth telling the sender.
export function suggestionFromInput(input, now = new Date(), timeZone = organizerTimeZone()) {
  const source = input && typeof input === 'object' ? input : {};
  const notes = [];
  const title = oneLine(source.title ?? source.name);
  if (!title) throw bad('`title` is required: the name of the event.');
  if (title.length > SUGGESTION_MAX_TITLE) notes.push(`The title was cut to ${SUGGESTION_MAX_TITLE} characters.`);
  const start = parseWhen(source.start, timeZone);
  if (!start) throw bad('`start` is required, as a date and time like 2027-01-09T19:00 (local time) or 2027-01-09.');
  if (start.dateOnly) notes.push('No time was given, so it shows without one and is put at 09:00 if it is added.');
  let end = null;
  if (source.end !== undefined && source.end !== null && String(source.end).trim()) {
    end = parseWhen(source.end, timeZone);
    if (!end) throw bad('`end` must be a date and time like 2027-01-09T22:00.');
    if (end.date <= start.date) throw bad('`end` must be after `start`.');
  }
  let expires = null;
  const expiresInput = source.expires ?? source.expiresAt ?? source.expires_at;
  if (expiresInput !== undefined && expiresInput !== null && String(expiresInput).trim()) {
    expires = parseWhen(expiresInput, timeZone);
    if (!expires) throw bad('`expires` must be a date and time like 2027-01-02T23:59.');
  }
  const why = String(source.why ?? source.reason ?? '').replace(/\r\n?/g, '\n').trim();
  if (!why) throw bad('`why` is required: one or two sentences on why this is worth adding.');
  if (why.length > SUGGESTION_MAX_WHY) notes.push(`The reason was cut to ${SUGGESTION_MAX_WHY} characters.`);
  const location = oneLine(source.location);
  if (location.length > SUGGESTION_MAX_LOCATION) notes.push(`The location was cut to ${SUGGESTION_MAX_LOCATION} characters.`);
  const url = cleanPublicUrl(source.url ?? source.link, 'url');
  const imageUrl = cleanPublicUrl(source.imageUrl ?? source.image_url ?? source.image, 'image');
  if (source.scope !== undefined && String(source.scope).trim() && String(source.scope).trim().toLowerCase() !== 'family') {
    notes.push('Suggestions always go to the family calendar when they are added; `scope` was ignored.');
  }
  const startIso = start.date.toISOString();
  const endIso = end ? end.date.toISOString() : '';
  const expiresAt = expiryFor({ start: startIso, end: endIso, expires: expires ? expires.date : null }, timeZone);
  if (Date.parse(expiresAt) <= now.getTime()) throw bad('That is already over (its end, or the end of its day, has passed). Nothing was suggested.');
  const id = suggestionId(title.slice(0, SUGGESTION_MAX_TITLE), startIso);
  return {
    suggestion: {
      id,
      eventId: eventIdFor(id),
      title: title.slice(0, SUGGESTION_MAX_TITLE),
      start: startIso,
      end: endIso,
      dateOnly: start.dateOnly,
      location: location.slice(0, SUGGESTION_MAX_LOCATION),
      why: why.slice(0, SUGGESTION_MAX_WHY),
      url,
      imageUrl,
      expiresAt,
      status: 'pending',
      createdAt: now.toISOString(),
      decidedAt: '',
      linkedEventId: ''
    },
    notes
  };
}

function cleanItem(value) {
  if (!value || typeof value !== 'object') return null;
  const id = String(value.id || '');
  if (!ID.test(id)) return null;
  const title = oneLine(value.title).slice(0, SUGGESTION_MAX_TITLE);
  const start = cleanStamp(value.start);
  if (!title || !start) return null;
  const end = cleanStamp(value.end);
  let url = '';
  let imageUrl = '';
  try { url = cleanPublicUrl(value.url, 'url'); } catch {}
  try { imageUrl = cleanPublicUrl(value.imageUrl, 'image'); } catch {}
  const status = STATUSES.has(value.status) ? value.status : 'pending';
  const linked = String(value.linkedEventId || '').slice(0, 80);
  return {
    id,
    eventId: EVENT_ID.test(String(value.eventId || '')) ? String(value.eventId) : eventIdFor(id),
    title,
    start,
    end: end && Date.parse(end) > Date.parse(start) ? end : '',
    dateOnly: value.dateOnly === true,
    location: oneLine(value.location).slice(0, SUGGESTION_MAX_LOCATION),
    why: String(value.why ?? '').trim().slice(0, SUGGESTION_MAX_WHY),
    url,
    imageUrl,
    expiresAt: cleanStamp(value.expiresAt) || expiryFor({ start, end }),
    status,
    createdAt: cleanStamp(value.createdAt),
    decidedAt: cleanStamp(value.decidedAt),
    linkedEventId: status === 'approved' ? linked : ''
  };
}

export function emptyQueue() {
  return { v: 1, updatedAt: '', items: {} };
}

export function normalizeQueue(value) {
  const queue = emptyQueue();
  if (!value || typeof value !== 'object') return queue;
  queue.updatedAt = cleanStamp(value.updatedAt);
  const items = value.items && typeof value.items === 'object' && !Array.isArray(value.items) ? value.items : {};
  for (const [key, raw] of Object.entries(items)) {
    const item = cleanItem({ ...raw, id: raw?.id || key });
    if (item && item.id === key) queue.items[key] = item;
  }
  return queue;
}

function copyQueue(queue) {
  const next = normalizeQueue(queue);
  return { ...next, items: { ...next.items } };
}

export function isExpired(item, now = new Date()) {
  return Date.parse(item?.expiresAt || '') <= now.getTime();
}

// What the lists show: tips nobody has decided on yet whose time has not
// passed, soonest first.
export function visibleSuggestions(queue, now = new Date()) {
  return Object.values(normalizeQueue(queue).items)
    .filter(item => item.status === 'pending' && !isExpired(item, now))
    .sort((a, b) => a.start.localeCompare(b.start) || a.title.localeCompare(b.title));
}

// Forgets what is no longer worth keeping: decided tips after a while, expired
// ones a while after their time, and - past the cap - the ones whose time is
// longest gone, then the oldest decisions.
//
// A decided tip is kept for 120 days after the decision AND until 30 days
// after its own time, whichever is later. It used to go 120 days after the
// decision even when its date was still ahead, so a tip turned down in
// January for December could be suggested again, as new, in the autumn.
export function pruneQueue(queue, now = new Date()) {
  const next = copyQueue(queue);
  const at = now.getTime();
  const pastItsTime = item => at - Date.parse(item.expiresAt) > SUGGESTION_KEEP_EXPIRED_MS;
  for (const [id, item] of Object.entries(next.items)) {
    const decided = item.status !== 'pending';
    if (decided && at - Date.parse(item.decidedAt || item.createdAt || 0) > SUGGESTION_KEEP_DECIDED_MS && pastItsTime(item)) delete next.items[id];
    else if (!decided && pastItsTime(item)) delete next.items[id];
  }
  const ids = Object.keys(next.items);
  if (ids.length > SUGGESTION_MAX_ITEMS) {
    const order = id => {
      const item = next.items[id];
      return isExpired(item, now) ? `0${item.expiresAt}` : `1${item.decidedAt || item.createdAt}`;
    };
    const removable = ids
      .filter(id => next.items[id].status !== 'pending' || isExpired(next.items[id], now))
      .sort((a, b) => order(a).localeCompare(order(b)));
    for (const id of removable.slice(0, ids.length - SUGGESTION_MAX_ITEMS)) delete next.items[id];
  }
  return next;
}

// --- The same event, sent again a little differently ----------------------
//
// The id only catches the same title (any case, any spacing) at the same
// instant. An AI asked again a week later words and times things a little
// differently: "NIO Day 2027", "NIO Day – Oslo", a zero-width space it picked
// up somewhere, 19:00:30 instead of 19:00, 19:00 Oslo time written as 19:00
// UTC, or no time at all. Each of those used to be a new tip, so one that had
// been turned down came back looking the same. The id is left as it is (it
// names the event an approval makes); this is a second, looser check, made
// when a tip comes in, against every tip still remembered, whatever became of
// it.
//
// Two tips are the same event when their names match and their times match:
//
//   names  - compared as words, ignoring case, accents, punctuation, dashes,
//            quotes, emoji and invisible characters, and the event's own year
//            ("NIO Day 2027" in 2027). The same words, or the same letters run
//            together ("Esport-finale"/"Esportfinale"), or one name inside the
//            other with at most two words more ("NIO Day"/"NIO Day Oslo",
//            shorter one at least two words), or one letter off in a name of
//            eight letters or more. Numbers must match exactly, so "Runde 3"
//            is not "Runde 4" and "Day 2" is not "Day".
//   times  - both with a time: starting at most two hours apart (this covers
//            seconds, doors-versus-show, and Oslo time sent as UTC, which is
//            one hour off in winter and two in summer). One or both without a
//            time: the same day in Oslo.
//
// Anything else is a different tip: the same name on another day (a weekly
// game night), or the same day more than two hours apart (an afternoon and an
// evening showing).
export const SAME_EVENT_WINDOW_MS = 2 * 60 * 60 * 1000;

function nameWords(title, year) {
  const words = String(title ?? '')
    .normalize('NFKD')
    .replace(/\p{Cf}+/gu, '')
    .replace(/\p{M}+/gu, '')
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, ' ')
    .trim()
    .split(' ')
    .filter(Boolean);
  const kept = words.filter(word => word !== String(year));
  return kept.length ? kept : words;
}

function oneEditApart(a, b) {
  if (a === b) return true;
  if (Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && i < b.length && a[i] === b[i]) i += 1;
  if (a.length === b.length) return a.slice(i + 1) === b.slice(i + 1);
  return a.length > b.length ? a.slice(i + 1) === b.slice(i) : a.slice(i) === b.slice(i + 1);
}

export function sameEventName(a, b, year = '') {
  const x = nameWords(a, year);
  const y = nameWords(b, year);
  if (!x.length || !y.length) return false;
  const numbers = words => words.filter(word => /\p{N}/u.test(word)).sort().join(' ');
  if (numbers(x) !== numbers(y)) return false;
  if (x.join(' ') === y.join(' ')) return true;
  const runX = x.join('');
  const runY = y.join('');
  if (runX === runY) return true;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  if (short.length >= 2 && long.length - short.length <= 2 && short.every(word => long.includes(word))) return true;
  return Math.min(runX.length, runY.length) >= 8 && oneEditApart(runX, runY);
}

export function sameEventTime(a, b, timeZone = organizerTimeZone()) {
  const startA = Date.parse(a?.start);
  const startB = Date.parse(b?.start);
  if (!Number.isFinite(startA) || !Number.isFinite(startB)) return false;
  if (a.dateOnly || b.dateOnly) return dateKeyIn(new Date(startA), timeZone) === dateKeyIn(new Date(startB), timeZone);
  return Math.abs(startA - startB) <= SAME_EVENT_WINDOW_MS;
}

// The remembered tip that is this one sent again, if any: the exact id first,
// else the closest in time among the near ones, a decided one before one that
// is still waiting (so a tip turned down stays turned down).
export function findSameSuggestion(queue, suggestion, timeZone = organizerTimeZone()) {
  const items = normalizeQueue(queue).items;
  if (items[suggestion?.id]) return { item: items[suggestion.id], match: 'same' };
  const start = Date.parse(suggestion?.start);
  if (!Number.isFinite(start)) return null;
  const year = dateKeyIn(new Date(start), timeZone).slice(0, 4);
  const near = Object.values(items)
    .filter(item => sameEventTime(item, suggestion, timeZone) && sameEventName(item.title, suggestion.title, year))
    .sort((a, b) => Number(a.status === 'pending') - Number(b.status === 'pending')
      || Math.abs(Date.parse(a.start) - start) - Math.abs(Date.parse(b.start) - start)
      || a.id.localeCompare(b.id));
  return near.length ? { item: near[0], match: 'near' } : null;
}

// Puts a checked tip in the queue. The same tip again changes nothing,
// whatever became of it: a tip that was turned down does not come back
// because the AI thought of it twice, worded a little differently or at a
// slightly different time (see findSameSuggestion).
// Returns { queue, status: 'added' | 'exists', item, match? }.
export function addSuggestion(queue, suggestion, now = new Date(), timeZone = organizerTimeZone()) {
  const next = pruneQueue(queue, now);
  const existing = findSameSuggestion(next, suggestion, timeZone);
  if (existing) return { queue: next, status: 'exists', item: existing.item, match: existing.match };
  const pending = Object.values(next.items).filter(item => item.status === 'pending' && !isExpired(item, now)).length;
  if (pending >= SUGGESTION_MAX_PENDING) {
    throw bad(`There are already ${SUGGESTION_MAX_PENDING} suggestions waiting. Nothing was added; wait until some are handled.`, 409);
  }
  const item = cleanItem(suggestion);
  if (!item) throw bad('That suggestion could not be stored.');
  next.items[item.id] = item;
  return { queue: next, status: 'added', item };
}

// The ids a request names: a list of distinct, well-formed ids. Throws a 400.
export function cleanIds(value) {
  const list = Array.isArray(value) ? value : value === undefined || value === null ? [] : [value];
  const ids = [...new Set(list.map(id => String(id || '').trim()))];
  if (!ids.length) throw bad('Pick at least one suggestion.');
  if (ids.length > SUGGESTION_MAX_BATCH) throw bad(`At most ${SUGGESTION_MAX_BATCH} suggestions at a time.`);
  for (const id of ids) if (!ID.test(id)) throw bad(`"${id.slice(0, 40)}" is not a suggestion id.`);
  return ids;
}

// Sorts the picked ids into what approving them means right now:
//   add      - waiting and still current: becomes an event
//   already  - approved before (a retry, or a second screen): nothing to do
//   expired / dismissed / missing - left alone, and said so
export function planApproval(queue, ids, now = new Date()) {
  const items = normalizeQueue(queue).items;
  const plan = { add: [], results: {} };
  for (const id of ids) {
    const item = items[id];
    if (!item) plan.results[id] = { id, status: 'missing' };
    else if (item.status === 'approved') plan.results[id] = { id, status: 'already', title: item.title, eventId: item.linkedEventId || item.eventId };
    else if (item.status === 'dismissed') plan.results[id] = { id, status: 'dismissed', title: item.title };
    else if (isExpired(item, now)) plan.results[id] = { id, status: 'expired', title: item.title };
    else plan.add.push(item);
  }
  return plan;
}

// The calendar event that already is this tip, if any: the same title (any
// case, spaces folded) at the same moment, on the family calendar. Such a tip
// is not suggested, since there is nothing left to say yes to.
export function findSameEvent(events, suggestion) {
  const title = oneLine(suggestion?.title).toLowerCase();
  const start = Date.parse(suggestion?.start);
  if (!title || !Number.isFinite(start)) return null;
  return (Array.isArray(events) ? events : []).find(event => String(event?.scope || 'family') !== 'work'
    && oneLine(event?.title).toLowerCase() === title
    && Date.parse(event?.start) === start) || null;
}

// The calendar event an approved tip becomes. Family only, no reminder, no
// repeat, and `homeOnly`, which keeps it out of the email digests and the TV
// album. The note carries the public link (the calendar makes it clickable);
// the reason stays in the queue, since events.json is public to read.
export function eventPayloadFor(item) {
  return {
    id: item.eventId,
    title: item.title,
    start: item.start,
    end: item.end || '',
    location: item.location || '',
    note: item.url ? item.url.slice(0, 300) : '',
    repeat: 'none',
    scope: 'family',
    homeOnly: true
  };
}

// Marks tips approved, each with the event it became (its own, or one with the
// same title and time that was in the calendar already). Only tips still
// waiting change; an approved one keeps the event it has.
export function markApproved(queue, linked, now = new Date()) {
  const next = copyQueue(queue);
  for (const [id, eventId] of Object.entries(linked || {})) {
    const item = next.items[id];
    if (!item || item.status !== 'pending') continue;
    next.items[id] = { ...item, status: 'approved', decidedAt: now.toISOString(), linkedEventId: String(eventId || item.eventId).slice(0, 80) };
  }
  return next;
}

export function approvalSurvived(queue, linked) {
  const items = normalizeQueue(queue).items;
  return Object.keys(linked || {}).every(id => !items[id] || items[id].status !== 'pending');
}

// Turns tips down. Only waiting ones change, so a tip approved on another
// screen meanwhile stays approved. Returns { queue, results }.
export function markDismissed(queue, ids, now = new Date()) {
  const next = copyQueue(queue);
  const results = {};
  for (const id of ids) {
    const item = next.items[id];
    if (!item) results[id] = { id, status: 'missing' };
    else if (item.status === 'approved') results[id] = { id, status: 'already-approved', title: item.title };
    else if (item.status === 'dismissed') results[id] = { id, status: 'dismissed', title: item.title };
    else {
      next.items[id] = { ...item, status: 'dismissed', decidedAt: now.toISOString() };
      results[id] = { id, status: 'dismissed', title: item.title };
    }
  }
  return { queue: next, results };
}

export function dismissalSurvived(queue, ids) {
  const items = normalizeQueue(queue).items;
  return ids.every(id => !items[id] || items[id].status !== 'pending');
}

// What a screen gets for a tip: what it shows, nothing else.
export function clientView(item) {
  return {
    id: item.id,
    title: item.title,
    start: item.start,
    end: item.end,
    dateOnly: item.dateOnly,
    location: item.location,
    why: item.why,
    url: item.url,
    imageUrl: item.imageUrl,
    expiresAt: item.expiresAt,
    createdAt: item.createdAt
  };
}

// What the AI gets back when it lists the queue: enough to see what became of
// each tip it sent.
export function aiView(item, now = new Date()) {
  return {
    id: item.id,
    title: item.title,
    start: item.start,
    end: item.end,
    status: item.status === 'pending' && isExpired(item, now) ? 'expired' : item.status,
    createdAt: item.createdAt,
    decidedAt: item.decidedAt,
    eventId: item.status === 'approved' ? item.linkedEventId || item.eventId : ''
  };
}
