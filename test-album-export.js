'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { execFileSync } = require('node:child_process');
const express = require('express');
const sharp = require('sharp');
const ejs = require('ejs');
const vm = require('node:vm');
const { t } = require('./i18n');
const { requireAuth, loadFamily } = require('./mw');
const db = require('./db');

test('11 memories, 32 photos and 7 clips survive PDF, streamed ZIP and MP4 export', { timeout: 300000 }, async ctx => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'legado-export-'));
  const old = db.query;
  const previous = { ...process.env };
  process.env.UPLOAD_DIR = dir;
  process.env.APP_URL = 'https://example.invalid';
  ctx.after(() => {
    db.query = old;
    for (const k of ['UPLOAD_DIR','APP_URL']) {
      if (previous[k] == null) delete process.env[k]; else process.env[k] = previous[k];
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const bin = process.env.FFMPEG_PATH || require('ffmpeg-static');
  const run = args => execFileSync(bin, ['-v','error','-nostdin','-y', ...args], { cwd: dir });
  const clips = [[1,0],[8,0],[9,0],[0,1],[0,1],[5,0],[6,1],[1,2],[0,2],[1,0],[1,0]];
  const photos = [], videos = [], memories = [];
  const full = process.env.LEGADO_STRESS === '1';
  const sec = full ? 15 : 4;
  for (const [i, [n, v]] of clips.entries()) {
    const id = i + 1;
    const m = { id, family_id: 2, title: 'Recuerdo familiar ' + id, story: 'Historia de prueba ' + id, memory_date:'2026-12-24' };
    memories.push(m);
    for (let k = 0; k < n; k++) {
      const j = photos.length;
      const file = 'foto-' + j + '.view.jpg';
      const width = j % 2 ? 480 : 800, height = j % 2 ? 800 : 480;
      await sharp({create:{ width, height, channels:3, background: { r: (j*41)%255, g: 80+j*3, b: 230-j*5 } }})
        .jpeg().toFile(path.join(dir, file));
      const photo_path = '/uploads/' + file;
      photos.push({ memory_id:id, photo_path });
      if (!k) m.photo_path = photo_path;
    }
    for (let k = 0; k < v; k++) {
      const j = videos.length;
      const file = 'video-' + j + '.view.mp4';
      run(['-f','lavfi','-i','testsrc2=size=' + (full ? '1280x720' : j % 2 ? '240x320' : '320x240') + ':rate=25:duration=' + sec,
        ...(j === 1 ? [] : ['-f','lavfi','-i','sine=frequency=' + (400 + j*100) + ':duration=' + sec]),
        '-threads','2','-c:v','libx264','-preset','ultrafast','-crf',full ? '14' : '25','-pix_fmt','yuv420p','-c:a','aac', file]);
      const video_path = '/uploads/' + file;
      videos.push({ memory_id:id, video_path });
      if (!k) m.video_path = video_path;
    }
  }
  const album = { id:17, family_id:2, title:'Navidad', narrative:'Álbum familiar de prueba', created_at:'2026-12-25',
    theme:'christmas', memory_ids:memories.map(m => m.id) };
  db.query = async (sql,p) => {
    if (sql.includes('FROM families')) return {rows:[{id:Number(p[0]),name:'Familia'}]};
    if (sql.includes('FROM memberships')) return {rows:p[0] === 2 ? [{ role:'reader' }] : []};
    if (sql.includes('FROM albums')) return {rows:p[0] === '17' && p[1] === 2 ? [album] : []};
    if (sql.includes('FROM persons')) return {rows:[]};
    assert.equal(p[1], 2);
    if (sql.includes('FROM memory_photos')) return {rows:photos};
    if (sql.includes('FROM memory_videos')) return {rows:videos};
    if (sql.includes('FROM memories')) return {rows:memories.map(m=>({...m}))};
    throw new Error('Unexpected SQL');
  };
  const app = express();
  app.use((req,res,next) => {
    req.session = {user:{id:Number(req.get('x-user') || 1)}};
    req.lang='es'; req.t=(key,v)=>t('es',key,v);
    next();
  });
  app.use('/families/:fid/workshop', requireAuth, loadFamily, require('./routes-workshop'));
  const server = await new Promise(resolve => { const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
  ctx.after(()=>server.close());
  const url = 'http://127.0.0.1:' + server.address().port + '/families/2/workshop/17/';
  for (const lang of ['es','en']) {
    const file=path.resolve('view-album-show.ejs');
    const html=ejs.render(fs.readFileSync(file,'utf8'),{ lang, t:k=>t(lang,k), family:{id:2}, album, membership:{role:'reader'},
      items:memories.map(memory=>({kind:'memory',memory})),memCount:11,canWrite:false,fmtDate:String,fmtMemDate:String },{filename:file});
    assert.match(html,/data-endpoint="\/families\/2\/workshop\/17\/movie"/);
    new vm.Script(html.match(/<script>([\s\S]*?)<\/script>/)[1]);
  }
  async function download(route,name) {
    const res=await fetch(url+route);
    assert.equal(res.status,200);
    const bytes=Buffer.from(await res.arrayBuffer());
    assert.equal(bytes.length,Number(res.headers.get('content-length')));
    fs.writeFileSync(path.join(dir,name),bytes);
    return bytes;
  }
  const pdf=(await download('download','album.pdf')).toString('latin1');
  assert.equal((pdf.match(/\/Subtype \/Image\b/g)||[]).length,39);
  assert.equal((pdf.match(/\/Subtype \/Link\b/g)||[]).length,7);
  const start=Date.now();
  const zip=await download('download-html','album.zip');
  assert.equal(zip.readUInt32LE(zip.length-22),0x06054b50);
  assert.equal(zip.readUInt16LE(zip.length-12),41);
  const html=zip.subarray(0,zip.indexOf('</html>')).toString();
  assert.equal((html.match(/src="medios\/foto-/g)||[]).length,32);
  assert.equal((html.match(/src="medios\/video-/g)||[]).length,7);
  console.log('ZIP bytes, ms',zip.length,Date.now()-start);
  const single=await fetch(url+'download-html?single=1');
  assert.equal(single.status,200);
  assert.match(single.headers.get('content-type'),/^text\/html/);
  // Inspect the stream incrementally, without building a second copy of a large album.
  let received=0, tail='', count=0, pics=0, movies=0;
  for await (const data of single.body) {
    received+=data.length;
    const part=tail+Buffer.from(data).toString('latin1');
    assert(!part.includes('src="medios/'));
    const hits=token=>part.split(token).length-tail.split(token).length;
    count+=hits('<article id=');
    pics+=hits('src="data:image/jpeg;base64,');
    movies+=hits('src="data:video/mp4;base64,');
    tail=part.slice(-64);
  }
  assert.equal(received,Number(single.headers.get('content-length')));
  assert.deepEqual([count,pics,movies],[28,32,7]);
  assert(tail.includes('</html>'));
  console.log('Standalone HTML bytes, pages, photos, videos',received,count,pics,movies);
  assert.equal((await fetch(url+'movie',{method:'POST'})).status,403);
  const post={method:'POST',headers:{'X-Legado-Export':'movie'}};
  const job=await (await fetch(url+'movie',post)).json();
  assert.equal(job.total,39);
  const route='movie/'+job.id;
  assert.equal((await fetch(url+route,{headers:{'x-user':'2'}})).status,404);
  assert.equal((await fetch(url+route+'/download')).status,409);
  assert.equal((await (await fetch(url+'movie',post)).json()).id,job.id);
  let progress=job;
  while (progress.state==='working') {
    await new Promise(resolve=>setTimeout(resolve,300));
    progress=await (await fetch(url+route)).json();
  }
  assert.equal(progress.state,'ready');
  assert.equal(progress.done,39);
  assert.equal((await fetch(url+route+'/download',{headers:{'x-user':'2'}})).status,404);
  const movie=await download(route+'/download','album.mp4');
  assert.equal(movie.toString('ascii',4,8),'ftyp');
  const result=execFileSync(bin,['-v','error','-xerror','-i','album.mp4','-map','0:v:0','-map','0:a:0',
    '-threads','2','-progress','pipe:1','-f','null','-'], {cwd:dir,encoding:'utf8'});
  const frames=Number([...result.matchAll(/^frame=(\d+)/gm)].pop()[1]);
  const seconds = Number([...result.matchAll(/^out_time_us=(\d+)/gm)].pop()[1]) / 1000000;
  console.log('MP4 frames and seconds',frames,seconds);
  assert.ok(Math.abs(seconds - (32*3+7*sec)) < 0.15, 'Movie timing does not match the source');
  assert.equal(frames,(32*3+7*sec)*25);
  if (process.env.LEGADO_TEST_OUTPUT) {
    for (const name of ['album.pdf','album.zip','album.mp4']) {
      fs.copyFileSync(path.join(dir,name),path.join(process.env.LEGADO_TEST_OUTPUT,name));
    }
  }
});
