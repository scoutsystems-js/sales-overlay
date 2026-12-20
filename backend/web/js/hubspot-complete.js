(function () {
  'use strict';
  var params = new URLSearchParams(location.search);
  var code = params.get('code'), state = params.get('state');
  history.replaceState(null, '', location.pathname);
  var status = document.getElementById('status');
  if (!code || !state || !window.ScoutAuth.getSession()) {
    status.textContent = 'Your connection could not be completed. Sign in and start again.';
    return;
  }
  fetch('/hubspot/complete', { method:'POST', headers:Object.assign({'Content-Type':'application/json'},window.ScoutAuth.authHeader()), body:JSON.stringify({code:code,state:state}) })
    .then(function (response) { status.textContent = response.ok ? 'HubSpot connected.' : 'Your connection could not be completed. Sign in and start again.'; })
    .catch(function () { status.textContent = 'Your connection could not be completed. Please try again.'; });
})();
