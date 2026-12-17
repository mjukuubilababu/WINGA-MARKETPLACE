module.exports = Object.freeze({
  id: "2026121701_enterprise_organizations_v2",
  statements: Object.freeze([
    `CREATE TABLE IF NOT EXISTS organizations (
       id TEXT PRIMARY KEY,
       legal_name TEXT NOT NULL,
       display_name TEXT NOT NULL,
       organization_type TEXT NOT NULL DEFAULT 'COMPANY'
         CHECK (organization_type IN ('COMPANY','INSTITUTION','NONPROFIT','GOVERNMENT','OTHER')),
       country_code CHAR(2) NOT NULL DEFAULT 'TZ',
       registration_number TEXT NOT NULL DEFAULT '',
       business_email TEXT NOT NULL DEFAULT '',
       business_phone TEXT NOT NULL DEFAULT '',
       website_url TEXT NOT NULL DEFAULT '',
       status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','SUSPENDED','CLOSED')),
       verification_status TEXT NOT NULL DEFAULT 'UNVERIFIED'
         CHECK (verification_status IN ('UNVERIFIED','PENDING','VERIFIED','REJECTED')),
       created_by TEXT NOT NULL REFERENCES users(username) ON DELETE RESTRICT,
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       row_version BIGINT NOT NULL DEFAULT 1,
       CHECK (length(trim(legal_name)) BETWEEN 2 AND 160),
       CHECK (length(trim(display_name)) BETWEEN 2 AND 120),
       CHECK (country_code ~ '^[A-Z]{2}$')
     );`,
    `CREATE INDEX IF NOT EXISTS idx_organizations_creator ON organizations(created_by,created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_organizations_status_verification ON organizations(status,verification_status,created_at DESC);`,
    `CREATE TABLE IF NOT EXISTS organization_members (
       organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
       username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
       role TEXT NOT NULL CHECK (role IN ('OWNER','ADMIN','AD_MANAGER','ANALYST','BILLING_MANAGER')),
       membership_status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (membership_status IN ('INVITED','ACTIVE','REVOKED')),
       invited_by TEXT REFERENCES users(username) ON DELETE SET NULL,
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       row_version BIGINT NOT NULL DEFAULT 1,
       PRIMARY KEY (organization_id,username)
     );`,
    `CREATE INDEX IF NOT EXISTS idx_organization_members_user ON organization_members(username,membership_status,created_at DESC);`,
    `CREATE INDEX IF NOT EXISTS idx_organization_members_org_role ON organization_members(organization_id,role,membership_status);`,
    `CREATE TABLE IF NOT EXISTS organization_verifications (
       id TEXT PRIMARY KEY,
       organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
       submitted_by TEXT NOT NULL REFERENCES users(username) ON DELETE RESTRICT,
       document_type TEXT NOT NULL CHECK (document_type IN ('BUSINESS_REGISTRATION','TAX_CERTIFICATE','INSTITUTION_LETTER','OTHER')),
       private_document_key TEXT NOT NULL,
       document_sha256 CHAR(64) NOT NULL,
       status TEXT NOT NULL DEFAULT 'PENDING' CHECK (status IN ('PENDING','APPROVED','REJECTED')),
       reviewer_username TEXT REFERENCES users(username) ON DELETE SET NULL,
       review_reason_code TEXT NOT NULL DEFAULT '',
       submitted_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       reviewed_at TIMESTAMPTZ,
       CHECK (document_sha256 ~ '^[a-f0-9]{64}$')
     );`,
    `CREATE INDEX IF NOT EXISTS idx_org_verifications_review_queue ON organization_verifications(status,submitted_at ASC);`,
    `CREATE INDEX IF NOT EXISTS idx_org_verifications_org_history ON organization_verifications(organization_id,submitted_at DESC);`,
    `CREATE TABLE IF NOT EXISTS organization_brands (
       id TEXT PRIMARY KEY,
       organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
       name TEXT NOT NULL,
       website_url TEXT NOT NULL DEFAULT '',
       status TEXT NOT NULL DEFAULT 'ACTIVE' CHECK (status IN ('ACTIVE','ARCHIVED')),
       created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
       UNIQUE (organization_id,name)
     );`,
    `CREATE INDEX IF NOT EXISTS idx_organization_brands_org ON organization_brands(organization_id,status,name);`
  ])
});
