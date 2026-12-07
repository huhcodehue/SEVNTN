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

const describe = (layout) => `${layout.label} · ${layout.key} · ${layout.width}x${layout.height}`;

module.exports = { LAYOUTS, WIDE_THRESHOLD, MAX_SECONDS, MAX_OUTPUT_BYTES, parseProbe, chooseLayout, describe };
