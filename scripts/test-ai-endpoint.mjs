// End-to-end test of the AI link (api/ai/index.js) and the /api/events save
// path it goes through, with Vercel Blob and the picture links faked in
// memory.
//
//   npm install
//   node --experimental-test-module-mocks --test scripts/test-ai-endpoint.mjs
import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { Readable } from 'node:stream';

const WRITE_KEY = 'w'.repeat(24);
const READ_KEY = 'r'.repeat(24);
process.env.BLOB_READ_WRITE_TOKEN = 'vercel_blob_rw_StoreTest1_secret';
process.env.ADMIN_PIN = '1234';
process.env.ORGANIZER_TIME_ZONE = 'Europe/Oslo';
process.env.AI_API_KEY = WRITE_KEY;
process.env.AI_READ_KEY = READ_KEY;

// ---------------------------------------------------------------- fake Blob
const HOST = 'https://storetest1.public.blob.vercel-storage.com';
const blobs = new Map();
const md5 = data => crypto.createHash('md5').update(data).digest('hex');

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
      blobs.set(pathname, { data: Buffer.from(body), type: options.contentType, at: new Date() });
      return { url: `${HOST}/${pathname}`, pathname };
    },
    del: async () => {},
    list: async () => ({ blobs: [] })
  }
});

// A 2x3 PNG and a 5x4 GIF, built by hand.
function png(width, height) {
  const header = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(header, 0);
  header.writeUInt32BE(13, 8);
  header.write('IHDR', 12, 'latin1');
  header.writeUInt32BE(width, 16);
  header.writeUInt32BE(height, 20);
  return Buffer.concat([header, Buffer.alloc(16)]);
}
const GIF = Buffer.concat([Buffer.from('GIF89a', 'latin1'), Buffer.from([5, 0, 4, 0]), Buffer.alloc(16)]);
const pictures = {
  'https://pics.example/cat.gif': { body: GIF, type: 'image/gif' },
  'https://pics.example/moved': { redirect: 'https://pics.example/cat.gif' },
  'https://pics.example/to-private': { redirect: 'http://169.254.169.254/latest' },
  'https://pics.example/page.html': { body: Buffer.from('<html>hi</html>'), type: 'text/html' }
};
const fetched = [];

globalThis.fetch = async (input, init = {}) => {
  const url = new URL(String(input));
  if (url.origin === HOST) {
    const blob = blobs.get(url.pathname.slice(1));
    if (!blob) return new Response('Not found', { status: 404 });
    return new Response(blob.data, { headers: { etag: `"${md5(blob.data)}"` } });
  }
  fetched.push(url.href);
  const picture = pictures[url.href];
  if (!picture) return new Response('nope', { status: 404 });
  if (picture.redirect) return new Response(null, { status: 302, headers: { location: picture.redirect } });
  return new Response(picture.body, { headers: { 'content-type': picture.type } });
};

const { default: handler } = await import('../api/ai/index.js');

async function call(method, query = {}, { body, headers = {} } = {}) {
  const text = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(text ? [text] : []);
  req.method = method;
  req.url = `/api/ai?${new URLSearchParams(query)}`;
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

const storedEvents = () => JSON.parse(blobs.get('home-organizer/events.json').data.toString('utf8')).events;
const in3Days = () => {
  const day = new Date(Date.now() + 3 * 86400000);
  return day.toISOString().slice(0, 10);
};

test('no key, a wrong key, and a key that is too short are refused', async () => {
  assert.equal((await call('GET')).status, 401);
  assert.equal((await call('GET', { key: 'x'.repeat(24) })).status, 401);
  process.env.AI_API_KEY = 'short';
  const short = await call('GET', { key: 'short' });
  assert.equal(short.status, 503);
  assert.match(short.text, /too short/);
  process.env.AI_API_KEY = WRITE_KEY;
});

test('an AI adds a task by POST, and the same add again changes nothing', async () => {
  const date = in3Days();
  const first = await call('POST', { key: WRITE_KEY }, { body: { title: 'Tannlege', start: `${date}T14:00`, end: `${date}T15:00`, location: 'Storgata 3' } });
  assert.equal(first.status, 201, first.text);
  assert.equal(first.json.status, 'added');
  assert.match(first.json.text, /^Added: Tannlege, \w{3} \d+ \w{3} \d{4} 14:00–15:00 @ Storgata 3 \(family\)/);
  const again = await call('POST', { key: WRITE_KEY }, { body: { title: 'tannlege', start: `${date}T14:00` } });
  assert.equal(again.status, 200);
  assert.equal(again.json.status, 'exists');
  assert.equal(storedEvents().filter(e => e.title === 'Tannlege').length, 1);
  // The screens' version marker moved, so every wall picks it up.
  assert.ok(blobs.has('home-organizer/events-version.json'));
});

test('an AI adds a task with a picture by opening a link', async () => {
  const date = in3Days();
  const res = await call('GET', { key: WRITE_KEY, action: 'add', title: 'Kino', start: `${date}T18:00`, scope: 'work', image: 'https://pics.example/moved' });
  assert.equal(res.status, 201, res.text);
  assert.match(res.text, /Added: Kino, .* \(work\) .*With the picture\./);
  const event = storedEvents().find(e => e.title === 'Kino');
  assert.equal(event.scope, 'work');
  assert.match(event.imageUrl, /^https:\/\/storetest1\.public\.blob\.vercel-storage\.com\/home-organizer\/images\/..\/[0-9a-f]{32}\.gif$/);
  assert.equal(event.imageNaturalWidth, 5);
  assert.equal(event.imageNaturalHeight, 4);
});

test('bad pictures are refused before anything is added', async () => {
  const date = in3Days();
  for (const [image, reason] of [
    ['https://pics.example/page.html', /not a JPEG, PNG, WebP or GIF/],
    ['https://pics.example/to-private', /private address/],
    ['http://localhost/x.png', /private address/],
    ['https://pics.example/missing.jpg', /answered 404/],
    ['file:///etc/passwd', /https:\/\//]
  ]) {
    const res = await call('POST', { key: WRITE_KEY }, { body: { title: `Bad ${image}`, start: `${date}T10:00`, imageUrl: image } });
    assert.equal(res.status, 400, image);
    assert.match(res.json.error, reason);
  }
  assert.ok(!storedEvents().some(e => e.title.startsWith('Bad ')));
});

test('an AI gives a task a picture sent as base64', async () => {
  const event = storedEvents().find(e => e.title === 'Tannlege');
  const res = await call('POST', { key: WRITE_KEY }, { body: { action: 'picture', id: `${event.id}::2026-12-05::0`, imageBase64: `data:image/png;base64,${png(2, 3).toString('base64')}` } });
  assert.equal(res.status, 200, res.text);
  const after = storedEvents().find(e => e.id === event.id);
  assert.match(after.imageUrl, /\.png$/);
  assert.equal(after.imageNaturalWidth, 2);
  assert.equal(after.imageNaturalHeight, 3);
  // Everything else about the task is as it was.
  assert.equal(after.location, 'Storgata 3');
  assert.equal(after.start, event.start);
  assert.equal((await call('POST', { key: WRITE_KEY }, { body: { action: 'picture', id: 'nope', imageUrl: 'https://pics.example/cat.gif' } })).status, 404);
});

test('the read shows the tasks and Sofia, as text and as JSON', async () => {
  const text = await call('GET', { key: READ_KEY, days: '7' });
  assert.equal(text.status, 200);
  assert.match(text.headers['content-type'], /text\/plain/);
  assert.match(text.text, /# HomeDash calendar/);
  assert.match(text.text, /## Sofia's days/);
  assert.match(text.text, /- 14:00–15:00 Tannlege @ Storgata 3 \(id: [^,]+, has a picture\)/);
  assert.match(text.text, /- 18:00 Kino \[work\]/);
  assert.match(text.text, /This key can only read/);
  assert.doesNotMatch(text.text, /Adding \(this key can write\)/);

  const family = await call('GET', { key: READ_KEY, days: '7', scope: 'family', format: 'json' });
  assert.equal(family.json.scope, 'family');
  assert.ok(family.json.events.some(e => e.title === 'Tannlege'));
  assert.ok(!family.json.events.some(e => e.title === 'Kino'));
  assert.equal(typeof family.json.sofia.today, 'boolean');

  const writer = await call('GET', { key: WRITE_KEY });
  assert.match(writer.text, /https:\/\/home\.example\/api\/ai\?key=w{24}&action=add&title=Dentist/);
});

test('a task on both calendars is stored as both and read with either', async () => {
  const date = in3Days();
  const res = await call('POST', { key: WRITE_KEY }, { body: { title: 'Julebord', start: `${date}T19:00`, scope: 'both' } });
  assert.equal(res.status, 201, res.text);
  assert.match(res.text, /\(family \+ work\)/);
  assert.equal(storedEvents().find(e => e.title === 'Julebord').scope, 'both');
  for (const scope of ['family', 'work']) {
    const read = await call('GET', { key: READ_KEY, days: '7', scope, format: 'json' });
    assert.ok(read.json.events.some(e => e.title === 'Julebord' && e.scope === 'both'), scope);
  }

  // The widgets' plain read is the family's view: the both task stays in it,
  // a work task does not.
  const { default: events } = await import('../api/events.js');
  let raw = '';
  const req = Readable.from([]);
  req.method = 'GET';
  req.url = '/api/events?fresh=1';
  req.headers = { host: 'home.example' };
  await events(req, { statusCode: 200, setHeader() {}, getHeader() {}, status(code) { this.statusCode = code; return this; }, json(body) { raw = JSON.stringify(body); }, end(chunk) { if (chunk) raw += String(chunk); } });
  const titles = JSON.parse(raw).events.map(e => e.title);
  assert.ok(titles.includes('Julebord'));
  assert.ok(!titles.includes('Kino'));
});

// /api/events itself, with the admin PIN, as the wall and the phone send it.
async function callEventsApi(method, body) {
  const { default: events } = await import('../api/events.js');
  const req = Readable.from([JSON.stringify(body)]);
  req.method = method;
  req.url = '/api/events';
  req.headers = { host: 'home.example', 'content-type': 'application/json', 'x-admin-pin': process.env.ADMIN_PIN };
  let raw = '';
  const res = { statusCode: 200, setHeader() {}, getHeader() {}, end(chunk) { if (chunk) raw += String(chunk); } };
  await events(req, res);
  return { status: res.statusCode, json: JSON.parse(raw || '{}') };
}

test("Sofia's tasks added in work hours go on the work calendar too", async () => {
  // 11 Jan 2027 is a Monday, 16 Jan a Saturday.
  const pickup = await call('POST', { key: WRITE_KEY }, { body: { title: 'Hente Sofia', start: '2027-01-11T14:00', end: '2027-01-11T14:30' } });
  assert.equal(pickup.status, 201, pickup.text);
  assert.match(pickup.json.text, /\(family \+ work\).*on the work calendar too/);
  assert.equal(storedEvents().find(e => e.title === 'Hente Sofia').scope, 'both');

  const saturday = await call('POST', { key: WRITE_KEY }, { body: { title: 'Sofia fotball', start: '2027-01-16T10:00' } });
  assert.equal(saturday.status, 201, saturday.text);
  assert.equal(storedEvents().find(e => e.title === 'Sofia fotball').scope, 'family');
  const evening = await call('POST', { key: WRITE_KEY }, { body: { title: 'Sofia trening', start: '2027-01-11T17:00' } });
  assert.equal(storedEvents().find(e => e.title === 'Sofia trening').scope, 'family', evening.text);
  const asWork = await call('POST', { key: WRITE_KEY }, { body: { title: 'Sofia møte', start: '2027-01-11T10:00', scope: 'work' } });
  assert.equal(storedEvents().find(e => e.title === 'Sofia møte').scope, 'work', asWork.text);

  // Added from the wall: on both. Moved back to Family afterwards, it stays.
  const added = await callEventsApi('POST', { id: 'local-sofia-1', title: 'Sofia lege', start: '2027-01-12T09:00:00.000Z', scope: 'family' });
  assert.equal(added.status, 201, JSON.stringify(added.json));
  assert.equal(added.json.event.scope, 'both');
  const moved = await callEventsApi('PUT', { ...added.json.event, scope: 'family' });
  assert.equal(moved.json.event.scope, 'family');
  const edited = await callEventsApi('PUT', { ...moved.json.event, note: 'Ta med helsekort' });
  assert.equal(edited.json.event.scope, 'family');
  assert.equal(storedEvents().find(e => e.id === 'local-sofia-1').scope, 'family');
});

test('the read key cannot write', async () => {
  const res = await call('GET', { key: READ_KEY, action: 'add', title: 'Nope', start: '2026-12-24T10:00' });
  assert.equal(res.status, 403);
  const post = await call('POST', { key: READ_KEY }, { body: { title: 'Nope', start: '2026-12-24T10:00' } });
  assert.equal(post.status, 403);
  assert.ok(!storedEvents().some(e => e.title === 'Nope'));
});

test('an AI deletes a task, one date of a repeating task, and a whole series', async () => {
  const date = in3Days();
  const next = new Date(Date.parse(`${date}T12:00:00Z`) + 7 * 86400000).toISOString().slice(0, 10);
  const add = body => call('POST', { key: WRITE_KEY }, { body });
  const single = (await add({ title: 'Test slett', start: `${date}T08:00` })).json.event;
  const weekly = (await add({ title: 'Test ukentlig', start: `${date}T17:00`, repeat: 'weekly' })).json.event;
  const series = (await add({ title: 'Test serie', start: `${date}T18:00`, repeat: 'weekly' })).json.event;

  // A single task, by opening a link. A date that is not its date is a mix-up.
  const wrongDay = await call('GET', { key: WRITE_KEY, action: 'delete', id: single.id, date: next });
  assert.equal(wrongDay.status, 400, wrongDay.text);
  assert.ok(storedEvents().some(e => e.id === single.id));
  const gone = await call('GET', { key: WRITE_KEY, action: 'delete', id: single.id });
  assert.equal(gone.status, 200, gone.text);
  assert.match(gone.text, /^Deleted: Test slett, .* 08:00 \(family\)/);
  assert.ok(!storedEvents().some(e => e.id === single.id));
  const again = await call('GET', { key: WRITE_KEY, action: 'delete', id: single.id });
  assert.equal(again.status, 404);
  assert.match(again.text, /deleted already/);

  // A repeating task is not wiped by a bare id.
  const bare = await call('POST', { key: WRITE_KEY }, { body: { action: 'delete', id: weekly.id } });
  assert.equal(bare.status, 400);
  assert.match(bare.json.error, /repeats\. Send `date`/);
  assert.ok(storedEvents().some(e => e.id === weekly.id));

  // One date of it, by POST: the task stays, that date is taken out.
  const oneDate = await call('POST', { key: WRITE_KEY }, { body: { action: 'delete', id: weekly.id, date: next } });
  assert.equal(oneDate.status, 200, oneDate.text);
  assert.match(oneDate.json.text, /Its other dates stay/);
  assert.deepEqual(storedEvents().find(e => e.id === weekly.id).excludedDates, [next]);
  const read = await call('GET', { key: READ_KEY, from: date, days: '14', format: 'json' });
  assert.deepEqual(read.json.events.filter(e => e.id === weekly.id).map(e => e.date), [date]);
  assert.match((await call('POST', { key: WRITE_KEY }, { body: { action: 'delete', id: weekly.id, date: next } })).json.text, /already deleted/);
  const offDay = await call('POST', { key: WRITE_KEY }, { body: { action: 'delete', id: weekly.id, date: '2020-01-01' } });
  assert.equal(offDay.status, 400);
  assert.match(offDay.json.error, /is not on 2020-01-01/);

  // The whole series, by HTTP DELETE.
  const whole = await call('DELETE', { key: WRITE_KEY, id: series.id, series: '1' });
  assert.equal(whole.status, 200, whole.text);
  assert.match(whole.json.text, /every date/);
  assert.ok(!storedEvents().some(e => e.id === series.id));

  // The read key cannot delete.
  assert.equal((await call('GET', { key: READ_KEY, action: 'delete', id: weekly.id, series: '1' })).status, 403);
  assert.equal((await call('DELETE', { key: READ_KEY, id: weekly.id, series: '1' })).status, 403);
  assert.ok(storedEvents().some(e => e.id === weekly.id));
});

test('validation problems say what is wrong', async () => {
  const res = await call('POST', { key: WRITE_KEY }, { body: { title: 'X', start: 'next friday' } });
  assert.equal(res.status, 400);
  assert.match(res.json.error, /start/);
});

test('MCP: initialize, list the tools, read and add', async () => {
  const rpc = (body, key = WRITE_KEY) => call('POST', { key }, { body, headers: { accept: 'application/json, text/event-stream' } });
  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } } });
  assert.equal(init.json.result.protocolVersion, '2025-03-26');
  assert.ok(init.json.result.capabilities.tools);
  const note = await rpc({ jsonrpc: '2.0', method: 'notifications/initialized' });
  assert.equal(note.status, 202);

  const tools = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
  assert.deepEqual(tools.json.result.tools.map(t => t.name), ['get_calendar', 'get_sofia_days', 'add_event', 'set_event_picture', 'delete_event', 'suggest_event', 'list_suggestions']);
  const readTools = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/list' }, READ_KEY);
  assert.deepEqual(readTools.json.result.tools.map(t => t.name), ['get_calendar', 'get_sofia_days']);

  const date = in3Days();
  const added = await rpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'add_event', arguments: { title: 'Foreldremøte', start: `${date}T19:00`, image_url: 'https://pics.example/cat.gif' } } });
  assert.equal(added.json.result.isError, false, added.text);
  assert.match(added.json.result.content[0].text, /^Added: Foreldremøte/);

  const read = await rpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'get_calendar', arguments: { days: 7 } } });
  assert.match(read.json.result.content[0].text, /Foreldremøte/);
  assert.doesNotMatch(read.json.result.content[0].text, /## Using this link/);

  const sofia = await rpc({ jsonrpc: '2.0', id: 6, method: 'tools/call', params: { name: 'get_sofia_days', arguments: { from: '2026-12-01', to: '2026-12-31' } } });
  assert.match(sofia.json.result.content[0].text, /- 2026-12-06 to 2026-12-07/);

  const refused = await rpc({ jsonrpc: '2.0', id: 7, method: 'tools/call', params: { name: 'add_event', arguments: { title: 'X', start: `${date}T09:00` } } }, READ_KEY);
  assert.equal(refused.json.result.isError, true);
  assert.match(refused.json.result.content[0].text, /only read/);

  const failed = await rpc({ jsonrpc: '2.0', id: 8, method: 'tools/call', params: { name: 'add_event', arguments: { title: 'X' } } });
  assert.equal(failed.json.result.isError, true);
  assert.match(failed.json.result.content[0].text, /start/);

  const id = /Foreldremøte.*\(id: ([^,)]+)/.exec(read.json.result.content[0].text)[1];
  const refusedDelete = await rpc({ jsonrpc: '2.0', id: 10, method: 'tools/call', params: { name: 'delete_event', arguments: { id } } }, READ_KEY);
  assert.equal(refusedDelete.json.result.isError, true);
  const deleted = await rpc({ jsonrpc: '2.0', id: 11, method: 'tools/call', params: { name: 'delete_event', arguments: { id } } });
  assert.equal(deleted.json.result.isError, false, deleted.text);
  assert.match(deleted.json.result.content[0].text, /^Deleted: Foreldremøte/);
  assert.ok(!storedEvents().some(e => e.id === id));

  const unknown = await rpc({ jsonrpc: '2.0', id: 9, method: 'nope' });
  assert.equal(unknown.json.error.code, -32601);

  const stream = await call('GET', { key: WRITE_KEY }, { headers: { accept: 'text/event-stream' } });
  assert.equal(stream.status, 405);
});

test('a CORS preflight is answered', async () => {
  const res = await call('OPTIONS');
  assert.equal(res.status, 204);
  assert.equal(res.headers['access-control-allow-origin'], '*');
});
