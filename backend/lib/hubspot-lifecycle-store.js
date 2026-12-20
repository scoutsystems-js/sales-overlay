'use strict';

// Server-only and deliberately unwired. Callers must authenticate and authorize
// actor/team membership before every operation. Never pass a service client to a browser.
const crypto = require('node:crypto');
const { sealToken, openToken } = require('./hubspot-auth-primitives');
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const secret = /^[A-Za-z0-9_-]{43}$/;
const hash = value => crypto.createHash('sha256').update(value).digest('hex');
function ids(...values) { if (values.some(value => typeof value !== 'string' || !uuid.test(value))) throw new Error('hubspot_invalid_context'); }
function hashes(state, browser) {
  if (typeof state !== 'string' || !secret.test(state) || typeof browser !== 'string' || !secret.test(browser)) throw new Error('hubspot_invalid_context');
  return { p_state_hash: hash(state), p_browser_hash: hash(browser) };
}

function createHubSpotLifecycleStore(db, key) {
  // Validate the key even when no credentials are stored.
  sealToken('key-check', { teamId:'key-check', portalId:'1', key });
  async function rpc(name, args) {
    try {
      const result = await db.rpc(name, args);
      if (result.error) throw new Error('storage');
      return result.data;
    } catch (_) { throw new Error('hubspot_storage_failed'); }
  }
  return {
    async profileRevision(userId) {
      ids(userId);
      try {const result=await db.from('hubspot_profile_revisions').select('user_id,revision').eq('user_id',userId).maybeSingle();
        if(result.error||(result.data&&(result.data.user_id!==userId||!uuid.test(result.data.revision))))throw Error('storage');
        return result.data?.revision || 'no-profile-change';
      } catch (_) {throw Error('hubspot_storage_failed');}
    },
    async status(teamId) {
      ids(teamId);
      try {
        const result = await db.from('hubspot_team_connections').select('team_id,generation,portal_id,binding_id,state,expires_at').eq('team_id', teamId).maybeSingle();
        if (result.error || (result.data && result.data.team_id !== teamId)) throw new Error('storage');
        return result.data || null;
      } catch (_) { throw new Error('hubspot_storage_failed'); }
    },
    async ownerIds(teamId) {
      ids(teamId);
      const current=await this.status(teamId);
      if (!current || current.state !== 'active' || !current.portal_id || !current.binding_id) throw new Error('hubspot_mapping_required');
      try {
        const result=await db.from('hubspot_team_owners').select('owner_id').eq('team_id',teamId).eq('portal_id',current.portal_id).eq('binding_id',current.binding_id);
        if (result.error || !Array.isArray(result.data) || result.data.some(row=>typeof row.owner_id !== 'string' || !/^[0-9]+$/.test(row.owner_id))) throw new Error('storage');
        return result.data.map(row=>row.owner_id);
      } catch (_) { throw new Error('hubspot_storage_failed'); }
    },
    async setOwnerIds(teamId,generation,portalId,ownerIds) {
      ids(teamId,generation);
      if (typeof portalId !== 'string' || !/^[0-9]+$/.test(portalId) || !Array.isArray(ownerIds) || ownerIds.length > 500
          || ownerIds.some(id=>typeof id !== 'string' || !/^[0-9]+$/.test(id)) || new Set(ownerIds).size !== ownerIds.length) throw new Error('hubspot_invalid_context');
      return (await rpc('hubspot_set_team_owners',{p_team:teamId,p_generation:generation,p_portal:portalId,p_owner_ids:ownerIds})) === true;
    },
    async readCloserAccess(teamId,userId,allowExpired=false) {
      ids(teamId,userId);
      const current=await this.status(teamId);
      if(!current || current.state!=='active' || !current.binding_id) throw new Error('hubspot_access_unavailable');
      try {
        const result=await db.from('hubspot_closer_identity').select('user_id,team_id,portal_id,binding_id,owner_id,hub_user_id,token_generation,refresh_operation,access_ciphertext,expires_at').eq('user_id',userId).eq('team_id',teamId).maybeSingle();
        const row=result.data;
        if(result.error) throw new Error('storage');
        if(!row || row.user_id!==userId || row.team_id!==teamId || row.portal_id!==current.portal_id || row.binding_id!==current.binding_id || !/^[0-9]+$/.test(row.owner_id || '') || !uuid.test(row.token_generation || '') || !Number.isFinite(Date.parse(row.expires_at)) || (!allowExpired && Date.parse(row.expires_at)<=Date.now()+10000) || row.refresh_operation || !/^[0-9]+$/.test(row.hub_user_id || '')) throw new Error('unavailable');
        const owners=await this.ownerIds(teamId);
        if(!owners.includes(row.owner_id)) throw new Error('unavailable');
        return {ownerId:row.owner_id,portalId:row.portal_id,hubUserId:row.hub_user_id,expiresAt:row.expires_at,generation:row.token_generation,teamGeneration:current.generation,bindingId:current.binding_id,accessToken:openToken(row.access_ciphertext,{teamId:userId,portalId:row.portal_id,key})};
      } catch (_) {throw new Error('hubspot_access_unavailable');}
    },
    async closerIdentity(teamId,userId) {
      try { return (await this.readCloserAccess(teamId,userId)).ownerId; } catch (_) { return null; }
    },
    async bindCloser(teamId,userId,state,browser,portalId,ownerId,hubUserId,accessToken,refreshToken,expiresAt) {
      ids(teamId,userId);
      if(!/^[0-9]+$/.test(portalId || '') || !/^[0-9]+$/.test(ownerId || '') || !/^[0-9]+$/.test(hubUserId || '') || typeof refreshToken!=='string' || !refreshToken || typeof accessToken!=='string' || !accessToken || !Number.isFinite(Date.parse(expiresAt)) || Date.parse(expiresAt)<=Date.now()) throw new Error('hubspot_invalid_context');
      return (await rpc('hubspot_bind_closer',{p_team:teamId,p_user:userId,...hashes(state,browser),p_portal:portalId,p_owner:ownerId,p_hub_user:hubUserId,p_access:sealToken(accessToken,{teamId:userId,portalId,key}),p_refresh:sealToken(refreshToken,{teamId:userId,portalId,key}),p_expires:expiresAt}))===true;
    },
    async claimCloserRefresh(teamId,userId,generation) {
      ids(teamId,userId,generation);const operation=crypto.randomUUID();
      const rows=await rpc('hubspot_claim_closer_refresh',{p_team:teamId,p_user:userId,p_generation:generation,p_operation:operation});
      if(!Array.isArray(rows) || rows.length!==1 || !/^[0-9]+$/.test(rows[0]?.portal_id || '') || !/^[0-9]+$/.test(rows[0]?.hub_user_id || '')) throw new Error('hubspot_refresh_unavailable');
      return {operation,portalId:rows[0].portal_id,hubUserId:rows[0].hub_user_id,refreshToken:openToken(rows[0].refresh_ciphertext,{teamId:userId,portalId:rows[0].portal_id,key})};
    },
    async finishCloserRefresh(teamId,userId,generation,claim,tokens) {
      ids(teamId,userId,generation,claim?.operation);
      if(tokens.portalId!==claim.portalId || !tokens.accessToken || !tokens.refreshToken || !Number.isFinite(Date.parse(tokens.expiresAt))) throw new Error('hubspot_invalid_context');
      const context={teamId:userId,portalId:claim.portalId,key};
      return (await rpc('hubspot_finish_closer_refresh',{p_team:teamId,p_user:userId,p_generation:generation,p_operation:claim.operation,p_portal:claim.portalId,p_hub_user:claim.hubUserId,p_access:sealToken(tokens.accessToken,context),p_refresh:sealToken(tokens.refreshToken,context),p_expires:tokens.expiresAt}))===true;
    },
    async unlinkCloser(teamId,userId) {
      ids(teamId,userId);
      try {const result=await db.from('hubspot_closer_identity').delete().eq('team_id',teamId).eq('user_id',userId);if(result.error)throw new Error('storage');}
      catch (_) {throw new Error('hubspot_storage_failed');}
    },
    async syncStatus(teamId) {
      ids(teamId);
      try {
        const result=await db.from('hubspot_sync_snapshots').select('team_id,portal_id,binding_id,generation,owner_ids,state,completed_at').eq('team_id',teamId).maybeSingle();
        if(result.error || (result.data && result.data.team_id!==teamId)) throw new Error('storage');
        return result.data || null;
      } catch (_) { throw new Error('hubspot_storage_failed'); }
    },
    async startSync(teamId,current,owners) {
      ids(teamId,current?.generation,current?.binding_id);
      const operation=crypto.randomUUID();
      const ok=await rpc('hubspot_start_sync',{p_team:teamId,p_generation:current.generation,p_portal:current.portal_id,p_binding:current.binding_id,p_owners:owners,p_operation:operation});
      if(ok!==true) throw new Error('hubspot_connection_changed');
      return operation;
    },
    async finishSync(teamId,current,owners,operation,snapshot) {
      ids(teamId,current?.generation,current?.binding_id,operation);
      const ciphertext=sealToken(JSON.stringify(snapshot),{teamId,portalId:current.portal_id,key});
      return (await rpc('hubspot_finish_sync',{p_team:teamId,p_generation:current.generation,p_portal:current.portal_id,p_binding:current.binding_id,p_owners:owners,p_operation:operation,p_ciphertext:ciphertext}))===true;
    },
    async failSync(teamId,operation) {ids(teamId,operation);return (await rpc('hubspot_fail_sync',{p_team:teamId,p_operation:operation}))===true;},
    async readSnapshot(teamId,current,owners) {
      ids(teamId,current?.generation,current?.binding_id);
      try {
        const result=await db.from('hubspot_sync_snapshots').select('team_id,portal_id,binding_id,generation,owner_ids,state,completed_at,snapshot_ciphertext').eq('team_id',teamId).maybeSingle();
        const row=result.data, completed=Date.parse(row?.completed_at);
        if(result.error || !row || row.team_id!==teamId || row.portal_id!==current.portal_id || row.binding_id!==current.binding_id
          || row.generation!==current.generation || row.state!=='complete' || !Number.isFinite(completed) || completed>Date.now()
          || Date.now()-completed>3600000 || !Array.isArray(row.owner_ids) || row.owner_ids.join('\0')!==owners.join('\0')) throw new Error('not_current');
        return {data:JSON.parse(openToken(row.snapshot_ciphertext,{teamId,portalId:row.portal_id,key})),completedAt:row.completed_at};
      } catch (_) {throw new Error('hubspot_sync_not_current');}
    },
    async readAccess(teamId, generation) {
      ids(teamId, generation);
      try {
        const result = await db.from('hubspot_team_connections').select('team_id,generation,portal_id,state,access_ciphertext,expires_at')
          .eq('team_id', teamId).eq('generation', generation).eq('state', 'active').gt('expires_at', new Date().toISOString()).maybeSingle();
        const row = result.data;
        if (result.error || !row || row.team_id !== teamId || row.generation !== generation || row.state !== 'active' || Date.parse(row.expires_at) <= Date.now() || !Number.isFinite(Date.parse(row.expires_at))
            || typeof row.portal_id !== 'string' || !/^[0-9]+$/.test(row.portal_id)) throw new Error('unavailable');
        return { portalId:row.portal_id, accessToken:openToken(row.access_ciphertext, { teamId, portalId:row.portal_id, key }) };
      } catch (_) { throw new Error('hubspot_access_unavailable'); }
    },
    async begin(teamId, actorId) {
      ids(teamId, actorId);
      const state = crypto.randomBytes(32).toString('base64url');
      const browser = crypto.randomBytes(32).toString('base64url');
      await rpc('hubspot_begin', { p_team:teamId, p_actor:actorId, ...hashes(state, browser) });
      return { state, browser };
    },
    async beginRecovery(teamId, actorId, generation) {
      ids(teamId, actorId, generation);
      const state = crypto.randomBytes(32).toString('base64url');
      const browser = crypto.randomBytes(32).toString('base64url');
      const ok=await rpc('hubspot_begin_recovery',{p_team:teamId,p_actor:actorId,p_generation:generation,...hashes(state,browser)});
      if(ok!==true) throw new Error('hubspot_connection_changed');
      return {state,browser};
    },
    async consume(teamId, actorId, state, browser) {
      ids(teamId, actorId);
      return (await rpc('hubspot_consume', { p_team:teamId, p_actor:actorId, ...hashes(state, browser) })) === true;
    },
    async bind(teamId, actorId, state, browser, tokens) {
      ids(teamId, actorId);
      if (!tokens || typeof tokens.portalId !== 'string' || !/^[0-9]+$/.test(tokens.portalId)
          || typeof tokens.expiresAt !== 'string' || !Number.isFinite(Date.parse(tokens.expiresAt))) throw new Error('hubspot_invalid_context');
      const context = { teamId, portalId:tokens.portalId, key };
      return (await rpc('hubspot_bind', { p_team:teamId, p_actor:actorId, ...hashes(state, browser),
        p_portal:tokens.portalId, p_access:sealToken(tokens.accessToken, context), p_refresh:sealToken(tokens.refreshToken, context), p_expires:tokens.expiresAt })) === true;
    },
    async claimRefresh(teamId, generation) {
      ids(teamId, generation);
      const operation = crypto.randomUUID();
      const rows = await rpc('hubspot_claim_refresh', { p_team:teamId, p_generation:generation, p_operation:operation });
      if (!Array.isArray(rows) || rows.length !== 1 || !/^[0-9]+$/.test(rows[0]?.portal_id || '')) throw new Error('hubspot_refresh_unavailable');
      const portalId = rows[0].portal_id;
      return { operation, portalId, refreshToken:openToken(rows[0].refresh_ciphertext, { teamId, portalId, key }) };
    },
    async finishRefresh(teamId, generation, operation, tokens) {
      ids(teamId, generation, operation);
      if (!tokens || typeof tokens.portalId !== 'string' || !/^[0-9]+$/.test(tokens.portalId)
          || typeof tokens.expiresAt !== 'string' || !Number.isFinite(Date.parse(tokens.expiresAt))) throw new Error('hubspot_invalid_context');
      const context = { teamId, portalId:tokens.portalId, key };
      return (await rpc('hubspot_finish_refresh', { p_team:teamId, p_generation:generation, p_operation:operation,
        p_portal:tokens.portalId, p_access:sealToken(tokens.accessToken, context), p_refresh:sealToken(tokens.refreshToken, context), p_expires:tokens.expiresAt })) === true;
    },
    async disconnect(teamId, generation) {
      ids(teamId, generation);
      return (await rpc('hubspot_disconnect', { p_team:teamId, p_generation:generation })) === true;
    },
  };
}
module.exports = { createHubSpotLifecycleStore };
