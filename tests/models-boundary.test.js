import test from 'node:test';
import assert from 'node:assert/strict';
import {modelEntries,fetchModelJSON} from '../server/models.js';
import {getAdapter} from '../server/llm/index.js';
const listModels=({provider,config,fetchImpl,timeoutMs})=>getAdapter(provider,{config,fetchImpl,timeoutMs}).listModels({});
test('catalog identifiers fit the inference API while display labels may be longer',()=>{
 assert.throws(()=>modelEntries([{id:'x'.repeat(201)}],'id'),/模型目录格式/);
 assert.equal(modelEntries([{slug:'x'.repeat(200),display_name:'n'.repeat(300)}],'slug','display_name')[0].id.length,200);
});
test('rejected catalog responses cancel the body while preserving safe status and errors',async()=>{
 for(const [status,expected] of [[401,409],[503,502]]){
  let cancelled=false;
  await assert.rejects(fetchModelJSON('https://example.test/models',{fetchImpl:async()=>new Response(new ReadableStream({cancel(){cancelled=true;}}),{status})}),error=>error.status===expected&&error.message.includes(String(status)));
  assert.equal(cancelled,true);
 }
});
test('OpenAI catalog keeps only chat models', async () => {
  const ids = [
    'gpt-4.1-mini', 'gpt-4o', 'o3-mini', 'upstream-model',
    'text-embedding-3-small', 'tts-1', 'gpt-4o-mini-tts', 'whisper-1', 'dall-e-3',
    'omni-moderation-latest', 'gpt-4o-realtime-preview', 'gpt-realtime', 'gpt-4o-audio-preview',
    'gpt-4o-transcribe', 'gpt-image-1', 'davinci-002', 'babbage-002', 'sora-2'
  ];
  const fetchImpl = async () => Response.json({ data: ids.map(id => ({ id })) });
  const config = { providers: { openai: { apiKey: 'k' }, deepseek: { apiKey: 'k' } } };
  const openai = await listModels({ provider: 'openai', config, fetchImpl, timeoutMs: 1000 });
  assert.deepEqual(openai.map(model => model.id), ['gpt-4.1-mini', 'gpt-4o', 'o3-mini', 'upstream-model']);
  const deepseek = await listModels({ provider: 'deepseek', config, fetchImpl, timeoutMs: 1000 });
  assert.equal(deepseek.length, ids.length);
});
test('OpenAI filter judges the model family, not custom names inside fine-tuned IDs', async () => {
  const keep = ['ft:gpt-4o-mini-2024-07-18:acme:audio-notes:abc123', 'ft:gpt-4.1-mini:acme:image-captions:def456', 'gpt-4.1'];
  const drop = ['ft:gpt-4o-audio-preview:acme:x:1', 'gpt-4o-mini-transcribe', 'gpt-image-1-mini', 'chatgpt-image-latest', 'text-embedding-3-large'];
  const fetchImpl = async () => Response.json({ data: [...keep, ...drop].map(id => ({ id })) });
  const config = { providers: { openai: { apiKey: 'k' } } };
  const models = await listModels({ provider: 'openai', config, fetchImpl, timeoutMs: 1000 });
  assert.deepEqual(models.map(model => model.id), keep);
});
