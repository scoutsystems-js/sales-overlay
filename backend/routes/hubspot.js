'use strict';
const express = require('express');
const path = require('node:path');
const { createClient } = require('@supabase/supabase-js');
const { requireAuth } = require('../middleware/auth');
const { readHubSpotConfig, createHubSpotOAuth } = require('../lib/hubspot-oauth-provider');
const { createHubSpotLifecycleStore } = require('../lib/hubspot-lifecycle-store');
const { readOwners } = require('../lib/hubspot-readonly-client');
const { createHubSpotSyncService } = require('../lib/hubspot-sync-service');
const { createCloserReader } = require('../lib/hubspot-closer-reader');
const { meetingEvidence } = require('../lib/hubspot-meeting-evidence');
const { matchCallMeeting } = require('../lib/hubspot-call-match');
const teamRoutes = require('./team');
const COOKIE = 'scout_hubspot_browser';
const secret = /^[A-Za-z0-9_-]{43}$/;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function createHubSpotRouter(options = {}) {
  const router = express.Router();
  const authenticate = options.authenticate || requireAuth;
  // A pilot requires a single team and an explicit list of its permitted users.
  // Neither the flag nor a malformed/empty allowlist can enable access alone.
  const pilotPolicy = options.pilotPolicy || (() => {
    try {
      readHubSpotConfig();
      const team=process.env.HUBSPOT_PILOT_TEAM_ID;
      const users=(process.env.HUBSPOT_PILOT_USER_IDS || '').split(',').map(x=>x.trim());
      if (!uuid.test(team || '') || !users.length || users.some(id=>!uuid.test(id))) return null;
      return {team,users};
    } catch (_) { return null; }
  });
  const allowedActor = actor => {
    if (options.pilotAllowed) return options.pilotAllowed(actor);
    const policy=pilotPolicy();
    const team=actor.role==='user' && actor.managed_by ? actor.managed_by : actor.user_id;
    return !!policy && policy.team===team && policy.users.includes(actor.user_id);
  };
  let database;
  const db = options.database || (() => {
    if (!database) {
      if (!process.env.SUPABASE_URL || !process.env.SUPABASE_SERVICE_ROLE_KEY) throw new Error('unavailable');
      database = createClient(process.env.SUPABASE_URL, process.env.SUPABASE_SERVICE_ROLE_KEY, {auth:{persistSession:false}});
    }
    return database;
  });
  const profile = options.profile || (async id => {
    const result = await db().from('user_profiles').select('user_id,role,active,managed_by').eq('user_id',id).maybeSingle();
    if (result.error) throw new Error('unavailable');
    return result.data;
  });
  const runtime = options.runtime || (() => {
    if (!pilotPolicy()) throw new Error('hubspot_not_ready');
    const config=readHubSpotConfig();
    const store=createHubSpotLifecycleStore(db(),config.key);
    const provider=createHubSpotOAuth(config);
    const syncService=createHubSpotSyncService({store,provider});
    const meetingService=async (team,name)=>{const snapshot=await syncService.current(team);return {...meetingEvidence({name,...snapshot.data,authorizedOwnerIds:snapshot.owners}),observedAt:snapshot.completedAt};};
    return {config,store,provider,meetingService,syncService,closerReader:createCloserReader({store,provider})};
  });
  const okActor = async id => {
    const actor = await profile(id);
    return !!(actor && actor.user_id === id && actor.active === true && ['user','manager','owner'].includes(actor.role) && allowedActor(actor));
  };
  const run = handler => async (req,res) => {
    res.set('Cache-Control','no-store');
    res.set('Referrer-Policy','no-referrer');
    try { await handler(req,res); } catch (_) { if (!res.headersSent) res.status(503).json({code:'hubspot_unavailable'}); }
  };
  const gate = async (req,res,next) => {
    try {
      const actor=req.user && await profile(req.user.id);
      if (!actor || actor.user_id!==req.user.id || actor.active!==true || !['user','manager','owner'].includes(actor.role) || (req.query.team && req.query.team !== req.user.id)) return res.status(403).json({code:'hubspot_forbidden'});
      if (!allowedActor(actor)) {
        if (req.path === '/availability') return res.set('Cache-Control','no-store').json({available:false});
        return res.status(403).json({code:'hubspot_forbidden'});
      }
      req.user.role=actor.role;req.hubspotTeam=actor.role==='user' && actor.managed_by ? actor.managed_by : actor.user_id;
      req.hubspotShared=actor.role==='user' && !!actor.managed_by;next();
    } catch (_) { res.status(503).json({code:'hubspot_unavailable'}); }
  };
  const browserCookie = req => {
    const parts = (req.headers.cookie || '').split(';').map(s => s.trim()).filter(s => s.startsWith(COOKIE+'='));
    if (parts.length !== 1) return null;
    const value = parts[0].slice(COOKIE.length+1);
    return secret.test(value) ? value : null;
  };
  const originOk = (req,config) => req.get('origin') === new URL(config.redirectUri).origin;
  const cookieOptions = {httpOnly:true,secure:true,sameSite:'lax',path:'/hubspot',maxAge:600000};
  const prepared = () => {
    if (!pilotPolicy()) throw new Error('hubspot_not_ready');
    const x = runtime();
    if (!x || !x.config || !x.store || !x.provider) throw new Error('unavailable');
    return x;
  };
  async function sharedOwner(req,store) {
    if(!req.hubspotShared) return null;
    const actor=await profile(req.user.id), manager=await profile(req.hubspotTeam);
    if(!actor || actor.active!==true || actor.role!=='user' || actor.managed_by!==req.hubspotTeam
      || !manager || manager.active!==true || !['manager','owner'].includes(manager.role)) throw new Error('hubspot_forbidden');
    try {
      const reader=prepared().closerReader;
      return reader?.access ? (await reader.access(req.hubspotTeam,req.user.id)).ownerId : await store.closerIdentity(req.hubspotTeam,req.user.id);
    } catch (_) { return null; }
  }
  router.get('/availability', authenticate, gate, run(async (_req,res) => {
    res.json({available:true});
  }));
  router.get('/callback', run(async (_req,res) => {
    prepared();
    res.set('Content-Security-Policy',"default-src 'none'; script-src 'self'; connect-src 'self'; base-uri 'none'; frame-ancestors 'none'");
    res.sendFile(path.join(__dirname,'../web/hubspot-complete.html'));
  }));
  router.get('/status',authenticate,gate,run(async (req,res) => {
    const {store}=prepared();
    const teamId=req.hubspotTeam, own=req.hubspotShared ? await sharedOwner(req,store) : null;
    const value=await store.status(teamId);
    if(req.hubspotShared) return res.json({connected:!!own && value?.state==='active',shared:true,role:req.user.role,state:value?.state || 'disconnected',sync:own?'live':'reconnect',lastSynced:null});
    const sync=store.syncStatus ? await store.syncStatus(teamId) : null;
    const time=Date.parse(sync?.completed_at);
    const owners=value?.state==='active' && store.ownerIds ? (await store.ownerIds(teamId)).slice().sort() : [];
    const valid=sync?.state==='complete' && value?.generation===sync.generation && value?.binding_id===sync.binding_id && value?.portal_id===sync.portal_id
      && Array.isArray(sync.owner_ids) && sync.owner_ids.join('\0')===owners.join('\0') && owners.length>0
      && Date.parse(value.expires_at)>Date.now()+60000 && Number.isFinite(time) && time<=Date.now() && Date.now()-time<=3600000;
    const needsReconnect=value?.state==='refreshing' || (!req.hubspotShared && req.user.role==='user' && value?.state==='active' && owners.length!==1);
    res.json({connected:!!value && value.state === 'active' && !needsReconnect && (!req.hubspotShared || !!own), shared:req.hubspotShared, role:req.user.role, state:needsReconnect?'refreshing':value?.state || 'disconnected',sync:valid?'current':sync?.state==='syncing'?'syncing':sync?.state==='failed'?'failed':sync?'stale':'never',lastSynced:sync?.completed_at || null});
  }));
  router.post('/sync',authenticate,gate,run(async(req,res)=>{
    const {config,syncService}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    if (!syncService) return res.status(503).json({code:'hubspot_unavailable'});
    if(req.hubspotShared) {if(!await sharedOwner(req,prepared().store)) return res.status(403).json({code:'hubspot_forbidden'});return res.json({state:'live'});}
    await syncService.sync(req.hubspotTeam);res.json({state:'complete'});
  }));
  router.post('/connect',authenticate,gate,run(async (req,res) => {
    const {config,store,provider}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    if(req.hubspotShared) {const connection=await store.status(req.hubspotTeam);if(!connection || connection.state!=='active')return res.status(409).json({code:'hubspot_team_not_connected'});}
    const result=await store.begin(req.hubspotTeam,req.user.id);
    res.cookie(COOKIE,result.browser,cookieOptions);
    res.json({url:provider.authorizationUrl(result.state)});
  }));
  router.post('/complete',authenticate,gate,run(async (req,res) => {
    const {config,store,provider}=prepared(), browser=browserCookie(req);
    const state=req.body?.state, code=req.body?.code;
    if (!originOk(req,config) || !browser || typeof state !== 'string' || !secret.test(state)
        || typeof code !== 'string' || !code || code.length > 4096) return res.status(400).json({code:'hubspot_invalid_state'});
    res.clearCookie(COOKIE,{...cookieOptions,maxAge:undefined});
    if (!await store.consume(req.hubspotTeam,req.user.id,state,browser)) return res.status(400).json({code:'hubspot_invalid_state'});
    const token=await provider.exchange(code);
    let personalOwner=null, personalHubUser=null;
    if(req.user.role==='user') {
      const identity=await provider.identity(token.accessToken,token.portalId);
      personalHubUser=identity.userId;
      const owners=await (options.readOwners || readOwners)({accessToken:token.accessToken});
      const matches=owners.filter(owner=>owner.userId===identity.userId);
      if(matches.length!==1) return res.status(409).json({code:'hubspot_owner_unverified'});
      personalOwner=matches[0].id;
    }
    if (!await okActor(req.user.id)) return res.status(403).json({code:'hubspot_forbidden'});
    if(req.hubspotShared) {
      const bound=await store.bindCloser(req.hubspotTeam,req.user.id,state,browser,token.portalId,personalOwner,personalHubUser,token.accessToken,token.refreshToken,new Date(Date.now()+token.expiresIn*1000).toISOString());
      if(!bound)return res.status(409).json({code:'hubspot_connection_conflict'});
      return res.json({connected:true});
    }
    const bound=await store.bind(req.user.id,req.user.id,state,browser,{...token,expiresAt:new Date(Date.now()+token.expiresIn*1000).toISOString()});
    if (!bound) return res.status(409).json({code:'hubspot_connection_conflict'});
    if(personalOwner) {
      const current=await store.status(req.user.id);
      if (!current || !await store.setOwnerIds(req.user.id,current.generation,token.portalId,[personalOwner])) return res.status(409).json({code:'hubspot_connection_conflict'});
    }
    res.json({connected:true});
  }));
  router.post('/refresh',authenticate,gate,run(async (req,res) => {
    const {config,store,provider}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    if(req.hubspotShared)return res.status(403).json({code:'hubspot_forbidden'});
    const current=await store.status(req.user.id);
    if (!current || current.state !== 'active') return res.status(409).json({code:'hubspot_reconnect_required'});
    const claim=await store.claimRefresh(req.user.id,current.generation);
    const token=await provider.refresh(claim.refreshToken);
    if (token.portalId !== claim.portalId || !await okActor(req.user.id)) return res.status(409).json({code:'hubspot_reconnect_required'});
    const done=await store.finishRefresh(req.user.id,current.generation,claim.operation,{...token,refreshToken:token.refreshToken || claim.refreshToken,expiresAt:new Date(Date.now()+token.expiresIn*1000).toISOString()});
    if (!done) return res.status(409).json({code:'hubspot_reconnect_required'});
    res.json({connected:true});
  }));
  router.post('/meeting-status',authenticate,gate,run(async (req,res) => {
    const {config,meetingService,store,closerReader}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    let result, owner;
    if(req.hubspotShared) {
      owner=await sharedOwner(req,store);if(!owner || !closerReader)return res.status(403).json({code:'hubspot_forbidden'});
      const snapshot=await closerReader.read(req.hubspotTeam,req.user.id);
      if(snapshot.owners.length!==1 || snapshot.owners[0]!==owner) throw new Error('hubspot_connection_changed');
      result={...meetingEvidence({name:req.body?.name,...snapshot.data,authorizedOwnerIds:[owner]}),observedAt:snapshot.completedAt};
      if(await sharedOwner(req,store)!==owner || (await closerReader.access(req.hubspotTeam,req.user.id)).generation!==snapshot.generation)return res.status(403).json({code:'hubspot_forbidden'});
    } else {
      if (typeof meetingService !== 'function') return res.status(503).json({code:'hubspot_unavailable'});
      result=await meetingService(req.user.id,req.body?.name);
    }
    if (!await okActor(req.user.id)) return res.status(403).json({code:'hubspot_forbidden'});
    res.json(result);
  }));
  router.get('/call-status/:id',authenticate,gate,run(async (req,res) => {
    const {syncService,store,closerReader}=prepared();
    if (!syncService || !/^[0-9a-f-]{36}$/i.test(req.params.id)) return res.status(400).json({code:'hubspot_unavailable'});
    const database=db(), resolve=options.resolveTeam || teamRoutes._resolveTeam;
    const team=req.user.role==='user'?{keyId:req.user.id,mode:'own',memberIds:[req.user.id]}:await resolve(database,req);
    if (!team || team.keyId!==req.user.id || team.mode!=='own' || !Array.isArray(team.memberIds)) return res.status(403).json({code:'hubspot_forbidden'});
    const call=await database.from('fathom_calls').select('id,user_id').eq('id',req.params.id).maybeSingle();
    if (call.error || !call.data || !team.memberIds.includes(call.data.user_id)) return res.status(404).json({code:'hubspot_unavailable'});
    const appointments=await database.from('calendar_appointments').select('matched_call_id,external_attendee_email,scheduled_start').eq('user_id',call.data.user_id).eq('matched_call_id',req.params.id).limit(2);
    if (appointments.error || !Array.isArray(appointments.data)) throw new Error('unavailable');
    const own=req.hubspotShared ? await sharedOwner(req,store) : null;
    if(req.hubspotShared && !own)return res.status(403).json({code:'hubspot_forbidden'});
    const snapshot=req.hubspotShared ? await closerReader.read(req.hubspotTeam,req.user.id) : await syncService.current(req.hubspotTeam);
    if(req.hubspotShared && (snapshot.owners.length!==1 || snapshot.owners[0]!==own)) throw new Error('hubspot_connection_changed');
    const result=matchCallMeeting({callId:req.params.id,appointments:appointments.data,...snapshot.data,authorizedOwnerIds:req.hubspotShared?[own]:snapshot.owners});
    if(req.hubspotShared && (await sharedOwner(req,store)!==own || (await closerReader.access(req.hubspotTeam,req.user.id)).generation!==snapshot.generation))return res.status(403).json({code:'hubspot_forbidden'});
    if (!await okActor(req.user.id)) return res.status(403).json({code:'hubspot_forbidden'});
    const after=req.user.role==='user'?{keyId:req.user.id,mode:'own',memberIds:[req.user.id]}:await resolve(database,req);
    if (!after || after.keyId!==team.keyId || after.mode!=='own' || !after.memberIds.includes(call.data.user_id)) return res.status(403).json({code:'hubspot_forbidden'});
    res.json({...result,observedAt:snapshot.completedAt});
  }));
  async function ownersFor(team,store,syncService) {
    const preparedAccess=syncService ? await syncService.access(team) : null;
    const before=preparedAccess ? preparedAccess.current : await store.status(team);
    if (!before || before.state !== 'active') throw new Error('hubspot_reconnect');
    const token=preparedAccess ? preparedAccess.token : await store.readAccess(team,before.generation);
    if (token.portalId !== before.portal_id) throw new Error('hubspot_connection_changed');
    const owners=await (options.readOwners || readOwners)({accessToken:token.accessToken});
    const after=await store.status(team);
    if (!after || after.state !== 'active' || after.generation!==before.generation || after.portal_id!==before.portal_id) throw new Error('hubspot_connection_changed');
    return {before,owners};
  }
  router.get('/owners',authenticate,gate,run(async (req,res) => {
    if(req.user.role==='user') return res.status(403).json({code:'hubspot_forbidden'});
    const {store,syncService}=prepared(); const {owners}=await ownersFor(req.user.id,store,syncService);
    if (!await okActor(req.user.id)) return res.status(403).json({code:'hubspot_forbidden'});
    res.json({owners,selected:await store.ownerIds(req.user.id)});
  }));
  router.post('/owners',authenticate,gate,run(async (req,res) => {
    if(req.user.role==='user') return res.status(403).json({code:'hubspot_forbidden'});
    const {config,store,syncService}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    const selected=req.body?.ownerIds;
    if (!Array.isArray(selected) || selected.length>500 || selected.some(id=>typeof id!=='string') || new Set(selected).size!==selected.length) return res.status(400).json({code:'hubspot_invalid_selection'});
    const {before,owners}=await ownersFor(req.user.id,store,syncService), allowed=new Set(owners.map(owner=>owner.id));
    if (selected.some(id=>!allowed.has(id))) return res.status(400).json({code:'hubspot_invalid_selection'});
    if (!await store.setOwnerIds(req.user.id,before.generation,before.portal_id,selected)) return res.status(409).json({code:'hubspot_connection_changed'});
    res.json({saved:true});
  }));
  router.delete('/connection',authenticate,gate,run(async (req,res) => {
    const {config,store}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    if(req.hubspotShared) {await sharedOwner(req,store);await store.unlinkCloser(req.hubspotTeam,req.user.id);return res.json({disconnected:true,provider_revoked:false,action:'Your Scout login is disconnected. The team’s HubSpot connection remains active.'});}
    const current=await store.status(req.user.id);
    if (current && !await store.disconnect(req.user.id,current.generation)) return res.status(409).json({code:'hubspot_connection_changed'});
    res.json({disconnected:true, provider_revoked:false, action:'Remove Scout in HubSpot to revoke its access.'});
  }));
  return router;
}
module.exports = { createHubSpotRouter };
