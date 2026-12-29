'use strict';
const express = require('express');
const db = require('./db');
const { canWrite } = require('./mw');
const { generateStory, aiEnabled } = require('./ai');

const router = express.Router({ mergeParams: true });

async function withPeople(rows) {
  for (const m of rows) {
    const { rows: p } = await db.query(
      'SELECT p.name FROM persons p JOIN memory_people mp ON mp.person_id=p.id WHERE mp.memory_id=$1 AND p.family_id=$2 ORDER BY p.name', [m.id, m.family_id]);
    m.people_names = p.map((x) => x.name).join(', ');
  }
  return rows;
}

function memIds(body) {
  let ids = body.memory_ids || [];
  if (!Array.isArray(ids)) ids = [ids];
  return ids.map((x) => parseInt(x, 10)).filter(Boolean);
}

router.get('/', async (req, res) => {
  const { rows } = await db.query(
    `SELECT s.*, u.name AS author FROM stories s LEFT JOIN users u ON u.id = s.created_by
     WHERE s.family_id=$1 ORDER BY s.created_at DESC`, [req.family.id]);
  res.render('view-layout', {
    page: 'view-stories', title: req.t('stories'),
    family: req.family, membership: req.membership, stories: rows,
    canWrite: ['admin', 'collaborator'].includes(req.membership.role),
  });
});

// Mostrar todas las opciones también después de generar, con las fuentes aún editables.
async function renderStoryForm(req, res, selected = [], generated = null) {
  const { rows: memories } = await db.query(
    'SELECT id, title, memory_date, date_precision FROM memories WHERE family_id=$1 ORDER BY memory_date NULLS LAST, id',
    [req.family.id]);
  res.render('view-layout', {
    page: 'view-story-new', family: req.family, membership: req.membership, memories,
    ai: aiEnabled(), selected, generated,
    title: req.body?.title || '', content: generated || req.body?.content || '',
  });
}

router.get('/new', canWrite, (req, res, next) => renderStoryForm(req, res).catch(next));

router.post('/generate', canWrite, async (req, res, next) => {
  try {
    const ids = memIds(req.body);
    const { rows } = await db.query(
      'SELECT * FROM memories WHERE family_id=$1 AND id = ANY($2) ORDER BY memory_date NULLS LAST, id',
      [req.family.id, ids]);
    let generated = null;
    if (rows.length && aiEnabled()) {
      await withPeople(rows);
      generated = await generateStory(rows, req.lang);
    }
    await renderStoryForm(req, res, rows.map(m => m.id), generated);
  } catch (err) {
    next(err);
  }
});

// Guardar solo los recuerdos de esta familia que siguen marcados.
router.post('/', canWrite, async (req, res, next) => {
  try {
    const ids = memIds(req.body);
    const title = (req.body.title || '').trim() || (req.lang === 'en' ? 'Untitled story' : 'Historia sin título');
    const content = (req.body.content || '').trim();
    if (!content) {
      res.status(422);
      res.locals.flash = req.t('content_label') + ' ' + req.t('required');
      return await renderStoryForm(req, res, ids);
    }
    const { rows: mems } = await db.query(
      'SELECT id, title FROM memories WHERE family_id=$1 AND id = ANY($2) ORDER BY memory_date NULLS LAST, id',
      [req.family.id, ids]);
    const sources = mems.map((m) => ({ id: m.id, title: m.title }));
    const { rows } = await db.query(
      'INSERT INTO stories (family_id, title, content, sources, created_by) VALUES ($1,$2,$3,$4,$5) RETURNING id',
      [req.family.id, title, content, JSON.stringify(sources), req.session.user.id]
    );
    req.session.flash = req.t('story_created');
    res.redirect(`/families/${req.family.id}/stories/${rows[0].id}`);
  } catch (err) {
    next(err);
  }
});

router.get('/:sid', async (req, res) => {
  const { rows } = await db.query(
    `SELECT s.*, u.name AS author FROM stories s LEFT JOIN users u ON u.id = s.created_by
     WHERE s.id=$1 AND s.family_id=$2`, [req.params.sid, req.family.id]);
  if (!rows.length) return res.status(404).render('view-layout', { page: 'view-error', title: '404', message: req.t('not_found') });
  res.render('view-layout', {
    page: 'view-story-show', title: rows[0].title,
    family: req.family, membership: req.membership, story: rows[0],
  });
});

module.exports = router;
