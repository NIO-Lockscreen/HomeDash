// Cinema tickets are bearer credentials. They must never enter events.json,
// imageUrl, public event exports, reminders or the public image library.
// Blob is public: only an authenticated, encrypted envelope is stored there.
import crypto from 'node:crypto';
import { head, put, del } from '@vercel/blob';
import sharp from 'sharp';
import { isBlobNotFoundError } from './_image-rules.js';

const EVENT_PATH = 'home-organizer/events.json';
const MAX_IMAGES = 6;
const MAX_PNG_BYTES = 240 * 1024;
const MAX_BODY_BYTES = 2 * 1024 * 1024;
const GRACE_MS = 48 * 60 * 60 * 1000;
const PIN_WINDOW_MS = 10 * 60 * 1000;
const PIN_ATTEMPTS = 6;
const MAX_CLIENTS = 1024;
const failures = new Map(); // warm-instance throttle; not a distributed limiter
const PNG_MAGIC = Buffer.from([137,80,78,71,13,10,26,10]);

function problem(status, message) {
  return Object.assign(new Error(message), { status });
}
function send(res, status, value) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'private, no-store, max-age=0, must-revalidate');
  res.setHeader('CDN-Cache-Control', 'no-store');
  res.setHeader('Vercel-CDN-Cache-Control', 'no-store');
  res.setHeader('Vary', 'x-admin-pin');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.end(JSON.stringify(value));
}
function hash(value) {
  return crypto.createHash('sha256').update(value, 'utf8').digest();
}
export function strongPin(value) {
  if (typeof value !== 'string' || value.length > 128) return false;
  if (/^\d+$/.test(value)) {
    if (value.length < 8 || new Set(value).size < 4) return false;
    if ('01234567890123456789'.includes(value) || '98765432109876543210'.includes(value)) return false;
    return true;
  }
  return value.length >= 10 && new Set(value).size >= 5;
}
export function checkPin(req, res, now = Date.now()) {
  const expected = process.env.ADMIN_PIN;
  if (!expected) { send(res, 503, { error: 'Ticket access unavailable.' }); return false; }
  // The calendar's older write endpoints accept this same PIN. With a short
  // PIN, trying guesses on those routes bypasses a throttle on this route.
  // Refuse to store or serve bearer tickets until the owner uses a longer PIN.
  const supplied = req.headers['x-admin-pin'];
  if (typeof supplied !== 'string' || !supplied || supplied.length > 128) {
    send(res, 401, { error: 'PIN required.' }); return false;
  }
  // Vercel supplies the real client IP; do not use untrusted arbitrary XFF.
  const key = String(req.headers['x-vercel-forwarded-for'] || req.socket?.remoteAddress || 'unknown').slice(0, 100);
  if (failures.size >= MAX_CLIENTS) {
    for (const [id, row] of failures) if (row.until <= now) failures.delete(id);
    // Keep storage bounded even if new clients fill this warm instance.
    if (failures.size >= MAX_CLIENTS && !failures.has(key)) {
      res.setHeader('Retry-After', '60');
      send(res, 429, { error: 'Try again later.' }); return false;
    }
  }
  const old = failures.get(key);
  const recent = old && old.until > now ? old : { count: 0, until: now + PIN_WINDOW_MS };
  if (recent.count >= PIN_ATTEMPTS) {
    res.setHeader('Retry-After', String(Math.ceil((recent.until - now) / 1000)));
    send(res, 429, { error: 'Try again later.' }); return false;
  }
  if (!crypto.timingSafeEqual(hash(supplied), hash(expected))) {
    failures.set(key, { count: recent.count + 1, until: recent.until });
    send(res, 401, { error: 'Wrong PIN.' }); return false;
  }
  failures.delete(key);
  if (!strongPin(expected)) { send(res, 412, { error: 'Ticket privacy requires a stronger admin PIN (8+ random digits or 10+ characters).' }); return false; }
  return true;
}
function keys() {
  // A token is already present in this project's backend and is high entropy.
  // Optional dedicated stable secret avoids needing to reattach a ticket if
  // the Blob token is rotated. Never derive from the short admin PIN.
  const secret = process.env.CINEMA_TICKET_SECRET || process.env.BLOB_READ_WRITE_TOKEN;
  if (typeof secret !== 'string' || secret.length < 24) throw problem(503, 'Ticket storage unavailable.');
  const derive = purpose => crypto.createHmac('sha256', secret)
    .update('homedash/cinema-tickets/v1/' + purpose).digest();
  return { encryption: derive('encryption'), pathname: derive('pathname') };
}
function validEventId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9_-]{1,128}$/.test(value);
}
export function cinemaEvent(event, now = Date.now(), allowExpired = false) {
  if (!event || !validEventId(event.id) || !/kino|cinema|\b(?:nova|prinsen)\s*\d+\b/i.test([event.title,event.location].join(' '))) return null;
  if (event.repeat && event.repeat !== 'none') return null;
  const start = Date.parse(event.start);
  if (!Number.isFinite(start)) return null;
  const specifiedEnd = Date.parse(event.end);
  const end = Number.isFinite(specifiedEnd) && specifiedEnd >= start ? specifiedEnd : start + 6*60*60*1000;
  if (!allowExpired && now > end + GRACE_MS) return null;
  return { id: event.id, start: new Date(start).toISOString(), expiresAt: end + GRACE_MS };
}
function aad(event) {
  return Buffer.from(JSON.stringify([event.id,event.start]), 'utf8');
}
export function ticketPath(event, key) {
  return 'home-organizer/cinema-tickets/' + crypto.createHmac('sha256', key)
    .update(aad(event)).digest('hex') + '.json';
}
export function seal(event, images, key) {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(event));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify({images}), 'utf8'),cipher.final()]);
  return { v: 1, iv: iv.toString('base64'), tag: cipher.getAuthTag().toString('base64'), ciphertext: ciphertext.toString('base64') };
}
export function open(event, envelope, key) {
  if (envelope?.v !== 1 || typeof envelope.ciphertext !== 'string' ||
      typeof envelope.iv !== 'string' || typeof envelope.tag !== 'string') throw Error('Invalid ticket envelope.');
  const iv = Buffer.from(envelope.iv, 'base64'), tag = Buffer.from(envelope.tag, 'base64');
  if (iv.length !== 12 || tag.length !== 16 || envelope.ciphertext.length > MAX_BODY_BYTES*2) throw Error('Invalid ticket envelope.');
  const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAAD(aad(event));
  decipher.setAuthTag(tag);
  const data = JSON.parse(Buffer.concat([decipher.update(Buffer.from(envelope.ciphertext,'base64')),decipher.final()]).toString('utf8'));
  if (!Array.isArray(data?.images) || !data.images.length || data.images.length > MAX_IMAGES ||
      data.images.some(value => typeof value !== 'string' || value.length > Math.ceil(MAX_PNG_BYTES/3)*4)) throw Error('Invalid ticket envelope.');
  return data.images;
}
function normalizedEtag(value) {
  return String(value || '').trim().replace(/^W\//i,'').replace(/^"+|"+$/g,'').toLowerCase();
}
// The CDN can replay an older document despite a cache-busting query. Fail
// closed rather than authorizing on an outdated/deleted/changed calendar id.
async function readJson(path, missingOk = false) {
  let meta;
  try { meta = await head(path); }
  catch (error) {
    if (missingOk && isBlobNotFoundError(error)) return null;
    throw error;
  }
  const response = await fetch(meta.url + '?v=' + crypto.randomBytes(8).toString('hex'), {cache:'no-store'});
  if (!response.ok) throw Error('Blob read failed.');
  const body = await response.text();
  if (Number(meta.size) !== Buffer.byteLength(body,'utf8')) throw Error('Blob read stale.');
  const etag = normalizedEtag(meta.etag);
  if (!etag || (normalizedEtag(response.headers.get('etag')) !== etag &&
      (!/^[0-9a-f]{32}$/.test(etag) || crypto.createHash('md5').update(body,'utf8').digest('hex') !== etag))) throw Error('Blob read stale.');
  return JSON.parse(body);
}
async function requestJson(req) {
  const length = Number(req.headers['content-length'] || 0);
  if (length > MAX_BODY_BYTES) throw problem(413, 'Ticket data too large.');
  if (req.body !== undefined) {
    let value = req.body;
    if (typeof value === 'string' || Buffer.isBuffer(value)) {
      if (Buffer.byteLength(value) > MAX_BODY_BYTES) throw problem(413, 'Ticket data too large.');
      try { value = JSON.parse(value.toString()); } catch { throw problem(400,'Invalid JSON.'); }
    }
    if (Buffer.byteLength(JSON.stringify(value) || '') > MAX_BODY_BYTES) throw problem(413,'Ticket data too large.');
    return value;
  }
  const parts = [];
  let size = 0;
  for await (const chunk of req) {
    size += Buffer.byteLength(chunk);
    if (size > MAX_BODY_BYTES) throw problem(413,'Ticket data too large.');
    parts.push(Buffer.from(chunk));
  }
  try { return JSON.parse(Buffer.concat(parts).toString('utf8')); }
  catch { throw problem(400,'Invalid JSON.'); }
}
export async function cleanImages(value) {
  if (!Array.isArray(value) || value.length < 1 || value.length > MAX_IMAGES) throw problem(400,'Send one to six PNG images.');
  const images = [];
  const seen = new Set();
  for (const encoded of value) {
    if (typeof encoded !== 'string' || encoded.length > Math.ceil(MAX_PNG_BYTES/3)*4 ||
        encoded.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(encoded)) throw problem(400,'Invalid or oversized PNG.');
    const bytes = Buffer.from(encoded,'base64');
    if (bytes.length > MAX_PNG_BYTES || bytes.toString('base64') !== encoded ||
        !bytes.subarray(0,8).equals(PNG_MAGIC)) throw problem(400,'Invalid or oversized PNG.');
    let normalized;
    try {
      const image = sharp(bytes, {failOn:'error', limitInputPixels:2048*2048, animated:false});
      const metadata = await image.metadata();
      if (metadata.format !== 'png' || metadata.width < 32 || metadata.height < 32 ||
          metadata.width > 2048 || metadata.height > 2048 || (metadata.pages || 1) !== 1) throw Error('PNG dimensions.');
      // Decode and re-encode losslessly to discard metadata, trailing data and
      // any foreign content; do not rescale/crop the QR's original pixels.
      normalized = await image.png().toBuffer();
    } catch { throw problem(400,'Invalid PNG image.'); }
    if (normalized.length > MAX_PNG_BYTES) throw problem(400,'PNG exceeds ticket image limit.');
    const data = normalized.toString('base64');
    if (!seen.has(data)) { seen.add(data); images.push(data); }
  }
  return images;
}
export default async function handler(req,res) {
  try {
    if (!checkPin(req,res)) return;
    if (!['GET','POST','DELETE'].includes(req.method)) {
      res.setHeader('Allow','GET, POST, DELETE');
      send(res,405,{error:'Method not allowed.'}); return;
    }
    const id = new URL(req.url,'http://localhost').searchParams.get('id');
    if (!validEventId(id)) throw problem(400,'Invalid calendar event id.');
    const key = keys();
    const document = await readJson(EVENT_PATH);
    const matches = (Array.isArray(document?.events) ? document.events : []).filter(event => event?.id === id);
    const event = matches.length === 1 ? cinemaEvent(matches[0],Date.now(),req.method==='DELETE') : null;
    if (!event) throw problem(404,'Ticket unavailable.');
    const path = ticketPath(event,key.pathname);
    if (req.method==='GET') {
      const encrypted = await readJson(path,true);
      if (!encrypted) throw problem(404,'Ticket unavailable.');
      send(res,200,{images:open(event,encrypted,key.encryption)}); return;
    }
    if (req.method==='DELETE') {
      try { const meta = await head(path); await del(meta.url); }
      catch (error) { if (!isBlobNotFoundError(error)) throw error; }
      send(res,200,{deleted:true}); return;
    }
    const body = await requestJson(req);
    const images = await cleanImages(body?.images);
    const encrypted = seal(event,images,key.encryption);
    await put(path,JSON.stringify(encrypted),{
      access:'public',allowOverwrite:true,addRandomSuffix:false,
      contentType:'application/json',cacheControlMaxAge:60,
      ttlDays:Math.max(1,Math.min(730,Math.ceil((event.expiresAt-Date.now())/86400000)))
    });
    send(res,201,{stored:true,count:images.length});
  } catch (error) {
    // Never log a request body, credentials, Blob URL or decrypted payload.
    send(res,error.status || 503,{error:error.status ? error.message : 'Ticket storage unavailable. Try again.'});
  }
}
