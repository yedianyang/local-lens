import test from 'node:test';
import assert from 'node:assert/strict';
import {modelEntries,fetchModelJSON} from '../server/models.js';
test('catalog identifiers fit the inference API while display labels may be longer',()=>{
 assert.throws(()=>modelEntries([{id:'x'.repeat(201)}],'id'),/模型目录格式/);
 assert.equal(modelEntries([{slug:'x'.repeat(200),display_name:'n'.repeat(300)}],'slug','display_name')[0].id.length,200);
});
test('rejected catalog responses cancel the body while preserving safe status and errors',async()=>{
 for(const [status,expected] of [[401,409],[503,502]]){
  let cancelled=false;
  await assert.rejects(fetchModelJSON('https://example.test/models',{fetchImpl:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{status})}),error=>error.status===expected);
  assert.equal(cancelled,true);
 }
});
