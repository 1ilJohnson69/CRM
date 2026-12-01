-- Sign in with Apple and Google for the LYFT GO app (Dec 2026). A person's app account (a guest, or a member of an
-- app branch) can have several ways in: their phone number (users.phone) and any Apple IDs and Google accounts they
-- add. A member's account finds its membership by phone, by a verified email that matches the desk's record, or by a
-- code the front desk types on the member's page.

CREATE TABLE app_identities (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  user_id         uuid NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider        text NOT NULL CHECK (provider IN ('apple', 'google')),
  -- the provider's own stable id for the person (the token's "sub")
  subject         text NOT NULL,
  email           text,
  email_verified  boolean NOT NULL DEFAULT false,
  -- Apple only: the refresh token (sealed with the server's key) that lets the CRM revoke the sign-in when the
  -- account is deleted, as Apple requires
  apple_refresh   text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  last_used_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, provider, subject)
);
CREATE INDEX app_identities_user_idx ON app_identities (user_id);
CREATE INDEX app_identities_email_idx ON app_identities (organization_id, lower(email)) WHERE email IS NOT NULL;

-- "Link my membership" at the front desk: the app shows a 6-digit code for 10 minutes and staff type it on the
-- member's page. The app keeps a claim token and picks up the member's session once the desk has linked it.
CREATE TABLE app_link_codes (
  user_id         uuid PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  organization_id uuid NOT NULL REFERENCES organizations(id),
  code_hash       text NOT NULL,
  claim_hash      text NOT NULL UNIQUE,
  expires_at      timestamptz NOT NULL,
  member_user_id  uuid REFERENCES users(id) ON DELETE CASCADE,
  linked_at       timestamptz,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX app_link_codes_code_idx ON app_link_codes (organization_id, code_hash);
