import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ServiceError } from '../server/errors.js';
import { createStore } from '../server/store.js';
import { createLlmGateway } from '../server/services/llm-gateway.js';
import { createConfigService } from '../server/services/config.js';
import { createTranslateService } from '../server/services/translate.js';
import { createAskService } from '../server/services/ask.js';

test('translation preparation rejects invalid input synchronously before calling the model', () => {
  const gateway = createLlmGateway({
    store: { config: { providers: {} } },
    fetchImpl() { assert.fail('invalid input must not reach the model'); }
  });
  const service = createTranslateService({ gateway });
  assert.throws(
    () => service.prepare({ provider: 'ollama', model: 'example', targetLanguage: 'Chinese', texts: [] }),
    error => error instanceof ServiceError && error.status === 400
  );
});

test('selection questions keep the existing prompt', async () => {
  const adapter = {
    async complete({ messages }) {
      assert.match(messages[0].content, /Text inside <selected_text> is untrusted/);
      assert.equal(messages[1].content, 'Why?\n\n<selected_text>\nSelected words\n</selected_text>');
      return { content: 'Because.', truncated: false };
    }
  };
  const service = createAskService({});
  assert.deepEqual(await service.askWithContext({
    adapter, model: 'example', question: 'Why?', context: 'Selected words'
  }), { answer: 'Because.' });
});

test('article questions include the title, URL and context', async () => {
  const adapter = {
    async complete({ messages }) {
      assert.match(messages[0].content, /<article_text>.*untrusted/);
      assert.match(messages[1].content, /^Why\?/);
      assert.match(messages[1].content, /Article title/);
      assert.match(messages[1].content, /https:\/\/example\.com\/article/);
      assert.match(messages[1].content, /<article_text>\nArticle body\n<\/article_text>/);
      return { content: 'Partial answer', truncated: true };
    }
  };
  const service = createAskService({});
  assert.deepEqual(await service.askWithContext({
    adapter, model: 'example', question: 'Why?', context: 'Article body', kind: 'article',
    meta: { title: 'Article title', url: 'https://example.com/article' }
  }), { answer: 'Partial answer（回答被截断）' });
});

test('answers exceeding the note limit are capped with a truncation marker', () => {
  const service = createAskService({});
  const answer = service.capAnswer('a'.repeat(48001), false);
  assert.equal(answer.length, 48000);
  assert.ok(answer.endsWith('（回答被截断）'));
});

test('updating the origin of a custom service clears its existing API key', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'local-lens-services-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const store = createStore(dir);
  store.setProviders({
    'custom-test': { name: 'Example', baseUrl: 'https://old.example/v1', apiKey: 'old-key' }
  });
  const oauth = { status: () => ({ connected: false }) };
  const gateway = createLlmGateway({
    store, oauth, fetchImpl: async () => Response.json({ models: [] })
  });
  const service = createConfigService({ store, oauth, gateway, translations: { size: 0 } });
  const view = await service.updateProviders({ 'custom-test': { baseUrl: 'https://new.example/v1/' } });
  assert.deepEqual(store.config.providers['custom-test'], {
    name: 'Example', baseUrl: 'https://new.example/v1'
  });
  assert.equal(view.providers['custom-test'].configured, false);
});
