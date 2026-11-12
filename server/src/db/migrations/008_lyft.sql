-- LYFT GO: member app limited to app-enabled branches, café & salon member
-- savings (replacing the product shop and inventory), and owner announcements.

-- Branches -------------------------------------------------------------------
-- Only members whose home branch is app-enabled can sign in to the member app.
ALTER TABLE branches ADD COLUMN app_enabled boolean NOT NULL DEFAULT false;

-- Café & salon ---------------------------------------------------------------
-- An outlet is a partner counter (the café, the salon) where members show
-- their pass and get a percentage off. The outlet keeps billing however it
-- does today; we record who the member is, the bill and the discount.
CREATE TABLE outlets (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  branch_id       uuid NOT NULL REFERENCES branches(id),
  name            text NOT NULL,
  kind            text NOT NULL CHECK (kind IN ('cafe', 'salon', 'other')),
  discount_pct    numeric(5,2) NOT NULL DEFAULT 20 CHECK (discount_pct >= 0 AND discount_pct <= 100),
  is_active       boolean NOT NULL DEFAULT true,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now()
);

-- One row per member bill. The discount is worked out by the server and is
-- capped so a member's total savings on one membership never exceed what they
-- paid for that membership. Bills are never edited; a mistake is voided with a
-- reason and stops counting towards the cap.
CREATE TABLE outlet_bills (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  outlet_id       uuid NOT NULL REFERENCES outlets(id),
  branch_id       uuid NOT NULL REFERENCES branches(id),
  member_id       uuid NOT NULL REFERENCES members(id),
  membership_id   uuid NOT NULL REFERENCES memberships(id),
  bill_number     text NOT NULL,
  reference       text,
  gross           numeric(12,2) NOT NULL CHECK (gross > 0),
  discount_pct    numeric(5,2) NOT NULL,
  discount        numeric(12,2) NOT NULL CHECK (discount >= 0),
  net             numeric(12,2) NOT NULL CHECK (net >= 0),
  capped          boolean NOT NULL DEFAULT false,
  status          text NOT NULL DEFAULT 'recorded' CHECK (status IN ('recorded', 'void')),
  void_reason     text,
  voided_by       uuid REFERENCES users(id),
  voided_at       timestamptz,
  recorded_by     uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, bill_number),
  CHECK (net = gross - discount)
);
CREATE INDEX outlet_bills_membership_idx ON outlet_bills (membership_id) WHERE status = 'recorded';
CREATE INDEX outlet_bills_org_created_idx ON outlet_bills (organization_id, created_at DESC);
CREATE INDEX outlet_bills_member_idx ON outlet_bills (member_id, created_at DESC);

-- Announcements --------------------------------------------------------------
-- Owner-to-member broadcasts. Each send also writes one member notification
-- per recipient, which is what the app's inbox reads.
CREATE TABLE announcements (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  branch_id       uuid REFERENCES branches(id),
  title           text NOT NULL,
  body            text NOT NULL,
  urgency         text NOT NULL DEFAULT 'normal' CHECK (urgency IN ('normal', 'urgent')),
  audience        text NOT NULL DEFAULT 'active' CHECK (audience IN ('active', 'all')),
  recipients      int NOT NULL DEFAULT 0,
  sent_by         uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX announcements_org_idx ON announcements (organization_id, created_at DESC);
