'use strict';
// Azure App Service Authentication must validate bearer tokens and strip incoming
// X-MS-CLIENT-* headers before forwarding requests. Do not deploy on a bypassable origin.
const GROUP = '4e7e74df-63f5-4db5-a594-75a40137a58d';
function principal(req) {
  try {
    const h = req.headers || {};
    if (!h.authorization || !/^Bearer /i.test(h.authorization) || !h['x-ms-client-principal']) return null;
    const p = JSON.parse(Buffer.from(h['x-ms-client-principal'],'base64').toString('utf8'));
    if (p.auth_typ !== 'aad' || !Array.isArray(p.claims)) return null;
    const values = (...types) => p.claims.filter(c => types.includes(c.typ)).map(c => c.val);
    if (!values('groups','http://schemas.microsoft.com/ws/2008/06/identity/claims/groups').includes(GROUP)) return null;
    const id = values('oid','http://schemas.microsoft.com/identity/claims/objectidentifier')[0];
    const name = values('name','http://schemas.xmlsoap.org/ws/2005/05/identity/claims/name')[0] || h['x-ms-client-principal-name'];
    const scope = values('scp','http://schemas.microsoft.com/identity/claims/scope').join(' ').split(' ');
    if (!id || !name || !scope.includes('user_impersonation')) return null;
    return {id,name};
  } catch (_) { return null; }
}
function requireOperations(context,req) {
  const p = principal(req);
  if (!p) context.res = {status:403,body:JSON.stringify({error:'ELX Freight Operations membership required'})};
  return p;
}
module.exports={principal,requireOperations};
