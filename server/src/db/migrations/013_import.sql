-- Members brought over from a branch's previous software keep the ID it gave them, so staff can
-- find them by it and a second import run skips people already brought over.
ALTER TABLE members ADD COLUMN legacy_id text;
CREATE UNIQUE INDEX members_branch_legacy_uq ON members (branch_id, legacy_id) WHERE legacy_id IS NOT NULL;
