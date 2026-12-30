'use strict';
const express = require('express');
const multer = require('multer');
const { randomBytes } = require('node:crypto');
const db = require('./db');
const { requireAuth, loadFamily, canWrite: memberCanWrite } = require('./mw');
const { store, lookup, digest, Invalid, ID, UUID, MAX } = require('./muse-drafts');
const family = require('./muse-family');
const remote = express.Router();
const inbox = express.Router();
const base = (process.env.APP_URL || (process.env.RAILWAY_PUBLIC_DOMAIN ? 'https://'+process.env.RAILWAY_PUBLIC_DOMAIN : '')).replace(/\/+$/, '');
const wrap = fn => (req,res,next) => Promise.resolve(fn(req,res,next)).catch(next);
const schema = (props, required=[]) => ({ type:'object', properties:props, required, additionalProperties:false });
const text = maxLength => ({ type:'string', maxLength });
const solicitud = { ...text(100), pattern:ID.source, description:'Referencia aleatoria única por envío. Reutilízala solo para reintentar la misma entrega.' };
const file = schema({nombre:text(255),base64:text(24*1024*1024)},['nombre','base64']);
const tools = [
  { name:'estado_legado', description:'Comprueba la conexión personal sin guardar datos.',inputSchema:schema({}),annotations:{readOnlyHint:true} },
  { name:'crear_borrador', description:'Guarda un borrador privado en Legado a petición del usuario. No comparte con familiares. Envía solo adjuntos reales mediante el cliente, nunca inventes ni transcribas base64. Usa archivos para fotos, videos completos, nota de voz y documento. Nunca sustituyas un video por una foto. Si faltan adjuntos, no hagas un envío parcial, usa esperaFotos=true y muestra el enlace privado para completarlos.',
    annotations:{readOnlyHint:false,destructiveHint:false,idempotentHint:true,openWorldHint:false},
    inputSchema:schema({solicitud,titulo:text(200),relato:text(12000),lugar:text(200),fecha:{...text(10),description:'AAAA-MM-DD. Omite si se desconoce.'},
      esperaFotos:{type:'boolean'}, fotos:{ type:'array',maxItems:10,items:file },
      archivos:{type:'array',maxItems:12,items:file}
    },['solicitud','titulo']) },
  { name:'resultado_legado',description:'Consulta el recibo del envío por referencia. No devuelve contenido privado.',
    inputSchema:schema({solicitud},['solicitud']),annotations:{readOnlyHint:true} },
  ...family.tools
];
function receipt(r) {
  if (!r) return { estado:'sin_registro',guardado:false };
  return { solicitud:r.request_id, estado:r.wants_photos && !r.photo_count && !r.video_count && !r.audio_count && !r.doc_count ? 'faltan_fotos':'borrador_privado',
    guardado:true, fotosRecibidas:r.photo_count, videosRecibidos:r.video_count, audiosRecibidos:r.audio_count, documentosRecibidos:r.doc_count, yaExistia:!!r.repeated, compartido:false, enlace:base+'/muse/d/'+r.id };
}
function noCache(req,res,next) {
  res.set({'Cache-Control':'private, no-store','Referrer-Policy':'no-referrer','X-Content-Type-Options':'nosniff','X-Frame-Options':'DENY'});
  next();
}
function limitBody(req,res,next) {
  const length = Number(req.headers['content-length']);
  if (!Number.isSafeInteger(length) || length <= 0 || length > MAX + 131072) return res.sendStatus(413);
  next();
}
const photos = multer({ storage:multer.memoryStorage(),limits:{fileSize:MAX,files:12,fields:8,fieldSize:50000},
  fileFilter:(_req,f,cb)=>['archivos','fotos'].includes(f.fieldname)?cb(null,true):cb(new Invalid('Usa el campo archivos.'))
}).any();
const canWrite = "EXISTS (SELECT 1 FROM memberships WHERE user_id=$1 AND role IN ('admin','collaborator'))";
remote.use(noCache);
remote.use(wrap(async (req,res,next) => {
  if (!base) return res.sendStatus(503);
  if (req.method !== 'POST') return res.set('Allow','POST').sendStatus(405);
  if (req.get('origin') && req.get('origin') !== base) return res.sendStatus(403);
  const match = /^Bearer (lv_[A-Za-z0-9_-]{43})$/i.exec(req.get('authorization') || '');
  const key = match && digest(match[1]);
  const account = key && (await db.query(`SELECT owner_id,membership_id FROM muse_connections c WHERE digest=$1 AND expires_at>now()
    AND EXISTS (SELECT 1 FROM memberships m WHERE m.user_id=c.owner_id AND role IN ('admin','collaborator'))`,[key])).rows[0];
  if (!account) return res.set('WWW-Authenticate','Bearer realm="Legado"').status(401).json({error:'unauthorized'});
  req.muse = {owner:account.owner_id,key,member:account.membership_id};
  next();
}));
const failure = e => e instanceof Invalid ? e.message : 'No se confirmó la operación. Consulta resultado_legado antes de reintentar.';
remote.post('/envios',limitBody,photos,wrap(async (req,res) => {
  if (!req.files?.length || req.body.fotos || req.body.archivos) throw new Invalid('Se requieren archivos en el campo archivos.');
  res.json(receipt(await store(req.muse.owner,req.body,req.files,req.muse.key)));
}));
remote.post('/mcp',express.json({limit:'24mb',inflate:false}),wrap(async (req,res) => {
  const m = req.body || {};
  const id = typeof m.id === 'string' || Number.isSafeInteger(m.id) ? m.id : null;
  const error = (code,message) => res.json({jsonrpc:'2.0',id,error:{code,message}});
  const ok = result => res.json({jsonrpc:'2.0',id,result});
  if (m.jsonrpc !== '2.0' || typeof m.method !== 'string') return error(-32600,'Invalid request');
  if (m.id === undefined && m.method.startsWith('notifications/')) return res.status(202).end();
  if (id === null) return error(-32600,'Invalid request');
  if (m.method === 'initialize') {
    const versions = ['2025-11-25','2025-06-18','2025-03-26'];
    const version = m.params?.protocolVersion;
    return ok({ protocolVersion:versions.includes(version) ? version : versions[0],
      capabilities:{tools:{listChanged:false}},serverInfo:{name:'Legado',version:'2.0.0'} });
  }
  if (m.method === 'ping') return ok({});
  if (m.method === 'tools/list') return ok({tools});
  if (m.method !== 'tools/call') return error(-32601,'Method not found');
  const {name,arguments:a={}} = m.params || {};
  if (!tools.some(t=>t.name===name) || !a || Array.isArray(a) || typeof a !== 'object') return error(-32602,'Invalid params');
  const {owner,key} = req.muse;
  try {
    let result;
    if (name === 'estado_legado') {
      const f = await family.scope(req.muse);
      result = {conectado:true,accesoFamiliar:!!f,familia:f?.name,configurar:base+'/muse',
        permiso:f?'Borradores, consultas, selecciones privadas y enlaces con sesión. Sin edición ni publicación.':'Solo crear borradores privados y consultar sus recibos',
        maxFotos:10,maxFotosYVideos:10,maxAudios:1,maxDocumentos:1,maxMiB:16,
        formatos:'JPG PNG HEIC HEIF WebP AVIF · MP4 MOV M4V WebM · MP3 M4A AAC OGG WAV · PDF DOCX TXT MD',
        envioDeArchivos:'POST multipart/form-data en /api/muse/envios con la misma autenticación, solicitud, titulo y originales en archivos. Nunca sustituyas un video por una foto. Si faltan archivos, crea sin adjuntos con esperaFotos y muestra el enlace.'};
    } else if (name === 'resultado_legado') {
      if (Object.keys(a).length!==1 || typeof a.solicitud!=='string' || !ID.test(a.solicitud)) throw new Invalid('Referencia inválida.');
      result = receipt(await lookup(owner,a.solicitud));
     } else if (name === 'crear_borrador') result = receipt(await store(owner,a,null,key));
    else result = await family.run(req.muse,name,a,base);
    return ok({content:[{type:'text',text:JSON.stringify(result)}],isError:false});
  } catch (e) { return ok({content:[{type:'text',text:failure(e)}],isError:true}); }
}));
remote.use((err,req,res,next) => {
  const invalid = err instanceof multer.MulterError || err instanceof Invalid || err.status === 400;
  res.status(err.status === 413 ? 413 : invalid ? 400 : 500).json({error:invalid && !(err instanceof Invalid) ? 'Solicitud no válida.' : failure(err)});
});

inbox.use(noCache,requireAuth,(req,res,next) => {
  if (!req.session.museCsrf) req.session.museCsrf = randomBytes(24).toString('hex');
  res.locals.csrf = req.session.museCsrf;
  res.locals.endpoint = base+'/api/muse/mcp';
  next();
});
function verify(req,res,next) {
  if (!req.session.museCsrf || req.body?.csrf !== req.session.museCsrf) return res.sendStatus(403);
  next();
}
async function index(req,res,secret) {
  const owner = req.session.user.id;
  const account = (await db.query(`SELECT ${canWrite} AS writer,
    (SELECT membership_id FROM muse_connections WHERE owner_id=$1 AND expires_at>now()) AS chosen,
    (SELECT expires_at FROM muse_connections WHERE owner_id=$1 AND expires_at>now()) AS expiry`,[owner])).rows[0];
  const families = (await db.query(`SELECT m.id,f.name FROM memberships m JOIN families f ON m.family_id=f.id
    WHERE m.user_id=$1 AND m.role IN ('admin','collaborator') ORDER BY f.name`,[owner])).rows;
  const selections = (await db.query(`SELECT a.id,a.title,m.family_id,f.name FROM muse_albums a
    JOIN memberships m ON m.id=a.membership_id JOIN families f ON m.family_id=f.id
    WHERE m.user_id=$1 AND m.role IN ('admin','collaborator') ORDER BY a.created_at DESC`,[owner])).rows;
  const drafts = (await db.query(`SELECT id,title,photo_count,video_count,audio_count,doc_count,created_at,wants_photos,
    (SELECT min(position) FROM muse_photos WHERE draft_id=d.id AND kind='photo') AS cover
    FROM muse_drafts d WHERE owner_id=$1 ORDER BY created_at DESC`,[owner])).rows;
  res.render('view-layout',{title:'Muse · Legado',page:'view-muse',account,drafts,families,selections,secret,draft:null});
}
inbox.get('/',wrap((req,res)=>index(req,res,null)));
inbox.post('/conectar',verify,wrap(async (req,res) => {
  if (!/^https:\/\//.test(base) && !base.startsWith('http://127.0.0.1:')) return res.sendStatus(503);
  const secret = 'lv_'+randomBytes(32).toString('base64url');
  const q = await db.query(`INSERT INTO muse_connections(owner_id,digest,expires_at)
    SELECT $1::integer,$2,now()+interval '90 days' WHERE ${canWrite}
    ON CONFLICT(owner_id) DO UPDATE SET digest=EXCLUDED.digest,expires_at=EXCLUDED.expires_at,membership_id=NULL`,
    [req.session.user.id,digest(secret)]);
  if (!q.rowCount) return res.sendStatus(403);
  req.session.museCsrf = randomBytes(24).toString('hex');
  res.locals.csrf = req.session.museCsrf;
  await index(req,res,secret);
}));
inbox.post('/familia',verify,wrap(async (req,res) => {
  const value = req.body.member;
  if (typeof value!=='string' || (value!=='' && (!/^[1-9]\d{0,9}$/.test(value) || +value>2147483647))) return res.sendStatus(400);
  const change = await db.query(`UPDATE muse_connections SET membership_id=$2
    WHERE owner_id=$1 AND expires_at>now() AND ($2::int IS NULL OR EXISTS(
      SELECT 1 FROM memberships WHERE user_id=$1 AND id=$2 AND role IN ('admin','collaborator')))`,
    [req.session.user.id,value||null]);
  if (!change.rowCount) return res.sendStatus(403);
  res.redirect(303,'/muse');
}));
inbox.post('/seleccion/:id/descartar',verify,wrap(async (req,res) => {
  await db.query('DELETE FROM muse_albums a USING memberships m WHERE a.membership_id=m.id AND a.id=$1 AND m.user_id=$2',
    [req.params.id,req.session.user.id]);
  res.redirect(303,'/muse');
}));
inbox.post('/revocar',verify,wrap(async (req,res) => {
  await db.query('DELETE FROM muse_connections WHERE owner_id=$1',[req.session.user.id]);
  res.redirect(303,'/muse');
}));
inbox.param('id',(req,res,next,id)=>UUID.test(id)?next():res.sendStatus(404));
inbox.get('/d/:id',wrap(async (req,res) => {
  const owner = req.session.user.id;
  const draft = (await db.query('SELECT id,title,story,place,event_date,photo_count,video_count,audio_count,doc_count,wants_photos,ARRAY(SELECT kind FROM muse_photos WHERE draft_id=d.id ORDER BY position) AS kinds FROM muse_drafts d WHERE id=$1 AND owner_id=$2',[req.params.id,owner])).rows[0];
  if (!draft) return res.sendStatus(404);
  const families = (await db.query("SELECT f.name,f.id FROM families f JOIN memberships m ON f.id=m.family_id WHERE m.user_id=$1 AND m.role IN ('admin','collaborator') ORDER BY f.name",[owner])).rows;
  res.render('view-layout',{title:'Muse · Legado',page:'view-muse',draft,families});
}));
inbox.get('/d/:id/preparar/:fid',wrap(loadFamily),memberCanWrite,wrap(async (req,res) => {
  const draft = (await db.query(`SELECT d.id,d.title,d.story,d.place,d.event_date,
    ARRAY(SELECT kind FROM muse_photos WHERE draft_id=d.id ORDER BY position) AS kinds,
    ARRAY(SELECT extension FROM muse_photos WHERE draft_id=d.id ORDER BY position) AS extensions
    FROM muse_drafts d WHERE d.id=$1 AND d.owner_id=$2`,[req.params.id,req.session.user.id])).rows[0];
  if (!draft) return res.sendStatus(404);
  const {rows:persons} = await db.query('SELECT * FROM persons WHERE family_id=$1 ORDER BY name',[req.family.id]);
  res.render('view-layout',{title:req.t('new_memory'),page:'view-memory-new',family:req.family,
    membership:req.membership,persons,aiEnabled:false,museCopy:draft});
}));
inbox.get('/d/:id/foto/:pos',wrap(async (req,res) => {
  if (!/^(?:[0-9]|1[01])$/.test(req.params.pos)) return res.sendStatus(404);
  const orig = req.query.original === '1';
  const p = (await db.query(`SELECT p.kind,p.extension,${orig?'p.original':'p.preview'} AS data FROM muse_photos p
    JOIN muse_drafts d ON d.id=p.draft_id WHERE d.id=$1 AND d.owner_id=$2 AND p.position=$3`,
    [req.params.id,req.session.user.id,req.params.pos])).rows[0];
  if (!p) return res.sendStatus(404);
  if (orig) res.attachment(p.kind+'-'+req.params.pos+'.'+p.extension).type('application/octet-stream');
  else if (p.kind==='document') return res.sendStatus(404);
  else if (p.kind==='photo') res.type('image/jpeg');
  else {
    res.set('Accept-Ranges','bytes').type(p.kind==='video'?'video/mp4':'audio/mpeg');
    const ranges=req.range(p.data.length);
    if (ranges===-1) return res.set('Content-Range','bytes */'+p.data.length).sendStatus(416);
    if (ranges?.type==='bytes' && ranges.length===1) {
      const {start,end}=ranges[0];
      return res.status(206).set('Content-Range','bytes '+start+'-'+end+'/'+p.data.length).send(p.data.subarray(start,end+1));
    }
  }
  res.send(p.data);
}));
inbox.post('/d/:id/fotos',limitBody,photos,verify,wrap(async (req,res) => {
  const own = await db.query('SELECT 1 FROM muse_drafts WHERE owner_id=$1 AND id=$2 AND photo_count+video_count+audio_count+doc_count=0',[req.session.user.id,req.params.id]);
  if (!own.rowCount) return res.sendStatus(400);
  await store(req.session.user.id,null,req.files || [],null,req.params.id);
  res.redirect(303,'/muse/d/'+req.params.id);
}));
inbox.post('/d/:id/descartar',verify,wrap(async (req,res) => {
  await db.query('DELETE FROM muse_drafts WHERE owner_id=$1 AND id=$2',[req.session.user.id,req.params.id]);
  res.redirect(303,'/muse');
}));
inbox.use((err,req,res,next) => {
  const message = err instanceof Invalid ? err.message : req.lang==='en'?'Please check your files and try again.':'Revisa los archivos y vuelve a intentarlo.';
  res.status(400).render('view-layout',{title:'Muse',page:'view-error',message});
});
module.exports = {remote,inbox};
