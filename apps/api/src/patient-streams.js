'use strict';

const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { MEDIA_SECRET, signMedia } = require('./auth');

const FRAME_W = 1280;
const FRAME_H = 720;
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));

function createPatientStreamSupervisor(db) {
  const bundledFfmpeg = path.resolve(__dirname, '../../../infra/bin/ffmpeg.exe');
  const ffmpeg = process.env.FFMPEG_PATH || (fs.existsSync(bundledFfmpeg) ? bundledFfmpeg : 'ffmpeg');
  const mediaApi = (process.env.MEDIAMTX_API_URL || 'http://127.0.0.1:9997').replace(/\/$/, '');
  const mediaRtsp = (process.env.MEDIAMTX_RTSP_URL || 'rtsp://127.0.0.1:8554').replace(/\/$/, '');
  const publishers = new Map();
  let timer = null;
  let syncing = false;

  const stop = (stream) => {
    const publisher = publishers.get(stream);
    if (!publisher) return;
    publishers.delete(stream);
    publisher.process.kill();
  };

  const getOnlineStreams = async () => {
    try {
      const response = await fetch(`${mediaApi}/v3/paths/list`);
      if (!response.ok) return new Set();
      const data = await response.json();
      return new Set((data.items || []).filter((item) => item.ready).map((item) => item.name));
    } catch {
      return new Set();
    }
  };

  const cropArgs = (bbox) => {
    const x = clamp(Math.floor(bbox.x * FRAME_W), 0, FRAME_W - 2);
    const y = clamp(Math.floor(bbox.y * FRAME_H), 0, FRAME_H - 2);
    const w = clamp(Math.floor(bbox.w * FRAME_W), 2, FRAME_W - x);
    const h = clamp(Math.floor(bbox.h * FRAME_H), 2, FRAME_H - y);
    return `crop=${w}:${h}:${x}:${y},scale=640:360`;
  };

  const start = (entry) => {
    const source = `${entry.camera_id}_blurred`;
    const token = signMedia(source, 'patient-crop-service', 'worker');
    const inputUrl = `${mediaRtsp}/${source}?token=${encodeURIComponent(token)}`;
    const outputUrl = mediaRtsp.replace(/^rtsp:\/\//, `rtsp://publish:${MEDIA_SECRET}@`) + `/${entry.stream}`;
    const child = spawn(ffmpeg, [
      '-nostdin', '-hide_banner', '-loglevel', 'error', '-rtsp_transport', 'tcp', '-i', inputUrl,
      '-an', '-vf', cropArgs(entry), '-c:v', 'libx264', '-preset', 'ultrafast', '-tune', 'zerolatency',
      '-g', '50', '-pix_fmt', 'yuv420p', '-f', 'rtsp', '-rtsp_transport', 'tcp', outputUrl,
    ], { windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] });

    const record = { process: child, signature: entry.signature };
    publishers.set(entry.stream, record);
    child.stderr.on('data', (chunk) => {
      const message = String(chunk).trim();
      if (message) console.error(`[api] ${entry.stream} publisher: ${message.slice(0, 240)}`);
    });
    child.on('error', (error) => {
      console.error(`[api] could not start ${entry.stream} publisher: ${error.message}`);
      if (publishers.get(entry.stream) === record) publishers.delete(entry.stream);
    });
    child.on('exit', () => {
      if (publishers.get(entry.stream) === record) publishers.delete(entry.stream);
    });
    console.log(`[api] started approved crop stream ${entry.stream}`);
  };

  const sync = async () => {
    if (syncing) return;
    syncing = true;
    try {
      const rows = db.prepare(`
        SELECT p.id, p.camera_id, b.x, b.y, b.w, b.h
        FROM patient_access pa JOIN patients p ON p.id=pa.patient_id
        JOIN bboxes b ON b.id=pa.bbox_id
        WHERE pa.status='active' AND p.status='active'
      `).all();
      const wanted = new Map(rows.filter((r) => /^[A-Za-z0-9_]+$/.test(r.camera_id)).map((r) => {
        const stream = `patient_${r.id}`;
        const signature = [r.camera_id, r.x, r.y, r.w, r.h].join(':');
        return [stream, { stream, camera_id: r.camera_id, x: r.x, y: r.y, w: r.w, h: r.h, signature }];
      }));

      for (const stream of publishers.keys()) if (!wanted.has(stream)) stop(stream);
      for (const [stream, entry] of wanted) {
        const existing = publishers.get(stream);
        if (existing?.signature === entry.signature) continue;
        if (existing) stop(stream);
        const online = await getOnlineStreams();
        // A separately managed vision worker may already be publishing this path.
        if (!online.has(stream)) start(entry);
      }
    } catch (error) {
      console.error(`[api] patient video sync failed: ${error.message}`);
    } finally {
      syncing = false;
    }
  };

  return {
    start() {
      if (timer) return;
      sync();
      timer = setInterval(sync, 3000);
      timer.unref?.();
    },
    stop() {
      if (timer) clearInterval(timer);
      timer = null;
      for (const stream of publishers.keys()) stop(stream);
    },
  };
}

module.exports = { createPatientStreamSupervisor };
