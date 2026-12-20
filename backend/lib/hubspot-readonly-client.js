'use strict';

// Local-only building block. No routes or scheduler call this module. A full
// snapshot is returned only after every page of every requested object succeeds.
const OBJECTS = Object.freeze({
  contacts: ['firstname', 'lastname', 'email', 'lastmodifieddate'],
  deals: ['dealname', 'pipeline', 'dealstage', 'closedate', 'hubspot_owner_id', 'hs_lastmodifieddate'],
  meetings: ['hs_meeting_start_time', 'hs_meeting_end_time', 'hs_meeting_outcome', 'hubspot_owner_id', 'hs_lastmodifieddate'],
});
const MAX_PAGES = 100;
const MAX_ATTEMPTS = 3;
const sleepDefault = ms => new Promise(resolve => setTimeout(resolve, ms));

async function readAllPages({ fetch: fetchImpl = globalThis.fetch, accessToken, object, sleep = sleepDefault }) {
  if (!Object.prototype.hasOwnProperty.call(OBJECTS, object)) throw new Error('hubspot_unsupported_object');
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('hubspot_reconnect');
  let after = null;
  const cursors = new Set();
  const rows = [];
  const ids = new Set();
  for (let page = 0; page < MAX_PAGES; page++) {
    const url = new URL('/crm/objects/2026-09/' + object, 'https://api.hubapi.com');
    url.searchParams.set('limit', '100');
    url.searchParams.set('properties', OBJECTS[object].join(','));
    if (after !== null) url.searchParams.set('after', after);
    let response;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      try {
        response = await fetchImpl(url.href, { method: 'GET', redirect: 'error', signal: AbortSignal.timeout(15000), headers: { Authorization: 'Bearer ' + accessToken, Accept: 'application/json' } });
      } catch (_) { response = null; }
      if (response?.ok) break;
      if (response?.status === 401) throw new Error('hubspot_reconnect');
      if (response?.status === 403) throw new Error('hubspot_access_denied');
      if (response && response.status !== 429 && response.status < 500) throw new Error('hubspot_request_failed');
      if (attempt + 1 < MAX_ATTEMPTS) {
        const retryAfter = response?.headers?.get('retry-after');
        let wait = 250 * (2 ** attempt);
        if (retryAfter != null) {
          const seconds = Number(retryAfter);
          const date = Date.parse(retryAfter);
          const delay = Number.isFinite(seconds) && seconds >= 0 ? seconds * 1000 : Number.isFinite(date) ? Math.max(0, date - Date.now()) : null;
          if (delay === null || delay > 10000) throw new Error('hubspot_retry_later');
          wait = Math.max(wait, delay);
        }
        await sleep(wait);
      }
    }
    if (!response?.ok) throw new Error('hubspot_temporarily_unavailable');
    let data;
    try { data = await response.json(); } catch (_) { throw new Error('hubspot_invalid_response'); }
    if (!data || !Array.isArray(data.results)) throw new Error('hubspot_invalid_response');
    for (const row of data.results) {
      if (!row || typeof row.id !== 'string' || !row.id || ids.has(row.id)) throw new Error('hubspot_invalid_response');
      ids.add(row.id);
      const properties = {};
      for (const field of OBJECTS[object]) {
        const value = row.properties?.[field];
        if (value === null || typeof value === 'string') properties[field] = value;
      }
      rows.push({ id: row.id, properties });
    }
    if (!data.paging?.next) return rows;
    after = data.paging.next.after;
    if (typeof after !== 'string' || !after || cursors.has(after)) throw new Error('hubspot_pagination_incomplete');
    cursors.add(after);
  }
  throw new Error('hubspot_pagination_incomplete');
}

async function readPilotSnapshot(options) {
  const snapshot = {};
  for (const object of Object.keys(OBJECTS)) snapshot[object] = await readAllPages({ ...options, object });
  return snapshot;
}

// A detail response is required for each meeting: the list endpoint does not
// document contact associations. Missing or paged association data is unknown.
async function readMeetingContacts({ fetch: fetchImpl = globalThis.fetch, accessToken, meetingId }) {
  if (typeof accessToken !== 'string' || !accessToken || typeof meetingId !== 'string' || !/^[0-9]+$/.test(meetingId)) throw new Error('hubspot_evidence_unavailable');
  const url = new URL('/crm/objects/2026-09/meetings/' + meetingId, 'https://api.hubapi.com');
  url.searchParams.set('associations','contacts');
  let response;
  try { response=await fetchImpl(url.href,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+accessToken,Accept:'application/json'}}); }
  catch (_) { throw new Error('hubspot_temporarily_unavailable'); }
  if (!response.ok) throw new Error(response.status===401 ? 'hubspot_reconnect' : 'hubspot_evidence_unavailable');
  let data;
  try { data=await response.json(); } catch (_) { throw new Error('hubspot_invalid_response'); }
  const contacts=data?.associations?.contacts;
  if (data?.id !== meetingId || !contacts || !Array.isArray(contacts.results) || contacts.paging?.next) throw new Error('hubspot_evidence_incomplete');
  const ids=contacts.results.map(row=>row?.id);
  if (ids.some(id=>typeof id !== 'string' || !/^[0-9]+$/.test(id)) || new Set(ids).size !== ids.length) throw new Error('hubspot_evidence_incomplete');
  return ids;
}

async function readOwners({fetch:fetchImpl=globalThis.fetch,accessToken}) {
  if (typeof accessToken !== 'string' || !accessToken) throw new Error('hubspot_reconnect');
  const owners=[], ids=new Set(), cursors=new Set(); let after=null;
  for (let page=0;page<10;page++) {
    const url=new URL('/crm/owners/2026-09','https://api.hubapi.com');url.searchParams.set('limit','100');if(after)url.searchParams.set('after',after);
    let response;
    try {response=await fetchImpl(url.href,{method:'GET',redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+accessToken,Accept:'application/json'}});} catch (_) {throw new Error('hubspot_temporarily_unavailable');}
    if(!response.ok)throw new Error(response.status===401?'hubspot_reconnect':'hubspot_evidence_unavailable');
    let data;try {data=await response.json();}catch(_){throw new Error('hubspot_invalid_response');}
    if(!Array.isArray(data?.results))throw new Error('hubspot_invalid_response');
    for(const row of data.results){
      if(typeof row?.id!=='string'||!/^[0-9]+$/.test(row.id)||typeof row.archived!=='boolean'||ids.has(row.id))throw new Error('hubspot_invalid_response');
      ids.add(row.id);if(!row.archived)owners.push({id:row.id,name:[row.firstName,row.lastName].filter(x=>typeof x==='string' && x.trim()).join(' ')||'Unnamed owner',userId:Number.isSafeInteger(row.userId) ? String(row.userId) : typeof row.userId==='string' && /^[0-9]+$/.test(row.userId) ? row.userId : null});
    }
    if(!data.paging?.next)return owners;
    after=data.paging.next.after;if(typeof after!=='string'||!after||cursors.has(after))throw new Error('hubspot_pagination_incomplete');cursors.add(after);
  }
  throw new Error('hubspot_pagination_incomplete');
}
module.exports = { readAllPages, readPilotSnapshot, readMeetingContacts, readOwners };
