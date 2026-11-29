import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync, sign, createHash} from 'node:crypto';
import {createOAuth} from '../server/oauth.js';

const {privateKey, publicKey} = generateKeyPairSync('rsa', {modulusLength: 2048});
const jwk = {...publicKey.export({format:'jwk'}), kid:'test', alg:'RS256', use:'sig'};
const issuer = 'https://auth.openai.com';
const scope = 'openid profile email offline_access resource.invoke chatgpt.tokens.use.direct';
function jwt(claims) {
  const data = [Buffer.from(JSON.stringify({alg:'RS256',kid:'test'})).toString('base64url'), Buffer.from(JSON.stringify(claims)).toString('base64url')].join('.');
  return data + '.' + sign('RSA-SHA256', Buffer.from(data), privateKey).toString('base64url');
}
function harness({timeoutMs} = {}) {
  let value = null, time = Date.now(), claims = {}, scopes = scope, refreshCalls = 0;
  const calls = [];
  let auth, tokenGate, jwksGate, tokenPatch = null, jwksMode = null;
  const store = {getOAuth:()=>structuredClone(value), setOAuth:v=>{value=structuredClone(v);}};
  const fetchImpl = async (url, opts={}) => {
    calls.push({url:String(url),opts});
    if (String(url).endsWith('openid-configuration')) return Response.json({issuer,jwks_uri:issuer+'/.well-known/jwks.json',revocation_endpoint:issuer+'/api/accounts/oauth/revoke'});
    if (String(url).endsWith('jwks.json')) {
      if (jwksGate) await jwksGate;
      if (jwksMode === 'fail') throw new Error('network');
      if (jwksMode === 'hang') return new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)));
      return Response.json({keys:[jwk]});
    }
    if (String(url).endsWith('/oauth/revoke')) return new Response(null,{status:200});
    if (String(url).endsWith('/oauth/token')) {
      const nonce=auth?.searchParams.get('nonce');
      if(tokenGate) await tokenGate;
      const body = new URLSearchParams(opts.body);
      if(body.get('grant_type')==='refresh_token') { refreshCalls++; await new Promise(r=>setTimeout(r,5)); }
      const tokens = {access_token:'secret-access',refresh_token:'secret-refresh-'+refreshCalls,token_type:'Bearer',expires_in:3600,scope:scopes,
        id_token:jwt({iss:issuer,aud:'oaiapp_test',sub:'subject',exp:Math.floor(time/1000)+3600,nonce,...claims})};
      if (tokenPatch) {
        const patched = tokenPatch(tokens, body);
        if (patched instanceof Response) return patched;
      }
      return Response.json(tokens);
    }
    if (String(url).endsWith('/responses')) return new Response('data: '+JSON.stringify({type:'response.output_text.delta',delta:'hello'})+'\n\ndata: '+JSON.stringify({type:'response.completed'})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
    throw new Error('Unexpected request');
  };
  const oauth=createOAuth({store,fetchImpl,now:()=>time,...(timeoutMs ? {timeoutMs} : {})});
  return {oauth,store,calls,fetchImpl,setClaims:v=>{claims=v},setScopes:v=>{scopes=v},advance:ms=>{time+=ms},
    setTokenPatch:v=>{tokenPatch=v},setJwks:v=>{jwksMode=v},get time(){return time;},
    holdTokens(){let release;tokenGate=new Promise(r=>{release=r});return ()=>{tokenGate=null;release()};},
    holdJwks(){let release;jwksGate=new Promise(r=>{release=r});return ()=>{jwksGate=null;release()};},
    async start(){auth=new URL((await oauth.start()).url);return auth;},
    async login(){const url=await this.start();return oauth.handleCallback({state:url.searchParams.get('state'),code:'code',client_id:'oaiapp_test'});},
    get refreshCalls(){return refreshCalls;}};
}

test('dynamic registration uses stable host, fresh PKCE state nonce and exact callback',async()=>{
  const h=harness(), a=await h.start(), b=await h.start();
  assert.equal(a.origin,issuer); assert.equal(a.searchParams.get('client_id'),'dynamic_agent_client');
  assert.equal(a.searchParams.get('agent_name_hint'),'Local Lens');
  assert.equal(a.searchParams.get('redirect_uri'),'http://127.0.0.1:47821/api/oauth/callback');
  assert.equal(a.searchParams.get('ext_agent_host_id'),b.searchParams.get('ext_agent_host_id'));
  assert.match(a.searchParams.get('ext_agent_host_id'),/^urn:uuid:/);
  for(const key of ['state','nonce','code_challenge']) assert.notEqual(a.searchParams.get(key),b.searchParams.get(key));
  assert.equal(a.searchParams.get('code_challenge_method'),'S256');
  await assert.rejects(h.oauth.handleCallback({state:a.searchParams.get('state'),code:'x',client_id:'oaiapp_test'}));
});
test('callback verifies JWT, exchanges issued ID and keeps credentials out of status',async()=>{
  const h=harness(), a=await h.start();
  await h.oauth.handleCallback({state:a.searchParams.get('state'),code:'code',client_id:'oaiapp_test'});
  const body=new URLSearchParams(h.calls.find(c=>c.url.endsWith('/oauth/token')).opts.body);
  assert.equal(body.get('client_id'),'oaiapp_test'); assert.equal(body.get('resource'),'https://api.openai.com/v1');
  assert.equal(createHash('sha256').update(body.get('code_verifier')).digest('base64url'),a.searchParams.get('code_challenge'));
  assert.equal(h.oauth.status().connected,true); assert.doesNotMatch(JSON.stringify(h.oauth.status()),/secret|id_token|access_token|refresh_token/);
  await assert.rejects(h.oauth.handleCallback({state:a.searchParams.get('state'),code:'code',client_id:'oaiapp_test'}));
});
test('expired state and cancellation never exchange a code',async()=>{
  const h=harness(), a=await h.start();h.advance(11*60*1000);
  await assert.rejects(h.oauth.handleCallback({state:a.searchParams.get('state'),code:'x',client_id:'oaiapp_test'}));
  const b=await h.start(); await assert.rejects(h.oauth.handleCallback({state:b.searchParams.get('state'),error:'access_denied',error_description:'secret'}),/取消/);
  assert.equal(h.calls.filter(c=>c.url.endsWith('/oauth/token')).length,0);
});
for(const [name,claims] of [['nonce',{nonce:'wrong'}],['audience',{aud:'other'}],['issuer',{iss:'https://evil.invalid'}],['expiry',{exp:1}]]) {
  test('rejects invalid ID token '+name,async()=>{const h=harness();h.setClaims(claims);await assert.rejects(h.login());assert.equal(h.oauth.status().connected,false);});
}
test('rejects missing granted plan scope',async()=>{const h=harness();h.setScopes('openid');await assert.rejects(h.login());assert.equal(h.oauth.status().connected,false);});
test('refresh is serialized and rotates saved tokens',async()=>{
  const h=harness();await h.login();h.advance(3600*1000);
  await Promise.all([h.oauth.getAccessToken(),h.oauth.getAccessToken(),h.oauth.getAccessToken()]);
  assert.equal(h.refreshCalls,1);assert.equal(h.store.getOAuth().refresh_token,'secret-refresh-1');
});
test('returning client is reused and callback cannot replace it',async()=>{
  const h=harness();await h.login();const a=await h.start();assert.equal(a.searchParams.get('client_id'),'oaiapp_test');assert.equal(a.searchParams.has('agent_name_hint'),false);
  await assert.rejects(h.oauth.handleCallback({state:a.searchParams.get('state'),code:'x',client_id:'other'}));
  assert.equal(h.oauth.status().connected,true);
});
test('logout clears credentials, revokes session and preserves host registration',async()=>{
  const h=harness();await h.login();const before=h.store.getOAuth();await h.oauth.logout();
  assert.equal(h.oauth.status().connected,false);assert.equal(h.store.getOAuth().ext_agent_host_id,before.ext_agent_host_id);assert.equal(h.store.getOAuth().client_id,before.client_id);
  assert.equal(h.store.getOAuth().refresh_token,undefined); assert.ok(h.calls.some(c=>c.url.endsWith('/oauth/revoke')));
});
test('Responses uses supported public endpoint and waits for completed SSE',async()=>{
  const h=harness();await h.login();assert.equal(await h.oauth.complete({model:'example',messages:[{role:'system',content:'Translate'},{role:'user',content:'你好'}]}),'hello');
  const c=h.calls.find(c=>c.url.endsWith('/responses'));const b=JSON.parse(c.opts.body);
  assert.equal(c.url,'https://api.openai.com/v1/responses');assert.equal(b.store,false);assert.equal(b.stream,true);assert.equal(b.input[0].role,'developer');
  const oauth=createOAuth({store:h.store,fetchImpl:async(url,opts)=>String(url).endsWith('/responses')?new Response('data: {"type":"response.output_text.delta","delta":"partial"}\n\n'):h.fetchImpl(url,opts)});
  await assert.rejects(oauth.complete({model:'example',messages:[]}),/完成/);
});
test('signature corruption cannot establish a session',async()=>{
  const h=harness();
  const oauth=createOAuth({store:h.store,fetchImpl:async(url,opts)=>{
    const response=await h.fetchImpl(url,opts);
    if(!String(url).endsWith('/oauth/token'))return response;
    const body=await response.json();body.id_token=body.id_token.slice(0,-8)+'AAAAAAAA';return Response.json(body);
  }});
  const auth=new URL((await oauth.start()).url);
  await assert.rejects(oauth.handleCallback({state:auth.searchParams.get('state'),code:'x',client_id:'oaiapp_test'}));
  assert.equal(oauth.status().connected,false);
});
test('logout during refresh cannot restore tokens',async()=>{
  const h=harness();await h.login();h.advance(3600000);
  const refreshing=h.oauth.getAccessToken();await h.oauth.logout();
  await assert.rejects(refreshing);assert.equal(h.oauth.status().connected,false);assert.equal(h.store.getOAuth().access_token,undefined);
});
test('changed returning identity cannot overwrite existing session',async()=>{
  const h=harness();await h.login();h.setClaims({sub:'another-person'});
  await assert.rejects(h.login());assert.equal(h.store.getOAuth().subject,'subject');
});
test('refresh scope loss cannot overwrite old credentials',async()=>{
  const h=harness();await h.login();h.advance(3600000);h.setScopes('openid');
  await assert.rejects(h.oauth.getAccessToken(),/授权/);assert.equal(h.store.getOAuth().refresh_token,'secret-refresh-0');
});
test('SSE parser handles split CRLF and explicit terminal failure',async()=>{
  const h=harness();await h.login();
  function withStream(chunks){return createOAuth({store:h.store,fetchImpl:async()=>new Response(new ReadableStream({start(c){for(const chunk of chunks)c.enqueue(new TextEncoder().encode(chunk));c.close();}}))});}
  assert.equal(await withStream(['data: {"type":"response.output_text.delta","delta":"hi"}\r','\n\r','\ndata: {"type":"response.completed"}\r','\n\r\n']).complete({model:'example',messages:[]}), 'hi');
  await assert.rejects(withStream(['data: {"type":"response.output_text.delta","delta":"hi"}\n\ndata: {"type":"response.failed","response":{"error":{"message":"secret"}}}\n\n']).complete({model:'example',messages:[]}),e=>!e.message.includes('secret'));
});
test('failed remote revocation clears local credentials and returns a safe warning',async()=>{
  const h=harness();await h.login();
  const oauth=createOAuth({store:h.store,fetchImpl:async()=>{throw new Error('secret')}});
  const result=await oauth.logout();assert.equal(result.revoked,false);assert.match(result.warning,/尚未确认/);assert.doesNotMatch(JSON.stringify(result),/secret/);assert.equal(oauth.status().connected,false);
});
test('starting then cancelling authorization preserves an in-flight rotating refresh',async()=>{
  const h=harness();await h.login();h.advance(3600000);
  const release=h.holdTokens();
  const refreshing=h.oauth.getAccessToken();
  const auth=await h.start();
  const sharedRefresh=h.oauth.getAccessToken();
  await assert.rejects(h.oauth.handleCallback({state:auth.searchParams.get('state'),error:'access_denied'}),/取消/);
  release();
  assert.equal(await refreshing,'secret-access');assert.equal(await sharedRefresh,'secret-access');
  assert.equal(h.refreshCalls,1);assert.equal(h.store.getOAuth().refresh_token,'secret-refresh-1');
});
test('a new authorization also invalidates an already exchanging old callback',async()=>{
  const h=harness(), old=await h.start();const release=h.holdTokens();
  const exchanging=h.oauth.handleCallback({state:old.searchParams.get('state'),code:'old-code',client_id:'oaiapp_test'});
  const latest=await h.start();release();
  await assert.rejects(exchanging);assert.equal(h.oauth.status().connected,false);
  await h.oauth.handleCallback({state:latest.searchParams.get('state'),code:'new-code',client_id:'oaiapp_test'});
  assert.equal(h.oauth.status().connected,true);
});
test('successful authorization replaces the session and rejects an older refresh result',async()=>{
  const h=harness();await h.login();h.advance(3600000);
  const release=h.holdTokens();const refreshing=h.oauth.getAccessToken();
  const signingIn=h.login();release();await signingIn;
  await assert.rejects(refreshing,/状态已改变/);assert.equal(h.oauth.status().connected,true);
  assert.equal(await h.oauth.getAccessToken(),'secret-access');
});
test('OAuth model catalog uses account token, filters visibility and exposes safe picker fields',async()=>{
  const h=harness();await h.login();let call;
  const oauth=createOAuth({store:h.store,fetchImpl:async(url,options)=>{call={url,options};return Response.json({models:[{slug:'usable',display_name:'Usable',visibility:'list'},{slug:'hidden',display_name:'Hidden',visibility:'hide'}]});}});
  assert.deepEqual(await oauth.models(),[{id:'usable',name:'Usable'}]);
  assert.equal(call.url,'https://api.openai.com/v1/models');assert.equal(call.options.headers.Authorization,'Bearer secret-access');assert.equal(call.options.redirect,'error');assert.equal(call.options.body,undefined);
});
test('OAuth model catalogs reject invalid and oversized responses safely',async()=>{
  const h=harness();await h.login();
  for(const body of [{models:[{visibility:'list',slug:1,display_name:'bad'}]},'x'.repeat(1100000)]){
    const oauth=createOAuth({store:h.store,fetchImpl:async()=>typeof body==='string'?new Response(body):Response.json(body)});
    await assert.rejects(oauth.models(),error=>error.status===502 && !error.message.includes('secret'));
  }
});
test('OAuth model catalog cannot return after logout and requires login',async()=>{
  const h=harness();await assert.rejects(h.oauth.models(),error=>error.status===401);await h.login();
  let resolveFetch, reached;
  const started=new Promise(resolve=>{reached=resolve});
  const oauth=createOAuth({store:h.store,fetchImpl:async(url,options)=>{
    if(String(url).endsWith('/models')){reached();return new Promise(resolve=>{resolveFetch=resolve});}
    return h.fetchImpl(url,options);
  }});
  const pending=oauth.models();await started;await oauth.logout();resolveFetch(Response.json({models:[{visibility:'list',slug:'usable',display_name:'Usable'}]}));
  await assert.rejects(pending,error=>error.status===409);
});
test('OAuth model catalog rejects malformed top-level JSON',async()=>{
  const h=harness();await h.login();
  const oauth=createOAuth({store:h.store,fetchImpl:async()=>Response.json(null)});
  await assert.rejects(oauth.models(),error=>error.status===502);
});

function refreshBodies(h) {
  return h.calls
    .filter(c => c.url.endsWith('/oauth/token'))
    .map(c => new URLSearchParams(c.opts.body))
    .filter(body => body.get('grant_type') === 'refresh_token');
}
function retainedOnly(saved) {
  assert.equal(saved.access_token, undefined);
  assert.equal(saved.refresh_token, undefined);
  assert.equal(saved.id_token, undefined);
  assert.equal(saved.client_id, 'oaiapp_test');
  assert.match(saved.ext_agent_host_id, /^urn:uuid:/);
  assert.equal(saved.subject, 'subject');
}

for (const mode of ['fail', 'hang']) {
  test('refresh keeps the rotated refresh token when ID token verification cannot finish: ' + mode, async () => {
    const h = harness({timeoutMs: 50});
    await h.login();
    h.advance(3600000);
    h.setJwks(mode);
    await assert.rejects(h.oauth.getAccessToken(), /身份/);
    const saved = h.store.getOAuth();
    assert.equal(saved.refresh_token, 'secret-refresh-1');
    assert.equal(saved.access_token, undefined);
    assert.equal(h.oauth.status().connected, true);
    await assert.rejects(h.oauth.complete({model: 'example', messages: []}), /身份/);
    assert.equal(h.calls.some(c => c.url.endsWith('/responses')), false);
    h.setJwks(null);
    assert.equal(await h.oauth.complete({model: 'example', messages: []}), 'hello');
    const bodies = refreshBodies(h);
    assert.equal(bodies.at(-1).get('refresh_token'), 'secret-refresh-2');
    assert.equal(bodies.at(-2).get('refresh_token'), 'secret-refresh-1');
    assert.equal(h.store.getOAuth().refresh_token, 'secret-refresh-3');
  });
}
test('refresh with a verified different account clears local tokens and keeps the registration', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  h.setClaims({sub: 'another-person'});
  await assert.rejects(h.oauth.getAccessToken(), error => error.status === 401 && /账户/.test(error.message));
  retainedOnly(h.store.getOAuth());
  assert.equal(h.oauth.status().connected, false);
});
test('logout during an unverifiable refresh cannot restore the rotated token', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  h.setJwks('fail');
  const release = h.holdTokens();
  const refreshing = h.oauth.getAccessToken();
  await h.oauth.logout();
  release();
  await assert.rejects(refreshing);
  assert.equal(h.store.getOAuth().refresh_token, undefined);
  assert.equal(h.oauth.status().connected, false);
});
test('refresh without refresh_token, scope and expires_in keeps the old values and expires in 300 seconds', async () => {
  const h = harness();
  await h.login();
  const before = h.store.getOAuth();
  h.advance(3600000);
  h.setTokenPatch((tokens, body) => {
    if (body.get('grant_type') !== 'refresh_token') return;
    delete tokens.refresh_token;
    delete tokens.scope;
    delete tokens.expires_in;
  });
  assert.equal(await h.oauth.getAccessToken(), 'secret-access');
  const saved = h.store.getOAuth();
  assert.equal(saved.refresh_token, 'secret-refresh-0');
  assert.deepEqual(saved.scopes, before.scopes);
  assert.equal(saved.expires_at, h.time + 300000);
});
test('refresh still rejects present but invalid optional fields', async () => {
  for (const patch of [{expires_in: 0}, {expires_in: 'soon'}, {refresh_token: ''}, {scope: 'openid'}]) {
    const h = harness();
    await h.login();
    h.advance(3600000);
    h.setTokenPatch((tokens, body) => {
      if (body.get('grant_type') === 'refresh_token') Object.assign(tokens, patch);
    });
    await assert.rejects(h.oauth.getAccessToken());
    assert.equal(h.store.getOAuth().refresh_token, 'secret-refresh-0');
  }
});
test('first login still requires refresh_token, scope and expires_in', async () => {
  for (const field of ['refresh_token', 'scope', 'expires_in']) {
    const h = harness();
    h.setTokenPatch(tokens => { delete tokens[field]; });
    await assert.rejects(h.login());
    assert.equal(h.oauth.status().connected, false);
  }
});
test('ID token exp and nbf allow 60 seconds of clock skew', async () => {
  for (const [offset, ok] of [[-30, true], [-90, false]]) {
    const h = harness();
    h.setClaims({exp: Math.floor(h.time / 1000) + offset});
    if (ok) await h.login(); else await assert.rejects(h.login());
    assert.equal(h.oauth.status().connected, ok);
  }
  for (const [offset, ok] of [[30, true], [90, false]]) {
    const h = harness();
    h.setClaims({nbf: Math.floor(h.time / 1000) + offset});
    if (ok) await h.login(); else await assert.rejects(h.login());
    assert.equal(h.oauth.status().connected, ok);
  }
});
test('refresh invalid_grant clears tokens, keeps the registration and asks to sign in again', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  h.setTokenPatch(() => Response.json({error: 'invalid_grant', error_description: 'secret'}, {status: 400}));
  await assert.rejects(h.oauth.getAccessToken(), error => error.status === 401 && /重新登录/.test(error.message) && !error.message.includes('secret'));
  retainedOnly(h.store.getOAuth());
  assert.equal(h.oauth.status().connected, false);
  await assert.rejects(h.oauth.getAccessToken(), error => error.status === 401);
});
test('other refresh failures keep the saved tokens', async () => {
  for (const response of [() => Response.json({error: 'server_error'}, {status: 500}), () => Response.json({error: 'invalid_request'}, {status: 400})]) {
    const h = harness();
    await h.login();
    h.advance(3600000);
    h.setTokenPatch(response);
    await assert.rejects(h.oauth.getAccessToken());
    assert.equal(h.store.getOAuth().refresh_token, 'secret-refresh-0');
    assert.equal(h.oauth.status().connected, true);
  }
});
test('invalid_grant on a code exchange does not clear the current session', async () => {
  const h = harness();
  await h.login();
  h.setTokenPatch(() => Response.json({error: 'invalid_grant'}, {status: 400}));
  await assert.rejects(h.login());
  assert.equal(h.store.getOAuth().refresh_token, 'secret-refresh-0');
  assert.equal(h.oauth.status().connected, true);
});
test('a stale refresh invalid_grant cannot clear a newer login', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  h.setTokenPatch((tokens, body) => {
    if (body.get('grant_type') === 'refresh_token') return Response.json({error: 'invalid_grant'}, {status: 400});
  });
  const release = h.holdTokens();
  const refreshing = h.oauth.getAccessToken();
  const signingIn = h.login();
  release();
  await signingIn;
  await assert.rejects(refreshing, error => error.status === 409);
  assert.equal(h.oauth.status().connected, true);
  assert.ok(h.store.getOAuth().refresh_token);
});
test('switching account names the bound account and points to unbinding', async () => {
  const h = harness();
  h.setClaims({email: 'bound@example.com'});
  await h.login();
  h.setClaims({sub: 'another-person', email: 'other@example.com'});
  await assert.rejects(h.login(), error => /bound@example\.com/.test(error.message) && /解除绑定/.test(error.message) && !error.message.includes('other@example.com'));
  assert.equal(h.store.getOAuth().subject, 'subject');
  assert.equal(h.oauth.status().connected, true);
});
test('switching account without a saved email still explains the binding', async () => {
  const h = harness();
  await h.login();
  await h.oauth.logout();
  h.setClaims({sub: 'another-person'});
  await assert.rejects(h.login(), /解除绑定/);
  assert.equal(h.oauth.status().connected, false);
});
test('discovery, JWKS and token responses have a size limit', async () => {
  const padding = 'x'.repeat(300000);
  for (const target of ['openid-configuration', 'jwks.json', '/oauth/token']) {
    const h = harness();
    const oauth = createOAuth({store: h.store, fetchImpl: async (url, opts) => {
      const response = await h.fetchImpl(url, opts);
      if (!String(url).endsWith(target)) return response;
      return Response.json({...await response.json(), padding});
    }});
    const auth = new URL((await oauth.start()).url);
    h.setClaims({nonce: auth.searchParams.get('nonce')});
    // The padded bodies are valid JSON, so only the size limit can reject them.
    await assert.rejects(oauth.handleCallback({state: auth.searchParams.get('state'), code: 'x', client_id: 'oaiapp_test'}));
    assert.equal(oauth.status().connected, false);
  }
});
test('logout while a refreshed ID token is being verified revokes the rotated token and keeps it cleared', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  const release = h.holdJwks();
  const refreshing = h.oauth.getAccessToken();
  while (h.store.getOAuth().refresh_token !== 'secret-refresh-1') await new Promise(resolve => setImmediate(resolve));
  await h.oauth.logout();
  release();
  await assert.rejects(refreshing, error => error.status === 409);
  assert.equal(h.store.getOAuth().refresh_token, undefined);
  assert.equal(h.oauth.status().connected, false);
  const revoke = h.calls.find(c => c.url.endsWith('/oauth/revoke'));
  assert.equal(new URLSearchParams(revoke.opts.body).get('token'), 'secret-refresh-1');
});
test('refresh without an ID token saves the new tokens directly', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  h.setTokenPatch((tokens, body) => {
    if (body.get('grant_type') === 'refresh_token') delete tokens.id_token;
  });
  assert.equal(await h.oauth.getAccessToken(), 'secret-access');
  const saved = h.store.getOAuth();
  assert.equal(saved.refresh_token, 'secret-refresh-1');
  assert.equal(saved.expires_at, h.time + 3600000);
  assert.equal(saved.subject, 'subject');
});

for (const bad of [null, '', false]) {
  test('refresh with invalid id_token ' + JSON.stringify(bad) + ' is not usable', async () => {
    const h = harness();
    await h.login();
    h.advance(3600000);
    h.setTokenPatch((tokens, body) => { if (body.get('grant_type') === 'refresh_token') tokens.id_token = bad; });
    await assert.rejects(h.oauth.complete({model: 'example', messages: []}), /身份/);
    const saved = h.store.getOAuth();
    assert.equal(saved.access_token, undefined);
    assert.equal(saved.refresh_token, 'secret-refresh-1');
    assert.equal(h.calls.some(c => c.url.endsWith('/responses')), false);
  });
}

test('complete aborted before refresh does not call Responses', async () => {
  const h = harness();
  await h.login();
  const controller = new AbortController();
  controller.abort();
  await assert.rejects(h.oauth.complete({model: 'example', messages: [], signal: controller.signal}), error => error.name === 'AbortError');
  assert.equal(h.calls.some(c => c.url.endsWith('/responses')), false);
});

test('complete aborted during shared refresh returns at once, skips Responses, and the refresh still finishes', async () => {
  const h = harness();
  await h.login();
  h.advance(3600000);
  const release = h.holdTokens();
  const controller = new AbortController();
  const first = h.oauth.complete({model: 'example', messages: [], signal: controller.signal});
  const second = h.oauth.getAccessToken();
  await new Promise(r => setTimeout(r, 10));
  controller.abort();
  await assert.rejects(first, error => error.name === 'AbortError');
  release();
  assert.equal(await second, 'secret-access');
  assert.equal(h.refreshCalls, 1);
  assert.equal(h.store.getOAuth().refresh_token, 'secret-refresh-1');
  assert.equal(h.calls.some(c => c.url.endsWith('/responses')), false);
});

test('Responses fetch is aborted by the caller signal', async () => {
  const h = harness();
  await h.login();
  const controller = new AbortController();
  const oauth = createOAuth({store: h.store, fetchImpl: (url, opts) => String(url).endsWith('/responses')
    ? new Promise((resolve, reject) => opts.signal.addEventListener('abort', () => reject(opts.signal.reason)))
    : h.fetchImpl(url, opts)});
  const pending = oauth.complete({model: 'example', messages: [], signal: controller.signal});
  await new Promise(r => setTimeout(r, 10));
  controller.abort();
  await assert.rejects(pending);
});

for (const [status, pattern] of [[429, /(额度|频率).*429/], [500, /500/], [401, /401/]]) {
  test('Responses non-2xx reports the upstream status ' + status, async () => {
    const h = harness();
    await h.login();
    const oauth = createOAuth({store: h.store, fetchImpl: async (url, opts) => String(url).endsWith('/responses') ? new Response('{}', {status}) : h.fetchImpl(url, opts)});
    await assert.rejects(oauth.complete({model: 'example', messages: []}), error => pattern.test(error.message) && error.upstreamStatus === status);
  });
}

function sse(...events) { return events.map(e => 'data: ' + JSON.stringify(e) + '\n\n').join(''); }
async function streamWith(body) {
  const h = harness();
  await h.login();
  const oauth = createOAuth({store: h.store, fetchImpl: async (url, opts) => String(url).endsWith('/responses') ? new Response(body, {headers: {'Content-Type': 'text/event-stream'}}) : h.fetchImpl(url, opts)});
  return oauth.complete({model: 'example', messages: []});
}

test('Responses stream longer than 150000 characters is truncated, not rejected', async () => {
  const chunk = 'a'.repeat(50000);
  const delta = {type: 'response.output_text.delta', delta: chunk};
  const output = await streamWith(sse(delta, delta, delta, delta, {type: 'response.completed'}));
  assert.equal(output.length, 150000);
});

test('Responses stream beyond the byte cap still fails', async () => {
  const delta = {type: 'response.output_text.delta', delta: 'b'.repeat(500000)};
  const events = Array.from({length: 10}, () => delta);
  await assert.rejects(streamWith(sse(...events, {type: 'response.completed'})), error => error.status === 502);
});
test('a rejected token exchange says which step failed with the upstream status and OAuth error code, never the body text',async()=>{
  const h=harness();
  h.setTokenPatch(()=>Response.json({error:'invalid_client',error_description:'secret-access detail'},{status:401}));
  await assert.rejects(h.login(),error=>{
    assert.match(error.message,/换取令牌，上游状态 401，invalid_client/);
    assert.doesNotMatch(error.message,/secret|detail/);
    return true;
  });
  h.setTokenPatch(()=>new Response('<html>blocked</html>',{status:403}));
  await assert.rejects(h.login(),/换取令牌，上游状态 403）/);
  assert.equal(h.oauth.status().connected,false);
});
test('status reports boundEmail only while bound but disconnected, and lastError null at first', async () => {
  const h = harness();
  h.setClaims({email: 'bound@example.com'});
  assert.deepEqual(h.oauth.status(), {connected: false, email: null, boundEmail: null, lastError: null});
  await h.login();
  assert.deepEqual(h.oauth.status(), {connected: true, email: 'bound@example.com', boundEmail: null, lastError: null});
  await h.oauth.logout();
  assert.deepEqual(h.oauth.status(), {connected: false, email: 'bound@example.com', boundEmail: 'bound@example.com', lastError: null});
});
test('a failed callback records lastError and a successful one clears it', async () => {
  const h = harness();
  const a = await h.start();
  await assert.rejects(h.oauth.handleCallback({state: a.searchParams.get('state'), error: 'access_denied'}));
  assert.match(h.oauth.status().lastError, /取消/);
  h.setScopes('openid');
  await assert.rejects(h.login());
  assert.match(h.oauth.status().lastError, /套餐/);
  h.setScopes(scope);
  await h.login();
  assert.equal(h.oauth.status().lastError, null);
  assert.doesNotMatch(JSON.stringify(h.oauth.status()), /secret|token/);
});
test('an unexpected callback failure records a safe lastError', async () => {
  const h = harness();
  h.setTokenPatch(() => Response.json({error: 'invalid_client'}, {status: 401}));
  await assert.rejects(h.login());
  assert.match(h.oauth.status().lastError, /换取令牌，上游状态 401，invalid_client/);
});
test('a callback with an unknown state does not write lastError', async () => {
  const h = harness();
  await h.start();
  await assert.rejects(h.oauth.handleCallback({state: 'wrong', code: 'x'}));
  assert.equal(h.oauth.status().lastError, null);
});
test('a callback with no pending attempt does not write lastError', async () => {
  const h = harness();
  await h.login();
  await assert.rejects(h.oauth.handleCallback({state: 'old', error: 'access_denied'}));
  assert.equal(h.oauth.status().lastError, null);
});
test('a stale callback failing after logout, unbind or a new login cannot write lastError', async () => {
  for (const action of ['logout', 'unbind', 'start']) {
    const h = harness();
    const a = await h.start();
    const release = h.holdTokens();
    const stale = h.oauth.handleCallback({state: a.searchParams.get('state'), code: 'code', client_id: 'oaiapp_test'});
    await new Promise(r => setTimeout(r, 5));
    await (action === 'start' ? h.start() : h.oauth[action]());
    release();
    await assert.rejects(stale);
    assert.equal(h.oauth.status().lastError, null, action);
  }
});
test('start, logout and unbind clear an earlier lastError', async () => {
  for (const action of ['logout', 'unbind', 'start']) {
    const h = harness();
    const a = await h.start();
    await assert.rejects(h.oauth.handleCallback({state: a.searchParams.get('state'), error: 'access_denied'}));
    assert.ok(h.oauth.status().lastError);
    await (action === 'start' ? h.start() : h.oauth[action]());
    assert.equal(h.oauth.status().lastError, null, action);
  }
});
test('only known OAuth error codes are shown, others become 其他', async () => {
  const h = harness();
  let a = await h.start();
  await assert.rejects(h.oauth.handleCallback({state: a.searchParams.get('state'), error: 'server_error'}));
  assert.match(h.oauth.status().lastError, /server_error/);
  a = await h.start();
  await assert.rejects(h.oauth.handleCallback({state: a.searchParams.get('state'), error: 'evil<script>'}));
  assert.doesNotMatch(h.oauth.status().lastError, /evil|script/);
  assert.match(h.oauth.status().lastError, /其他/);
  const g = harness();
  g.setTokenPatch(() => Response.json({error: 'made_up_code'}, {status: 400}));
  await assert.rejects(g.login());
  assert.doesNotMatch(g.oauth.status().lastError, /made_up_code/);
  assert.match(g.oauth.status().lastError, /其他/);
});
test('unbind clears every ChatGPT field except the host id, revokes the refresh token and allows another account', async () => {
  const h = harness();
  h.setClaims({email: 'bound@example.com'});
  await h.login();
  const host = h.store.getOAuth().ext_agent_host_id;
  const result = await h.oauth.unbind();
  assert.equal(result.connected, false);
  assert.equal(result.revoked, true);
  assert.deepEqual(h.store.getOAuth(), {ext_agent_host_id: host});
  assert.ok(h.calls.some(c => c.url.endsWith('/oauth/revoke')));
  assert.deepEqual(h.oauth.status(), {connected: false, email: null, boundEmail: null, lastError: null});
  h.setClaims({sub: 'another-person', email: 'other@example.com'});
  await h.login();
  assert.equal(h.store.getOAuth().subject, 'another-person');
  assert.equal(h.store.getOAuth().ext_agent_host_id, host);
});
test('unbind clears lastError, works when not connected, and warns when revocation fails', async () => {
  const h = harness();
  await h.login();
  await h.oauth.logout();
  h.setClaims({sub: 'another-person'});
  await assert.rejects(h.login());
  assert.ok(h.oauth.status().lastError);
  const result = await h.oauth.unbind();
  assert.equal(result.revoked, true);
  assert.equal(h.oauth.status().lastError, null);
  assert.equal(h.oauth.status().boundEmail, null);
  const failing = harness();
  await failing.login();
  const oauth = createOAuth({store: failing.store, fetchImpl: async () => { throw new Error('secret'); }});
  const warned = await oauth.unbind();
  assert.equal(warned.revoked, false);
  assert.match(warned.warning, /尚未确认/);
  assert.doesNotMatch(JSON.stringify(warned), /secret/);
  assert.deepEqual(failing.store.getOAuth(), {ext_agent_host_id: failing.store.getOAuth().ext_agent_host_id});
});
test('unbind during refresh cannot restore tokens', async () => {
  const h = harness();
  await h.login();
  h.advance(3600 * 1000);
  const release = h.holdTokens();
  const refreshing = h.oauth.getAccessToken();
  await new Promise(r => setTimeout(r, 5));
  await h.oauth.unbind();
  release();
  await assert.rejects(refreshing);
  assert.equal(h.oauth.status().connected, false);
  assert.equal(h.store.getOAuth().refresh_token, undefined);
  assert.equal(h.store.getOAuth().subject, undefined);
});
test('the account-mismatch message points to unbinding', async () => {
  const h = harness();
  h.setClaims({email: 'bound@example.com'});
  await h.login();
  h.setClaims({sub: 'another-person'});
  await assert.rejects(h.login(), /bound@example\.com.*解除绑定/);
});
