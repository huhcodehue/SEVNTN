const axios = require('axios');
const fs = require('fs');
const path = require('path');
const Module = require('module');

/**
 * Locate an installed package directory by walking the node_modules
 * resolution paths from the app root and from this file's location.
 */
function findPackageDir(name) {
  const searchFrom = [process.cwd(), __dirname];
  for (const from of searchFrom) {
    for (const nmDir of Module._nodeModulePaths(from)) {
      const dir = path.join(nmDir, name);
      try {
        if (fs.existsSync(path.join(dir, 'package.json'))) return dir;
      } catch {}
    }
  }
  return null;
}

/**
 * Read the CreateTweet queryId straight out of the installed
 * agent-twitter-client package. The package maintainers keep the ID
 * current with each release, so this is the most reliable source and
 * requires no scraping at all.
 */
function getQueryIdFromAgentTwitterClient() {
  try {
    const dir = findPackageDir('agent-twitter-client');
    if (!dir) return { id: null, note: 'agent-twitter-client not found in node_modules' };

    const files = [];
    const walk = (d, depth) => {
      if (depth > 3) return;
      for (const f of fs.readdirSync(d)) {
        const p = path.join(d, f);
        let st;
        try { st = fs.statSync(p); } catch { continue; }
        if (st.isDirectory() && f !== 'node_modules') walk(p, depth + 1);
        else if (st.isFile() && /\.(c|m)?js$/.test(f) && st.size < 5 * 1024 * 1024) files.push(p);
      }
    };
    walk(dir, 0);

    for (const file of files) {
      const code = fs.readFileSync(file, 'utf8');
      let m = code.match(/graphql\/([a-zA-Z0-9_-]{10,})\/CreateTweet/);
      if (!m) m = code.match(/CreateTweet\w*QueryId\s*[:=]\s*['"]([a-zA-Z0-9_-]{10,})['"]/i);
      if (!m) m = code.match(/['"]([a-zA-Z0-9_-]{10,})['"]\s*,?\s*\/\* CreateTweet \*\//i);
      if (m) return { id: m[1], note: `extracted from ${path.relative(dir, file)}` };
    }
    return { id: null, note: 'package found but no CreateTweet queryId matched inside it' };
  } catch (e) {
    return { id: null, note: `package scan error: ${e.message}` };
  }
}


/* ---------- Ads site (ads-api.x.com) via the logged-in web session ----------
 * Captured from ads.x.com itself: POST https://ads-api.x.com/11/accounts/{id}/cards with a JSON body,
 * authenticated by the same cookies (auth_token + ct0) plus the Ads site's own bearer token.
 * No Ads API developer keys are involved.
 */
const ADS_HOST = 'https://ads-api.x.com';
let adsVersionCache = null; // the Ads site currently uses 11; others are tried only if 11 is rejected

/**
 * Turn whatever X returned into the plain message a person should see.
 * e.g. 'Authorization: This request looks like it might be automated... Please try again later. (226)'
 *   -> 'Authorization: This request looks like it might be automated... Please try again later.'
 * Full technical detail (HTTP status, queryId, card_uri) goes to the server log instead.
 */
function xErrorText(e) {
  const d = e?.response?.data;
  let raw =
    d?.errors?.[0]?.message ||
    d?.error?.message ||
    (typeof d?.error === 'string' ? d.error : '') ||
    d?.message ||
    d?.detail ||
    (typeof d === 'string' ? d : '') ||
    e?.message ||
    '';
  return String(raw);
}

// A CreateTweet queryId that is known to work (learned at run time) and a cached live scrape, shared by all requests.
let learnedQueryId = '';
let liveQueryCache = { id: '', at: 0 };
const LIVE_QUERY_TTL_MS = 30 * 60 * 1000;
const RETRY_SCALE = Number(process.env.CARD_RETRY_SCALE) || 1;   // 1 = real waits; tests shrink it
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms * RETRY_SCALE));

// The Ads API hands back a card URI such as "card://1234567890123456789". If X ever returns it in another shape (a bare id, a URL,
// the id under another field) this rebuilds the canonical form, which is what CreateTweet expects.
function normalizeCardUri(card) {
  const candidates = [card && card.card_uri, card && card.id, card && card.card_id].filter(Boolean).map(String);
  for (const c of candidates) {
    const exact = c.match(/^card:\/\/(\d+)$/i);
    if (exact) return `card://${exact[1]}`;
  }
  for (const c of candidates) {
    const anyId = c.match(/(\d{10,})/);
    if (anyId) return `card://${anyId[1]}`;
  }
  return '';
}
const isInvalidCardError = (text) => /invalid card/i.test(String(text || ''));

// TWITTER_CREATETWEET_FEATURES / TWITTER_CREATETWEET_FIELD_TOGGLES: JSON copied from a real CreateTweet request in the browser's
// DevTools. A new queryId can need the feature flags that go with it.
function jsonEnv(name) {
  try { const v = JSON.parse(process.env[name] || ''); return v && typeof v === 'object' ? v : null; } catch { return null; }
}

function cleanXMessage(raw) {
  return String(raw)
    .replace(/<[^>]*>/g, ' ')            // stray HTML
    .replace(/\\n|\r?\n/g, ' ')          // escaped or real newlines
    .replace(/^[\s"']+|[\s"']+$/g, '')    // wrapping quotes/space
    .replace(/\s*\(\d{1,4}\)\s*$/, '')    // trailing X error code such as (226)
    .replace(/\s+/g, ' ')
    .trim();
}

class TwitterClient {
  constructor(authToken, ct0, adsAccountId, extraCookies) {
    this.authToken = (authToken || '').trim();
    this.ct0 = (ct0 || '').trim();
    this.adsAccountId = (adsAccountId || '').trim();
    this.sessionCookies = String(extraCookies || '');   // e.g. "twid=u%3D123..."
    this.cookieHeader = `auth_token=${this.authToken}; ct0=${this.ct0};${extraCookies ? ' ' + String(extraCookies).trim() + ';' : ''}`;

    // The Ads site uses its own public app bearer (the "authorization" header on ads-api.x.com requests).
    // Copy the value after "Bearer " from your DevTools capture into TWITTER_ADS_BEARER.
    this.adsBearer = (process.env.TWITTER_ADS_BEARER || '').trim().replace(/^Bearer\s+/i, '');
    // Optional: extra cookies (e.g. "twid=u%3D123") only if auth_token + ct0 alone are rejected.
    this.extraCookies = (process.env.TWITTER_COOKIE_EXTRA || '').trim();

    this.defaultHeaders = {
      'Authorization': 'Bearer AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA',
      'x-csrf-token': this.ct0,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'x-twitter-client-language': 'en',
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
      'Origin': 'https://x.com',
      'Referer': 'https://x.com/',
      'Cookie': this.cookieHeader
    };

    this._scrapeNote = 'not attempted';
  }

  _wrapError(err, label) {
    const status = err.response?.status;
    const body = err.response?.data;
    const apiMsg =
      body?.errors?.[0]?.message || body?.errors?.[0]?.code || body?.error ||
      (typeof body === 'string' ? body.replace(/<[^>]*>/g, '').trim().slice(0, 200) : '') || err.message;
    const e = new Error(`${label} failed (${status || 'no response'}): ${apiMsg}`);
    e.status = status;
    e.response = err.response;
    return e;
  }

  _requireAds() {
    if (!this.adsBearer) {
      throw new Error(
        'TWITTER_ADS_BEARER is not set. Copy the value after "Bearer " from the authorization header of an ' +
        'ads-api.x.com request in DevTools (it is the Ads site\'s public app token, not one of your cookies).'
      );
    }
    if (!this.adsAccountId) throw new Error('TWITTER_ADS_ACCOUNT_ID is not set (e.g. 18ce55xmytz).');
    if (!this.authToken || !this.ct0) throw new Error('TWITTER_AUTH_TOKEN / TWITTER_CT0 are not set.');
  }

  _adsHeaders(hasBody) {
    return {
      'Authorization': `Bearer ${this.adsBearer}`,
      'x-csrf-token': this.ct0,
      'x-twitter-auth-type': 'OAuth2Session',
      'x-twitter-active-user': 'yes',
      'User-Agent': this.defaultHeaders['User-Agent'],
      'Origin': 'https://ads.x.com',
      'Referer': 'https://ads.x.com/',
      'Accept': 'application/json',
      'Cookie': this.cookieHeader + (this.extraCookies ? ` ${this.extraCookies}` : ''),
      ...(hasBody ? { 'Content-Type': 'application/json' } : {})
    };
  }

  /** One Ads-site call using the web session. JSON body for POST. */
  async _adsCall(method, url, body, label) {
    try {
      const res = await axios.request({
        method,
        url,
        data: body,
        headers: this._adsHeaders(body !== undefined),
        timeout: 30000
      });
      return res.data;
    } catch (err) {
      const e = this._wrapError(err, label);
      if (typeof err.response?.data === 'string' && /cloudflare|just a moment/i.test(err.response.data)) {
        e.message += ' [Cloudflare challenge: the Ads host rejected a server-side request; see notes]';
      }
      throw e;
    }
  }

  /** Version negotiation: tries 11 (what the Ads site uses) first; only "version not available" errors retry. */
  async _adsRequest(method, path, body, label) {
    const norm = (v) => String(v || '').trim().split('.')[0];
    const queue = [];
    const tried = new Set();
    const enqueue = (v, front = false) => {
      v = norm(v);
      if (!/^\d+$/.test(v) || tried.has(v)) return;
      const i = queue.indexOf(v);
      if (i !== -1) { if (!front) return; queue.splice(i, 1); }
      front ? queue.unshift(v) : queue.push(v);
    };
    [adsVersionCache, process.env.TWITTER_ADS_API_VERSION, 11, 12, 13, 10].forEach((v) => enqueue(v));

    let lastErr;
    while (queue.length) {
      const v = queue.shift();
      tried.add(v);
      try {
        const data = await this._adsCall(method, `${ADS_HOST}/${v}${path}`, body, label);
        adsVersionCache = v;
        return data;
      } catch (err) {
        lastErr = err;
        if (!/version.*(not available|no longer|unsupported)/i.test(err.message)) throw err;
        enqueue(err.response?.headers?.['x-current-api-version'], true);
      }
    }
    throw new Error(`${lastErr.message} (tried Ads versions: ${[...tried].join(', ')})`);
  }

  /**
   * Resolve the current CreateTweet queryId, in order of reliability:
   *   1. the installed agent-twitter-client package (offline, maintained)
   *   2. a live scrape of X's client bundles
   * Returns null on total failure and fills this._scrapeNote with why.
   */
  async resolveCreateTweetQueryId() {
    // A queryId that just worked for a real post wins over everything else (even an outdated TWITTER_CREATETWEET_QUERY_ID).
    if (learnedQueryId) {
      this._queryIdSource = 'learned from a successful post';
      return learnedQueryId;
    }
    // 0. Explicit override: always works, even if the package is missing from the serverless bundle.
    const forced = (process.env.TWITTER_CREATETWEET_QUERY_ID || '').trim();
    if (/^[a-zA-Z0-9_-]{10,}$/.test(forced)) {
      this._queryIdSource = 'env TWITTER_CREATETWEET_QUERY_ID';
      return forced;
    }

    const pkg = getQueryIdFromAgentTwitterClient();
    this._pkgNote = pkg.note;
    if (pkg.id) {
      this._queryIdSource = `agent-twitter-client (${pkg.note})`;
      console.log(`[GraphQL] CreateTweet queryId from agent-twitter-client (${pkg.note}): ${pkg.id}`);
      return pkg.id;
    }
    console.warn(`[GraphQL] agent-twitter-client scan failed: ${pkg.note}`);

    const scraped = await this.getLiveCreateTweetQueryId();
    if (scraped) {
      this._queryIdSource = 'live x.com bundle scrape';
      return scraped;
    }

    this._queryIdSource = null;
    return null;
  }

  /**
   * Fallback: scrape the queryId from live X client bundles.
   */
  async getLiveCreateTweetQueryId() {
    const ttl = liveQueryCache.id ? LIVE_QUERY_TTL_MS : 5 * 60 * 1000;   // remember failures for 5 minutes too
    if (liveQueryCache.at && Date.now() - liveQueryCache.at < ttl) return liveQueryCache.id || null;
    const found = await this._scrapeLiveQueryId();
    liveQueryCache = { id: found || '', at: Date.now() };
    return found;
  }

  async _scrapeLiveQueryId() {
    const patterns = [
      /queryId\s*:\s*"([a-zA-Z0-9_-]{10,})"\s*,\s*operationName\s*:\s*"CreateTweet"/,
      /operationName\s*:\s*"CreateTweet"[\s\S]{0,200}?queryId\s*:\s*"([a-zA-Z0-9_-]{10,})"/,
      /"queryId"\s*:\s*"([a-zA-Z0-9_-]{10,})"\s*,\s*"operationName"\s*:\s*"CreateTweet"/,
      /"operationName"\s*:\s*"CreateTweet"[\s\S]{0,200}?"queryId"\s*:\s*"([a-zA-Z0-9_-]{10,})"/
    ];

    try {
      const homeRes = await axios.get('https://x.com', {
        headers: {
          'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0.0.0 Safari/537.36',
          'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,image/avif,image/webp,*/*;q=0.8',
          'Accept-Language': 'en-US,en;q=0.9'
        },
        timeout: 20000,
        validateStatus: () => true
      });

      if (homeRes.status !== 200) {
        this._scrapeNote = `homepage returned HTTP ${homeRes.status}`;
        return null;
      }

      const html = homeRes.data;
      const bundleUrls = new Set();

      (html.match(/https:\/\/[^"'<>\s]+?\.js/g) || []).forEach(u => {
        if (u.includes('client-web')) bundleUrls.add(u);
      });
      (html.match(/\/[^"'<>\s]+?client-web[^"'<>\s]+?\.js/g) || []).forEach(rel => {
        bundleUrls.add('https://abs.twimg.com' + rel);
      });

      if (bundleUrls.size === 0) {
        this._scrapeNote = `homepage loaded (${html.length} chars) but no client-web bundles matched — likely a JS-challenge page`;
        return null;
      }

      const ordered = [...bundleUrls].sort(
        (a, b) => Number(/main\./.test(b)) - Number(/main\./.test(a))
      );

      let searched = 0;
      for (const url of ordered.slice(0, 40)) {
        searched++;
        try {
          const jsRes = await axios.get(url, { responseType: 'text', timeout: 25000 });
          for (const re of patterns) {
            const m = jsRes.data.match(re);
            if (m && m[1]) {
              console.log(`[GraphQL] Found live CreateTweet queryId: ${m[1]} (from ${url.split('/').pop()})`);
              return m[1];
            }
          }
        } catch {
          // bundle unreachable -> try the next one
        }
      }
      this._scrapeNote = `searched ${searched} bundles, no CreateTweet queryId matched`;
    } catch (e) {
      this._scrapeNote = `scrape error: ${e.message}`;
    }
    return null;
  }

  /**
   * Upload video. media_category is amplify_video (not tweet_video): that is what makes the
   * video usable in the Ads Media Library and in video cards. Cookie session, as before.
   */
  async uploadMediaChunked(filePath, onProgress) {
    try {
      return await this._uploadMediaChunked(filePath, onProgress);
    } catch (err) {
      if (err && err.response) {
        const e = this._wrapError(err, 'Uploading the video to X');
        if (e.status === 401 || e.status === 403) {
          e.message += '. X rejected this account\'s saved session. Copy fresh auth_token, ct0 and twid cookies for this account from a ' +
            'private browser window and use "Update session" on the X Accounts page. Do not log out of x.com in that window afterwards ' +
            '(logging out ends the session). If the account is locked or asks for verification, clear that on x.com first.';
        }
        throw e;
      }
      throw err;
    }
  }

  async _uploadMediaChunked(filePath, onProgress) {
    const stat = fs.statSync(filePath);
    const totalBytes = stat.size;

    const initRes = await axios.post(
      'https://upload.twitter.com/1.1/media/upload.json',
      null,
      {
        params: { command: 'INIT', media_type: 'video/mp4', total_bytes: totalBytes, media_category: 'amplify_video' },
        headers: this.defaultHeaders
      }
    );

    const mediaId = initRes.data.media_id_string;

    // 4 MB pieces, several in flight at once (UPLOAD_CONCURRENCY, default 4; set 1 for strictly one at a time).
    // Each piece is retried on network errors / 5xx / 429; auth errors (401/403) fail immediately.
    const FormData = require('form-data');
    const chunkSize = 4 * 1024 * 1024;
    const chunks = Math.ceil(totalBytes / chunkSize);
    const concurrency = Math.max(1, Math.min(8, parseInt(process.env.UPLOAD_CONCURRENCY, 10) || 4));
    const handle = await fs.promises.open(filePath, 'r');
    let nextChunk = 0;
    let bytesUploaded = 0;
    let failed = false;

    const sendChunk = async (index) => {
      const length = Math.min(chunkSize, totalBytes - index * chunkSize);
      const data = Buffer.alloc(length);
      await handle.read(data, 0, length, index * chunkSize);
      for (let attempt = 1; ; attempt++) {
        try {
          const form = new FormData();
          form.append('command', 'APPEND');
          form.append('media_id', mediaId);
          form.append('segment_index', String(index));
          form.append('media', data, { filename: 'video.mp4', contentType: 'application/octet-stream' });
          await axios.post('https://upload.twitter.com/1.1/media/upload.json', form, {
            headers: { ...this.defaultHeaders, ...form.getHeaders() }, maxBodyLength: Infinity, timeout: 120000
          });
          break;
        } catch (err) {
          const status = err.response && err.response.status;
          if (attempt >= 3 || (status && status !== 429 && status < 500)) throw err;
          await new Promise((r) => setTimeout(r, 500 * attempt));
        }
      }
      bytesUploaded += length;
      if (onProgress) onProgress(Math.min(99, Math.round((bytesUploaded / totalBytes) * 100)));
    };
    const worker = async () => {
      while (!failed) {
        const index = nextChunk++;
        if (index >= chunks) return;
        try { await sendChunk(index); } catch (err) { failed = true; throw err; }
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(concurrency, chunks) }, worker));
    } finally {
      await handle.close().catch(() => {});
    }

    const finalizeRes = await axios.post(
      'https://upload.twitter.com/1.1/media/upload.json',
      null,
      { params: { command: 'FINALIZE', media_id: mediaId }, headers: this.defaultHeaders }
    );

    let processingInfo = finalizeRes.data.processing_info;
    while (processingInfo && (processingInfo.state === 'pending' || processingInfo.state === 'in_progress')) {
      await new Promise((r) => setTimeout(r, (processingInfo.check_after_secs || 2) * 1000));
      const statusRes = await axios.get('https://upload.twitter.com/1.1/media/upload.json', {
        params: { command: 'STATUS', media_id: mediaId },
        headers: this.defaultHeaders
      });
      processingInfo = statusRes.data.processing_info;
      if (processingInfo && processingInfo.state === 'failed') {
        const e = new Error(processingInfo.error?.message || 'X failed to process video.');
        e.processingFailed = true;   // X took the bytes but could not use the video (the caller may convert it and retry)
        throw e;
      }
    }
    return mediaId;
  }

  /**
   * Add the video to the Ads Media Library. Not yet verified against a capture (the card request was);
   * so a failure here is logged but does not block the upload. If the card step then fails because the
   * video is missing from the library, capture the library request from ads.x.com and send it over.
   */
  async addToAdsMediaLibrary(mediaId, title) {
    this._requireAds();
    try {
      return await this._adsRequest(
        'POST',
        `/accounts/${this.adsAccountId}/media_library?media_key=13_${mediaId}&name=${encodeURIComponent(String(title || `video-${mediaId}`).slice(0, 100))}`,   // media_category is deprecated by X: the 13_ prefix of the key already marks an amplify video
        undefined,
        'Adding video to the Ads Media Library'
      );
    } catch (err) {
      console.warn(`[MediaLibrary] ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  /** Create the Video Website Card exactly as the Ads site does (JSON components). Returns { card_uri }. */
  /**
   * One page of the account's Ads Media Library (videos only), straight from X. Returns raw objects + the cursor for the next page.
   * `q` and the category filter are optional on X's side: if X rejects them (HTTP 400) we retry with the plain list and say
   * so (qApplied=false), and the caller filters by name itself.
   */
  async listMediaLibrary({ count = 40, cursor, q } = {}) {
    this._requireAds();
    const path = (withFilters) => {
      const p = new URLSearchParams({ count: String(Math.min(150, Math.max(1, count))) });
      if (withFilters) p.set('media_category', process.env.MEDIA_LIBRARY_CATEGORIES || 'AMPLIFY_VIDEO');
      if (withFilters && q) p.set('q', q);
      if (cursor) p.set('cursor', cursor);
      return `/accounts/${this.adsAccountId}/media_library?${p}`;
    };
    let res;
    let qApplied = true;
    try {
      res = await this._adsRequest('GET', path(true), undefined, 'Loading the Ads Media Library');
    } catch (err) {
      if (err.status !== 400) throw err;
      qApplied = false;
      res = await this._adsRequest('GET', path(false), undefined, 'Loading the Ads Media Library');
    }
    return { items: Array.isArray(res?.data) ? res.data : [], nextCursor: res?.next_cursor || null, qApplied };
  }

  /** A single Media Library object (e.g. "13_1234567890"). Throws with err.status 404 when it no longer exists. */
  async getLibraryItem(mediaKey) {
    this._requireAds();
    const res = await this._adsRequest(
      'GET', `/accounts/${this.adsAccountId}/media_library/${encodeURIComponent(mediaKey)}`, undefined,
      'Checking the video in the Ads Media Library'
    );
    return res?.data || null;
  }

  async createVideoWebsiteCard(mediaId, headline, websiteUrl) {
    this._requireAds();
    const body = {
      name: `Share2X ${Date.now()}`,
      components: [
        { type: 'MEDIA', media_key: `13_${mediaId}` },
        { type: 'DETAILS', title: headline.slice(0, 70), destination: { type: 'WEBSITE', url: websiteUrl } }
      ]
    };
    const res = await this._adsRequest('POST', `/accounts/${this.adsAccountId}/cards`, body, 'Creating the Website Card');
    if (!res?.data?.card_uri) throw new Error('Creating the Website Card returned no card_uri.');
    return res.data;
  }

  /** Credential check used by /api/diagnose: lists one card to prove the session + bearer are accepted. */
  async checkAdsAccess() {
    this._requireAds();
    const res = await this._adsRequest('GET', `/accounts/${this.adsAccountId}/cards?count=1`, undefined, 'Checking Ads access');
    return { ok: true, adsApiVersion: adsVersionCache, sampleCards: Array.isArray(res?.data) ? res.data.length : 0 };
  }

  /**
   * Publish an organic post with the Website Card attached, via the cookie session
   * (the path that already works for you). The card carries the video, headline and URL,
   * so the post sends card_uri and NO media entities and NO appended headline/link text.
   */
  /** Numeric id of the X account this session belongs to (the Ads API calls it as_user_id). */
  async getUserId() {
    if (this._userId) return this._userId;
    // 1) the twid cookie is "u%3D<id>" (or "u=<id>"); it is the id of the logged-in account
    const m = this.sessionCookies.match(/(?:^|;\s*)twid=([^;]+)/i);
    if (m) {
      const id = decodeURIComponent(m[1]).replace(/["']/g, '').match(/u=(\d+)/);
      if (id) return (this._userId = id[1]);
    }
    // 2) otherwise ask the Ads account which user it publishes as
    const res = await this._adsRequest('GET', `/accounts/${this.adsAccountId}/promotable_users`, undefined, 'Finding the X user for this Ads account');
    const users = Array.isArray(res?.data) ? res.data : [];
    const pick = users.find((u) => /FULL/i.test(u.promotable_user_type || '') && u.user_id) || users.find((u) => u.user_id);
    if (!pick) throw new Error('Could not work out which X user this Ads account posts as. Add the twid cookie for this account.');
    return (this._userId = String(pick.user_id));
  }

  /**
   * Official route: the Ads API "tweet" endpoint with nullcast=false publishes an ordinary public Tweet with the card attached.
   * It is the supported way to use a card_uri, and does not depend on X's internal GraphQL.
   */
  async postViaAdsApi(statusText, cardUri, headline) {
    this._requireAds();
    const userId = await this.getUserId();
    const params = new URLSearchParams({
      as_user_id: userId,
      text: ((statusText || '').trim() || headline).slice(0, 280),
      card_uri: cardUri,
      nullcast: 'false'
    });
    const res = await this._adsRequest('POST', `/accounts/${this.adsAccountId}/tweet?${params}`, undefined, 'Posting through the Ads API');
    const id = res?.data?.id_str || res?.data?.id;
    if (!id || !/^\d+$/.test(String(id))) {
      const e = new Error('The Ads API accepted the post but returned no post ID, so it may or may not have been posted. Check the X timeline before trying again.');
      e.ambiguous = true;   // do NOT fall back to another route: that could post twice
      throw e;
    }
    return String(id);
  }

  /**
   * The older REST route the web client used before GraphQL: statuses/update with card_uri. Only tried after GraphQL has
   * refused the card (so nothing has been posted yet). A 404 moves on to the next host; any other HTTP error stops.
   */
  async postViaLegacyStatusUpdate(statusText, cardUri) {
    const body = new URLSearchParams({ status: statusText || '', card_uri: cardUri, tweet_mode: 'extended' }).toString();
    let lastErr = null;
    for (const base of ['https://x.com/i/api', 'https://api.x.com']) {
      try {
        const res = await axios.post(`${base}/1.1/statuses/update.json`, body, {
          headers: { ...this.defaultHeaders, 'Content-Type': 'application/x-www-form-urlencoded' }, timeout: 30000
        });
        const id = res.data?.id_str || res.data?.id;
        if (id && /^\d+$/.test(String(id))) return String(id);
        const e = new Error('statuses/update answered without a post ID, so it may or may not have been posted. Check the X timeline before trying again.');
        e.ambiguous = true;
        throw e;
      } catch (err) {
        if (err.ambiguous) throw err;
        lastErr = err;
        const st = err.response?.status;
        console.warn(`[Publish] statuses/update via ${base} failed: HTTP ${st || 'n/a'} - ${JSON.stringify(err.response?.data || err.message).slice(0, 300)}`);
        if (st && st !== 404) break;
      }
    }
    throw this._wrapError(lastErr, 'Posting through the older statuses/update route');
  }

  async postTweet(statusText, mediaId, websiteUrl, headline) {
    if (!/^https?:\/\//i.test(websiteUrl)) {
      throw new Error('Your URL needs to start with https:// or http://. Check the address and try again');
    }

    // Step 1: create the card (nothing is posted yet, so a failure here is safe to retry)
    const card = await this.createVideoWebsiteCard(mediaId, headline, websiteUrl);

    // Step 2a (OFF by default): the Ads API tweet endpoint. X now answers "You cannot set nullcast to false. To make organic posts use
    // the X app or visit X.com", so it can only make promoted-only posts that never reach a timeline. Kept as an opt-in
    // (POST_VIA_ADS_API=1) for accounts where it is still allowed. Only a clear 4xx rejection falls through to the web routes below.
    let adsError = null;
    if (process.env.POST_VIA_ADS_API === '1') {
      try {
        const postId = await this.postViaAdsApi(statusText, String(card.card_uri), headline);
        console.log(`[Publish] posted through the Ads API: ${postId}`);
        return { success: true, postId, cardUri: card.card_uri, via: 'ads-api' };
      } catch (err) {
        const st = err.status;
        console.warn(`[Publish] Ads API route failed (${st || 'no response'}): ${err.message}`);
        if (err.ambiguous || !st || st >= 500) throw err;
        adsError = err;
      }
    }

    // Step 2b: post via the web session with card_uri
    const queryId = await this.resolveCreateTweetQueryId();
    if (!queryId) {
      throw new Error(
        'Could not resolve the CreateTweet queryId. ' +
        `Package scan: ${this._pkgNote}. Live scrape: ${this._scrapeNote}. ` +
        'Fix: set TWITTER_CREATETWEET_QUERY_ID (see .env.example), or make sure vercel.json includes node_modules/agent-twitter-client.'
      );
    }

    // Current CreateTweet query IDs require several Relay "provider variables" to be present. X's GraphQL endpoint reports only
    // ONE missing variable per request, so they surface one at a time as different accounts post (seen so far: an "is logged in"
    // flag, and a "live event post context" flag; both default true below since that is what the real client sends for an
    // ordinary post). TWITTER_CREATETWEET_PROVIDER_VARS adds or overrides any more X asks for, with NO code change: set it to
    // JSON copied from a captured request's `variables`, e.g. {"__relay_internal__pv__new_name_from_error_message":true}.
    // Confirmed set of 12 Relay "provider variables", captured directly from a real, current x.com CreateTweet request
    // (DevTools -> right-click the request -> Copy as fetch, on a live post). This is the ACTUAL shape X's own client sends
    // for this queryId. It uses NONE of the older top-level `features` / `fieldToggles` blocks or the `dark_request` flag
    // the previous version of this code sent - those are left out entirely now, to match exactly what X itself sends.
    // TWITTER_CREATETWEET_PROVIDER_VARS can still add or override any of these, e.g. if X adds a new one later: set it to
    // JSON copied from a fresh capture's `variables`, e.g. {"__relay_internal__pv__new_name_from_error_message":true}.
    const CONFIRMED_PROVIDER_VARS = {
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
    const basePayload = (cardUri, qid) => ({
      queryId: qid,
      variables: {
        // Fields a real post always carries, even when unused: the real client sends these as null, not omitted or [].
        tweet_text: (statusText || '').trim() || headline,
        geo: null,
        content_disclosure_options: null,
        conversation_control: null,
        exclusive_tweet_control_options: null,
        premium_tweet_control_options: null,
        semantic_annotation_ids: null,
        media: mediaId ? { media_entities: [{ media_id: String(mediaId), tagged_users: [] }], possibly_sensitive: false } : null,
        card_uri: cardUri,
        attachment_url: null,
        reply: null,
        engagement_request: null,
        batch_compose: null,
        edit_options: null,
        cashtag_attachment_options: null,
        semantic_annotation_options: { source: 'Htl' },
        intimate_media_attestation_options: null,
        isEdit: false,
        ...CONFIRMED_PROVIDER_VARS,
        ...(jsonEnv('TWITTER_CREATETWEET_PROVIDER_VARS') || {})
      }
    });
    // Only used if TWITTER_CREATETWEET_FEATURES / _FIELD_TOGGLES are explicitly set (e.g. for an older queryId that still
    // expects them); the confirmed real request above sends neither, so by default nothing is added here.
    const payloadFor = (cardUri, qid) => {
      const p = basePayload(cardUri, qid);
      const features = jsonEnv('TWITTER_CREATETWEET_FEATURES');
      const toggles = jsonEnv('TWITTER_CREATETWEET_FIELD_TOGGLES');
      if (features) p.features = features;
      if (toggles) p.fieldToggles = toggles;
      return p;
    };

    const gqlHeaders = { ...this.defaultHeaders, 'Content-Type': 'application/json' };

    // One CreateTweet attempt with the given card URI (api.x.com first, x.com if that host answers 404).
    const sendTweet = async (cardUri, qid = queryId) => {
      let lastError = null;
      for (const host of ['https://api.x.com', 'https://x.com']) {
        const url = `${host}/i/api/graphql/${qid}/CreateTweet`;

        // 1) The network call. Only transport / HTTP errors are handled here (and may try the other host).
        let gqlRes;
        try {
          gqlRes = await axios.post(url, payloadFor(cardUri, qid), { headers: gqlHeaders, timeout: 30000 });
        } catch (e) {
          lastError = e;
          const status = e.response?.status;
          const body = JSON.stringify(e.response?.data || e.message).slice(0, 300);
          console.warn(`[GraphQL] CreateTweet via ${host} failed: HTTP ${status || 'n/a'} - ${body}`);
          if (status && status !== 404) break;
          continue;
        }

        // 2) The reply. HTTP 200 does NOT mean a post exists: success is ONLY declared when X hands back a real post ID.
        const data = gqlRes.data;
        const result = data?.data?.create_tweet?.tweet_results?.result;
        const postId = result?.rest_id || result?.tweet?.rest_id;
        if (postId && /^\d+$/.test(String(postId))) { if (qid !== queryId) learnedQueryId = qid; return { success: true, postId: String(postId), cardUri }; }

        const apiErr = data?.errors?.[0];
        const detail = apiErr
          ? (apiErr.message || JSON.stringify(apiErr).slice(0, 200))
          : 'X accepted the request but did not create the post (no post ID came back). This usually means X silently blocked it: ' +
            'duplicate post text, a posting limit, or a restriction on the account. Nothing was posted. Change the text and try again.';
        console.error(`[Publish] CreateTweet returned HTTP ${gqlRes.status} without a post ID. card=${cardUri} reply=${JSON.stringify(data).slice(0, 500)}`);
        const err = new Error(cleanXMessage(detail) || detail);
        err.cardUri = cardUri;
        err.invalidCard = isInvalidCardError(detail);
        throw err;
      }

      const status = lastError?.response?.status;
      const rawMessage = xErrorText(lastError);
      console.error(`[Publish] CreateTweet failed after card ${cardUri} was created: HTTP ${status || 'n/a'}, queryId=${qid}, message=${rawMessage}`);
      const err = new Error(cleanXMessage(rawMessage) || 'X rejected the post. Please try again.');
      err.response = lastError?.response;
      err.cardUri = cardUri;
      err.invalidCard = isInvalidCardError(rawMessage);
      throw err;
    };

    // "invalid card uri" means X would not accept the card we just made. A card created a moment ago may not be visible to the
    // posting service yet, or the URI may need its canonical form. So: try as returned, then the canonical form after short waits,
    // and as a last resort a brand-new card. Only "invalid card" errors are retried; anything else fails straight away.
    const rawUri = String(card.card_uri);
    const canonical = normalizeCardUri(card) || rawUri;
    console.log(`[Publish] card created: card_uri=${rawUri} canonical=${canonical} fields=${Object.keys(card).join(',')}`);

    // Order of attempts after "invalid card": (1) as returned, with the queryId we have; (2) a freshly scraped queryId (an outdated
    // one makes X judge the card by old rules; one that works is remembered); (3) the canonical URI; (4) the older statuses/update
    // route. Retrying the same request or making new cards does not help (X refuses those the same way), so those are not done.
    const bestQid = queryId;
    const withContext = (err) => {
      if (adsError) err.message = `${err.message}. The Ads API route also failed: ${adsError.message}`;
      return err;
    };
    const attempt = async (uri, qid) => {
      try {
        return { ok: await sendTweet(uri, qid) };
      } catch (err) {
        if (!err.invalidCard) throw withContext(err);
        console.warn(`[Publish] X said the card is invalid (${uri}, queryId ${qid}); trying the next option`);
        return null;
      }
    };

    let r = await attempt(rawUri, bestQid);
    if (r) return r.ok;

    const liveQid = await this.getLiveCreateTweetQueryId();
    if (liveQid && liveQid !== bestQid) {
      r = await attempt(rawUri, liveQid);
      if (r) return r.ok;
    } else {
      console.warn(`[Publish] no newer CreateTweet queryId available (${liveQid ? 'same as the one in use' : this._scrapeNote}). ` +
        'Copy the current one from x.com DevTools (Network -> CreateTweet) into TWITTER_CREATETWEET_QUERY_ID.');
    }
    if (canonical !== rawUri) {
      r = await attempt(canonical, bestQid);
      if (r) return r.ok;
    }

    try {
      const postId = await this.postViaLegacyStatusUpdate(statusText, canonical);
      console.log(`[Publish] posted through statuses/update: ${postId}`);
      return { success: true, postId, cardUri: canonical, via: 'legacy-rest' };
    } catch (legacyErr) {
      if (legacyErr.ambiguous) throw withContext(legacyErr);
      const err = new Error(
        'X refused the website card (invalid card URI) on every route we can use, and nothing was posted. ' +
        'This usually means X changed how cards may be attached to posts. ' + (legacyErr.message ? `Last route: ${legacyErr.message}` : '')
      );
      err.cardUri = rawUri;
      throw withContext(err);
    }
  }
}

module.exports = TwitterClient;
