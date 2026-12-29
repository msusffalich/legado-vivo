'use strict';
// Portable HTML albums. No remote fetches, extra packages, or database writes.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { spawn, execFile } = require('node:child_process');
const probe = require('node:util').promisify(execFile);
const ejs = require('ejs');
const { visuals, localFile, memoryDateLabel } = require('./album-media');
const { themeOf } = require('./album-themes');

const escapeHtml = (v) => String(v == null ? '' : v).replace(/[&<>"']/g, c =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
const textBlock = (text) => text ? `<div class="prose">${escapeHtml(text)}</div>` : '';
const WORDS = {
  es: {
    album: 'Álbum multimedia', contents: 'Contenido', narrative: 'Nuestra historia',
    memory: 'Recuerdo', story: 'Historia', photo: 'Foto', video: 'Video', audio: 'Audio',
    document: 'Documento', people: 'Personas', transcript: 'Transcripción',
    documentText: 'Texto del documento', ai: 'Comentario de IA',
    open: 'Abrir archivo', external: 'Abrir enlace original (requiere internet)',
    missing: 'Archivo no disponible en esta copia', notes: 'Archivos y enlaces',
    help: 'Extrae todo el ZIP y abre album.html en tu navegador. Conserva la carpeta medios junto a album.html para ver los archivos sin conexión.',
    playback: 'Pulsa reproducir para escuchar el audio original del video. Abre este archivo en un navegador, no en una vista previa de documentos.',
    offline: 'Los archivos incluidos se pueden abrir sin conexión. Los enlaces originales necesitan internet.',
    top: 'Volver a la portada', noDate: 'Sin fecha', by: 'Por',
  },
  en: {
    album: 'Multimedia album', contents: 'Contents', narrative: 'Our story',
    memory: 'Memory', story: 'Story', photo: 'Photo', video: 'Video', audio: 'Audio',
    document: 'Document', people: 'People', transcript: 'Transcript',
    documentText: 'Document text', ai: 'AI comment', open: 'Open file',
    external: 'Open original link (internet required)', missing: 'File unavailable in this copy',
    notes: 'Files and links', help: 'Extract the entire ZIP and open album.html in your browser. Keep the medios folder next to album.html to view the files offline.',
    playback: 'Press play to hear the original video audio. Open this file in a browser, not a document preview.',
    offline: 'Included files work offline. Original links require internet.',
    top: 'Back to cover', noDate: 'No date', by: 'By',
  },
};

function externalUrl(value) {
  try {
    const url = new URL(value);
    return ['http:', 'https:'].includes(url.protocol) && !url.username && !url.password ? url.href : '';
  } catch { return ''; }
}

function dateLabel(value, lang, approx) {
  const iso = value instanceof Date ? (isNaN(value) ? '' : value.toISOString().slice(0, 10)) : String(value || '').slice(0, 10);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(iso)) return WORDS[lang].noDate;
  const date = new Date(iso + 'T12:00:00Z');
  if (isNaN(date)) return WORDS[lang].noDate;
  return (approx ? (lang === 'en' ? 'c. ' : 'aprox. ') : '') + date.toLocaleDateString(lang === 'en' ? 'en-US' : 'es-PE', {
    year: 'numeric', month: 'long', day: 'numeric', timeZone: 'UTC',
  });
}

// Only reuse legacy files whose container, codecs and metadata are suitable.
// Keep the conversion path on uncertain results, e.g. if ffprobe is unavailable.
async function portableMedia(source, kind) {
  const ext = path.extname(source).toLowerCase();
  try {
    if (kind === 'photo') {
      if (!['.jpg', '.jpeg'].includes(ext)) return false;
      const info = await require('sharp')(source).metadata();
      return info.format === 'jpeg' && info.space === 'srgb' &&
        !info.exif && !info.iptc && !info.xmp && !info.comments?.length;
    }
    if (ext !== (kind === 'video' ? '.mp4' : '.mp3')) return false;
    const { stdout } = await probe(process.env.FFPROBE_PATH || 'ffprobe', [
      '-v', 'error', '-protocol_whitelist', 'file', '-format_whitelist', kind === 'video' ? 'mov' : 'mp3',
      '-show_entries', 'format=format_name:format_tags:stream=codec_type,codec_name,codec_tag_string,profile,pix_fmt,channels:stream_tags:stream_side_data=side_data_type',
      '-of', 'json', source
    ], { timeout: 10000, maxBuffer: 65536, killSignal: 'SIGKILL' });
    const { streams, format } = JSON.parse(stdout);
    // Do not newly include private tags such as location or artist in exports.
    const technical = new Set(['major_brand','minor_version','compatible_brands','encoder','language','handler_name','vendor_id']);
    if ([format, ...streams].some(item => item.side_data_list?.length ||
        Object.keys(item.tags || {}).some(key => !technical.has(key)))) return false;
    const audio = streams.filter(s => s.codec_type === 'audio');
    if (kind === 'audio') return format.format_name === 'mp3' && streams.length === 1 && audio[0]?.codec_name === 'mp3';
    const video = streams.find(s => s.codec_type === 'video');
    return ['isom','iso2','mp41','mp42','avc1'].includes(format.tags?.major_brand) &&
      video?.codec_name === 'h264' && video.codec_tag_string === 'avc1' && video.pix_fmt === 'yuv420p' &&
      streams.length === 1 + audio.length && audio.length <= 1 &&
      audio.every(a => a.codec_name === 'aac' && a.profile === 'LC' && a.channels <= 2);
  } catch {
    return false;
  }
}

// Serialize conversion work to avoid exhausting the production server.
let conversionQueue = Promise.resolve();
function convertMedia(source, kind) {
  const task = conversionQueue.catch(() => {}).then(async () => {
    const dir = await fs.promises.mkdtemp(path.join(os.tmpdir(), 'legado-html-'));
    const ext = kind === 'photo' ? '.jpg' : kind === 'audio' ? '.mp3' : '.mp4';
    const output = path.join(dir, 'media' + ext);
    try {
      // Older HEIC originals also need the dedicated decoder used on upload.
      const heic = kind === 'photo' && /\.(heic|heif|hif)$/i.test(source);
      const binary = heic ? process.execPath : process.env.FFMPEG_PATH || require('ffmpeg-static');
      const args = ['-hide_banner', '-loglevel', 'error', '-nostdin', '-protocol_whitelist', 'file,pipe', '-i', source];
      if (kind === 'photo') args.push('-frames:v', '1', '-vf', 'scale=1920:1920:force_original_aspect_ratio=decrease', '-q:v', '2', '-threads', '1');
      else if (kind === 'audio') args.push('-vn', '-c:a', 'libmp3lame', '-b:a', '160k', '-ac', '2');
      else args.push('-map', '0:v:0', '-map', '0:a:0?', '-vf', 'scale=1280:1280:force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1',
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p', '-threads', '2',
        '-c:a', 'aac', '-b:a', '160k', '-ac', '2', '-movflags', '+faststart');
      args.push('-map_metadata', '-1', '-y', output);
      await new Promise((resolve, reject) => {
        const command = heic
          ? ['--max-old-space-size=512', path.join(__dirname, 'media-photo-worker.js'), source, output]
          : args;
        const child = spawn(binary, command, { stdio: ['ignore', 'ignore', 'pipe'] });
        let detail = '';
        child.stderr.on('data', chunk => { detail = (detail + chunk).slice(-1500); });
        const timer = setTimeout(() => child.kill('SIGKILL'), 180000);
        child.once('error', err => { clearTimeout(timer); reject(err); });
        child.once('close', code => {
          clearTimeout(timer);
          if (code === 0) resolve();
          else { const err = new Error('Media conversion failed: ' + detail); err.code = 'MEDIA_CONVERSION_FAILED'; reject(err); }
        });
      });
      const info = await fs.promises.stat(output);
      if (info.size > 80 * 1024 * 1024) { const err = new Error('Embedded media too large'); err.code = 'ALBUM_TOO_LARGE'; throw err; }
      return { data: await fs.promises.readFile(output), mime: kind === 'photo' ? 'image/jpeg' : kind === 'audio' ? 'audio/mpeg' : 'video/mp4' };
    } finally { await fs.promises.rm(dir, { recursive: true, force: true }); }
  });
  conversionQueue = task.then(() => undefined, () => undefined);
  return task;
}

// Read only basename paths inside UPLOAD_DIR; reject traversal and escaping symlinks.
async function prepareAlbumHTML({ family, album, items, lang = 'es', uploadDir }) {
  lang = lang === 'en' ? 'en' : 'es';
  const w = WORDS[lang], e = escapeHtml;
  let embeddedBytes = 0;
  // Inline data is rendered once per occurrence, even when conversion is cached.
  function reserveEmbedded(bytes) {
    embeddedBytes += bytes;
    if (embeddedBytes > 120 * 1024 * 1024) {
      throw Object.assign(new Error('Embedded album too large'), { code: 'ALBUM_TOO_LARGE' });
    }
  }
  const entries = [], copied = new Map(), notes = [], pages = [];
  const allowed = new Set(['.jpg','.jpeg','.png','.webp','.gif','.avif','.heic','.mp4','.m4v','.mov','.webm','.ogv','.avi','.mkv','.mp3','.wav','.m4a','.ogg','.oga','.aac','.flac','.pdf','.txt','.md','.docx']);
  async function mediaFile(value, kind) {
    try {
      const source = await localFile(value, uploadDir);
      if (!source) return null;
      const key = source + ':' + kind;
      if (copied.has(key)) {
        const hit = copied.get(key);
        reserveEmbedded(hit.bytes);
        return hit.value;
      }
      const stat = await fs.promises.stat(source);
      if (!stat.isFile()) return null;
      await fs.promises.access(source, fs.constants.R_OK);
      // Files produced by media-normalize already use browser-compatible codecs.
      // Stream them as ZIP entries without transcoding or holding base64 in RAM.
      const ready = { photo: '.view.jpg', video: '.view.mp4', audio: '.view.mp3' };
      if (kind !== 'document' && !source.toLowerCase().endsWith(ready[kind]) && !await portableMedia(source, kind)) {
        const converted = await convertMedia(source, kind).catch(err => { if (err.code !== 'ALBUM_TOO_LARGE') err.code = 'MEDIA_CONVERSION_FAILED'; throw err; });
        const prefix = 'data:' + converted.mime + ';base64,';
        const bytes = prefix.length + 4 * Math.ceil(converted.data.length / 3);
        reserveEmbedded(bytes);
        const uri = prefix + converted.data.toString('base64');
        copied.set(key, { value: uri, bytes });
        return uri;
      }
      const ext = path.extname(source).toLowerCase();
      const label = { photo: 'foto', video: 'video', audio: 'audio', document: 'archivo' }[kind];
      const name = `medios/${label}-${String(entries.length + 1).padStart(4, '0')}${allowed.has(ext) ? ext : '.bin'}`;
      entries.push({ name, path: source, size: stat.size });
      copied.set(key, { value: name, bytes: 0 });
      return name;
    } catch (err) {
      if (['ENOENT','EACCES','ENOTDIR','ELOOP'].includes(err.code)) return null;
      throw err;
    }
  }
  const eligible = m => m && String(m.family_id) === String(family.id)
    && (m.status === undefined || m.status === 'complete');
  const memories = items.filter(it => it.kind === 'memory' && eligible(it.memory));
  const total = memories.length;
  const en = lang === 'en';
  const page = (type, title, content) => pages.push({type, title, content});
  page('cover', en ? 'Cover' : 'Portada', '');
  if (album.narrative && album.narrative.trim()) {
    page('story', w.narrative, textBlock(album.narrative));
  }
  async function display(m, title, kind, value, index) {
    const src = await mediaFile(value, kind);
    const label = e(w[kind] + (index ? ' ' + index : ''));
    if (!src) {
      const original = externalUrl(m[kind + '_url']);
      const warning = title + ' — ' + w[kind] + ' · ' + w.missing;
      notes.push(warning);
      return `<p class="notice">${label} · ${e(w.missing)}${original ? ' <a target="_blank" rel="noopener noreferrer" href="' + e(original) + '">' + e(w.external) + '</a>' : ''}</p>`;
    }
    if (kind === 'document') return `<p><a class="file" download="${e(path.basename(src))}" href="${src}">${e(w.document)} · ${e(m.doc_name || w.open)}</a></p>`;
    if (kind === 'audio') return `<audio controls preload="none" aria-label="${label}" src="${src}"></audio>`;
    const alt = e(title) + ' · ' + label;
    const content = kind === 'photo'
      ? `<button class="enlarge" aria-label="${en ? 'Enlarge' : 'Ampliar'} · ${alt}"><img alt="${alt}" loading="lazy" src="${src}"></button>`
      : `<video controls playsinline preload="metadata" aria-label="${alt}" src="${src}"></video>`;
    return `<figure>${content}<figcaption>${label}</figcaption></figure>`;
  }
  let number = 0;
  for (const item of items) {
    if (item.kind === 'story') {
      page('story', item.title || w.story, textBlock(item.text));
      continue;
    }
    const m = item.memory;
    if (!eligible(m)) continue;
    number++;
    const title = m.title || w.memory + ' ' + number;
    const frames = [];
    for (const asset of visuals(m)) frames.push(await display(m, title, asset.kind, asset.value, asset.index));
    const extras = [];
    for (const kind of ['photo','video']) {
      if (m[kind + '_url'] && !m[kind + '_path'] && !m[kind + '_paths']?.length)
        extras.push(await display(m, title, kind, null));
    }
    if (m.audio_path) extras.push(await display(m, title, 'audio', m.audio_path));
    if (m.doc_path) extras.push(await display(m, title, 'document', m.doc_path));
    const meta = [memoryDateLabel(m, lang), m.place].filter(Boolean).join(' · ');
    const caption = `<p class="eyebrow">${e(w.memory)} ${number} ${en ? 'of' : 'de'} ${total}</p><h2>${e(title)}</h2>`;
    const detail = (key, value) => value ? `<h3>${e(w[key])}</h3>${textBlock(value)}` : '';
    page('memory', title, (frames[0] || '') + caption +
      `<p class="meta">${e(meta)}</p>` +
      (m.people_names ? `<p class="meta">${e(w.people)} · ${e(m.people_names)}</p>` : '') +
      extras.join('') + textBlock(m.story) + detail('transcript',m.transcription) +
      detail('documentText',m.doc_text) + detail('ai',m.ai_comment));
    // Follow drawMemory in pdfgen: lead frame and narrative, then pairs in order.
    for (let i=1; i<frames.length; i+=2) {
      const pair = frames.slice(i,i+2);
      page(pair.length === 1 ? 'gallery solo' : 'gallery', title, caption + pair.join(''));
    }
  }
  const theme = themeOf(album.theme);
  const html = await ejs.renderFile(path.join(__dirname, 'album-reader.ejs'), {
    theme, pages, album, family, lang, en, w, total, date: dateLabel(album.created_at,lang)
  });
  const instructions = `${album.title}\n\n${w.help}\n\n${w.offline}\n${w.playback}\n` + (notes.length ? `\n${w.notes}:\n${notes.join('\n')}\n` : '');
  entries.unshift({ name: 'album.html', data: Buffer.from(html, 'utf8') }, { name: 'LEEME-README.txt', data: Buffer.from(instructions, 'utf8') });
  // ZIP32 has a 4 GiB boundary. Fail before sending headers, rather than corrupting a download.
  const size = zipSize(entries);
  return { entries, size, notes };
}

const CRC_TABLE = Uint32Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let i = 0; i < 8; i++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function zipSize(entries) {
  const total = entries.reduce((sum, entry) => sum + (entry.data ? entry.data.length : entry.size) + 92 + 2 * Buffer.byteLength(entry.name), 22);
  if (entries.length >= 65535 || !Number.isSafeInteger(total) || total >= 0xffffffff) {
    const err = new Error('Album exceeds ZIP32 limit'); err.code = 'ALBUM_TOO_LARGE'; throw err;
  }
  return total;
}

// ZIP STORE + data descriptors: stream videos with bounded memory and backpressure.
// The central directory and CRC32 make the archive readable by standard unzip tools.
async function* albumZip(entries) {
  zipSize(entries);
  let offset = 0;
  const directory = [];
  for (const entry of entries) {
    const name = Buffer.from(entry.name, 'utf8');
    const header = Buffer.alloc(30);
    header.writeUInt32LE(0x04034b50, 0); header.writeUInt16LE(20, 4);
    header.writeUInt16LE(0x0808, 6); header.writeUInt16LE(33, 12); // UTF-8, descriptor, 1980-01-01
    header.writeUInt16LE(name.length, 26);
    const start = offset;
    yield header; yield name; offset += header.length + name.length;
    let crc = 0xffffffff, bytes = 0;
    const source = entry.data ? [entry.data] : fs.createReadStream(entry.path);
    for await (const chunk of source) {
      for (let i = 0; i < chunk.length; i++) crc = CRC_TABLE[(crc ^ chunk[i]) & 255] ^ (crc >>> 8);
      bytes += chunk.length;
      if (bytes > (entry.data ? entry.data.length : entry.size)) throw new Error('Media changed during export');
      yield chunk; offset += chunk.length;
    }
    if (bytes !== (entry.data ? entry.data.length : entry.size)) throw new Error('Media changed during export');
    crc = (crc ^ 0xffffffff) >>> 0;
    const descriptor = Buffer.alloc(16);
    descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
    descriptor.writeUInt32LE(bytes, 8); descriptor.writeUInt32LE(bytes, 12);
    yield descriptor; offset += 16;
    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
    central.writeUInt16LE(0x0808, 8); central.writeUInt16LE(33, 14);
    central.writeUInt32LE(crc, 16); central.writeUInt32LE(bytes, 20); central.writeUInt32LE(bytes, 24);
    central.writeUInt16LE(name.length, 28); central.writeUInt32LE(start, 42);
    directory.push(central, name);
  }
  const centralOffset = offset;
  for (const chunk of directory) { yield chunk; offset += chunk.length; }
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(offset - centralOffset, 12); end.writeUInt32LE(centralOffset, 16);
  yield end;
}

// Only replace generated media attributes. User text is HTML-escaped before rendering.
// Calculate Content-Length first, then encode one file at a time with backpressure.
function standaloneHTML(entries) {
  const files = new Map(entries.filter(x => x.path).map(x => [x.name, x]));
  const html = entries[0].data.toString('utf8');
  const chunks = [];
  let pos = 0, length = 0;
  function literal(value) {
    const bytes = Buffer.from(value);
    length += bytes.length;
    chunks.push(bytes);
  }
  for (const match of html.matchAll(/ (?:src|href)="(medios\/[a-z]+-\d+\.[a-z0-9]+)"/g)) {
    const file = files.get(match[1]);
    if (!file) throw new Error('Missing album asset');
    const mime = file.name.startsWith('medios/video-') ? 'video/mp4'
      : file.name.startsWith('medios/foto-') ? 'image/jpeg'
      : file.name.startsWith('medios/audio-') ? 'audio/mpeg' : 'application/octet-stream';
    const start = match.index + match[0].indexOf(match[1]);
    literal(html.slice(pos, start) + 'data:' + mime + ';base64,');
    length += 4 * Math.ceil(file.size / 3);
    chunks.push(file);
    pos = start + match[1].length;
  }
  literal(html.slice(pos));
  async function* stream() {
    for (const part of chunks) {
      if (Buffer.isBuffer(part)) { yield part; continue; }
      let left = Buffer.alloc(0), bytes = 0;
      for await (const data of fs.createReadStream(part.path, { highWaterMark: 96 * 1024 })) {
        bytes += data.length;
        if (bytes > part.size) throw new Error('Album asset changed');
        const buf = left.length ? Buffer.concat([left,data]) : data;
        const end = buf.length - buf.length % 3;
        if (end) yield Buffer.from(buf.toString('base64',0,end),'ascii');
        left = buf.subarray(end);
      }
      if (bytes !== part.size) throw new Error('Album asset changed');
      if (left.length) yield Buffer.from(left.toString('base64'),'ascii');
    }
  }
  return { length, stream };
}

module.exports = { portableMedia, prepareAlbumHTML, albumZip, standaloneHTML };
