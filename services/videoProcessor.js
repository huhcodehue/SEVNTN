const ffmpeg = require('fluent-ffmpeg');
const fs = require('fs');
const path = require('path');
const os = require('os');
const axios = require('axios');
const { spawn } = require('child_process');
const { parseProbe, chooseLayout, LAYOUTS } = require('./videoLayout');

// FFMPEG_PATH lets a VPS use the system ffmpeg (apt install ffmpeg); otherwise the bundled static build is used.
const ffmpegPath = process.env.FFMPEG_PATH || require('@ffmpeg-installer/ffmpeg').path;
ffmpeg.setFfmpegPath(ffmpegPath);

// Temporary files. Vercel only allows /tmp. On a VPS use a real folder on disk (TMP_DIR), not RAM-backed /tmp.
const TMP_DIR = process.env.TMP_DIR || (process.env.VERCEL ? os.tmpdir() : path.join(os.tmpdir(), 'bluebee'));
fs.mkdirSync(TMP_DIR, { recursive: true });

async function downloadVideo(url, outputPath, onProgress) {
  const response = await axios({
    method: 'GET',
    url: url,
    responseType: 'stream',
    timeout: 30000,                 // give up if the host stops answering
    maxRedirects: 3,
    maxContentLength: 2 * 1024 * 1024 * 1024,
    headers: {
      'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64)'
    }
  });

  const totalLength = parseInt(response.headers['content-length'], 10) || 0;
  let downloaded = 0;

  return new Promise((resolve, reject) => {
    const writer = fs.createWriteStream(outputPath);

    response.data.on('data', (chunk) => {
      downloaded += chunk.length;
      if (totalLength && onProgress) {
        onProgress(Math.round((downloaded / totalLength) * 100));
      }
    });

    response.data.pipe(writer);
    writer.on('finish', () => resolve(outputPath));
    writer.on('error', reject);
  });
}

// Reads width / height / length from the video without ffprobe: `ffmpeg -i` prints them to stderr.
function probeVideo(filePath) {
  return new Promise((resolve) => {
    let err = '';
    const p = spawn(ffmpegPath, ['-hide_banner', '-i', filePath]);
    p.stderr.on('data', (d) => { if (err.length < 200000) err += d; });
    p.on('error', () => resolve(parseProbe('')));
    p.on('close', () => resolve(parseProbe(err)));   // exit code is non-zero (no output file); that's expected
  });
}

// Letterboxes the video (never crops) into the chosen card layout (16:9 = 1280x720, 1:1 = 800x800) at max 30 fps.
// opts: { layout, threads, onProgress(percent), timeoutMs }.  timeoutMs stops ffmpeg cleanly if it runs too long, so the
// API can answer with a readable error instead of the host killing the request.
function convertToCard(inputPath, outputPath, opts = {}) {
  const { onProgress, timeoutMs } = opts;
  const layout = opts.layout || LAYOUTS.square;
  const W = layout.width;
  const H = layout.height;
  return new Promise((resolve, reject) => {
    let timer = null;
    let timedOut = false;
    const cmd = ffmpeg(inputPath)
      .inputOptions([`-threads ${opts.threads || 0}`])   // decode on several cores as well as encode
      .outputOptions([
        `-vf scale=${W}:${H}:force_original_aspect_ratio=decrease:flags=fast_bilinear,pad=${W}:${H}:(${W}-iw)/2:(${H}-ih)/2:black,setsar=1`,
        '-c:v libx264',
        '-preset ultrafast',   // fastest encode
        '-crf 28',             // smaller output = faster upload to X
        `-threads ${opts.threads || 0}`,
        '-pix_fmt yuv420p',
        '-r 30',               // X accepts up to 60 fps; 30 keeps the encode fast
        '-c:a aac',
        '-b:a 96k',
        '-movflags +faststart'
      ])
      .toFormat('mp4')
      .on('progress', (p) => {
        if (onProgress && Number.isFinite(p.percent)) onProgress(Math.max(0, Math.min(100, p.percent)));
      })
      .on('end', () => { clearTimeout(timer); resolve(outputPath); })
      .on('error', (err) => {
        clearTimeout(timer);
        reject(timedOut
          ? new Error('Converting this video took longer than the server allows. Try a shorter video, or compress it first.')
          : err);
      });
    if (timeoutMs && Number.isFinite(timeoutMs)) {
      timer = setTimeout(() => { timedOut = true; try { cmd.kill('SIGKILL'); } catch { /* already finished */ } }, timeoutMs);
    }
    cmd.save(outputPath);
  });
}

function generateThumbnail(videoPath, thumbnailPath) {
  return new Promise((resolve, reject) => {
    ffmpeg(videoPath)
      .screenshots({
        timestamps: ['00:00:01.000'],
        filename: path.basename(thumbnailPath),
        folder: path.dirname(thumbnailPath),
        size: '?x240'     // 240px tall, width follows the card shape. Small on purpose: thumbnails are stored in the database
      })
      .on('end', () => resolve(thumbnailPath))
      .on('error', (err) => reject(err));
  });
}

module.exports = {
  TMP_DIR,
  downloadVideo,
  probeVideo,
  convertToCard,
  generateThumbnail
};