'use strict';

// Unwired provider adapter. It does not persist credentials, select a team,
// expose routes, refresh automatically, or revoke grants.
const ALLOWED_SCOPES = new Set(['oauth', 'crm.objects.contacts.read', 'crm.objects.deals.read', 'crm.objects.owners.read']);
const PILOT_SCOPES = Object.freeze(['crm.objects.contacts.read', 'crm.objects.owners.read']);

function readHubSpotConfig(env = process.env) {
  const key = env.HUBSPOT_TOKEN_KEY;
  if (env.HUBSPOT_ENABLED !== 'true' || !env.HUBSPOT_CLIENT_ID || !env.HUBSPOT_CLIENT_SECRET
      || typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)
      || Buffer.from(key, 'base64').length !== 32 || Buffer.from(key, 'base64').toString('base64') !== key) throw new Error('hubspot_not_configured');
  const config = { clientId:env.HUBSPOT_CLIENT_ID, clientSecret:env.HUBSPOT_CLIENT_SECRET,
    redirectUri:env.HUBSPOT_REDIRECT_URI, key, scopes:[...PILOT_SCOPES] };
  let redirect;
  try { redirect = new URL(config.redirectUri); } catch (_) { throw new Error('hubspot_not_configured'); }
  if (redirect.protocol !== 'https:' || redirect.pathname !== '/hubspot/callback' || redirect.search || redirect.hash || redirect.username || redirect.password) throw new Error('hubspot_not_configured');
  return config;
}

function createHubSpotOAuth(config, fetchImpl = globalThis.fetch) {
  let redirect;
  try { redirect = new URL(config.redirectUri); } catch (_) { throw new Error('hubspot_not_configured'); }
  if (!config.clientId || !config.clientSecret || redirect.protocol !== 'https:' || redirect.username || redirect.password
      || redirect.search || redirect.hash || !Array.isArray(config.scopes) || !config.scopes.length
      || config.scopes.some(scope => !ALLOWED_SCOPES.has(scope))) throw new Error('hubspot_not_configured');

  function authorizationUrl(state) {
    if (typeof state !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(state)) throw new Error('hubspot_invalid_state');
    const url = new URL('https://app.hubspot.com/oauth/authorize');
    url.searchParams.set('client_id', config.clientId);
    url.searchParams.set('redirect_uri', config.redirectUri);
    url.searchParams.set('scope', config.scopes.join(' '));
    url.searchParams.set('state', state);
    return url.href;
  }

  async function token(grantType, value) {
    if (typeof value !== 'string' || !value) throw new Error('hubspot_authorization_failed');
    const body = new URLSearchParams({ client_id:config.clientId, client_secret:config.clientSecret, grant_type:grantType });
    if (grantType === 'authorization_code') { body.set('code',value); body.set('redirect_uri',config.redirectUri); }
    else body.set('refresh_token',value);
    let result;
    try {
      result = await fetchImpl('https://api.hubspot.com/oauth/2026-09/token', { method:'POST', redirect:'error', signal:AbortSignal.timeout(15000), headers:{ 'Content-Type':'application/x-www-form-urlencoded', Accept:'application/json' }, body:body.toString() });
    } catch (_) { throw new Error('hubspot_authorization_unavailable'); }
    if (!result.ok) throw new Error('hubspot_authorization_failed');
    let data;
    try { data = await result.json(); } catch (_) { throw new Error('hubspot_invalid_token_response'); }
    const portalId = String(data?.hub_id ?? '');
    if (typeof data?.access_token !== 'string' || !data.access_token || !/^[0-9]+$/.test(portalId)
        || (typeof data.hub_id !== 'string' && (!Number.isSafeInteger(data.hub_id) || data.hub_id < 0))
        || !Number.isFinite(data.expires_in) || data.expires_in <= 0
        || !Array.isArray(data.scopes) || !config.scopes.every(scope => data.scopes.includes(scope))
        || (grantType === 'authorization_code' && (typeof data.refresh_token !== 'string' || !data.refresh_token))
        || (data.refresh_token !== undefined && (typeof data.refresh_token !== 'string' || !data.refresh_token))) throw new Error('hubspot_invalid_token_response');
    return { accessToken:data.access_token, refreshToken:data.refresh_token || null, expiresIn:data.expires_in, portalId, scopes:data.scopes };
  }

  async function identity(accessToken,portalId) {
    if (typeof accessToken!=='string' || !accessToken || typeof portalId!=='string' || !/^[0-9]+$/.test(portalId)) throw new Error('hubspot_identity_unavailable');
    let response;
    try {response=await fetchImpl('https://api.hubspot.com/oauth/2026-09/token/introspect',{method:'POST',redirect:'error',signal:AbortSignal.timeout(15000),headers:{'Content-Type':'application/x-www-form-urlencoded',Accept:'application/json'},body:new URLSearchParams({client_id:config.clientId,client_secret:config.clientSecret,token_type_hint:'access_token',token:accessToken}).toString()});}
    catch (_) {throw new Error('hubspot_identity_unavailable');}
    if(!response.ok)throw new Error('hubspot_identity_unavailable');
    let data;try{data=await response.json();}catch(_){throw new Error('hubspot_identity_unavailable');}
    const validId=v=>(typeof v==='string' && /^[0-9]+$/.test(v)) || (Number.isSafeInteger(v) && v>=0);
    if(data?.active!==true || data.signed_access_token?.isUserLevel!==true || data.client_id!==config.clientId || !validId(data.hub_id) || String(data.hub_id)!==portalId || !validId(data.user_id)) throw new Error('hubspot_identity_unavailable');
    return {userId:String(data.user_id)};
  }
  return { authorizationUrl, exchange:code => token('authorization_code',code), refresh:refreshToken => token('refresh_token',refreshToken), identity };
}

module.exports = { createHubSpotOAuth, readHubSpotConfig };
