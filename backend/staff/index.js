const { requireOperations } = require('../src/auth');
const { provisionStaff } = require('../src/staffIdentity');
const sql = require('mssql');

module.exports = async function (context, req) {
    const actor = requireOperations(context, req);
    if (!actor) return;
    const respond = (status, body) => { context.res = {status, headers:{'Content-Type':'application/json'}, body:JSON.stringify(body)}; };
    if (req.method !== 'GET') return respond(405,{error:'Staff access is managed through Microsoft Entra ID'});
    const connectionString = process.env.SQL_CONNECTION_STRING;
    if (!connectionString) return respond(500,{error:'Staff service unavailable'});
    let transaction;
    try {
        const pool = await sql.connect(connectionString);
        transaction = new sql.Transaction(pool);
        await transaction.begin();
        const staff = await provisionStaff(transaction, actor);
        await transaction.commit();
        transaction = null;
        return respond(200,{staff:[{id:staff.id,displayName:staff.display_name,isActive:true}],currentStaff:{id:staff.id,displayName:staff.display_name}});
    } catch (error) {
        if (transaction) { try { await transaction.rollback(); } catch (_) {} }
        context.log.error('Staff provisioning failed:',error);
        return respond(500,{error:'Unable to provision your freight identity. Contact ELX IT.'});
    }
};
