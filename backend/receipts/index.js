const { requireOperations } = require('../src/auth');
const sql = require('mssql');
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

    // --- GET: list receipts or single receipt with events ---
    if (req.method === 'GET') {
        return handleGet(context, req, connectionString);
    }

    // --- POST: transition (update status/location) ---
    if (req.method === 'POST' && req.params && req.params.action === 'transition') {
        return handleTransition(context, req, connectionString);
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
        return handlePost(context, req, connectionString);
    }

    context.res = {
        status: 405,
        body: JSON.stringify({ error: 'Method not allowed' })
    };
};

// Receipt corrections require Azure App Service Authentication and an explicit
// allowlist of Entra object IDs. Never trust a name supplied by the browser.
async function handleEdit(context, req, connectionString) {
    const respond = (status, body) => { context.res = {status, body: JSON.stringify(body)}; };
    const actor = requireOperations(context, req);
    if (!actor) return;
    const b = req.body || {};
    const text = (v, max) => typeof v === 'string' && v.trim().length <= max;
    if (!req.params.grNumber || !text(b.supplier,200) || !b.supplier.trim() || !text(b.site,100) || !b.site.trim() ||
        !/^450\d{7}$/.test(b.po || '') || !text(b.reference,100) || !text(b.connote,100) || !text(b.notes,10000) ||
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
        const staff = (await tx.request().input('name',sql.NVarChar,actor.name).query('SELECT id,display_name FROM Staff WHERE display_name=@name AND is_active=1')).recordset[0];
        if (!staff) { await tx.rollback(); return respond(403,{code:'FREIGHT_STAFF_MAPPING_REQUIRED',error:'Your Microsoft display name must match an active freight staff record. Contact ELX IT to configure your staff mapping.'}); }
        const before = (await tx.request().input('id',sql.BigInt,old.id).query('SELECT id,item_type AS type,quantity AS qty,weight_kg AS weight,length_cm AS length,width_cm AS width,height_cm AS height FROM FreightItems WHERE receipt_id=@id ORDER BY id')).recordset;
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
            FROM FreightReceipts r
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
async function handleTransition(context, req, connectionString) {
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
        if (!body.receivedBy) {
            context.res = {
                status: 400,
                body: JSON.stringify({ error: 'Missing receivedBy (staff name)' })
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

            const staffResult = await transaction.request()
                .input('displayName', sql.NVarChar, body.receivedBy)
                .query(`SELECT id FROM Staff WHERE display_name = @displayName`);
            if (staffResult.recordset.length === 0) {
                throw new Error(`Staff member "${body.receivedBy}" not found`);
            }
            const userId = staffResult.recordset[0].id;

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
                .input('displayName', sql.NVarChar, body.receivedBy)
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
async function handlePost(context, req, connectionString) {
    const body = req.body || {};
    const required = ['supplier', 'site', 'po', 'receivedBy'];
    const missing = required.filter(f => !body[f]);
    if (missing.length) {
        context.res = {
            status: 400,
            body: JSON.stringify({ error: `Missing required fields: ${missing.join(', ')}` })
        };
        return;
    }

    const po = String(body.po || '').trim();
    if (!/^450\d{7}$/.test(po)) {
        context.res = {
            status: 400,
            body: JSON.stringify({ error: 'PO Number must be exactly 10 digits and start with 450' })
        };
        return;
    }

    if (!Array.isArray(body.items) || body.items.length === 0) {
        context.res = {
            status: 400,
            body: JSON.stringify({ error: 'At least one freight item is required' })
        };
        return;
    }

    try {
        const pool = await sql.connect(connectionString);
        const transaction = new sql.Transaction(pool);
        await transaction.begin();

        try {
            const grDate = new Date().toISOString().slice(0, 10).replace(/-/g, '');

            // Atomic per-day sequence.
            // - First GR of the day: seed the row from the max existing suffix (handles any pre-existing data).
            // - Subsequent GRs: lock the row, bump the counter, return the new value.
            // - Concurrent requests serialise on the row lock — no duplicates possible.
            const seqResult = await transaction.request()
                .input('grDate', sql.Char(8), grDate)
                .query(`
                    IF NOT EXISTS (
                        SELECT 1 FROM dbo.GrNumberSequence WITH (UPDLOCK, HOLDLOCK)
                        WHERE seq_date = @grDate
                    )
                    BEGIN
                        DECLARE @seed INT = ISNULL(
                            (SELECT MAX(CAST(RIGHT(gr_number, 5) AS INT))
                             FROM dbo.FreightReceipts
                             WHERE gr_number LIKE 'ELX-GR-' + @grDate + '-%'),
                            0
                        );
                        INSERT INTO dbo.GrNumberSequence (seq_date, next_seq)
                        VALUES (@grDate, @seed);
                    END

                    UPDATE dbo.GrNumberSequence
                    SET next_seq = next_seq + 1
                    OUTPUT INSERTED.next_seq AS nextSeq
                    WHERE seq_date = @grDate;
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

            const staffResult = await transaction.request()
                .input('displayName', sql.NVarChar, body.receivedBy)
                .query(`SELECT id FROM Staff WHERE display_name = @displayName`);
            if (staffResult.recordset.length === 0) {
                throw new Error(`Staff member "${body.receivedBy}" not found`);
            }
            const userId = staffResult.recordset[0].id;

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
                .input('displayName', sql.NVarChar, body.receivedBy)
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
                .input('displayName', sql.NVarChar, body.receivedBy)
                .input('performedAt', sql.DateTime2, now)
                .input('note', sql.NVarChar, 'Supplier freight received at Perth Warehouse')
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
                    receivedBy: body.receivedBy,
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
