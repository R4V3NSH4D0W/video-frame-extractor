import express from 'express';
import multer from 'multer';
import ffmpeg from 'fluent-ffmpeg';
import ffmpegStatic from 'ffmpeg-static';
import cors from 'cors';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

ffmpeg.setFfmpegPath(ffmpegStatic);

const app = express();
app.use(cors());
app.use('/output', express.static(path.join(__dirname, 'output')));
const fsp = fs.promises;

const upload = multer({ dest: 'uploads/' });

// Store job progress
const jobs = new Map();
const JOB_TTL_MS = 15 * 60 * 1000;
const JOB_SWEEP_INTERVAL_MS = 60 * 1000;
const FRAME_SCAN_INTERVAL_MS = 500;
const STALE_DISK_ARTIFACT_MS = 30 * 60 * 1000;

const uploadsDir = path.join(__dirname, 'uploads');
const outputRootDir = path.join(__dirname, 'output');

function toFrameUrls(jobId, files) {
  return files.map((f) => `http://localhost:3001/output/${jobId}/${f}`);
}

async function listWebpFiles(outputDir) {
  try {
    const files = await fsp.readdir(outputDir);
    return files.filter((f) => f.endsWith('.webp')).sort();
  } catch {
    return [];
  }
}

/** Expected WebP count for fps filter over [start,end]; FFmpeg % is unreliable for image sequences. */
function expectedFrameCount(clipDurationSec, fps) {
  const d = Number(clipDurationSec);
  const f = Number(fps);
  if (!(d > 0) || !(f > 0) || !Number.isFinite(d) || !Number.isFinite(f)) return 1;
  return Math.max(1, Math.ceil(d * f - 1e-9));
}

function percentFromFramesDone(done, expected) {
  if (!(expected > 0)) return 0;
  return Math.min(99, Math.round((done / expected) * 100));
}

async function cleanupInputVideo(videoPath) {
  try {
    await fsp.unlink(videoPath);
  } catch {
    // Ignore cleanup errors for temp upload files.
  }
}

async function cleanupOutputDir(outputDir, label = '') {
  if (!outputDir) return;
  try {
    await fsp.rm(outputDir, { recursive: true, force: true });
  } catch (error) {
    console.warn(`${label} failed to cleanup output dir`, error);
  }
}

app.post('/extract', upload.single('video'), async (req, res) => {
  const { fps, start, end } = req.body;
  const videoPath = req.file?.path;
  const startTs = Date.now();

  if (!videoPath) {
    res.status(400).json({ success: false, error: 'No video uploaded' });
    return;
  }

  const jobId = Date.now().toString();
  const outputDir = path.join(__dirname, 'output', jobId);
  const duration = parseFloat(end) - parseFloat(start);
  const fpsNum = parseFloat(fps);
  const expectedFrames = expectedFrameCount(duration, fpsNum);

  try {
    await fsp.mkdir(outputDir, { recursive: true });
  } catch (error) {
    await cleanupInputVideo(videoPath);
    res.status(500).json({ success: false, error: 'Failed to prepare output directory' });
    return;
  }

  jobs.set(jobId, {
    percent: 0,
    done: false,
    error: null,
    cancelRequested: false,
    frames: [],
    framesProcessed: 0,
    totalFrames: 0,
    expectedFrames,
    outputDir,
    videoPath,
    ffmpegCommand: null,
    frameScanIntervalId: null,
    createdAt: startTs,
    updatedAt: startTs,
    startedAt: startTs
  });

  // Send back jobId immediately so frontend can listen to SSE
  res.json({ success: true, jobId });

  const frameScanInterval = setInterval(async () => {
    const job = jobs.get(jobId);
    if (!job || job.done) return;

    const files = await listWebpFiles(outputDir);
    const expected = job.expectedFrames ?? expectedFrames;
    const fromDisk = percentFromFramesDone(files.length, expected);
    const nextPercent = Math.max(job.percent ?? 0, fromDisk);

    if (files.length !== job.frames.length) {
      const urls = toFrameUrls(jobId, files);
      jobs.set(jobId, {
        ...job,
        frames: urls,
        totalFrames: urls.length,
        percent: nextPercent,
        updatedAt: Date.now()
      });
    } else if (nextPercent > (job.percent ?? 0)) {
      jobs.set(jobId, {
        ...job,
        percent: nextPercent,
        updatedAt: Date.now()
      });
    }
  }, FRAME_SCAN_INTERVAL_MS);
  jobs.set(jobId, { ...(jobs.get(jobId) ?? {}), frameScanIntervalId: frameScanInterval });

  const command = ffmpeg(videoPath)
    .setStartTime(parseFloat(start))
    .setDuration(parseFloat(duration))
    .outputOptions([
      `-vf fps=${fps}`,
      `-vcodec libwebp`,
      `-lossless 0`,
      `-compression_level 2`,
      `-q:v 75`
    ])
    .output(path.join(outputDir, 'frame-%04d.webp'))
    .on('progress', (progress) => {
      const job = jobs.get(jobId);
      if (!job || job.done) return;

      const reportedFrames = Number(progress.frames);
      const framesProcessed = Number.isFinite(reportedFrames)
        ? reportedFrames
        : (job.framesProcessed ?? 0);
      const expected = job.expectedFrames ?? expectedFrames;
      const fromFfmpegFrames = percentFromFramesDone(framesProcessed, expected);
      const nextPercent = Math.max(job.percent ?? 0, fromFfmpegFrames);

      jobs.set(jobId, {
        ...job,
        percent: nextPercent,
        framesProcessed,
        updatedAt: Date.now()
      });
    })
    .on('end', async () => {
      clearInterval(frameScanInterval);
      await cleanupInputVideo(videoPath);

      const files = await listWebpFiles(outputDir);
      const urls = toFrameUrls(jobId, files);
      const finishedAt = Date.now();
      const job = jobs.get(jobId) ?? {};
      const durationMs = job.startedAt ? finishedAt - job.startedAt : undefined;

      jobs.set(jobId, {
        ...job,
        percent: 100,
        done: true,
        frames: urls,
        totalFrames: urls.length,
        updatedAt: finishedAt,
        finishedAt,
        durationMs
      });

      console.log(`[extract:${jobId}] finished ${urls.length} frames in ${durationMs ?? 0}ms`);
    })
    .on('error', async (err) => {
      clearInterval(frameScanInterval);
      await cleanupInputVideo(videoPath);
      const job = jobs.get(jobId) ?? {};
      if (job.cancelRequested) {
        return;
      }
      console.error('FFmpeg error:', err);
      const finishedAt = Date.now();
      jobs.set(jobId, {
        ...job,
        error: 'FFmpeg failed',
        done: true,
        updatedAt: finishedAt,
        finishedAt
      });
    })
    .run();
  jobs.set(jobId, { ...(jobs.get(jobId) ?? {}), ffmpegCommand: command });
});

app.post('/cancel/:jobId', async (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    res.status(404).json({ success: false, error: 'Job not found' });
    return;
  }

  if (job.done) {
    res.json({ success: true, alreadyDone: true });
    return;
  }

  if (job.frameScanIntervalId) {
    clearInterval(job.frameScanIntervalId);
  }

  if (job.ffmpegCommand && typeof job.ffmpegCommand.kill === 'function') {
    try {
      job.ffmpegCommand.kill('SIGKILL');
    } catch (error) {
      console.warn(`[extract:${jobId}] failed to kill ffmpeg process`, error);
    }
  }

  await cleanupInputVideo(job.videoPath);
  if (job.outputDir) {
    await cleanupOutputDir(job.outputDir, `[extract:${jobId}]`);
  }

  const finishedAt = Date.now();
  jobs.set(jobId, {
    ...job,
    cancelRequested: true,
    done: true,
    error: 'Extraction cancelled by user',
    frames: [],
    totalFrames: 0,
    updatedAt: finishedAt,
    finishedAt
  });

  res.json({ success: true });
});

app.post('/cleanup/:jobId', async (req, res) => {
  const { jobId } = req.params;
  const job = jobs.get(jobId);

  if (!job) {
    // If already swept from memory, treat cleanup as successful/no-op.
    res.json({ success: true, alreadyCleaned: true });
    return;
  }

  if (!job.done) {
    res.status(409).json({ success: false, error: 'Cannot cleanup a running job' });
    return;
  }

  await cleanupOutputDir(job.outputDir, `[extract:${jobId}]`);
  jobs.delete(jobId);
  res.json({ success: true });
});

// SSE endpoint for progress
app.get('/progress/:jobId', (req, res) => {
  const { jobId } = req.params;
  let lastSentFrameCount = 0;

  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const intervalId = setInterval(() => {
    const job = jobs.get(jobId);

    if (job) {
      const payload = {
        percent: job.percent ?? 0,
        done: job.done,
        framesProcessed: job.framesProcessed ?? 0,
        totalFrames: job.totalFrames ?? 0,
        expectedFrames: job.expectedFrames ?? 0
      };

      if (job.error) {
        payload.error = job.error;
      }

      if (Array.isArray(job.frames) && job.frames.length > lastSentFrameCount) {
        payload.newFrames = job.frames.slice(lastSentFrameCount);
        lastSentFrameCount = job.frames.length;
      }

      if (job.done && typeof job.durationMs === 'number') {
        payload.durationMs = job.durationMs;
      }

      res.write(`data: ${JSON.stringify(payload)}\n\n`);

      if (job.done) {
        clearInterval(intervalId);
        res.end();
      }
    } else {
      res.write(`data: ${JSON.stringify({ error: 'Job not found', done: true })}\n\n`);
      clearInterval(intervalId);
      res.end();
    }
  }, 250);

  req.on('close', () => {
    clearInterval(intervalId);
  });
});

setInterval(async () => {
  const now = Date.now();
  for (const [jobId, job] of jobs.entries()) {
    if (!job.done) continue;
    const referenceTs = job.finishedAt ?? job.updatedAt ?? job.createdAt ?? now;
    if (now - referenceTs < JOB_TTL_MS) continue;

    jobs.delete(jobId);
    await cleanupOutputDir(job.outputDir, `[extract:${jobId}]`);
  }
}, JOB_SWEEP_INTERVAL_MS);

setInterval(async () => {
  const now = Date.now();
  const activeOutputDirs = new Set();
  const activeUploadFiles = new Set();

  for (const job of jobs.values()) {
    if (!job.done) {
      if (job.outputDir) activeOutputDirs.add(job.outputDir);
      if (job.videoPath) activeUploadFiles.add(path.resolve(job.videoPath));
    }
  }

  try {
    const uploadEntries = await fsp.readdir(uploadsDir, { withFileTypes: true });
    for (const entry of uploadEntries) {
      if (!entry.isFile()) continue;
      const filePath = path.join(uploadsDir, entry.name);
      if (activeUploadFiles.has(path.resolve(filePath))) continue;
      try {
        const stats = await fsp.stat(filePath);
        if (now - stats.mtimeMs >= STALE_DISK_ARTIFACT_MS) {
          await fsp.unlink(filePath);
        }
      } catch {
        // Ignore race conditions from concurrent deletion.
      }
    }
  } catch {
    // uploads dir may not exist yet; ignore.
  }

  try {
    const outputEntries = await fsp.readdir(outputRootDir, { withFileTypes: true });
    for (const entry of outputEntries) {
      if (!entry.isDirectory()) continue;
      const dirPath = path.join(outputRootDir, entry.name);
      if (activeOutputDirs.has(dirPath)) continue;
      try {
        const stats = await fsp.stat(dirPath);
        if (now - stats.mtimeMs >= STALE_DISK_ARTIFACT_MS) {
          await fsp.rm(dirPath, { recursive: true, force: true });
        }
      } catch {
        // Ignore race conditions from concurrent deletion.
      }
    }
  } catch {
    // output dir may not exist yet; ignore.
  }
}, JOB_SWEEP_INTERVAL_MS);

app.listen(3001, () => console.log('Node backend running on http://localhost:3001'));
