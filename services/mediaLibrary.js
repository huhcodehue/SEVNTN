// services/mediaLibrary.js - turns one object from X's Ads Media Library into what the composer shows, and decides
// whether it can be used in a Video Website Card. Pure functions (no network), so they are easy to test.
//
// Cards accept only 16:9 and 1:1 videos. Everything else is listed but greyed out with the reason, so nobody picks a
// video that is certain to fail.
const SHAPES = { '16:9': 16 / 9, '1:1': 1 };
const TOLERANCE = 0.02;

function parseRatio(text) {
  const m = String(text || '').trim().match(/^(\d+(?:\.\d+)?)\s*:\s*(\d+(?:\.\d+)?)$/);
  if (!m || Number(m[2]) <= 0) return null;
  return Number(m[1]) / Number(m[2]);
}

// '16:9' / '1:1' when the ratio is (nearly) one of the two allowed shapes, otherwise ''.
function shapeOf(ratio) {
  if (!ratio) return '';
  for (const [label, value] of Object.entries(SHAPES)) if (Math.abs(ratio - value) / value <= TOLERANCE) return label;
  return '';
}

function describeItem(raw) {
  const key = String(raw.media_key || '');
  const status = String(raw.media_status || '');
  const ratio = parseRatio(raw.aspect_ratio);
  const shape = shapeOf(ratio);

  let selectable = true;
  let reason = '';
  let warning = '';
  if (raw.deleted) { selectable = false; reason = 'Deleted from the Media Library'; }
  else if (raw.media_type && raw.media_type !== 'VIDEO') { selectable = false; reason = 'Only videos can be used in a Video Website Card'; }
  else if (/FAIL|ERROR/i.test(status)) { selectable = false; reason = 'X could not process this video'; }
  else if (ratio && !shape) { selectable = false; reason = `Ratio ${raw.aspect_ratio} - cards need 16:9 or 1:1`; }
  else if (/IN_PROGRESS|PENDING|UPLOADING/i.test(status)) warning = 'Still processing on X';   // allowed, just flagged

  const created = raw.created_at ? new Date(raw.created_at) : null;
  const when = created && !isNaN(created) ? created.toLocaleDateString('en-US', { month: 'short', day: 'numeric', year: 'numeric', timeZone: 'UTC' }) : '';
  return {
    mediaKey: key,
    mediaId: key.replace(/^\d+_/, ''),
    name: String(raw.title || raw.name || raw.file_name || key).slice(0, 120),
    thumbnail: raw.poster_media_url || '',
    meta: [shape || (raw.aspect_ratio ? String(raw.aspect_ratio) : 'Video'), when].filter(Boolean).join(' · '),
    shape,
    tweeted: !!raw.tweeted,
    createdAt: raw.created_at || null,
    validation: { selectable, reason, warning, ratio: shape || (raw.aspect_ratio ? String(raw.aspect_ratio) : '') }
  };
}

module.exports = { parseRatio, shapeOf, describeItem };
