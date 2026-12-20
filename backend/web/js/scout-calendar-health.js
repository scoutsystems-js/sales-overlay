(function () {
  'use strict';
  window.ScoutCalendarHealth = function (status) {
    var date = status.last_sync_at ? new Date(status.last_sync_at) : null;
    var valid = date && Number.isFinite(date.getTime());
    var last = valid ? ' Last successful sync: ' + date.toLocaleString() + '.' : '';
    if (status.sync_error || status.sync_health === 'error') return 'Calendar sync needs attention.' + last;
    if (status.sync_health === 'delayed') return 'Calendar sync may be delayed.' + last;
    if (status.sync_health === 'waiting') return 'Waiting for the first background sync.';
    if (status.sync_health === 'recent' && valid) return 'Last successful sync: ' + date.toLocaleString() + '.';
    return 'Calendar sync status unavailable.' + last;
  };
})();
