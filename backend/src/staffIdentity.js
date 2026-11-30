'use strict';
const sql = require('mssql');

// Call only with a principal validated by requireOperations.
// Serialize provisioning by immutable Entra identity, never by display name.
async function provisionStaff(transaction, actor) {
    if (!actor || !/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(actor.id))
        throw new Error('Verified Entra identity required');
    const name = String(actor.name || '').trim();
    if (!name || name.length > 100) throw new Error('Invalid Microsoft display name');
    const result = await transaction.request()
        .input('oid', sql.UniqueIdentifier, actor.id)
        .input('name', sql.NVarChar(100), name)
        .query(`
            DECLARE @lockResult int;
            DECLARE @resource nvarchar(255) = N'FreightStaff:' + CONVERT(nvarchar(36), @oid);
            EXEC @lockResult = sys.sp_getapplock @Resource=@resource, @LockMode='Exclusive', @LockOwner='Transaction', @LockTimeout=10000;
            IF @lockResult < 0 THROW 50001, 'Unable to acquire staff identity lock', 1;
            IF EXISTS (SELECT 1 FROM dbo.Staff WHERE entra_object_id=@oid)
                UPDATE dbo.Staff SET display_name=@name, is_active=1, updated_at_utc=SYSUTCDATETIME()
                WHERE entra_object_id=@oid AND (display_name<>@name OR is_active=0);
            ELSE
                INSERT INTO dbo.Staff (display_name,role,is_active,entra_object_id)
                VALUES (@name,'WarehouseUser',1,@oid);
            SELECT id,display_name FROM dbo.Staff WHERE entra_object_id=@oid;
        `);
    if (result.recordset.length !== 1) throw new Error('Staff identity provisioning failed');
    return result.recordset[0];
}
module.exports = { provisionStaff };
