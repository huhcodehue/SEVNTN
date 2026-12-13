// services/videoLayout.js - decides the card shape for a video. Pure functions, no dependencies (easy to test).
//
// X's Video Website cards accept exactly two shapes: 16:9 and 1:1. We pick whichever is CLOSER to the source video
// and letterbox (never crop) the video into it.
const LAYOUTS = {
  wide: { key: '16:9', width: 1280, height: 720, label: 'Landscape' },
  square: { key: '1:1', width: 800, height: 800, label: 'Square' }
};
// Halfway (geometrically) between 1:1 and 16:9 is about 1.33. 4:3 (1.333) therefore stays square; 3:2 and wider go 16:9.
const WIDE_THRESHOLD = 1.34;
const MAX_SECONDS = 10 * 60;               // X promoted-video limit: 10 minutes
const MAX_OUTPUT_BYTES = 500 * 1024 * 1024; // ...and 500 MB

// Reads what `ffmpeg -i file` prints to stderr (we don't ship ffprobe).
function parseProbe(text) {
  const t = String(text || '');
  const out = { width: 0, height: 0, durationSec: 0, fps: 0 };

  const dur = t.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (dur) out.durationSec = Number(dur[1]) * 3600 + Number(dur[2]) * 60 + Number(dur[3]);

  const line = (t.match(/^.*Stream #\d+:\d+.*Video:.*$/m) || [''])[0];
  const size = line.match(/,\s*(\d{2,5})x(\d{2,5})(?=[\s,\[])/);
  if (size) { out.width = Number(size[1]); out.height = Number(size[2]); }

  // What the file is made of (used to decide whether it can be uploaded as it is, without re-encoding).
  const input = t.match(/^Input #0,\s*([^,]+(?:,[^,]+)*?),\s*from/m);
  out.container = input ? input[1].toLowerCase() : '';
  const vcodec = line.match(/Video:\s*([a-z0-9_]+)/i);
  out.videoCodec = vcodec ? vcodec[1].toLowerCase() : '';
  const pix = line.match(/Video:[^,]*(?:\([^)]*\)[^,]*)*,\s*(yuvj?\d{3}p\w*|nv12|gray\w*|rgb\w*|bgr\w*|gbrp\w*|p010\w*)/i);
  out.pixFmt = pix ? pix[1].toLowerCase() : '';
  const audioLine = (t.match(/^.*Stream #\d+:\d+.*Audio:.*$/m) || [''])[0];
  out.hasAudio = !!audioLine;
  const acodec = audioLine.match(/Audio:\s*([a-z0-9_]+)/i);
  out.audioCodec = acodec ? acodec[1].toLowerCase() : '';
  out.videoStreams = (t.match(/Stream #\d+:\d+.*Video:/g) || []).length;

  const sar = line.match(/SAR\s+(\d+):(\d+)/);
  if (sar && Number(sar[1]) > 0 && Number(sar[2]) > 0) out.sar = Number(sar[1]) / Number(sar[2]);

  const fps = line.match(/([\d.]+)\s*fps/);
  if (fps) out.fps = Number(fps[1]);

  // Phones store portrait video as landscape + a rotation flag.
  const rot = t.match(/rotation of (-?\d+(?:\.\d+)?) degrees/) || t.match(/\brotate\s*:\s*(-?\d+)/);
  out.rotation = rot ? Math.abs(Math.round(Number(rot[1]))) % 360 : 0;
  return out;
}

// info: { width, height, sar?, rotation? } -> the layout to use. Unknown size falls back to square (the safe shape).
function chooseLayout(info) {
  let w = Number(info && info.width) || 0;
  let h = Number(info && info.height) || 0;
  if (!w || !h) return LAYOUTS.square;
  if (info.sar && info.sar > 0) w *= info.sar;                 // non-square pixels
  if (info.rotation === 90 || info.rotation === 270) [w, h] = [h, w];
  return w / h >= WIDE_THRESHOLD ? LAYOUTS.wide : LAYOUTS.square;
}

// Can the ORIGINAL file be sent to X as it is (no re-encode)? Only when it already matches what we would produce:
// MP4/MOV, H.264 yuv420p, AAC (or silent), square pixels, up to 60 fps, exactly 16:9 or 1:1, and a size inside the range we
// know works. Anything else is converted. This skips the slowest step entirely for videos that are already correct.
const PASS_RANGE = { wide: { minW: 1280, maxW: 1920 }, square: { minW: 800, maxW: 1200 } };
function canPassThrough(info, layout, sizeBytes) {
  if (!info || !info.width || !info.height || !layout) return false;
  if (!/mp4|mov/.test(info.container || '')) return false;
  if (info.videoCodec !== 'h264' || info.pixFmt !== 'yuv420p') return false;
  if (info.videoStreams !== 1) return false;                              // extra streams (cover art, second video) -> convert
  if (info.hasAudio && info.audioCodec !== 'aac') return false;
  if (info.rotation) return false;                                        // rotation flags are not reliably honoured by X
  if (info.sar && Math.abs(info.sar - 1) > 0.01) return false;
  if (!info.fps || info.fps > 60.5) return false;
  if (sizeBytes > MAX_OUTPUT_BYTES) return false;
  const ratio = info.width / info.height;
  const target = layout.width / layout.height;
  if (Math.abs(ratio - target) / target > 0.01) return false;             // must already BE 16:9 / 1:1, not just close
  const range = layout.key === '16:9' ? PASS_RANGE.wide : PASS_RANGE.square;
  return info.width >= range.minW && info.width <= range.maxW && info.width % 2 === 0 && info.height % 2 === 0;
}

const describe = (layout) => `${layout.label} · ${layout.key} · ${layout.width}x${layout.height}`;

module.exports = { LAYOUTS, WIDE_THRESHOLD, MAX_SECONDS, MAX_OUTPUT_BYTES, parseProbe, chooseLayout, canPassThrough, describe };
