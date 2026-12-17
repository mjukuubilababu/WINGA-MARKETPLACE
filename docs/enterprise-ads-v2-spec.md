# Winga Enterprise Ads V2 — Engineering Specification

Status: Proposed design for engineering review. This document does not claim that Enterprise Ads V2 is implemented or production-ready.

## 1. Objective

Extend the existing Ads V1 infrastructure so verified companies and brands can create Sponsored Ads without creating seller products or Seller Accounts. Preserve seller advertising behavior and reuse the existing campaign lifecycle, placements, moderation, payment references, event tracking, and reporting wherever safe.

Core principle: extend Ads V1 additively; do not replace it.

## 2. Verified Ads V1 baseline

The inspected code includes:
- `backend/ads-api.js`: authenticated seller account, quote, campaign, payment, report and admin review routes.
- `backend/ads-store.js`: seller-owned ad account and product-dependent campaign creation.
- `backend/ads-domain.js`: placements, quote calculation, lifecycle transitions and destination validation.
- `backend/migrations/ads-v1.js`: ad accounts, placements, creatives, campaigns, bookings, payment references, reviews, events and metrics.
- `tests/ads-v1.test.js`: domain, migration, frontend tracking and sponsored search regression assertions.

Current V1 constraints:
- `ad_accounts.owner_username` is the ownership key and is unique.
- Campaign creation loads a product and requires that product to belong to the account owner and be approved.
- The creative schema already allows nullable `product_id`.
- Creative destination types already include PRODUCT, PROFILE, WINGA_PAGE and EXTERNAL_URL.
- Existing placements include HOME_FEED_SPONSORED and SEARCH_SPONSORED.

These are source-level findings, not a production acceptance statement.

## 3. Product and authorization model

### Organization
A legal/business entity that can own one or more advertising accounts and brands.

### Organization membership roles
- OWNER: full organization control.
- ADMIN: manage members, settings and campaigns.
- AD_MANAGER: create and manage campaigns.
- ANALYST: read campaign reports.
- BILLING_MANAGER: manage billing and payment records.

All authorization must be enforced server-side on every request. Hiding UI controls is not authorization.

### Advertiser account types
Retain seller advertising accounts. Add an explicit advertiser type, such as SELLER and ORGANIZATION, and an optional organization relationship. Preserve a stable accountable creator/owner for audit and migration compatibility.

A user may belong to multiple organizations. Do not use username as the sole organization identity.

## 4. Additive database migration proposal

Create a new migration after Ads V1. Do not edit or rewrite the historical V1 migration.

### New tables

`organizations`
- id TEXT PRIMARY KEY
- legal_name TEXT NOT NULL
- display_name TEXT NOT NULL
- country_code TEXT NOT NULL
- website TEXT NOT NULL DEFAULT ''
- status TEXT NOT NULL (PENDING, ACTIVE, SUSPENDED, REJECTED)
- created_by TEXT NOT NULL REFERENCES users(username)
- created_at, updated_at TIMESTAMPTZ

`organization_members`
- organization_id TEXT REFERENCES organizations(id)
- username TEXT REFERENCES users(username)
- role TEXT NOT NULL (OWNER, ADMIN, AD_MANAGER, ANALYST, BILLING_MANAGER)
- status TEXT NOT NULL (INVITED, ACTIVE, SUSPENDED)
- created_at, updated_at TIMESTAMPTZ
- unique (organization_id, username)

`organization_verifications`
- id TEXT PRIMARY KEY
- organization_id TEXT REFERENCES organizations(id)
- status TEXT NOT NULL (PENDING, APPROVED, REJECTED, NEEDS_INFORMATION)
- verification_method TEXT NOT NULL
- evidence_reference TEXT NOT NULL DEFAULT ''
- reviewed_by TEXT REFERENCES users(username)
- reviewer_note TEXT NOT NULL DEFAULT ''
- submitted_at, reviewed_at TIMESTAMPTZ

`brands`
- id TEXT PRIMARY KEY
- organization_id TEXT REFERENCES organizations(id)
- name TEXT NOT NULL
- status TEXT NOT NULL (ACTIVE, ARCHIVED)
- created_at, updated_at TIMESTAMPTZ

### Existing tables
- `ad_accounts`: add advertiser_type and nullable organization_id. Preserve existing seller ownership semantics. Review the existing unique(owner_username) constraint before changing it; use explicit partial/organization indexes so existing seller accounts remain unique while one user can manage multiple organizations.
- `ad_creatives`: product_id is already nullable in V1. Keep it nullable and validate the creative/destination combination in the domain and store layers.
- `ad_campaigns`: keep the existing campaign lifecycle and placement model. Add organization/brand attribution only if it cannot be derived safely through ad_account_id.
- Keep reviews, events, metrics and payment references append/audit oriented.

Migration must be additive, idempotent where the migration framework requires it, and tested against a database containing existing V1 seller records.

## 5. API contract proposal

Organization:
- POST /api/organizations
- GET /api/organizations
- GET /api/organizations/:organizationId
- POST /api/organizations/:organizationId/members
- PATCH /api/organizations/:organizationId/members/:username
- POST /api/organizations/:organizationId/verification

Organization advertising:
- POST /api/organizations/:organizationId/ad-accounts
- GET /api/organizations/:organizationId/ad-accounts
- POST /api/ads/enterprise/campaigns
- GET /api/organizations/:organizationId/campaigns

All routes require authentication. Organization routes require membership and role checks. Campaign creation requires an active organization, approved verification, an active organization-owned ad account, and a role that grants campaign creation.

### Enterprise campaign request example

```json
{
  "organizationId": "org_123",
  "adAccountId": "adacct_456",
  "placementCode": "HOME_FEED_SPONSORED",
  "durationDays": 7,
  "creative": {
    "mediaType": "IMAGE",
    "mediaUrl": "https://cdn.example.com/campaign.jpg",
    "headline": "Discover our new service",
    "description": "Learn more about the service.",
    "ctaType": "LEARN_MORE"
  },
  "destination": {
    "type": "EXTERNAL_URL",
    "value": "https://company.example"
  },
  "targeting": {
    "country": "TZ",
    "region": "Dar es Salaam"
  }
}
```

The client must never set the authoritative price, payment status, review status or campaign status. The server obtains price and dates from the existing quote logic and validates all creative and destination fields.

## 6. Campaign eligibility and lifecycle

Reuse the existing V1 lifecycle:
DRAFT -> PENDING_PAYMENT -> PENDING_REVIEW -> APPROVED -> SCHEDULED or ACTIVE.

Rejected, cancelled, paused and expired transitions must follow the existing state machine. Only campaigns that are paid, approved, within their schedule, attached to an active account, and attached to an eligible advertiser may be served.

A material creative edit after approval must trigger a new moderation decision before serving resumes.

## 7. Security and privacy invariants

1. A member cannot access another organization's account or campaign by changing an ID.
2. Every organization action checks membership status and role on the server.
3. Only approved organizations can submit campaigns for serving.
4. Payment confirmation must come from a trusted provider callback or a controlled reconciliation process; a user-submitted transaction reference alone is not proof of payment.
5. A campaign cannot serve while unpaid, pending review, rejected, paused, expired, or attached to a suspended account/organization.
6. Validate destination schemes and prevent unsafe URL schemes, redirects and abusive destinations.
7. Validate uploaded media type, size, storage ownership and moderation status.
8. Apply campaign budgets and enforce spend limits server-side before any chargeable delivery model is introduced.
9. Keep Sponsored labels visible and distinguish paid placements from organic ranking.
10. Do not expose buyer identities, personal search histories, private messages or individual demand records to advertisers. Use privacy-protected aggregates only.
11. Record membership, billing, moderation and campaign changes in auditable records.
12. Rate-limit account, campaign, invite and verification endpoints.

## 8. Acceptance and regression tests

- Existing seller account creation and seller product campaign flow continue to pass unchanged.
- Existing seller campaigns remain readable after migration.
- A verified organization with AD_MANAGER or ADMIN can create a product-independent campaign.
- An unverified or suspended organization cannot create or serve campaigns.
- A user who is not a member cannot read or modify the organization's resources.
- ANALYST cannot create, edit, pause or pay for campaigns.
- BILLING_MANAGER cannot change creatives or approve moderation.
- An external URL campaign can be created without a product_id.
- Invalid schemes such as javascript: are rejected.
- Client-supplied price/status values are ignored or rejected.
- An unpaid, unapproved, paused or expired campaign is never eligible for serving.
- A creative edit invalidates prior approval as defined by policy.
- Sponsored placements do not replace or silently reorder organic results.
- Frequency caps, placement capacity and budget limits are enforced under concurrent requests.
- Payment webhook/reconciliation handling is idempotent and verifies amount, currency, provider and campaign.
- No advertiser endpoint returns user-level search histories or personal demand identities.

## 9. Implementation sequence

Phase 1: Add organization schema, membership authorization and verification workflow.
Phase 2: Add organization-owned ad accounts while preserving seller accounts.
Phase 3: Add product-independent creative/campaign creation using the shared V1 engine.
Phase 4: Add billing verification, budget enforcement and audit controls.
Phase 5: Add privacy-safe aggregate reporting and demand-informed targeting.
Phase 6: Roll out behind feature flags to a small internal cohort; monitor errors, serving eligibility and seller regressions before wider release.

## 10. Phase 1 implementation status (2026-12-17)

Implemented on the feature branch:
- Additive PostgreSQL tables for organizations, memberships, verification submissions and organization brands.
- Store wiring into the existing PostgreSQL store.
- Authenticated organization create/list/detail API routes.
- Organization member invitation, invitee acceptance and membership revocation/activation routes.
- Platform-admin-only verification review queue and approve/reject store/API operations.
- Focused unit tests and an npm test command.

Not yet implemented:
- Private document upload and object metadata verification. Therefore verification submission is deliberately not exposed as a public API route yet; callers must not be allowed to invent a private object key or claim a document hash.
- End-to-end PostgreSQL migration tests and runtime test execution.
- Enterprise-owned ad accounts and product-independent campaigns (Phases 2 and 3).
- Production deployment or rollout.

The feature branch is not production-ready. Merge remains gated on CI, PostgreSQL migration tests, security review and completion of the private document upload flow.

## 11. Release gates

Do not call Enterprise Ads production-ready until:
- migration has been tested on a copy of existing data;
- all V1 and V2 tests pass;
- authorization and cross-organization isolation tests pass;
- payment confirmation is verified end-to-end;
- moderation and ad serving eligibility are tested end-to-end;
- rollback/disable procedure is documented;
- privacy review and operational monitoring are complete.

## 12. Explicit non-goals for the first release

- Real-time bidding or auction infrastructure.
- Complex lookalike audiences.
- Individual-level search-history targeting.
- Automated ad optimization based on sensitive personal data.
- Multiple billing currencies before Tanzania billing is reliable.

This is an implementation specification only. It does not assert that these features have been implemented, deployed, or validated in production.
