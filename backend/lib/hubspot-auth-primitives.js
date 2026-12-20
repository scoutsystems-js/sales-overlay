'use strict';
const crypto = require('node:crypto');
const STATE_TTL_MS = 10 * 60 * 1000;
const digest = value => crypto.createHash('sha256').update(value).digest('hex');

// This primitive does not persist or consume state. The future route must
// atomically claim the stored hash once and revalidate the actor/team itself.
function createState({ actorId, teamId, now = Date.now() }) {
  if (!actorId || !teamId || !Number.isFinite(now)) throw new Error('invalid_state_context');
  const browserState = crypto.randomBytes(32).toString('base64url');
  return { browserState, record: { stateHash: digest(browserState), actorId, teamId, expiresAt: now + STATE_TTL_MS } };
}

function verifyState(record, { browserState, callbackState, actorId, teamId, now = Date.now() }) {
  if (!record || !Number.isFinite(now) || !Number.isFinite(record.expiresAt) || now >= record.expiresAt
      || record.expiresAt > now + STATE_TTL_MS || record.actorId !== actorId || record.teamId !== teamId
      || !actorId || !teamId || typeof browserState !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(browserState)
      || typeof callbackState !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(callbackState)
      || typeof record.stateHash !== 'string' || !/^[a-f0-9]{64}$/.test(record.stateHash)) return false;
  return crypto.timingSafeEqual(Buffer.from(browserState), Buffer.from(callbackState))
    && crypto.timingSafeEqual(Buffer.from(digest(callbackState), 'hex'), Buffer.from(record.stateHash, 'hex'));
}

function tokenContext({ teamId, portalId, key }) {
  if (typeof teamId !== 'string' || !teamId || typeof portalId !== 'string' || !/^[0-9]+$/.test(portalId)
      || typeof key !== 'string' || !/^[A-Za-z0-9+/]{43}=$/.test(key)) throw new Error('invalid_token_context');
  const decoded=Buffer.from(key,'base64');
  if (decoded.length !== 32 || decoded.toString('base64') !== key) throw new Error('invalid_token_context');
  return { key: decoded, aad: Buffer.from(JSON.stringify(['hubspot',teamId,portalId])) };
}

function sealToken(value, context) {
  if (typeof value !== 'string' || !value) throw new Error('invalid_token');
  const { key, aad }=tokenContext(context);
  const iv=crypto.randomBytes(12), cipher=crypto.createCipheriv('aes-256-gcm',key,iv);
  cipher.setAAD(aad);
  const data=Buffer.concat([cipher.update(value,'utf8'),cipher.final()]);
  return Buffer.concat([iv,cipher.getAuthTag(),data]).toString('base64url');
}

function openToken(value, context) {
  const { key, aad }=tokenContext(context);
  if (typeof value !== 'string' || !/^[A-Za-z0-9_-]+$/.test(value)) throw new Error('invalid_token');
  const raw=Buffer.from(value,'base64url');
  if (raw.length <= 28 || raw.toString('base64url') !== value) throw new Error('invalid_token');
  const decipher=crypto.createDecipheriv('aes-256-gcm',key,raw.subarray(0,12));
  decipher.setAAD(aad); decipher.setAuthTag(raw.subarray(12,28));
  return Buffer.concat([decipher.update(raw.subarray(28)),decipher.final()]).toString('utf8');
}

module.exports = { createState, verifyState, sealToken, openToken };
