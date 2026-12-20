(function () {
  'use strict';
  var form=document.getElementById('hubspotMeetingForm'), output=document.getElementById('hubspotMeetingResult');
  var control=document.getElementById('hubspotMeetingControl');
  (async function () {
    try {
      var session=JSON.parse(localStorage.getItem('scout_session_v1')||'null');
      if (!session || !session.access_token) return;
      var response=await fetch('/hubspot/availability',{headers:{Authorization:'Bearer '+session.access_token}});
      if (response.ok && (await response.json()).available === true) control.hidden=false;
    } catch (_) { /* Fail closed when availability cannot be verified. */ }
  })();
  var requestId=0;
  form.addEventListener('submit',async function(event){
    event.preventDefault();var thisRequest=++requestId;output.textContent='Checking HubSpot…';
    try {
      var session=JSON.parse(localStorage.getItem('scout_session_v1')||'null');
      if (!session || !session.access_token) throw new Error('Sign in and try again.');
      var response=await fetch('/hubspot/meeting-status',{method:'POST',headers:{'Content-Type':'application/json',Authorization:'Bearer '+session.access_token},body:JSON.stringify({name:document.getElementById('hubspotProspect').value.trim()})});
      if(!response.ok)throw new Error(response.status===429?'HubSpot is busy. Wait a moment, then try again.':response.status===422?'There are too many meetings to search safely. Contact Scout support.':'HubSpot meeting status is unavailable. Ask a team manager to check the connection and owner selection.');
      var data=await response.json();
      if(thisRequest!==requestId)return;
      var completed=Date.parse(data.observedAt), remaining=completed+3600000-Date.now();
      if(!Number.isFinite(completed) || remaining<=0 || completed>Date.now()) throw new Error('HubSpot data needs a fresh sync.');
      if(data.status==='ambiguous_contact') {output.textContent='More than one contact has that name. Check the contact in HubSpot.';return;}
      if(!data.meetings || !data.meetings.length) {output.textContent='No accessible HubSpot meeting evidence was found. HubSpot search may lag and excludes archived records.';return;}
      output.textContent='HubSpot-reported meeting statuses (searched '+new Date(completed).toLocaleString()+'): '+data.meetings.map(function(m){return (m.scheduledStart || 'Date not recorded')+' — '+m.meetingStatus;}).join('; ')+'. Search may lag and excludes archived records. These are CRM statuses, not Scout call outcomes.';
      setTimeout(function(){if(thisRequest===requestId)output.textContent='HubSpot data needs a fresh sync.';},remaining);
    } catch(error) {if(thisRequest===requestId)output.textContent=error.message || 'HubSpot meeting status is unavailable.';}
  });
})();
