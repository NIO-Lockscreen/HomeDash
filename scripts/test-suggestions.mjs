// Calendar suggestions end to end: an AI suggests through the AI link
// (api/ai), the wall lists, approves and dismisses through api/suggestions,
// and approved tips land in events.json through /api/events - with Vercel
// Blob, the picture links and the email service faked in memory. No real
// store, key or calendar is touched.
//
//   npm install
//   node --experimental-test-module-mocks --test scripts/test-suggestions.mjs
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const WRITE_KEY = 'w'.repeat(24);
const READ_KEY = 'r'.repeat(24);
const PIN = '4321';
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_StoreTest2_secretsecret';
process.env.ADMIN_PIN = PIN;
process.env.ORGANIZER_TIME_ZONE = 'Europe/Oslo';
process.env.AI_API_KEY = WRITE_KEY;
process.env.AI_READ_KEY = READ_KEY;
process.env.RESEND_API_KEY = 'test-resend';
process.env.REMINDER_FROM = 'HomeDash <home@example.com>';

// ---------------------------------------------------------------- fake Blob
const HOST = 'https://storetest2.public.blob.vercel-storage.com';
const blobs = new Map();
const md5 = data => crypto.createHash('md5').update(data).digest('hex');
// Paths whose next puts fail, to stand in for the store refusing a write.
const failingPuts = new Map();
let putCount = 0;
// Runs once just before the next put of a path lands: another server
// instance writing between this one's read and its write.
const beforePut = new Map();
// The CDN handing back an older copy of a path for the next few reads.
const cdnLag = new Map();
// A store that refuses every conditional write, whatever it names.
let refuseIfMatch = false;
const ifMatchSeen = [];

mock.module('@vercel/blob', {
  namedExports: {
    head: async pathname => {
      const key = String(pathname).startsWith(HOST) ? new URL(pathname).pathname.slice(1) : pathname;
      const blob = blobs.get(key);
      if (!blob) {
        const error = new Error('The requested blob does not exist');
        error.name = 'BlobNotFoundError';
        throw error;
      }
      return { url: `${HOST}/${key}`, pathname: key, size: blob.data.length, etag: `"${md5(blob.data)}"`, uploadedAt: blob.at };
    },
    put: async (pathname, body, options = {}) => {
      putCount += 1;
      const failures = failingPuts.get(pathname) || 0;
      if (failures > 0) {
        failingPuts.set(pathname, failures - 1);
        throw new Error('Simulated Blob outage');
      }
      const hook = beforePut.get(pathname);
      if (hook) {
        beforePut.delete(pathname);
        await hook();
      }
      if (options.ifMatch) {
        ifMatchSeen.push(options.ifMatch);
        const current = blobs.get(pathname);
        if (refuseIfMatch || !current || `"${md5(current.data)}"` !== options.ifMatch) {
          const error = new Error('Vercel Blob: Precondition failed: ETag mismatch.');
          error.name = 'BlobPreconditionFailedError';
          throw error;
        }
      }
      blobs.set(pathname, { data: Buffer.from(body), type: options.contentType, at: new Date(), options });
      return { url: `${HOST}/${pathname}`, pathname, etag: `"${md5(Buffer.from(body))}"` };
    },
    del: async () => {},
    list: async () => ({ blobs: [] })
  }
});

function png(width, height) {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.alloc(16)]);
}
const pictures = {
  'https://pics.example/nio.png': { body: png(8, 5), type: 'image/png' },
  'https://pics.example/game.png': { body: png(4, 3), type: 'image/png' }
};
const emails = [];

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.origin === HOST) {
    const key = decodeURIComponent(url.pathname.slice(1));
    const lag = cdnLag.get(key);
    if (lag && lag.reads > 0) {
      lag.reads -= 1;
      return new Response(lag.data, { headers: { etag: `"${md5(lag.data)}"` } });
    }
    const blob = blobs.get(key);
    if (!blob) return new Response('Not found', { status: 404 });
    return new Response(blob.data, { headers: { etag: `"${md5(blob.data)}"` } });
  }
  if (url.hostname === 'api.resend.com') {
    emails.push(JSON.parse(String(init.body || '{}')));
    return new Response(JSON.stringify({ id: `email-${emails.length}` }), { headers: { 'content-type': 'application/json' } });
  }
  const picture = pictures[url.href];
  if (!picture) return new Response('nope', { status: 404 });
  return new Response(picture.body, { headers: { 'content-type': picture.type } });
};

const { default: aiHandler } = await import('../api/ai/index.js');
const { default: suggestionsHandler } = await import('../api/suggestions/index.js');
const { default: eventsHandler } = await import('../api/events.js');
const { SUGGESTIONS_PATH, SUGGESTIONS_MARKER_PATH, sealQueue, openQueue, _resetSuggestionStoreCache } = await import('../api/_suggestion-store.js');
const {
  suggestionFromInput,
  suggestionId,
  eventIdFor,
  visibleSuggestions,
  addSuggestion,
  markDismissed,
  emptyQueue,
  pruneQueue,
  cleanPublicUrl,
  sameEventName,
  sameEventTime,
  SUGGESTION_KEEP_DECIDED_MS
} = await import('../api/_suggestions.js');
const { buildTvPlan } = await import('../api/_tv-render.js');
const { syncReminderDigests } = await import('../api/_reminders.js');

async function invoke(handler, method, path, { body, headers = {} } = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(text ? [text] : []);
  req.method = method;
  req.url = path;
  req.headers = { host: 'home.example', 'x-forwarded-proto': 'https', ...(text ? { 'content-type': 'application/json' } : {}), ...headers };
  let raw = '';
  const out = {};
  const res = {
    statusCode: 200,
    setHeader(name, value) { out[name.toLowerCase()] = value; },
    getHeader(name) { return out[name.toLowerCase()]; },
    end(chunk) { if (chunk !== undefined && chunk !== null) raw += String(chunk); }
  };
  await handler(req, res);
  let json = null;
  try { json = JSON.parse(raw); } catch {}
  return { status: res.statusCode, text: raw, json, headers: out };
}

const ai = (method, query = {}, options = {}) => invoke(aiHandler, method, `/api/ai?${new URLSearchParams(query)}`, options);
const admin = (method, body, pin = PIN, query = '') => invoke(suggestionsHandler, method, `/api/suggestions${query}`, { body, headers: pin === null ? {} : { 'x-admin-pin': pin } });
const storedEvents = () => (blobs.has('home-organizer/events.json') ? JSON.parse(blobs.get('home-organizer/events.json').data.toString('utf8')).events : []);
const storedQueue = () => openQueue(JSON.parse(blobs.get(SUGGESTIONS_PATH).data.toString('utf8')));
const dayFromNow = days => new Date(Date.now() + days * 86400000).toISOString().slice(0, 10);

function tip(n, extra = {}) {
  return {
    action: 'suggest',
    title: `Forslag ${n}`,
    start: `${dayFromNow(10 + n)}T19:00`,
    end: `${dayFromNow(10 + n)}T21:00`,
    why: `Grunn nummer ${n}: hemmelig-grunn-${n}`,
    url: `https://events.example/${n}`,
    ...extra
  };
}

// ------------------------------------------------------------------ pure rules

test('a tip needs a title, a start and a reason; links must be public', () => {
  const now = new Date();
  assert.throws(() => suggestionFromInput({ start: `${dayFromNow(3)}T19:00`, why: 'x' }, now), /title/);
  assert.throws(() => suggestionFromInput({ title: 'A', why: 'x' }, now), /start/);
  assert.throws(() => suggestionFromInput({ title: 'A', start: `${dayFromNow(3)}T19:00` }, now), /why/);
  assert.throws(() => suggestionFromInput({ title: 'A', start: `${dayFromNow(3)}T19:00`, why: 'x', url: 'http://192.168.1.4/x' }, now), /private/);
  assert.throws(() => suggestionFromInput({ title: 'A', start: `${dayFromNow(3)}T19:00`, why: 'x', image: 'file:///etc/passwd' }, now), /https/);
  assert.throws(() => suggestionFromInput({ title: 'A', start: `${dayFromNow(-2)}T19:00`, why: 'x' }, now), /already over/);
  assert.throws(() => cleanPublicUrl('https://user:pw@example.com/', 'url'), /password/);
  assert.throws(() => cleanPublicUrl('https://localhost:3000/x', 'url'), /private/);
  assert.equal(cleanPublicUrl('https://www.nio.com/nio-day', 'url'), 'https://www.nio.com/nio-day');
});

test('the same title at the same time is the same tip, and its event id is fixed', () => {
  const now = new Date();
  const a = suggestionFromInput({ title: 'NIO Day', start: '2031-01-09T19:00', why: 'x' }, now).suggestion;
  const b = suggestionFromInput({ title: '  nio   day ', start: '2031-01-09T18:00:00Z', why: 'y' }, now).suggestion;
  assert.equal(a.id, b.id);
  assert.equal(a.id, suggestionId('NIO Day', a.start));
  assert.equal(a.eventId, eventIdFor(a.id));
  assert.match(a.eventId, /^sugg-[0-9a-f]{16}$/);
  // Oslo time: 19:00 local on 9 January is 18:00 UTC.
  assert.equal(a.start, '2031-01-09T18:00:00.000Z');
  // With no end it is shown until the end of its day in Oslo.
  const dateOnly = suggestionFromInput({ title: 'Spillslipp', start: '2031-03-01', why: 'x' }, now).suggestion;
  assert.equal(dateOnly.dateOnly, true);
  assert.equal(dateOnly.expiresAt, '2031-03-01T22:59:59.000Z');
});

test('expired and decided tips are hidden, and forgotten later', () => {
  const now = new Date('2031-01-01T12:00:00Z');
  let queue = emptyQueue();
  const make = (title, start, extra = {}) => suggestionFromInput({ title, start, why: 'x', ...extra }, now).suggestion;
  queue = addSuggestion(queue, make('Snart', '2031-01-02T10:00'), now).queue;
  queue = addSuggestion(queue, make('Senere', '2031-02-02T10:00'), now).queue;
  queue = addSuggestion(queue, make('Billetter', '2031-03-02T10:00', { expires: '2031-01-05T23:00' }), now).queue;
  assert.deepEqual(visibleSuggestions(queue, now).map(item => item.title), ['Snart', 'Senere', 'Billetter']);
  const later = new Date('2031-01-10T12:00:00Z');
  assert.deepEqual(visibleSuggestions(queue, later).map(item => item.title), ['Senere']);
  const muchLater = new Date('2031-06-01T12:00:00Z');
  assert.equal(Object.keys(pruneQueue(queue, muchLater).items).length, 0);
  assert.ok(SUGGESTION_KEEP_DECIDED_MS > 0);
});

// ------------------------------------------------------------------ end to end

test('a confirmed plan is still added straight to the calendar, with no suggestion', async () => {
  const date = dayFromNow(4);
  const res = await ai('POST', { key: WRITE_KEY }, { body: { title: 'Fotballkamp', start: `${date}T18:00` } });
  assert.equal(res.status, 201, res.text);
  assert.equal(res.json.status, 'added');
  assert.equal(storedEvents().filter(event => event.title === 'Fotballkamp').length, 1);
  assert.equal(storedEvents().find(event => event.title === 'Fotballkamp').homeOnly, undefined, 'an ordinary task carries no homeOnly field');
  assert.equal(blobs.has(SUGGESTIONS_PATH), false, 'the suggestion queue is not touched');
});

test('only the AI write key can suggest or list; the admin list needs the PIN', async () => {
  assert.equal((await ai('POST', {}, { body: tip(1) })).status, 401);
  assert.equal((await ai('POST', { key: READ_KEY }, { body: tip(1) })).status, 403);
  assert.equal((await ai('GET', { key: READ_KEY, action: 'suggestions' })).status, 403);
  assert.equal((await admin('GET', undefined, null)).status, 401);
  assert.equal((await admin('GET', undefined, '0000')).status, 401);
  assert.equal((await admin('POST', { action: 'approve', ids: ['sg0000000000000000'] }, null)).status, 401);
  assert.equal(blobs.has(SUGGESTIONS_PATH), false, 'nothing was written by a refused request');
  // The read key's MCP tools leave out suggesting.
  const readTools = await ai('POST', { key: READ_KEY }, { body: { jsonrpc: '2.0', id: 1, method: 'tools/list' } });
  assert.deepEqual(readTools.json.result.tools.map(tool => tool.name), ['get_calendar', 'get_sofia_days']);
});

let ids = [];

test('five tips go into the sealed queue; nothing goes into the calendar or the public read', async () => {
  const eventsBefore = storedEvents().length;
  for (let n = 1; n <= 5; n += 1) {
    const res = await ai('POST', { key: WRITE_KEY }, { body: tip(n, n === 1 ? { image: 'https://pics.example/nio.png' } : n === 2 ? { image: 'https://pics.example/missing.png' } : {}) });
    assert.equal(res.status, 201, res.text);
    assert.equal(res.json.status, 'suggested');
    assert.match(res.json.text, /waits under Kalenderforslag/);
    ids.push(res.json.suggestion.id);
  }
  assert.equal(storedEvents().length, eventsBefore, 'no event was added');
  // The same tip again is one tip.
  const again = await ai('GET', { key: WRITE_KEY, action: 'suggest', title: 'forslag 1', start: `${dayFromNow(11)}T19:00`, why: 'igjen', format: 'json' });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.status, 'exists');
  assert.equal(Object.keys(storedQueue().items).length, 5);
  // What is stored at the public address is ciphertext.
  const raw = blobs.get(SUGGESTIONS_PATH).data.toString('utf8');
  assert.doesNotMatch(raw, /Forslag|hemmelig|events\.example|pics\.example/);
  assert.match(JSON.parse(raw).sealed, /^v1\./);
  // The marker every screen can read holds a random value and nothing else.
  const marker = JSON.parse(blobs.get(SUGGESTIONS_MARKER_PATH).data.toString('utf8'));
  assert.deepEqual(Object.keys(marker), ['v']);
  // Neither the public task list nor events.json carries any of it.
  for (const path of ['/api/events', '/api/events?scope=all']) {
    const read = await invoke(eventsHandler, 'GET', path);
    assert.equal(read.status, 200);
    assert.doesNotMatch(read.text, /Forslag|hemmelig|suggestions\.sealed/);
  }
  assert.doesNotMatch(blobs.get('home-organizer/events.json').data.toString('utf8'), /Forslag|hemmelig/);
});

test('the admin list shows the five, soonest first, with reason, link and picture', async () => {
  const res = await admin('GET');
  assert.equal(res.status, 200, res.text);
  assert.equal(res.headers['cache-control'], 'no-store, private');
  assert.equal(res.json.count, 5);
  assert.deepEqual(res.json.suggestions.map(item => item.id), ids);
  const first = res.json.suggestions[0];
  assert.equal(first.title, 'Forslag 1');
  assert.match(first.why, /hemmelig-grunn-1/);
  assert.equal(first.url, 'https://events.example/1');
  assert.equal(first.imageUrl, 'https://pics.example/nio.png');
  assert.match(res.json.markerUrl, /^https:\/\/storetest2\.public\.blob\.vercel-storage\.com\/home-organizer\/suggestions-version\.json$/);
});

test('four of five are approved in one press; only those become family events', async () => {
  const picked = ids.slice(0, 4);
  const putsBefore = putCount;
  const res = await admin('POST', { action: 'approve', ids: picked });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.results.map(result => result.status), ['added', 'added', 'added', 'added']);
  assert.equal(res.json.added, 4);
  assert.match(res.json.results[1].imageError, /404/, 'a dead picture link is reported, not fatal');
  assert.deepEqual(res.json.suggestions.map(item => item.id), [ids[4]], 'the fifth is still waiting');
  const added = storedEvents().filter(event => /^sugg-/.test(event.id));
  assert.equal(added.length, 4);
  for (const event of added) {
    assert.equal(event.scope, 'family');
    assert.equal(event.homeOnly, true);
    assert.equal(event.repeat, 'none');
    assert.equal(event.emailReminder.enabled, false);
    assert.deepEqual(event.emailReminder.recipients, []);
    assert.match(event.note, /^https:\/\/events\.example\/\d$/);
    assert.doesNotMatch(event.note, /hemmelig/, 'the reason stays private');
  }
  const withPicture = added.find(event => event.title === 'Forslag 1');
  assert.match(withPicture.imageUrl, /^https:\/\/storetest2\.public\.blob\.vercel-storage\.com\/home-organizer\/images\/..\/[0-9a-f]{32}\.png$/);
  assert.equal(withPicture.imageNaturalWidth, 8);
  // One events write and one queue write (plus their markers and the picture).
  assert.ok(putCount - putsBefore <= 6, `puts: ${putCount - putsBefore}`);
  const queue = storedQueue();
  for (const id of picked) {
    assert.equal(queue.items[id].status, 'approved');
    assert.equal(queue.items[id].linkedEventId, eventIdFor(id));
  }
  assert.equal(queue.items[ids[4]].status, 'pending');
});

test('approving the same ones again adds nothing', async () => {
  const before = storedEvents().length;
  const res = await admin('POST', { action: 'approve', ids: ids.slice(0, 4) });
  assert.equal(res.status, 200, res.text);
  assert.deepEqual(res.json.results.map(result => result.status), ['already', 'already', 'already', 'already']);
  assert.equal(res.json.added, 0);
  assert.equal(storedEvents().length, before);
});

test('an approval whose list write fails is finished by a retry, without a second event', async () => {
  const fresh = [];
  for (let n = 6; n <= 7; n += 1) fresh.push((await ai('POST', { key: WRITE_KEY }, { body: tip(n) })).json.suggestion.id);
  // The calendar write goes through; every queue write of this request fails.
  failingPuts.set(SUGGESTIONS_PATH, 3);
  const first = await admin('POST', { action: 'approve', ids: fresh });
  failingPuts.delete(SUGGESTIONS_PATH);
  assert.equal(first.status, 503, first.text);
  assert.equal(first.json.partial, true);
  assert.match(first.json.error, /nothing is added twice/);
  assert.equal(storedEvents().filter(event => fresh.map(eventIdFor).includes(event.id)).length, 2, 'the events are in');
  assert.equal(storedQueue().items[fresh[0]].status, 'pending', 'the list still has them');
  const retry = await admin('POST', { action: 'approve', ids: fresh });
  assert.equal(retry.status, 200, retry.text);
  assert.deepEqual(retry.json.results.map(result => result.status), ['already', 'already']);
  assert.equal(storedEvents().filter(event => fresh.map(eventIdFor).includes(event.id)).length, 2, 'still one each');
  assert.equal(storedQueue().items[fresh[1]].status, 'approved');
});

test('a calendar write that fails adds nothing and leaves the tips waiting', async () => {
  const id = (await ai('POST', { key: WRITE_KEY }, { body: tip(8) })).json.suggestion.id;
  failingPuts.set('home-organizer/events.json', 3);
  const res = await admin('POST', { action: 'approve', ids: [id] });
  failingPuts.delete('home-organizer/events.json');
  assert.ok(res.status >= 500, res.text);
  assert.equal(storedEvents().some(event => event.id === eventIdFor(id)), false);
  assert.equal(storedQueue().items[id].status, 'pending');
  const retry = await admin('POST', { action: 'approve', ids: [id] });
  assert.equal(retry.status, 200, retry.text);
  assert.deepEqual(retry.json.results.map(result => result.status), ['added']);
});

test('two screens approving at once still make one event each', async () => {
  const pair = [];
  for (let n = 9; n <= 10; n += 1) pair.push((await ai('POST', { key: WRITE_KEY }, { body: tip(n) })).json.suggestion.id);
  const [a, b] = await Promise.all([admin('POST', { action: 'approve', ids: pair }), admin('POST', { action: 'approve', ids: pair })]);
  assert.equal(a.status, 200, a.text);
  assert.equal(b.status, 200, b.text);
  for (const id of pair) assert.equal(storedEvents().filter(event => event.id === eventIdFor(id)).length, 1);
});

test('a tip whose plan was added meanwhile is linked to that event, not doubled', async () => {
  const id = (await ai('POST', { key: WRITE_KEY }, { body: tip(11) })).json.suggestion.id;
  // Somebody confirms the plan through the ordinary add before approving.
  const added = await ai('POST', { key: WRITE_KEY }, { body: { title: 'Forslag 11', start: `${dayFromNow(21)}T19:00` } });
  assert.equal(added.status, 201, added.text);
  const res = await admin('POST', { action: 'approve', ids: [id] });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.results[0].status, 'linked');
  assert.equal(res.json.results[0].eventId, added.json.event.id);
  assert.equal(storedEvents().filter(event => event.title === 'Forslag 11').length, 1);
  // And a tip for a plan already in the calendar is not suggested at all.
  const again = await ai('POST', { key: WRITE_KEY }, { body: { ...tip(12), title: 'Fotballkamp', start: `${dayFromNow(4)}T18:00`, end: '' } });
  assert.equal(again.json.status, 'in-calendar');
});

test('a dismissed tip is hidden and does not come back; the AI can see what became of each', async () => {
  const res = await admin('POST', { action: 'dismiss', ids: [ids[4]] });
  assert.equal(res.status, 200, res.text);
  assert.equal(res.json.results[0].status, 'dismissed');
  assert.equal(res.json.suggestions.some(item => item.id === ids[4]), false);
  const twice = await admin('POST', { action: 'dismiss', ids: [ids[4]] });
  assert.equal(twice.status, 200);
  // Approving a dismissed tip does nothing.
  const late = await admin('POST', { action: 'approve', ids: [ids[4]] });
  assert.equal(late.json.results[0].status, 'dismissed');
  assert.equal(storedEvents().some(event => event.id === eventIdFor(ids[4])), false);
  // The AI suggesting it again does not bring it back.
  const back = await ai('POST', { key: WRITE_KEY }, { body: tip(5) });
  assert.equal(back.json.status, 'exists');
  assert.match(back.json.text, /dismissed/);
  const list = await ai('GET', { key: WRITE_KEY, action: 'suggestions', format: 'json' });
  assert.equal(list.status, 200, list.text);
  const byId = Object.fromEntries(list.json.suggestions.map(item => [item.id, item]));
  assert.equal(byId[ids[0]].status, 'approved');
  assert.equal(byId[ids[0]].eventId, eventIdFor(ids[0]));
  assert.equal(byId[ids[4]].status, 'dismissed');
  const text = await ai('GET', { key: WRITE_KEY, action: 'suggestions', status: 'approved' });
  assert.match(text.text, /\[approved\] Forslag 1, .*event id: sugg-/);
});

test('an expired tip is hidden from the list and cannot be approved', async () => {
  // Written straight into the queue: the AI link refuses a tip that is over.
  const queue = storedQueue();
  const past = new Date(Date.now() - 3 * 86400000);
  const id = suggestionId('Gammelt', past.toISOString());
  queue.items[id] = { ...queue.items[ids[0]], id, eventId: eventIdFor(id), title: 'Gammelt', start: past.toISOString(), end: '', status: 'pending', expiresAt: new Date(Date.now() - 86400000).toISOString(), decidedAt: '', linkedEventId: '' };
  blobs.set(SUGGESTIONS_PATH, { data: Buffer.from(sealQueue(queue)), at: new Date() });
  _resetSuggestionStoreCache();
  const list = await admin('GET', undefined, PIN, '?fresh=1');
  assert.equal(list.json.suggestions.some(item => item.id === id), false);
  const res = await admin('POST', { action: 'approve', ids: [id] });
  assert.equal(res.json.results[0].status, 'expired');
  assert.equal(storedEvents().some(event => event.id === eventIdFor(id)), false);
});

test('bad requests are refused and say why', async () => {
  assert.equal((await admin('POST', { action: 'approve', ids: [] })).status, 400);
  assert.equal((await admin('POST', { action: 'approve', ids: ['../../etc'] })).status, 400);
  assert.equal((await admin('POST', { action: 'explode', ids: [ids[0]] })).status, 400);
  assert.equal((await admin('DELETE')).status, 405);
  // /api/events only takes suggestion ids on this path, and never changes an
  // event that is there.
  const plain = await invoke(eventsHandler, 'PATCH', '/api/events', { body: { addEvents: [{ id: 'other', title: 'X', start: new Date().toISOString() }] }, headers: { 'x-admin-pin': PIN } });
  assert.equal(plain.status, 400);
  const target = storedEvents().find(event => event.id === eventIdFor(ids[0]));
  const clash = await invoke(eventsHandler, 'PATCH', '/api/events', { body: { addEvents: [{ id: target.id, title: 'Overwritten', start: new Date().toISOString() }] }, headers: { 'x-admin-pin': PIN } });
  assert.equal(clash.status, 200, clash.text);
  assert.equal(storedEvents().find(event => event.id === target.id).title, target.title);
  const noPin = await invoke(eventsHandler, 'PATCH', '/api/events', { body: { addEvents: [{ id: 'sugg-0000000000000000', title: 'X', start: new Date().toISOString() }] } });
  assert.equal(noPin.status, 401);
});

test('an edit from the phone keeps an approved event home-only, and other tasks are stored as before', async () => {
  const event = storedEvents().find(item => item.id === eventIdFor(ids[2]));
  const { homeOnly, updatedAt, ...rest } = event;
  const res = await invoke(eventsHandler, 'PUT', '/api/events', { body: { ...rest, title: 'Forslag 3 (flyttet)' }, headers: { 'x-admin-pin': PIN } });
  assert.equal(res.status, 200, res.text);
  const saved = storedEvents().find(item => item.id === event.id);
  assert.equal(saved.title, 'Forslag 3 (flyttet)');
  assert.equal(saved.homeOnly, true);
  for (const other of storedEvents().filter(item => !/^sugg-/.test(item.id))) assert.equal('homeOnly' in other, false);
});

test('approved tips stay out of the TV album and the email digests', async () => {
  // The same approved event, two days on, with and without the mark: the TV
  // would show it without, and leaves it out with.
  const approved = { ...storedEvents().find(item => item.id === eventIdFor(ids[0])), start: `${dayFromNow(2)}T17:00:00.000Z`, end: '' };
  const { homeOnly, ...unmarked } = approved;
  const shown = events => JSON.stringify(buildTvPlan({ events, now: new Date() }).map(slide => slide.model));
  assert.match(shown([unmarked]), /Forslag 1/);
  assert.doesNotMatch(shown([approved]), /Forslag 1/);

  // The end-of-day "new tasks" digest, with today's tasks.
  blobs.set('home-organizer/reminder-settings.json', { data: Buffer.from(JSON.stringify({ endOfDayNewTasks: true })), at: new Date() });
  const now = new Date();
  const evening = new Date(now);
  const hourInOslo = Number(new Intl.DateTimeFormat('en-GB', { timeZone: 'Europe/Oslo', hour: '2-digit', hourCycle: 'h23' }).format(now));
  evening.setTime(now.getTime() + (21 - hourInOslo) * 3600000);
  const today = new Date(evening).toISOString();
  const digestEvents = [
    { id: 'a', title: 'Vanlig oppgave', start: today, createdAt: today, scope: 'family' },
    { id: 'sugg-1234567890abcdef', title: 'Godkjent forslag', start: today, createdAt: today, scope: 'family', homeOnly: true }
  ];
  emails.length = 0;
  const result = await syncReminderDigests(digestEvents, { now: evening });
  assert.equal(result.ok, true, JSON.stringify(result));
  assert.equal(emails.length, 1, JSON.stringify(result));
  assert.match(emails[0].html, /Vanlig oppgave/);
  assert.doesNotMatch(emails[0].html, /Godkjent forslag/);
});

test('MCP: suggest_event and list_suggestions with the write key', async () => {
  const rpc = body => ai('POST', { key: WRITE_KEY }, { body });
  const tools = await rpc({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
  assert.deepEqual(tools.json.result.tools.map(tool => tool.name).slice(-2), ['suggest_event', 'list_suggestions']);
  const made = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'suggest_event', arguments: { title: 'Gaming-kveld', start: `${dayFromNow(30)}T20:00`, why: 'Stor lansering', url: 'https://games.example/launch', image_url: 'https://pics.example/game.png' } } });
  assert.equal(made.json.result.isError, false, made.text);
  assert.match(made.json.result.content[0].text, /^Suggested: Gaming-kveld/);
  const listed = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'list_suggestions', arguments: { status: 'pending' } } });
  assert.match(listed.json.result.content[0].text, /\[pending\] Gaming-kveld/);
  const missing = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'suggest_event', arguments: { title: 'Uten grunn', start: `${dayFromNow(30)}T20:00` } } });
  assert.equal(missing.json.result.isError, true);
  assert.match(missing.json.result.content[0].text, /why/);
});

// ------------------------------------- `suggest` with the admin PIN (API only)

test("The admin PIN's suggest action (API only; no form on the screens): the PIN alone can put a tip in the queue, with picture and link, and nothing in the calendar", async () => {
  const eventsBefore = storedEvents().length;
  const input = {
    action: 'suggest',
    title: 'Testforslag fra skjermen',
    start: `${dayFromNow(40)}T18:30`,
    end: `${dayFromNow(40)}T20:00`,
    location: 'Testhallen',
    why: 'hemmelig-grunn-pin: lagt inn av en voksen med PIN.',
    url: 'https://events.example/pin',
    imageUrl: 'https://pics.example/nio.png'
  };
  const made = await admin('POST', input);
  assert.equal(made.status, 201, made.text);
  assert.equal(made.json.status, 'suggested');
  assert.equal(made.headers['cache-control'], 'no-store, private');
  const view = made.json.suggestion;
  assert.match(view.id, /^sg[0-9a-f]{16}$/);
  assert.equal(view.status, 'pending');
  assert.equal(view.eventId, '');
  assert.equal(view.why, input.why);
  assert.equal(view.url, input.url);
  assert.equal(view.imageUrl, input.imageUrl);
  assert.equal(view.location, 'Testhallen');
  // The reply carries the list, so the screen shows it at once.
  assert.ok(made.json.suggestions.some(item => item.id === view.id));
  // In the sealed queue, not readable in the stored blob, and not in the calendar.
  assert.equal(storedQueue().items[view.id].status, 'pending');
  assert.doesNotMatch(blobs.get(SUGGESTIONS_PATH).data.toString('utf8'), /hemmelig-grunn-pin|Testforslag/);
  assert.equal(storedEvents().length, eventsBefore);
  const publicRead = await invoke(eventsHandler, 'GET', '/api/events');
  assert.doesNotMatch(publicRead.text, /hemmelig-grunn-pin|Testforslag fra skjermen/);
  // The AI sees it too: one queue for both ways in.
  const listed = await ai('GET', { action: 'suggestions', format: 'json' }, { headers: { authorization: `Bearer ${WRITE_KEY}` } });
  assert.ok(listed.json.suggestions.some(item => item.id === view.id && item.status === 'pending'), listed.text);

  // The same again is one tip.
  const again = await admin('POST', { ...input, title: '  testforslag FRA skjermen ', why: 'annen grunn' });
  assert.equal(again.status, 200, again.text);
  assert.equal(again.json.status, 'exists');
  assert.equal(again.json.suggestion.id, view.id);
  assert.equal(storedQueue().items[view.id].why, input.why);

  // Approved through the same endpoint: it becomes the family event, and a
  // second `suggest` for it says so with the event's id.
  const approved = await admin('POST', { action: 'approve', ids: [view.id] });
  assert.equal(approved.status, 200, approved.text);
  assert.equal(approved.json.results[0].status, 'added');
  const event = storedEvents().find(item => item.id === eventIdFor(view.id));
  assert.equal(event.scope, 'family');
  assert.equal(event.homeOnly, true);
  const after = await admin('POST', { ...input, start: `${dayFromNow(40)}T18:30` });
  assert.equal(after.json.status, 'in-calendar');
  assert.equal(after.json.event.id, event.id);
});

test("an approved tip that names Sofia, in work hours, goes on both calendars", async () => {
  let n = 30;
  while (new Date(`${dayFromNow(n)}T12:00:00Z`).getUTCDay() !== 1) n += 1;
  const made = await admin('POST', { action: 'suggest', title: 'Sofias skolekonsert', start: `${dayFromNow(n)}T13:00`, why: 'Konsert på skolen.' });
  assert.equal(made.status, 201, made.text);
  const approved = await admin('POST', { action: 'approve', ids: [made.json.suggestion.id] });
  assert.equal(approved.json.results[0].status, 'added', approved.text);
  const event = storedEvents().find(item => item.id === eventIdFor(made.json.suggestion.id));
  assert.equal(event.scope, 'both');
  assert.equal(event.homeOnly, true);
});

test("The PIN's suggest action with a date only, and a tip that is already a plan in the calendar", async () => {
  const dateOnly = await admin('POST', { action: 'suggest', title: 'Testslipp uten tid', start: dayFromNow(45), why: 'Bare datoen er kjent.' });
  assert.equal(dateOnly.status, 201, dateOnly.text);
  assert.equal(dateOnly.json.suggestion.dateOnly, true);
  // A plan somebody saved by hand: suggesting it adds nothing to the queue.
  const plan = await ai('POST', { key: WRITE_KEY }, { body: { title: 'Testplan allerede lagt inn', start: `${dayFromNow(46)}T17:00` } });
  assert.equal(plan.status, 201, plan.text);
  const before = Object.keys(storedQueue().items).length;
  const dup = await admin('POST', { action: 'suggest', title: 'testplan allerede lagt inn', start: `${dayFromNow(46)}T17:00`, why: 'x' });
  assert.equal(dup.status, 200, dup.text);
  assert.equal(dup.json.status, 'in-calendar');
  assert.equal(Object.keys(storedQueue().items).length, before);
});

test("The PIN's suggest action is refused without the PIN, with a wrong PIN and with an AI key, and changes nothing", async () => {
  const before = blobs.get(SUGGESTIONS_PATH).data.toString('utf8');
  const putsBefore = putCount;
  const input = { action: 'suggest', title: 'Skal ikke lagres', start: `${dayFromNow(50)}T19:00`, why: 'Tilgangstest.' };
  const none = await admin('POST', input, null);
  assert.equal(none.status, 401);
  assert.equal(none.json.ok, false);
  assert.doesNotMatch(none.text, /Skal ikke lagres/);
  assert.equal((await admin('POST', input, '0000')).status, 401);
  assert.equal((await admin('POST', input, '')).status, 401);
  assert.equal((await admin('POST', input, `${PIN} `)).status, 401);
  // The AI keys are not the admin PIN.
  assert.equal((await invoke(suggestionsHandler, 'POST', '/api/suggestions', { body: input, headers: { authorization: `Bearer ${WRITE_KEY}` } })).status, 401);
  assert.equal((await invoke(suggestionsHandler, 'POST', '/api/suggestions', { body: input, headers: { 'x-admin-pin': WRITE_KEY } })).status, 401);
  // The read key still cannot suggest through the AI link.
  assert.equal((await ai('POST', { key: READ_KEY }, { body: input })).status, 403);
  assert.equal(putCount, putsBefore);
  assert.equal(blobs.get(SUGGESTIONS_PATH).data.toString('utf8'), before);
  assert.ok(!Object.values(storedQueue().items).some(item => item.title === 'Skal ikke lagres'));
});

test("The PIN's suggest action checks the tip like the AI link does", async () => {
  const base = { action: 'suggest', title: 'Sjekk', start: `${dayFromNow(55)}T19:00`, why: 'x' };
  const cases = [
    [{ ...base, title: '' }, /title/],
    [{ ...base, start: '' }, /start/],
    [{ ...base, why: '' }, /why/],
    [{ ...base, start: `${dayFromNow(-3)}T19:00` }, /already over/],
    [{ ...base, url: 'http://10.0.0.8/intranett' }, /private/],
    [{ ...base, imageUrl: 'javascript:alert(1)' }, /https/],
    [{ ...base, url: 'https://user:pw@events.example/' }, /password/]
  ];
  for (const [body, message] of cases) {
    const reply = await admin('POST', body);
    assert.equal(reply.status, 400, `${JSON.stringify(body)} → ${reply.text}`);
    assert.match(reply.json.error, message);
  }
  assert.ok(!Object.values(storedQueue().items).some(item => item.title === 'Sjekk'));
});

// ------------------------------------------- a dismissed tip stays dismissed
//
// The same event sent again a little differently used to get a new id, so a
// tip that had been turned down came back looking the same. These pin down
// the looser "same event" check (findSameSuggestion), that it does not fold
// distinct occurrences together, and the ways a refresh could bring a
// dismissed tip back.

test('same event: names match through case, punctuation, the year, accents and invisible characters; numbers do not', () => {
  const same = [
    ['NIO Day', 'NIO Day 2031'],
    ['NIO Day', 'nio day!'],
    ['NIO Day', 'NIO\u200b Day'],
    ['NIO Day – Oslo', 'NIO Day - Oslo'],
    ['Kåres bursdag'.normalize('NFC'), 'Kåres bursdag'.normalize('NFD')],
    ['Esport-finale', 'Esportfinale'],
    ['NIO Day', 'NIO Day Oslo'],
    ['Game night', 'Game nights'],
    ['🎮 Spillkveld', 'Spillkveld']
  ];
  for (const [a, b] of same) assert.equal(sameEventName(a, b, '2031'), true, `${a} / ${b}`);
  const different = [
    ['Runde 3', 'Runde 4'],
    ['NIO Day', 'NIO Day 2'],
    ['Konsert', 'Konsert Band X'],
    ['Game night', 'Movie night'],
    ['NIO Day', 'NIO Power Day Party Oslo'],
    ['Esport 2030', 'Esport 2031 finale']
  ];
  for (const [a, b] of different) assert.equal(sameEventName(a, b, '2031'), false, `${a} / ${b}`);
});

test('same event: times match within two hours, or on the same Oslo day when one has no time', () => {
  const at = (start, dateOnly = false) => ({ start: new Date(start).toISOString(), dateOnly });
  assert.equal(sameEventTime(at('2031-01-09T18:00:00Z'), at('2031-01-09T20:00:00Z')), true);
  assert.equal(sameEventTime(at('2031-01-09T18:00:00Z'), at('2031-01-09T20:01:00Z')), false);
  // 19:00 Oslo in June sent as 19:00 UTC: two hours off.
  assert.equal(sameEventTime(at('2031-06-10T17:00:00Z'), at('2031-06-10T19:00:00Z')), true);
  // Across midnight, within the window.
  assert.equal(sameEventTime(at('2031-01-09T22:30:00Z'), at('2031-01-09T23:30:00Z')), true);
  // No time: 09:00 Oslo that day, matched by day.
  assert.equal(sameEventTime(at('2031-01-09T08:00:00Z', true), at('2031-01-09T21:30:00Z')), true);
  assert.equal(sameEventTime(at('2031-01-09T08:00:00Z', true), at('2031-01-10T08:00:00Z')), false);
  // A week later is another occurrence.
  assert.equal(sameEventTime(at('2031-01-09T18:00:00Z'), at('2031-01-16T18:00:00Z')), false);
});

test('a dismissed tip stays dismissed when the AI sends it again worded or timed a little differently', async () => {
  const day = dayFromNow(80);
  const year = day.slice(0, 4);
  const base = { action: 'suggest', title: 'Drift Day', start: `${day}T19:00`, end: `${day}T22:00`, why: 'Årlig.' };
  const first = await ai('POST', { key: WRITE_KEY }, { body: base });
  assert.equal(first.status, 201, first.text);
  const id = first.json.suggestion.id;
  assert.equal((await admin('POST', { action: 'dismiss', ids: [id] })).status, 200);
  const offset = new Date(`${day}T12:00:00Z`).toLocaleString('en-US', { timeZone: 'Europe/Oslo', timeZoneName: 'longOffset' }).match(/GMT([+-]\d{2}:\d{2})/)[1];
  const variants = [
    ['the same again', {}],
    ['the year in the name', { title: `Drift Day ${year}` }],
    ['an exclamation mark', { title: 'Drift Day!' }],
    ['a zero-width space', { title: 'Drift\u200b Day' }],
    ['an en dash and the town', { title: 'Drift Day – Oslo' }],
    ['seconds in the time', { start: `${day}T19:00:30${offset}` }],
    ['Oslo time sent as UTC', { start: `${day}T19:00:00Z` }],
    ['half an hour later', { start: `${day}T19:30` }],
    ['no time at all', { start: day, end: '' }]
  ];
  for (const [name, change] of variants) {
    const res = await ai('POST', { key: WRITE_KEY }, { body: { ...base, ...change } });
    assert.equal(res.status, 200, `${name}: ${res.text}`);
    assert.equal(res.json.status, 'exists', name);
    assert.equal(res.json.suggestion.id, id, name);
    assert.equal(res.json.suggestion.status, 'dismissed', name);
    assert.equal(res.json.match, name === 'the same again' ? 'same' : 'near', name);
  }
  // The admin PIN's suggest action (the API; the screens have no form for it)
  // follows the same rule.
  const byPin = await admin('POST', { ...base, title: 'DRIFT DAY.' });
  assert.equal(byPin.status, 200, byPin.text);
  assert.equal(byPin.json.match, 'near');
  assert.equal(byPin.json.suggestion.status, 'dismissed');
  const list = await admin('GET', undefined, PIN, '?fresh=1');
  assert.equal(list.json.suggestions.some(item => /drift/i.test(item.title)), false);
  assert.equal(Object.values(storedQueue().items).filter(item => /drift/i.test(item.title)).length, 1);
});

test('distinct occurrences are not folded together: another day, hours apart, another number', async () => {
  const day = dayFromNow(80);
  const week = dayFromNow(87);
  const send = body => ai('POST', { key: WRITE_KEY }, { body: { action: 'suggest', why: 'x', ...body } });
  const nextWeek = await send({ title: 'Drift Day', start: `${week}T19:00` });
  assert.equal(nextWeek.status, 201, nextWeek.text);
  assert.equal(nextWeek.json.suggestion.status, 'pending');
  const evening = await send({ title: 'Drift Day', start: `${day}T22:30` });
  assert.equal(evening.status, 201, 'three and a half hours after the dismissed one is another showing');
  const round3 = await send({ title: 'Drift runde 3', start: `${day}T12:00` });
  const round4 = await send({ title: 'Drift runde 4', start: `${day}T12:00` });
  assert.equal(round3.status, 201);
  assert.equal(round4.status, 201);
  assert.notEqual(round3.json.suggestion.id, round4.json.suggestion.id);
  // Next week's, sent again with drift, is next week's - not the dismissed one.
  const again = await send({ title: 'Drift Day!', start: `${week}T19:15` });
  assert.equal(again.json.status, 'exists');
  assert.equal(again.json.suggestion.id, nextWeek.json.suggestion.id);
  assert.equal(again.json.suggestion.status, 'pending');
  const ids = [nextWeek, evening, round3, round4].map(res => res.json.suggestion.id);
  const visible = (await admin('GET', undefined, PIN, '?fresh=1')).json.suggestions.map(item => item.id);
  for (const id of ids) assert.ok(visible.includes(id), id);
  await admin('POST', { action: 'dismiss', ids });
});

test('dismiss + refresh: a list cached by another server instance does not bring the tip back', async () => {
  const day = dayFromNow(90);
  const id = (await ai('POST', { key: WRITE_KEY }, { body: { action: 'suggest', title: 'Cache-test', start: `${day}T18:00`, why: 'x' } })).json.suggestion.id;
  // This instance lists, and keeps that copy.
  assert.ok((await admin('GET')).json.suggestions.some(item => item.id === id));
  // Another instance turns it down: written straight to the store.
  const dismissed = markDismissed(storedQueue(), [id], new Date()).queue;
  blobs.set(SUGGESTIONS_PATH, { data: Buffer.from(sealQueue(dismissed)), at: new Date() });
  // A screen reloads and asks this instance, without ?fresh=1.
  const boot = await admin('GET');
  assert.equal(boot.status, 200);
  assert.equal(boot.json.fresh, true);
  assert.equal(boot.json.suggestions.some(item => item.id === id), false, 'the dismissed tip is not listed again');
});

test('dismiss + refresh while the CDN lags: the instance that wrote serves its confirmed copy; another says it is not fresh', async () => {
  const day = dayFromNow(91);
  const id = (await ai('POST', { key: WRITE_KEY }, { body: { action: 'suggest', title: 'CDN-test', start: `${day}T18:00`, why: 'x' } })).json.suggestion.id;
  const before = blobs.get(SUGGESTIONS_PATH).data;
  assert.equal((await admin('POST', { action: 'dismiss', ids: [id] })).status, 200);
  cdnLag.set(SUGGESTIONS_PATH, { data: before, reads: 10 });
  try {
    const same = await admin('GET', undefined, PIN, '?fresh=1');
    assert.equal(same.json.fresh, true);
    assert.equal(same.json.suggestions.some(item => item.id === id), false);
    // Another instance has nothing confirmed and only the lagging copy to go
    // on: it says so (fresh: false), and the screens do not let such a list
    // bring back a tip they turned down (see "Calendar suggestions").
    _resetSuggestionStoreCache();
    const other = await admin('GET', undefined, PIN, '?fresh=1');
    assert.equal(other.json.fresh, false);
  } finally {
    cdnLag.clear();
  }
  const settled = await admin('GET', undefined, PIN, '?fresh=1');
  assert.equal(settled.json.fresh, true);
  assert.equal(settled.json.suggestions.some(item => item.id === id), false);
});

test('a tip stored by another instance at the same moment does not undo a dismissal', async () => {
  const day = dayFromNow(92);
  const id = (await ai('POST', { key: WRITE_KEY }, { body: { action: 'suggest', title: 'Kappløp', start: `${day}T18:00`, why: 'x' } })).json.suggestion.id;
  const seen = ifMatchSeen.length;
  // The AI's next tip has read the queue (Kappløp still waiting) when the
  // phone's dismissal lands.
  beforePut.set(SUGGESTIONS_PATH, async () => {
    const dismissed = markDismissed(storedQueue(), [id], new Date()).queue;
    blobs.set(SUGGESTIONS_PATH, { data: Buffer.from(sealQueue(dismissed)), at: new Date() });
  });
  const other = await ai('POST', { key: WRITE_KEY }, { body: { action: 'suggest', title: 'Kappløp 2', start: `${dayFromNow(93)}T18:00`, why: 'x' } });
  assert.equal(other.status, 201, other.text);
  assert.ok(ifMatchSeen.length > seen, 'the write named the copy it was built on');
  const queue = storedQueue();
  assert.equal(queue.items[id].status, 'dismissed', 'the dismissal survived');
  assert.equal(queue.items[other.json.suggestion.id].status, 'pending', 'and the new tip is stored');
  await admin('POST', { action: 'dismiss', ids: [other.json.suggestion.id] });
});

test('a store that refuses every conditional write still saves, without the condition', async () => {
  const day = dayFromNow(94);
  const id = (await ai('POST', { key: WRITE_KEY }, { body: { action: 'suggest', title: 'Uten betingelse', start: `${day}T18:00`, why: 'x' } })).json.suggestion.id;
  _resetSuggestionStoreCache();
  refuseIfMatch = true;
  const warn = mock.method(console, 'warn', () => {});
  try {
    const res = await admin('POST', { action: 'dismiss', ids: [id] });
    assert.equal(res.status, 200, res.text);
    assert.equal(storedQueue().items[id].status, 'dismissed');
    assert.ok(warn.mock.calls.some(call => /without ifMatch/.test(String(call.arguments[0]))));
  } finally {
    warn.mock.restore();
    refuseIfMatch = false;
    _resetSuggestionStoreCache();
  }
});

test('a tip turned down long before its date is remembered until after its date', () => {
  const now = new Date('2031-01-02T12:00:00Z');
  const make = at => suggestionFromInput({ title: 'Julebord', start: '2031-12-11T19:00', why: 'x' }, at).suggestion;
  let queue = addSuggestion(emptyQueue(), make(now), now).queue;
  queue = markDismissed(queue, [make(now).id], now).queue;
  // 121 days on, the date is still ahead: it stays turned down.
  const autumn = new Date(now.getTime() + SUGGESTION_KEEP_DECIDED_MS + 86400000);
  const again = addSuggestion(queue, make(autumn), autumn);
  assert.equal(again.status, 'exists');
  assert.equal(again.item.status, 'dismissed');
  // A month after its date it is forgotten.
  assert.equal(Object.keys(pruneQueue(queue, new Date('2032-01-15T12:00:00Z')).items).length, 0);
});
