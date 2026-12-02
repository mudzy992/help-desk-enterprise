-- W3.19 (BA-clog-03): the recorder now refuses a row with a blank reason or
-- without a subject, and this constraint says the same thing at the storage
-- layer, so a writer that bypasses the recorder cannot store one either.
--
-- NOT VALID on purpose: rows written before this package are left exactly as they
-- are (the API accepted arbitrary reasons), while every new or updated row is
-- checked. `action`/`resource` live inside the JSON diff, which is a shape check
-- the recorder does in TypeScript, not something SQL can express here.
ALTER TABLE "ChangeLog"
    ADD CONSTRAINT "ChangeLog_reason_not_blank" CHECK (btrim("reason") <> '') NOT VALID,
    ADD CONSTRAINT "ChangeLog_reason_length" CHECK (char_length("reason") <= 512) NOT VALID,
    ADD CONSTRAINT "ChangeLog_entity_type_not_blank" CHECK (btrim("entityType") <> '') NOT VALID,
    ADD CONSTRAINT "ChangeLog_entity_id_not_blank" CHECK (btrim("entityId") <> '') NOT VALID;
