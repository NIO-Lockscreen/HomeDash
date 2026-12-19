// Where the calendar suggestions are kept (see _suggestions.js for what they
// are), and how a change to them reaches the screens.
//
// Every blob in this store is public: its address reaches every screen
// through `versionUrl`, so anybody can work out the URL of any path in it.
// The queue is therefore sealed, like the TV's Google refresh token
// (_tv-state.js): AES-256-GCM under a key derived with HKDF from
// BLOB_READ_WRITE_TOKEN, which only the server has and which can already read
// and write the whole store, so holding it gives nothing new. What lies at the
// public address is ciphertext; titles, reasons and links never leave the
// server except to the admin PIN (/api/suggestions) and the AI write key
// (/api/ai).
//
// A change also rewrites a tiny public marker holding a random value and
// nothing else. Screens with the admin PIN read it off the Blob CDN every few
// minutes, which is free while it is unchanged (a CDN cache HIT is not a
// billed operation), and only spend a real read on the queue when it moved.
import { head, put } from '@vercel/blob';
import crypto from 'node:crypto';
import { readJsonFresh } from './_tv-state.js';
import { normalizeQueue, emptyQueue, pruneQueue, suggestionFromInput, addSuggestion, findSameEvent } from './_suggestions.js';

export const SUGGESTIONS_PATH = 'home-organizer/suggestions.sealed.json';
export const SUGGESTIONS_MARKER_PATH = 'home-organizer/suggestions-version.json';
const MARKER_CACHE_MAX_AGE_S = 30 * 24 * 60 * 60;
const LIST_CACHE_MS = 30 * 1000;
const MAX_WRITE_ATTEMPTS = 3;
const WRITE_BUDGET_MS = 9000;
const SEAL_VERSION = 'v1';

let cache = null;
let cacheAt = 0;
let markerUrl = '';
let chain = Promise.resolve();

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function sealKey() {
  const token = String(process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  if (!token) throw httpError(503, 'Suggestions need the Blob store: BLOB_READ_WRITE_TOKEN is missing in Vercel.');
  return Buffer.from(crypto.hkdfSync('sha256', token, 'homedash-suggestions', 'queue-v1', 32));
}

// The queue as the ciphertext that is stored. The path is bound in as
// associated data, so a sealed queue cannot be passed off as anything else.
export function sealQueue(queue) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', sealKey(), iv);
  cipher.setAAD(Buffer.from(SUGGESTIONS_PATH, 'utf8'));
  const body = Buffer.concat([cipher.update(JSON.stringify(queue), 'utf8'), cipher.final()]);
  return JSON.stringify({
    sealed: [SEAL_VERSION, iv.toString('base64url'), body.toString('base64url'), cipher.getAuthTag().toString('base64url')].join('.')
  });
}

export function openQueue(stored) {
  const [version, iv, body, tag] = String(stored?.sealed || '').split('.');
  if (version !== SEAL_VERSION || !iv || !body || !tag) throw httpError(500, 'The suggestion queue is not in a form this build can read.');
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', sealKey(), Buffer.from(iv, 'base64url'));
    decipher.setAAD(Buffer.from(SUGGESTIONS_PATH, 'utf8'));
    decipher.setAuthTag(Buffer.from(tag, 'base64url'));
    const plain = Buffer.concat([decipher.update(Buffer.from(body, 'base64url')), decipher.final()]).toString('utf8');
    return normalizeQueue(JSON.parse(plain));
  } catch {
    // The key comes from BLOB_READ_WRITE_TOKEN: a queue sealed under an older
    // token cannot be opened. Nothing is overwritten; see README.
    throw httpError(500, `The suggestion queue cannot be opened (was BLOB_READ_WRITE_TOKEN changed?). Delete ${SUGGESTIONS_PATH} in the Vercel Blob dashboard to start an empty one.`);
  }
}

function rememberMarkerUrl(blobUrl) {
  if (markerUrl || !blobUrl) return;
  try {
    const url = new URL(blobUrl);
    url.pathname = `/${SUGGESTIONS_MARKER_PATH}`;
    url.search = '';
    markerUrl = url.toString();
  } catch {}
}

// Where the screens read the marker: the store's public address, worked out
// the same way @vercel/blob does from the token, or from a blob URL seen.
export function suggestionsMarkerUrl() {
  if (markerUrl) return markerUrl;
  const token = String(process.env.BLOB_READ_WRITE_TOKEN || '').trim();
  const storeId = token.split('_')[3] || '';
  if (/^[A-Za-z0-9]+$/.test(storeId)) return `https://${storeId.toLowerCase()}.public.blob.vercel-storage.com/${SUGGESTIONS_MARKER_PATH}`;
  return '';
}

// Reads the queue and says whether it is the copy the store holds (the CDN
// can hand back the one from before the last overwrite for up to a minute).
// { queue, fresh }. An empty queue when there is none yet.
export async function readQueue({ attempts = 3 } = {}) {
  const { value, fresh } = await readJsonFresh(SUGGESTIONS_PATH, { attempts });
  if (value === null) return { queue: emptyQueue(), fresh };
  return { queue: openQueue(value), fresh };
}

// For the lists: one try, and a copy this instance confirmed in the last half
// minute is good enough.
export async function loadQueueForList({ force = false } = {}) {
  if (!force && cache && Date.now() - cacheAt < LIST_CACHE_MS) return { queue: cache, fresh: true };
  const read = await readQueue({ attempts: force ? 2 : 1 });
  if (read.fresh) {
    cache = read.queue;
    cacheAt = Date.now();
  }
  return read;
}

async function writeQueue(queue) {
  const next = { ...normalizeQueue(queue), updatedAt: new Date().toISOString() };
  const body = sealQueue(next);
  const stored = await put(SUGGESTIONS_PATH, body, {
    access: 'public',
    allowOverwrite: true,
    contentType: 'application/json; charset=utf-8',
    cacheControlMaxAge: 0
  });
  rememberMarkerUrl(stored?.url);
  return { queue: next, bytes: Buffer.byteLength(body, 'utf8'), md5: crypto.createHash('md5').update(body, 'utf8').digest('hex') };
}

async function isStored(written) {
  try {
    const meta = await head(SUGGESTIONS_PATH);
    rememberMarkerUrl(meta?.url);
    if (Number(meta?.size) !== written.bytes) return false;
    const etag = String(meta?.etag || '').replace(/^W\//i, '').replace(/"/g, '').toLowerCase();
    return !/^[0-9a-f]{32}$/.test(etag) || etag === written.md5;
  } catch {
    return false;
  }
}

// Rewrites the marker with a new random value. A failure does not undo the
// change, which is stored; screens then see it on their next full look.
async function publishMarker() {
  try {
    await put(SUGGESTIONS_MARKER_PATH, JSON.stringify({ v: crypto.randomBytes(9).toString('hex') }), {
      access: 'public',
      allowOverwrite: true,
      contentType: 'application/json; charset=utf-8',
      cacheControlMaxAge: MARKER_CACHE_MAX_AGE_S
    });
    return true;
  } catch (error) {
    console.warn('Could not update the suggestions marker:', error);
    return false;
  }
}

// A confirmed read-modify-write of the queue, like every save of the task
// list: built on a copy the store confirms as current, checked against the
// store after the put, and re-applied on top of another write that won.
//
// `apply(queue, attempt)` returns { queue, verify(savedQueue), result } or
// { unchanged: true, result }. It may run more than once, so it must not have
// side effects. Resolves to { queue, result, written }.
export async function mutateQueue(apply) {
  const run = async () => {
    const deadline = Date.now() + WRITE_BUDGET_MS;
    for (let attempt = 1; attempt <= MAX_WRITE_ATTEMPTS; attempt += 1) {
      const current = await readQueue({ attempts: 3 });
      if (!current.fresh) {
        throw httpError(503, 'The suggestion store is still catching up with a recent change. Nothing was changed; try again in a few seconds.');
      }
      const next = await apply(current.queue, attempt);
      if (next.unchanged) return { queue: current.queue, result: next.result, written: false };
      const written = await writeQueue(pruneQueue(next.queue, new Date()));
      let confirmed = await isStored(written);
      if (!confirmed) {
        const back = await readQueue({ attempts: 2 });
        confirmed = back.fresh && typeof next.verify === 'function' && next.verify(back.queue);
      }
      if (confirmed) {
        cache = written.queue;
        cacheAt = Date.now();
        await publishMarker();
        return { queue: written.queue, result: next.result, written: true };
      }
      console.warn(`The suggestion queue was overwritten by another write; re-applying (attempt ${attempt}/${MAX_WRITE_ATTEMPTS}).`);
      if (Date.now() >= deadline) break;
      await sleep(250 * attempt);
    }
    throw httpError(503, 'The suggestion queue kept changing under this write, so it could not be confirmed. Nothing is lost; try again.');
  };
  const queued = chain.then(run, run);
  chain = queued.then(() => undefined, () => undefined);
  return queued;
}

// For the tests.
// Puts one tip in the queue. Both ways in come here, so they follow the same
// rules: the AI link's `suggest` (write key) and "Nytt forslag" on the
// screens (/api/suggestions, admin PIN). `readEvents` reads the calendar,
// once the tip has passed its checks: a tip already in it is not suggested.
// Returns
//   { status: 'suggested' | 'exists', item, queue, notes }
//   { status: 'in-calendar', event, notes }
// Throws a 400 for a tip that is not right, a 409 when the queue is full.
export async function enqueueSuggestion(input, { readEvents, now = new Date() } = {}) {
  const { suggestion, notes } = suggestionFromInput(input, now);
  const same = findSameEvent(await readEvents(), suggestion);
  if (same) return { status: 'in-calendar', event: same, notes };
  const outcome = await mutateQueue(queue => {
    const result = addSuggestion(queue, suggestion, now);
    return result.status === 'added'
      ? { queue: result.queue, verify: saved => Boolean(saved.items[suggestion.id]), result }
      : { unchanged: true, result };
  });
  return {
    status: outcome.result.status === 'added' ? 'suggested' : 'exists',
    item: outcome.result.item,
    queue: outcome.queue,
    notes
  };
}

export function _resetSuggestionStoreCache() {
  cache = null;
  cacheAt = 0;
  markerUrl = '';
}
