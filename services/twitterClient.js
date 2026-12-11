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
 * agent-twitter-client package (used as an emergency fallback).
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

/* ---------- Ads site (ads-api.x.com) via the logged-in web session ---------- */
const ADS_HOST = 'https://ads-api.x.com';
let adsVersionCache = null;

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

function cleanXMessage(raw) {
  return String(raw)
    .replace(/<[^>]*>/g, ' ')
    .replace(/\\n|\r?\n/g, ' ')
    .replace(/^[\s"']+|[\s"']+$/g, '')
    .replace(/\s*\(\d{1,4}\)\s*$/, '')
    .replace(/\s+/g, ' ')
    .trim();
}

class TwitterClient {
  constructor(authToken, ct0, adsAccountId, extraCookies) {
    this.authToken = (authToken || '').trim();
    this.ct0 = (ct0 || '').trim();
    this.adsAccountId = (adsAccountId || '').trim();
    this.extraCookies = (extraCookies || process.env.TWITTER_COOKIE_EXTRA || '').trim();
    this.cookieHeader = `auth_token=${this.authToken}; ct0=${this.ct0};${this.extraCookies ? ' ' + this.extraCookies + ';' : ''}`;

    this.adsBearer = (process.env.TWITTER_ADS_BEARER || '').trim().replace(/^Bearer\s+/i, '');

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
    if (!this.adsAccountId) throw new Error('Ads account ID is not set.');
    if (!this.authToken || !this.ct0) throw new Error('Account auth_token and ct0 cookies are required.');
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
      'Cookie': this.cookieHeader,
      ...(hasBody ? { 'Content-Type': 'application/json' } : {})
    };
  }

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
        e.message += ' [Cloudflare challenge: the Ads host rejected a server-side request]';
      }
      throw e;
    }
  }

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

  async uploadMediaChunked(filePath, onProgress) {
    try {
      return await this._uploadMediaChunked(filePath, onProgress);
    } catch (err) {
      if (err && err.response) {
        const e = this._wrapError(err, 'Uploading the video to X');
        if (e.status === 401 || e.status === 403) {
          e.message += '. X rejected this account\'s saved session. Re-copy cookies from a fresh signed-in x.com tab and update the session.';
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
    const chunkSize = 4 * 1024 * 1024;
    const fd = fs.openSync(filePath, 'r');
    let segmentIndex = 0;
    let bytesUploaded = 0;
    const buffer = Buffer.alloc(chunkSize);

    while (bytesUploaded < totalBytes) {
      const bytesRead = fs.readSync(fd, buffer, 0, chunkSize, null);
      const chunk = Buffer.from(buffer.subarray(0, bytesRead));

      const form = new (require('form-data'))();
      form.append('command', 'APPEND');
      form.append('media_id', mediaId);
      form.append('segment_index', segmentIndex.toString());
      form.append('media', chunk, { filename: 'video.mp4', contentType: 'application/octet-stream' });

      await axios.post('https://upload.twitter.com/1.1/media/upload.json', form, {
        headers: { ...this.defaultHeaders, ...form.getHeaders() }
      });

      segmentIndex++;
      bytesUploaded += bytesRead;
      if (onProgress) onProgress(Math.min(99, Math.round((bytesUploaded / totalBytes) * 100)));
    }
    fs.closeSync(fd);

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
        throw new Error(processingInfo.error?.message || 'X failed to process video.');
      }
    }
    return mediaId;
  }

  async addToAdsMediaLibrary(mediaId, title) {
    this._requireAds();
    try {
      return await this._adsRequest(
        'POST',
        `/accounts/${this.adsAccountId}/media_library?media_key=13_${mediaId}&name=${encodeURIComponent(String(title || `video-${mediaId}`).slice(0, 100))}`,
        undefined,
        'Adding video to the Ads Media Library'
      );
    } catch (err) {
      console.warn(`[MediaLibrary] ${err.message}`);
      return { ok: false, error: err.message };
    }
  }

  async createVideoWebsiteCard(mediaId, headline, websiteUrl) {
    this._requireAds();
    const body = {
      name: `Bluebee ${Date.now()}`,
      components: [
        { type: 'MEDIA', media_key: `13_${mediaId}` },
        { type: 'DETAILS', title: headline.slice(0, 70), destination: { type: 'WEBSITE', url: websiteUrl } }
      ]
    };
    const res = await this._adsRequest('POST', `/accounts/${this.adsAccountId}/cards`, body, 'Creating the Website Card');
    if (!res?.data?.card_uri) throw new Error('Creating the Website Card returned no card_uri.');
    return res.data;
  }

  async checkAdsAccess() {
    this._requireAds();
    const res = await this._adsRequest('GET', `/accounts/${this.adsAccountId}/cards?count=1`, undefined, 'Checking Ads access');
    return { ok: true, adsApiVersion: adsVersionCache, sampleCards: Array.isArray(res?.data) ? res.data.length : 0 };
  }

  /**
   * Resolves the numeric Twitter User ID required for the Ads "as_user_id" field.
   */
  async resolveUserId() {
    const twidMatch = (this.cookieHeader || '').match(/twid=(?:u(?:%3D|=))?(\d+)/i);
    if (twidMatch && twidMatch[1]) {
      return twidMatch[1];
    }

    try {
      const res = await this._adsRequest('GET', `/accounts/${this.adsAccountId}/authenticated_user_access`, undefined, 'Resolving user ID');
      const userId = res?.data?.user_id || res?.data?.[0]?.user_id;
      if (userId && /^\d+$/.test(String(userId))) {
        return String(userId);
      }
    } catch (e) {
      console.warn('[AdsAPI] authenticated_user_access lookup failed:', e.message);
    }

    try {
      const res = await this._adsRequest('GET', `/accounts/${this.adsAccountId}`, undefined, 'Resolving account user ID');
      const userId = res?.data?.user_id;
      if (userId && /^\d+$/.test(String(userId))) {
        return String(userId);
      }
    } catch (e) {
      console.warn('[AdsAPI] Failed to get user_id from account metadata:', e.message);
    }

    return null;
  }

  /**
   * Publish an organic post with the Website Card attached using the Ads API.
   * Target endpoint: POST https://ads-api.x.com/11/accounts/{adsAccountId}/tweet
   * Encoded as form-urlencoded (required by X Ads endpoint).
   */
  async postTweet(statusText, mediaId, websiteUrl, headline) {
    if (!/^https?:\/\//i.test(websiteUrl)) {
      throw new Error('Your URL needs to start with https:// or http://. Check the address and try again');
    }

    // 1. Create the Card in the Ads account
    console.log(`[Publish] Creating Video Website Card on ads account ${this.adsAccountId}...`);
    const card = await this.createVideoWebsiteCard(mediaId, headline, websiteUrl);
    console.log(`[Publish] Card created: ${card.card_uri}`);

    // 2. Resolve numeric user ID
    const userId = await this.resolveUserId();
    if (!userId) {
      throw new Error('Could not determine your numeric X User ID for the Ads API. Make sure twid is present in your cookies or the Ads account has access.');
    }

    // 3. Build URL-encoded form data (as expected by /accounts/{account_id}/tweet)
    const formParams = new URLSearchParams();
    formParams.append('as_user_id', String(userId));
    formParams.append('text', (statusText || '').trim() || headline);
    formParams.append('card_uri', card.card_uri);
    formParams.append('nullcasted', 'false'); // false = organic public timeline post

    console.log(`[Publish] Posting tweet to /accounts/${this.adsAccountId}/tweet with as_user_id=${userId}...`);

    let res;
    try {
      // Direct call using the Ads session with form-urlencoded header
      res = await axios.post(
        `${ADS_HOST}/11/accounts/${this.adsAccountId}/tweet`,
        formParams.toString(),
        {
          headers: {
            ...this._adsHeaders(false),
            'Content-Type': 'application/x-www-form-urlencoded'
          },
          timeout: 30000
        }
      );
      res = res.data;
    } catch (err) {
      // In case v11 expects them as query parameters instead of body
      if (err.response?.status === 400 && /as_user_id/i.test(JSON.stringify(err.response?.data))) {
        console.log('[Publish] Retrying with query parameters...');
        try {
          const queryUrl = `${ADS_HOST}/11/accounts/${this.adsAccountId}/tweet?${formParams.toString()}`;
          const retryRes = await axios.post(
            queryUrl,
            null,
            {
              headers: this._adsHeaders(false),
              timeout: 30000
            }
          );
          res = retryRes.data;
        } catch (retryErr) {
          const rawErr = xErrorText(retryErr);
          console.error(`[Publish] Ads API tweet retry failed: ${rawErr}`);
          const cleanMsg = cleanXMessage(rawErr);
          const e = new Error(cleanMsg || 'Ads API tweet creation failed.');
          e.cardUri = card.card_uri;
          throw e;
        }
      } else {
        const rawErr = xErrorText(err);
        console.error(`[Publish] Ads API tweet creation failed: ${rawErr}`);
        const cleanMsg = cleanXMessage(rawErr);
        const e = new Error(cleanMsg || 'Ads API tweet creation failed.');
        e.cardUri = card.card_uri;
        throw e;
      }
    }

    const tweetData = res?.data || res;
    const postId = tweetData?.id_str || tweetData?.id || tweetData?.tweet_id;

    if (!postId || !/^\d+$/.test(String(postId))) {
      console.error(`[Publish] Ads API returned unexpected response without post ID:`, JSON.stringify(res));
      const err = new Error('X accepted the request but did not return a tweet ID. Check the account on x.com.');
      err.cardUri = card.card_uri;
      throw err;
    }

    console.log(`[Publish] Tweet successfully published! Post ID: ${postId}`);
    return {
      success: true,
      postId: String(postId),
      cardUri: card.card_uri
    };
  }

    const tweetData = res?.data || res;
    const postId = tweetData?.id_str || tweetData?.id || tweetData?.tweet_id;

    if (!postId || !/^\d+$/.test(String(postId))) {
      console.error(`[Publish] Ads API returned unexpected response without post ID:`, JSON.stringify(res));
      const err = new Error('X accepted the request but did not return a tweet ID. Check the account on x.com.');
      err.cardUri = card.card_uri;
      throw err;
    }

    console.log(`[Publish] Tweet successfully published! Post ID: ${postId}`);
    return {
      success: true,
      postId: String(postId),
      cardUri: card.card_uri
    };
  }

  // Retained for fallback / diagnosis check compatibility
  async resolveCreateTweetQueryId() {
    const forced = (process.env.TWITTER_CREATETWEET_QUERY_ID || '').trim();
    if (/^[a-zA-Z0-9_-]{10,}$/.test(forced)) return forced;
    const pkg = getQueryIdFromAgentTwitterClient();
    if (pkg.id) return pkg.id;
    return null;
  }
}

module.exports = TwitterClient;
