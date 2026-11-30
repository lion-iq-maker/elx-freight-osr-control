-- Run once using authorised SQL administrator before deploying application.
SET XACT_ABORT ON;
BEGIN TRANSACTION;
IF COL_LENGTH('dbo.Staff','entra_object_id') IS NULL
    ALTER TABLE dbo.Staff ADD entra_object_id uniqueidentifier NULL;
EXEC(N'IF NOT EXISTS (SELECT 1 FROM sys.indexes WHERE object_id=OBJECT_ID(''dbo.Staff'') AND name=''UX_Staff_EntraObjectId'')
    CREATE UNIQUE INDEX UX_Staff_EntraObjectId ON dbo.Staff(entra_object_id) WHERE entra_object_id IS NOT NULL;');
COMMIT TRANSACTION;
-- Existing records are intentionally NOT matched by display name.
-- IT may explicitly link a verified legacy staff ID to its verified Entra object ID
-- before that user's first login. Do not overwrite an existing mapping.
