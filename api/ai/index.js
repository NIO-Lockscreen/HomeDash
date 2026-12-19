// The AI link: /api/ai?key=<key>
//
// One URL that an AI (a chat with a link, an agent, an MCP client) uses to
// read the calendar and Sofia's days and, with the write key, to add and
// delete tasks and give them pictures. See "The AI link" in README.md.
//
//   GET    /api/ai?key=K                      the calendar as text (format=json for JSON)
//   GET    /api/ai?key=K&action=add&title=..  add a task by opening a link
//   GET    /api/ai?key=K&action=picture&id=.. give a task a picture
//   GET    /api/ai?key=K&action=delete&id=..  delete a task (date=.. or series=1 if it repeats)
//   POST   /api/ai?key=K  {title, start, ...} add a task (or {action: "picture" | "delete", id, ...})
//   DELETE /api/ai?key=K&id=..                delete a task, as action=delete
//   GET    /api/ai?key=K&action=suggest&..    suggest a tip (or POST {action: "suggest", ...})
//   GET    /api/ai?key=K&action=suggestions   what became of the tips suggested
//   POST   /api/ai?key=K  {"jsonrpc": "2.0"}  MCP (Streamable HTTP, stateless)
//
// `add` is for plans somebody has confirmed: it goes straight into the
// calendar. `suggest` is for tips nobody has said yes to (NIO Day, a big game
// night): it only puts them in the private suggestion queue, and they become
// events once somebody picks them on the wall and presses "Legg til valgte"
// (see _suggestions.js). Neither sends an invitation or an email.
//
// Keys live in Vercel's environment: AI_API_KEY reads and writes,
// AI_READ_KEY (optional) only reads. Writes go through /api/events itself,
// called in-process with the admin PIN, so they get every guard a save from
// the phone gets: the confirmed read-modify-write, the version marker every
// screen watches, stock pictures, reminders.
import crypto from 'node:crypto';
import { Readable } from 'node:stream';
import { head, put } from '@vercel/blob';
import eventsHandler from '../events.js';
import {
  organizerTimeZone,
  readRange,
  expandOccurrences,
  sofiaDays,
  overviewText,
  overviewJson,
  helpLines,
  taskFromInput,
  findSameTask,
  describeTask,
  eventScope,
  isDateKey
} from '../_ai-calendar.js';
import { aiView } from '../_suggestions.js';
import { enqueueSuggestion, readQueue } from '../_suggestion-store.js';

const MIN_KEY_LENGTH = 16;
const MAX_BODY_BYTES = 6 * 1024 * 1024;
const MAX_IMAGE_BYTES = 4 * 1024 * 1024;
const IMAGE_FETCH_TIMEOUT_MS = 8000;
const MAX_REDIRECTS = 3;
const MCP_VERSIONS = ['2025-06-18', '2025-03-26', '2024-11-05'];

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

function cors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Api-Key, Mcp-Protocol-Version, Mcp-Session-Id');
}

function sendJson(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload, null, 2));
}

function sendText(res, status, text) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'text/plain; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  // The link carries a key: keep pages built from it out of search engines.
  res.setHeader('X-Robots-Tag', 'noindex, nofollow');
  res.end(text);
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', chunk => {
      size += chunk.length;
      if (size > MAX_BODY_BYTES) {
        reject(httpError(413, 'That is too much to send at once. A picture sent as base64 can be about 3 MB.'));
        req.destroy();
        return;
      }
      chunks.push(Buffer.from(chunk));
    });
    req.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
    req.on('error', reject);
  });
}

// ---- keys -----------------------------------------------------------------

function sameSecret(given, expected) {
  const a = crypto.createHash('sha256').update(String(given)).digest();
  const b = crypto.createHash('sha256').update(String(expected)).digest();
  return crypto.timingSafeEqual(a, b);
}

function givenKey(req, url) {
  const auth = String(req.headers.authorization || '');
  const bearer = /^Bearer\s+(.+)$/i.exec(auth)?.[1];
  return String(url.searchParams.get('key') || bearer || req.headers['x-api-key'] || '').trim();
}

// 'write', 'read', or throws 401/503.
function access(req, url) {
  const writeKey = String(process.env.AI_API_KEY || '').trim();
  const readKey = String(process.env.AI_READ_KEY || '').trim();
  if (!writeKey && !readKey) {
    throw httpError(503, 'The AI link is not set up yet: add AI_API_KEY (at least 16 random characters) in Vercel → Settings → Environment Variables, then redeploy.');
  }
  for (const [name, value] of [['AI_API_KEY', writeKey], ['AI_READ_KEY', readKey]]) {
    if (value && value.length < MIN_KEY_LENGTH) throw httpError(503, `${name} is too short: use at least ${MIN_KEY_LENGTH} random characters.`);
  }
  const key = givenKey(req, url);
  if (key && writeKey && sameSecret(key, writeKey)) return 'write';
  if (key && readKey && sameSecret(key, readKey)) return 'read';
  throw httpError(401, key ? 'That key is not right.' : 'This link needs its key: /api/ai?key=…');
}

// ---- the task list, through /api/events -----------------------------------

// Runs /api/events in this process, as if the phone had sent the request
// with the admin PIN. Returns { status, payload }.
async function callEvents(method, { search = '', body } = {}) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const req = Readable.from(text ? [text] : []);
  req.method = method;
  req.url = `/api/events${search}`;
  req.headers = { host: 'localhost', 'content-type': 'application/json', 'x-admin-pin': process.env.ADMIN_PIN || '' };
  let raw = '';
  const headers = {};
  const res = {
    statusCode: 200,
    setHeader(name, value) { headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return headers[String(name).toLowerCase()]; },
    end(chunk) { if (chunk !== undefined && chunk !== null) raw += String(chunk); }
  };
  await eventsHandler(req, res);
  let payload = {};
  try { payload = raw ? JSON.parse(raw) : {}; } catch {}
  return { status: res.statusCode, payload };
}

async function readDocument({ fresh = false } = {}) {
  const { status, payload } = await callEvents('GET', { search: `?scope=all${fresh ? '&fresh=1' : ''}` });
  if (status !== 200) throw httpError(502, payload.error || 'Could not read the calendar.');
  return {
    events: Array.isArray(payload.events) ? payload.events : [],
    daughterPeriods: payload.daughterPeriods,
    fresh: payload.fresh !== false
  };
}

// A write is built on a confirmed-current read, like every save.
async function readForWrite() {
  const document = await readDocument({ fresh: true });
  if (!document.fresh) throw httpError(503, 'The calendar store is still catching up with a recent change. Nothing was changed; try again in a few seconds.');
  return document;
}

// ---- pictures ---------------------------------------------------------------

const IMAGE_TYPES = {
  'image/jpeg': '.jpg',
  'image/png': '.png',
  'image/webp': '.webp',
  'image/gif': '.gif'
};

function sniffImageType(buffer) {
  if (buffer.length < 12) return '';
  if (buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return 'image/png';
  if (buffer.subarray(0, 4).toString('latin1') === 'GIF8') return 'image/gif';
  if (buffer.subarray(0, 4).toString('latin1') === 'RIFF' && buffer.subarray(8, 12).toString('latin1') === 'WEBP') return 'image/webp';
  return '';
}

// Width and height from the file's header, for the TV album's layout. Zero
// when it cannot tell; nothing depends on it being known.
export function imageSize(buffer, type) {
  try {
    if (type === 'image/png') return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
    if (type === 'image/gif') return { width: buffer.readUInt16LE(6), height: buffer.readUInt16LE(8) };
    if (type === 'image/webp') {
      const chunk = buffer.subarray(12, 16).toString('latin1');
      if (chunk === 'VP8 ') return { width: buffer.readUInt16LE(26) & 0x3fff, height: buffer.readUInt16LE(28) & 0x3fff };
      if (chunk === 'VP8L') {
        const bits = buffer.readUInt32LE(21);
        return { width: (bits & 0x3fff) + 1, height: ((bits >> 14) & 0x3fff) + 1 };
      }
      if (chunk === 'VP8X') return { width: buffer.readUIntLE(24, 3) + 1, height: buffer.readUIntLE(27, 3) + 1 };
    }
    if (type === 'image/jpeg') {
      let at = 2;
      while (at + 9 < buffer.length) {
        if (buffer[at] !== 0xff) { at += 1; continue; }
        const marker = buffer[at + 1];
        if (marker === 0xd8 || marker === 0x01 || (marker >= 0xd0 && marker <= 0xd7) || marker === 0xff) { at += marker === 0xff ? 1 : 2; continue; }
        const length = buffer.readUInt16BE(at + 2);
        // SOF0-SOF15, except DHT (C4), JPG (C8) and DAC (CC).
        if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker)) {
          // EXIF orientation is not read here: a turned photo has its sides swapped.
          return { width: buffer.readUInt16BE(at + 7), height: buffer.readUInt16BE(at + 5) };
        }
        at += 2 + length;
      }
    }
  } catch {}
  return { width: 0, height: 0 };
}

// No fetching from this machine's own network or a cloud's metadata address.
function isPrivateHost(hostname) {
  const host = String(hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!host || host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.local') || host.endsWith('.internal')) return true;
  const v4 = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (v4) {
    const [a, b] = [Number(v4[1]), Number(v4[2])];
    return a === 0 || a === 10 || a === 127 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31)
      || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127) || a >= 224;
  }
  if (host.includes(':')) return host === '::' || host === '::1' || /^f[cd]/.test(host) || /^fe[89ab]/.test(host) || host.startsWith('::ffff:');
  return false;
}

async function readLimited(response) {
  const declared = Number(response.headers.get('content-length'));
  if (Number.isFinite(declared) && declared > MAX_IMAGE_BYTES) throw httpError(400, 'That picture is over 4 MB.');
  const reader = response.body?.getReader();
  if (!reader) return Buffer.from(await response.arrayBuffer());
  const chunks = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    size += value.length;
    if (size > MAX_IMAGE_BYTES) {
      await reader.cancel().catch(() => {});
      throw httpError(400, 'That picture is over 4 MB.');
    }
    chunks.push(Buffer.from(value));
  }
  return Buffer.concat(chunks);
}

async function downloadImage(link) {
  let url;
  try {
    url = new URL(String(link).trim());
  } catch {
    throw httpError(400, 'The picture link is not a web address.');
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), IMAGE_FETCH_TIMEOUT_MS);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop += 1) {
      if (!['http:', 'https:'].includes(url.protocol)) throw httpError(400, 'The picture link must start with https:// or http://.');
      if (isPrivateHost(url.hostname)) throw httpError(400, 'The picture link points at a private address.');
      const response = await fetch(url, {
        redirect: 'manual',
        signal: controller.signal,
        headers: { Accept: 'image/jpeg,image/png,image/webp,image/gif;q=0.9,*/*;q=0.1', 'User-Agent': 'HomeDash/1.0 (picture fetch)' }
      });
      if (response.status >= 300 && response.status < 400 && response.headers.get('location')) {
        url = new URL(response.headers.get('location'), url);
        continue;
      }
      if (!response.ok) throw httpError(400, `The picture link answered ${response.status}.`);
      return await readLimited(response);
    }
    throw httpError(400, 'The picture link redirects too many times.');
  } catch (error) {
    if (error?.name === 'AbortError') throw httpError(400, 'The picture link took too long to answer.');
    if (error?.statusCode) throw error;
    throw httpError(400, `Could not fetch the picture: ${error?.message || error}`);
  } finally {
    clearTimeout(timer);
  }
}

function decodeBase64Image(value) {
  const text = String(value || '').trim();
  const data = /^data:[^;,]*;base64,(.*)$/is.exec(text)?.[1] ?? text;
  const buffer = Buffer.from(data.replace(/\s+/g, ''), 'base64');
  if (!buffer.length) throw httpError(400, 'imageBase64 holds no picture.');
  if (buffer.length > MAX_IMAGE_BYTES) throw httpError(400, 'That picture is over 4 MB.');
  return buffer;
}

function pictureSource(input) {
  const base64 = input.imageBase64 ?? input.image_base64;
  const link = input.imageUrl ?? input.image_url ?? input.image;
  if (base64 && String(base64).trim()) return { base64 };
  if (link && String(link).trim()) return { link };
  return null;
}

// Stores the picture where the phone's uploads go, named by its bytes, so the
// same picture sent twice is stored once. Returns the image fields for a task.
// Also used when a calendar suggestion with a picture is approved.
export async function storePicture(source) {
  const buffer = source.base64 ? decodeBase64Image(source.base64) : await downloadImage(source.link);
  const type = sniffImageType(buffer);
  if (!type) throw httpError(400, 'That is not a JPEG, PNG, WebP or GIF picture.');
  const hash = crypto.createHash('sha256').update(buffer).digest('hex');
  const pathname = `home-organizer/images/${hash.slice(0, 2)}/${hash.slice(0, 32)}${IMAGE_TYPES[type]}`;
  let url = '';
  try {
    url = (await head(pathname)).url;
  } catch {}
  if (!url) {
    const blob = await put(pathname, buffer, {
      access: 'public',
      contentType: type,
      addRandomSuffix: false,
      cacheControlMaxAge: 60 * 60 * 24 * 365
    });
    url = blob.url;
  }
  const size = imageSize(buffer, type);
  return {
    imageUrl: url,
    imageFocusX: 50,
    imageFocusY: 38,
    imageZoom: 1.01,
    imageFocusSource: 'manual',
    imageNaturalWidth: size.width,
    imageNaturalHeight: size.height,
    imageInheritedFrom: '',
    imageInheritedKeyword: '',
    imageStockWord: '',
    imageStockImageId: '',
    imageStockManual: false
  };
}

// ---- reads and writes -------------------------------------------------------

function readOptions(input) {
  const scope = String(input.scope || 'all').trim().toLowerCase();
  if (!['all', 'family', 'work', 'both'].includes(scope)) throw httpError(400, '`scope` must be all, family or work.');
  return {
    scope: scope === 'both' ? 'all' : scope,
    from: input.from,
    to: input.to,
    days: input.days
  };
}

async function calendarRead(input) {
  const options = readOptions(input);
  const now = new Date();
  const timeZone = organizerTimeZone();
  const range = readRange(options, now, timeZone);
  const document = await readDocument();
  const occurrences = expandOccurrences(document.events, range.start, range.end, { timeZone, scope: options.scope });
  const sofia = sofiaDays(document.daughterPeriods, range);
  return { occurrences, sofia, range, scope: options.scope, now, timeZone };
}

async function addTask(input) {
  const { event: task, notes } = taskFromInput(input);
  const picture = pictureSource(input);
  const current = await readForWrite();
  const same = findSameTask(current.events, task);
  if (same) {
    return {
      status: 'exists',
      event: same,
      notes,
      text: `Already in the calendar, nothing added: ${describeTask(same)} (id: ${same.id}).`
    };
  }
  const image = picture ? await storePicture(picture) : null;
  const { status, payload } = await callEvents('POST', { body: { ...task, ...(image || {}) } });
  if (status >= 300) throw httpError(status, payload.error || 'Could not add the task.');
  const event = payload.event || {};
  if (eventScope(task) === 'family' && eventScope(event) === 'both') {
    notes.push('It names Sofia and is in work hours, so it is on the work calendar too.');
  }
  const pictureText = image
    ? ' With the picture.'
    : payload.imageAutoFilled && payload.imageStock?.word
      ? ` It got a stock picture for "${payload.imageStock.word}".`
      : '';
  return {
    status: 'added',
    event,
    notes,
    text: `Added: ${describeTask(event)} (id: ${event.id}).${pictureText}${notes.length ? ` ${notes.join(' ')}` : ''}`
  };
}

async function setPicture(input) {
  const id = String(input.id || '').trim().split('::')[0];
  if (!id) throw httpError(400, '`id` is required: the id the calendar read gives for the task.');
  const picture = pictureSource(input);
  if (!picture) throw httpError(400, 'Send the picture as `image`/`imageUrl` (a link) or `imageBase64`.');
  const current = await readForWrite();
  const existing = current.events.find(event => String(event.id) === id);
  if (!existing) throw httpError(404, 'No task has that id.');
  const image = await storePicture(picture);
  // The whole task is sent back with the new picture, without its stamp, as
  // the phone's editor does. A face box found on the old photo does not fit
  // the new one, so it covers the whole picture now.
  const { updatedAt, ...rest } = existing;
  const body = {
    ...rest,
    ...image,
    ...(existing.imageFocusBox ? { imageFocusBox: { left: 0, top: 0, right: 100, bottom: 100 } } : {})
  };
  const { status, payload } = await callEvents('PUT', { body });
  if (status >= 300) throw httpError(status, payload.error || 'Could not change the picture.');
  const event = payload.event || {};
  if (payload.imageUrlAccepted === false) {
    throw httpError(409, 'The calendar kept the picture it had: the task changed on another screen at the same moment. Try again.');
  }
  return { status: 'picture', event, text: `New picture on ${describeTask(event)} (id: ${event.id}).` };
}

function saysYes(value) {
  return value === true || /^(1|true|yes|all)$/i.test(String(value ?? '').trim());
}

// Whether a task falls on a day (YYYY-MM-DD), in the organizer's time zone. A
// date taken out of a repeating task does not count.
function fallsOn(event, date, timeZone) {
  const day = readRange({ from: date, days: 1 }, new Date(), timeZone);
  return expandOccurrences([event], day.start, day.end, { timeZone }).length > 0;
}

// Deletes a task by the id the read gives. A repeating task needs `date` (that
// one date goes, as "delete only this occurrence" on the phone) or `series`
// (every date goes): an AI that meant one Monday must not wipe the whole
// series by accident. Goes through /api/events like a delete from the phone,
// so the screens and the email reminders follow.
async function deleteTask(input) {
  const id = String(input.id || '').trim().split('::')[0];
  if (!id) throw httpError(400, '`id` is required: the id the calendar read gives for the task.');
  const date = String(input.date ?? '').trim();
  if (date && !isDateKey(date)) throw httpError(400, '`date` must be a day like 2026-12-05.');
  const series = saysYes(input.series);
  const current = await readForWrite();
  const existing = current.events.find(event => String(event.id) === id);
  if (!existing) throw httpError(404, 'No task has that id. It may be deleted already: read the calendar again for the ids.');
  const repeats = ['weekly', 'biweekly', 'yearly'].includes(existing.repeat);
  const timeZone = organizerTimeZone();

  if (repeats && !series) {
    if (!date) {
      throw httpError(400, `${describeTask(existing)} repeats. Send \`date\` (YYYY-MM-DD) to delete that one date, or \`series\`: true to delete every date.`);
    }
    const excluded = Array.isArray(existing.excludedDates) ? existing.excludedDates.map(String) : [];
    if (excluded.includes(date)) {
      return { status: 'deleted', event: existing, text: `${date} was already deleted from ${describeTask(existing)}. Nothing changed.` };
    }
    if (!fallsOn(existing, date, timeZone)) {
      throw httpError(400, `${describeTask(existing)} is not on ${date}. Nothing was deleted.`);
    }
    // The whole task is sent back with the date taken out, without its stamp,
    // as the phone does.
    const { updatedAt, ...rest } = existing;
    const { status, payload } = await callEvents('PUT', { body: { ...rest, excludedDates: [...excluded, date].sort() } });
    if (status >= 300) throw httpError(status, payload.error || 'Could not delete that date.');
    return { status: 'deleted', event: payload.event || existing, text: `Deleted ${date} from ${describeTask(existing)}. Its other dates stay.` };
  }

  // A single task is one date: a `date` that is not its date is a mix-up.
  if (!repeats && date && !fallsOn(existing, date, timeZone)) {
    throw httpError(400, `${describeTask(existing)} is not on ${date}. Nothing was deleted.`);
  }
  const { status, payload } = await callEvents('DELETE', { search: `?id=${encodeURIComponent(id)}` });
  if (status === 404) throw httpError(404, 'No task has that id. It may be deleted already: read the calendar again for the ids.');
  if (status >= 300) throw httpError(status, payload.error || 'Could not delete the task.');
  return { status: 'deleted', event: existing, text: `Deleted: ${describeTask(existing)}${repeats ? ', every date' : ''} (id: ${existing.id}).` };
}

// ---- suggestions --------------------------------------------------------------

function describeSuggestion(item) {
  return describeTask({ ...item, scope: 'family', repeat: 'none' }).replace(/ \(family\)$/, '');
}

// Puts a tip in the private suggestion queue. Nothing goes into the calendar:
// it waits under Kalenderforslag on the wall until somebody adds or dismisses
// it. The same tip twice is one tip - also sent again worded or timed a little
// differently (see findSameSuggestion in _suggestions.js) - so one turned down
// stays turned down, and a tip that is in the calendar already is not
// suggested.
async function suggestEvent(input) {
  const now = new Date();
  const outcome = await enqueueSuggestion(input, { now, readEvents: async () => (await readDocument()).events });
  if (outcome.status === 'in-calendar') {
    const same = outcome.event;
    return { status: 'in-calendar', event: same, text: `Already in the calendar, so not suggested: ${describeTask(same)} (id: ${same.id}).` };
  }
  const { item, notes } = outcome;
  const view = aiView(item, now);
  if (outcome.status === 'exists') {
    const near = outcome.match === 'near';
    return {
      status: 'exists',
      match: outcome.match,
      suggestion: view,
      text: near
        ? `Looks like the same event as a tip already sent (${view.status}), so nothing was added: ${describeSuggestion(item)} (id: ${item.id}). The same name at about the same time counts as the same tip; a different day, or more than two hours apart, is a new one.`
        : `Already suggested (${view.status}), nothing added: ${describeSuggestion(item)} (id: ${item.id}).`
    };
  }
  return {
    status: 'suggested',
    suggestion: view,
    notes,
    text: `Suggested: ${describeSuggestion(item)} (id: ${item.id}). It waits under Kalenderforslag on the wall; nothing is in the calendar until somebody adds it.${notes.length ? ` ${notes.join(' ')}` : ''}`
  };
}

// What became of the tips: waiting, added (with the event's id), dismissed or
// expired. Newest first.
async function listSuggestions(input) {
  const wanted = String(input.status || '').trim().toLowerCase();
  if (wanted && !['pending', 'approved', 'dismissed', 'expired'].includes(wanted)) {
    throw httpError(400, '`status` must be pending, approved, dismissed or expired.');
  }
  const now = new Date();
  const { queue } = await readQueue({ attempts: 2 });
  const list = Object.values(queue.items)
    .map(item => ({ item, view: aiView(item, now) }))
    .filter(({ view }) => !wanted || view.status === wanted)
    .sort((a, b) => String(b.item.createdAt).localeCompare(String(a.item.createdAt)))
    .slice(0, 100);
  const lines = list.map(({ item, view }) => `- [${view.status}] ${describeSuggestion(item)} (id: ${item.id}${view.eventId ? `, event id: ${view.eventId}` : ''})`);
  return {
    status: 'suggestions',
    suggestions: list.map(({ view }) => view),
    text: list.length ? `Suggestions${wanted ? ` (${wanted})` : ''}, newest first:\n${lines.join('\n')}` : `No suggestions${wanted ? ` that are ${wanted}` : ''}.`
  };
}

async function writeAction(input) {
  const action = String(input.action || 'add').trim().toLowerCase();
  if (action === 'add') return addTask(input);
  if (action === 'picture' || action === 'set-picture' || action === 'set_picture') return setPicture(input);
  if (action === 'delete' || action === 'remove') return deleteTask(input);
  if (action === 'suggest') return suggestEvent(input);
  if (action === 'suggestions' || action === 'list-suggestions' || action === 'list_suggestions') return listSuggestions(input);
  throw httpError(400, 'Unknown action. Use add, picture, delete, suggest or suggestions.');
}

const CREATED = new Set(['added', 'suggested']);

// ---- MCP --------------------------------------------------------------------

const READ_TOOLS = [
  {
    name: 'get_calendar',
    title: 'Read the calendar',
    description: "Events in the HomeDash family calendar (and work calendar), with Sofia's days marked. Times are the organizer's local time. Default: today and the next 30 days, both calendars.",
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'First day, YYYY-MM-DD. Default today.' },
        to: { type: 'string', description: 'Last day, YYYY-MM-DD (inclusive).' },
        days: { type: 'integer', minimum: 1, maximum: 400, description: 'Number of days from `from`, when `to` is not given. Default 30.' },
        scope: { type: 'string', enum: ['all', 'family', 'work'], description: 'Which calendar. Default all.' }
      }
    },
    annotations: { readOnlyHint: true }
  },
  {
    name: 'get_sofia_days',
    title: "Sofia's days",
    description: "The days Sofia stays here (the day she arrives and the day she goes back both count), whether today is one, and the next period.",
    inputSchema: {
      type: 'object',
      properties: {
        from: { type: 'string', description: 'First day, YYYY-MM-DD. Default today.' },
        to: { type: 'string', description: 'Last day, YYYY-MM-DD (inclusive).' },
        days: { type: 'integer', minimum: 1, maximum: 400, description: 'Number of days from `from`. Default 30.' }
      }
    },
    annotations: { readOnlyHint: true }
  }
];

const WRITE_TOOLS = [
  {
    name: 'add_event',
    title: 'Add an event',
    description: 'Adds a task/event to the calendar; it shows on the wall and the phones within a minute. Adding the same title at the same time again changes nothing.',
    inputSchema: {
      type: 'object',
      required: ['title', 'start'],
      properties: {
        title: { type: 'string', maxLength: 80 },
        start: { type: 'string', description: 'Local date and time, e.g. 2026-12-05T14:00. A date alone is put at 09:00. An offset (Z, +01:00) is honoured.' },
        end: { type: 'string', description: 'Local date and time, after start. Optional.' },
        location: { type: 'string', maxLength: 90 },
        note: { type: 'string', maxLength: 300 },
        repeat: { type: 'string', enum: ['none', 'weekly', 'biweekly', 'yearly'], description: 'Default none.' },
        scope: { type: 'string', enum: ['family', 'work', 'both'], description: "Which calendar: family, work, or both (shows on both). Default family. A family event that names Sofia and is on a weekday between 08:00 and 16:00 goes on both." },
        image_url: { type: 'string', description: 'A public link to a JPEG, PNG, WebP or GIF picture (up to 4 MB) for the event.' },
        image_base64: { type: 'string', description: 'The picture itself as base64 or a data: URI, instead of image_url.' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  },
  {
    name: 'set_event_picture',
    title: "Set an event's picture",
    description: "Gives an event already in the calendar a new picture. Get the event's id from get_calendar.",
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        image_url: { type: 'string', description: 'A public link to a JPEG, PNG, WebP or GIF picture (up to 4 MB).' },
        image_base64: { type: 'string', description: 'The picture itself as base64 or a data: URI, instead of image_url.' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true }
  },
  {
    name: 'delete_event',
    title: 'Delete an event',
    description: "Deletes an event from the calendar; it goes from the wall and the phones within a minute. Get the event's id from get_calendar. A repeating event needs `date` (only that date goes) or `series: true` (every date goes).",
    inputSchema: {
      type: 'object',
      required: ['id'],
      properties: {
        id: { type: 'string' },
        date: { type: 'string', description: 'YYYY-MM-DD. For a repeating event: delete only this date. For a single event: optional, checked against its date.' },
        series: { type: 'boolean', description: 'For a repeating event: true deletes every date of it.' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false }
  },
  {
    name: 'suggest_event',
    title: 'Suggest an event',
    description: 'Puts a proactive tip - something nobody has said they are going to, like NIO Day or a big game night - in the private Kalenderforslag list on the wall. Nothing is added to the calendar until somebody picks it there and presses "Legg til valgte"; then it goes to the family calendar only. For a plan somebody has confirmed, use add_event instead. No invitation or email is sent. The same event again changes nothing, whatever became of it (a dismissed tip stays dismissed): that is the same name, ignoring case, punctuation and the year, starting at most two hours apart (or on the same day when either has no time). A different day, or more than two hours apart, is a new tip.',
    inputSchema: {
      type: 'object',
      required: ['title', 'start', 'why'],
      properties: {
        title: { type: 'string', maxLength: 80, description: 'The name of the event.' },
        start: { type: 'string', description: 'Local date and time, e.g. 2027-01-09T19:00. A date alone shows without a time. An offset (Z, +01:00) is honoured.' },
        end: { type: 'string', description: 'Local date and time, after start. Optional.' },
        location: { type: 'string', maxLength: 90 },
        why: { type: 'string', maxLength: 500, description: 'Why it is worth adding, in a sentence or two. Shown with the suggestion.' },
        url: { type: 'string', description: 'A public link about the event (https://...). Optional.' },
        image_url: { type: 'string', description: 'A public link to a JPEG, PNG, WebP or GIF picture (up to 4 MB). Shown with the suggestion and copied to the event if it is added.' },
        expires: { type: 'string', description: 'When to stop showing it, e.g. the last day to buy tickets. Default: its end, or the end of its day.' }
      }
    },
    annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
  },
  {
    name: 'list_suggestions',
    title: 'List suggestions',
    description: 'What became of the suggestions: pending (waiting on the wall), approved (with the id of the event it became), dismissed or expired. Newest first.',
    inputSchema: {
      type: 'object',
      properties: {
        status: { type: 'string', enum: ['pending', 'approved', 'dismissed', 'expired'], description: 'Only these. Default: all.' }
      }
    },
    annotations: { readOnlyHint: true }
  }
];

function mcpInstructions(level) {
  return [
    'HomeDash is a family calendar shown on a wall screen and on phones.',
    "Use get_calendar to see events (each has an id) and get_sofia_days for the days Sofia stays here.",
    `Times are local ${organizerTimeZone()} time.`,
    level === 'write'
      ? 'add_event adds an event somebody has confirmed (family calendar unless scope is work or both), set_event_picture gives one a picture from a public image link, and delete_event deletes one by its id (a repeating one needs date or series). suggest_event only proposes a tip nobody has said yes to: it waits in the Kalenderforslag list on the wall until somebody adds it; list_suggestions shows what became of each.'
      : 'This key can only read.'
  ].join(' ');
}

async function callTool(name, args, level) {
  const input = args && typeof args === 'object' ? args : {};
  if (name === 'get_calendar') {
    const read = await calendarRead(input);
    return overviewText({ ...read, link: null });
  }
  if (name === 'get_sofia_days') {
    const read = await calendarRead({ ...input, scope: 'all' });
    const json = overviewJson(read).sofia;
    const lines = [
      `Today (${read.range.today}) is ${json.today ? '' : 'not '}one of Sofia's days.`,
      json.current ? `Current period: ${json.current.start} to ${json.current.end}.` : '',
      json.next ? `Next period: ${json.next.start} to ${json.next.end}.` : '',
      `Periods from ${read.range.from} to ${read.range.to} (start and end both count as her days):`,
      ...json.periods.map(p => `- ${p.start} to ${p.end}${p.changed ? ' (moved by hand)' : ''}${p.added ? ' (added by hand)' : ''}`),
      json.periods.length ? '' : '- none'
    ];
    return lines.filter(Boolean).join('\n');
  }
  const writers = { add_event: addTask, set_event_picture: setPicture, delete_event: deleteTask, suggest_event: suggestEvent, list_suggestions: listSuggestions };
  if (Object.hasOwn(writers, name)) {
    if (level !== 'write') throw httpError(403, 'This key can only read.');
    return (await writers[name](input)).text;
  }
  throw Object.assign(new Error(`Unknown tool: ${name}`), { rpcCode: -32602 });
}

async function handleRpc(message, level) {
  const { id, method, params } = message || {};
  const isRequest = id !== undefined && id !== null;
  const reply = result => (isRequest ? { jsonrpc: '2.0', id, result } : null);
  const fail = (code, text) => (isRequest ? { jsonrpc: '2.0', id, error: { code, message: text } } : null);
  if (!message || message.jsonrpc !== '2.0' || typeof method !== 'string') return fail(-32600, 'Invalid request.');
  if (method.startsWith('notifications/')) return null;
  if (method === 'initialize') {
    const asked = String(params?.protocolVersion || '');
    return reply({
      protocolVersion: MCP_VERSIONS.includes(asked) ? asked : MCP_VERSIONS[0],
      capabilities: { tools: { listChanged: false } },
      serverInfo: { name: 'homedash', title: 'HomeDash calendar', version: '1.0.0' },
      instructions: mcpInstructions(level)
    });
  }
  if (method === 'ping') return reply({});
  if (method === 'tools/list') return reply({ tools: level === 'write' ? [...READ_TOOLS, ...WRITE_TOOLS] : READ_TOOLS });
  if (method === 'tools/call') {
    try {
      const text = await callTool(params?.name, params?.arguments, level);
      return reply({ content: [{ type: 'text', text }], isError: false });
    } catch (error) {
      if (error?.rpcCode) return fail(error.rpcCode, error.message);
      // A tool that ran and failed answers with the reason, for the model to read.
      return reply({ content: [{ type: 'text', text: error?.message || 'Something went wrong.' }], isError: true });
    }
  }
  if (method === 'resources/list') return reply({ resources: [] });
  if (method === 'prompts/list') return reply({ prompts: [] });
  return fail(-32601, `Method not found: ${method}`);
}

async function handleMcp(res, body, level) {
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const replies = [];
  for (const message of messages) {
    const reply = await handleRpc(message, level);
    if (reply) replies.push(reply);
  }
  if (!replies.length) {
    res.statusCode = 202;
    res.end();
    return;
  }
  sendJson(res, 200, batch ? replies : replies[0]);
}

// ---- the handler ------------------------------------------------------------

function inputFromQuery(url) {
  const input = {};
  for (const [name, value] of url.searchParams) if (name !== 'key') input[name] = value;
  return input;
}

function linkFor(req, url, level) {
  const proto = String(req.headers['x-forwarded-proto'] || 'https').split(',')[0].trim();
  const host = String(req.headers['x-forwarded-host'] || req.headers.host || '').split(',')[0].trim();
  return { base: `${proto}://${host}${url.pathname}`, key: givenKey(req, url), canWrite: level === 'write' };
}

function wantsJson(input) {
  return String(input.format || '').toLowerCase() === 'json';
}

export default async function handler(req, res) {
  cors(res);
  const url = new URL(req.url, `https://${req.headers.host || 'localhost'}`);
  const query = inputFromQuery(url);
  try {
    if (req.method === 'OPTIONS') {
      res.statusCode = 204;
      res.end();
      return;
    }

    // An MCP client opening its event stream: this server has none.
    const accept = String(req.headers.accept || '');
    if (req.method === 'GET' && accept.includes('text/event-stream') && !accept.includes('text/html') && !accept.includes('text/plain')) {
      res.setHeader('Allow', 'POST');
      sendJson(res, 405, { error: 'This MCP server answers POST requests only.' });
      return;
    }

    const level = access(req, url);
    const link = linkFor(req, url, level);

    if (req.method === 'GET') {
      const action = String(query.action || '').toLowerCase();
      if (action && action !== 'read') {
        if (level !== 'write') throw httpError(403, 'This key can only read. Changes need the write key (AI_API_KEY).');
        const outcome = await writeAction(query);
        if (wantsJson(query)) sendJson(res, CREATED.has(outcome.status) ? 201 : 200, { ok: true, ...outcome });
        else sendText(res, CREATED.has(outcome.status) ? 201 : 200, `${outcome.text}\n`);
        return;
      }
      if (String(query.help || '') === '1') {
        sendText(res, 200, `${helpLines(link).join('\n')}\n`);
        return;
      }
      const read = await calendarRead(query);
      if (wantsJson(query)) sendJson(res, 200, overviewJson(read));
      else sendText(res, 200, overviewText({ ...read, link }));
      return;
    }

    if (req.method === 'POST') {
      const raw = await readBody(req);
      let body;
      try {
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch {
        if (String(req.headers['content-type'] || '').includes('json')) {
          sendJson(res, 400, { jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error.' } });
          return;
        }
        throw httpError(400, 'Send JSON.');
      }
      const isRpc = Array.isArray(body) ? body.some(item => item?.jsonrpc === '2.0') : body?.jsonrpc === '2.0';
      if (isRpc) {
        await handleMcp(res, body, level);
        return;
      }
      if (!body || typeof body !== 'object' || Array.isArray(body)) throw httpError(400, 'Send one task as a JSON object.');
      if (level !== 'write') throw httpError(403, 'This key can only read. Changes need the write key (AI_API_KEY).');
      const outcome = await writeAction({ ...query, ...body });
      sendJson(res, CREATED.has(outcome.status) ? 201 : 200, { ok: true, ...outcome });
      return;
    }

    // An HTTP DELETE is the delete action, with the id (and date or series)
    // in the link or a JSON body.
    if (req.method === 'DELETE') {
      if (level !== 'write') throw httpError(403, 'This key can only read. Changes need the write key (AI_API_KEY).');
      let body = {};
      try {
        const raw = await readBody(req);
        body = raw.trim() ? JSON.parse(raw) : {};
      } catch (error) {
        if (error?.statusCode) throw error;
        throw httpError(400, 'Send JSON, or put the id in the link.');
      }
      const outcome = await deleteTask({ ...query, ...(body && typeof body === 'object' && !Array.isArray(body) ? body : {}) });
      sendJson(res, 200, { ok: true, ...outcome });
      return;
    }

    res.setHeader('Allow', 'GET, POST, DELETE, OPTIONS');
    throw httpError(405, 'Use GET to read, POST to add or change, DELETE to delete.');
  } catch (error) {
    const status = Number(error?.statusCode) || 500;
    if (status >= 500) console.error('AI link:', error);
    const message = error?.message || 'Something went wrong.';
    if (req.method === 'POST' || req.method === 'DELETE' || wantsJson(query)) sendJson(res, status, { ok: false, error: message });
    else sendText(res, status, `${message}\n`);
  }
}

// For the tests.
export const _internal = { sniffImageType, imageSize, isPrivateHost, decodeBase64Image, handleRpc };
