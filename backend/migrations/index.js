const MIGRATION_LOCK_NAME = "winga_schema_migrations_v1";

const MIGRATIONS = Object.freeze([
  require("./legacy-public-media-cutover"),
  require("./message-replay"),
  require("./message-replay-resync"),
  require("./message-dispatch-outbox"),
  require("./message-conversation-sequence"),
  require("./message-device-receipts"),
  require("./message-web-push"),
  require("./message-delivery-default"),
  require("./message-idempotency"),
  require("./message-pages"),
  require("./inventory-order-items"),
  Object.freeze({
    id: "2026091502_public_content_visibility",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS public_content_visibility (
         content_type TEXT NOT NULL CHECK (content_type IN ('product', 'review')),
         content_id TEXT NOT NULL,
         owner_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         visibility TEXT NOT NULL DEFAULT 'public' CHECK (visibility IN ('public', 'followers', 'private')),
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         row_version BIGINT NOT NULL DEFAULT 1,
         PRIMARY KEY (content_type, content_id)
       );`,
      `CREATE INDEX IF NOT EXISTS idx_public_content_visibility_owner
       ON public_content_visibility (owner_username, content_type, updated_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_public_content_visibility_access
       ON public_content_visibility (content_type, visibility, content_id);`
    ])
  }),
  Object.freeze({
    id: "2026091503_public_collections",
    statements: Object.freeze([
      `ALTER TABLE public_content_visibility
       DROP CONSTRAINT IF EXISTS public_content_visibility_content_type_check;`,
      `ALTER TABLE public_content_visibility
       ADD CONSTRAINT public_content_visibility_content_type_check
       CHECK (content_type IN ('product', 'review', 'collection')) NOT VALID;`,
      `ALTER TABLE public_content_visibility
       VALIDATE CONSTRAINT public_content_visibility_content_type_check;`,
      `CREATE TABLE IF NOT EXISTS public_collections (
         id TEXT PRIMARY KEY,
         owner_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         title TEXT NOT NULL,
         description TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'draft' CHECK (status IN ('draft', 'published', 'archived')),
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         published_at TIMESTAMPTZ,
         row_version BIGINT NOT NULL DEFAULT 1
       );`,
      `CREATE INDEX IF NOT EXISTS idx_public_collections_owner_cursor
       ON public_collections (owner_username, created_at DESC, id DESC)
       WHERE status <> 'archived';`,
      `CREATE INDEX IF NOT EXISTS idx_public_collections_published_cursor
       ON public_collections (published_at DESC, id DESC)
       WHERE status = 'published';`,
      `CREATE TABLE IF NOT EXISTS public_collection_items (
         collection_id TEXT NOT NULL REFERENCES public_collections(id) ON DELETE CASCADE,
         product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
         position INTEGER NOT NULL DEFAULT 0 CHECK (position >= 0 AND position <= 1000),
         note TEXT NOT NULL DEFAULT '',
         added_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (collection_id, product_id)
       );`,
      `CREATE INDEX IF NOT EXISTS idx_public_collection_items_order
       ON public_collection_items (collection_id, position ASC, added_at ASC, product_id ASC);`,
      `CREATE INDEX IF NOT EXISTS idx_public_collection_items_product
       ON public_collection_items (product_id, collection_id);`
    ])
  }),
  Object.freeze({
    id: "2026091501_person_public_discovery",
    statements: Object.freeze([
      `CREATE INDEX IF NOT EXISTS idx_users_active_created
       ON users (created_at DESC, username)
       WHERE status = 'active';`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_author_date
       ON reviews (user_id, date DESC, id DESC);`
    ])
  }),
  Object.freeze({
    id: "2026091201_person_social_graph",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS user_follows (
         follower_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         followed_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'removed')),
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (follower_username, followed_username),
         CHECK (follower_username <> followed_username)
       );`,
      `CREATE INDEX IF NOT EXISTS idx_user_follows_following_cursor
       ON user_follows (follower_username, created_at DESC, followed_username DESC)
       WHERE status = 'active';`,
      `CREATE INDEX IF NOT EXISTS idx_user_follows_followers_cursor
       ON user_follows (followed_username, created_at DESC, follower_username DESC)
       WHERE status = 'active';`,
      `CREATE TABLE IF NOT EXISTS user_blocks (
         blocker_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         blocked_username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (blocker_username, blocked_username),
         CHECK (blocker_username <> blocked_username)
       );`,
      `CREATE INDEX IF NOT EXISTS idx_user_blocks_blocked
       ON user_blocks (blocked_username, blocker_username);`
    ])
  }),
  Object.freeze({
    id: "2026091504_user_blocks_cursor",
    statements: Object.freeze([
      `CREATE INDEX IF NOT EXISTS idx_user_blocks_owner_cursor
       ON user_blocks (blocker_username, created_at DESC, blocked_username DESC);`
    ])
  }),
  require("./conversation-event-ledger"),
  require("./conversation-delivery-progress"),
  require("./encrypted-conversation-backups"),
  require("./encrypted-history-pages"),
  require("./conversation-crypto-devices"),
  require("./conversation-activity-preferences"),
  require("./conversation-crypto-session-bindings"),
  require("./conversation-security-mode"),
  require("./conversation-crypto-key-packages"),
  require("./encrypted-conversations"),
  require("./encrypted-conversation-media"),
  require("./encrypted-conversation-replacement"),
  require("./encrypted-replacement-retirements"),
  require("./encrypted-device-delivery"),
  require("./encrypted-device-admissions"),
  require("./encrypted-device-lifecycle"),
  require("./encrypted-native-history"),
  require("./encrypted-shopping-rooms"),
  require("./encrypted-room-sellers"),
  require("./encrypted-room-preferences"),
  require("./encrypted-room-departures"),
  require("./conversation-operation-metrics"),
  require("./conversation-receipt-observation"),
  require("./conversation-experience-metrics"),
  require("./encrypted-message-invariants"),
  Object.freeze({
    id: "2026071901_product_row_version",
    statements: Object.freeze([
      `ALTER TABLE products
       ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `CREATE INDEX IF NOT EXISTS idx_products_updated_version
       ON products (updated_at DESC, row_version DESC);`
    ])
  }),
  Object.freeze({
    id: "2026071902_session_row_version",
    statements: Object.freeze([
      `ALTER TABLE sessions
       ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_expires_at
       ON sessions (expires_at);`,
      `CREATE INDEX IF NOT EXISTS idx_sessions_username_active
       ON sessions (username, expires_at DESC, last_seen_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026071903_user_row_version",
    statements: Object.freeze([
      `ALTER TABLE users
       ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `CREATE INDEX IF NOT EXISTS idx_users_role_status
       ON users (role, status, created_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026071904_commerce_atomicity",
    statements: Object.freeze([
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_recipient_name TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_instructions TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS payment_intent_status TEXT NOT NULL DEFAULT 'submitted';`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS reserve_expires_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_number TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_recipient_name TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS payment_instructions TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `CREATE TABLE IF NOT EXISTS payment_transaction_claims (
         transaction_reference TEXT PRIMARY KEY,
         payment_id TEXT NOT NULL,
         order_id TEXT NOT NULL,
         claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `INSERT INTO payment_transaction_claims (transaction_reference, payment_id, order_id, claimed_at)
       SELECT DISTINCT ON (transaction_reference)
         transaction_reference, id, order_id, COALESCE(created_at, NOW())
       FROM payments
       WHERE transaction_reference <> ''
       ORDER BY transaction_reference, created_at ASC, id ASC
       ON CONFLICT (transaction_reference) DO NOTHING;`,
      `CREATE INDEX IF NOT EXISTS idx_orders_product_state
       ON orders (product_id, status, payment_status, created_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_orders_buyer_product_state
       ON orders (buyer_username, product_id, status, created_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_orders_reservation_expiry
       ON orders (reserve_expires_at)
       WHERE status = 'placed';`,
      `CREATE INDEX IF NOT EXISTS idx_payments_order
       ON payments (order_id, updated_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026071905_messaging_atomicity",
    statements: Object.freeze([
      `ALTER TABLE messages ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `ALTER TABLE notifications ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS shared_phone_viewer_ids JSONB NOT NULL DEFAULT '[]'::jsonb;`,
      `CREATE INDEX IF NOT EXISTS idx_messages_participants_time
       ON messages (sender_id, receiver_id, created_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_messages_receiver_unread
       ON messages (receiver_id, sender_id, created_at DESC)
       WHERE is_read = FALSE;`,
      `CREATE INDEX IF NOT EXISTS idx_notifications_user_unread
       ON notifications (user_id, created_at DESC)
       WHERE is_read = FALSE;`,
      `CREATE INDEX IF NOT EXISTS idx_notifications_conversation
       ON notifications (user_id, conversation_id, created_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026071906_user_profile_persistence",
    statements: Object.freeze([
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_number TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_verification_status TEXT NOT NULL DEFAULT 'verified';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS whatsapp_verified_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_whatsapp_number TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_whatsapp_code_hash TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_whatsapp_requested_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS pending_whatsapp_expires_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_provider TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_number TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_recipient_name TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE users ADD COLUMN IF NOT EXISTS payment_instructions TEXT NOT NULL DEFAULT '';`,
      `UPDATE users SET whatsapp_number = phone_number
       WHERE whatsapp_number = '' AND phone_number <> '';`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_users_whatsapp_number_unique
       ON users (whatsapp_number) WHERE whatsapp_number <> '';`,
      `CREATE INDEX IF NOT EXISTS idx_users_updated_version
       ON users (updated_at DESC, row_version DESC);`
    ])
  }),
  Object.freeze({
    id: "2026071907_marketplace_support_atomicity",
    statements: Object.freeze([
      `ALTER TABLE promotions ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `ALTER TABLE reviews ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `ALTER TABLE reports ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `ALTER TABLE app_settings ADD COLUMN IF NOT EXISTS row_version BIGINT NOT NULL DEFAULT 1;`,
      `CREATE TABLE IF NOT EXISTS promotion_transaction_claims (
         transaction_reference TEXT PRIMARY KEY,
         promotion_id TEXT NOT NULL,
         claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `INSERT INTO promotion_transaction_claims (transaction_reference, promotion_id, claimed_at)
       SELECT DISTINCT ON (transaction_reference) transaction_reference, id, created_at
       FROM promotions WHERE transaction_reference <> ''
       ORDER BY transaction_reference, created_at ASC, id ASC
       ON CONFLICT (transaction_reference) DO NOTHING;`,
      `CREATE TABLE IF NOT EXISTS review_claims (
         user_id TEXT NOT NULL,
         product_id TEXT NOT NULL,
         review_id TEXT NOT NULL,
         claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (user_id, product_id)
       );`,
      `INSERT INTO review_claims (user_id, product_id, review_id, claimed_at)
       SELECT DISTINCT ON (user_id, product_id) user_id, product_id, id, date
       FROM reviews ORDER BY user_id, product_id, date ASC, id ASC
       ON CONFLICT (user_id, product_id) DO NOTHING;`,
      `CREATE TABLE IF NOT EXISTS open_report_claims (
         reporter_user_id TEXT NOT NULL,
         target_type TEXT NOT NULL,
         target_user_id TEXT NOT NULL DEFAULT '',
         target_product_id TEXT NOT NULL DEFAULT '',
         report_id TEXT NOT NULL,
         claimed_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (reporter_user_id, target_type, target_user_id, target_product_id)
       );`,
      `INSERT INTO open_report_claims (
         reporter_user_id, target_type, target_user_id, target_product_id, report_id, claimed_at
       ) SELECT DISTINCT ON (reporter_user_id, target_type, target_user_id, target_product_id)
         reporter_user_id, target_type, target_user_id, target_product_id, id, created_at
       FROM reports WHERE status = 'open'
       ORDER BY reporter_user_id, target_type, target_user_id, target_product_id, created_at ASC, id ASC
       ON CONFLICT (reporter_user_id, target_type, target_user_id, target_product_id) DO NOTHING;`,
      `CREATE INDEX IF NOT EXISTS idx_promotions_product_state
       ON promotions (product_id, type, status, updated_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_reviews_product_date ON reviews (product_id, date DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_reports_status_updated ON reports (status, updated_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026072001_password_recovery_challenges",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS password_recovery_challenges (
         challenge_id TEXT PRIMARY KEY,
         username TEXT NOT NULL REFERENCES users(username) ON DELETE CASCADE,
         destination_hash TEXT NOT NULL,
         code_hash TEXT NOT NULL,
         requested_ip_hash TEXT NOT NULL DEFAULT '',
         delivery_status TEXT NOT NULL DEFAULT 'pending',
         attempts INTEGER NOT NULL DEFAULT 0,
         max_attempts INTEGER NOT NULL DEFAULT 5,
         expires_at TIMESTAMPTZ NOT NULL,
         consumed_at TIMESTAMPTZ NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_password_recovery_user_active
       ON password_recovery_challenges (username, created_at DESC)
       WHERE consumed_at IS NULL;`,
      `CREATE INDEX IF NOT EXISTS idx_password_recovery_expiry
       ON password_recovery_challenges (expires_at)
       WHERE consumed_at IS NULL;`
    ])
  }),
  Object.freeze({
    id: "2026072601_user_locale_preferences",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS user_locale_preferences (
         username TEXT PRIMARY KEY REFERENCES users(username) ON DELETE CASCADE,
         language TEXT NOT NULL DEFAULT '',
         use_device_language BOOLEAN NOT NULL DEFAULT TRUE,
         currency TEXT NOT NULL DEFAULT '',
         timezone TEXT NOT NULL DEFAULT '',
         row_version BIGINT NOT NULL DEFAULT 1,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_user_locale_preferences_updated
       ON user_locale_preferences (updated_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026081301_payment_reconciliation_cases",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS payment_reconciliation_cases (
         id TEXT PRIMARY KEY,
         order_id TEXT NOT NULL,
         payment_id TEXT NOT NULL,
         transaction_reference TEXT NOT NULL DEFAULT '',
         case_type TEXT NOT NULL,
         status TEXT NOT NULL DEFAULT 'open',
         incoming_payment_status TEXT NOT NULL DEFAULT '',
         amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
         evidence JSONB NOT NULL DEFAULT '{}'::jsonb,
         resolution JSONB NOT NULL DEFAULT '{}'::jsonb,
         assigned_to TEXT NOT NULL DEFAULT '',
         resolved_by TEXT NOT NULL DEFAULT '',
         resolved_at TIMESTAMPTZ NULL,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         row_version BIGINT NOT NULL DEFAULT 1
       );`,
      `CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_status_updated
       ON payment_reconciliation_cases (status, updated_at DESC, id DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_payment_reconciliation_order
       ON payment_reconciliation_cases (order_id, created_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026081302_payment_refund_outbox",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS payment_refund_outbox (
         id TEXT PRIMARY KEY,
         reconciliation_case_id TEXT NOT NULL REFERENCES payment_reconciliation_cases(id) ON DELETE RESTRICT,
         order_id TEXT NOT NULL,
         payment_id TEXT NOT NULL,
         transaction_reference TEXT NOT NULL DEFAULT '',
         payment_provider TEXT NOT NULL DEFAULT '',
         amount NUMERIC(14, 2) NOT NULL DEFAULT 0,
         status TEXT NOT NULL DEFAULT 'pending',
         idempotency_key TEXT NOT NULL UNIQUE,
         attempts INTEGER NOT NULL DEFAULT 0,
         max_attempts INTEGER NOT NULL DEFAULT 8,
         next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         processing_started_at TIMESTAMPTZ NULL,
         provider_refund_id TEXT NOT NULL DEFAULT '',
         request_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
         provider_response JSONB NOT NULL DEFAULT '{}'::jsonb,
         last_error TEXT NOT NULL DEFAULT '',
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         row_version BIGINT NOT NULL DEFAULT 1
       );`,
      `CREATE INDEX IF NOT EXISTS idx_payment_refund_outbox_ready
       ON payment_refund_outbox (next_attempt_at ASC, created_at ASC, id ASC)
       WHERE status IN ('pending', 'failed', 'submitted', 'processing');`,
      `CREATE INDEX IF NOT EXISTS idx_payment_refund_outbox_case
       ON payment_refund_outbox (reconciliation_case_id, created_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026081401_payment_confirmation_hardening",
    statements: Object.freeze([
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'TZS';`,
      `ALTER TABLE payments ADD COLUMN IF NOT EXISTS currency TEXT NOT NULL DEFAULT 'TZS';`,
      `CREATE TABLE IF NOT EXISTS payment_webhook_events (
         event_id TEXT PRIMARY KEY,
         payment_id TEXT NOT NULL,
         order_id TEXT NOT NULL,
         transaction_reference TEXT NOT NULL DEFAULT '',
         payment_status TEXT NOT NULL,
         amount NUMERIC(14, 2) NOT NULL,
         currency TEXT NOT NULL DEFAULT 'TZS',
         payload_hash TEXT NOT NULL DEFAULT '',
         received_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_received
       ON payment_webhook_events (received_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_payment_webhook_events_payment
       ON payment_webhook_events (payment_id, received_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026081402_commerce_order_lifecycle",
    statements: Object.freeze([
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS confirmed_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS processing_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS shipped_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivery_confirm_by TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_window_ends_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS disputed_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS dispute_reason TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMPTZ NULL;`,
      `ALTER TABLE orders ADD COLUMN IF NOT EXISTS cancellation_reason TEXT NOT NULL DEFAULT '';`,
      `CREATE TABLE IF NOT EXISTS order_lifecycle_events (
         event_key TEXT PRIMARY KEY,
         order_id TEXT NOT NULL,
         from_status TEXT NOT NULL,
         to_status TEXT NOT NULL,
         actor_username TEXT NOT NULL DEFAULT '',
         actor_role TEXT NOT NULL DEFAULT '',
         reason TEXT NOT NULL DEFAULT '',
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_order_lifecycle_events_order
       ON order_lifecycle_events (order_id, created_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_orders_delivery_confirmation
       ON orders (delivery_confirm_by, id) WHERE status = 'shipped';`
    ])
  }),
  Object.freeze({
    id: "2026082401_product_full_text_search",
    statements: Object.freeze([
      `ALTER TABLE products
       ADD COLUMN IF NOT EXISTS search_vector tsvector;`,
      `CREATE OR REPLACE FUNCTION winga_products_search_vector_update()
       RETURNS trigger
       LANGUAGE plpgsql
       AS $function$
       BEGIN
         NEW.search_vector :=
           setweight(to_tsvector('simple', COALESCE(NEW.name, '')), 'A') ||
           setweight(to_tsvector('simple', COALESCE(NEW.category, '')), 'B') ||
           setweight(to_tsvector('simple', COALESCE(NEW.shop, '')), 'B') ||
           setweight(to_tsvector('simple', COALESCE(NEW.uploaded_by, '')), 'C');
         RETURN NEW;
       END;
       $function$;`,
      `UPDATE products
       SET search_vector =
         setweight(to_tsvector('simple', COALESCE(name, '')), 'A') ||
         setweight(to_tsvector('simple', COALESCE(category, '')), 'B') ||
         setweight(to_tsvector('simple', COALESCE(shop, '')), 'B') ||
         setweight(to_tsvector('simple', COALESCE(uploaded_by, '')), 'C')
       WHERE search_vector IS NULL;`,
      `DROP TRIGGER IF EXISTS trg_products_search_vector_update ON products;`,
      `CREATE TRIGGER trg_products_search_vector_update
       BEFORE INSERT OR UPDATE OF name, category, shop, uploaded_by
       ON products
       FOR EACH ROW
       EXECUTE FUNCTION winga_products_search_vector_update();`,
      `CREATE INDEX IF NOT EXISTS idx_products_search
       ON products USING GIN (search_vector);`
    ])
  }),
  Object.freeze({
    id: "2026083001_product_media_items",
    statements: Object.freeze([
      `ALTER TABLE products
       ADD COLUMN IF NOT EXISTS media_items JSONB NOT NULL DEFAULT '[]'::jsonb;`
    ])
  }),
  Object.freeze({
    id: "2026083002_video_upload_intents",
    statements: Object.freeze([
      `CREATE TABLE IF NOT EXISTS video_upload_intents (
         provider_id TEXT PRIMARY KEY,
         seller_id TEXT NOT NULL,
         upload_id TEXT NOT NULL UNIQUE,
         status TEXT NOT NULL DEFAULT 'uploading',
         upload_expires_at TIMESTAMPTZ NOT NULL,
         duration DOUBLE PRECISION NOT NULL DEFAULT 0,
         width INTEGER NOT NULL DEFAULT 0,
         height INTEGER NOT NULL DEFAULT 0,
         poster_url TEXT NOT NULL DEFAULT '',
         hls_url TEXT NOT NULL DEFAULT '',
         dash_url TEXT NOT NULL DEFAULT '',
         error_code TEXT NOT NULL DEFAULT '',
         error_message TEXT NOT NULL DEFAULT '',
         provider_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         row_version BIGINT NOT NULL DEFAULT 1
       );`,
      `CREATE INDEX IF NOT EXISTS idx_video_upload_intents_seller_updated
       ON video_upload_intents (seller_id, updated_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_video_upload_intents_status_expiry
       ON video_upload_intents (status, upload_expires_at);`
    ])
  }),
  Object.freeze({
    id: "2026083003_video_upload_product_claims",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS product_id TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS claimed_at TIMESTAMPTZ;`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_video_upload_intents_product_claim
       ON video_upload_intents (product_id)
       WHERE product_id <> '';`
    ])
  }),
  Object.freeze({
    id: "2026083004_video_moderation_lifecycle",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS moderation_status TEXT NOT NULL DEFAULT 'approved';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS moderation_note TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ;`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS moderated_by TEXT NOT NULL DEFAULT '';`,
      `CREATE INDEX IF NOT EXISTS idx_video_upload_intents_moderation_queue
       ON video_upload_intents (moderation_status, updated_at ASC)
       WHERE product_id <> '' AND status = 'ready';`
    ])
  }),
  Object.freeze({
    id: "2026083005_video_safety_outbox",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_status TEXT NOT NULL DEFAULT 'not_configured';`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_score DOUBLE PRECISION NOT NULL DEFAULT 0;`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_labels JSONB NOT NULL DEFAULT '[]'::jsonb;`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_scores JSONB NOT NULL DEFAULT '{}'::jsonb;`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_provider TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_model_version TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_result_id TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents ADD COLUMN IF NOT EXISTS safety_checked_at TIMESTAMPTZ;`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_video_safety_result_id ON video_upload_intents (safety_result_id) WHERE safety_result_id <> '';`,
      `CREATE TABLE IF NOT EXISTS video_safety_jobs (
         provider_id TEXT PRIMARY KEY REFERENCES video_upload_intents(provider_id) ON DELETE CASCADE,
         idempotency_key TEXT NOT NULL UNIQUE,
         status TEXT NOT NULL DEFAULT 'pending',
         attempts INTEGER NOT NULL DEFAULT 0,
         max_attempts INTEGER NOT NULL DEFAULT 6,
         next_attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         locked_by TEXT NOT NULL DEFAULT '',
         locked_at TIMESTAMPTZ,
         last_error TEXT NOT NULL DEFAULT '',
         submitted_at TIMESTAMPTZ,
         completed_at TIMESTAMPTZ,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_video_safety_jobs_ready
       ON video_safety_jobs (next_attempt_at ASC, created_at ASC)
       WHERE status IN ('pending', 'retry', 'processing');`
    ])
  }),
  Object.freeze({
    id: "2026083101_video_direct_publish_reconciliation",
    statements: Object.freeze([
      `UPDATE video_upload_intents
       SET moderation_status = CASE WHEN safety_status = 'blocked' THEN 'rejected' ELSE 'approved' END,
         moderated_at = CASE WHEN safety_status = 'blocked' THEN COALESCE(moderated_at, safety_checked_at, NOW()) ELSE moderated_at END,
         moderated_by = CASE WHEN safety_status = 'blocked' AND moderated_by = '' THEN 'video-safety' ELSE moderated_by END,
         updated_at = NOW(), row_version = row_version + 1
       WHERE moderation_status = 'pending';`,
      `UPDATE products p
       SET media_items = reconciled.media_items, updated_at = NOW(), row_version = p.row_version + 1
       FROM (
         SELECT p2.id, jsonb_agg(
           CASE WHEN item->>'type' = 'video' AND vui.provider_id IS NOT NULL
             THEN jsonb_set(item, '{moderationStatus}', to_jsonb(vui.moderation_status), true)
             ELSE item END
           ORDER BY ordinal
         ) AS media_items
         FROM products p2
         CROSS JOIN LATERAL jsonb_array_elements(p2.media_items) WITH ORDINALITY AS entries(item, ordinal)
         LEFT JOIN video_upload_intents vui ON vui.provider_id = item->>'providerId'
         GROUP BY p2.id
       ) AS reconciled
       WHERE p.id = reconciled.id AND p.media_items IS DISTINCT FROM reconciled.media_items;`
    ])
  })
,
  Object.freeze({
    id: "2026083102_video_direct_publish_default",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents ALTER COLUMN moderation_status SET DEFAULT 'approved';`,
      `UPDATE video_upload_intents
       SET moderation_status = 'approved', updated_at = NOW(), row_version = row_version + 1
       WHERE moderation_status = 'pending' AND safety_status <> 'blocked';`,
      `UPDATE products p
       SET media_items = reconciled.media_items, updated_at = NOW(), row_version = p.row_version + 1
       FROM (
         SELECT p2.id, jsonb_agg(
           CASE WHEN item->>'type' = 'video' AND vui.provider_id IS NOT NULL
             THEN jsonb_set(item, '{moderationStatus}', to_jsonb(vui.moderation_status), true)
             ELSE item END
           ORDER BY ordinal
         ) AS media_items
         FROM products p2
         CROSS JOIN LATERAL jsonb_array_elements(p2.media_items) WITH ORDINALITY AS entries(item, ordinal)
         LEFT JOIN video_upload_intents vui ON vui.provider_id = item->>'providerId'
         GROUP BY p2.id
       ) AS reconciled
       WHERE p.id = reconciled.id AND p.media_items IS DISTINCT FROM reconciled.media_items;`
    ])
  }),
  Object.freeze({
    id: "2026090101_seller_video_analytics_indexes",
    statements: Object.freeze([
      `CREATE INDEX IF NOT EXISTS idx_products_seller_created
       ON products (uploaded_by, created_at DESC, id DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_products_seller_video_created
       ON products (uploaded_by, created_at DESC, id DESC)
       WHERE media_items @> '[{"type":"video"}]'::jsonb;`
    ])
  }),
  Object.freeze({
    id: "2026090701_video_media_metadata_contract",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS mime_type TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS source_size_bytes BIGINT NOT NULL DEFAULT 0;`,
      `ALTER TABLE video_upload_intents
       ALTER COLUMN product_id DROP DEFAULT;`,
      `ALTER TABLE video_upload_intents
       ALTER COLUMN product_id DROP NOT NULL;`,
      `UPDATE video_upload_intents
       SET product_id = NULL, claimed_at = NULL
       WHERE product_id = '';`,
      `UPDATE video_upload_intents vui
       SET product_id = NULL, claimed_at = NULL
       WHERE product_id IS NOT NULL
         AND NOT EXISTS (SELECT 1 FROM products p WHERE p.id = vui.product_id);`,
      `DROP INDEX IF EXISTS idx_video_upload_intents_product_claim;`,
      `CREATE UNIQUE INDEX IF NOT EXISTS idx_video_upload_intents_product_claim
       ON video_upload_intents (product_id)
       WHERE product_id IS NOT NULL;`,
      `ALTER TABLE video_upload_intents
       DROP CONSTRAINT IF EXISTS fk_video_upload_intents_product;`,
      `ALTER TABLE video_upload_intents
       ADD CONSTRAINT fk_video_upload_intents_product
       FOREIGN KEY (product_id) REFERENCES products(id) ON DELETE SET NULL
       DEFERRABLE INITIALLY DEFERRED NOT VALID;`,
      `ALTER TABLE video_upload_intents
       VALIDATE CONSTRAINT fk_video_upload_intents_product;`,
      `ALTER TABLE video_upload_intents
       DROP CONSTRAINT IF EXISTS chk_video_upload_source_size;`,
      `ALTER TABLE video_upload_intents
       ADD CONSTRAINT chk_video_upload_source_size
       CHECK (source_size_bytes >= 0) NOT VALID;`,
      `ALTER TABLE video_upload_intents
       VALIDATE CONSTRAINT chk_video_upload_source_size;`
    ])
  }),
  Object.freeze({
    id: "2026090801_video_worker_horizontal_scale",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS cleanup_attempts INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS cleanup_max_attempts INTEGER NOT NULL DEFAULT 8;`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS cleanup_locked_by TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS cleanup_locked_at TIMESTAMPTZ;`,
      `UPDATE video_upload_intents
       SET status = 'cleanup_failed', cleanup_locked_by = '', cleanup_locked_at = NULL
       WHERE status = 'cleanup_pending';`,
      `ALTER TABLE video_upload_intents
       DROP CONSTRAINT IF EXISTS chk_video_cleanup_attempts;`,
      `ALTER TABLE video_upload_intents
       ADD CONSTRAINT chk_video_cleanup_attempts
       CHECK (cleanup_attempts >= 0 AND cleanup_max_attempts BETWEEN 1 AND 20) NOT VALID;`,
      `ALTER TABLE video_upload_intents
       VALIDATE CONSTRAINT chk_video_cleanup_attempts;`,
      `CREATE INDEX IF NOT EXISTS idx_video_cleanup_claim_ready
       ON video_upload_intents (updated_at ASC, provider_id ASC)
       WHERE product_id IS NULL
         AND status IN ('uploading', 'processing', 'failed', 'cleanup_failed', 'cleanup_pending');`,
      `CREATE TABLE IF NOT EXISTS video_worker_heartbeats (
         worker_id TEXT PRIMARY KEY,
         status TEXT NOT NULL DEFAULT 'starting',
         metrics JSONB NOT NULL DEFAULT '{}'::jsonb,
         started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_video_worker_heartbeats_last_seen
       ON video_worker_heartbeats (last_seen_at DESC);`
    ])
  }),
  Object.freeze({
    id: "2026090802_video_upload_idempotency",
    statements: Object.freeze([
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS upload_url TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS upload_protocol TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS max_duration_seconds INTEGER NOT NULL DEFAULT 0;`,
      `ALTER TABLE video_upload_intents
       ADD COLUMN IF NOT EXISTS request_fingerprint TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE video_upload_intents
       DROP CONSTRAINT IF EXISTS chk_video_upload_protocol;`,
      `ALTER TABLE video_upload_intents
       ADD CONSTRAINT chk_video_upload_protocol
       CHECK (upload_protocol IN ('', 'basic', 'tus')) NOT VALID;`,
      `ALTER TABLE video_upload_intents
       VALIDATE CONSTRAINT chk_video_upload_protocol;`,
      `ALTER TABLE video_upload_intents
       DROP CONSTRAINT IF EXISTS chk_video_max_duration_seconds;`,
      `ALTER TABLE video_upload_intents
       ADD CONSTRAINT chk_video_max_duration_seconds
       CHECK (max_duration_seconds >= 0) NOT VALID;`,
      `ALTER TABLE video_upload_intents
       VALIDATE CONSTRAINT chk_video_max_duration_seconds;`
    ])
  }),
  Object.freeze({
    id: "2026091301_commerce_learning_loop",
    statements: Object.freeze([
      `ALTER TABLE demand_events ADD COLUMN IF NOT EXISTS audience_key TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE demand_events ADD COLUMN IF NOT EXISTS audience_type TEXT NOT NULL DEFAULT 'session'
       CHECK (audience_type IN ('user', 'session'));`,
      `ALTER TABLE search_demand_events ADD COLUMN IF NOT EXISTS audience_key TEXT NOT NULL DEFAULT '';`,
      `ALTER TABLE search_demand_events ADD COLUMN IF NOT EXISTS audience_type TEXT NOT NULL DEFAULT 'session'
       CHECK (audience_type IN ('user', 'session'));`,
      `CREATE INDEX IF NOT EXISTS idx_demand_events_audience_recent
       ON demand_events (audience_key, created_at DESC) WHERE audience_key <> '';`,
      `CREATE INDEX IF NOT EXISTS idx_search_demand_audience_recent
       ON search_demand_events (audience_key, happened_at DESC) WHERE audience_key <> '';`,
      `CREATE TABLE IF NOT EXISTS commerce_opportunities (
         opportunity_id TEXT PRIMARY KEY,
         type TEXT NOT NULL CHECK (type IN ('zero_result', 'low_supply', 'sold_out_restock', 'regional_demand', 'variant_gap', 'category_gap')),
         source TEXT NOT NULL DEFAULT '',
         query_key TEXT NOT NULL DEFAULT '',
         product_id TEXT NOT NULL DEFAULT '',
         category TEXT NOT NULL DEFAULT '',
         region TEXT NOT NULL DEFAULT '',
         color TEXT NOT NULL DEFAULT '',
         size TEXT NOT NULL DEFAULT '',
         demand_score DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (demand_score >= 0),
         supply_score DOUBLE PRECISION NOT NULL DEFAULT 0 CHECK (supply_score >= 0),
         evidence_count INTEGER NOT NULL DEFAULT 0 CHECK (evidence_count >= 0),
         status TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'responded', 'dismissed', 'expired')),
         expires_at TIMESTAMPTZ NOT NULL,
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         row_version BIGINT NOT NULL DEFAULT 1
       );`,
      `CREATE INDEX IF NOT EXISTS idx_commerce_opportunities_open_score
       ON commerce_opportunities (demand_score DESC, created_at DESC, opportunity_id)
       WHERE status IN ('open', 'responded');`,
      `CREATE INDEX IF NOT EXISTS idx_commerce_opportunities_product
       ON commerce_opportunities (product_id, status, expires_at DESC) WHERE product_id <> '';`,
      `CREATE INDEX IF NOT EXISTS idx_commerce_opportunities_region_category
       ON commerce_opportunities (region, category, status, demand_score DESC);`,
      `CREATE TABLE IF NOT EXISTS supply_responses (
         response_id TEXT PRIMARY KEY,
         opportunity_id TEXT NOT NULL REFERENCES commerce_opportunities(opportunity_id) ON DELETE RESTRICT,
         seller_id TEXT NOT NULL REFERENCES users(username) ON DELETE RESTRICT,
         action_type TEXT NOT NULL CHECK (action_type IN ('restock_product', 'create_product', 'add_variant', 'increase_stock', 'ignore', 'dismiss')),
         product_id TEXT REFERENCES products(id) ON DELETE SET NULL,
         variant_id TEXT NOT NULL DEFAULT '',
         region TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'withdrawn')),
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
         created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         row_version BIGINT NOT NULL DEFAULT 1,
         UNIQUE (opportunity_id, seller_id, action_type, product_id, variant_id)
       );`,
      `CREATE INDEX IF NOT EXISTS idx_supply_responses_product_active
       ON supply_responses (product_id, created_at DESC) WHERE status = 'active';`,
      `CREATE INDEX IF NOT EXISTS idx_supply_responses_seller_recent
       ON supply_responses (seller_id, created_at DESC, response_id DESC);`,
      `CREATE TABLE IF NOT EXISTS rediscovery_eligibility (
         eligibility_id TEXT PRIMARY KEY,
         opportunity_id TEXT NOT NULL REFERENCES commerce_opportunities(opportunity_id) ON DELETE CASCADE,
         supply_response_id TEXT NOT NULL REFERENCES supply_responses(response_id) ON DELETE CASCADE,
         audience_type TEXT NOT NULL CHECK (audience_type IN ('user', 'session')),
         audience_key TEXT NOT NULL,
         product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
         reason_code TEXT NOT NULL,
         region TEXT NOT NULL DEFAULT '',
         status TEXT NOT NULL DEFAULT 'eligible' CHECK (status IN ('eligible', 'exposed', 'engaged', 'converted', 'expired')),
         eligible_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         exposed_at TIMESTAMPTZ,
         engaged_at TIMESTAMPTZ,
         expires_at TIMESTAMPTZ NOT NULL,
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
         UNIQUE (supply_response_id, audience_type, audience_key, reason_code)
       );`,
      `CREATE INDEX IF NOT EXISTS idx_rediscovery_audience_eligible
       ON rediscovery_eligibility (audience_type, audience_key, eligible_at DESC)
       WHERE status = 'eligible';`,
      `CREATE TABLE IF NOT EXISTS feed_exposures (
         exposure_id TEXT PRIMARY KEY,
         audience_type TEXT NOT NULL CHECK (audience_type IN ('user', 'session')),
         audience_key TEXT NOT NULL,
         product_id TEXT NOT NULL REFERENCES products(id) ON DELETE CASCADE,
         seller_id TEXT NOT NULL DEFAULT '',
         module_id TEXT NOT NULL DEFAULT 'home_feed',
         rank_position INTEGER NOT NULL DEFAULT 0 CHECK (rank_position >= 0),
         ranking_source TEXT NOT NULL DEFAULT 'organic',
         reason_codes JSONB NOT NULL DEFAULT '[]'::jsonb,
         opportunity_id TEXT REFERENCES commerce_opportunities(opportunity_id) ON DELETE SET NULL,
         supply_response_id TEXT REFERENCES supply_responses(response_id) ON DELETE SET NULL,
         shown_at TIMESTAMPTZ NOT NULL,
         region TEXT NOT NULL DEFAULT '',
         session_id TEXT NOT NULL DEFAULT '',
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb
       );`,
      `CREATE INDEX IF NOT EXISTS idx_feed_exposures_audience_product_recent
       ON feed_exposures (audience_type, audience_key, product_id, shown_at DESC);`,
      `CREATE INDEX IF NOT EXISTS idx_feed_exposures_response_recent
       ON feed_exposures (supply_response_id, shown_at DESC) WHERE supply_response_id IS NOT NULL;`,
      `CREATE TABLE IF NOT EXISTS feed_exposure_outcomes (
         outcome_id TEXT PRIMARY KEY,
         exposure_id TEXT NOT NULL REFERENCES feed_exposures(exposure_id) ON DELETE CASCADE,
         outcome_type TEXT NOT NULL CHECK (outcome_type IN ('viewed_detail', 'liked', 'saved', 'messaged', 'ordered', 'ignored', 'no_action', 'hidden', 'skipped')),
         order_id TEXT NOT NULL DEFAULT '',
         message_id TEXT NOT NULL DEFAULT '',
         dedupe_key TEXT NOT NULL UNIQUE,
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
         occurred_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
       );`,
      `CREATE INDEX IF NOT EXISTS idx_feed_exposure_outcomes_exposure_recent
       ON feed_exposure_outcomes (exposure_id, occurred_at DESC);`,
      `CREATE TABLE IF NOT EXISTS regional_supply_snapshots (
         region TEXT NOT NULL,
         category TEXT NOT NULL,
         product_count INTEGER NOT NULL DEFAULT 0 CHECK (product_count >= 0),
         active_seller_count INTEGER NOT NULL DEFAULT 0 CHECK (active_seller_count >= 0),
         available_inventory_indicator INTEGER NOT NULL DEFAULT 0 CHECK (available_inventory_indicator >= 0),
         sold_out_count INTEGER NOT NULL DEFAULT 0 CHECK (sold_out_count >= 0),
         metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
         updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
         PRIMARY KEY (region, category)
       );`
    ])
  }),
  Object.freeze({
    id: "2026091401_commerce_rediscovery_experiment",
    statements: Object.freeze([
      `ALTER TABLE rediscovery_eligibility
       ADD COLUMN IF NOT EXISTS experiment_key TEXT NOT NULL DEFAULT 'legacy_unassigned';`,
      `ALTER TABLE rediscovery_eligibility
       ADD COLUMN IF NOT EXISTS experiment_arm TEXT NOT NULL DEFAULT 'treatment';`,
      `ALTER TABLE rediscovery_eligibility
       ADD COLUMN IF NOT EXISTS assigned_at TIMESTAMPTZ NOT NULL DEFAULT NOW();`,
      `ALTER TABLE rediscovery_eligibility
       DROP CONSTRAINT IF EXISTS chk_rediscovery_experiment_arm;`,
      `ALTER TABLE rediscovery_eligibility
       ADD CONSTRAINT chk_rediscovery_experiment_arm
       CHECK (experiment_arm IN ('control', 'treatment')) NOT VALID;`,
      `ALTER TABLE rediscovery_eligibility
       VALIDATE CONSTRAINT chk_rediscovery_experiment_arm;`,
      `CREATE INDEX IF NOT EXISTS idx_rediscovery_experiment_cohort
       ON rediscovery_eligibility (experiment_key, experiment_arm, assigned_at DESC);`
    ])
  }), require("./commerce-outcomes"), require("./intelligence-score-durability"), require("./notification-authorization"), require("./social-notification-frequency"), require("./social-analytics"), require("./product-likes"), require("./anonymous-product-views"), require("./commerce-goals"), require("./intelligence-decision-layer"), require("./intelligence-composite-scores"), require("./wip-mind-contracts"), require("./commerce-goal-transitions"), require("./intelligence-decision-outcomes"), require("./ads-v1"), require("./enterprise-organizations-v2"), require("./conversation-offers"), require("./conversation-availability"), require("./conversation-notification-preferences"), require("./conversation-archive-preferences"), require("./conversation-report-evidence"), require("./conversation-report-subject"), require("./conversation-report-files"), require("./growth-loops"), require("./growth-event-timing"), require("./growth-loop-invites"), require("./growth-event-jobs"), require("./growth-public-content"), require("./growth-cohorts"), require("./growth-seller-referrals"), require("./growth-internal-shares")]);

async function runSchemaMigrations({ pool, logger = console, beforeMigrations = null } = {}) {
  if (!pool || typeof pool.query !== "function") {
    throw new TypeError("A PostgreSQL pool or query client is required.");
  }

  const ownsClient = typeof pool.connect === "function";
  const client = ownsClient ? await pool.connect() : pool;
  let lockHeld = false;

  try {
    if (ownsClient) {
      await client.query("SELECT pg_advisory_lock(hashtext($1))", [MIGRATION_LOCK_NAME]);
      lockHeld = true;
    }

    if (typeof beforeMigrations === "function") {
      await beforeMigrations(client);
    }

    await client.query(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        migration_id TEXT PRIMARY KEY,
        applied_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    const appliedResult = await client.query(
      "SELECT migration_id FROM schema_migrations ORDER BY migration_id ASC"
    );
    const applied = new Set((appliedResult.rows || []).map((row) => String(row.migration_id || "")));
    const executed = [];

    for (const migration of MIGRATIONS) {
      if (applied.has(migration.id)) {
        continue;
      }

      await client.query("BEGIN");
      try {
        let legacyClassification;
        const compatibility=require('../legacy-conversation-compatibility');
        for (const statement of migration.statements) {
          if(migration.id===compatibility.ledgerId && statement===compatibility.originalBackfill){
            // The initial LOCK remains held. Preserve incompatible history outside the new direct ledger.
            legacyClassification=await compatibility.classifyLegacyConversationHistory(client);
            await client.query(compatibility.compatibilityBackfill);
          }else await client.query(statement);
        }
        if(legacyClassification)await compatibility.verifyLegacyConversationImport(client);
        await client.query(
          "INSERT INTO schema_migrations (migration_id) VALUES ($1)",
          [migration.id]
        );
        await client.query("COMMIT");
        if(legacyClassification)logger.info?.('[WINGA] Legacy conversation compatibility classification.',legacyClassification);
        executed.push(migration.id);
      } catch (error) {
        await client.query("ROLLBACK");
        throw error;
      }
    }

    if (executed.length) {
      logger.info?.("[WINGA] PostgreSQL schema migrations applied.", { migrations: executed });
    }

    return {
      applied: executed,
      current: MIGRATIONS.map((migration) => migration.id)
    };
  } finally {
    if (lockHeld) {
      await client.query("SELECT pg_advisory_unlock(hashtext($1))", [MIGRATION_LOCK_NAME]);
    }
    if (ownsClient && typeof client.release === "function") {
      client.release();
    }
  }
}

module.exports = {
  MIGRATIONS,
  runSchemaMigrations
};
