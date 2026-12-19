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
import { isBlobNotFoundError } from './_image-rules.js';
import { normalizeQueue, emptyQueue, pruneQueue, suggestionFromInput, addSuggestion, findSameEvent } from './_suggestions.js';

export const SUGGESTIONS_PATH = 'home-organizer/suggestions.sealed.json';
export const SUGGESTIONS_MARKER_PATH = 'home-organizer/suggestions-version.json';
const MARKER_CACHE_MAX_AGE_S = 30 * 24 * 60 * 60;
const MAX_WRITE_ATTEMPTS = 3;
const WRITE_BUDGET_MS = 9000;
const SEAL_VERSION = 'v1';

// The last copy of the queue this instance read or wrote, with the store's
// ETag for it. It is only handed out again while head() still names that
// ETag, so a change made by another instance is never hidden behind it.
let cache = null;
let cacheEtag = '';
let markerUrl = '';
let chain = Promise.resolve();
// Writes name the copy they were built on (put's ifMatch), so one built on a
// copy somebody else has replaced since is refused instead of undoing their
// change. Turned off for the rest of the process if the store turns out to
// refuse a write that names the copy it really holds (see mutateQueue).
let conditionalWrites = true;

function httpError(status, message) {
  return Object.assign(new Error(message), { statusCode: status });
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function normalizeEtag(value) {
  return String(value || '').replace(/^W\//i, '').replace(/"/g, '').trim().toLowerCase();
}

function isPreconditionFailed(error) {
  return String(error?.name || error?.constructor?.name || '') === 'BlobPreconditionFailedError'
    || /precondition failed|etag mismatch/i.test(String(error?.message || ''));
}

function remember(queue, etag) {
  cache = queue;
  cacheEtag = normalizeEtag(etag);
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
// { queue, fresh, etag, exists }. An empty queue when there is none yet.
export async function readQueue({ attempts = 3 } = {}) {
  const { value, fresh, etag } = await readJsonFresh(SUGGESTIONS_PATH, { attempts });
  if (value === null) return { queue: emptyQueue(), fresh, etag: '', exists: !fresh };
  const queue = openQueue(value);
  if (fresh) remember(queue, etag);
  return { queue, fresh, etag, exists: true };
}

// For the lists. head() says which copy the store holds; when it is the one
// this instance last read or wrote, that copy is the answer and nothing more
// is read. Otherwise a full read (two tries when the screen asked for a fresh
// one).
//
// This used to trust any copy this instance had confirmed in the last half
// minute. Another instance's change in that half minute (a tip turned down on
// the phone) was then missed, and the list came back with the tip in it,
// marked fresh, so the screen had no reason to look again.
export async function loadQueueForList({ force = false } = {}) {
  if (cache) {
    let meta = null;
    try {
      meta = await head(SUGGESTIONS_PATH);
    } catch (error) {
      if (!isBlobNotFoundError(error)) throw error;
      return { queue: emptyQueue(), fresh: true };
    }
    rememberMarkerUrl(meta?.url);
    if (cacheEtag && normalizeEtag(meta?.etag) === cacheEtag) return { queue: cache, fresh: true };
  }
  const read = await readQueue({ attempts: force ? 2 : 1 });
  return { queue: read.queue, fresh: read.fresh };
}

async function writeQueue(queue, { ifMatch = '' } = {}) {
  const next = { ...normalizeQueue(queue), updatedAt: new Date().toISOString() };
  const body = sealQueue(next);
  const stored = await put(SUGGESTIONS_PATH, body, {
    access: 'public',
    allowOverwrite: true,
    contentType: 'application/json; charset=utf-8',
    cacheControlMaxAge: 0,
    ...(ifMatch ? { ifMatch } : {})
  });
  rememberMarkerUrl(stored?.url);
  const md5 = crypto.createHash('md5').update(body, 'utf8').digest('hex');
  return { queue: next, bytes: Buffer.byteLength(body, 'utf8'), md5, etag: normalizeEtag(stored?.etag) || md5 };
}

// Still the copy `etag` names? (A refused conditional write is then not
// somebody else's change but the store not taking the condition.)
async function stillStored(etag) {
  try {
    return normalizeEtag((await head(SUGGESTIONS_PATH))?.etag) === normalizeEtag(etag);
  } catch {
    return false;
  }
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
// list: built on a copy the store confirms as current, written only if that
// copy is still the stored one (ifMatch), checked against the store after the
// put, and re-applied on top of another write that won.
//
// Without the condition two instances could both build on the same copy, and
// the second put undid the first: a tip turned down on the phone while the
// AI's next tip was being stored came back as waiting. The check after the
// put could not see that, as each instance only checks its own change.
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
      const ifMatch = conditionalWrites && current.exists ? current.etag : '';
      let written;
      try {
        written = await writeQueue(pruneQueue(next.queue, new Date()), { ifMatch });
      } catch (error) {
        if (!ifMatch || !isPreconditionFailed(error)) throw error;
        if (await stillStored(ifMatch)) {
          // Refused although nobody wrote: the store does not take the
          // condition as given. Carry on without it (the check after the put
          // still catches most overlaps) rather than refuse every change.
          conditionalWrites = false;
          console.warn('The suggestion store refused a conditional write on an unchanged copy; writing without ifMatch from now on.');
        } else {
          console.warn(`The suggestion queue changed under this write; re-applying (attempt ${attempt}/${MAX_WRITE_ATTEMPTS}).`);
        }
        if (Date.now() >= deadline) break;
        await sleep(150 * attempt);
        continue;
      }
      let confirmed = await isStored(written);
      if (!confirmed) {
        const back = await readQueue({ attempts: 2 });
        confirmed = back.fresh && typeof next.verify === 'function' && next.verify(back.queue);
      }
      if (confirmed) {
        remember(written.queue, written.etag);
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

// Puts one tip in the queue. Both ways in come here, so they follow the same
// rules: the AI link's `suggest` (write key) and `suggest` with the admin
// PIN (/api/suggestions). `readEvents` reads the calendar,
// once the tip has passed its checks: a tip already in it is not suggested.
// Returns
//   { status: 'suggested' | 'exists', item, queue, notes, match? }
//   { status: 'in-calendar', event, notes }
// `match` is 'same' (the same id) or 'near' (the same event sent again a little
// differently; see findSameSuggestion) when the status is 'exists'.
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
  const added = outcome.result.status === 'added';
  return {
    status: added ? 'suggested' : 'exists',
    item: outcome.result.item,
    queue: outcome.queue,
    notes,
    ...(added ? {} : { match: outcome.result.match || 'same' })
  };
}

// For the tests.
export function _resetSuggestionStoreCache() {
  cache = null;
  cacheEtag = '';
  markerUrl = '';
  conditionalWrites = true;
}
