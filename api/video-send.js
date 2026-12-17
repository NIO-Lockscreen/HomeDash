// The phone's half of "YouTube from your phone" (see README.md).
//
//   POST /api/video-send  {"session": "<16 hex>", "link": "https://youtu.be/…"}
//
// The page a phone opens from the wall's QR code posts the link here, and this
// publishes it to the session's ntfy.sh topic, which the wall is listening to.
// The phone used to publish to ntfy.sh itself, but since 16 December 2026
// ntfy.sh refuses messages published straight from a web page on another site
// (a 403 without CORS headers, which the phone's browser only shows as
// "Load failed" / "Failed to fetch"). Publishing from a server is still
// allowed, and the wall's page can still listen.
//
// Nothing is stored and no admin PIN is asked for: the session id is the only
// secret, as it was when the phone published by itself. Only a YouTube link,
// and only to a topic of the wall's own shape, is passed on, so this cannot be
// used to post anything else anywhere.
//
// NTFY_TOKEN (optional, in Vercel's environment): an ntfy.sh access token.
// Without one, ntfy.sh counts messages per address, and the address Vercel
// sends from is shared with other sites, so a busy day can use up its daily
// allowance (the phone then shows ntfy's 429). With a token they count against
// that account instead.

const RELAY_URL = 'https://ntfy.sh/';
// Must match VIDEO_RELAY_TOPIC_PREFIX in index.html, which listens to it.
export const VIDEO_RELAY_TOPIC_PREFIX = 'homedash-yt-5c8e21-';
const SESSION_PATTERN = /^[0-9a-f]{16}$/;
const MAX_LINK_LENGTH = 2000;
const MAX_BODY_BYTES = 8 * 1024;
// The function may run for 10 seconds (vercel.json).
const RELAY_TIMEOUT_MS = 7000;
const YOUTUBE_HOSTS = new Set(['youtu.be', 'youtube.com', 'youtube-nocookie.com']);

function send(res, status, payload) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(payload));
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', chunk => {
      body += chunk;
      if (body.length > MAX_BODY_BYTES) {
        reject(new Error('Request body too large'));
        req.destroy();
      }
    });
    req.on('end', () => resolve(body));
    req.on('error', reject);
  });
}

// The phone has already read the link with parseYouTubeLink and sends the
// cleaned URL; the wall reads it again in full when it arrives. This only
// makes sure that what goes out over the relay is a YouTube link.
export function cleanVideoLink(raw) {
  const text = String(raw || '').trim();
  if (!text || text.length > MAX_LINK_LENGTH) return null;
  let url;
  try {
    url = new URL(text);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  const host = url.hostname.toLowerCase().replace(/^(www|m|music)\./, '');
  return YOUTUBE_HOSTS.has(host) ? url.href : null;
}

async function relayError(response) {
  let detail = '';
  try {
    detail = String((await response.json())?.error || '').trim();
  } catch {
    // Not JSON (a proxy's page, say): the status says enough.
  }
  if (response.status === 429) {
    return `ntfy.sh is not taking more messages from this server right now${detail ? ` (${detail})` : ''}. Try again in a while.`;
  }
  return `ntfy.sh refused the link (${response.status}${detail ? `: ${detail}` : ''}). Try again.`;
}

export default async function handler(req, res) {
  if (req.method !== 'POST') {
    res.setHeader('Allow', 'POST');
    send(res, 405, { ok: false, error: 'Method not allowed.' });
    return;
  }

  let payload;
  try {
    payload = JSON.parse((await readBody(req)) || '{}');
  } catch {
    send(res, 400, { ok: false, error: 'The phone sent something unreadable. Try again.' });
    return;
  }

  const session = String(payload?.session || '');
  if (!SESSION_PATTERN.test(session)) {
    send(res, 400, { ok: false, error: 'This QR code is not valid. Tap YouTube on the wall screen for a new one.' });
    return;
  }
  const link = cleanVideoLink(payload?.link);
  if (!link) {
    send(res, 400, { ok: false, error: 'That is not a YouTube link.' });
    return;
  }

  const headers = { 'Content-Type': 'text/plain; charset=utf-8' };
  if (process.env.NTFY_TOKEN) headers.Authorization = `Bearer ${process.env.NTFY_TOKEN}`;
  let response;
  try {
    response = await fetch(`${RELAY_URL}${VIDEO_RELAY_TOPIC_PREFIX}${session}`, {
      method: 'POST',
      headers,
      body: link,
      signal: AbortSignal.timeout(RELAY_TIMEOUT_MS)
    });
  } catch {
    send(res, 502, { ok: false, error: 'ntfy.sh did not answer. Try again.' });
    return;
  }
  if (!response.ok) {
    send(res, response.status === 429 ? 429 : 502, { ok: false, error: await relayError(response) });
    return;
  }
  send(res, 200, { ok: true });
}
