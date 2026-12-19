// scripts/posttest.js - exercises the REAL postTweet() (card creation + CreateTweet) against a fake X:   node scripts/posttest.js
process.env.TWITTER_ADS_BEARER = 'x'.repeat(20);
process.env.TWITTER_CREATETWEET_QUERY_ID = 'abcdefghij1234';
process.env.CARD_RETRY_SCALE = '0.01';
const Module = require('module');
const assert = require('assert');

let script = [];            // each entry decides what the next CreateTweet answers
const sent = [];            // card_uri values the web (GraphQL) route received
const qids = [];            // queryIds used by the web route
const fakeAxios = {
  async post(url, payload) {
    sent.push(payload.variables.card_uri);
    qids.push((url.match(/graphql\/([^/]+)\//) || [])[1]);
    const step = script.shift() || { ok: true };
    if (step.http400) { const e = new Error('Request failed'); e.response = { status: 400, data: { errors: [{ message: step.http400 }] } }; throw e; }
    if (step.error) return { status: 200, data: { errors: [{ message: step.error }] } };
    return { status: 200, data: { data: { create_tweet: { tweet_results: { result: { rest_id: '1900000000000000001' } } } } } };
  }
};
const orig = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'axios') return fakeAxios;
  if (req === 'agent-twitter-client') return {};
  return orig.call(this, req, ...rest);
};
const TwitterClient = require('../services/twitterClient');

// adsTweet decides what the Ads API "tweet" endpoint answers. Default: a clean 403 rejection, so the web route is used.
let adsTweet = () => { const e = new Error('Posting through the Ads API failed (403): not allowed'); e.status = 403; throw e; };
const adsCalls = [];
function makeClient(cardReplies, extraCookies = '', liveQid = null) {
  const c = new TwitterClient('a'.repeat(40), 'b'.repeat(32), '18ce55aaaaa', extraCookies);
  c.created = 0;
  c.getLiveCreateTweetQueryId = async () => liveQid;
  c._adsCall = async (method, url) => {
    adsCalls.push(`${method} ${url}`);
    if (/\/promotable_users/.test(url)) return { data: [{ user_id: '777', promotable_user_type: 'RETWEETS_ONLY' }, { user_id: '999', promotable_user_type: 'FULL' }] };
    if (/\/tweet\?/.test(url)) return adsTweet(url);
    const r = cardReplies[Math.min(c.created, cardReplies.length - 1)]; c.created++; return { data: r };
  };
  return c;
}
const post = (c) => c.postTweet('hello', '1234567890123', 'https://example.com', 'Headline');
const run = async (name, fn) => { sent.length = 0; qids.length = 0; adsCalls.length = 0; adsTweet = () => { const e = new Error('Posting through the Ads API failed (403): not allowed'); e.status = 403; throw e; }; await fn(); console.log('  ✓', name); };

(async () => {
  await run('a normal post works first time', async () => {
    script = [{ ok: true }];
    const r = await post(makeClient([{ card_uri: 'card://1111111111111111111' }]));
    assert.strictEqual(r.postId, '1900000000000000001');
    assert.deepStrictEqual(sent, ['card://1111111111111111111']);
  });
  await run('"invalid card uri" right after creating the card is retried and then succeeds', async () => {
    script = [{ error: 'BadRequest: invalid card uri' }, { error: 'BadRequest: invalid card uri' }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'card://2222222222222222222' }]));
    assert.ok(r.postId); assert.strictEqual(sent.length, 3);
  });
  await run('the same error as an HTTP 400 is retried too', async () => {
    script = [{ http400: 'BadRequest: invalid card uri' }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'card://3333333333333333333' }]));
    assert.ok(r.postId); assert.strictEqual(sent.length, 2);
  });
  await run('a card URI in another shape is rebuilt as card://<id> and accepted', async () => {
    script = [{ error: 'BadRequest: invalid card uri' }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'https://card.x.com/4444444444444444444' }]));
    assert.ok(r.postId);
    assert.strictEqual(sent[0], 'https://card.x.com/4444444444444444444', 'first try sends exactly what X returned');
    assert.strictEqual(sent[1], 'card://4444444444444444444', 'then the canonical form');
  });
  await run('the id found under another field is used when card_uri is odd', async () => {
    script = [{ error: 'BadRequest: invalid card uri' }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'weird', id: '5555555555555555555' }]));
    assert.ok(r.postId); assert.strictEqual(sent[1], 'card://5555555555555555555');
  });
  await run('if X keeps refusing, a fresh card is tried once, then a clear error', async () => {
    script = Array.from({ length: 6 }, () => ({ error: 'BadRequest: invalid card uri' }));
    const c = makeClient([{ card_uri: 'card://6666666666666666666' }, { card_uri: 'card://7777777777777777777' }]);
    await assert.rejects(() => post(c), /fresh card/);
    assert.strictEqual(c.created, 2, 'exactly one extra card was created');
    assert.strictEqual(sent.length, 3, 'two tries with the first card + one with the fresh card');
    assert.strictEqual(sent[2], 'card://7777777777777777777');
  });
  await run('a fresh card can rescue the post', async () => {
    script = [{ error: 'BadRequest: invalid card uri' }, { error: 'BadRequest: invalid card uri' }, { ok: true }];
    const c = makeClient([{ card_uri: 'card://8888888888888888888' }, { card_uri: 'card://9999999999999999999' }]);
    const r = await post(c);
    assert.ok(r.postId); assert.strictEqual(c.created, 2);
  });
  await run('other errors are NOT retried and no extra card is made', async () => {
    script = [{ error: 'Could not authenticate you (32)' }];
    const c = makeClient([{ card_uri: 'card://1212121212121212121' }]);
    await assert.rejects(() => post(c), /authenticate/);
    assert.strictEqual(sent.length, 1); assert.strictEqual(c.created, 1);
  });
  await run('OFFICIAL ROUTE: the Ads API tweet endpoint posts it (user id taken from the twid cookie, nullcast=false)', async () => {
    adsTweet = () => ({ data: { id_str: '1950000000000000009' } });
    const c = makeClient([{ card_uri: 'card://1313131313131313131' }], 'twid=u%3D4242424242');
    const r = await post(c);
    assert.strictEqual(r.postId, '1950000000000000009'); assert.strictEqual(r.via, 'ads-api');
    const call = adsCalls.find((x) => /\/tweet\?/.test(x));
    assert.ok(/as_user_id=4242424242/.test(call), 'as_user_id comes from twid');
    assert.ok(/nullcast=false/.test(call), 'a public (not promoted-only) post');
    assert.ok(/card_uri=card%3A%2F%2F1313131313131313131/.test(call), 'the card is attached');
    assert.strictEqual(sent.length, 0, 'the web route was never used');
  });
  await run('without a twid cookie the user id comes from the Ads account (FULL promotable user)', async () => {
    adsTweet = () => ({ data: { id_str: '1950000000000000010' } });
    const r = await post(makeClient([{ card_uri: 'card://1414141414141414141' }], ''));
    assert.ok(r.postId);
    assert.ok(/as_user_id=999/.test(adsCalls.find((x) => /\/tweet\?/.test(x))), 'picked the FULL user, not the retweets-only one');
  });
  await run('if the Ads API clearly refuses (4xx), the web route is used instead', async () => {
    script = [{ ok: true }];
    const r = await post(makeClient([{ card_uri: 'card://1515151515151515151' }], 'twid=u%3D1'));
    assert.ok(r.postId); assert.notStrictEqual(r.via, 'ads-api'); assert.strictEqual(sent.length, 1);
  });
  await run('an Ads API server error / timeout does NOT fall back (it might have posted: no duplicates)', async () => {
    adsTweet = () => { const e = new Error('Posting through the Ads API failed (503): unavailable'); e.status = 503; throw e; };
    script = [{ ok: true }];
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://1616161616161616161' }], 'twid=u%3D1')), /503/);
    assert.strictEqual(sent.length, 0);
  });
  await run('an Ads API answer without a post id stops there (ambiguous, no duplicate post)', async () => {
    adsTweet = () => ({ data: {} });
    script = [{ ok: true }];
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://1717171717171717171' }], 'twid=u%3D1')), /may or may not have been posted/);
    assert.strictEqual(sent.length, 0);
  });
  await run('POST_VIA_ADS_API=0 turns the official route off', async () => {
    process.env.POST_VIA_ADS_API = '0';
    script = [{ ok: true }];
    try { await post(makeClient([{ card_uri: 'card://1818181818181818181' }], 'twid=u%3D1')); } finally { delete process.env.POST_VIA_ADS_API; }
    assert.ok(!adsCalls.some((x) => /\/tweet\?/.test(x)));
  });
  await run('an outdated queryId: a live one is tried, works, and is remembered for the next post', async () => {
    script = [{ error: 'BadRequest: invalid card URI (214)' }, { ok: true }];
    const r1 = await post(makeClient([{ card_uri: 'card://1919191919191919191' }], 'twid=u%3D1', 'LIVEQUERYID_abcdef'));
    assert.ok(r1.postId);
    assert.notStrictEqual(qids[0], 'LIVEQUERYID_abcdef'); assert.strictEqual(qids[1], 'LIVEQUERYID_abcdef');
    qids.length = 0; script = [{ ok: true }];
    await post(makeClient([{ card_uri: 'card://2020202020202020202' }], 'twid=u%3D1'));
    assert.strictEqual(qids[0], 'LIVEQUERYID_abcdef', 'the next post goes straight to the queryId that worked');
  });
  await run('when both routes fail the message says so', async () => {
    script = Array.from({ length: 6 }, () => ({ error: 'BadRequest: invalid card URI (214)' }));
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://2121212121212121212' }], 'twid=u%3D1')), /official Ads API route/);
  });
  console.log('Post tests passed.');
})().catch((e) => { console.error('POST TEST FAILED:', e.message); process.exit(1); });
