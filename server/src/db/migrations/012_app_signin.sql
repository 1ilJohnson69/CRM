-- LYFT GO app sign-in by phone code, for members of app branches and for everyone else.
--
-- Anyone can sign in to the app with a code sent to their phone. A member of an app branch (LYFT)
-- signs in as themselves once they've confirmed the desk's record ("We found you"). Everyone else,
-- including members of branches without the app (Marripalem, Simhachalam), signs in as a guest:
-- a user of kind 'guest' with no member record, who sees the app as a new visitor would.

-- Guests ---------------------------------------------------------------------------------------
ALTER TABLE users DROP CONSTRAINT users_kind_check;
ALTER TABLE users ADD CONSTRAINT users_kind_check CHECK (kind IN ('staff', 'member', 'guest'));
ALTER TABLE users DROP CONSTRAINT users_check;
ALTER TABLE users ADD CONSTRAINT users_check CHECK (kind <> 'staff' OR role_id IS NOT NULL);
-- A guest shares a phone number with a member of another branch, so the guest's phone is unique
-- among guests only.
DROP INDEX users_org_phone_uq;
CREATE UNIQUE INDEX users_org_phone_uq ON users (organization_id, phone) WHERE phone IS NOT NULL AND kind <> 'guest';
CREATE UNIQUE INDEX users_org_guest_phone_uq ON users (organization_id, phone) WHERE kind = 'guest';

-- What a person has told the app, for members and guests alike ----------------------------------
CREATE TABLE app_profiles (
  user_id            uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  organization_id    uuid NOT NULL REFERENCES organizations(id),
  consent_version    text,
  consent_offers     boolean,
  consented_at       timestamptz,
  -- name, birthday, occupation, goal, time, heightCm, weightKg (the app's "About you")
  about              jsonb,
  -- A member of an app branch confirmed the desk's record on this date.
  linked_at          timestamptz,
  -- "Not me": the desk's record with this phone isn't this person; don't offer it again.
  declined_member_id uuid REFERENCES members(id) ON DELETE SET NULL,
  -- The enquiry a guest's answers created in the pipeline.
  lead_id            uuid REFERENCES leads(id) ON DELETE SET NULL,
  -- A guest who later turned out to be a member is folded into the member.
  merged_into        uuid REFERENCES users(id) ON DELETE SET NULL,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- Sign-in codes: one live code per phone, 10 minutes, 3 tries, then a 10-minute lock --------------
CREATE TABLE app_sign_in_codes (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  phone           text NOT NULL,
  code_hash       text,
  expires_at      timestamptz,
  tries_left      int NOT NULL DEFAULT 3,
  locked_until    timestamptz,
  -- When each recent code was sent: at most 3 in 10 minutes, one every 30 seconds.
  sent_at         timestamptz[] NOT NULL DEFAULT '{}',
  PRIMARY KEY (organization_id, phone)
);

-- The free day pass: one visit, valid 7 days, one per phone number ever ---------------------------
CREATE TABLE day_passes (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  branch_id       uuid NOT NULL REFERENCES branches(id),
  code            text NOT NULL,
  phone           text NOT NULL,
  user_id         uuid REFERENCES users(id) ON DELETE SET NULL,
  lead_id         uuid REFERENCES leads(id) ON DELETE SET NULL,
  claimed_on      date NOT NULL,
  valid_until     date NOT NULL,
  used_at         timestamptz,
  used_by         uuid REFERENCES users(id),
  created_at      timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, code),
  UNIQUE (organization_id, phone),
  CHECK (valid_until >= claimed_on)
);
CREATE INDEX day_passes_branch_idx ON day_passes (branch_id, claimed_on DESC);

-- Where app enquiries come from in the pipeline.
INSERT INTO lead_sources (organization_id, name, sort)
SELECT o.id, 'LYFT GO app', 0 FROM organizations o
 WHERE NOT EXISTS (SELECT 1 FROM lead_sources s WHERE s.organization_id = o.id AND s.name = 'LYFT GO app');
