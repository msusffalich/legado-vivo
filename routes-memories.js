'use strict';
const express = require('express');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const db = require('./db');
const { loadFamily, canWrite } = require('./mw');
const { ensureVideoThumb, deleteVideoThumb } = require('./video-thumb');
const { normalizeMedia, normalizeUploads, mediaErrorMessage } = require('./media-normalize');
const { extractDocText } = require('./doc-extract');
const { buildSidecar, sidecarBaseName } = require('./sidecar');
const { aiEnabled, generateMemoryComment } = require('./ai');
const { isSupportedVideoUrl, downloadVideoUrl, isSupportedImageUrl, downloadImageUrl, downloadInstagramImage } = require('./media-download');

const router = express.Router({ mergeParams: true });

const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');

const storage = multer.diskStorage({
  destination: (req, file, cb) => cb(null, UPLOAD_DIR),
  filename: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase() || '.bin';
    cb(null, Date.now() + '-' + Math.random().toString(36).slice(2, 8) + ext);
  },
});
const VIDEO_MAX_MB = 200; // límite para video
const MEDIA_MAX_MB = 100; // límite para foto y audio
// Formatos aceptados por extensión (además del MIME que reporta el navegador,
// que a veces viene vacío o genérico según el dispositivo).
const IMAGE_EXT = new Set(['jpg', 'jpeg', 'png', 'gif', 'webp', 'bmp', 'tif', 'tiff',
  'heic', 'heif', 'hif', 'avif', 'svg', 'ico', 'dng', 'cr2', 'cr3', 'crw', 'raf', 'raw', 'nrw', 'nef', 'arw', 'rw2', 'orf', 'pef', 'srw', 'psd']);
const VIDEO_EXT = new Set(['mp4', 'm4v', 'mov', 'avi', 'mkv', 'webm', 'wmv', 'flv',
  '3gp', '3g2', 'mts', 'm2ts', 'ts', 'mpg', 'mpeg', 'ogv']);
const AUDIO_EXT = new Set(['mp3', 'wav', 'm4a', 'aac', 'ogg', 'oga', 'flac', 'wma',
  'opus', 'aiff', 'aif', 'amr', '3ga']);
const MEDIA_EXT = new Set([...IMAGE_EXT, ...VIDEO_EXT, ...AUDIO_EXT]);
// Documentos adjuntos con narrativa extraída (PDF, Word, texto plano).
const DOC_EXT = new Set(['pdf', 'docx', 'txt', 'md', 'markdown']);
const DOC_MAX_MB = 25; // límite para documentos (PDF, Word, texto)
const upload = multer({
  storage,
  limits: { fileSize: VIDEO_MAX_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const mimeOk = /^(image|audio|video)\//.test(file.mimetype || '');
    const ext = path.extname(file.originalname || '').toLowerCase().replace(/^\./, '');
    if (file.fieldname === 'photo' && !(/^(image|video)\//.test(file.mimetype || '') || IMAGE_EXT.has(ext) || VIDEO_EXT.has(ext))) return cb(new Error('badtype'), false);
    if (file.fieldname === 'video' && !(/^video\//.test(file.mimetype || '') || VIDEO_EXT.has(ext))) return cb(new Error('badtype'), false);
    const ok = mimeOk || MEDIA_EXT.has(ext) || DOC_EXT.has(ext);
    cb(ok ? null : new Error('badtype'), ok);
  },
});
const PHOTO_MAX_COUNT = 10; // fotos por recuerdo en la galería
const fields = upload.fields([
  { name: 'photo', maxCount: PHOTO_MAX_COUNT },
  { name: 'audio', maxCount: 1 },
  { name: 'video', maxCount: PHOTO_MAX_COUNT },
  { name: 'document', maxCount: 1 },
]);

function isXhr(req) {
  return req.get('x-requested-with') === 'XMLHttpRequest' ||
    String(req.get('accept') || '').includes('application/json');
}

function cleanupUploads(files) {
  if (!files) return;
  for (const arr of Object.values(files)) {
    for (const f of arr || []) {
      if(f.sourceFilename)try { fs.unlinkSync(path.join(UPLOAD_DIR, f.sourceFilename)); } catch (_) {}
      try { fs.unlinkSync(path.join(UPLOAD_DIR, f.filename)); } catch (e) { /* noop */ }
      try { fs.unlinkSync(path.join(UPLOAD_DIR, f.filename + '.thumb.jpg')); } catch (e) { /* noop */ }
    }
  }
}

// Procesa el documento adjunto: extrae su texto como narrativa del recuerdo.
// Devuelve { docPath, docName, docText } o null si no se subió documento.
async function processDocumentUpload(req) {
  const f = req.files && req.files.document && req.files.document[0];
  if (!f) return null;
  const abs = path.join(UPLOAD_DIR, f.filename);
  const r = await extractDocText(abs, f.originalname || f.filename);
  if (!r.ok) {
    const error = new Error('Document text extraction failed');
    error.code = 'DOC_EXTRACTION_FAILED';
    throw error;
  }
  return {
    docPath: '/uploads/' + f.filename,
    docName: f.originalname || f.filename,
    docText: r.ok ? (r.text || '') : '',
  };
}

// Genera el comentario opcional de la IA (solo si la casilla está marcada
// y hay clave de OpenAI). Devuelve el texto o ''.
async function maybeAiComment(req, info) {
  if (req.body.ai_comment_gen !== '1' || !aiEnabled()) return '';
  try {
    const c = await generateMemoryComment(info, req.lang || 'es');
    return c || '';
  } catch (e) {
    console.error('[ai-comment]', e.message);
    return '';
  }
}

// Borra el archivo de un documento reemplazado o eliminado.
function deleteDocFile(docPath) {
  if (!docPath) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(docPath))); } catch (e) { /* noop */ }
}

// Revisa que las fotos y el audio no pasen de MEDIA_MAX_MB (el video ya está
// limitado a VIDEO_MAX_MB por multer) y que el documento no pase de DOC_MAX_MB.
function checkMediaSizes(req) {
  // The shared picker submits both kinds under photo; split before saving.
  const files = req.files || {};
  const mixed = files.photo || [];
  const videos = mixed.filter(f => /^video\//.test(f.mimetype || '') || VIDEO_EXT.has(path.extname(f.originalname).slice(1).toLowerCase()));
  if (videos.length) {
    files.photo = mixed.filter(f => !videos.includes(f));
    if (!files.photo.length) delete files.photo;
    files.video = (files.video || []).concat(videos);
  }
  if ((files.photo || []).length + (files.video || []).length > PHOTO_MAX_COUNT) return Object.assign(new Error('Media limit'), { code: 'PHOTO_LIMIT' });
  for (const name of ['audio']) {
    const f = req.files && req.files[name] && req.files[name][0];
    if (f && f.size > MEDIA_MAX_MB * 1024 * 1024) return new Error('toobig:' + name);
  }
  for (const f of (req.files && req.files.photo) || []) {
    if (f.size > MEDIA_MAX_MB * 1024 * 1024) return new Error('toobig:photo');
  }
  const d = req.files && req.files.document && req.files.document[0];
  if (d && d.size > DOC_MAX_MB * 1024 * 1024) return new Error('toobig:document');
  return null;
}

// Guarda las fotos subidas en la galería del recuerdo. Devuelve la lista de
// rutas en orden. Si append=false, reemplaza la galería existente.
async function saveMemoryPhotos(mid, files, append = true, conn = db) {
  const list = [];
  if (!append) await conn.query('DELETE FROM memory_photos WHERE memory_id=$1', [mid]);
  const { rows: cur } = await conn.query('SELECT COALESCE(MAX(sort_order), -1) AS m FROM memory_photos WHERE memory_id=$1', [mid]);
  let order = (cur[0] && cur[0].m + 1) || 0;
  for (const f of files || []) {
    const p = '/uploads/' + f.filename;
    await conn.query('INSERT INTO memory_photos (memory_id, photo_path, sort_order) VALUES ($1,$2,$3)', [mid, p, order++]);
    list.push(p);
  }
  return list;
}

// Carga la galería de fotos del recuerdo, ordenada.
async function loadMemoryPhotos(mid, conn = db) {
  const { rows } = await conn.query('SELECT id, photo_path FROM memory_photos WHERE memory_id=$1 ORDER BY sort_order, id', [mid]);
  return rows;
}

async function loadMemoryVideos(mid, conn = db) {
  const { rows } = await conn.query('SELECT id, video_path, sort_order FROM memory_videos WHERE memory_id=$1 ORDER BY sort_order, id', [mid]);
  return rows;
}
async function saveMemoryVideos(mid, files, conn = db, afterCommit = null) {
  const existing = await loadMemoryVideos(mid, conn);
  let order = existing.reduce((max, v) => Math.max(max, v.sort_order || 0), -1) + 1;
  for (const f of files || []) {
    await conn.query('INSERT INTO memory_videos (memory_id, video_path, sort_order) VALUES ($1,$2,$3)', [mid, '/uploads/' + f.filename, order++]);
    const createThumb = () => ensureVideoThumb(path.join(UPLOAD_DIR, f.filename));
    if (afterCommit) afterCommit.push(createThumb);
    else createThumb();
  }
}
function requestedIds(body, key) {
  return (Array.isArray(body[key]) ? body[key] : String(body[key] || '').split(',')).map(String);
}

// Borra el archivo físico de una foto de la galería.
function deletePhotoFile(photoPath) {
  if (!photoPath) return;
  try { fs.unlinkSync(path.join(UPLOAD_DIR, path.basename(photoPath))); } catch (e) { /* noop */ }
}

// Responde el motivo de la falla: JSON para subida con progreso (XHR), flash+redirect para POST clásico.
function uploadFail(req, res, err, fallback) {
  let msg;
  if (err && err.code === 'LIMIT_FILE_SIZE') msg = req.t('upload_too_large_generic');
  else if (err && /^toobig:/.test(err.message || '')) {
    const max = /toobig:document/.test(err.message) ? DOC_MAX_MB : MEDIA_MAX_MB;
    msg = req.t('upload_too_large', { max });
  }
  else if (err && /^MEDIA_/.test(err.code || '')) msg = (err.originalname ? err.originalname + ': ' : '') + mediaErrorMessage(err, req.lang);
  else if (err && err.message === 'badtype') msg = req.t('upload_bad_type');
  else if (err && err.code === 'DOC_EXTRACTION_FAILED') msg = req.t('doc_extract_failed');
  else if (err && (err.code === 'PHOTO_LIMIT' || (err.code === 'LIMIT_UNEXPECTED_FILE' && ['photo', 'video'].includes(err.field)))) msg = req.t('photos_limit_error');
  else msg = req.t('error_generic');
  cleanupUploads(req.files);
  if (isXhr(req)) return res.status(400).json({ ok: false, error: msg });
  req.session.flash = msg;
  return res.redirect(fallback);
}

async function peopleNames(familyId, memoryId) {
  const { rows } = await db.query(
    'SELECT p.name FROM persons p JOIN memory_people mp ON mp.person_id = p.id WHERE mp.memory_id=$1 AND p.family_id=$2 ORDER BY p.name',
    [memoryId, familyId]
  );
  return rows.map((r) => r.name).join(', ');
}

async function withPeople(rows) {
  for (const r of rows) r.people_names = await peopleNames(r.family_id, r.id);
  return rows;
}

async function personIds(body, familyId, connection) {
  let ids = body.person_ids || [];
  if (!Array.isArray(ids)) ids = [ids];
  ids = [...new Set(ids.map((x) => parseInt(x, 10)).filter(Boolean))];
  if (!ids.length) return ids;
  const { rows } = await connection.query(
    'SELECT id FROM persons WHERE family_id=$1 AND id = ANY($2)', [familyId, ids]);
  if (rows.length !== ids.length) throw new Error('Selección de personas no válida');
  return ids;
}

// Descarga en segundo plano el video de una URL y lo adjunta al recuerdo.
// No bloquea la respuesta: el recuerdo queda con video_dl_status='pending'
// hasta que termina ('ready') o falla ('error', con el motivo en video_dl_error).
function queueVideoDownload(memoryId, url) {
  if (!url || !isSupportedVideoUrl(url)) return;
  return attachVideo(memoryId, url).catch(e => console.error('[video-url]', e.message));
}

async function attachVideo(memoryId, url) {
  const dest = path.join(UPLOAD_DIR, require('node:crypto').randomUUID() + '.mp4');
  let view, client, committing = false, discard = false;
  let reason = 'download-failed';
  try {
    const result = await downloadVideoUrl(url, dest);
    if (!result.ok) {
      reason = result.error || reason;
      throw new Error('Download failed');
    }
    // Conservar el original y vincular solo la copia H.264/AAC.
    view = await normalizeMedia(dest, 'video');
    reason = 'No se pudo guardar el video.';
    client = await db.pool.connect();
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT photo_path, video_path FROM memories
       WHERE id=$1 AND video_url=$2 AND video_dl_status='pending' FOR UPDATE`, [memoryId, url]);
    if (!current.rowCount) {
      // Se reemplazó la URL, se eliminó el recuerdo o terminó otro intento.
      await client.query('ROLLBACK');
      return;
    }
    const old = current.rows[0];
    const photos = await loadMemoryPhotos(memoryId, client);
    const videos = await loadMemoryVideos(memoryId, client);
    if ((photos.length || Number(!!old.photo_path)) + (videos.length || Number(!!old.video_path)) >= PHOTO_MAX_COUNT) {
      reason = 'Maximum 10 photos and videos per memory';
      throw new Error(reason);
    }
    if (!videos.length && old.video_path) {
      await client.query('INSERT INTO memory_videos (memory_id, video_path, sort_order) VALUES ($1,$2,0)', [memoryId, old.video_path]);
    }
    const videoPath = '/uploads/' + view.filename;
    await client.query(
      `INSERT INTO memory_videos (memory_id, video_path, sort_order)
       SELECT $1::integer, $2, COALESCE(MAX(sort_order), -1) + 1 FROM memory_videos WHERE memory_id=$1`,
      [memoryId, videoPath]);
    await client.query(
      `UPDATE memories SET video_path=$1, video_dl_status='ready', video_dl_error=NULL, updated_at=now() WHERE id=$2`,
      [videoPath, memoryId]);
    committing = true;
    const saved = await client.query('COMMIT');
    if (saved.command !== 'COMMIT') {
      committing = false;
      throw new Error('Video not committed');
    }
    ensureVideoThumb(view.path).catch(() => console.warn('[video-url] miniatura pendiente'));
  } catch (err) {
    if (committing) discard = true;
    else if (client) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
    }
    if (client) { client.release(discard); client = null; }
    if (/^MEDIA_/.test(err.code || '')) reason = mediaErrorMessage(err, 'es');
    await db.query(
      `UPDATE memories SET video_dl_status='error', video_dl_error=$1, updated_at=now()
       WHERE id=$2 AND video_url=$3 AND video_dl_status='pending'`,
      [String(reason).slice(0, 500), memoryId, url]);
  } finally {
    if (client) client.release();
    if (!committing) {
      for (const f of [dest, view?.path].filter(Boolean)) {
        await fs.promises.rm(f, { force: true }).catch(() => console.warn('[video-url] limpieza pendiente'));
      }
    }
  }
}

// Descarga en segundo plano la foto de una URL y la adjunta al recuerdo.
// Los posts de Instagram (/p/, /reel/) se resuelven con yt-dlp; las URLs
// directas de imagen se descargan por HTTP (content-type image/*).
function queueImageDownload(memoryId, url) {
  if (!url || !isSupportedImageUrl(url)) return;
  return attachPhoto(memoryId, url).catch(e => console.error('[photo-url]', e.message));
}

async function attachPhoto(memoryId, url) {
  let source, view, client, committing = false, discard = false;
  let reason = 'download-failed';
  try {
    const host = new URL(url).hostname.toLowerCase().replace(/^www\./, '');
    const result = host === 'instagram.com'
      ? await downloadInstagramImage(url, UPLOAD_DIR)
      : await downloadImageUrl(url, UPLOAD_DIR);
    if (!result.ok) {
      reason = result.error || reason;
      throw new Error('Download failed');
    }
    source = path.join(UPLOAD_DIR, result.filename);
    view = await normalizeMedia(source, 'photo');
    reason = 'No se pudo guardar la foto.';
    client = await db.pool.connect();
    await client.query('BEGIN');
    const current = await client.query(
      `SELECT photo_path, video_path FROM memories
       WHERE id=$1 AND photo_url=$2 AND photo_dl_status='pending' FOR UPDATE`, [memoryId, url]);
    if (!current.rowCount) {
      await client.query('ROLLBACK');
      return;
    }
    const old = current.rows[0];
    const photos = await loadMemoryPhotos(memoryId, client);
    const videos = await loadMemoryVideos(memoryId, client);
    if ((photos.length || Number(!!old.photo_path)) + (videos.length || Number(!!old.video_path)) >= PHOTO_MAX_COUNT) {
      reason = 'Maximum 10 photos and videos per memory';
      throw new Error(reason);
    }
    if (!photos.length && old.photo_path) {
      await client.query('INSERT INTO memory_photos (memory_id, photo_path, sort_order) VALUES ($1,$2,0)', [memoryId, old.photo_path]);
    }
    await saveMemoryPhotos(memoryId, [view], true, client);
    const cover = old.photo_path || photos[0]?.photo_path || '/uploads/' + view.filename;
    await client.query(
      `UPDATE memories SET photo_path=$1, photo_dl_status='ready', photo_dl_error=NULL, updated_at=now() WHERE id=$2`,
      [cover, memoryId]);
    committing = true;
    const saved = await client.query('COMMIT');
    if (saved.command !== 'COMMIT') {
      committing = false;
      throw new Error('Photo not committed');
    }
  } catch (err) {
    if (committing) discard = true;
    else if (client) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
    }
    if (client) { client.release(discard); client = null; }
    if (/^MEDIA_/.test(err.code || '')) reason = mediaErrorMessage(err, 'es');
    await db.query(
      `UPDATE memories SET photo_dl_status='error', photo_dl_error=$1, updated_at=now()
       WHERE id=$2 AND photo_url=$3 AND photo_dl_status='pending'`,
      [String(reason).slice(0, 500), memoryId, url]);
  } finally {
    if (client) client.release();
    if (!committing) {
      for (const f of [source, view?.path].filter(Boolean)) {
        await fs.promises.rm(f, { force: true }).catch(() => console.warn('[photo-url] limpieza pendiente'));
      }
    }
  }
}

// Valida la URL de video del formulario; responde 400 si el host no es válido.
function checkVideoUrl(req, res, fallback) {
  const url = (req.body.video_url || '').trim();
  if (url && !isSupportedVideoUrl(url)) {
    const msg = req.t('video_url_invalid');
    cleanupUploads(req.files);
    if (isXhr(req)) { res.status(400).json({ ok: false, error: msg }); return true; }
    req.session.flash = msg;
    res.redirect(fallback);
    return true;
  }
  return false;
}

// Valida la URL de foto del formulario; responde 400 si no es válida.
function checkPhotoUrl(req, res, fallback) {
  const url = (req.body.photo_url || '').trim();
  if (url && !isSupportedImageUrl(url)) {
    const msg = req.t('photo_url_invalid');
    cleanupUploads(req.files);
    if (isXhr(req)) { res.status(400).json({ ok: false, error: msg }); return true; }
    req.session.flash = msg;
    res.redirect(fallback);
    return true;
  }
  return false;
}

// ---- Lista ----
router.get('/', async (req, res) => {
  const status = req.query.status === 'pending' ? 'pending' : null;
  let sql = 'SELECT * FROM memories WHERE family_id=$1';
  const params = [req.family.id];
  if (status) { sql += ' AND status=$2'; params.push(status); }
  sql += ' ORDER BY created_at DESC';
  const { rows } = await db.query(sql, params);
  await withPeople(rows);
  res.render('view-layout', {
    page: 'view-memories', title: req.t('memories'),
    family: req.family, membership: req.membership, memories: rows, statusFilter: status,
    canWrite: ['admin', 'collaborator'].includes(req.membership.role),
  });
});

// ---- Nuevo ----
router.get('/new', canWrite, async (req, res) => {
  const { rows: persons } = await db.query('SELECT * FROM persons WHERE family_id=$1 ORDER BY name', [req.family.id]);
  res.render('view-layout', {
    page: 'view-memory-new', title: req.t('new_memory'),
    family: req.family, membership: req.membership, persons,
    aiEnabled: aiEnabled(),
  });
});

router.post('/', canWrite, (req, res, next) => {
  fields(req, res, (err) => {
    if (err) return uploadFail(req, res, err, `/families/${req.family.id}/memories/new`);
    const sizeErr = checkMediaSizes(req);
    if (sizeErr) return uploadFail(req, res, sizeErr, `/families/${req.family.id}/memories/new`);
    if (checkVideoUrl(req, res, `/families/${req.family.id}/memories/new`)) return;
    if (checkPhotoUrl(req, res, `/families/${req.family.id}/memories/new`)) return;
    next();
  });
}, async (req, res, next) => {
  let client, committing = false, committed = false, discard = false;
  const afterCommit = [];
  try {
  const b = req.body;
  const title = (b.title || '').trim() || (req.lang === 'en' ? 'Untitled memory' : 'Recuerdo sin título');
  const interview = {};
  for (const k of ['see', 'who', 'where', 'when', 'remember']) {
    if (b['iq_' + k]) interview[k] = b['iq_' + k];
  }
  await normalizeUploads(req.files, UPLOAD_DIR);
  const photo = req.files && req.files.photo ? '/uploads/' + req.files.photo[0].filename : null;
  const audio = req.files && req.files.audio ? '/uploads/' + req.files.audio[0].filename : null;
  const video = req.files && req.files.video ? '/uploads/' + req.files.video[0].filename : null;
  const videoUrl = (b.video_url || '').trim() || null;
  const photoUrl = (b.photo_url || '').trim() || null;
  const memoryDate = (b.memory_date || '').trim() || null;
  const doc = await processDocumentUpload(req);
  const storyForAi = (b.story || '') + (doc && doc.docText ? '\n\n' + doc.docText.slice(0, 2000) : '');
  const aiComment = await maybeAiComment(req, {
    title, story: storyForAi, transcription: b.transcription || '',
    photo_path: photo, video_path: video,
  });
  client = await db.pool.connect();
  await client.query('BEGIN');
  const linkedPeople = await personIds(b, req.family.id, client);
  const { rows } = await client.query(
    `INSERT INTO memories (family_id, title, story, transcription, place, memory_date, date_precision,
      photo_path, audio_path, video_path, video_url, video_dl_status,
      photo_url, photo_dl_status, interview, status, created_by,
      doc_path, doc_name, doc_text, ai_comment)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,'complete',$16,$17,$18,$19,$20) RETURNING id`,
    [req.family.id, title, b.story || '', b.transcription || '', (b.place || '').trim(), memoryDate,
     ['exact', 'approx'].includes(b.date_precision) ? b.date_precision : 'unknown',
     photo, audio, video, videoUrl, videoUrl && !video ? 'pending' : 'ready',
     photoUrl, photoUrl && !photo ? 'pending' : 'ready',
     JSON.stringify(interview), req.session.user.id,
     doc ? doc.docPath : null, doc ? doc.docName : null, doc ? doc.docText : '', aiComment]
  );
  const mid = rows[0].id;
  for (const pid of linkedPeople) {
    await client.query('INSERT INTO memory_people (memory_id, person_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [mid, pid]);
  }
  // Galería: todas las fotos subidas (la primera también es photo_path).
  if (req.files && req.files.photo && req.files.photo.length) {
    await saveMemoryPhotos(mid, req.files.photo, false, client);
  }
  await saveMemoryVideos(mid, (req.files && req.files.video) || [], client, afterCommit);
  committing = true;
  const saved = await client.query('COMMIT');
  if (saved.command !== 'COMMIT') {
    committing = false;
    throw new Error('Guardado sin confirmar');
  }
  committed = true;
  client.release();
  client = null;
  for (const task of afterCommit) {
    Promise.resolve().then(task).catch(() => console.warn('[create] miniatura pendiente'));
  }
  const doneCreateUrl = `/families/${req.family.id}/memories/${mid}`;
  // Video/foto por URL: se descargan en segundo plano y se adjuntan al terminar.
  if (videoUrl && !video) queueVideoDownload(mid, videoUrl);
  if (photoUrl && !photo) queueImageDownload(mid, photoUrl);
  if (isXhr(req)) return res.json({ ok: true, redirect: doneCreateUrl });
  req.session.flash = req.t('memory_created');
  res.redirect(doneCreateUrl);
  } catch (e) {
    if (client && !committed) {
      if (committing) discard = true;
      else {
        try { await client.query('ROLLBACK'); }
        catch (_) { discard = true; }
      }
    }
    if (committed) return next(e);
    if (committing) {
      if (isXhr(req)) return res.status(500).json({ ok: false, error: req.t('upload_server_error') });
      return next(e);
    }
    if ((['DOC_EXTRACTION_FAILED', 'PHOTO_LIMIT'].includes(e.code) || /^MEDIA_/.test(e.code || ''))) return uploadFail(req, res, e, `/families/${req.family.id}/memories/new`);
    cleanupUploads(req.files);
    if (isXhr(req)) return res.status(500).json({ ok: false, error: req.t('upload_server_error') });
    return next(e);
  } finally {
    if (client && !committed) client.release(discard);
  }
});

// ---- Ver ----
router.get('/:mid', async (req, res) => {
  const mid = parseInt(req.params.mid, 10);
  const { rows } = await db.query('SELECT * FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  if (!rows.length) return res.status(404).render('view-layout', { page: 'view-error', title: '404', message: req.t('not_found') });
  const m = rows[0];
  m.people_names = await peopleNames(m.family_id, m.id);
  m.photos = await loadMemoryPhotos(mid);
  m.videos = await loadMemoryVideos(mid);
  const { rows: ppl } = await db.query(
    'SELECT p.* FROM persons p JOIN memory_people mp ON mp.person_id=p.id WHERE mp.memory_id=$1 AND p.family_id=$2 ORDER BY p.name', [mid, req.family.id]);
  const { rows: author } = await db.query('SELECT name FROM users WHERE id=$1', [m.created_by]);
  const { rows: versions } = await db.query('SELECT * FROM memory_versions WHERE memory_id=$1 ORDER BY created_at DESC', [mid]);
  res.render('view-layout', {
    page: 'view-memory-show', title: m.title,
    family: req.family, membership: req.membership, memory: m, persons: ppl,
    author: author[0] ? author[0].name : null, versions,
    canWrite: ['admin', 'collaborator'].includes(req.membership.role),
  });
});

// ---- Editar (guarda versión anterior) ----
router.get('/:mid/edit', canWrite, async (req, res) => {
  const mid = parseInt(req.params.mid, 10);
  const { rows } = await db.query('SELECT * FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  if (!rows.length) return res.status(404).render('view-layout', { page: 'view-error', title: '404', message: req.t('not_found') });
  const { rows: persons } = await db.query('SELECT * FROM persons WHERE family_id=$1 ORDER BY name', [req.family.id]);
  const { rows: linked } = await db.query('SELECT mp.person_id FROM memory_people mp JOIN persons p ON p.id=mp.person_id WHERE mp.memory_id=$1 AND p.family_id=$2', [mid, req.family.id]);
  const photos = await loadMemoryPhotos(mid);
  const videos = await loadMemoryVideos(mid);
  res.render('view-layout', {
    page: 'view-memory-edit', title: req.t('edit_memory'),
    family: req.family, membership: req.membership, memory: rows[0], persons, photos, videos,
    linked: linked.map((r) => r.person_id),
    aiEnabled: aiEnabled(),
  });
});

router.post('/:mid', canWrite, (req, res, next) => {
  fields(req, res, (err) => {
    if (err) return uploadFail(req, res, err, `/families/${req.family.id}/memories/${req.params.mid}/edit`);
    const sizeErr = checkMediaSizes(req);
    if (sizeErr) return uploadFail(req, res, sizeErr, `/families/${req.family.id}/memories/${req.params.mid}/edit`);
    if (checkVideoUrl(req, res, `/families/${req.family.id}/memories/${req.params.mid}/edit`)) return;
    if (checkPhotoUrl(req, res, `/families/${req.family.id}/memories/${req.params.mid}/edit`)) return;
    next();
  });
}, async (req, res, next) => {
  let client;
  let committing = false;
  const generated = [];
  let committed = false;
  let discard = false;
  const afterCommit = [];
  const removed = new Set();
  try {
  const mid = parseInt(req.params.mid, 10);
  const { rows } = await db.query('SELECT *, xmin::text AS edit_revision FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  if (!rows.length) {
    cleanupUploads(req.files);
    return res.status(404).render('view-layout', { page: 'view-error', title: '404', message: req.t('not_found') });
  }
  const { edit_revision: revision, ...old } = rows[0];
  const b = req.body;
  req.files = req.files || {};
  const incoming = (req.files && req.files.photo) || [];
  const incomingVideos = (req.files && req.files.video) || [];
  const existing = await loadMemoryPhotos(mid);
  const existingVideos = await loadMemoryVideos(mid);
  const kept = existing.filter(ph => !requestedIds(b, 'remove_photo_ids').includes(String(ph.id)));
  const keptVideos = existingVideos.filter(v => !requestedIds(b, 'remove_video_ids').includes(String(v.id)));
  const legacyPhoto = !existing.length && old.photo_path ? 1 : 0;
  const legacyVideo = !existingVideos.length && old.video_path ? 1 : 0;
  if (incoming.length + incomingVideos.length && kept.length + keptVideos.length + legacyPhoto + legacyVideo + incoming.length + incomingVideos.length > PHOTO_MAX_COUNT) {
    return uploadFail(req, res, { code: 'PHOTO_LIMIT' }, '/families/' + req.family.id + '/memories/' + mid + '/edit');
  }
  // Validate a replacement document before changing the existing memory/files.
  const newDoc = await processDocumentUpload(req);
  await normalizeUploads(req.files, UPLOAD_DIR);
  const videoUrl = (b.video_url || '').trim() || null;
  const photoUrl = (b.photo_url || '').trim() || null;
  const urlChanged = videoUrl !== (old.video_url || null);
  const photoUrlChanged = photoUrl !== (old.photo_url || null);
  const title = (b.title || '').trim() || old.title;
  // Documento: reemplazo, eliminación o se conserva el anterior.
  let docPath = old.doc_path, docName = old.doc_name, docText = old.doc_text || '';
  if (newDoc) {
    if (old.doc_path) removed.add(old.doc_path);
    docPath = newDoc.docPath; docName = newDoc.docName; docText = newDoc.docText;
  } else if (b.doc_remove === '1' && old.doc_path) {
    if (old.doc_path) removed.add(old.doc_path);
    docPath = null; docName = null; docText = '';
  }
  // Preparar las copias antes de bloquear filas. Los originales se conservan.
  const repairs = new Map();
  const inspected = new Set();
  async function repair(value, kind) {
    if (!value || inspected.has(value)) return;
    inspected.add(value);
    const suffix = { photo: '.view.jpg', video: '.view.mp4', audio: '.view.mp3' }[kind];
    if (value.toLowerCase().endsWith(suffix)) return;
    const { localFile } = require('./album-media');
    const source = await localFile(value, UPLOAD_DIR);
    if (!source || await require('./album-html').portableMedia(source, kind)) return;
    // Destino propio para no pisar otra sesión ni borrar su copia al revertir.
    const target = path.join(UPLOAD_DIR, require('node:crypto').randomUUID());
    const view = await normalizeMedia(source, kind, target);
    generated.push(view.path);
    repairs.set(value, '/uploads/' + view.filename);
    if (kind === 'video') afterCommit.push(() => ensureVideoThumb(view.path));
  }
  for (const p of kept) await repair(p.photo_path, 'photo');
  for (const v of keptVideos) await repair(v.video_path, 'video');
  if (legacyPhoto || (!incoming.length && kept.length === existing.length)) await repair(old.photo_path, 'photo');
  if (legacyVideo || (!incomingVideos.length && keptVideos.length === existingVideos.length)) await repair(old.video_path, 'video');
  if (!req.files.audio) await repair(old.audio_path, 'audio');
  const repaired = value => repairs.get(value) || value;
  const firstPhoto = repaired(kept[0]?.photo_path || (legacyPhoto ? old.photo_path : null))
    || (incoming[0] ? '/uploads/' + incoming[0].filename : null);
  const firstVideo = repaired(keptVideos[0]?.video_path || (legacyVideo ? old.video_path : null))
    || (incomingVideos[0] ? '/uploads/' + incomingVideos[0].filename : null);
  const storyForAi = (b.story || '') + (docText ? '\n\n' + docText.slice(0, 2000) : '');
  const aiComment = req.body.ai_comment_gen === '1'
    ? (await maybeAiComment(req, {
        title, story: storyForAi, transcription: b.transcription || '',
        photo_path: firstPhoto, video_path: firstVideo,
      })) || (old.ai_comment || '') // si la IA falla, conserva el comentario anterior
    : (old.ai_comment || '');
  // Validación, conversión y comentario fuera de la transacción.
  client = await db.pool.connect();
  await client.query('BEGIN');
  const locked = await client.query(
    'SELECT xmin::text AS edit_revision FROM memories WHERE id=$1 AND family_id=$2 FOR UPDATE',
    [mid, req.family.id]);
  const photosNow = await client.query(
    'SELECT id, photo_path FROM memory_photos WHERE memory_id=$1 ORDER BY sort_order, id FOR UPDATE', [mid]);
  const videosNow = await client.query(
    'SELECT id, video_path, sort_order FROM memory_videos WHERE memory_id=$1 ORDER BY sort_order, id FOR UPDATE', [mid]);
  if (!locked.rowCount || locked.rows[0].edit_revision !== revision ||
      JSON.stringify(photosNow.rows) !== JSON.stringify(existing) ||
      JSON.stringify(videosNow.rows) !== JSON.stringify(existingVideos)) {
    const conflict = new Error('El recuerdo cambió durante la edición. Vuelve a abrirlo.');
    conflict.code = 'EDIT_CONFLICT';
    throw conflict;
  }
  for (const p of kept) {
    if (repairs.has(p.photo_path)) await client.query(
      'UPDATE memory_photos SET photo_path=$1 WHERE memory_id=$2 AND id=$3', [repaired(p.photo_path), mid, p.id]);
  }
  for (const v of keptVideos) {
    if (repairs.has(v.video_path)) await client.query(
      'UPDATE memory_videos SET video_path=$1 WHERE memory_id=$2 AND id=$3', [repaired(v.video_path), mid, v.id]);
  }
  // Preserve legacy principal files only after all upload validation succeeds.
  if (legacyPhoto && incoming.length) await client.query('INSERT INTO memory_photos (memory_id, photo_path, sort_order) VALUES ($1,$2,$3)', [mid, repaired(old.photo_path), 0]);
  if (legacyVideo && incomingVideos.length) await client.query('INSERT INTO memory_videos (memory_id, video_path, sort_order) VALUES ($1,$2,$3)', [mid, repaired(old.video_path), 0]);
  for (const v of existingVideos.filter(v => !keptVideos.includes(v))) {
    await client.query('DELETE FROM memory_videos WHERE memory_id=$1 AND id=$2', [mid, v.id]);
    if (v.video_path) removed.add(v.video_path);
  }
  await saveMemoryVideos(mid, incomingVideos, client, afterCommit);
  const videoGallery = await loadMemoryVideos(mid, client);
  // Instantánea de la versión anterior
  await client.query('INSERT INTO memory_versions (memory_id, data, created_by) VALUES ($1,$2,$3)',
    [mid, JSON.stringify(old), req.session.user.id]);
  const interview = {};
  for (const k of ['see', 'who', 'where', 'when', 'remember']) {
    if (b['iq_' + k]) interview[k] = b['iq_' + k];
  }
  // Galería de fotos: quitar las marcadas y agregar las nuevas al final.
  // photo_path siempre refleja la primera foto restante (compatibilidad).
  let removeIds = b.remove_photo_ids || [];
  if (!Array.isArray(removeIds)) removeIds = String(removeIds).split(',').filter(Boolean);
  removeIds = removeIds.map((x) => parseInt(x, 10)).filter(Boolean);
  if (removeIds.length) {
    const { rows: gone } = await client.query(
      `SELECT id, photo_path FROM memory_photos WHERE memory_id=$1 AND id = ANY($2)`, [mid, removeIds]);
    for (const g of gone) if (g.photo_path) removed.add(g.photo_path);
    await client.query(`DELETE FROM memory_photos WHERE memory_id=$1 AND id = ANY($2)`, [mid, removeIds]);
  }
  if (req.files && req.files.photo && req.files.photo.length) {
    await saveMemoryPhotos(mid, req.files.photo, true, client);
  }
  const { rows: gallery } = await client.query(
    'SELECT photo_path FROM memory_photos WHERE memory_id=$1 ORDER BY sort_order, id', [mid]);
  const galleryTouched = (req.files && req.files.photo && req.files.photo.length > 0) || removeIds.length > 0;
  const photo = galleryTouched ? (gallery.length ? gallery[0].photo_path : null) : repaired(old.photo_path);
  const audio = req.files && req.files.audio ? '/uploads/' + req.files.audio[0].filename : repaired(old.audio_path);
  const videoTouched = incomingVideos.length || existingVideos.length !== keptVideos.length;
  const video = videoTouched ? (videoGallery[0] ? videoGallery[0].video_path : null) : repaired(old.video_path);
  const downloadVideo = videoUrl && urlChanged && !incomingVideos.length;
  const dlStatus = downloadVideo ? 'pending' : (!videoUrl || incomingVideos.length ? 'ready' : (old.video_dl_status || 'ready'));
  const downloadPhoto = photoUrl && photoUrlChanged && !incoming.length;
  const photoDlStatus = downloadPhoto ? 'pending' : (!photoUrl || incoming.length ? 'ready' : (old.photo_dl_status || 'ready'));
  const updated = await client.query(
    `UPDATE memories SET title=$1, story=$2, transcription=$3, place=$4, memory_date=$5, date_precision=$6,
      photo_path=$7, audio_path=$8, video_path=$9, video_url=$10, video_dl_status=$11,
      video_dl_error=CASE WHEN $11='pending' THEN NULL ELSE video_dl_error END,
      photo_url=$12, photo_dl_status=$13,
      photo_dl_error=CASE WHEN $13='error' THEN photo_dl_error ELSE NULL END,
      interview=$14, status=$15, updated_at=now(),
      doc_path=$17, doc_name=$18, doc_text=$19, ai_comment=$20 WHERE id=$16 AND family_id=$21`,
    [title, b.story || '', b.transcription || '', (b.place || '').trim(), (b.memory_date || '').trim() || null,
     ['exact', 'approx', 'unknown'].includes(b.date_precision) ? b.date_precision : 'unknown',
     photo, audio, video, videoUrl, dlStatus, photoUrl, photoDlStatus,
     JSON.stringify(interview), b.status === 'pending' ? 'pending' : 'complete', mid,
     docPath, docName, docText, aiComment, req.family.id]
  );
  if (updated.rowCount !== 1) throw new Error('Edit lost its target');
  const linkedPeople = await personIds(b, req.family.id, client);
  await client.query('DELETE FROM memory_people WHERE memory_id=$1', [mid]);
  for (const pid of linkedPeople) {
    await client.query('INSERT INTO memory_people (memory_id, person_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [mid, pid]);
  }
  // Si se pierde la conexión al confirmar, conservar ambos juegos de archivos.
  committing = true;
  const saved = await client.query('COMMIT');
  if (saved.command !== 'COMMIT') throw new Error('Guardado sin confirmar');
  committed = true;
  client.release();
  client = null;
  for (const task of afterCommit) {
    Promise.resolve().then(task).catch(() => console.warn('[edit] miniatura pendiente'));
  }
  for (const file of removed) {
    try {
      if (file !== '/uploads/' + path.basename(file)) continue;
      const refs = await db.query(
        `SELECT 1 FROM memories WHERE $1 IN (photo_path, video_path, audio_path, doc_path)
         UNION ALL SELECT 1 FROM memory_photos WHERE photo_path=$1
         UNION ALL SELECT 1 FROM memory_videos WHERE video_path=$1 LIMIT 1`, [file]);
      if (refs.rowCount !== 0) continue;
      deletePhotoFile(file);
      if (existingVideos.some(v => v.video_path === file)) {
        deleteVideoThumb(path.join(UPLOAD_DIR, path.basename(file)));
      }
    } catch (_) { console.warn('[edit] limpieza pendiente'); }
  }
  const doneEditUrl = `/families/${req.family.id}/memories/${mid}`;
  // Nueva URL de video: descargar en segundo plano.
  if (downloadVideo) queueVideoDownload(mid, videoUrl);
  // Nueva URL de foto: descargar en segundo plano.
  if (downloadPhoto) queueImageDownload(mid, photoUrl);
  if (isXhr(req)) return res.json({ ok: true, redirect: doneEditUrl });
  req.session.flash = req.t('memory_updated');
  res.redirect(doneEditUrl);
  } catch (e) {
    if (client && !committed) {
      if (committing) discard = true;
      else {
        try { await client.query('ROLLBACK'); }
        catch (_) { discard = true; }
      }
    }
    if (committed) return next(e);
    if (committing) {
      if (isXhr(req)) return res.status(500).json({ ok: false, error: req.t('upload_server_error') });
      return next(e);
    }
    for (const file of generated) {
      await fs.promises.rm(file, { force: true }).catch(() => console.warn('[edit] limpieza pendiente'));
    }
    if (e.code === 'DOC_EXTRACTION_FAILED' || /^MEDIA_/.test(e.code || '')) return uploadFail(req, res, e, `/families/${req.family.id}/memories/${req.params.mid}/edit`);
    cleanupUploads(req.files);
    if (e.code === 'EDIT_CONFLICT') {
      if (isXhr(req)) return res.status(409).json({ ok: false, error: e.message });
      return res.status(409).render('view-layout', { page: 'view-error', title: '409', message: e.message });
    }
    if (isXhr(req)) return res.status(500).json({ ok: false, error: req.t('upload_server_error') });
    return next(e);
  } finally {
    if (client && !committed) client.release(discard);
  }
});

// ---- Editor artístico (estilos 100% en el navegador, sin APIs externas) ----
router.get('/:mid/art', canWrite, async (req, res) => {
  const mid = parseInt(req.params.mid, 10);
  const { rows } = await db.query('SELECT * FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  if (!rows.length) return res.status(404).render('view-layout', { page: 'view-error', title: '404', message: req.t('not_found') });
  const photos = await loadMemoryPhotos(mid);
  if (!photos.length && rows[0].photo_path) photos.push({ photo_path: rows[0].photo_path });
  res.render('view-layout', {
    page: 'view-art-editor', title: req.t('art_editor_title'),
    family: req.family, membership: req.membership, memory: rows[0], photos,
  });
});

// Subida para la foto estilizada en el editor (una imagen, límite de foto normal).
const artUpload = multer({
  storage,
  limits: { fileSize: MEDIA_MAX_MB * 1024 * 1024 },
  fileFilter: (req, file, cb) => {
    const ext = path.extname(file.originalname || '').toLowerCase().replace(/^\./, '');
    const ok = /^(image)\//.test(file.mimetype || '') || IMAGE_EXT.has(ext);
    cb(ok ? null : new Error('badtype'), ok);
  },
}).single('artphoto');

// Decode a new editor source without saving a memory or calling AI.
router.post('/:mid/art-source', canWrite, (req,res,next)=>{
 artUpload(req,res,async error=>{
  let converted;
  const cleanup=()=>{for(const name of [req.file?.filename,converted?.filename])if(name)try{fs.unlinkSync(path.join(UPLOAD_DIR,name));}catch(_) {}};
  try{
   if(error)throw error;
   const {rows}=await db.query('SELECT * FROM memories WHERE id=$1 AND family_id=$2',[parseInt(req.params.mid,10),req.family.id]);
   if(!rows.length){cleanup();return res.status(404).json({ok:false,error:req.t('not_found')});}
   if(!req.file){cleanup();return res.status(400).json({ok:false,error:req.t('upload_bad_type')});}
   converted=await normalizeMedia(path.join(UPLOAD_DIR,req.file.filename),'photo');
   res.set('Cache-Control','no-store');res.type('jpeg');res.sendFile(converted.path,e=>{cleanup();if(e&&!res.headersSent)next(e);});
  }catch(e){cleanup();res.status(400).json({ok:false,error:/^MEDIA_/.test(e.code||'')?mediaErrorMessage(e,req.lang):req.t(e.code==='LIMIT_FILE_SIZE'?'upload_too_large_generic':'upload_bad_type')});}
 });
});

router.post('/:mid/art-photo', canWrite, (req, res, next) => {
  artUpload(req, res, (err) => {
    if (err) {
      const msg = err && err.code === 'LIMIT_FILE_SIZE' ? req.t('upload_too_large', { max: MEDIA_MAX_MB })
        : err && err.message === 'badtype' ? req.t('upload_bad_type') : req.t('error_generic');
      return res.status(400).json({ ok: false, error: msg });
    }
    next();
  });
}, async (req, res) => {
  try {
    const mid = parseInt(req.params.mid, 10);
    const { rows } = await db.query('SELECT * FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
    if (!rows.length) {
      if (req.file) deletePhotoFile('/uploads/' + req.file.filename);
      return res.status(404).json({ ok: false, error: req.t('not_found') });
    }
    if (!req.file) return res.status(400).json({ ok: false, error: req.t('upload_bad_type') });
    const photos = await loadMemoryPhotos(mid), videos = await loadMemoryVideos(mid);
    const count = Math.max(photos.length, rows[0].photo_path ? 1 : 0) + Math.max(videos.length, rows[0].video_path ? 1 : 0);
    if (count >= PHOTO_MAX_COUNT) {
      deletePhotoFile('/uploads/' + req.file.filename);
      return res.status(400).json({ ok: false, error: req.t('photos_limit_error') });
    }
    if (!photos.length && rows[0].photo_path) await db.query('INSERT INTO memory_photos (memory_id, photo_path, sort_order) VALUES ($1,$2,$3)', [mid, rows[0].photo_path, 0]);
    await normalizeUploads({photo:[req.file]},UPLOAD_DIR);
    const saved = await saveMemoryPhotos(mid, [req.file], true);
    // Si era la primera foto, también queda como principal.
    await db.query(`UPDATE memories SET photo_path = COALESCE(photo_path, $1), updated_at=now() WHERE id=$2`, [saved[0], mid]);
    return res.json({ ok: true, photo_path: saved[0] });
  } catch (e) {
    if (req.file) cleanupUploads({photo:[req.file]});
    return res.status(/^MEDIA_/.test(e.code||'')?400:500).json({ ok: false, error: /^MEDIA_/.test(e.code||'')?mediaErrorMessage(e,req.lang):req.t('upload_server_error') });
  }
});

// Download current metadata, constrained to the authenticated family.
router.get('/:mid/sidecar', async (req, res, next) => {
  try {
    if (!/^[1-9]\d*$/.test(req.params.mid)) return res.status(404).send(req.t('not_found'));
    const mid = Number(req.params.mid);
    const { rows } = await db.query(
      'SELECT m.*, m.memory_date::text AS memory_date FROM memories m WHERE m.id=$1 AND m.family_id=$2',
      [mid, req.family.id]);
    if (!rows.length) return res.status(404).send(req.t('not_found'));
    const { rows: people } = await db.query(
      'SELECT p.name FROM persons p JOIN memory_people mp ON mp.person_id=p.id WHERE mp.memory_id=$1 AND p.family_id=$2 ORDER BY p.name',
      [mid, req.family.id]);
    res.attachment(sidecarBaseName(rows[0]) + '.md');
    res.setHeader('Content-Type', 'text/markdown; charset=utf-8');
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.send(buildSidecar(rows[0], people.map(p => p.name)));
  } catch (error) { next(error); }
});

router.post('/:mid/delete', canWrite, async (req, res) => {
  const mid = parseInt(req.params.mid, 10);
  const { rows: owned } = await db.query('SELECT id FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  if (!owned.length) return res.status(404).send(req.t('not_found'));
  for (const v of await loadMemoryVideos(mid)) { deletePhotoFile(v.video_path); deleteVideoThumb(path.join(UPLOAD_DIR, path.basename(v.video_path))); }
  const { rows: ph } = await db.query('SELECT photo_path FROM memory_photos WHERE memory_id=$1', [mid]);
  for (const r of ph) deletePhotoFile(r.photo_path);
  const { rows: old } = await db.query('SELECT audio_path, video_path, doc_path FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  for (const o of old) {
    deletePhotoFile(o.audio_path); deletePhotoFile(o.video_path); deleteDocFile(o.doc_path);
    if (o.video_path) deleteVideoThumb(path.join(UPLOAD_DIR, path.basename(o.video_path)));
  }
  const r = await db.query('DELETE FROM memories WHERE id=$1 AND family_id=$2', [mid, req.family.id]);
  req.session.flash = req.t(r.rowCount ? 'memory_deleted' : 'not_found');
  res.redirect(`/families/${req.family.id}/memories`);
});

// ---- Cronología ----
router.get('/timeline/view', async (req, res) => {
  const { rows } = await db.query(
    `SELECT * FROM memories WHERE family_id=$1 ORDER BY memory_date NULLS LAST, created_at`,
    [req.family.id]
  );
  await withPeople(rows);
  res.render('view-layout', {
    page: 'view-timeline', title: req.t('timeline_title'),
    family: req.family, membership: req.membership, memories: rows,
  });
});

module.exports = router;
// Para reanudar descargas pendientes al arrancar (server.js).
module.exports.queueVideoDownload = queueVideoDownload;
module.exports.queueImageDownload = queueImageDownload;
