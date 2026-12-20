'use strict';
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createHubSpotOAuth, readHubSpotConfig } = require('../lib/hubspot-oauth-provider');
const config = { clientId:'fixture-client', clientSecret:'fixture-secret', redirectUri:'https://scout.example/hubspot/callback', scopes:['crm.objects.contacts.read'] };
const reply = (status, data) => ({ ok:status>=200&&status<300, status, json:async()=>data });

test('authorization code and refresh use the current token endpoint with credentials only in the body', async () => {
  const calls=[];
  const client=createHubSpotOAuth(config,async(url,opts)=>{calls.push({url,opts});return reply(200,{access_token:'access',refresh_token:'refresh',expires_in:1800,hub_id:123,scopes:['crm.objects.contacts.read']});});
  const url=new URL(client.authorizationUrl('s'.repeat(43)));
  assert.equal(url.origin,'https://app.hubspot.com');
  assert.equal(url.searchParams.get('scope'),'crm.objects.contacts.read');
  const tokens=await client.exchange('code');
  await client.refresh('refresh');
  assert.equal(tokens.portalId,'123');
  assert.ok(calls.every(c=>c.url==='https://api.hubspot.com/oauth/2026-09/token' && c.opts.method==='POST' && !c.url.includes('fixture-secret')));
  assert.equal(new URLSearchParams(calls[0].opts.body).get('grant_type'),'authorization_code');
  assert.equal(new URLSearchParams(calls[1].opts.body).get('grant_type'),'refresh_token');
});

test('missing scopes, missing portal, malformed responses and failures reveal no provider details', async () => {
  for(const data of [ {access_token:'a',refresh_token:'r',expires_in:1800,hub_id:1,scopes:[]}, {access_token:'a',refresh_token:'r',expires_in:1800,scopes:['crm.objects.contacts.read']}, {access_token:'a',refresh_token:'r',expires_in:1800,hub_id:Number.MAX_SAFE_INTEGER + 1,scopes:['crm.objects.contacts.read']}, {} ]) {
    const client=createHubSpotOAuth(config,async()=>reply(200,data));
    await assert.rejects(client.exchange('code'),/hubspot_invalid_token_response/);
  }
  const client=createHubSpotOAuth(config,async()=>reply(400,{message:'SECRET provider body'}));
  await assert.rejects(client.refresh('invalid'),error=>error.message==='hubspot_authorization_failed' && !error.message.includes('SECRET'));
});

test('configuration fails closed by default and never permits write scopes', () => {
  assert.throws(()=>readHubSpotConfig({}),/hubspot_not_configured/);
  const env={HUBSPOT_ENABLED:'true',HUBSPOT_CLIENT_ID:'client',HUBSPOT_CLIENT_SECRET:'secret',HUBSPOT_REDIRECT_URI:'https://scout.example/hubspot/callback',HUBSPOT_TOKEN_KEY:Buffer.alloc(32,7).toString('base64')};
  const cfg=readHubSpotConfig(env);
  assert.deepEqual(cfg.scopes,['oauth','crm.objects.contacts.read','crm.objects.owners.read']);
  assert.throws(()=>readHubSpotConfig({...env,HUBSPOT_ENABLED:'false'}),/hubspot_not_configured/);
  assert.throws(()=>readHubSpotConfig({...env,HUBSPOT_TOKEN_KEY:'bad'}),/hubspot_not_configured/);
  assert.throws(()=>createHubSpotOAuth({...cfg,scopes:['crm.objects.deals.write']}),/hubspot_not_configured/);
});

test('pilot authorization requests the deployed app scopes and rejects incomplete grants', async () => {
  const env={HUBSPOT_ENABLED:'true',HUBSPOT_CLIENT_ID:'client',HUBSPOT_CLIENT_SECRET:'secret',HUBSPOT_REDIRECT_URI:'https://www.scoutsystems.io/hubspot/callback',HUBSPOT_TOKEN_KEY:Buffer.alloc(32,7).toString('base64')};
  const cfg=readHubSpotConfig(env);
  let granted=['oauth','crm.objects.contacts.read','crm.objects.owners.read'];
  const client=createHubSpotOAuth(cfg,async()=>reply(200,{access_token:'access',refresh_token:'refresh',expires_in:1800,hub_id:123,scopes:granted}));
  const url=new URL(client.authorizationUrl('s'.repeat(43)));
  assert.deepEqual(url.searchParams.get('scope').split(' '),granted);
  assert.equal(url.searchParams.get('redirect_uri'),env.HUBSPOT_REDIRECT_URI);
  await client.exchange('code');
  for(const missing of granted.slice()) {
    const all=['oauth','crm.objects.contacts.read','crm.objects.owners.read'];
    granted=all.filter(scope=>scope!==missing);
    await assert.rejects(client.exchange('code'),/hubspot_invalid_token_response/);
  }
});

test('closer identity must be active and belong to the exchanged app and portal',async()=>{
  let payload={active:true,client_id:'fixture-client',hub_id:123,user_id:55,signed_access_token:{isUserLevel:true}};
  const client=createHubSpotOAuth(config,async()=>reply(200,payload));
  assert.deepEqual(await client.identity('access','123'),{userId:'55'});
  for(const invalid of [{...payload,active:false},{...payload,hub_id:124},{...payload,client_id:'other'},{...payload,user_id:null},{...payload,signed_access_token:{isUserLevel:false}},{...payload,signed_access_token:null}]) {
    payload=invalid;await assert.rejects(client.identity('access','123'),/identity_unavailable/);
  }
});
