'use strict';
const crypto = require('node:crypto');
const fs = require('node:fs/promises');
const path = require('node:path');
const os = require('node:os');
const db = require('./db');
const { normalizeMedia } = require('./media-normalize');
const MB = 1024 * 1024;
const MAX = 16 * MB;
const ID = /^[a-zA-Z0-9_-]{8,100}$/;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const digest = data => crypto.createHash('sha256').update(data).digest('hex');
class Invalid extends Error {}
function check(ok, msg) { if (!ok) throw new Invalid(msg); }
function clean(value, size) {
  if (value === undefined) return '';
  check(typeof value === 'string' && value.length <= size && !value.includes('\0'), 'Texto no válido o demasiado largo.');
  return value.trim();
}
function parse(data) {
  const fields = ['solicitud','titulo','relato','lugar','fecha','esperaFotos','fotos'];
  check(data && typeof data === 'object' && Object.keys(data).every(k => fields.includes(k)), 'Campos no admitidos.');
  const request = clean(data.solicitud, 100);
  check(ID.test(request), 'Usa una referencia de 8 a 100 letras, números, guiones o guiones bajos.');
  const date = clean(data.fecha, 10);
  check(!date || (/^[1-9]\d{3}-\d\d-\d\d$/.test(date) && Number.isFinite(Date.parse(date)) &&
    new Date(date).toISOString().slice(0, 10) === date), 'Fecha inválida. Usa AAAA-MM-DD o deja vacío.');
  check([undefined,true,false,'true','false'].includes(data.esperaFotos), 'Indica si faltan fotos.');
  const title = clean(data.titulo, 200);
  check(title, 'Falta el título.');
  return { request, title, story: clean(data.relato, 12000), place: clean(data.lugar, 200), date,
    wants: data.esperaFotos === true || data.esperaFotos === 'true' };
}
function decode(fotos = []) {
  check(Array.isArray(fotos) && fotos.length <= 10, 'Máximo 10 fotos.');
  return fotos.map(f => {
    check(f && typeof f.base64 === 'string' && f.base64.length <= 24 * MB &&
      /^[A-Za-z0-9+/]+={0,2}$/.test(f.base64), 'Usa los datos reales del archivo o abre el enlace privado.');
    const buffer = Buffer.from(f.base64, 'base64');
    check(buffer.toString('base64') === f.base64, 'El archivo llegó incompleto.');
    return { originalname: f.nombre, buffer };
  });
}
function imageType(buf, ext) {
  if (ext === 'jpeg' || ext === 'jpg') return buf.subarray(0,3).equals(Buffer.from([255,216,255]));
  if (ext === 'png') return buf.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex'));
  if (ext === 'webp') return buf.toString('latin1',0,4) === 'RIFF' && buf.toString('latin1',8,12) === 'WEBP';
  return buf.toString('latin1',4,8) === 'ftyp' && /^(heic|heix|hevc|hevx|mif1|msf1|avif|avis)$/.test(buf.toString('latin1',8,12));
}
function filesOf(files) {
  check(files.length <= 10 && files.reduce((n,f) => n + f.buffer.length, 0) <= MAX, 'Máximo 10 fotos y 16 MiB en total.');
  return files.map(f => {
    const ext = path.extname(clean(f.originalname, 255)).slice(1).toLowerCase();
    check(['jpg','jpeg','heic','heif','png','webp','avif'].includes(ext) && f.buffer.length, 'Usa JPG, PNG, HEIC, HEIF, WebP o AVIF.');
    check(imageType(f.buffer, ext), 'La imagen no coincide con su formato.');
    return { ext, original: f.buffer };
  });
}
let busy = 0;
async function prepare(files) {
  if (!files.length) return 0;
  check(busy < 2, 'Hay otras fotos en proceso. Reintenta con la misma referencia.');
  busy++;
  let dir;
  try {
    dir = await fs.mkdtemp(path.join(os.tmpdir(), 'legado-draft-'));
    let bytes = 0;
    for (const [i,f] of files.entries()) {
      const src = path.join(dir, i + '.' + f.ext);
      await fs.writeFile(src, f.original, { mode: 0o600 });
      const view = await normalizeMedia(src, 'photo');
      f.preview = await require('sharp')(view.path).resize({width:800, height:800, fit:'inside', withoutEnlargement:true}).jpeg().toBuffer();
      bytes += f.original.length + f.preview.length;
    }
    return bytes;
  } catch {
    throw new Invalid('No se pudieron preparar las fotos. Revisa los archivos y vuelve a intentarlo.');
  } finally {
    busy--;
    if (dir) await fs.rm(dir, { recursive: true, force: true }).catch(() => console.warn('[muse] limpieza temporal pendiente'));
  }
}
const fields = 'id,request_id,photo_count,wants_photos,fingerprint';
async function lookup(owner, request, client = db) {
  return (await client.query('SELECT '+fields+' FROM muse_drafts WHERE owner_id=$1 AND request_id=$2', [owner, request])).rows[0];
}
function repeated(old, fingerprint) {
  check(old.fingerprint === fingerprint, 'Ya existe otra entrega con esa referencia. No se cambió nada.');
  return { ...old, repeated: true };
}
// A browser session may supply missing photos once. Remote callers can only insert.
async function store(owner, args, incoming, keyHash, target) {
  const data = target ? null : parse(args);
  const files = filesOf(incoming || decode(args.fotos));
  if (target) check(files.length > 0, 'Selecciona una foto.');
  const fingerprint = digest(JSON.stringify([data,files.map(f => [f.ext,digest(f.original)])]));
  if (!target) {
    const prior = await lookup(owner, data.request);
    if (prior) return repeated(prior, fingerprint);
  }
  const bytes = await prepare(files);
  const client = await db.pool.connect();
  let discard = false;
  try {
    await client.query('BEGIN');
    await client.query('SELECT id FROM users WHERE id=$1 FOR UPDATE', [owner]);
    if (!target) {
      const valid = await client.query(`SELECT 1 FROM muse_connections c
        JOIN memberships m ON m.user_id=c.owner_id WHERE c.owner_id=$1 AND c.digest=$2
        AND expires_at>now() AND m.role IN ('admin','collaborator') LIMIT 1 FOR SHARE`,[owner,keyHash]);
      check(valid.rowCount, 'Vuelve a vincular tu cuenta.');
      const old = await lookup(owner, data.request, client);
      if (old) {
        await client.query('ROLLBACK');
        return repeated(old, fingerprint);
      }
    }
    const quota = (await client.query(
      'SELECT count(*) AS n, COALESCE(sum(stored_bytes),0) AS total FROM muse_drafts WHERE owner_id=$1',[owner])).rows[0];
    check((target || +quota.n < 100) && +quota.total + bytes <= 128 * MB, 'La bandeja está llena. Revisa tus borradores.');
    const saved = target
      ? await client.query('UPDATE muse_drafts SET photo_count=$3,stored_bytes=$4 WHERE id=$1 AND owner_id=$2 AND photo_count=0 RETURNING '+fields,
        [target, owner, files.length, bytes])
      : await client.query(`INSERT INTO muse_drafts (id,owner_id,request_id,fingerprint,title,story,place,event_date,wants_photos,photo_count,stored_bytes)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11) RETURNING `+fields,
        [crypto.randomUUID(),owner,data.request,fingerprint,data.title,data.story,data.place,data.date,data.wants,files.length,bytes]);
    check(saved.rowCount === 1, 'El borrador no está disponible o ya tiene fotos.');
    for (const [i,f] of files.entries()) {
      await client.query('INSERT INTO muse_photos (draft_id,position,extension,original,preview) VALUES ($1,$2,$3,$4,$5)',
        [saved.rows[0].id,i,f.ext,f.original,f.preview]);
    }
    const result = await client.query('COMMIT');
    if (result.command !== 'COMMIT') throw new Error('commit');
    return saved.rows[0];
  } catch (e) {
    try { await client.query('ROLLBACK'); } catch { discard = true; }
    throw e;
  } finally { client.release(discard); }
}
module.exports = { store, lookup, digest, Invalid, ID, UUID, MAX };
