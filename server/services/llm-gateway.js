import { string, validate } from '../http/respond.js';
import { getAdapter, isProviderId } from '../llm/index.js';

const CATALOG_TIMEOUT_MS = 15000;

export function createLlmGateway({ store, oauth, fetchImpl, timeoutMs = 180000, catalogTimeoutMs = Math.min(timeoutMs, CATALOG_TIMEOUT_MS) }) {
  const adapterFor = (id, config = store.config) => getAdapter(id, { config, oauth, fetchImpl, timeoutMs, catalogTimeoutMs });

  function resolveModel(body) {
    validate(isProviderId(body.provider) && string(body.model, 200));
    return { adapter: adapterFor(body.provider), model: body.model };
  }

  function listModels(provider) {
    validate(isProviderId(provider));
    return adapterFor(provider).listModels({});
  }

  return { adapterFor, resolveModel, listModels };
}
