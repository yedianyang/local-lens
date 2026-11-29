import express from 'express';
import { ServiceError } from '../errors.js';
import { errorBody, renderCallbackPage } from '../http/respond.js';

export function createOAuthCallbackHandler({ oauth }) {
  return async (req, res) => {
    try {
      if (!oauth.handleCallback) throw new ServiceError(400, '无效的登录回调。');
      await oauth.handleCallback(req.query);
      res.type('html').send(renderCallbackPage('登录已完成'));
    } catch (error) {
      const { status, error: message } = errorBody(error);
      res.status(status).type('html').send(renderCallbackPage('登录失败', message));
    }
  };
}

export function createOAuthRouter({ oauth }) {
  const router = express.Router();
  const json = express.json({ limit: '256kb', strict: true });

  router.post('/oauth/start', json, async (req, res) => res.json(await oauth.start()));
  router.post('/oauth/unbind', json, async (req, res) => res.json({ connected: false, ...(await oauth.unbind()) }));
  router.post('/oauth/logout', json, async (req, res) => {
    const result = await oauth.logout();
    res.json({ ok: true, ...result });
  });

  return router;
}
