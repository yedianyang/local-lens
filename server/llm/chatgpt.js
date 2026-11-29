import { ServiceError } from '../errors.js';

// The pairing check is the only thing that answers 401 to the extension. An expired sign-in is a 409.
async function relogin(work) {
  try { return await work(); } catch (error) {
    if (error instanceof ServiceError && error.status === 401) throw new ServiceError(409, 'ChatGPT 登录已失效，请在管理页重新登录。');
    throw error;
  }
}

// ChatGPT sign-in is handled by server/oauth.js; this adapter only gives it the shared shape.
export function create(settings, { oauth }) {
  return {
    endpoint: 'chatgpt',
    listModels: () => relogin(() => oauth.models()),
    async complete({ model, messages, json, signal }) {
      return { content: await relogin(() => oauth.complete({ model, messages, json, signal })), truncated: false };
    }
  };
}
