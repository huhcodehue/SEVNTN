// scripts/posttest.js - exercises the REAL postTweet() (card creation + the posting routes) against a fake X:   node scripts/posttest.js
process.env.TWITTER_ADS_BEARER = 'x'.repeat(20);
process.env.TWITTER_CREATETWEET_QUERY_ID = 'abcdefghij1234';
process.env.CARD_RETRY_SCALE = '0.01';
const Module = require('module');
const assert = require('assert');

let script = [];            // what the next CreateTweet (GraphQL) answers
let legacy = null;          // what statuses/update answers (null = 404, i.e. not available)
const gql = [];             // { card, qid, payload } for every GraphQL call
const legacyCalls = [];
const fakeAxios = {
  async post(url, payload) {
    if (/statuses\/update\.json/.test(url)) {
      legacyCalls.push({ url, body: String(payload) });
      if (!legacy) { const e = new Error('Request failed with status code 404'); e.response = { status: 404, data: {} }; throw e; }
      if (legacy.status) { const e = new Error('legacy failed'); e.response = { status: legacy.status, data: { errors: [{ message: legacy.message || 'denied' }] } }; throw e; }
      return { status: 200, data: legacy.noId ? {} : { id_str: '1960000000000000001' } };
    }
    const urlQid = (url.match(/graphql\/([^/]+)\//) || [])[1];
    gql.push({ card: payload.variables.card_uri, qid: urlQid, bodyQid: payload.queryId, payload });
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

let adsTweet = () => { const e = new Error('Posting through the Ads API failed (400): You cannot set nullcast to false'); e.status = 400; throw e; };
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
const INVALID = 'BadRequest: invalid card URI (214)';
const run = async (name, fn) => {
  gql.length = 0; legacyCalls.length = 0; adsCalls.length = 0; legacy = null; script = [];
  adsTweet = () => { const e = new Error('Posting through the Ads API failed (400): You cannot set nullcast to false'); e.status = 400; throw e; };
  await fn(); console.log('  ✓', name);
};

(async () => {
  await run('a normal post works first time', async () => {
    script = [{ ok: true }];
    const r = await post(makeClient([{ card_uri: 'card://1111111111111111111' }]));
    assert.strictEqual(r.postId, '1900000000000000001');
    assert.deepStrictEqual(gql.map((g) => g.card), ['card://1111111111111111111']);
    assert.strictEqual(gql[0].bodyQid, gql[0].qid, 'the body queryId matches the URL queryId');
    const v = gql[0].payload.variables;
    // The 12 confirmed provider variables, exactly as captured from a real x.com CreateTweet request.
    const EXPECTED_PROVIDER_VARS = {
      __relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider: true,
      __relay_internal__pv__replydownvoteenabledrelayprovider: false,
      __relay_internal__pv__xclientsfeaturestweetcomponentspostctapostctafetchenabledrelayprovider: true,
      __relay_internal__pv__xclientsfeaturestweetcomponentsgrokanalyzepostrelayprovider: true,
      __relay_internal__pv__xclientsfeaturestranslationgroktranslatedpostenabledrelayprovider: true,
      __relay_internal__pv__xclientsfeaturestranslationnoteautotranslationenabledrelayprovider: true,
      __relay_internal__pv__brandpartnerlabelenabledrelayprovider: false,
      __relay_internal__pv__brandpartnerreviewenabledrelayprovider: false,
      __relay_internal__pv__xclientsfeaturestweetcomponentsmediavideochaptersfetchenabledrelayprovider: false,
      __relay_internal__pv__composerv2enabledrelayprovider: false,
      __relay_internal__pv__xclientsfeaturestweetliveeventpostcontextliveeventpostcontextenabledrelayprovider: true,
      __relay_internal__pv__xclientsfeaturestweetsportspostcontextenabledrelayprovider: true
    };
    for (const [k, expected] of Object.entries(EXPECTED_PROVIDER_VARS)) {
      assert.strictEqual(v[k], expected, `provider variable ${k} should be ${expected}`);
    }
    assert.strictEqual(v.semantic_annotation_ids, null, 'semantic_annotation_ids is null (not []), matching the real client');
    assert.strictEqual(v.isEdit, false);
    assert.deepStrictEqual(v.semantic_annotation_options, { source: 'Htl' });
    assert.strictEqual(v.geo, null); assert.strictEqual(v.reply, null); assert.strictEqual(v.attachment_url, null);
    assert.deepStrictEqual(v.media, { media_entities: [{ media_id: '1234567890123', tagged_users: [] }], possibly_sensitive: false });
    assert.strictEqual(gql[0].payload.features, undefined, 'no top-level features block (the real client does not send one)');
    assert.strictEqual(gql[0].payload.fieldToggles, undefined, 'no top-level fieldToggles block either');
    assert.strictEqual(adsCalls.filter((x) => /\/tweet\?/.test(x)).length, 0, 'the Ads API tweet route is NOT used by default (X forbids organic posts there)');
    assert.strictEqual(legacyCalls.length, 0);
  });
  await run('a card URI in another shape is rebuilt as card://<id> and accepted', async () => {
    script = [{ error: INVALID }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'https://card.x.com/4444444444444444444' }]));
    assert.ok(r.postId);
    assert.strictEqual(gql[0].card, 'https://card.x.com/4444444444444444444', 'first try sends exactly what X returned');
    assert.strictEqual(gql[1].card, 'card://4444444444444444444', 'then the canonical form');
  });
  await run('the id found under another field is used when card_uri is odd', async () => {
    script = [{ error: INVALID }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'weird', id: '5555555555555555555' }]));
    assert.ok(r.postId); assert.strictEqual(gql[1].card, 'card://5555555555555555555');
  });
  await run('the same refusal as an HTTP 400 is treated the same way', async () => {
    script = [{ http400: INVALID }, { ok: true }];
    const r = await post(makeClient([{ card_uri: 'https://card.x.com/6666666666666666666' }]));
    assert.ok(r.postId); assert.strictEqual(gql.length, 2);
  });
  await run('if GraphQL refuses the card, the older statuses/update route can still post it', async () => {
    script = [{ error: INVALID }];
    legacy = { ok: true };
    const c = makeClient([{ card_uri: 'card://7777777777777777777' }]);
    const r = await post(c);
    assert.strictEqual(r.postId, '1960000000000000001'); assert.strictEqual(r.via, 'legacy-rest');
    assert.strictEqual(c.created, 1, 'no extra cards are created');
    assert.ok(/card_uri=card%3A%2F%2F7777777777777777777/.test(legacyCalls[0].body) && /status=hello/.test(legacyCalls[0].body), 'sends the text and the card');
  });
  await run('when every route refuses, the message is clear and nothing is claimed as posted', async () => {
    script = [{ error: INVALID }];
    legacy = null;   // 404: route not available
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://8888888888888888888' }])), /every route we can use.*nothing was posted/s);
  });
  await run('a legacy answer without a post id is ambiguous and is reported as such', async () => {
    script = [{ error: INVALID }];
    legacy = { noId: true };
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://9999999999999999999' }])), /may or may not have been posted/);
  });
  await run('other errors are NOT retried and no other route is tried', async () => {
    script = [{ error: 'Could not authenticate you (32)' }];
    legacy = { ok: true };
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://1212121212121212121' }])), /authenticate/);
    assert.strictEqual(gql.length, 1); assert.strictEqual(legacyCalls.length, 0);
  });
  await run('an outdated queryId: a live one is tried, works, and is remembered for the next post', async () => {
    script = [{ error: INVALID }, { ok: true }];
    const r1 = await post(makeClient([{ card_uri: 'card://1919191919191919191' }], '', 'LIVEQUERYID_abcdef'));
    assert.ok(r1.postId);
    assert.notStrictEqual(gql[0].qid, 'LIVEQUERYID_abcdef'); assert.strictEqual(gql[1].qid, 'LIVEQUERYID_abcdef');
    assert.strictEqual(gql[1].bodyQid, 'LIVEQUERYID_abcdef', 'the retry\'s body queryId matches its own URL, not the first attempt\'s');
    gql.length = 0; script = [{ ok: true }];
    await post(makeClient([{ card_uri: 'card://2020202020202020202' }]));
    assert.strictEqual(gql[0].qid, 'LIVEQUERYID_abcdef', 'the next post goes straight to the queryId that worked');
  });
  await run('X asking for yet another provider variable can be added without a code change', async () => {
    process.env.TWITTER_CREATETWEET_PROVIDER_VARS = JSON.stringify({ __relay_internal__pv__some_brand_new_flag: true });
    script = [{ ok: true }];
    try { await post(makeClient([{ card_uri: 'card://2323232323232323232' }])); } finally { delete process.env.TWITTER_CREATETWEET_PROVIDER_VARS; }
    assert.strictEqual(gql[0].payload.variables.__relay_internal__pv__some_brand_new_flag, true);
    assert.strictEqual(gql[0].payload.variables.__relay_internal__pv__xclientsfeaturesappviewerisloggedinrelayprovider, true, 'the confirmed variables are still sent alongside the override');
  });
  await run('feature flags copied from a real request can be supplied through the environment', async () => {
    process.env.TWITTER_CREATETWEET_FEATURES = JSON.stringify({ some_new_flag: true });
    script = [{ ok: true }];
    try { await post(makeClient([{ card_uri: 'card://2222222222222222222' }])); } finally { delete process.env.TWITTER_CREATETWEET_FEATURES; }
    assert.deepStrictEqual(gql[0].payload.features, { some_new_flag: true });
  });

  // ---- the Ads API route is opt-in now (POST_VIA_ADS_API=1) ----
  process.env.POST_VIA_ADS_API = '1';
  await run('opt-in: the Ads API route posts it (user id from the twid cookie)', async () => {
    adsTweet = () => ({ data: { id_str: '1950000000000000009' } });
    const r = await post(makeClient([{ card_uri: 'card://1313131313131313131' }], 'twid=u%3D4242424242'));
    assert.strictEqual(r.via, 'ads-api'); assert.strictEqual(gql.length, 0);
    assert.ok(/as_user_id=4242424242/.test(adsCalls.find((x) => /\/tweet\?/.test(x))));
  });
  await run('opt-in: a clear Ads API refusal falls through to the web route', async () => {
    script = [{ ok: true }];
    const r = await post(makeClient([{ card_uri: 'card://1515151515151515151' }], 'twid=u%3D1'));
    assert.ok(r.postId); assert.notStrictEqual(r.via, 'ads-api'); assert.strictEqual(gql.length, 1);
  });
  await run('opt-in: an Ads API server error does NOT fall back (no duplicate posts)', async () => {
    adsTweet = () => { const e = new Error('Posting through the Ads API failed (503): unavailable'); e.status = 503; throw e; };
    script = [{ ok: true }];
    await assert.rejects(() => post(makeClient([{ card_uri: 'card://1616161616161616161' }], 'twid=u%3D1')), /503/);
    assert.strictEqual(gql.length, 0);
  });
  delete process.env.POST_VIA_ADS_API;
  console.log('Post tests passed.');
})().catch((e) => { console.error('POST TEST FAILED:', e.message); process.exit(1); });
