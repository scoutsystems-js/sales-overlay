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
    const validateActor=async(team,user)=>{const before=await Promise.all([store.profileRevision(user),store.profileRevision(team)]);const [actor,manager]=await Promise.all([profile(user),profile(team)]);const after=await Promise.all([store.profileRevision(user),store.profileRevision(team)]);if(before.join('\0')!==after.join('\0')||!actor||actor.active!==true||actor.role!=='user'||actor.managed_by!==team||!manager||manager.active!==true||!['manager','owner'].includes(manager.role))throw Error('hubspot_forbidden');return {actorRevision:after[0],managerRevision:after[1]};};
    return {config,store,provider,meetingService,syncService,closerReader:createCloserReader({store,provider,validateActor})};
  });
  const okActor = async (id,expected) => {
    const actor = await profile(id);
    return !!(actor && actor.user_id === id && actor.active === true && ['manager','owner'].includes(actor.role) && allowedActor(actor) && expected && actor.role===expected.role && (actor.managed_by||null)===expected.managed_by);
  };
  const run = handler => async (req,res) => {
    res.set('Cache-Control','no-store');
    res.set('Referrer-Policy','no-referrer');
    try { await handler(req,res); } catch (error) { if (!res.headersSent) {if(error?.message==='hubspot_rate_limited')return res.status(429).json({code:'hubspot_rate_limited'});if(error?.message==='hubspot_evidence_too_large')return res.status(422).json({code:'hubspot_evidence_too_large'});res.status(503).json({code:'hubspot_unavailable'});} }
  };
  const gate = async (req,res,next) => {
    try {
      const actor=req.user && await profile(req.user.id);
      if (!actor || actor.user_id!==req.user.id || actor.active!==true || !['user','manager','owner'].includes(actor.role) || (req.query.team && req.query.team !== req.user.id)) return res.status(403).json({code:'hubspot_forbidden'});
      // Enrollment authority and durable standalone-purpose proof are not yet
      // available. Do not expose any closer controls based on legacy mappings.
      if(actor.role==='user') {
        if(req.path==='/availability')return res.set('Cache-Control','no-store').json({available:false});
        return res.status(403).json({code:'hubspot_forbidden'});
      }
      if (!allowedActor(actor)) {
        if (req.path === '/availability') return res.set('Cache-Control','no-store').json({available:false});
        return res.status(403).json({code:'hubspot_forbidden'});
      }
      req.user.role=actor.role;req.hubspotActor={role:actor.role,managed_by:actor.managed_by||null};req.hubspotTeam=actor.role==='user' && actor.managed_by ? actor.managed_by : actor.user_id;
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
  // Until Scout has a verified team-member/HubSpot-owner enrollment, a portal
  // listing is not team authority. Permit only the manager's own verified
  // user-level identity; standalone users remain blocked until their login has
  // a durable connection-purpose proof tied to the current role.
  async function personalScope(req,store,provider,syncService,requireSelected=true) {
    const revision=await store.profileRevision(req.user.id);
    const actor=await profile(req.user.id);
    if(!actor||actor.active!==true||!['manager','owner'].includes(actor.role)||actor.role!==req.hubspotActor.role||(actor.managed_by||null)!==req.hubspotActor.managed_by||!allowedActor(actor))throw Error('hubspot_forbidden');
    if(!syncService || !provider?.identity)throw Error('hubspot_identity_unavailable');
    const access=await syncService.access(req.hubspotTeam);
    const identity=await provider.identity(access.token.accessToken,access.token.portalId);
    const owners=await (options.readOwners || readOwners)({accessToken:access.token.accessToken});
    const matches=owners.filter(o=>o.userId===identity.userId);
    if(matches.length!==1)throw Error('hubspot_identity_unavailable');
    const selected=await store.ownerIds(req.hubspotTeam);
    const after=await profile(req.user.id),connection=await store.status(req.hubspotTeam);
    const afterRevision=await store.profileRevision(req.user.id);
    if(revision!==afterRevision||(req.hubspotRevision && req.hubspotRevision!==revision)||!after||after.active!==true||after.role!==req.hubspotActor.role||(after.managed_by||null)!==req.hubspotActor.managed_by||!allowedActor(after)||!connection||connection.generation!==access.current.generation||connection.binding_id!==access.current.binding_id||connection.portal_id!==access.token.portalId)throw Error('hubspot_forbidden');
    req.hubspotRevision=revision;
    if(requireSelected&&(selected.length!==1||selected[0]!==matches[0].id))throw Error('hubspot_mapping_required');
    return {owner:matches[0],before:access.current,selected};
  }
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
    const needsReconnect=value?.state==='refreshing' || (!req.hubspotShared && req.user.role==='user');
    res.json({connected:!!value && value.state === 'active' && !needsReconnect && (!req.hubspotShared || !!own), shared:req.hubspotShared, role:req.user.role, state:needsReconnect?'refreshing':value?.state || 'disconnected',sync:valid?'indexed_may_lag':sync?.state==='syncing'?'syncing':sync?.state==='failed'?'failed':sync?'stale':'never',lastSynced:sync?.completed_at || null});
  }));
  router.post('/sync',authenticate,gate,run(async(req,res)=>{
    const {config,syncService,store,provider}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    if (!syncService) return res.status(503).json({code:'hubspot_unavailable'});
    if(req.hubspotShared) {if(!await sharedOwner(req,prepared().store)) return res.status(403).json({code:'hubspot_forbidden'});return res.json({state:'live'});}
    const authorize=()=>personalScope(req,store,provider,syncService);await authorize();
    await syncService.sync(req.hubspotTeam,authorize);await authorize();res.json({state:'indexed_may_lag'});
  }));
  router.post('/connect',authenticate,gate,run(async (req,res) => {
    const {config,store,provider}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    if(req.hubspotShared) {const connection=await store.status(req.hubspotTeam);if(!connection || connection.state!=='active')return res.status(409).json({code:'hubspot_team_not_connected'});}
    const current=req.hubspotShared?null:await store.status(req.hubspotTeam);
    const result=current?.state==='refreshing'
      ? await store.beginRecovery(req.hubspotTeam,req.user.id,current.generation)
      : await store.begin(req.hubspotTeam,req.user.id);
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
    if (!await okActor(req.user.id,req.hubspotActor)) return res.status(403).json({code:'hubspot_forbidden'});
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
    if(req.user.role==='user')return res.status(403).json({code:'hubspot_forbidden'});
    const current=await store.status(req.user.id);
    if (!current || current.state !== 'active') return res.status(409).json({code:'hubspot_reconnect_required'});
    const claim=await store.claimRefresh(req.user.id,current.generation);
    const token=await provider.refresh(claim.refreshToken);
    if (token.portalId !== claim.portalId || !await okActor(req.user.id,req.hubspotActor)) return res.status(409).json({code:'hubspot_reconnect_required'});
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
      const after=await closerReader.access(req.hubspotTeam,req.user.id);
      if(await sharedOwner(req,store)!==owner || after.generation!==snapshot.generation || after.teamGeneration!==snapshot.teamGeneration || after.bindingId!==snapshot.bindingId)return res.status(403).json({code:'hubspot_forbidden'});
    } else {
      if (typeof meetingService !== 'function') return res.status(503).json({code:'hubspot_unavailable'});
      const before=await personalScope(req,store,prepared().provider,prepared().syncService);
      result=await meetingService(req.user.id,req.body?.name);
      const after=await personalScope(req,store,prepared().provider,prepared().syncService);
      if(before.before.generation!==after.before.generation||before.before.binding_id!==after.before.binding_id)throw Error('hubspot_connection_changed');
    }
    if (!await okActor(req.user.id,req.hubspotActor)) return res.status(403).json({code:'hubspot_forbidden'});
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
    if(!req.hubspotShared && call.data.user_id!==req.user.id)return res.status(403).json({code:'hubspot_forbidden'});
    const appointments=await database.from('calendar_appointments').select('matched_call_id,external_attendee_email,scheduled_start').eq('user_id',call.data.user_id).eq('matched_call_id',req.params.id).limit(2);
    if (appointments.error || !Array.isArray(appointments.data)) throw new Error('unavailable');
    const own=req.hubspotShared ? await sharedOwner(req,store) : null;
    if(req.hubspotShared && !own)return res.status(403).json({code:'hubspot_forbidden'});
    const beforeScope=!req.hubspotShared?await personalScope(req,store,prepared().provider,syncService):null;
    const snapshot=req.hubspotShared ? await closerReader.read(req.hubspotTeam,req.user.id) : await syncService.current(req.hubspotTeam);
    if(req.hubspotShared && (snapshot.owners.length!==1 || snapshot.owners[0]!==own)) throw new Error('hubspot_connection_changed');
    const result=matchCallMeeting({callId:req.params.id,appointments:appointments.data,...snapshot.data,authorizedOwnerIds:req.hubspotShared?[own]:snapshot.owners});
    if(req.hubspotShared) {const after=await closerReader.access(req.hubspotTeam,req.user.id);if(await sharedOwner(req,store)!==own||after.generation!==snapshot.generation||after.teamGeneration!==snapshot.teamGeneration||after.bindingId!==snapshot.bindingId)return res.status(403).json({code:'hubspot_forbidden'});}
    if(!req.hubspotShared){const after=await personalScope(req,store,prepared().provider,syncService);if(beforeScope.before.generation!==after.before.generation||beforeScope.before.binding_id!==after.before.binding_id)throw Error('hubspot_connection_changed');}
    if (!await okActor(req.user.id,req.hubspotActor)) return res.status(403).json({code:'hubspot_forbidden'});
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
    const {store,syncService,provider}=prepared(); const own=await personalScope(req,store,provider,syncService,false);
    if (!await okActor(req.user.id,req.hubspotActor)) return res.status(403).json({code:'hubspot_forbidden'});
    res.json({owners:[own.owner],selected:own.selected.filter(id=>id===own.owner.id)});
  }));
  router.post('/owners',authenticate,gate,run(async (req,res) => {
    if(req.user.role==='user') return res.status(403).json({code:'hubspot_forbidden'});
    const {config,store,syncService,provider}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    const selected=req.body?.ownerIds;
    if (!Array.isArray(selected) || selected.length>500 || selected.some(id=>typeof id!=='string') || new Set(selected).size!==selected.length) return res.status(400).json({code:'hubspot_invalid_selection'});
    const own=await personalScope(req,store,provider,syncService,false),before=own.before,allowed=new Set([own.owner.id]);
    if (selected.some(id=>!allowed.has(id))) return res.status(400).json({code:'hubspot_invalid_selection'});
    if (!await store.setOwnerIds(req.user.id,before.generation,before.portal_id,selected)) return res.status(409).json({code:'hubspot_connection_changed'});
    res.json({saved:true});
  }));
  router.delete('/connection',authenticate,gate,run(async (req,res) => {
    const {config,store}=prepared();
    if (!originOk(req,config)) return res.status(403).json({code:'hubspot_forbidden'});
    // Older browser tabs used DELETE as the first step of reconnect. Refuse
    // those requests so they cannot erase a connection during recovery.
    if (req.body?.intent !== 'disconnect') return res.status(409).json({code:'hubspot_reload_required'});
    if(req.hubspotShared) {await sharedOwner(req,store);await store.unlinkCloser(req.hubspotTeam,req.user.id);return res.json({disconnected:true,provider_revoked:false,action:'Your Scout login is disconnected. The team’s HubSpot connection remains active.'});}
    const current=await store.status(req.user.id);
    if (current && !await store.disconnect(req.user.id,current.generation)) return res.status(409).json({code:'hubspot_connection_changed'});
    res.json({disconnected:true, provider_revoked:false, action:'Remove Scout in HubSpot to revoke its access.'});
  }));
  return router;
}
module.exports = { createHubSpotRouter };
