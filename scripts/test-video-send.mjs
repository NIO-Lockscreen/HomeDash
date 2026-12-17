// Tests for api/video-send.js, the phone's way to ntfy.sh. ntfy.sh is faked
// by replacing fetch, so plain node runs it with nothing installed:
//
//   node --test scripts/test-video-send.mjs
import { test, beforeEach, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { readFileSync } from 'node:fs';
import handler, { cleanVideoLink, VIDEO_RELAY_TOPIC_PREFIX } from '../api/video-send.js';

const SESSION = '0123456789abcdef';
const realFetch = globalThis.fetch;
let relayCalls;
let relayAnswer;

beforeEach(() => {
  relayCalls = [];
  relayAnswer = () => new Response('{"id":"x","event":"message"}', { status: 200 });
  globalThis.fetch = async (url, options) => {
    relayCalls.push({ url: String(url), options });
    return relayAnswer();
  };
  delete process.env.NTFY_TOKEN;
});

afterEach(() => {
  globalThis.fetch = realFetch;
  delete process.env.NTFY_TOKEN;
});

async function call(method, body) {
  const req = Readable.from(body === undefined ? [] : [typeof body === 'string' ? body : JSON.stringify(body)]);
  req.method = method;
  req.headers = { 'content-type': 'application/json' };
  const res = {
    statusCode: 200,
    headers: {},
    setHeader(name, value) {
      this.headers[name.toLowerCase()] = value;
    },
    end(text) {
      this.body = text;
    }
  };
  await handler(req, res);
  return { status: res.statusCode, headers: res.headers, json: JSON.parse(res.body) };
}

test('the topic prefix is the one the wall listens to', () => {
  const html = readFileSync(new URL('../index.html', import.meta.url), 'utf8');
  assert.match(html, new RegExp(`const VIDEO_RELAY_TOPIC_PREFIX = '${VIDEO_RELAY_TOPIC_PREFIX}';`));
});

test('a YouTube link is published to the session topic', async () => {
  const result = await call('POST', { session: SESSION, link: 'https://youtu.be/dQw4w9WgXcQ?si=abc&t=42' });
  assert.equal(result.status, 200);
  assert.deepEqual(result.json, { ok: true });
  assert.equal(relayCalls.length, 1);
  assert.equal(relayCalls[0].url, `https://ntfy.sh/${VIDEO_RELAY_TOPIC_PREFIX}${SESSION}`);
  assert.equal(relayCalls[0].options.method, 'POST');
  assert.equal(relayCalls[0].options.body, 'https://youtu.be/dQw4w9WgXcQ?si=abc&t=42');
  assert.equal(relayCalls[0].options.headers.Authorization, undefined);
});

test('NTFY_TOKEN is sent when it is set', async () => {
  process.env.NTFY_TOKEN = 'tk_test';
  await call('POST', { session: SESSION, link: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' });
  assert.equal(relayCalls[0].options.headers.Authorization, 'Bearer tk_test');
});

test('only YouTube links get through', () => {
  assert.equal(cleanVideoLink('https://youtu.be/dQw4w9WgXcQ'), 'https://youtu.be/dQw4w9WgXcQ');
  assert.equal(cleanVideoLink(' https://m.youtube.com/shorts/dQw4w9WgXcQ '), 'https://m.youtube.com/shorts/dQw4w9WgXcQ');
  assert.equal(cleanVideoLink('https://music.youtube.com/watch?v=dQw4w9WgXcQ'), 'https://music.youtube.com/watch?v=dQw4w9WgXcQ');
  assert.equal(cleanVideoLink('https://example.com/watch?v=dQw4w9WgXcQ'), null);
  assert.equal(cleanVideoLink('https://youtube.com.evil.example/watch'), null);
  assert.equal(cleanVideoLink('javascript:alert(1)//youtube.com'), null);
  assert.equal(cleanVideoLink('youtu.be/dQw4w9WgXcQ'), null);
  assert.equal(cleanVideoLink(`https://youtu.be/${'x'.repeat(2000)}`), null);
  assert.equal(cleanVideoLink(''), null);
});

test('a bad session or link is refused without touching the relay', async () => {
  for (const session of ['', 'ABCDEF0123456789', '0123456789abcde', '../../x', 'homedash-yt-5c8e21-0123456789abcdef']) {
    const result = await call('POST', { session, link: 'https://youtu.be/dQw4w9WgXcQ' });
    assert.equal(result.status, 400, session);
    assert.match(result.json.error, /QR code is not valid/);
  }
  const notYouTube = await call('POST', { session: SESSION, link: 'https://example.com/' });
  assert.equal(notYouTube.status, 400);
  assert.equal(notYouTube.json.error, 'That is not a YouTube link.');
  const unreadable = await call('POST', '{not json');
  assert.equal(unreadable.status, 400);
  assert.equal(relayCalls.length, 0);
});

test('only POST is answered', async () => {
  const result = await call('GET');
  assert.equal(result.status, 405);
  assert.equal(result.headers.allow, 'POST');
  assert.equal(relayCalls.length, 0);
});

test("ntfy's 429 is passed on with its reason", async () => {
  relayAnswer = () => new Response(JSON.stringify({ code: 42908, http: 429, error: 'limit reached: daily message quota reached' }), { status: 429 });
  const result = await call('POST', { session: SESSION, link: 'https://youtu.be/dQw4w9WgXcQ' });
  assert.equal(result.status, 429);
  assert.match(result.json.error, /not taking more messages.*daily message quota reached.*Try again in a while\./);
});

test('another refusal or no answer at all is a 502 that says so', async () => {
  relayAnswer = () => new Response('<html>blocked</html>', { status: 403 });
  let result = await call('POST', { session: SESSION, link: 'https://youtu.be/dQw4w9WgXcQ' });
  assert.equal(result.status, 502);
  assert.equal(result.json.error, 'ntfy.sh refused the link (403). Try again.');

  relayAnswer = () => {
    throw new TypeError('fetch failed');
  };
  result = await call('POST', { session: SESSION, link: 'https://youtu.be/dQw4w9WgXcQ' });
  assert.equal(result.status, 502);
  assert.equal(result.json.error, 'ntfy.sh did not answer. Try again.');
});
