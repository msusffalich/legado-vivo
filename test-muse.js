'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const express = require('express');
const crypto = require('node:crypto');
const db = require('./db');
const { digest,store,Invalid } = require('./muse-drafts');

test('Muse refuses invalid inputs before storing private content', async () => {
  const data = { titulo:'Test',solicitud:'draft-1234' };
  const photo = {nombre:'foto.jpg',base64:'YWJj'};
  for (const extra of [{familyId:7},{archivos:[{nombre:'clip.mp4',base64:'YWJj'}]},{archivos:[{nombre:'doc.pdf',base64:'YWJj'}]},{fecha:'2026-02-30'},{fotos:[photo]},{fotos:Array(11).fill(photo)},
    {fotos:[{nombre:'foto.png',base64:'not a file'}]},{titulo:'  '},{solicitud:'short'},{url:'https://example.invalid'}]) {
    await assert.rejects(store(1,{...data,...extra},null,'unused'),Invalid);
  }
});

test('Muse requires a dedicated key and keeps family access off by default', async t => {
  const old = db.query, prev = process.env.APP_URL;
  process.env.APP_URL = 'https://example.invalid';
  const secret = 'lv_'+crypto.randomBytes(32).toString('base64url');
  const { remote } = require('./routes-muse');
  const app = express();
  app.use('/api/muse',remote);
  db.query = async (sql,args) => {
    if (sql.includes('FROM muse_connections')) return { rows:args[0]===digest(secret)?[{owner_id:4}]:[] };
    assert.match(sql,/FROM muse_drafts WHERE owner_id=\$1 AND request_id=\$2/);
    assert.deepEqual(args,[4,'draft-1234']);
    return {rows:[{id:crypto.randomUUID(),photo_count:0,wants_photos:true,request_id:args[1],story:'private'}]};
  };
  const server = await new Promise(resolve=>{ const s=app.listen(0,'127.0.0.1',()=>resolve(s)); });
  t.after(()=>{db.query=old;server.close();if(prev===undefined) delete process.env.APP_URL;else process.env.APP_URL=prev;});
  const rpc = (method,params={},key=secret) => fetch('http://127.0.0.1:'+server.address().port+'/api/muse/mcp',
    {method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+key},
      body:JSON.stringify({jsonrpc:'2.0',id:1,method,params})});
  assert.equal((await rpc('tools/list',{},'wrong')).status,401);
  const tools = (await (await rpc('tools/list')).json()).result.tools;
  assert.deepEqual(tools.map(t=>t.name),['estado_legado','crear_borrador','resultado_legado',
    'buscar_recuerdos','consultar_recuerdo','buscar_albumes','preparar_album','solicitar_descarga']);
  const off = await (await rpc('tools/call',{name:'buscar_recuerdos'})).json();
  assert.equal(off.result.isError,true);
  assert.match(off.result.content[0].text,/desactivado/);
  const result = await (await rpc('tools/call',{name:'resultado_legado',arguments:{solicitud:'draft-1234'}})).json();
  const receipt = JSON.parse(result.result.content[0].text);
  assert.equal(receipt.estado,'faltan_fotos');
  assert.equal(receipt.compartido,false);
  assert.equal(receipt.story,undefined);
  assert.equal((await (await rpc('tools/call',{name:'publish'})).json()).error.code,-32602);
});

test('Muse validates family filters, album selections and download formats before reading', async () => {
  const {run}=require('./muse-family');
  for(const [name,input] of [
    ['buscar_recuerdos',{family_id:3}],['buscar_recuerdos',{desde:'2026-02-30'}],
    ['buscar_recuerdos',{desde:'2026-12-31',hasta:'2026-01-01'}],
    ['consultar_recuerdo',{id:0}],['buscar_albumes',{pagina:-1}],
    ['preparar_album',{solicitud:'draft-1234',titulo:'Uno',recuerdos:[1,1]}],
    ['solicitar_descarga',{album:1,formato:'exe'}]
  ]) await assert.rejects(run({},name,input,''),e=>e instanceof Invalid && !e.message.includes('desactivado'));
});

test('Muse scopes searches to the live grant and fetches stories only on detail requests', async t => {
  const {run}=require('./muse-family');
  const auth={owner:21,key:'test-only',member:23};
  const saved=db.query;
  t.after(()=>{db.query=saved;});
  let active=true;
  db.query=async(sql,args)=>{
    if(sql.includes('FROM muse_connections')) {
      assert.deepEqual(args,[auth.key,21,23]);
      assert.match(sql,/m.user_id=c.owner_id/);
      assert.match(sql,/c.expires_at>now\(\)/);
      return {rows:active?[{id:23,family_id:42}]:[]};
    }
    assert.equal(args[0],42);
    assert.match(sql,/p.family_id=m.family_id/);
    assert.match(sql,/m.status='complete'/);
    return {rows:[{id:9,title:'Lima',relato:'Texto',names:['Ana']}]};
  };
  const results=await run(auth,'buscar_recuerdos',{persona:'Ana'},'');
  assert.equal(results.recuerdos[0].relato,undefined);
  const detail=await run(auth,'consultar_recuerdo',{id:9},'');
  assert.equal(detail.enlace,'/families/42/memories/9');
  assert.equal(detail.relato,'Texto');
  active=false;
  await assert.rejects(run(auth,'consultar_recuerdo',{id:9},''),/desactivado/);
});
