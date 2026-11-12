-- Fingerprint scanners. Punches from a scanner become check-ins and
-- check-outs in attendance, exactly like a desk scan.

ALTER TABLE attendance DROP CONSTRAINT IF EXISTS attendance_method_check;
ALTER TABLE attendance ADD CONSTRAINT attendance_method_check
  CHECK (method IN ('front_desk', 'qr', 'member_id', 'app', 'access_control', 'biometric'));
ALTER TABLE attendance ADD COLUMN device_id uuid;
ALTER TABLE attendance ADD COLUMN checkout_method text;

-- The user number the member is enrolled under on the branch's scanner(s).
ALTER TABLE members ADD COLUMN biometric_id text;
CREATE UNIQUE INDEX members_branch_biometric_uq ON members (branch_id, biometric_id) WHERE biometric_id IS NOT NULL;

CREATE TABLE biometric_devices (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  branch_id       uuid NOT NULL REFERENCES branches(id),
  name            text NOT NULL,
  -- push: the scanner sends punches itself (ZKTeco / eSSL "ADMS" cloud server setting).
  -- bridge: a small program on the gym PC forwards punches with an API key.
  connection      text NOT NULL DEFAULT 'push' CHECK (connection IN ('push', 'bridge')),
  serial_number   text,
  api_key_hash    text,
  -- toggle: first punch of a visit is entry, the next is exit.
  -- device_status: use the in/out key the member pressed on the scanner.
  punch_mode      text NOT NULL DEFAULT 'toggle' CHECK (punch_mode IN ('toggle', 'device_status')),
  is_active       boolean NOT NULL DEFAULT true,
  att_stamp       bigint NOT NULL DEFAULT 0,
  last_seen_at    timestamptz,
  last_punch_at   timestamptz,
  last_ip         text,
  created_at      timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX biometric_devices_serial_uq ON biometric_devices (upper(serial_number)) WHERE serial_number IS NOT NULL;
ALTER TABLE attendance ADD CONSTRAINT attendance_device_fk FOREIGN KEY (device_id) REFERENCES biometric_devices(id);

-- Every punch exactly as the scanner sent it, and what we did with it.
CREATE TABLE biometric_punches (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  organization_id uuid NOT NULL REFERENCES organizations(id),
  device_id       uuid NOT NULL REFERENCES biometric_devices(id),
  branch_id       uuid NOT NULL REFERENCES branches(id),
  user_pin        text NOT NULL,
  punched_at      timestamptz NOT NULL,
  device_status   int,
  verify_mode     int,
  member_id       uuid REFERENCES members(id) ON DELETE SET NULL,
  attendance_id   uuid REFERENCES attendance(id) ON DELETE SET NULL,
  result          text NOT NULL CHECK (result IN ('check_in', 'check_out', 'duplicate', 'denied', 'unknown_user')),
  created_at      timestamptz NOT NULL DEFAULT now(),
  -- Scanners resend after a network blip; the same punch is stored once.
  UNIQUE (device_id, user_pin, punched_at)
);
CREATE INDEX biometric_punches_unknown_idx ON biometric_punches (branch_id, user_pin) WHERE result = 'unknown_user';
CREATE INDEX biometric_punches_device_idx ON biometric_punches (device_id, punched_at DESC);
