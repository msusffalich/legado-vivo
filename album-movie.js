'use strict';
const fs = require('node:fs/promises');
const os = require('node:os');
const path = require('node:path');
const { randomUUID } = require('node:crypto');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const { visuals, localFile } = require('./album-media');
const execute = promisify(execFile);
const jobs = new Map();
const ttl = 60 * 60 * 1000;

async function ffmpeg(dir, args) {
  const bin = process.env.FFMPEG_PATH || require('ffmpeg-static');
  return execute(bin, ['-nostdin', '-hide_banner', '-nostats', '-y', '-filter_threads', '1', ...args],
    { cwd: dir, timeout: 15 * 60 * 1000, maxBuffer: 512 * 1024, killSignal: 'SIGKILL' });
}

async function render(job, assets) {
  const dir = job.dir = await fs.mkdtemp(path.join(os.tmpdir(), 'legado-movie-'));
  const names = [];
  // Normalize one clip at a time. Every segment has identical A/V parameters,
  // including a silent track on photos and clips recorded without audio.
  for (const asset of assets) {
    const file = await localFile(asset.value);
    if (!file) throw new Error('Missing source');
    const photo = asset.kind === 'photo';
    const input = ['-protocol_whitelist', 'file', '-threads', '2', '-i', file];
    let audio = false;
    let seconds = 3;
    if (!photo) {
      const info = await ffmpeg(dir, [...input, '-t', '0', '-f', 'null', '-']);
      // An unbounded silent input + -shortest can run ahead of the video encoder.
      // Bound each segment explicitly to the source presentation time.
      const duration = info.stderr.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/);
      if (!duration) throw new Error('Unknown clip duration');
      seconds = Number(duration[1]) * 3600 + Number(duration[2]) * 60 + Number(duration[3]);
      if (!Number.isFinite(seconds) || seconds <= 0) throw new Error('Invalid clip duration');
      audio = /Stream #0:\d+.*Audio:/.test(info.stderr);
    }
    const name = 'clip-' + names.length + '.mov';
    await ffmpeg(dir, ['-v', 'error', '-xerror',
      ...(photo ? ['-loop', '1', '-framerate', '25'] : []), ...input,
      ...(audio ? [] : ['-f','lavfi','-i','anullsrc=r=48000:cl=stereo']),
      '-map','0:v:0','-map', audio ? '0:a:0' : '1:a:0',
      '-vf','fps=25,scale=1280:720:force_original_aspect_ratio=decrease:force_divisible_by=2,pad=1280:720:(ow-iw)/2:(oh-ih)/2,setsar=1',
      '-c:v','libx264','-preset','veryfast','-pix_fmt','yuv420p','-crf','21','-threads','2',
      '-c:a','pcm_s16le','-ar','48000','-ac','2',
      ...(audio ? ['-af','apad'] : []), '-t', String(seconds),
      '-map_metadata','-1', '-video_track_timescale','12800', name]);
    names.push(name);
    job.done++;
  }
  // Use PCM while editing, then encode AAC once to avoid overlapping encoder delay at joins.
  // Only generated names, never user-supplied paths, go in the concat manifest.
  await fs.writeFile(path.join(dir,'list.txt'), names.map(n => 'file ' + n + '\n').join(''));
  await ffmpeg(dir, ['-v','error','-xerror','-f','concat','-safe','1','-i','list.txt',
    '-c:v','copy','-c:a','aac','-b:a','160k','-af','aresample=async=1:first_pts=0','-movflags','+faststart','movie.mp4']);
  const output = path.join(dir,'movie.mp4');
  if (!(await fs.stat(output)).size) throw new Error('Empty movie');
  for (const name of names) await fs.unlink(path.join(dir,name));
  job.file = output;
}

async function discard(job) {
  if (job.dir) await fs.rm(job.dir, { recursive: true, force: true }).catch(() => console.warn('[movie] cleanup failed'));
}

function startMovie(owner, assets, filename) {
  const signature = JSON.stringify(assets);
  for (const j of jobs.values()) {
    if (j.owner === owner && j.signature === signature && j.state !== 'failed') return j;
  }
  // One encoder per instance. Avoid unbounded concurrent CPU, disk or queue use.
  if ([...jobs.values()].some(j => j.state === 'working') || jobs.size >= 10) return null;
  const job = { id: randomUUID(), owner, signature, filename, state: 'working', done: 0, total: assets.length };
  jobs.set(job.id, job);
  render(job, assets).then(() => { job.state = 'ready'; }, async err => {
    console.error('[movie] failed at item', job.done + 1, err.code || 'invalid media');
    job.state = 'failed';
    await discard(job);
  }).finally(() => {
    setTimeout(() => {
      jobs.delete(job.id);
      void discard(job);
    }, job.state === 'failed' ? 60000 : ttl).unref();
  });
  return job;
}

function movieRoutes(router, loadAlbum) {
  const owner = req => JSON.stringify([req.family.id, req.params.aid, req.session.user.id]);
  const list = (req, items) => items.flatMap(it =>
    it.kind === 'memory' && String(it.memory.family_id) === String(req.family.id) ? visuals(it.memory) : []);
  const status = (res, job) => res.set('Cache-Control', 'private, no-store').json({
    id: job.id, state: job.state, done: job.done, total: job.total
  });
  router.post('/:aid/movie', async (req, res, next) => {
    try {
      if (req.get('X-Legado-Export') !== 'movie') return res.sendStatus(403);
      const data = await loadAlbum(req);
      if (!data) return res.sendStatus(404);
      const assets = list(req, data.items);
      if (!assets.length) return res.sendStatus(422);
      const job = startMovie(owner(req), assets, data.fname + '.mp4');
      if (!job) return res.sendStatus(429);
      status(res, job);
    } catch (err) { next(err); }
  });
  router.get('/:aid/movie/:id', (req, res) => {
    const job = jobs.get(req.params.id);
    if (!job || job.owner !== owner(req)) return res.sendStatus(404);
    status(res, job);
  });
  router.get('/:aid/movie/:id/download', async (req, res, next) => {
    try {
      const job = jobs.get(req.params.id);
      if (!job || job.owner !== owner(req)) return res.sendStatus(404);
      if (job.state !== 'ready') return res.sendStatus(409);
      const data = await loadAlbum(req);
      if (!data || JSON.stringify(list(req, data.items)) !== job.signature) return res.sendStatus(410);
      res.set('Cache-Control','private, no-store');
      res.download(job.file, job.filename);
    } catch (err) { next(err); }
  });
}

function museMovie(fid,uid,aid,data,jobId) {
  const owner=JSON.stringify([fid,String(aid),uid]);
  const assets=data.items.flatMap(it=>it.kind==='memory' && it.memory.family_id===fid?visuals(it.memory):[]);
  if (!assets.length) return null;
  const job=jobId?jobs.get(jobId):startMovie(owner,assets,data.fname+'.mp4');
  if (!job || job.owner!==owner || job.signature!==JSON.stringify(assets)) return null;
  return {id:job.id,state:job.state,done:job.done,total:job.total};
}
module.exports = { movieRoutes,museMovie };
