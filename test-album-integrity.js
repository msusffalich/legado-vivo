'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const ejs = require('ejs');
const { memoryDateLabel } = require('./album-media');
const { prepareAlbumHTML } = require('./album-html');
const { t } = require('./i18n');

test('L05: memory dates require valid values and explicit precision', () => {
  for (const lang of ['es', 'en']) {
    const label = (memory_date, date_precision) => memoryDateLabel({ memory_date, date_precision }, lang);
    for (const [value, precision] of [
      ['1901-03-10', 'unknown'], ['1901-03-10', undefined], [null, 'exact'],
      ['2023-02-29', 'exact'], ['2022-10', 'approx'], [new Date(NaN), 'exact'],
    ]) assert.equal(label(value, precision), t(lang, 'no_date'));
    const exact = label('2024-02-29', 'exact');
    assert.match(exact, /2024/);
    assert.equal(label(new Date(2024, 1, 29), 'exact'), exact);
    assert.equal(label('2024-02-29', 'approx'), (lang === 'en' ? 'c. ' : 'aprox. ') + exact);
  }
});

test('HTML preserves repeated items in order and excludes pending memories', async () => {
  const complete = { kind: 'memory', memory: {
    family_id: 1, id: 1, status: 'complete', title: 'Incluido', memory_date: '1901-05-12', date_precision: 'unknown',
  } };
  const pending = { kind: 'memory', memory: { family_id: 1, id: 2, status: 'pending', title: 'PendienteXYZ' } };
  const { entries } = await prepareAlbumHTML({
    family: { id: 1, name: 'Demo' }, album: { title: 'Viaje' },
    items: [complete, pending, { kind: 'story', title: 'Intermedio', text: 'Texto' }, complete],
  });
  const html = entries[0].data.toString();
  assert.doesNotMatch(html, /PendienteXYZ|1901-05-12|de 1901/);
  assert.match(html, /<h2>Incluido<\/h2>[\s\S]+Intermedio[\s\S]+<h2>Incluido<\/h2>/);
});

test('L08: family and memory pages agree on who can create memories', async () => {
  for (const role of ['admin', 'collaborator', 'reader']) {
    const canWrite = role !== 'reader';
    for (const page of ['view-family.ejs', 'view-memories.ejs']) {
      const html = await ejs.renderFile(path.join(__dirname, page), {
        family: { id: 1 }, membership: { role }, recent: [], memories: [], canWrite,
        roleName: value => value, t: key => key,
      });
      assert.equal(html.includes('href="/families/1/memories/new"'), canWrite, role + ' ' + page);
    }
  }
});
