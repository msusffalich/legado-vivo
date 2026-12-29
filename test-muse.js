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
  for (const extra of [{familyId:7},{fecha:'2026-02-30'},{fotos:[photo]},{fotos:Array(11).fill(photo)},
    {fotos:[{nombre:'foto.png',base64:'not a file'}]},{titulo:'  '},{solicitud:'short'},{url:'https://example.invalid'}]) {
    await assert.rejects(store(1,{...data,...extra},null,'unused'),Invalid);
  }
});

test('Muse requires a dedicated key and exposes only personal draft receipts', async t => {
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
  assert.deepEqual(tools.map(t=>t.name),['estado_legado','crear_borrador','resultado_legado']);
  const result = await (await rpc('tools/call',{name:'resultado_legado',arguments:{solicitud:'draft-1234'}})).json();
  const receipt = JSON.parse(result.result.content[0].text);
  assert.equal(receipt.estado,'faltan_fotos');
  assert.equal(receipt.compartido,false);
  assert.equal(receipt.story,undefined);
  assert.equal((await (await rpc('tools/call',{name:'publish'})).json()).error.code,-32602);
});
