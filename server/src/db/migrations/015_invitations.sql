-- Invitations by WhatsApp and email (Nov 2026): WhatsApp template messages sent straight to Meta's Cloud API, email
-- through Amazon SES, delivery reports from both, and a personal pass to the gym for each person invited.

-- Templates approved in Meta's WhatsApp Manager, synced so a campaign can pick one (a business-initiated WhatsApp
-- message must be an approved template).
CREATE TABLE whatsapp_templates (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  name            text NOT NULL,
  language        text NOT NULL,
  category        text NOT NULL,
  status          text NOT NULL,
  components      jsonb NOT NULL,
  synced_at       timestamptz NOT NULL DEFAULT now(),
  UNIQUE (organization_id, name, language)
);

-- A campaign can be an invitation: a WhatsApp template with its variables mapped, a designed email, and a pass.
ALTER TABLE campaigns DROP CONSTRAINT IF EXISTS campaigns_type_check;
ALTER TABLE campaigns ADD CONSTRAINT campaigns_type_check
  CHECK (type IN ('membership_promotion', 'renewal', 'referral', 'festival_offer', 'birthday', 'reactivation', 'lead', 'invitation'));
ALTER TABLE campaigns
  -- {name, language, body: [placeholder, …] for {{1}}…, headerImage?: url}
  ADD COLUMN whatsapp_template jsonb,
  ADD COLUMN email_layout text NOT NULL DEFAULT 'plain' CHECK (email_layout IN ('plain', 'invitation')),
  -- the designed email's details: {headline, imageUrl, address, hours, mapUrl}
  ADD COLUMN invite jsonb,
  ADD COLUMN issue_passes boolean NOT NULL DEFAULT false,
  ADD COLUMN pass_valid_days int NOT NULL DEFAULT 30 CHECK (pass_valid_days BETWEEN 1 AND 90);

-- What the provider needs beyond the text (the template and its values, the email's HTML), and what it reported back.
ALTER TABLE communication_logs
  ADD COLUMN payload jsonb,
  ADD COLUMN delivered_at timestamptz,
  ADD COLUMN read_at timestamptz,
  ADD COLUMN clicked_at timestamptz;
CREATE INDEX communication_logs_external_idx ON communication_logs (external_id) WHERE external_id IS NOT NULL;

-- Addresses that bounced or complained are never emailed again (an unsubscribe is the member's or lead's own
-- marketing_opt_out instead).
CREATE TABLE email_suppressions (
  organization_id uuid NOT NULL REFERENCES organizations(id),
  email           text NOT NULL,
  reason          text NOT NULL CHECK (reason IN ('bounce', 'complaint')),
  detail          text,
  created_at      timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (organization_id, email)
);

-- Invitation passes: the free day pass, issued by a campaign to someone already on the books (a member of another
-- branch, or a former member) instead of claimed in the app. Someone with no phone can still be invited by email.
ALTER TABLE day_passes
  ADD COLUMN source text NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'invitation')),
  ADD COLUMN campaign_id uuid REFERENCES campaigns(id) ON DELETE SET NULL,
  ADD COLUMN member_id uuid REFERENCES members(id) ON DELETE SET NULL,
  ALTER COLUMN phone DROP NOT NULL;
CREATE UNIQUE INDEX day_passes_invited_member_idx ON day_passes (member_id) WHERE source = 'invitation';
ALTER TABLE campaign_recipients ADD COLUMN pass_id uuid REFERENCES day_passes(id) ON DELETE SET NULL;
