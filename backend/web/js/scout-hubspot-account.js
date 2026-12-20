(function () {
  'use strict';
  async function call(url,options) {
    var response=await fetch(url,Object.assign({headers:Object.assign({'Content-Type':'application/json'},window.ScoutAuth.authHeader())},options));
    if(!response.ok) {var error=new Error('HubSpot is unavailable.');error.status=response.status;throw error;}
    return response.json();
  }
  async function mount(host) {
    if(!host)return;
    host.textContent='';
    try { if ((await call('/hubspot/availability')).available !== true) return; }
    catch (_) { return; }
    var label=document.createElement('p'); label.textContent='HubSpot';host.appendChild(label);
    var detail=document.createElement('p');detail.setAttribute('role','status');host.appendChild(detail);
    try {
      var status=await call('/hubspot/status');
      if(!status.connected) {
        if(status.shared && status.state!=='active') {detail.textContent='Your team manager needs to connect or reconnect HubSpot first.';return;}
        detail.textContent=status.shared && status.sync==='reconnect' ? 'Log in again to see your HubSpot records.' : status.state==='refreshing' ? 'HubSpot needs to be reconnected. The old HubSpot grant may need to be removed in HubSpot.' : 'Connect your team’s HubSpot account to see CRM meeting statuses.';
        var connect=document.createElement('button');connect.type='button';connect.textContent=status.state==='refreshing'?'Reconnect HubSpot':'Log in to HubSpot';connect.className='btn-fathom-secondary';host.appendChild(connect);
        connect.onclick=async function(){connect.disabled=true;try{var result=await call('/hubspot/connect',{method:'POST'});location.assign(result.url);}catch(_){detail.textContent='Could not start HubSpot connection. Try again.';connect.disabled=false;}};
        return;
      }
      detail.textContent=status.shared ? 'HubSpot connected. Scout filters meetings by your verified owner. Search may lag and exclude archived records; HubSpot visibility is not yet verified.' : 'HubSpot connected. Sync: '+(status.sync==='indexed_may_lag'?'indexed results; updates may lag and archived records are excluded':status.sync)+(status.lastSynced?' · last completed '+new Date(status.lastSynced).toLocaleString():'')+(status.role==='user'?'. Meetings are selected for your HubSpot owner.':'. Only your verified HubSpot owner is currently available.');
      if(status.role!=='user') {
      var data=await call('/hubspot/owners');var form=document.createElement('form');host.appendChild(form);
      data.owners.forEach(function(owner){var row=document.createElement('label'),box=document.createElement('input');box.type='checkbox';box.value=owner.id;box.checked=data.selected.indexOf(owner.id)!==-1;row.appendChild(box);row.appendChild(document.createTextNode(' '+owner.name));form.appendChild(row);form.appendChild(document.createElement('br'));});
      var save=document.createElement('button');save.type='submit';save.textContent='Save team owners';save.className='btn-fathom-secondary';form.appendChild(save);
      form.onsubmit=async function(event){event.preventDefault();save.disabled=true;try{await call('/hubspot/owners',{method:'POST',body:JSON.stringify({ownerIds:Array.from(form.querySelectorAll('input:checked')).map(function(box){return box.value;})})});detail.textContent='Team owners saved.';}catch(_){detail.textContent='Could not save team owners. Try again.';}save.disabled=false;};
      }
      var sync=document.createElement('button');sync.type='button';sync.className='btn-fathom-secondary';sync.textContent='Sync HubSpot';if(!status.shared)host.appendChild(sync);
      sync.onclick=async function(){sync.disabled=true;detail.textContent='Syncing HubSpot…';try{await call('/hubspot/sync',{method:'POST'});await mount(host);}catch(error){detail.textContent=error.status===429?'HubSpot is busy. Wait a moment, then retry.':error.status===422?'There are too many meetings to sync safely. Contact Scout support.':'Sync did not complete. Check the connection and owners, then retry.';sync.disabled=false;}};
      var disconnect=document.createElement('button');disconnect.type='button';disconnect.className='btn-fathom-secondary';disconnect.textContent='Disconnect HubSpot';host.appendChild(disconnect);
      disconnect.onclick=async function(){disconnect.disabled=true;try{var result=await call('/hubspot/connection',{method:'DELETE',body:JSON.stringify({intent:'disconnect'})});host.textContent=result.action;}catch(_){detail.textContent='Could not disconnect HubSpot.';disconnect.disabled=false;}};
    } catch (error) {
      if(error.status!==403) {try {var latest=await call('/hubspot/status');if(latest.state==='refreshing')return mount(host);} catch (_) {}}
      detail.textContent=error.status===403 ? 'A team manager can connect HubSpot for your team.' : 'HubSpot setup is not available yet.';
    }
  }
  window.ScoutHubSpotAccount={mount:mount};
})();
