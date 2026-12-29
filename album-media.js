'use strict';
const fs = require('node:fs/promises');
const path = require('node:path');

const { memDateISO } = require('./sidecar');
const { t } = require('./i18n');

// A stored date can be a placeholder. Only report known precision in exports.
function memoryDateLabel(m, lang) {
  if (!['exact', 'approx'].includes(m.date_precision)) return t(lang, 'no_date');
  let value = m.memory_date;
  if (value instanceof Date && Number.isFinite(value.getTime())) {
    // PostgreSQL DATE is decoded at local midnight.
    value = [String(value.getFullYear()).padStart(4, '0'),
      String(value.getMonth() + 1).padStart(2, '0'), String(value.getDate()).padStart(2, '0')].join('-');
  }
  const iso = memDateISO({ memory_date: value });
  if (!iso) return t(lang, 'no_date');
  const label = new Date(iso + 'T12:00:00Z').toLocaleDateString(lang === 'en' ? 'en-US' : 'es-ES',
    { year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC' });
  return m.date_precision === 'approx' ? (lang === 'en' ? 'c. ' : 'aprox. ') + label : label;
}

// Legacy rows may only have a cover; modern rows can repeat it in the gallery.
function paths(m, kind) {
  const first = m[kind + '_path'];
  const batch = m[kind + '_paths'] || [];
  return [...new Set([first, ...batch].filter(Boolean))];
}

function visuals(m) {
  return ['photo', 'video'].flatMap(kind => paths(m, kind).map((value, i) =>
    ({ kind, value, index: i + 1 })));
}

async function localFile(value, dir = process.env.UPLOAD_DIR || path.join(__dirname, 'uploads')) {
  if (typeof value !== 'string' || !/^\/uploads\/[^/\\\0]+$/.test(value)) return null;
  try {
    const root = await fs.realpath(dir);
    const file = path.join(root, path.basename(value));
    if (path.dirname(file) !== root || !(await fs.lstat(file)).isFile()) return null;
    await fs.access(file, fs.constants.R_OK);
    return file;
  } catch (err) {
    if (['ENOENT','EACCES','ENOTDIR','ELOOP'].includes(err.code)) return null;
    throw err;
  }
}

module.exports = { paths, visuals, localFile, memoryDateLabel };
