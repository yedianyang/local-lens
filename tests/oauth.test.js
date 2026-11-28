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
function harness() {
  let value = null, time = Date.now(), claims = {}, scopes = scope, refreshCalls = 0;
  const calls = [];
  let auth, tokenGate;
  const store = {getOAuth:()=>structuredClone(value), setOAuth:v=>{value=structuredClone(v);}};
  const fetchImpl = async (url, opts={}) => {
    calls.push({url:String(url),opts});
    if (String(url).endsWith('openid-configuration')) return Response.json({issuer,jwks_uri:issuer+'/.well-known/jwks.json',revocation_endpoint:issuer+'/api/accounts/oauth/revoke'});
    if (String(url).endsWith('jwks.json')) return Response.json({keys:[jwk]});
    if (String(url).endsWith('/oauth/revoke')) return new Response(null,{status:200});
    if (String(url).endsWith('/oauth/token')) {
      const nonce=auth?.searchParams.get('nonce');
      if(tokenGate) await tokenGate;
      const body = new URLSearchParams(opts.body);
      if(body.get('grant_type')==='refresh_token') { refreshCalls++; await new Promise(r=>setTimeout(r,5)); }
      return Response.json({access_token:'secret-access',refresh_token:'secret-refresh-'+refreshCalls,token_type:'Bearer',expires_in:3600,scope:scopes,
        id_token:jwt({iss:issuer,aud:'oaiapp_test',sub:'subject',exp:Math.floor(time/1000)+3600,nonce,...claims})});
    }
    if (String(url).endsWith('/responses')) return new Response('data: '+JSON.stringify({type:'response.output_text.delta',delta:'hello'})+'\n\ndata: '+JSON.stringify({type:'response.completed'})+'\n\n',{headers:{'Content-Type':'text/event-stream'}});
    throw new Error('Unexpected request');
  };
  const oauth=createOAuth({store,fetchImpl,now:()=>time});
  return {oauth,store,calls,fetchImpl,setClaims:v=>{claims=v},setScopes:v=>{scopes=v},advance:ms=>{time+=ms},
    holdTokens(){let release;tokenGate=new Promise(r=>{release=r});return ()=>{tokenGate=null;release()};},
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
