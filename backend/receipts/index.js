const { requireOperations } = require('../src/auth');
const sql = require('mssql');
const { provisionStaff } = require('../src/staffIdentity');
const crypto = require('crypto');

module.exports = async function (context, req) {
    const actor = requireOperations(context, req);
    if (!actor) return;
    const connectionString = process.env.SQL_CONNECTION_STRING;
    if (!connectionString) {
        context.res = {
            status: 500,
            body: JSON.stringify({ error: 'SQL connection string missing' })
        };
        return;
    }

    if(req.method==='GET' && req.params?.grNumber==='po-history' && !req.params.action)
        return handlePoHistory(context,req,connectionString);

    // --- GET: list receipts or single receipt with events ---
    if (req.method === 'GET') {
        return handleGet(context, req, connectionString);
    }

    if (req.method === 'POST' && req.params?.grNumber === 'bulk-status' && !req.params.action) return handleBulkStatus(context,req,connectionString,actor);
    if (req.method === 'POST' && req.params?.grNumber === 'bulk-dispatch' && !req.params.action) {
        return handleBulkDispatch(context, req, connectionString, actor);
    }

    // --- POST: transition (update status/location) ---
    if (req.method === 'POST' && req.params && req.params.action === 'transition') {
        return handleTransition(context, req, connectionString, actor);
    }

    if (req.method === 'POST' && req.params && req.params.action === 'edit') {
        return handleEdit(context, req, connectionString);
    }

    if (req.method === 'POST' && req.params && (req.params.grNumber || req.params.action)) {
        context.res = {status:405,body:JSON.stringify({error:'Unsupported receipt action'})};
        return;
    }

    // --- POST: create a new receipt ---
    if (req.method === 'POST') {
        return handlePost(context, req, connectionString, actor);
    }

    context.res = {
        status: 405,
        body: JSON.stringify({ error: 'Method not allowed' })
    };
};

// Receipt corrections require Azure App Service Authentication and an explicit
// allowlist of Entra object IDs. Never trust a name supplied by the browser.
function validManualPo(v) {
    return typeof v==='string' && v.trim().length<=50 && /[A-Za-z0-9]/.test(v) && /^[A-Za-z0-9 ._\/-]+$/.test(v.trim());
}

async function handlePoHistory(context,req,connectionString){
    const po=req.query?.po;
    const respond=(status,body)=>{context.res={status,body:JSON.stringify(body)};};
    if(typeof po!=='string'||!/^450\d{7}$/.test(po))return respond(400,{error:'History lookup requires a detected 450 PO'});
    try{
        const pool=await sql.connect(connectionString);
        const result=await pool.request().input('po',sql.NVarChar(50),po).query(
            "SELECT DISTINCT supplier,delivery_site AS site,COALESCE(other_reference,'') AS reference FROM dbo.FreightReceipts WHERE po_number=@po AND current_status<>'Rejected'");
        const rows=result.recordset;
        if(!rows.length)return respond(200,{found:false});
        const fields={}, conflicts=[];
        for(const k of ['supplier','site','reference']){
            const values=new Map();
            for(const row of rows){const v=String(row[k]||'').trim();if(v)values.set(v.toLowerCase(),v);}
            if(values.size===1)fields[k]=[...values.values()][0];
            if(values.size>1)conflicts.push(k);
        }
        return respond(200,{found:true,fields,conflicts});
    }catch(error){
        context.log.error('PO history lookup failed',error);
        return respond(500,{error:'PO history unavailable'});
    }
}

async function handleEdit(context, req, connectionString) {
    const respond = (status, body) => { context.res = {status, body: JSON.stringify(body)}; };
    const actor = requireOperations(context, req);
    if (!actor) return;
    const b = {...(req.body || {})};
    if(typeof b.po==='string')b.po=b.po.trim();
    const text = (v, max) => typeof v === 'string' && v.trim().length <= max;
    if (!req.params.grNumber || !text(b.supplier,200) || !b.supplier.trim() || !text(b.site,100) || !b.site.trim() ||
        !validManualPo(b.po) || !text(b.reference,100) || !text(b.connote,100) || !text(b.notes,10000) ||
        !Array.isArray(b.items) || !b.items.length || b.items.length > 100 || !b.updatedAt) {
        return respond(400,{error:'Invalid receipt details'});
    }
    const types = ['Carton','Satchel','Pallet','Crate','Basket','Parcel','Stillage','IBC','Loose Freight','Other'];
    const measure = v => typeof v === 'number' && Number.isFinite(v) && v >= 0 && v <= 99999999.99;
    if (b.items.some(i => !i || (i.id !== null && (!Number.isInteger(i.id) || i.id < 1)) || !types.includes(i.type) || !Number.isInteger(i.qty) || i.qty < 1 || i.qty > 2147483647 || !measure(i.weight) || ['length','width','height'].some(k => i[k] !== null && !measure(i[k]))) ||
        new Set(b.items.filter(i=>i.id !== null).map(i=>i.id)).size !== b.items.filter(i=>i.id !== null).length) return respond(400,{error:'Invalid freight items'});
    let tx;
    try {
        const pool = await sql.connect(connectionString);
        tx = new sql.Transaction(pool);
        await tx.begin();
        const result = await tx.request().input('gr',sql.NVarChar,req.params.grNumber).query(
            'SELECT id,supplier,delivery_site AS site,po_number AS po,other_reference AS reference,connote,notes,current_status,current_location_id,updated_at_utc FROM FreightReceipts WITH (UPDLOCK,HOLDLOCK) WHERE gr_number=@gr');
        const old = result.recordset[0];
        if (!old) { await tx.rollback(); return respond(404,{error:'Receipt not found'}); }
        if (new Date(old.updated_at_utc).getTime() !== new Date(b.updatedAt).getTime()) { await tx.rollback(); return respond(409,{error:'Record changed; reopen it before editing'}); }
        const staff = await provisionStaff(tx, actor);
        const before = (await tx.request().input('id',sql.BigInt,old.id).query('SELECT id,item_type AS type,quantity AS qty,weight_kg AS weight,length_cm AS length,width_cm AS width,height_cm AS height FROM FreightItems WHERE receipt_id=@id ORDER BY id')).recordset.map(item => ({ ...item, id: Number(item.id) }));
        if (b.items.some(i=>i.id !== null && !before.some(x=>x.id===i.id))) { await tx.rollback(); return respond(409,{error:'Freight lines changed; reopen the receipt'}); }
        const changes = {};
        for (const k of ['supplier','site','po','reference','connote','notes']) {
            const next = b[k].trim();
            if (String(old[k] || '') !== next) changes[k] = {from:old[k],to:next};
        }
        const itemChanges = [];
        const removed = before.filter(i=>!b.items.some(x=>x.id===i.id));
        for (const item of removed) itemChanges.push({id:item.id,action:'removed',from:item});
        for (const item of b.items) {
            if (item.id === null) { itemChanges.push({action:'added',to:item}); continue; }
            const prior = before.find(i=>i.id===item.id);
            const diff = {};
            for (const k of ['type','qty','weight','length','width','height']) if (prior[k] !== item[k]) diff[k]={from:prior[k],to:item[k]};
            if (Object.keys(diff).length) itemChanges.push({id:item.id,changes:diff});
        }
        if (itemChanges.length) changes.items=itemChanges;
        if (!Object.keys(changes).length) { await tx.rollback(); return respond(200,{success:true,changed:false}); }
        await tx.request().input('id',sql.BigInt,old.id).input('supplier',sql.NVarChar,b.supplier.trim()).input('site',sql.NVarChar,b.site.trim()).input('po',sql.NVarChar,b.po).input('ref',sql.NVarChar,b.reference.trim()||null).input('connote',sql.NVarChar,b.connote.trim()||null).input('notes',sql.NVarChar(sql.MAX),b.notes.trim()||null).query('UPDATE FreightReceipts SET supplier=@supplier,delivery_site=@site,po_number=@po,other_reference=@ref,connote=@connote,notes=@notes,updated_at_utc=SYSUTCDATETIME() WHERE id=@id');
        for (const item of removed) {
            await tx.request().input('receipt',sql.BigInt,old.id).input('id',sql.Int,item.id).query('DELETE FROM FreightItems WHERE id=@id AND receipt_id=@receipt');
        }
        for (const item of b.items) {
            if (item.id === null) {
                const inserted = await tx.request().input('receipt',sql.BigInt,old.id).input('type',sql.NVarChar,item.type).input('qty',sql.Int,item.qty).input('weight',sql.Decimal(10,2),item.weight).input('l',sql.Decimal(10,2),item.length).input('w',sql.Decimal(10,2),item.width).input('h',sql.Decimal(10,2),item.height).query('INSERT INTO FreightItems (receipt_id,item_type,quantity,weight_kg,length_cm,width_cm,height_cm) OUTPUT INSERTED.id VALUES (@receipt,@type,@qty,@weight,@l,@w,@h)');
                const entry = itemChanges.find(c=>c.action==='added' && c.to===item);
                entry.id = inserted.recordset[0].id;
                continue;
            }
            await tx.request().input('receipt',sql.BigInt,old.id).input('id',sql.Int,item.id).input('type',sql.NVarChar,item.type).input('qty',sql.Int,item.qty).input('weight',sql.Decimal(10,2),item.weight).input('l',sql.Decimal(10,2),item.length).input('w',sql.Decimal(10,2),item.width).input('h',sql.Decimal(10,2),item.height).query('UPDATE FreightItems SET item_type=@type,quantity=@qty,weight_kg=@weight,length_cm=@l,width_cm=@w,height_cm=@h WHERE id=@id AND receipt_id=@receipt');
        }
        await tx.request().input('id',sql.BigInt,old.id).input('status',sql.NVarChar,old.current_status).input('loc',sql.Int,old.current_location_id).input('user',sql.Int,staff.id).input('name',sql.NVarChar,staff.display_name).input('note',sql.NVarChar(sql.MAX),JSON.stringify(changes)).query("INSERT INTO LifecycleEvents (receipt_id,event_type,previous_status,new_status,previous_location_id,new_location_id,performed_by_user_id,performed_by_display_name,performed_at_utc,note) VALUES (@id,'DETAILS_EDITED',@status,@status,@loc,@loc,@user,@name,SYSUTCDATETIME(),@note)");
        await tx.commit();
        return respond(200,{success:true,changed:true});
    } catch (e) {
        if (tx) { try { await tx.rollback(); } catch (_) {} }
        context.log.error('Receipt edit failed',e);
        return respond(500,{error:'Unable to save receipt corrections'});
    }
}

// ========== HANDLE GET ==========
async function handleGet(context, req, connectionString) {
    try {
        const pool = await sql.connect(connectionString);
        const grNumber = req.params.grNumber;

        // --- If grNumber is provided, return that specific receipt with timeline ---
        if (grNumber) {
            // 1. Get receipt details
            const receiptResult = await pool.request()
                .input('grNumber', sql.NVarChar, grNumber)
                .query(`
                    SELECT
                        r.id,
                        r.gr_number AS grNumber,
                        r.supplier,
                        r.delivery_site AS site,
                        r.po_number AS po,
                        r.other_reference AS reference,
                        r.connote,
                        r.current_status AS status,
                        l.name AS location,
                        r.received_by_display_name AS receivedBy,
                        r.received_at_utc AS receivedAt,
                        r.updated_at_utc AS updatedAt,
                        r.notes,
                        r.ocr_extraction AS ocrExtraction,
                        r.label_photo AS labelPhoto,
                        r.freight_photo AS freightPhoto,
                        (
                            SELECT STRING_AGG(CONCAT(item_type, ' x', quantity, ' (', weight_kg, ' kg)'), ', ')
                            FROM FreightItems fi
                            WHERE fi.receipt_id = r.id
                        ) AS itemsSummary,
                        (
                            SELECT SUM(quantity)
                            FROM FreightItems fi
                            WHERE fi.receipt_id = r.id
                        ) AS totalQty,
                        (
                    SELECT SUM(weight_kg)
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS totalWeight,
                (
                    SELECT STRING_AGG(COALESCE(CONVERT(VARCHAR(32), length_cm), '-'), ', ')
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS lengthSummary,
                (
                    SELECT STRING_AGG(COALESCE(CONVERT(VARCHAR(32), width_cm), '-'), ', ')
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS widthSummary,
                (
                    SELECT STRING_AGG(COALESCE(CONVERT(VARCHAR(32), height_cm), '-'), ', ')
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS heightSummary
            FROM FreightReceipts r WITH (UPDLOCK,HOLDLOCK)
                    LEFT JOIN Locations l ON r.current_location_id = l.id
                    WHERE r.gr_number = @grNumber
                `);

            if (receiptResult.recordset.length === 0) {
                context.res = {
                    status: 404,
                    body: JSON.stringify({ error: 'Receipt not found' })
                };
                return;
            }
            const receipt = receiptResult.recordset[0];

            // Parse OCR JSON if present
            if (receipt.ocrExtraction) {
                try { receipt.ocrExtraction = JSON.parse(receipt.ocrExtraction); }
                catch (e) { /* leave as string if not valid JSON */ }
            }

            // 2. Get individual line items
            const itemsResult = await pool.request()
                .input('receiptId', sql.BigInt, receipt.id)
                .query(`
                    SELECT id,
                           item_type AS type,
                           quantity  AS qty,
                           weight_kg AS weight,
                           length_cm AS length,
                           width_cm AS width,
                           height_cm AS height
                    FROM FreightItems
                    WHERE receipt_id = @receiptId
                    ORDER BY id ASC
                `);
            receipt.items = itemsResult.recordset;

            // 3. Get lifecycle events for this receipt
            const eventsResult = await pool.request()
                .input('receiptId', sql.BigInt, receipt.id)
                .query(`
                    SELECT
                        event_type AS event,
                        previous_status,
                        new_status AS status,
                        performed_by_display_name AS [user],
                        performed_at_utc AS timestamp,
                        note,
                        L.name AS location
                    FROM LifecycleEvents le
                    LEFT JOIN Locations L ON le.new_location_id = L.id
                    WHERE le.receipt_id = @receiptId
                    ORDER BY le.performed_at_utc ASC
                `);

            receipt.events = eventsResult.recordset;

            context.res = {
                status: 200,
                body: JSON.stringify(receipt)
            };
            return;
        }

        // --- Otherwise, return a paginated list of all receipts with all fields ---
        const search = req.query.search || '';
        const status = req.query.status || '';
        const locationName = req.query.location || '';
        const startDateParam = req.query.startDate || req.query.date || new Date().toISOString().slice(0, 10);
        const endDateParam = req.query.endDate || req.query.date || new Date().toISOString().slice(0, 10);
        const startDate = startDateParam + 'T00:00:00Z';
        const endDate = endDateParam + 'T23:59:59Z';
        const page = parseInt(req.query.page) || 1;
        const pageSize = parseInt(req.query.pageSize) || 100;
        const offset = (page - 1) * pageSize;

        let baseQuery = `
            SELECT
                r.gr_number AS grNumber,
                r.supplier,
                r.po_number AS po,
                r.other_reference AS reference,
                r.connote,
                r.delivery_site AS site,
                r.current_status AS status,
                l.name AS location,
                r.received_by_display_name AS receivedBy,
                r.received_at_utc AS receivedAt,
                r.updated_at_utc AS updatedAt,
                (
                    SELECT STRING_AGG(CONCAT(item_type, ' x', quantity), ', ') WITHIN GROUP (ORDER BY id)
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS itemsSummary,
                (
                    SELECT SUM(quantity)
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS totalQty,
                (
                    SELECT SUM(weight_kg)
                    FROM FreightItems fi
                    WHERE fi.receipt_id = r.id
                ) AS totalWeight,
                (SELECT STRING_AGG(COALESCE(CONVERT(VARCHAR(32), length_cm), '-'), ', ') WITHIN GROUP (ORDER BY id) FROM FreightItems WHERE receipt_id = r.id) AS lengthSummary,
                (SELECT STRING_AGG(COALESCE(CONVERT(VARCHAR(32), width_cm), '-'), ', ') WITHIN GROUP (ORDER BY id) FROM FreightItems WHERE receipt_id = r.id) AS widthSummary,
                (SELECT STRING_AGG(COALESCE(CONVERT(VARCHAR(32), height_cm), '-'), ', ') WITHIN GROUP (ORDER BY id) FROM FreightItems WHERE receipt_id = r.id) AS heightSummary
            FROM FreightReceipts r
            LEFT JOIN Locations l ON r.current_location_id = l.id
            WHERE 1=1
        `;

        const conditions = [];
        const params = [];

        if (search) {
            conditions.push(`(
                r.gr_number LIKE @search
                OR r.supplier LIKE @search
                OR r.po_number LIKE @search
                OR r.delivery_site LIKE @search
                OR r.connote LIKE @search
                OR r.other_reference LIKE @search
            )`);
            params.push({ name: 'search', value: `%${search}%`, type: sql.NVarChar });
        }

        if (status) {
            conditions.push(`r.current_status = @status`);
            params.push({ name: 'status', value: status, type: sql.NVarChar });
        }

        if (locationName) {
            conditions.push(`l.name = @locationName`);
            params.push({ name: 'locationName', value: locationName, type: sql.NVarChar });
        }

        // Date range filter
        conditions.push(`r.received_at_utc BETWEEN @startDate AND @endDate`);
        params.push({ name: 'startDate', value: startDate, type: sql.DateTime2 });
        params.push({ name: 'endDate', value: endDate, type: sql.DateTime2 });

        if (conditions.length > 0) {
            baseQuery += ' AND ' + conditions.join(' AND ');
        }

        const orderBy = `ORDER BY r.updated_at_utc DESC OFFSET ${offset} ROWS FETCH NEXT ${pageSize} ROWS ONLY`;
        const query = baseQuery + ' ' + orderBy;

        const request = pool.request();
        for (const p of params) {
            request.input(p.name, p.type, p.value);
        }
        const result = await request.query(query);

        // Total count
        let countQuery = `
            SELECT COUNT(*) AS total
            FROM FreightReceipts r
            LEFT JOIN Locations l ON r.current_location_id = l.id
            WHERE 1=1
        `;
        if (conditions.length > 0) {
            countQuery += ' AND ' + conditions.join(' AND ');
        }
        const countRequest = pool.request();
        for (const p of params) {
            countRequest.input(p.name, p.type, p.value);
        }
        const countResult = await countRequest.query(countQuery);
        const total = countResult.recordset[0].total;

        context.res = {
            status: 200,
            body: JSON.stringify({
                records: result.recordset,
                total: total,
                page: page,
                pageSize: pageSize,
                totalPages: Math.ceil(total / pageSize)
            })
        };

    } catch (error) {
        context.log.error('Error fetching receipts:', error);
        context.res = {
            status: 500,
            body: JSON.stringify({ error: error.message })
        };
    }
}

// ========== HANDLE TRANSITION ==========
const BULK_STATUSES=['Goods Received','Location Assigned','Ready for Dispatch','Dispatched','Delivered','Ready to Invoice','Rejected'];
function validateBulkStatus(body){
    const rows=body?.receipts;
    if(!BULK_STATUSES.includes(body?.targetStatus)||!Array.isArray(rows)||rows.length<1||rows.length>100||
       rows.some(r=>!r||typeof r.grNumber!=='string'||!/^ELX-GR-\d{8}-\d{5,10}$/.test(r.grNumber)||!BULK_STATUSES.includes(r.expectedStatus)||r.expectedStatus===body.targetStatus||typeof r.updatedAt!=='string'||!Number.isFinite(Date.parse(r.updatedAt)))||
       new Set(rows.map(r=>r.grNumber)).size!==rows.length||
       (body.note!==undefined&&(typeof body.note!=='string'||body.note.length>1000))||
       (body.targetStatus==='Rejected'&&!body.note?.trim()))return null;
    return [...rows].sort((a,b)=>a.grNumber.localeCompare(b.grNumber));
}
async function handleBulkStatus(context,req,connectionString,actor){
    const respond=(status,body)=>{context.res={status,body:JSON.stringify(body)};};
    const rows=validateBulkStatus(req.body);
    if(!rows)return respond(400,{error:'Invalid selection, target status or rejection reason.'});
    const target=req.body.targetStatus,note=req.body.note?.trim()||'';
    let tx;
    try{
        const pool=await sql.connect(connectionString);
        tx=new sql.Transaction(pool);await tx.begin();
        const receipts=[];
        for(const selected of rows){
            const result=await tx.request().input('gr',sql.NVarChar,selected.grNumber).query('SELECT id,gr_number,current_status,current_location_id,updated_at_utc FROM dbo.FreightReceipts WITH (UPDLOCK,HOLDLOCK) WHERE gr_number=@gr');
            const row=result.recordset[0];
            if(!row||row.current_status!==selected.expectedStatus||new Date(row.updated_at_utc).getTime()!==Date.parse(selected.updatedAt)){
                await tx.rollback();tx=null;
                return respond(409,{error:selected.grNumber+' changed since selection. No selected receipts were updated. Refresh and review.'});
            }
            receipts.push(row);
        }
        const staff=await provisionStaff(tx,actor);
        for(const row of receipts){
            const update=await tx.request().input('id',sql.BigInt,row.id).input('target',sql.NVarChar,target).input('old',sql.NVarChar,row.current_status).query('UPDATE dbo.FreightReceipts SET current_status=@target,updated_at_utc=SYSUTCDATETIME() WHERE id=@id AND current_status=@old');
            if(update.rowsAffected[0]!==1)throw Error('Receipt changed');
            await tx.request().input('id',sql.BigInt,row.id).input('loc',sql.Int,row.current_location_id).input('staff',sql.Int,staff.id).input('name',sql.NVarChar,staff.display_name)
                .input('old',sql.NVarChar,row.current_status).input('target',sql.NVarChar,target).input('event',sql.NVarChar,target==='Rejected'?'REJECTED':'STATUS_CHANGE')
                .input('note',sql.NVarChar,note||('Bulk status update: '+row.current_status+' to '+target))
                .query('INSERT INTO dbo.LifecycleEvents (receipt_id,event_type,previous_status,new_status,previous_location_id,new_location_id,performed_by_user_id,performed_by_display_name,performed_at_utc,note) VALUES (@id,@event,@old,@target,@loc,@loc,@staff,@name,SYSUTCDATETIME(),@note)');
        }
        await tx.commit();tx=null;
        return respond(200,{success:true,count:rows.length,targetStatus:target});
    }catch(error){
        if(tx)try{await tx.rollback();}catch(_){}
        context.log.error('Bulk status update failed',error);
        return respond(500,{error:'Bulk update failed. Refresh and verify before retrying.'});
    }
}

function validateBulkDispatch(body) {
    const ids=body?.grNumbers;
    if(!Array.isArray(ids)||ids.length<1||ids.length>100||
       ids.some(id=>typeof id!=='string'||!/^ELX-GR-\d{8}-\d{5,10}$/.test(id))||
       new Set(ids).size!==ids.length) return null;
    return [...ids].sort();
}

async function handleBulkDispatch(context, req, connectionString, actor) {
    const respond=(status,body)=>{context.res={status,body:JSON.stringify(body)};};
    const ids=validateBulkDispatch(req.body);
    if(!ids) return respond(400,{error:'Select 1 to 100 unique valid GR numbers.'});
    let tx;
    try {
        const pool=await sql.connect(connectionString);
        tx=new sql.Transaction(pool);
        await tx.begin();
        const receipts=[];
        // Consistent ordering and row locks protect competing bulk operations.
        for(const gr of ids){
            const result=await tx.request().input('gr',sql.NVarChar,gr).query(
                'SELECT id,gr_number,current_status,current_location_id FROM dbo.FreightReceipts WITH (UPDLOCK,HOLDLOCK) WHERE gr_number=@gr');
            const row=result.recordset[0];
            if(!row||row.current_status!=='Goods Received'){
                await tx.rollback();tx=null;
                return respond(409,{error:gr+' is no longer eligible for dispatch. No selected receipts were changed.'});
            }
            receipts.push(row);
        }
        const staff=await provisionStaff(tx,actor);
        for(const row of receipts){
            const update=await tx.request().input('id',sql.BigInt,row.id).query(
                "UPDATE dbo.FreightReceipts SET current_status='Dispatched',updated_at_utc=SYSUTCDATETIME() WHERE id=@id AND current_status='Goods Received'");
            if(update.rowsAffected[0]!==1) throw Error('Receipt status changed during bulk dispatch');
            await tx.request().input('id',sql.BigInt,row.id).input('loc',sql.Int,row.current_location_id)
                .input('staff',sql.Int,staff.id).input('name',sql.NVarChar,staff.display_name)
                .query("INSERT INTO dbo.LifecycleEvents (receipt_id,event_type,previous_status,new_status,previous_location_id,new_location_id,performed_by_user_id,performed_by_display_name,performed_at_utc,note) VALUES (@id,'STATUS_CHANGE','Goods Received','Dispatched',@loc,@loc,@staff,@name,SYSUTCDATETIME(),'Bulk dispatch: Goods Received to Dispatched')");
        }
        await tx.commit();tx=null;
        return respond(200,{success:true,count:ids.length,grNumbers:ids});
    }catch(error){
        if(tx)try{await tx.rollback();}catch(_){}
        context.log.error('Bulk dispatch failed',error);
        return respond(500,{error:'Bulk dispatch failed. Refresh and verify status before retrying.'});
    }
}

async function handleTransition(context, req, connectionString, actor) {
    try {
        const grNumber = req.params.grNumber;
        const body = req.body || {};

        if (!body.targetStatus) {
            context.res = {
                status: 400,
                body: JSON.stringify({ error: 'Missing targetStatus' })
            };
            return;
        }

        // ----- Rejected requires a reason (handover §6) -----
        const isRejected = body.targetStatus === 'Rejected';
        if (isRejected && (!body.note || !String(body.note).trim())) {
            context.res = {
                status: 400,
                body: JSON.stringify({ error: 'Rejected status requires a rejection reason' })
            };
            return;
        }

        const pool = await sql.connect(connectionString);
        const transaction = new sql.Transaction(pool);
        await transaction.begin();

        try {
            const receiptResult = await transaction.request()
                .input('grNumber', sql.NVarChar, grNumber)
                .query(`
                    SELECT r.id, r.current_status, r.current_location_id, l.name AS locationName
                    FROM FreightReceipts r
                    LEFT JOIN Locations l ON r.current_location_id = l.id
                    WHERE r.gr_number = @grNumber
                `);

            if (receiptResult.recordset.length === 0) {
                throw new Error('Receipt not found');
            }

            const receipt = receiptResult.recordset[0];
            const oldStatus = receipt.current_status;
            const oldLocationId = receipt.current_location_id;
            const oldLocationName = receipt.locationName || 'Unknown';

            let newLocationId = null;
            if (body.location) {
                const locResult = await transaction.request()
                    .input('locationName', sql.NVarChar, body.location)
                    .query(`SELECT id FROM Locations WHERE name = @locationName`);
                if (locResult.recordset.length === 0) {
                    throw new Error(`Location "${body.location}" not found`);
                }
                newLocationId = locResult.recordset[0].id;
            } else {
                newLocationId = oldLocationId;
            }

            const staff = await provisionStaff(transaction, actor);
            const userId = staff.id;

            const now = new Date().toISOString();
            await transaction.request()
                .input('grNumber', sql.NVarChar, grNumber)
                .input('newStatus', sql.NVarChar, body.targetStatus)
                .input('newLocationId', sql.Int, newLocationId)
                .input('updatedAt', sql.DateTime2, now)
                .query(`
                    UPDATE FreightReceipts
                    SET current_status = @newStatus,
                        current_location_id = @newLocationId,
                        updated_at_utc = @updatedAt
                    WHERE gr_number = @grNumber
                `);

            // ----- Event type + note -----
            const eventType = isRejected ? 'REJECTED' : 'STATUS_CHANGE';
            const eventNote = isRejected
                ? String(body.note).trim()
                : (body.note || `Status: ${oldStatus} → ${body.targetStatus} | Location: ${oldLocationName} → ${body.location || oldLocationName}`);

            await transaction.request()
                .input('receiptId', sql.BigInt, receipt.id)
                .input('eventType', sql.NVarChar, eventType)
                .input('oldStatus', sql.NVarChar, oldStatus)
                .input('newStatus', sql.NVarChar, body.targetStatus)
                .input('oldLocationId', sql.Int, oldLocationId)
                .input('newLocationId', sql.Int, newLocationId)
                .input('userId', sql.Int, userId)
                .input('displayName', sql.NVarChar, staff.display_name)
                .input('performedAt', sql.DateTime2, now)
                .input('note', sql.NVarChar, eventNote)
                .query(`
                    INSERT INTO LifecycleEvents (
                        receipt_id, event_type,
                        previous_status, new_status,
                        previous_location_id, new_location_id,
                        performed_by_user_id, performed_by_display_name,
                        performed_at_utc, note
                    )
                    VALUES (
                        @receiptId, @eventType,
                        @oldStatus, @newStatus,
                        @oldLocationId, @newLocationId,
                        @userId, @displayName,
                        @performedAt, @note
                    )
                `);

            await transaction.commit();

            context.res = {
                status: 200,
                body: JSON.stringify({
                    success: true,
                    grNumber: grNumber,
                    newStatus: body.targetStatus,
                    newLocation: body.location || oldLocationName,
                    updatedAt: now
                })
            };

        } catch (error) {
            await transaction.rollback();
            throw error;
        }

    } catch (error) {
        context.log.error('Transition error:', error);
        context.res = {
            status: 500,
            body: JSON.stringify({ error: error.message })
        };
    }
}

// ========== HANDLE POST (Create Receipt) ==========
// Compare the complete multiset of freight lines, independent of row order.
// SQL stores measurements at two decimal places. Preserve null vs zero.
function freightSignature(items) {
    const numeric = v => v === null || v === undefined || v === '' ? null : Number(Number(v).toFixed(2));
    return JSON.stringify(items.map(i => JSON.stringify([
        String(i.type).trim().toLowerCase(), Number(i.qty), numeric(i.weight),
        numeric(i.length), numeric(i.width), numeric(i.height)
    ])).sort());
}
function normalizedText(v) { return String(v || '').trim().toLowerCase().replace(/\s+/g,' '); }
function isPotentialDuplicate(body, existing) {
    if (normalizedText(body.supplier) !== normalizedText(existing.supplier) ||
        normalizedText(body.site) !== normalizedText(existing.site)) return false;
    // Distinct explicit consignment or delivery reference distinguishes deliveries.
    for (const key of ['connote','reference']) {
        const a=normalizedText(body[key]), b=normalizedText(existing[key]);
        if (a && b && a!==b) return false;
    }
    return freightSignature(body.items) === freightSignature(existing.items);
}
async function acquireReceiptLock(tx, resource) {
    await tx.request().input('resource',sql.NVarChar(255),resource).query(
        "DECLARE @r int; EXEC @r=sys.sp_getapplock @Resource=@resource,@LockMode='Exclusive',@LockOwner='Transaction',@LockTimeout=15000; IF @r<0 THROW 50002,'Receipt is busy; retry shortly',1;");
}

async function handlePost(context, req, connectionString, actor) {
    const body = req.body || {};
    const required = ['supplier', 'site', 'po'];
    const missing = required.filter(f => !body[f]);
    if (missing.length) {
        context.res = {
            status: 400,
            body: JSON.stringify({ error: `Missing required fields: ${missing.join(', ')}` })
        };
        return;
    }

    const po = typeof body.po==='string'?body.po.trim():'';
    if (!validManualPo(po)) {
        context.res = {
            status: 400,
            body: JSON.stringify({ error: 'PO must contain letters or numbers, maximum 50 characters; spaces, hyphens, periods, underscores and slashes are allowed' })
        };
        return;
    }

    const types=['Carton','Satchel','Pallet','Crate','Basket','Parcel','Stillage','IBC','Loose Freight','Other'];
    const measure=v=>typeof v==='number'&&Number.isFinite(v)&&v>=0&&v<=99999999.99;
    const validText=(v,max)=>typeof v==='string'&&v.trim().length>0&&v.trim().length<=max;
    if(!validText(body.supplier,200)||!validText(body.site,100)||
       ['reference','connote'].some(k=>body[k]!=null&&(typeof body[k]!=='string'||body[k].trim().length>100))||
       !Array.isArray(body.items)||!body.items.length||body.items.length>100||
       body.items.some(i=>!i||!types.includes(i.type)||!Number.isInteger(i.qty)||i.qty<1||i.qty>2147483647||!measure(i.weight)||['length','width','height'].some(k=>i[k]!=null&&!measure(i[k])))){
        context.res={status:400,body:JSON.stringify({error:'Invalid freight details: complete item type, quantity and weight for each row.'})};return;
    }
    const requestId=body.requestId==null?'':String(body.requestId);
    if(requestId&&!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(requestId)){
        context.res={status:400,body:JSON.stringify({error:'Invalid submission identifier'})};return;
    }

    try {
        const pool = await sql.connect(connectionString);
        const transaction = new sql.Transaction(pool);
        await transaction.begin();

        try {
            // Serialise all create requests for a PO, even across Function instances.
            // A separate request lock makes retries safe even if the payload changes.
            if(requestId) await acquireReceiptLock(transaction,'FreightSubmit:'+actor.id.toLowerCase()+':'+requestId.toLowerCase());
            await acquireReceiptLock(transaction,'FreightPO:'+po.toUpperCase());
            const marker=requestId?'[submission:'+actor.id.toLowerCase()+':'+requestId.toLowerCase()+']':'';
            if(marker){
                const prior=await transaction.request().input('marker',sql.NVarChar,marker).query(
                    "SELECT TOP (1) r.gr_number AS grNumber FROM LifecycleEvents e JOIN FreightReceipts r ON r.id=e.receipt_id WHERE e.event_type='GOODS_RECEIVED' AND LEFT(e.note,LEN(@marker))=@marker");
                if(prior.recordset.length){
                    await transaction.rollback();
                    context.res={status:409,body:JSON.stringify({code:'RECEIPT_ALREADY_CREATED',error:'This submission already created a receipt.',grNumber:prior.recordset[0].grNumber})};return;
                }
            }
            const candidates=await transaction.request().input('po',sql.NVarChar,po).query(
                "SELECT r.id,r.gr_number AS grNumber,r.supplier,r.delivery_site AS site,r.connote,r.other_reference AS reference,r.received_at_utc AS receivedAt,r.current_status AS status,i.item_type AS type,i.quantity AS qty,i.weight_kg AS weight,i.length_cm AS length,i.width_cm AS width,i.height_cm AS height FROM FreightReceipts r WITH (UPDLOCK,HOLDLOCK) JOIN FreightItems i WITH (HOLDLOCK) ON i.receipt_id=r.id WHERE r.po_number=@po");
            const byReceipt=new Map();
            for(const row of candidates.recordset){
                if(!byReceipt.has(row.id))byReceipt.set(row.id,{...row,items:[]});
                byReceipt.get(row.id).items.push(row);
            }
            const duplicates=[...byReceipt.values()].filter(row=>isPotentialDuplicate(body,row)).sort((a,b)=>a.grNumber.localeCompare(b.grNumber));
            const duplicateKey=crypto.createHash('sha256').update(JSON.stringify([actor.id,requestId,po,normalizedText(body.supplier),normalizedText(body.site),normalizedText(body.reference),normalizedText(body.connote),freightSignature(body.items),duplicates.map(d=>d.grNumber)])).digest('hex');
            const override=body.duplicateOverride;
            const reason=typeof override?.reason==='string'?override.reason.trim():'';
            if(duplicates.length && (!requestId||override?.key!==duplicateKey||reason.length<5||reason.length>120)){
                await transaction.rollback();
                context.res={status:409,body:JSON.stringify({code:'POTENTIAL_DUPLICATE',error:'Matching freight already received. Review the existing GR before confirming a genuine repeat delivery.',matches:duplicates.map(({grNumber,receivedAt,status})=>({grNumber,receivedAt,status})),duplicateKey})};return;
            }
            const auditNote=(marker?marker+' ':'')+(duplicates.length?'Duplicate override; matched '+duplicates.map(d=>d.grNumber).slice(0,3).join(', ')+(duplicates.length>3?' (+'+(duplicates.length-3)+' more)':'')+'; reason: '+reason:'Supplier freight received');
            const grDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');

            // Serialize allocations across dates, using the existing sequence table.
            await acquireReceiptLock(transaction,'FreightGR:GlobalSequence');
            const seqResult = await transaction.request()
                .input('grDate', sql.Char(8), grDate)
                .query(`
                    DECLARE @seed bigint;
                    SELECT @seed=COALESCE(MAX(value),0) FROM (
                        SELECT CONVERT(bigint,next_seq) AS value FROM dbo.GrNumberSequence
                        UNION ALL
                        SELECT TRY_CONVERT(bigint,SUBSTRING(gr_number,17,8000))
                        FROM dbo.FreightReceipts WHERE gr_number LIKE 'ELX-GR-________-%'
                    ) AS seeds;
                    IF @seed >= 2147483647 THROW 50003,'GR sequence capacity reached',1;
                    IF NOT EXISTS (SELECT 1 FROM dbo.GrNumberSequence WITH (UPDLOCK,HOLDLOCK) WHERE seq_date=@grDate)
                        INSERT INTO dbo.GrNumberSequence (seq_date,next_seq) VALUES (@grDate,0);
                    UPDATE dbo.GrNumberSequence SET next_seq=@seed+1
                    OUTPUT INSERTED.next_seq AS nextSeq WHERE seq_date=@grDate;
                `);

            const nextSeq = seqResult.recordset[0].nextSeq;
            const sequence = String(nextSeq).padStart(5, '0');
            const grNumber = `ELX-GR-${grDate}-${sequence}`;

            let locationId = null;
            if (body.location) {
                const locationResult = await transaction.request()
                    .input('locationName', sql.NVarChar, body.location)
                    .query(`SELECT id FROM Locations WHERE name = @locationName`);
                if (locationResult.recordset.length === 0) {
                    throw new Error(`Location "${body.location}" not found in database.`);
                }
                locationId = locationResult.recordset[0].id;
            }

            const staff = await provisionStaff(transaction, actor);
            const userId = staff.id;

            const now = new Date().toISOString();
            const receiptResult = await transaction.request()
                .input('grNumber', sql.NVarChar, grNumber)
                .input('supplier', sql.NVarChar, body.supplier)
                .input('site', sql.NVarChar, body.site)
                .input('po', sql.NVarChar, po)
                .input('reference', sql.NVarChar, body.reference || null)
                .input('connote', sql.NVarChar, body.connote || null)
                .input('notes', sql.NVarChar, body.notes || null)
                .input('ocrExtraction', sql.NVarChar(sql.MAX),
                    body.ocrExtraction ? JSON.stringify(body.ocrExtraction) : null)
                .input('labelPhoto', sql.NVarChar(sql.MAX),
                    body.labelPhoto || null)
                .input('freightPhoto', sql.NVarChar(sql.MAX),
                    body.freightPhoto || null)
                .input('status', sql.NVarChar, 'Goods Received')
                .input('locationId', sql.Int, locationId)
                .input('userId', sql.Int, userId)
                .input('displayName', sql.NVarChar, staff.display_name)
                .input('receivedAt', sql.DateTime2, now)
                .query(`
                    INSERT INTO FreightReceipts (
                        gr_number, supplier, delivery_site,
                        po_number, other_reference, connote, notes, ocr_extraction,
                        label_photo, freight_photo,
                        current_status, current_location_id,
                        received_by_user_id, received_by_display_name, received_at_utc
                    )
                    OUTPUT INSERTED.id
                    VALUES (
                        @grNumber, @supplier, @site,
                        @po, @reference, @connote, @notes, @ocrExtraction,
                        @labelPhoto, @freightPhoto,
                        @status, @locationId,
                        @userId, @displayName, @receivedAt
                    )
                `);
            const receiptId = receiptResult.recordset[0].id;

            for (const item of body.items) {
                await transaction.request()
                    .input('receiptId', sql.BigInt, receiptId)
                    .input('itemType', sql.NVarChar, item.type || 'Other')
                    .input('quantity', sql.Int, Number(item.qty) || 1)
                    .input('weight', sql.Decimal(10,2), Number(item.weight) || 0)
                    .input('length', sql.Decimal(10,2), item.length === null || item.length === undefined || item.length === '' ? null : Number(item.length))
                    .input('width', sql.Decimal(10,2), item.width === null || item.width === undefined || item.width === '' ? null : Number(item.width))
                    .input('height', sql.Decimal(10,2), item.height === null || item.height === undefined || item.height === '' ? null : Number(item.height))
                    .query(`
                        INSERT INTO FreightItems (
                            receipt_id, item_type, quantity, weight_kg,
                            length_cm, width_cm, height_cm
                        )
                        VALUES (
                            @receiptId, @itemType, @quantity, @weight,
                            @length, @width, @height
                        )
                    `);
            }

            await transaction.request()
                .input('receiptId', sql.BigInt, receiptId)
                .input('eventType', sql.NVarChar, 'GOODS_RECEIVED')
                .input('newStatus', sql.NVarChar, 'Goods Received')
                .input('newLocationId', sql.Int, locationId)
                .input('userId', sql.Int, userId)
                .input('displayName', sql.NVarChar, staff.display_name)
                .input('performedAt', sql.DateTime2, now)
                .input('note', sql.NVarChar, auditNote)
                .query(`
                    INSERT INTO LifecycleEvents (
                        receipt_id, event_type,
                        previous_status, new_status,
                        previous_location_id, new_location_id,
                        performed_by_user_id, performed_by_display_name,
                        performed_at_utc, note
                    )
                    VALUES (
                        @receiptId, @eventType,
                        NULL, @newStatus,
                        NULL, @newLocationId,
                        @userId, @displayName,
                        @performedAt, @note
                    )
                `);

            const rawToken = crypto.randomBytes(32).toString('hex');
            const tokenHash = crypto.createHash('sha256').update(rawToken).digest('hex');

            await transaction.request()
                .input('receiptId', sql.BigInt, receiptId)
                .input('tokenHash', sql.Char(64), tokenHash)
                .query(`
                    INSERT INTO PublicReceiptTokens (receipt_id, token_hash)
                    VALUES (@receiptId, @tokenHash)
                `);

            await transaction.commit();

            const publicUrl = `${process.env.PUBLIC_RECEIPT_BASE_URL || 'https://receipt.energylogistix.com.au/r'}/${rawToken}`;

            context.res = {
                status: 201,
                body: JSON.stringify({
                    grNumber: grNumber,
                    receiptId: receiptId,
                    supplier: body.supplier,
                    site: body.site,
                    location: body.location || null,
                    receivedBy: staff.display_name,
                    receivedAt: now,
                    itemCount: body.items.length,
                    totalQty: body.items.reduce((a, i) => a + Number(i.qty || 0), 0),
                    totalWeight: body.items.reduce((a, i) => a + Number(i.weight || 0), 0),
                    receiptUrl: publicUrl,
                    token: rawToken
                })
            };

        } catch (error) {
            await transaction.rollback();
            throw error;
        }

    } catch (error) {
        context.log.error('Error creating receipt:', error);
        context.res = {
            status: 500,
            body: JSON.stringify({ error: error.message })
        };
    }
}
