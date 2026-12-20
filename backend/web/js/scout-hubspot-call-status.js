(function () {
  'use strict';
  async function mount(host,callId) {
    if (!host || !callId) return;
    try {
      var response=await fetch('/hubspot/call-status/'+encodeURIComponent(callId),{headers:window.ScoutAuth.authHeader()});
      if (!response.ok || !host.isConnected) return;
      var data=await response.json();if(!host.isConnected)return;
      if(data.state!=='matched') return;
      var completed=Date.parse(data.observedAt), remaining=completed+3600000-Date.now();
      if(!Number.isFinite(completed) || remaining<=0 || completed>Date.now())return;
      var section=document.createElement('section');section.className='section';
      var title=document.createElement('strong');title.textContent='HubSpot meeting status: '+data.meetingStatus;
      var detail=document.createElement('p');detail.textContent='HubSpot-reported status · searched '+new Date(data.observedAt).toLocaleString()+'. Search results may lag and exclude archived records. This is not Scout’s call outcome.';
      section.appendChild(title);section.appendChild(detail);host.appendChild(section);
      setTimeout(function(){if(section.isConnected)section.remove();},remaining);
    } catch (_) { /* No CRM result is shown when the match or sync is unavailable. */ }
  }
  window.ScoutHubSpotCallStatus={mount:mount};
})();
