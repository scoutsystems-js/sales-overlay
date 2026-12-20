'use strict';

// HubSpot user-level apps do not support bulk association operations. Search
// meetings by a server-authorized owner, page each meeting's associations,
// then retrieve only the referenced contact IDs. No account-wide list fallback.
const FIELDS=['hs_meeting_start_time','hs_meeting_end_time','hs_meeting_outcome','hubspot_owner_id','hs_lastmodifieddate'];
const CONTACT_FIELDS=['firstname','lastname','email'];
const numeric=x=>typeof x==='string' && /^[0-9]+$/.test(x);
async function request(fetcher,token,url,method,body,check) {
  await check();
  let r;try {r=await fetcher(url,{method,redirect:'error',signal:AbortSignal.timeout(15000),headers:{Authorization:'Bearer '+token,Accept:'application/json',...(body?{'Content-Type':'application/json'}:{})},...(body?{body:JSON.stringify(body)}:{})});} catch (_) {throw Error('hubspot_temporarily_unavailable');}
  if(!r?.ok)throw Error(r?.status===401?'hubspot_reconnect':r?.status===403?'hubspot_access_denied':r?.status===429?'hubspot_rate_limited':'hubspot_evidence_unavailable');
  try{return await r.json();}catch(_){throw Error('hubspot_invalid_response');}
}
function nextPage(data,seen) {
  if(!data.paging) return null;
  if(!data.paging.next) {if(Object.keys(data.paging).length)throw Error('hubspot_pagination_incomplete');return null;}
  const next=data.paging.next.after;
  if(typeof next!=='string'||!next||seen.has(next))throw Error('hubspot_pagination_incomplete');seen.add(next);return next;
}
async function readScopedEvidence({fetch:fetcher=globalThis.fetch,accessToken,ownerIds,beforeRequest=async()=>{}}) {
  if(typeof accessToken!=='string'||!accessToken||!Array.isArray(ownerIds)||!ownerIds.length||ownerIds.some(x=>!numeric(x))||new Set(ownerIds).size!==ownerIds.length)throw Error('hubspot_mapping_required');
  const meetings=[],associations={},contactIds=new Set(),meetingIds=new Set();
  for(const owner of ownerIds) {
    let after=null,total=null,count=0;const cursors=new Set();
    for(let page=0;page<100;page++) {
      const body={filterGroups:[{filters:[{propertyName:'hubspot_owner_id',operator:'EQ',value:owner}]}],properties:FIELDS,limit:100,...(after?{after}:{})};
      const data=await request(fetcher,accessToken,'https://api.hubapi.com/crm/objects/2026-09/meetings/search','POST',body,beforeRequest);
      if(Number.isSafeInteger(data?.total)&&data.total>500)throw Error('hubspot_evidence_too_large');
      if(!Array.isArray(data?.results)||!Number.isSafeInteger(data.total)||data.total<0)throw Error('hubspot_evidence_incomplete');
      if(total!==null && total!==data.total)throw Error('hubspot_evidence_incomplete');total=data.total;count+=data.results.length;
      for(const row of data.results) {
        if(!numeric(row?.id)||meetingIds.has(row.id)||row?.properties?.hubspot_owner_id!==owner)throw Error('hubspot_evidence_incomplete');
        meetingIds.add(row.id);const properties={};for(const f of FIELDS){const v=row.properties[f];if(v===null||typeof v==='string')properties[f]=v;}
        meetings.push({id:row.id,properties});if(meetings.length>500)throw Error('hubspot_evidence_too_large');
      }
      after=nextPage(data,cursors);
      if(!after){if(count!==total)throw Error('hubspot_evidence_incomplete');break;}
      if(!numeric(after)||page===99)throw Error('hubspot_pagination_incomplete');
    }
  }
  for(const meeting of meetings) {
    let after=null;const cursors=new Set(),ids=new Set();
    for(let page=0;page<100;page++) {
      const url=new URL('/crm/objects/2026-09/meetings/'+meeting.id+'/associations/contacts','https://api.hubapi.com');url.searchParams.set('limit','500');if(after)url.searchParams.set('after',after);
      const data=await request(fetcher,accessToken,url.href,'GET',null,beforeRequest);if(!Array.isArray(data?.results))throw Error('hubspot_evidence_incomplete');
      for(const row of data.results){const id=typeof row?.toObjectId==='number'&&Number.isSafeInteger(row.toObjectId)?String(row.toObjectId):row?.toObjectId;if(!numeric(id)||ids.has(id))throw Error('hubspot_evidence_incomplete');ids.add(id);contactIds.add(id);if(contactIds.size>5000)throw Error('hubspot_evidence_too_large');}
      after=nextPage(data,cursors);if(!after)break;if(page===99)throw Error('hubspot_pagination_incomplete');
    }
    associations[meeting.id]=[...ids];
  }
  const contacts=[], ids=[...contactIds];
  for(let i=0;i<ids.length;i+=100) {
    const expected=ids.slice(i,i+100), set=new Set(expected);
    const data=await request(fetcher,accessToken,'https://api.hubapi.com/crm/objects/2026-09/contacts/batch/read','POST',{properties:CONTACT_FIELDS,inputs:expected.map(id=>({id}))},beforeRequest);
    if(!Array.isArray(data?.results)||data.results.length!==expected.length||data.status!=='COMPLETE'||(data.errors!==undefined && (!Array.isArray(data.errors)||data.errors.length))||(data.numErrors!==undefined && data.numErrors!==0))throw Error('hubspot_evidence_incomplete');
    for(const row of data.results){if(!numeric(row?.id)||!set.delete(row.id)||!row.properties||typeof row.properties!=='object')throw Error('hubspot_evidence_incomplete');const properties={};for(const f of CONTACT_FIELDS){const v=row.properties[f];if(typeof v!=='string'||!v.trim())throw Error('hubspot_evidence_incomplete');properties[f]=v;}contacts.push({id:row.id,properties});}
    if(set.size)throw Error('hubspot_evidence_incomplete');
  }
  return {contacts,meetings,associations,coverage:'indexed_may_lag'};
}
module.exports={readScopedEvidence};
