'use strict';
// Puente con el Asistente Puente (WhatsApp).
// POST /api/bridge/drafts  — header x-bridge-key: <BRIDGE_API_KEY>
// Body JSON: {
//   draftId: "wa-12345",            (requerido: idempotencia)
//   familyId: 3,                    (requerido)
//   title?, text?, transcription?, place?,
//   people?: ["Mamá", "Tío Juan"],
//   date?: "1985-06-12", datePrecision?: "exact|approx|unknown",
//   photoBase64?, photoFilename?, audioBase64?, audioFilename?
// }
// Crea el recuerdo como "Pendiente de completar". Si el draftId ya existe,
// devuelve el recuerdo existente (sin duplicar).
const express = require('express');
const fs = require('fs');
const path = require('path');
const db = require('./db');
const { randomUUID } = require('node:crypto');
const { normalizeMedia } = require('./media-normalize');

const router = express.Router();
const UPLOAD_DIR = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads');

function checkKey(req, res, next) {
  const expected = process.env.BRIDGE_API_KEY || '';
  const got = req.get('x-bridge-key') || '';
  if (!expected || got.length !== expected.length) {
    return res.status(401).json({ ok: false, error: 'unauthorized' });
  }
  let diff = 0;
  for (let i = 0; i < expected.length; i++) diff |= expected.charCodeAt(i) ^ got.charCodeAt(i);
  if (diff !== 0) return res.status(401).json({ ok: false, error: 'unauthorized' });
  next();
}

async function saveBase64(b64, filename, kind, created) {
  if (b64 == null || b64 === '') return null;
  const encoded = typeof b64 === 'string' ? b64.replace(/^data:[^,]*;base64,/i, '').replace(/\s/g, '') : '';
  const buf = Buffer.from(encoded, 'base64');
  if (!buf.length || !/^[a-zA-Z0-9+/_-]+={0,2}$/.test(encoded) || encoded.replace(/=+$/, '').length % 4 === 1) {
    throw Object.assign(new Error('Invalid media'), { code: 'MEDIA_INVALID' });
  }
  if (buf.length > 25 * 1024 * 1024) {
    throw Object.assign(new Error('Media too large'), { code: 'MEDIA_TOO_LARGE' });
  }
  const safe = String(filename).replace(/[^a-zA-Z0-9._-]/g, '_').slice(-160);
  const source = path.join(UPLOAD_DIR, randomUUID() + '-' + safe);
  const file = await fs.promises.open(source, 'wx');
  created.push(source);
  try { await file.writeFile(buf); } finally { await file.close(); }
  const view = await normalizeMedia(source, kind);
  created.push(view.path);
  return '/uploads/' + view.filename;
}

router.post('/drafts', checkKey, (req, res, next) => createDraft(req, res).catch(next));

async function createDraft(req, res) {
  const b = req.body || {};
  const draftId = typeof b.draftId === 'string' ? b.draftId.trim() : '';
  const familyId = parseInt(b.familyId, 10);
  if (!draftId) return res.status(400).json({ ok: false, error: 'draftId required' });
  if (!familyId) return res.status(400).json({ ok: false, error: 'familyId required' });

  const { rows: fam } = await db.query('SELECT id FROM families WHERE id=$1', [familyId]);
  if (!fam.length) return res.status(404).json({ ok: false, error: 'family not found' });

  const { rows: dup } = await db.query('SELECT id FROM memories WHERE bridge_draft_id=$1', [draftId]);
  if (dup.length) return res.json({ ok: true, memoryId: dup[0].id, duplicate: true });

  const created = [];
  let client, committing = false, discard = false;
  try {
    // Convertir antes de reservar una conexión o abrir la transacción.
    const photo = await saveBase64(b.photoBase64, b.photoFilename || 'photo.jpg', 'photo', created);
    const audio = await saveBase64(b.audioBase64, b.audioFilename || 'audio.ogg', 'audio', created);
    const story = b.text || b.story || '';
    const title = (b.title || '').trim() || story.split('\n')[0].slice(0, 80) || 'Recuerdo del asistente';
    client = await db.pool.connect();
    await client.query('BEGIN');
    const { rows } = await client.query(
      `INSERT INTO memories (family_id, title, story, transcription, place, memory_date, date_precision,
        photo_path, audio_path, status, bridge_draft_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,'pending',$10) ON CONFLICT (bridge_draft_id) DO NOTHING RETURNING id`,
      [familyId, title, story, b.transcription || '', (b.place || '').trim() || '',
       (b.date || '').trim() || null,
       ['exact', 'approx'].includes(b.datePrecision) ? b.datePrecision : 'unknown',
       photo, audio, draftId]
    );
    if (!rows.length) {
      const existing = await client.query('SELECT id FROM memories WHERE bridge_draft_id=$1', [draftId]);
      await client.query('ROLLBACK');
      return res.json({ ok: true, memoryId: existing.rows[0].id, duplicate: true });
    }
    const mid = rows[0].id;
    if (photo) {
      await client.query('INSERT INTO memory_photos (memory_id, photo_path, sort_order) VALUES ($1,$2,0)', [mid, photo]);
    }
    const names = Array.isArray(b.people) ? b.people : [];
    for (const raw of names) {
      const nm = String(raw || '').trim();
      if (!nm) continue;
      let pr = await client.query('SELECT id FROM persons WHERE family_id=$1 AND lower(name)=lower($2)', [familyId, nm]);
      let pid;
      if (pr.rows.length) pid = pr.rows[0].id;
      else {
        const ins = await client.query('INSERT INTO persons (family_id, name) VALUES ($1,$2) RETURNING id', [familyId, nm]);
        pid = ins.rows[0].id;
      }
      await client.query('INSERT INTO memory_people (memory_id, person_id) VALUES ($1,$2) ON CONFLICT DO NOTHING', [mid, pid]);
    }
    // Si se pierde la respuesta del COMMIT, los archivos ya podrían estar en uso.
    committing = true;
    const saved = await client.query('COMMIT');
    if (saved.command !== 'COMMIT') {
      committing = false;
      throw new Error('Draft not committed');
    }
    res.json({ ok: true, memoryId: mid, duplicate: false });
  } catch (err) {
    if (committing) discard = true;
    else if (client) {
      try { await client.query('ROLLBACK'); } catch { discard = true; }
    }
    if (/^MEDIA_/.test(err.code || '')) {
      const status = ['MEDIA_BUSY','MEDIA_TIMEOUT','MEDIA_ENGINE_MISSING'].includes(err.code)
        ? 503 : err.code === 'MEDIA_TOO_LARGE' ? 413 : 422;
      return res.status(status).json({ ok: false, error: err.code });
    }
    throw err;
  } finally {
    if (client) client.release(discard);
    if (!committing) {
      for (const f of created) await fs.promises.unlink(f).catch(() => console.warn('[bridge] limpieza pendiente'));
    }
  }
}

module.exports = router;
