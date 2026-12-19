// Calendar suggestions for the wall and the phone: /api/suggestions
//
//   GET  /api/suggestions                          the tips waiting, soonest first
//   POST /api/suggestions {action: "suggest", title, start, why, ...}
//                                                  put a new tip in the queue (no form on the screens)
//   POST /api/suggestions {action: "approve", ids} add the picked tips to the calendar
//   POST /api/suggestions {action: "dismiss", ids} turn tips down
//
// Every request needs the admin PIN (X-Admin-Pin), like every save. A tip comes
// into the queue either from an AI through /api/ai (action=suggest, with the
// write key) or from anyone with the PIN through "suggest" here: the same
// checks, the same queue (enqueueSuggestion). See _suggestions.js for what a
// tip is and _suggestion-store.js for where they are kept.
//
// Approving is two writes in two documents: the events go into events.json
// (through /api/events itself, in this process, with every guard a save from
// the phone gets) and then the tips are marked approved in the queue. Each
// event's id is fixed by its tip, and /api/events never changes an event that
// is there, so a retry after the first write and before the second - or the
// same approval from two screens - finds the events in place and adds none.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import eventsHandler from '../events.js';
import { storePicture } from '../ai/index.js';
import {
  cleanIds,
  planApproval,
  eventPayloadFor,
  markApproved,
  approvalSurvived,
  markDismissed,
  dismissalSurvived,
  visibleSuggestions,
  clientView,
  aiView
} from '../_suggestions.js';
import { readQueue, loadQueueForList, mutateQueue, suggestionsMarkerUrl, enqueueSuggestion } from '../_suggestion-store.js';

const MAX_BODY_BYTES = 64 * 1024;

function httpError(status, message, extra = {}) {
  return Object.assign(new Error(message), { statusCode: status, ...extra });
}

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  // Private to the PIN: never kept by a browser or a CDN.
  res.setHeader('Cache-Control', 'no-store, private');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(httpError(413, 'That is too much to send at once.'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

function samePin(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function verifyAdmin(req) {
  const pin = String(process.env.ADMIN_PIN || '');
  if (!pin) throw httpError(500, 'ADMIN_PIN is missing. Add it in Vercel environment variables.');
  const given = req.headers['x-admin-pin'];
  if (typeof given !== 'string' || !given || !samePin(given, pin)) throw httpError(401, 'Wrong admin PIN.');
}

// Runs /api/events in this process, as the phone would call it with the PIN.
async function callEvents(method, { search = '', body } = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(text ? [text] : []);
  req.method = method;
  req.url = `/api/events${search}`;
  req.headers = { host: 'localhost', 'content-type': 'application/json', 'x-admin-pin': process.env.ADMIN_PIN || '' };
  let raw = '';
  const res = {
    statusCode: 200,
    setHeader() {},
    getHeader() { return undefined; },
    end(chunk) { if (chunk !== undefined && chunk !== null) raw += String(chunk); }
  };
  await eventsHandler(req, res);
  let payload = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch {}
  return { status: res.statusCode, payload };
}

function listPayload(queue, now = new Date()) {
  const suggestions = visibleSuggestions(queue, now).map(clientView);
  return { suggestions, count: suggestions.length, markerUrl: suggestionsMarkerUrl() };
}

async function approve(ids) {
  const now = new Date();
  const current = await readQueue({ attempts: 3 });
  if (!current.fresh) throw httpError(503, 'The suggestion store is still catching up with a recent change. Nothing was added; try again in a few seconds.');
  const plan = planApproval(current.queue, ids, now);

  // A picture is copied into the store like an AI-added task's, named by its
  // bytes, so trying again stores it once. One that cannot be fetched does not
  // hold the tip back: it is added without, and may get a stock picture.
  const prepared = await Promise.all(plan.add.map(async item => {
    const event = eventPayloadFor(item);
    if (!item.imageUrl) return { item, event, imageError: '' };
    try {
      const image = await storePicture({ link: item.imageUrl });
      return { item, event: { ...event, ...image }, imageError: '' };
    } catch (error) {
      return { item, event, imageError: error?.message || 'The picture could not be fetched.' };
    }
  }));

  const linked = {};
  let created = new Set();
  if (prepared.length) {
    const { status, payload } = await callEvents('PATCH', { body: { addEvents: prepared.map(entry => entry.event) } });
    if (status >= 300) throw httpError(status >= 500 ? 503 : status, payload.error || 'Could not add the suggestions to the calendar.');
    created = new Set(Array.isArray(payload.created) ? payload.created : []);
    for (const entry of prepared) linked[entry.item.id] = String(payload.linked?.[entry.event.id] || entry.event.id);
  }

  let queue = current.queue;
  if (Object.keys(linked).length) {
    try {
      const outcome = await mutateQueue(latest => ({
        queue: markApproved(latest, linked, new Date()),
        verify: saved => approvalSurvived(saved, linked)
      }));
      queue = outcome.queue;
    } catch (error) {
      // The events are in the calendar; only the list did not take the
      // change. Pressing again adds nothing twice and finishes it.
      throw httpError(503, 'Added to the calendar, but the suggestion list could not be updated. Try again: nothing is added twice.', { partial: true });
    }
  }

  for (const entry of prepared) {
    const eventId = linked[entry.item.id];
    plan.results[entry.item.id] = {
      id: entry.item.id,
      title: entry.item.title,
      eventId,
      status: created.has(entry.event.id) ? 'added' : eventId === entry.event.id ? 'already' : 'linked',
      ...(entry.imageError ? { imageError: entry.imageError } : {})
    };
  }
  const results = ids.map(id => plan.results[id]);
  return {
    results,
    added: results.filter(result => result.status === 'added').length,
    inCalendar: results.filter(result => ['added', 'already', 'linked'].includes(result.status)).length,
    ...listPayload(queue, new Date())
  };
}

// Both calendars, as the AI link reads them: a tip that is already an event
// on the family calendar is not suggested.
async function readEvents() {
  const { status, payload } = await callEvents('GET', { search: '?scope=all' });
  if (status !== 200) throw httpError(502, payload.error || 'Could not read the calendar.');
  return Array.isArray(payload.events) ? payload.events : [];
}

// A tip sent by anyone with the PIN (an agent that already adds events with
// it). The screens have no form for this; they only review the list. It only
// goes into the queue, like a tip from the AI link; nothing is in the
// calendar until it is approved.
async function suggest(input) {
  const now = new Date();
  const outcome = await enqueueSuggestion(input, { now, readEvents });
  if (outcome.status === 'in-calendar') {
    const event = outcome.event;
    return { status: 'in-calendar', event: { id: event.id, title: event.title, start: event.start } };
  }
  const view = aiView(outcome.item, now);
  return {
    status: outcome.status,
    // status: pending, approved, dismissed or expired (for one that exists);
    // eventId once it is in the calendar.
    suggestion: { ...clientView(outcome.item), status: view.status, eventId: view.eventId },
    // 'same' or 'near' (the same event sent again a little differently).
    ...(outcome.match ? { match: outcome.match } : {}),
    notes: outcome.notes,
    ...listPayload(outcome.queue, now)
  };
}

async function dismiss(ids) {
  let results = {};
  const outcome = await mutateQueue(latest => {
    const next = markDismissed(latest, ids, new Date());
    results = next.results;
    const changed = ids.some(id => latest.items[id]?.status === 'pending');
    return changed
      ? { queue: next.queue, verify: saved => dismissalSurvived(saved, ids), result: results }
      : { unchanged: true, result: results };
  });
  return { results: ids.map(id => results[id]), ...listPayload(outcome.queue, new Date()) };
}

export default async function handler(req, res) {
  try {
    verifyAdmin(req);

    if (req.method === 'GET') {
      const url = new URL(req.url, `https://${req.headers.host || 'localhost'}`);
      const read = await loadQueueForList({ force: url.searchParams.get('fresh') === '1' });
      send(res, 200, { ok: true, fresh: read.fresh, ...listPayload(read.queue) });
      return;
    }

    if (req.method === 'POST') {
      let body;
      try {
        const raw = await readBody(req);
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch (error) {
        if (error?.statusCode) throw error;
        throw httpError(400, 'Send JSON.');
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send one JSON object.');
      const action = String(body.action || '').trim().toLowerCase();
      if (action === 'suggest') {
        const outcome = await suggest(body);
        send(res, outcome.status === 'suggested' ? 201 : 200, { ok: true, ...outcome });
        return;
      }
      if (action === 'approve') {
        send(res, 200, { ok: true, ...(await approve(cleanIds(body.ids))) });
        return;
      }
      if (action === 'dismiss') {
        send(res, 200, { ok: true, ...(await dismiss(cleanIds(body.ids))) });
        return;
      }
      throw httpError(400, 'Unknown action. Use suggest, approve or dismiss.');
    }

    res.setHeader('Allow', 'GET, POST');
    throw httpError(405, 'Use GET to list, POST to suggest, approve or dismiss.');
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    if (status >= 500) console.error('Suggestions:', error);
    send(res, status, { ok: false, error: error?.message || 'Something went wrong.', ...(error?.partial ? { partial: true } : {}) });
  }
}
