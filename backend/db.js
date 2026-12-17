const { Client, Pool } = require("pg");
const peopleSearch = require('./people-search');
const { runSchemaMigrations } = require("./migrations");
const { persistIntelligenceEvent, pruneIntelligenceScoreState } = require("./intelligence-score-store");
const { normalizeProductMediaItems } = require("./product-media");
const { createAdsStore } = require("./ads-store");
const { createOrganizationStore } = require("./organization-store");
const { createConversationOffersStore } = require("./conversation-offers-store");
const { createConversationAvailabilityStore } = require("./conversation-availability-store");
const { createMessagePagesStore } = require("./message-pages");
const { createLegacyPublicMediaStore } = require("./legacy-public-media");
const { createLegacyUploadCompatibilityStore } = require("./legacy-upload-compatibility");
const { appendMessageReplay, invalidateMessageReplay, createMessageReplayStore } = require("./message-replay");
const { createMessageDispatchStore } = require("./message-dispatch");
const { createMessageDeviceReceiptsStore } = require("./message-device-receipts");
const { createMessageWebPushStore, enqueueMessagePush } = require("./message-web-push");
const { createConversationReportStore } = require("./conversation-reports");
const { createConversationEventStore } = require("./conversation-event-ledger");
const { createEncryptedConversationBackupStore } = require("./encrypted-conversation-backups");
const { createConversationCryptoDeviceStore } = require("./conversation-crypto-devices");
const { isLegacyConversation } = require("./conversation-security-mode");
const { createCryptoKeyPackageStore } = require("./conversation-crypto-key-packages");
const { createEncryptedConversationStore } = require("./encrypted-conversations");
const { readMessageIdempotencyKey, messageRequestHash, reconcileMessageRetry, recordMessageAcceptance } = require("./message-idempotency");
const { lockCheckoutReservation, reservationWindowSeconds, createCheckoutReservationStore } = require("./checkout-reservations");
const { reserveOrderItems, settleOrderInventory, refreshOrderInventoryAvailability, lockOrderInventoryProducts } = require("./inventory-order-items");
const { evaluateRecommendationPolicy, executeDecision } = require("./wip-mind");
const {
  COMMERCE_REDISCOVERY_EXPERIMENT_KEY,
  assignCommerceExperimentArm,
  createEligibilityId,
  createSupplyResponseId,
  normalizeExposureOutcome,
  normalizeFeedExposure,
  normalizeKey,
  normalizeSupplyActionType,
  stableId
} = require("./commerce-opportunity");

const ALL_TABLE_KEYS = Object.freeze([
  "categories", "users", "products", "sessions", "orders", "payments", "messages",
  "notifications", "promotions", "reviews", "reports", "moderationActions", "settings"
]);
const EMPTY_QUERY_RESULT = Object.freeze({ rows: [] });
const SOCIAL_CONTENT_NOTIFICATION_DAILY_LIMIT = 20;
const SOCIAL_ANALYTICS_EVENTS = new Set([
  "follow_created",
  "follow_removed",
  "suggested_follow_impression",
  "suggested_follow_accept",
  "profile_from_follow_click"
]);

function stringifyJson(value, fallback = []) {
  return JSON.stringify(value ?? fallback);
}

function parseJson(value, fallback) {
  if (value == null) {
    return fallback;
  }

  if (typeof value === "string") {
    try {
      return JSON.parse(value);
    } catch (error) {
      return fallback;
    }
  }

  return value;
}

function toISOString(value) {
  if (!value) {
    return "";
  }
  const date = value instanceof Date ? value : new Date(value);
  return Number.isNaN(date.getTime()) ? "" : date.toISOString();
}

function parseProductCursor(cursor) {
  const rawCursor = String(cursor || "").trim();
  if (!rawCursor) {
    return null;
  }
  const separatorIndex = rawCursor.indexOf("|");
  if (separatorIndex <= 0 || separatorIndex >= rawCursor.length - 1) {
    return null;
  }
  const createdAt = rawCursor.slice(0, separatorIndex).trim();
  const id = rawCursor.slice(separatorIndex + 1).trim();
  const parsedDate = new Date(createdAt);
  if (!createdAt || !id || Number.isNaN(parsedDate.getTime())) {
    return null;
  }
  return {
    createdAt: parsedDate.toISOString(),
    id
  };
}

function normalizeProductRow(row) {
  if (!row || typeof row !== "object") {
    return null;
  }

  const totalDemand = Number(row.demandTotalDemand || 0);
  const waitingUsers = Number(row.demandWaitingUsers || 0);
  const restockInterest = Number(row.demandRestockInterest || 0);
  const demandScore = Number(row.demandScore || 0);
  const hasDemandSummary = totalDemand > 0 || waitingUsers > 0 || restockInterest > 0 || demandScore > 0;
  const images = parseJson(row.images, []);
  const mediaItems = normalizeProductMediaItems({
    image: row.image || "",
    images,
    mediaItems: parseJson(row.mediaItems, [])
  });
  const imageAspectRatios = mediaItems
    .filter((item) => item.type === "image")
    .map((item) => Number(item.aspectRatio || 0));

  return {
    id: row.id || "",
    name: row.name || "",
    price: row.price == null ? null : Number(row.price),
    shop: row.shop || "",
    whatsapp: row.whatsapp || "",
    image: row.image || "",
    images,
    imageAspectRatios,
    mediaItems,
    uploadedBy: row.uploadedBy || "",
    category: row.category || "",
    status: row.status || "",
    visibility: ["public", "followers", "private"].includes(String(row.visibility || "").toLowerCase())
      ? String(row.visibility).toLowerCase()
      : "public",
    availability: row.availability || "available",
    moderationNote: row.moderationNote || "",
    moderatedAt: toISOString(row.moderatedAt),
    moderatedBy: row.moderatedBy || "",
    originalProductId: row.originalProductId || "",
    originalSellerId: row.originalSellerId || "",
    resellerId: row.resellerId || "",
    resalePrice: row.resalePrice == null ? null : Number(row.resalePrice),
    resoldStatus: row.resoldStatus || "original",
    createdAt: toISOString(row.createdAt),
    updatedAt: toISOString(row.updatedAt),
    likes: Number(row.likes || 0),
    views: Number(row.views || 0),
    viewedBy: parseJson(row.viewedBy, []),
    intelligenceScore: Number(row.intelligenceScore || 0),
    intelligenceSignals: parseJson(row.intelligenceSignals, {}),
    sellerIntelligenceScore: Number(row.sellerIntelligenceScore || 0),
    opportunityId: row.opportunityId || "",
    supplyResponseId: row.supplyResponseId || "",
    rediscoveryReasonCodes: parseJson(row.rediscoveryReasonCodes, []),
    demandSummary: hasDemandSummary
      ? {
        totalDemand,
        waitingUsers,
        restockInterest,
        demandScore,
        actionCounts: parseJson(row.demandActionCounts, {}),
        topColors: parseJson(row.demandTopColors, []),
        topSizes: parseJson(row.demandTopSizes, []),
        lastDemandAt: toISOString(row.demandLastDemandAt)
      }
      : null
  };
}

function resolveDatabasePoolMax(value = process.env.DB_POOL_MAX) {
  const parsedValue = Number.parseInt(value, 10);
  return Number.isFinite(parsedValue) && parsedValue > 0 ? parsedValue : 20;
}

function resolveSlowQueryThreshold(value = process.env.DB_SLOW_QUERY_MS) {
  const parsedValue = Number.parseInt(value, 10);
  return Number.isFinite(parsedValue) ? Math.min(60000, Math.max(100, parsedValue)) : 1000;
}

function createPostgresStore({ databaseUrl, ssl = false, queryClient = null, readQueryClient = null, readReplicaDatabaseUrl = process.env.READ_REPLICA_DATABASE_URL || "", slowQueryThreshold = process.env.DB_SLOW_QUERY_MS, readRetryDelayMs = process.env.DB_READ_RETRY_DELAY_MS, listenClientFactory = null, commerceRediscoveryControlPercent = process.env.COMMERCE_REDISCOVERY_CONTROL_PERCENT, searchDemandMinimumAudience = process.env.SEARCH_DEMAND_MIN_AUDIENCE, searchOpportunityMinimumAudience = process.env.SEARCH_OPPORTUNITY_MIN_AUDIENCE, demandResolutionEnabled = process.env.WINGA_GROWTH_DEMAND_RESOLUTION_ENABLED==='true' }) {
  const requestedCommerceControlPercent = Number(commerceRediscoveryControlPercent ?? 10);
  const safeCommerceControlPercent = Math.min(50, Math.max(0, Number.isFinite(requestedCommerceControlPercent) ? requestedCommerceControlPercent : 10));
  const requestedSearchDemandMinimumAudience = Number(searchDemandMinimumAudience ?? 2);
  const safeSearchDemandMinimumAudience = Math.min(20, Math.max(2, Number.isFinite(requestedSearchDemandMinimumAudience) ? Math.round(requestedSearchDemandMinimumAudience) : 2));
  // Seller search-gap eligibility is independent of aggregate trend privacy.
  const requestedSearchOpportunityMinimumAudience = Number(searchOpportunityMinimumAudience ?? 1);
  const safeSearchOpportunityMinimumAudience = Math.min(20, Math.max(1, Number.isFinite(requestedSearchOpportunityMinimumAudience) ? Math.round(requestedSearchOpportunityMinimumAudience) : 1));
  const pool = queryClient || new Pool({
    ...require('./database-tls').databaseConnectionOptions(databaseUrl,{ssl}),
    max: resolveDatabasePoolMax()
  });
  const replicaUrl = String(readReplicaDatabaseUrl || "").trim();
  const readPool = readQueryClient || (!queryClient && replicaUrl
    ? new Pool({
      ...require('./database-tls').databaseConnectionOptions(replicaUrl,{ssl}),
      max: resolveDatabasePoolMax(process.env.READ_DB_POOL_MAX || process.env.DB_POOL_MAX)
    })
    : pool);
  const ownsReadPool = Boolean(!readQueryClient && readPool !== pool);
  const primaryPoolMax = resolveDatabasePoolMax();
  const readPoolMax = resolveDatabasePoolMax(process.env.READ_DB_POOL_MAX || process.env.DB_POOL_MAX);
  const slowQueryThresholdMs = resolveSlowQueryThreshold(slowQueryThreshold);
  const parsedReadRetryDelayMs = Number.parseInt(readRetryDelayMs, 10);
  const primaryReadRetryDelayMs = Number.isFinite(parsedReadRetryDelayMs)
    ? Math.min(500, Math.max(0, parsedReadRetryDelayMs))
    : 75;
  let readReplicaRetryAt = 0;
  const primaryDatabaseMetrics = {
    queries: 0,
    queryErrors: 0,
    slowQueries: 0,
    lastQueryLatencyMs: 0,
    averageQueryLatencyMs: 0,
    maxQueryLatencyMs: 0,
    lastSlowQueryAt: "",
    lastQueryErrorAt: "",
    lastQueryErrorCode: "",
    transactions: 0,
    transactionErrors: 0,
    slowTransactions: 0,
    lastTransactionDurationMs: 0,
    maxTransactionDurationMs: 0,
    lastSlowTransactionAt: "",
    connectionAcquisitions: 0,
    connectionWaits: 0,
    lastConnectionWaitMs: 0,
    maxConnectionWaitMs: 0,
    poolErrors: 0,
    lastPoolErrorAt: "",
    lastPoolErrorCode: "",
    transientReadRetries: 0,
    transientReadRetrySuccesses: 0,
    transientReadRetryFailures: 0
  };
  const readReplicaMetrics = {
    attempts: 0,
    successes: 0,
    failures: 0,
    slowQueries: 0,
    fallbackReads: 0,
    cooldownFallbackReads: 0,
    lastLatencyMs: 0,
    averageLatencyMs: 0,
    maxLatencyMs: 0,
    lastSuccessAt: "",
    lastSlowQueryAt: "",
    lastFailureAt: "",
    lastFailureCode: "",
    poolErrors: 0,
    lastPoolErrorAt: "",
    lastPoolErrorCode: ""
  };

  const messageSubscriptions = new Set();

  function createMessageListenClient() {
    if (typeof listenClientFactory === "function") return listenClientFactory();
    return new Client({ ...require('./database-tls').databaseConnectionOptions(databaseUrl,{ssl}), application_name: "winga-message-listener" });
  }
  function updateLatencyMetrics(metrics, latencyMs, prefix) {
    const countKey = prefix === "query" ? "queries" : "successes";
    const averageKey = prefix === "query" ? "averageQueryLatencyMs" : "averageLatencyMs";
    const lastKey = prefix === "query" ? "lastQueryLatencyMs" : "lastLatencyMs";
    const maxKey = prefix === "query" ? "maxQueryLatencyMs" : "maxLatencyMs";
    metrics[lastKey] = latencyMs;
    metrics[averageKey] = metrics[countKey] === 1
      ? latencyMs
      : Math.round((metrics[averageKey] * 0.9) + (latencyMs * 0.1));
    metrics[maxKey] = Math.max(metrics[maxKey], latencyMs);
  }

  async function query(text, params = []) {
    const startedAt = Date.now();
    primaryDatabaseMetrics.queries += 1;
    try {
      const result = await pool.query(text, params);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      updateLatencyMetrics(primaryDatabaseMetrics, latencyMs, "query");
      if (latencyMs >= slowQueryThresholdMs) {
        primaryDatabaseMetrics.slowQueries += 1;
        primaryDatabaseMetrics.lastSlowQueryAt = new Date().toISOString();
      }
      return result;
    } catch (error) {
      primaryDatabaseMetrics.queryErrors += 1;
      primaryDatabaseMetrics.lastQueryErrorAt = new Date().toISOString();
      primaryDatabaseMetrics.lastQueryErrorCode = String(error?.code || "database_query_error").slice(0, 80);
      throw error;
    }
  }

  function isTransientDatabaseConnectionError(error) {
    const code = String(error?.code || "").toUpperCase();
    if (new Set([
      "08000", "08001", "08003", "08004", "08006", "08007", "08P01",
      "57P01", "57P02", "57P03", "ECONNRESET", "ECONNREFUSED", "ETIMEDOUT",
      "EPIPE", "ENETDOWN", "ENETUNREACH", "EHOSTUNREACH"
    ]).has(code)) {
      return true;
    }
    return /connection (?:terminated|closed|reset)|server closed the connection|terminating connection due to administrator command/i
      .test(String(error?.message || ""));
  }

  async function queryPrimaryRead(text, params = []) {
    try {
      return await query(text, params);
    } catch (error) {
      if (!isTransientDatabaseConnectionError(error)) throw error;
      primaryDatabaseMetrics.transientReadRetries += 1;
      if (primaryReadRetryDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, primaryReadRetryDelayMs));
      }
      try {
        const result = await query(text, params);
        primaryDatabaseMetrics.transientReadRetrySuccesses += 1;
        return result;
      } catch (retryError) {
        primaryDatabaseMetrics.transientReadRetryFailures += 1;
        throw retryError;
      }
    }
  }

  if (typeof pool.on === "function") {
    pool.on("error", (error) => {
      primaryDatabaseMetrics.poolErrors += 1;
      primaryDatabaseMetrics.lastPoolErrorAt = new Date().toISOString();
      primaryDatabaseMetrics.lastPoolErrorCode = String(error?.code || "database_pool_error").slice(0, 80);
      console.error("[WINGA] PostgreSQL primary pool error.", error?.message || error);
    });
  }
  if (readPool !== pool && typeof readPool.on === "function") {
    readPool.on("error", (error) => {
      readReplicaMetrics.poolErrors += 1;
      readReplicaMetrics.lastPoolErrorAt = new Date().toISOString();
      readReplicaMetrics.lastPoolErrorCode = String(error?.code || "read_replica_pool_error").slice(0, 80);
      readReplicaRetryAt = Date.now() + 30000;
      console.error("[WINGA] PostgreSQL read replica pool error; primary fallback active for 30 seconds.", error?.message || error);
    });
  }

  async function readQuery(text, params = []) {
    if (readPool === pool) {
      return queryPrimaryRead(text, params);
    }
    if (Date.now() < readReplicaRetryAt) {
      readReplicaMetrics.fallbackReads += 1;
      readReplicaMetrics.cooldownFallbackReads += 1;
      return queryPrimaryRead(text, params);
    }
    const startedAt = Date.now();
    readReplicaMetrics.attempts += 1;
    try {
      const result = await readPool.query(text, params);
      const latencyMs = Math.max(0, Date.now() - startedAt);
      readReplicaMetrics.successes += 1;
      updateLatencyMetrics(readReplicaMetrics, latencyMs, "replica");
      readReplicaMetrics.lastSuccessAt = new Date().toISOString();
      if (latencyMs >= slowQueryThresholdMs) {
        readReplicaMetrics.slowQueries += 1;
        readReplicaMetrics.lastSlowQueryAt = readReplicaMetrics.lastSuccessAt;
      }
      return result;
    } catch (error) {
      readReplicaMetrics.failures += 1;
      readReplicaMetrics.fallbackReads += 1;
      readReplicaMetrics.lastFailureAt = new Date().toISOString();
      readReplicaMetrics.lastFailureCode = String(error?.code || "read_replica_error").slice(0, 80);
      readReplicaRetryAt = Date.now() + 30000;
      console.warn("[WINGA] Read replica unavailable; falling back to primary for 30 seconds.", error?.message || error);
      return queryPrimaryRead(text, params);
    }
  }

  function getReadReplicaHealth() {
    const configured = Boolean(replicaUrl || readQueryClient);
    const enabled = readPool !== pool;
    const cooldownRemainingMs = Math.max(0, readReplicaRetryAt - Date.now());
    const status = !configured
      ? "disabled"
      : (!enabled
        ? "unavailable"
        : (cooldownRemainingMs > 0 ? "degraded" : (readReplicaMetrics.successes > 0 ? "ready" : "warming")));
    return {
      schemaVersion: "read-replica-health-v1",
      privacy: "ops-aggregate-only",
      configured,
      enabled,
      status,
      cooldownActive: cooldownRemainingMs > 0,
      cooldownRemainingMs,
      metrics: { ...readReplicaMetrics },
      pool: enabled ? {
        maxConnections: readPoolMax,
        totalConnections: Number(readPool.totalCount || 0),
        idleConnections: Number(readPool.idleCount || 0),
        waitingClients: Number(readPool.waitingCount || 0),
        utilizationPercent: Math.round((Number(readPool.totalCount || 0) / Math.max(1, readPoolMax)) * 100)
      } : null
    };
  }

  function getDatabaseHealth() {
    const totalConnections = Number(pool.totalCount || 0);
    const idleConnections = Number(pool.idleCount || 0);
    const waitingClients = Number(pool.waitingCount || 0);
    const utilizationPercent = Math.round((totalConnections / Math.max(1, primaryPoolMax)) * 100);
    const saturated = waitingClients > 0 || (totalConnections >= primaryPoolMax && idleConnections === 0);
    return {
      schemaVersion: "database-health-v1",
      privacy: "ops-aggregate-only",
      status: saturated ? "degraded" : "ready",
      slowQueryThresholdMs,
      primary: {
        pool: {
          maxConnections: primaryPoolMax,
          totalConnections,
          idleConnections,
          waitingClients,
          utilizationPercent,
          saturated
        },
        metrics: { ...primaryDatabaseMetrics }
      },
      replica: getReadReplicaHealth()
    };
  }

  function buildProductVisibilityClause({ viewerUsername = "", isStaffViewer = false, parameterOffset = 0 } = {}) {
    const clauses = [];
    const params = [];
    const safeViewerUsername = String(viewerUsername || "").trim().slice(0, 40);
    const visibilitySql = `COALESCE((
      SELECT content_access.visibility
      FROM public_content_visibility content_access
      WHERE content_access.content_type = 'product' AND content_access.content_id = p.id
    ), 'public')`;

    if (!isStaffViewer) {
      if (safeViewerUsername) {
        params.push(safeViewerUsername);
        const viewerParam = `$${parameterOffset + params.length}`;
        clauses.push(`(
          p.uploaded_by = ${viewerParam}
          OR (
            p.status = 'approved'
            AND NOT EXISTS (
              SELECT 1 FROM user_blocks visibility_block
              WHERE (visibility_block.blocker_username = ${viewerParam} AND visibility_block.blocked_username = p.uploaded_by)
                 OR (visibility_block.blocker_username = p.uploaded_by AND visibility_block.blocked_username = ${viewerParam})
            )
            AND (
              ${visibilitySql} = 'public'
              OR (
                ${visibilitySql} = 'followers'
                AND EXISTS (
                  SELECT 1 FROM user_follows visibility_follow
                  WHERE visibility_follow.follower_username = ${viewerParam}
                    AND visibility_follow.followed_username = p.uploaded_by
                    AND visibility_follow.status = 'active'
                )
              )
            )
          )
        )`);
      } else {
        clauses.push(`p.status = 'approved' AND ${visibilitySql} = 'public'`);
      }
    }

    return {
      clauses,
      params,
      safeViewerUsername
    };
  }

  async function ensureSchema(schemaClient = pool) {
    const query = (text, params = []) => schemaClient.query(text, params);
    await query(`
      CREATE TABLE IF NOT EXISTS categories (
        value TEXT PRIMARY KEY,
        label TEXT NOT NULL,
        created_at TIMESTAMPTZ NOT NULL
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS users (
        username TEXT PRIMARY KEY,
        full_name TEXT NOT NULL DEFAULT '',
        password TEXT NOT NULL,
        phone_number TEXT UNIQUE NOT NULL,
        whatsapp_number TEXT NOT NULL DEFAULT '',
        whatsapp_verification_status TEXT NOT NULL DEFAULT 'verified',
        whatsapp_verified_at TIMESTAMPTZ NULL,
        pending_whatsapp_number TEXT NOT NULL DEFAULT '',
        pending_whatsapp_code_hash TEXT NOT NULL DEFAULT '',
        pending_whatsapp_requested_at TIMESTAMPTZ NULL,
        pending_whatsapp_expires_at TIMESTAMPTZ NULL,
        payment_provider TEXT NOT NULL DEFAULT '',
        payment_number TEXT NOT NULL DEFAULT '',
        payment_recipient_name TEXT NOT NULL DEFAULT '',
        payment_instructions TEXT NOT NULL DEFAULT '',
        national_id TEXT UNIQUE,
        primary_category TEXT NOT NULL,
        role TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'active',
        moderation_reason TEXT NOT NULL DEFAULT '',
        moderation_note TEXT NOT NULL DEFAULT '',
        verified_seller BOOLEAN NOT NULL DEFAULT FALSE,
        profile_image TEXT NOT NULL DEFAULT '',
        identity_document_type TEXT NOT NULL DEFAULT '',
        identity_document_number TEXT NOT NULL DEFAULT '',
        identity_document_image TEXT NOT NULL DEFAULT '',
        verification_status TEXT NOT NULL DEFAULT '',
        verification_submitted_at TIMESTAMPTZ NULL,
        moderated_at TIMESTAMPTZ NULL,
        moderated_by TEXT NOT NULL DEFAULT '',
        shared_phone_viewer_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL,
        row_version BIGINT NOT NULL DEFAULT 1
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS products (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        price NUMERIC(14, 2),
        shop TEXT NOT NULL,
        whatsapp TEXT NOT NULL,
        image TEXT NOT NULL,
        images JSONB NOT NULL DEFAULT '[]'::jsonb,
        media_items JSONB NOT NULL DEFAULT '[]'::jsonb,
        uploaded_by TEXT NOT NULL,
        category TEXT NOT NULL,
        status TEXT NOT NULL,
        availability TEXT NOT NULL DEFAULT 'available',
        moderation_note TEXT NOT NULL DEFAULT '',
        moderated_at TIMESTAMPTZ NULL,
        moderated_by TEXT NOT NULL DEFAULT '',
        original_product_id TEXT NOT NULL DEFAULT '',
        original_seller_id TEXT NOT NULL DEFAULT '',
        reseller_id TEXT NOT NULL DEFAULT '',
        resale_price NUMERIC(14, 2),
        resold_status TEXT NOT NULL DEFAULT 'original',
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        likes INTEGER NOT NULL DEFAULT 0,
        views INTEGER NOT NULL DEFAULT 0,
        viewed_by JSONB NOT NULL DEFAULT '[]'::jsonb,
        row_version BIGINT NOT NULL DEFAULT 1
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS sessions (
        token TEXT PRIMARY KEY,
        session_id TEXT NOT NULL DEFAULT '',
        username TEXT NOT NULL,
        full_name TEXT NOT NULL DEFAULT '',
        primary_category TEXT NOT NULL DEFAULT '',
        role TEXT NOT NULL DEFAULT 'seller',
        status TEXT NOT NULL DEFAULT 'active',
        profile_image TEXT NOT NULL DEFAULT '',
        verification_status TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        ip_hash TEXT NOT NULL DEFAULT '',
        user_agent_hash TEXT NOT NULL DEFAULT '',
        device_type TEXT NOT NULL DEFAULT 'unknown',
        cf_ray TEXT NOT NULL DEFAULT '',
        step_up_verified_at TIMESTAMPTZ NULL,
        risk_score INTEGER NOT NULL DEFAULT 0,
        risk_level TEXT NOT NULL DEFAULT 'low',
        expires_at BIGINT NOT NULL,
        row_version BIGINT NOT NULL DEFAULT 1
      );
    `);

    await query(`
      ALTER TABLE products
      ALTER COLUMN price DROP NOT NULL;
    `);
    await query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS original_product_id TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS original_seller_id TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS reseller_id TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS resale_price NUMERIC(14, 2);
    `);
    await query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS resold_status TEXT NOT NULL DEFAULT 'original';
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS orders (
        id TEXT PRIMARY KEY,
        product_id TEXT NOT NULL,
        product_name TEXT NOT NULL,
        product_image TEXT NOT NULL DEFAULT '',
        price NUMERIC(14, 2) NOT NULL,
        currency TEXT NOT NULL DEFAULT 'TZS',
        buyer_username TEXT NOT NULL,
        seller_username TEXT NOT NULL,
        shop TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL,
        payment_status TEXT NOT NULL DEFAULT 'pending',
        payment_method TEXT NOT NULL DEFAULT 'mobile_money',
        payment_phone_number TEXT NOT NULL DEFAULT '',
        transaction_id TEXT NOT NULL DEFAULT '',
        payment_submitted_at TIMESTAMPTZ NULL,
        payment_confirmed_at TIMESTAMPTZ NULL,
        payment_confirmed_by TEXT NOT NULL DEFAULT '',
        payment_provider TEXT NOT NULL DEFAULT '',
        payment_recipient_name TEXT NOT NULL DEFAULT '',
        payment_instructions TEXT NOT NULL DEFAULT '',
        payment_intent_status TEXT NOT NULL DEFAULT 'submitted',
        reserve_expires_at TIMESTAMPTZ NULL,
        confirmed_at TIMESTAMPTZ NULL,
        processing_at TIMESTAMPTZ NULL,
        shipped_at TIMESTAMPTZ NULL,
        delivery_confirm_by TIMESTAMPTZ NULL,
        dispute_window_ends_at TIMESTAMPTZ NULL,
        disputed_at TIMESTAMPTZ NULL,
        dispute_reason TEXT NOT NULL DEFAULT '',
        delivered_at TIMESTAMPTZ NULL,
        cancelled_at TIMESTAMPTZ NULL,
        cancellation_reason TEXT NOT NULL DEFAULT '',
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        created_at TIMESTAMPTZ NOT NULL,
        row_version BIGINT NOT NULL DEFAULT 1
      );
    `);

      await query(`
        CREATE TABLE IF NOT EXISTS payments (
          id TEXT PRIMARY KEY,
          order_id TEXT NOT NULL,
          buyer_username TEXT NOT NULL,
        amount_paid NUMERIC(14, 2) NOT NULL,
        currency TEXT NOT NULL DEFAULT 'TZS',
        payment_method TEXT NOT NULL DEFAULT 'mobile_money',
        transaction_reference TEXT NOT NULL DEFAULT '',
        receipt_number TEXT NOT NULL DEFAULT '',
        payment_status TEXT NOT NULL DEFAULT 'pending',
        payer_details JSONB NOT NULL DEFAULT '{}'::jsonb,
        raw_gateway_response JSONB NULL,
          payment_provider TEXT NOT NULL DEFAULT '',
          payment_number TEXT NOT NULL DEFAULT '',
          payment_recipient_name TEXT NOT NULL DEFAULT '',
          payment_instructions TEXT NOT NULL DEFAULT '',
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          row_version BIGINT NOT NULL DEFAULT 1
        );
      `);

      await query(`
        CREATE TABLE IF NOT EXISTS messages (
          id TEXT PRIMARY KEY,
          sender_id TEXT NOT NULL,
          receiver_id TEXT NOT NULL,
          conversation_id TEXT NOT NULL DEFAULT '',
          message TEXT NOT NULL,
          message_type TEXT NOT NULL DEFAULT 'text',
          product_id TEXT NOT NULL DEFAULT '',
          product_name TEXT NOT NULL DEFAULT '',
          product_items JSONB NOT NULL DEFAULT '[]'::jsonb,
          reply_to_message_id TEXT NOT NULL DEFAULT '',
          timestamp TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
          delivered_at TIMESTAMPTZ NULL,
          read_at TIMESTAMPTZ NULL,
          is_delivered BOOLEAN NOT NULL DEFAULT FALSE,
          is_read BOOLEAN NOT NULL DEFAULT FALSE,
          row_version BIGINT NOT NULL DEFAULT 1
        );
      `);

      await query(`
        CREATE TABLE IF NOT EXISTS notifications (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          actor_username TEXT NOT NULL DEFAULT '',
          type TEXT NOT NULL DEFAULT 'message',
          message_id TEXT NOT NULL DEFAULT '',
          conversation_id TEXT NOT NULL DEFAULT '',
          title TEXT NOT NULL DEFAULT '',
          body TEXT NOT NULL DEFAULT '',
          is_read BOOLEAN NOT NULL DEFAULT FALSE,
          read_at TIMESTAMPTZ NULL,
          created_at TIMESTAMPTZ NOT NULL,
          row_version BIGINT NOT NULL DEFAULT 1
        );
      `);

      await query(`
        CREATE TABLE IF NOT EXISTS promotions (
          id TEXT PRIMARY KEY,
          product_id TEXT NOT NULL,
          seller_username TEXT NOT NULL,
          type TEXT NOT NULL,
          status TEXT NOT NULL DEFAULT 'pending',
          amount_paid NUMERIC(14, 2) NOT NULL DEFAULT 0,
          payment_method TEXT NOT NULL DEFAULT 'mobile_money',
          transaction_reference TEXT NOT NULL DEFAULT '',
          payment_status TEXT NOT NULL DEFAULT 'pending',
          start_date TIMESTAMPTZ NOT NULL,
          end_date TIMESTAMPTZ NOT NULL,
          created_at TIMESTAMPTZ NOT NULL,
          updated_at TIMESTAMPTZ NOT NULL,
          approved_at TIMESTAMPTZ NULL,
          baseline_views INTEGER NOT NULL DEFAULT 0,
          baseline_likes INTEGER NOT NULL DEFAULT 0,
          disabled_at TIMESTAMPTZ NULL,
          disabled_by TEXT NOT NULL DEFAULT '',
          row_version BIGINT NOT NULL DEFAULT 1
        );
      `);

    await query(`
      ALTER TABLE promotions
      ADD COLUMN IF NOT EXISTS approved_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE promotions
      ADD COLUMN IF NOT EXISTS baseline_views INTEGER NOT NULL DEFAULT 0;
    `);
    await query(`
      ALTER TABLE promotions
      ADD COLUMN IF NOT EXISTS baseline_likes INTEGER NOT NULL DEFAULT 0;
    `);

      await query(`
        CREATE TABLE IF NOT EXISTS reviews (
          id TEXT PRIMARY KEY,
          user_id TEXT NOT NULL,
          product_id TEXT NOT NULL,
          seller_id TEXT NOT NULL,
          rating INTEGER NOT NULL,
          comment TEXT NOT NULL,
          verified_buyer BOOLEAN NOT NULL DEFAULT FALSE,
          date TIMESTAMPTZ NOT NULL,
          row_version BIGINT NOT NULL DEFAULT 1
        );
      `);

    await query(`
      CREATE TABLE IF NOT EXISTS reports (
        id TEXT PRIMARY KEY,
        target_type TEXT NOT NULL,
        target_user_id TEXT NOT NULL DEFAULT '',
        target_product_id TEXT NOT NULL DEFAULT '',
        reporter_user_id TEXT NOT NULL,
        reason TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        status TEXT NOT NULL DEFAULT 'open',
        review_note TEXT NOT NULL DEFAULT '',
        reviewed_by TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL,
        row_version BIGINT NOT NULL DEFAULT 1
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS moderation_actions (
        id TEXT PRIMARY KEY,
        admin_username TEXT NOT NULL,
        action_type TEXT NOT NULL,
        target_user_id TEXT NOT NULL DEFAULT '',
        target_product_id TEXT NOT NULL DEFAULT '',
        reason TEXT NOT NULL DEFAULT '',
        note TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id BIGSERIAL PRIMARY KEY,
        time TIMESTAMPTZ NOT NULL,
        event TEXT NOT NULL,
        entry JSONB NOT NULL
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS intelligence_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        source_event TEXT NOT NULL DEFAULT '',
        happened_at TIMESTAMPTZ NOT NULL,
        product_id TEXT NOT NULL DEFAULT '',
        seller_id TEXT NOT NULL DEFAULT '',
        buyer_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        feed_context TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        device_type TEXT NOT NULL DEFAULT '',
        app_version TEXT NOT NULL DEFAULT '',
        level TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        alert_severity TEXT NOT NULL DEFAULT '',
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        platform_version TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS intelligence_event_queue (
        queue_id BIGSERIAL PRIMARY KEY,
        event_id TEXT NOT NULL UNIQUE,
        event_payload JSONB NOT NULL,
        score_payload JSONB NOT NULL DEFAULT '{}'::jsonb,
        status TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        available_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        locked_at TIMESTAMPTZ,
        locked_by TEXT NOT NULL DEFAULT '',
        processed_at TIMESTAMPTZ,
        last_error TEXT NOT NULL DEFAULT '',
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS product_intelligence_scores (
        product_id TEXT PRIMARY KEY,
        score NUMERIC(12, 2) NOT NULL DEFAULT 0,
        signals JSONB NOT NULL DEFAULT '{}'::jsonb,
        first_seen_at TIMESTAMPTZ NOT NULL,
        last_seen_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS seller_intelligence_scores (
        seller_id TEXT PRIMARY KEY,
        score NUMERIC(12, 2) NOT NULL DEFAULT 0,
        signals JSONB NOT NULL DEFAULT '{}'::jsonb,
        first_seen_at TIMESTAMPTZ NOT NULL,
        last_seen_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS demand_events (
        demand_id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        product_id TEXT NOT NULL,
        seller_id TEXT NOT NULL,
        buyer_id TEXT NOT NULL DEFAULT '',
        session_id TEXT NOT NULL DEFAULT '',
        action TEXT NOT NULL,
        color TEXT NOT NULL DEFAULT '',
        size TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        demand_score NUMERIC(12, 2) NOT NULL DEFAULT 0,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS product_demand_summaries (
        product_id TEXT PRIMARY KEY,
        seller_id TEXT NOT NULL,
        total_demand INTEGER NOT NULL DEFAULT 0,
        waiting_users INTEGER NOT NULL DEFAULT 0,
        restock_interest INTEGER NOT NULL DEFAULT 0,
        demand_score NUMERIC(12, 2) NOT NULL DEFAULT 0,
        action_counts JSONB NOT NULL DEFAULT '{}'::jsonb,
        top_colors JSONB NOT NULL DEFAULT '[]'::jsonb,
        top_sizes JSONB NOT NULL DEFAULT '[]'::jsonb,
        first_demand_at TIMESTAMPTZ,
        last_demand_at TIMESTAMPTZ,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS search_demand_events (
        event_id TEXT PRIMARY KEY,
        dedupe_key TEXT NOT NULL UNIQUE,
        happened_at TIMESTAMPTZ NOT NULL,
        query TEXT NOT NULL DEFAULT '',
        query_key TEXT NOT NULL,
        detected_category TEXT NOT NULL DEFAULT '',
        detected_product_type TEXT NOT NULL DEFAULT '',
        detected_color TEXT NOT NULL DEFAULT '',
        detected_brand TEXT NOT NULL DEFAULT '',
        detected_style TEXT NOT NULL DEFAULT '',
        price_range TEXT NOT NULL DEFAULT '',
        country TEXT NOT NULL DEFAULT '',
        region TEXT NOT NULL DEFAULT '',
        location TEXT NOT NULL DEFAULT '',
        source TEXT NOT NULL DEFAULT 'text',
        result_count INTEGER NOT NULL DEFAULT 0,
        clicked_product_id TEXT NOT NULL DEFAULT '',
        no_click BOOLEAN NOT NULL DEFAULT FALSE,
        zero_result BOOLEAN NOT NULL DEFAULT FALSE,
        metadata JSONB NOT NULL DEFAULT '{}'::jsonb,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS intelligence_daily_snapshots (
        snapshot_date DATE NOT NULL,
        snapshot_type TEXT NOT NULL,
        snapshot_key TEXT NOT NULL,
        count INTEGER NOT NULL DEFAULT 0,
        score NUMERIC(12, 2) NOT NULL DEFAULT 0,
        metric JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (snapshot_date, snapshot_type, snapshot_key)
      );
    `);

    await query(`
      CREATE INDEX IF NOT EXISTS idx_audit_logs_product_event_time
      ON audit_logs ((entry->>'productId'), event, time);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_audit_logs_seller_event_time
      ON audit_logs ((entry->>'sellerId'), event, time);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_messages_receiver_time
      ON messages (receiver_id, timestamp);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_orders_seller_created
      ON orders (seller_username, created_at);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_orders_seller_paid_confirmed
      ON orders (seller_username, payment_confirmed_at)
      WHERE payment_status = 'paid' AND payment_confirmed_at IS NOT NULL;
    `);

    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_events_type_time
      ON intelligence_events (event_type, happened_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_events_happened_at
      ON intelligence_events (happened_at DESC);
    `);

    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_status_available
      ON intelligence_event_queue (status, available_at, queue_id);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_pending_created
      ON intelligence_event_queue (created_at, queue_id)
      WHERE status = 'pending';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_failed_updated
      ON intelligence_event_queue (updated_at, queue_id)
      WHERE status = 'failed';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_processing_locked
      ON intelligence_event_queue (locked_at, queue_id)
      WHERE status = 'processing';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_completed_processed
      ON intelligence_event_queue (processed_at, queue_id)
      WHERE status = 'completed';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_dead_updated
      ON intelligence_event_queue (updated_at, queue_id)
      WHERE status = 'dead';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_updated_at
      ON intelligence_event_queue (updated_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_event_queue_attempts
      ON intelligence_event_queue (attempts DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_events_product_time
      ON intelligence_events (product_id, happened_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_events_buyer_product_time
      ON intelligence_events (buyer_id, product_id, happened_at DESC)
      WHERE buyer_id <> '' AND product_id <> '';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_queue_buyer_product_time
      ON intelligence_event_queue (
        (event_payload->>'buyerId'), (event_payload->>'productId'), created_at DESC
      )
      WHERE status IN ('pending', 'processing', 'failed');
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_events_seller_time
      ON intelligence_events (seller_id, happened_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_product_intelligence_scores_score
      ON product_intelligence_scores (score DESC, last_seen_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_seller_intelligence_scores_score
      ON seller_intelligence_scores (score DESC, last_seen_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_demand_events_product_time
      ON demand_events (product_id, created_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_demand_events_created_at
      ON demand_events (created_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_demand_events_seller_time
      ON demand_events (seller_id, created_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_product_demand_summaries_seller_score
      ON product_demand_summaries (seller_id, demand_score DESC, last_demand_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_search_demand_events_query_time
      ON search_demand_events (query_key, happened_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_search_demand_events_happened_at
      ON search_demand_events (happened_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_search_demand_events_category_time
      ON search_demand_events (detected_category, happened_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_daily_snapshots_type_date_score
      ON intelligence_daily_snapshots (snapshot_type, snapshot_date DESC, score DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_daily_snapshots_date_updated
      ON intelligence_daily_snapshots (snapshot_date DESC, updated_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_intelligence_daily_snapshots_updated
      ON intelligence_daily_snapshots (updated_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_search_demand_events_region_time
      ON search_demand_events (location, happened_at DESC);
    `);

    await query(`
      CREATE TABLE IF NOT EXISTS app_settings (
        id INTEGER PRIMARY KEY DEFAULT 1,
        settings JSONB NOT NULL DEFAULT '{}'::jsonb,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_by TEXT NOT NULL DEFAULT '',
        row_version BIGINT NOT NULL DEFAULT 1
      );
    `);

    await query(`
      ALTER TABLE products
      ADD COLUMN IF NOT EXISTS availability TEXT NOT NULL DEFAULT 'available';
    `);

    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_status TEXT NOT NULL DEFAULT 'pending';
    `);
    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_method TEXT NOT NULL DEFAULT 'mobile_money';
    `);
    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_phone_number TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS transaction_id TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_submitted_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_confirmed_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE orders
      ADD COLUMN IF NOT EXISTS payment_confirmed_by TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ALTER COLUMN national_id DROP NOT NULL;
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS moderation_reason TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS moderation_note TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS verified_seller BOOLEAN NOT NULL DEFAULT FALSE;
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS moderated_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS moderated_by TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS profile_image TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS identity_document_type TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS identity_document_number TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS identity_document_image TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS verification_submitted_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS session_id TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS full_name TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'active';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS profile_image TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS verification_status TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS last_rotated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS ip_hash TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS user_agent_hash TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS device_type TEXT NOT NULL DEFAULT 'unknown';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS cf_ray TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS step_up_verified_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS risk_score INTEGER NOT NULL DEFAULT 0;
    `);
    await query(`
      ALTER TABLE sessions
      ADD COLUMN IF NOT EXISTS risk_level TEXT NOT NULL DEFAULT 'low';
    `);
    await query(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_sessions_session_id_unique
      ON sessions (session_id)
      WHERE session_id <> '';
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_sessions_username_seen
      ON sessions (username, last_seen_at DESC);
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS suspicious_login_attempts (
        attempt_id BIGSERIAL PRIMARY KEY,
        key_hash TEXT NOT NULL,
        scope TEXT NOT NULL DEFAULT 'public',
        attempt_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await query(`
      CREATE TABLE IF NOT EXISTS api_rate_limit_buckets (
        key_hash TEXT NOT NULL,
        bucket_id BIGINT NOT NULL,
        scope TEXT NOT NULL DEFAULT '',
        count INTEGER NOT NULL DEFAULT 0,
        window_started_at TIMESTAMPTZ NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        PRIMARY KEY (key_hash, bucket_id)
      );
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_suspicious_login_key_time
      ON suspicious_login_attempts (key_hash, attempt_at DESC);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_suspicious_login_attempt_at
      ON suspicious_login_attempts (attempt_at);
    `);
    await query(`
      CREATE INDEX IF NOT EXISTS idx_api_rate_limit_buckets_expires
      ON api_rate_limit_buckets (expires_at);
    `);
    await query(`
      ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS payer_details JSONB NOT NULL DEFAULT '{}'::jsonb;
    `);
    await query(`
      ALTER TABLE payments
      ADD COLUMN IF NOT EXISTS raw_gateway_response JSONB NULL;
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS conversation_id TEXT NOT NULL DEFAULT '';
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS created_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW();
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS delivered_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS read_at TIMESTAMPTZ NULL;
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS is_delivered BOOLEAN NOT NULL DEFAULT FALSE;
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS is_read BOOLEAN NOT NULL DEFAULT FALSE;
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS message_type TEXT NOT NULL DEFAULT 'text';
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS product_items JSONB NOT NULL DEFAULT '[]'::jsonb;
    `);
    await query(`
      ALTER TABLE messages
      ADD COLUMN IF NOT EXISTS reply_to_message_id TEXT NOT NULL DEFAULT '';
    `);
  }

  async function isEmpty() {
    const result = await query("SELECT COUNT(*)::int AS count FROM users");
    return Number(result.rows[0]?.count || 0) === 0;
  }

  async function writeStore(store) {
    const client = await pool.connect();

    try {
      await client.query("BEGIN");
      await client.query("SELECT set_config('winga.snapshot_restore','on',true)");
      await client.query("DELETE FROM sessions");
      await client.query("DELETE FROM moderation_actions");
        await client.query("DELETE FROM app_settings");
        await client.query("DELETE FROM reports");
        await client.query("DELETE FROM reviews");
        await client.query("DELETE FROM promotions");
        await client.query("DELETE FROM notifications");
        await client.query("DELETE FROM messages");
        await client.query("DELETE FROM payments");
      await client.query("DELETE FROM orders");
      await client.query("DELETE FROM products");
      await client.query("DELETE FROM users");
      await client.query("DELETE FROM categories");

        for (const category of store.categories || []) {
        await client.query(
          `INSERT INTO categories (value, label, created_at) VALUES ($1, $2, $3)`,
          [
            category.value,
            category.label,
            category.createdAt || new Date().toISOString()
          ]
        );
      }

      for (const user of store.users || []) {
        await client.query(
          `INSERT INTO users (
            username, full_name, password, phone_number, whatsapp_number, whatsapp_verification_status,
            whatsapp_verified_at, pending_whatsapp_number, pending_whatsapp_code_hash,
            pending_whatsapp_requested_at, pending_whatsapp_expires_at, payment_provider,
            payment_number, payment_recipient_name, payment_instructions,
            national_id, primary_category, role, status,
            moderation_reason, moderation_note, verified_seller, profile_image, identity_document_type,
            identity_document_number, identity_document_image, verification_status, verification_submitted_at, moderated_at, moderated_by, updated_at, created_at,
            shared_phone_viewer_ids
          ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15,
            $16, $17, $18, $19, $20, $21, $22, $23, $24, $25, $26, $27, $28, $29, $30, $31, $32, $33::jsonb)`,
          [
            user.username,
            user.fullName || user.username,
            user.password,
            user.phoneNumber,
            user.whatsappNumber || user.phoneNumber || "",
            user.whatsappVerificationStatus || "verified",
            user.whatsappVerifiedAt || null,
            user.pendingWhatsappNumber || "",
            user.pendingWhatsappCodeHash || "",
            user.pendingWhatsappRequestedAt || null,
            user.pendingWhatsappExpiresAt || null,
            user.paymentProvider || "",
            user.paymentNumber || "",
            user.paymentRecipientName || user.fullName || user.username,
            user.paymentInstructions || "",
            user.nationalId || null,
            user.primaryCategory || "",
            user.role || "seller",
            user.status || "active",
            user.moderationReason || "",
            user.moderationNote || "",
            Boolean(user.verifiedSeller),
            user.profileImage || "",
            user.identityDocumentType || "",
            user.identityDocumentNumber || user.nationalId || "",
            user.identityDocumentImage || "",
            user.verificationStatus || "",
            user.verificationSubmittedAt || null,
            user.moderatedAt || null,
            user.moderatedBy || "",
            user.updatedAt || user.createdAt || new Date().toISOString(),
            user.createdAt || new Date().toISOString(),
            stringifyJson(user.sharedPhoneViewerIds, [])
          ]
        );
      }

      for (const product of store.products || []) {
        await client.query(
          `INSERT INTO products (
            id, name, price, shop, whatsapp, image, images, uploaded_by, category,
            status, availability, moderation_note, moderated_at, moderated_by, original_product_id, original_seller_id,
            reseller_id, resale_price, resold_status, created_at, updated_at,
            likes, views, viewed_by, media_items
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9,
            $10, $11, $12, $13, $14, $15, $16,
            $17, $18, $19, $20, $21,
            $22, $23, $24::jsonb, $25::jsonb
          )`,
          [
            product.id,
            product.name,
            product.price,
            product.shop,
            product.whatsapp,
            product.image,
            stringifyJson(product.images, []),
            product.uploadedBy,
            product.category,
            product.status || "approved",
            product.availability || "available",
            product.moderationNote || "",
            product.moderatedAt || null,
            product.moderatedBy || "",
            product.originalProductId || "",
            product.originalSellerId || "",
            product.resellerId || "",
            product.resalePrice ?? null,
            product.resoldStatus || "original",
            product.createdAt || new Date().toISOString(),
            product.updatedAt || new Date().toISOString(),
            Number(product.likes || 0),
            Number(product.views || 0),
            stringifyJson(product.viewedBy, []),
            stringifyJson(normalizeProductMediaItems(product), [])
          ]
        );
      }

      for (const session of store.sessions || []) {
        await client.query(
          `INSERT INTO sessions (
            token, session_id, username, full_name, primary_category, role, status,
            profile_image, verification_status, created_at, last_seen_at, last_rotated_at,
            ip_hash, user_agent_hash, device_type, cf_ray, step_up_verified_at, risk_score,
            risk_level, expires_at
          )
           VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10::timestamptz, $11::timestamptz, $12::timestamptz,
            $13, $14, $15, $16, $17::timestamptz, $18, $19, $20
          )`,
          [
            session.token,
            session.sessionId || "",
            session.username,
            session.fullName || session.username,
            session.primaryCategory || "",
            session.role || "seller",
            session.status || "active",
            session.profileImage || "",
            session.verificationStatus || "",
            session.createdAt || new Date().toISOString(),
            session.lastSeenAt || session.createdAt || new Date().toISOString(),
            session.lastRotatedAt || session.createdAt || new Date().toISOString(),
            session.ipHash || "",
            session.userAgentHash || "",
            session.deviceType || "unknown",
            session.cfRay || "",
            session.stepUpVerifiedAt || null,
            Number(session.riskScore || 0),
            session.riskLevel || "low",
            session.expiresAt
          ]
        );
      }

      for (const order of store.orders || []) {
        await client.query(
          `INSERT INTO orders (
            id, product_id, product_name, product_image, price, buyer_username, seller_username, shop, status,
            payment_status, payment_method, payment_phone_number, transaction_id, payment_submitted_at, payment_confirmed_at, payment_confirmed_by,
            payment_provider, payment_recipient_name, payment_instructions, payment_intent_status, reserve_expires_at, updated_at, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8, $9,
            $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23
          )`,
          [
            order.id,
            order.productId,
            order.productName,
            order.productImage || "",
            order.price,
            order.buyerUsername,
            order.sellerUsername,
            order.shop || "",
            order.status || "placed",
            order.paymentStatus || "pending",
            order.paymentMethod || "mobile_money",
            order.paymentPhoneNumber || "",
            order.transactionId || "",
            order.paymentSubmittedAt || null,
            order.paymentConfirmedAt || null,
            order.paymentConfirmedBy || "",
            order.paymentProvider || "",
            order.paymentRecipientName || "",
            order.paymentInstructions || "",
            order.paymentIntentStatus || "submitted",
            order.reserveExpiresAt || null,
            order.updatedAt || order.createdAt || new Date().toISOString(),
            order.createdAt || new Date().toISOString()
          ]
        );
      }

      for (const payment of store.payments || []) {
        await client.query(
          `INSERT INTO payments (
            id, order_id, buyer_username, amount_paid, payment_method, transaction_reference,
            receipt_number, payment_status, payer_details, raw_gateway_response, payment_provider,
            payment_number, payment_recipient_name, payment_instructions, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6,
            $7, $8, $9::jsonb, $10::jsonb, $11, $12, $13, $14, $15, $16
          )`,
          [
            payment.id,
            payment.orderId,
            payment.buyerUsername,
            Number(payment.amountPaid || 0),
            payment.paymentMethod || "mobile_money",
            payment.transactionReference || "",
            payment.receiptNumber || "",
            payment.paymentStatus || "pending",
            stringifyJson(payment.payerDetails, {}),
            payment.rawGatewayResponse == null ? null : stringifyJson(payment.rawGatewayResponse, null),
            payment.paymentProvider || "",
            payment.paymentNumber || "",
            payment.paymentRecipientName || "",
            payment.paymentInstructions || "",
            payment.createdAt || new Date().toISOString(),
            payment.updatedAt || payment.createdAt || new Date().toISOString()
          ]
        );
      }

        for (const report of store.reports || []) {
          await client.query(
            `INSERT INTO reports (
            id, target_type, target_user_id, target_product_id, reporter_user_id, reason, description,
            status, review_note, reviewed_by, created_at, updated_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7,
            $8, $9, $10, $11, $12
          )`,
          [
            report.id,
            report.targetType,
            report.targetUserId || "",
            report.targetProductId || "",
            report.reporterUserId,
            report.reason,
            report.description || "",
            report.status || "open",
            report.reviewNote || "",
            report.reviewedBy || "",
            report.createdAt || new Date().toISOString(),
            report.updatedAt || report.createdAt || new Date().toISOString()
          ]
          );
        }

      await client.query(
        `INSERT INTO app_settings (id, settings, updated_at, updated_by)
         VALUES (1, $1::jsonb, $2, $3)`,
        [
          stringifyJson(store.settings || {}, {}),
          (store.settings && store.settings.updatedAt) || new Date().toISOString(),
          (store.settings && store.settings.updatedBy) || ""
        ]
      );

        for (const message of store.messages || []) {
          await client.query(
            `INSERT INTO messages (
              id, sender_id, receiver_id, conversation_id, message, message_type, product_id, product_name,
              product_items, reply_to_message_id, timestamp, created_at, updated_at, delivered_at, read_at, is_delivered, is_read
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8,
              $9, $10, $11, $12, $13, $14, $15, $16, $17
            )`,
            [
              message.id,
              message.senderId,
              message.receiverId,
              message.conversationId || "",
              message.message,
              message.messageType || "text",
              message.productId || "",
              message.productName || "",
              JSON.stringify(Array.isArray(message.productItems) ? message.productItems : []),
              message.replyToMessageId || "",
              message.timestamp || new Date().toISOString(),
              message.createdAt || message.timestamp || new Date().toISOString(),
              message.updatedAt || message.createdAt || message.timestamp || new Date().toISOString(),
              message.deliveredAt || null,
              message.readAt || null,
              typeof message.isDelivered === "boolean" ? message.isDelivered : false,
              Boolean(message.isRead)
            ]
          );
        }

        for (const notification of store.notifications || []) {
          await client.query(
            `INSERT INTO notifications (
              id, user_id, actor_username, type, message_id, conversation_id, title, body, is_read, read_at, created_at
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11
            )`,
            [
              notification.id,
              notification.userId,
              notification.actorUsername || "",
              notification.type || "message",
              notification.messageId || "",
              notification.conversationId || "",
              notification.title || "",
              notification.body || "",
              Boolean(notification.isRead),
              notification.readAt || null,
              notification.createdAt || new Date().toISOString()
            ]
          );
        }

        for (const promotion of store.promotions || []) {
          await client.query(
            `INSERT INTO promotions (
              id, product_id, seller_username, type, status, amount_paid, payment_method,
              transaction_reference, payment_status, start_date, end_date, created_at,
              updated_at, approved_at, baseline_views, baseline_likes, disabled_at, disabled_by
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7,
              $8, $9, $10, $11, $12,
              $13, $14, $15, $16, $17, $18
            )`,
            [
              promotion.id,
              promotion.productId,
              promotion.sellerUsername,
              promotion.type,
              promotion.status || "pending",
              Number(promotion.amountPaid || 0),
              promotion.paymentMethod || "mobile_money",
              promotion.transactionReference || "",
              promotion.paymentStatus || "pending",
              promotion.startDate || new Date().toISOString(),
              promotion.endDate || new Date().toISOString(),
              promotion.createdAt || new Date().toISOString(),
              promotion.updatedAt || promotion.createdAt || new Date().toISOString(),
              promotion.approvedAt || null,
              Number(promotion.baselineViews || 0),
              Number(promotion.baselineLikes || 0),
              promotion.disabledAt || null,
              promotion.disabledBy || ""
            ]
          );
        }

        for (const review of store.reviews || []) {
          await client.query(
            `INSERT INTO reviews (
              id, user_id, product_id, seller_id, rating, comment, verified_buyer, date
            ) VALUES (
              $1, $2, $3, $4, $5, $6, $7, $8
            )`,
            [
              review.id,
              review.userId,
              review.productId,
              review.sellerId || "",
              Number(review.rating || 0),
              review.comment,
              Boolean(review.verifiedBuyer),
              review.date || new Date().toISOString()
            ]
          );
        }

        for (const action of store.moderationActions || []) {
        await client.query(
          `INSERT INTO moderation_actions (
            id, admin_username, action_type, target_user_id, target_product_id, reason, note, created_at
          ) VALUES (
            $1, $2, $3, $4, $5, $6, $7, $8
          )`,
          [
            action.id,
            action.adminUsername,
            action.actionType,
            action.targetUserId || "",
            action.targetProductId || "",
            action.reason || "",
            action.note || "",
            action.createdAt || new Date().toISOString()
          ]
        );
      }

      await client.query("SELECT winga_reconcile_conversation_snapshot()");
      await client.query("COMMIT");
    } catch (error) {
      await client.query("ROLLBACK");
      throw error;
    } finally {
      client.release();
    }
  }

  async function readStore(tables = ALL_TABLE_KEYS) {
    const requestedTables = Array.isArray(tables) ? tables : ALL_TABLE_KEYS;
    const selectedTables = new Set(requestedTables.filter((tableKey) => ALL_TABLE_KEYS.includes(tableKey)));
      const [categoriesResult, usersResult, productsResult, sessionsResult, ordersResult, paymentsResult, messagesResult, notificationsResult, promotionsResult, reviewsResult, reportsResult, moderationActionsResult, settingsResult] = await Promise.all([
      (selectedTables.has("categories") ? readQuery(`
        SELECT
          value,
          label,
          created_at AS "createdAt"
        FROM categories
        ORDER BY created_at ASC
      `) : EMPTY_QUERY_RESULT),
      (selectedTables.has("users") ? query(`
        SELECT
          username,
          full_name AS "fullName",
          password,
          phone_number AS "phoneNumber",
          whatsapp_number AS "whatsappNumber",
          whatsapp_verification_status AS "whatsappVerificationStatus",
          whatsapp_verified_at AS "whatsappVerifiedAt",
          pending_whatsapp_number AS "pendingWhatsappNumber",
          pending_whatsapp_code_hash AS "pendingWhatsappCodeHash",
          pending_whatsapp_requested_at AS "pendingWhatsappRequestedAt",
          pending_whatsapp_expires_at AS "pendingWhatsappExpiresAt",
          payment_provider AS "paymentProvider",
          payment_number AS "paymentNumber",
          payment_recipient_name AS "paymentRecipientName",
          payment_instructions AS "paymentInstructions",
          national_id AS "nationalId",
          primary_category AS "primaryCategory",
          role,
          status,
          moderation_reason AS "moderationReason",
          moderation_note AS "moderationNote",
          verified_seller AS "verifiedSeller",
          profile_image AS "profileImage",
          identity_document_type AS "identityDocumentType",
          identity_document_number AS "identityDocumentNumber",
          identity_document_image AS "identityDocumentImage",
          verification_status AS "verificationStatus",
          verification_submitted_at AS "verificationSubmittedAt",
          moderated_at AS "moderatedAt",
          moderated_by AS "moderatedBy",
          updated_at AS "updatedAt",
          created_at AS "createdAt",
          shared_phone_viewer_ids AS "sharedPhoneViewerIds",
          row_version AS "rowVersion"
        FROM users
        ORDER BY created_at ASC
      `) : EMPTY_QUERY_RESULT),
      (selectedTables.has("products") ? readQuery(`
        SELECT
          id,
          name,
          price::float8 AS price,
          shop,
          whatsapp,
          image,
          images,
          media_items AS "mediaItems",
          COALESCE((
            SELECT content_access.visibility
            FROM public_content_visibility content_access
            WHERE content_access.content_type = 'product' AND content_access.content_id = products.id
          ), 'public') AS visibility,
          uploaded_by AS "uploadedBy",
          category,
          status,
          availability,
          moderation_note AS "moderationNote",
          moderated_at AS "moderatedAt",
          moderated_by AS "moderatedBy",
          original_product_id AS "originalProductId",
          original_seller_id AS "originalSellerId",
          reseller_id AS "resellerId",
          resale_price::float8 AS "resalePrice",
          resold_status AS "resoldStatus",
          created_at AS "createdAt",
          updated_at AS "updatedAt",
          likes,
          views,
          viewed_by AS "viewedBy",
          row_version AS "rowVersion"
        FROM products
        ORDER BY created_at DESC, id DESC
      `) : EMPTY_QUERY_RESULT),
      (selectedTables.has("sessions") ? query(`
        SELECT
          token,
          session_id AS "sessionId",
          username,
          full_name AS "fullName",
          primary_category AS "primaryCategory",
          role,
          status,
          profile_image AS "profileImage",
          verification_status AS "verificationStatus",
          created_at AS "createdAt",
          last_seen_at AS "lastSeenAt",
          last_rotated_at AS "lastRotatedAt",
          ip_hash AS "ipHash",
          user_agent_hash AS "userAgentHash",
          device_type AS "deviceType",
          cf_ray AS "cfRay",
          step_up_verified_at AS "stepUpVerifiedAt",
          risk_score AS "riskScore",
          risk_level AS "riskLevel",
          expires_at AS "expiresAt"
        FROM sessions
        ORDER BY last_seen_at DESC, expires_at DESC
      `) : EMPTY_QUERY_RESULT),
      (selectedTables.has("orders") ? query(`
        SELECT
          id,
          product_id AS "productId",
          product_name AS "productName",
          product_image AS "productImage",
          price::float8 AS price,
          currency,
          buyer_username AS "buyerUsername",
          seller_username AS "sellerUsername",
          shop,
          status,
          payment_status AS "paymentStatus",
          payment_method AS "paymentMethod",
          payment_phone_number AS "paymentPhoneNumber",
          transaction_id AS "transactionId",
          payment_submitted_at AS "paymentSubmittedAt",
          payment_confirmed_at AS "paymentConfirmedAt",
          payment_confirmed_by AS "paymentConfirmedBy",
          payment_provider AS "paymentProvider",
          payment_recipient_name AS "paymentRecipientName",
          payment_instructions AS "paymentInstructions",
          payment_intent_status AS "paymentIntentStatus",
          reserve_expires_at AS "reserveExpiresAt",
          confirmed_at AS "confirmedAt",
          processing_at AS "processingAt",
          shipped_at AS "shippedAt",
          delivery_confirm_by AS "deliveryConfirmBy",
          dispute_window_ends_at AS "disputeWindowEndsAt",
          disputed_at AS "disputedAt",
          dispute_reason AS "disputeReason",
          delivered_at AS "deliveredAt",
          cancelled_at AS "cancelledAt",
          cancellation_reason AS "cancellationReason",
          updated_at AS "updatedAt",
          row_version AS "rowVersion",
          created_at AS "createdAt",
          COALESCE((
            SELECT jsonb_agg(jsonb_build_object(
              'id', item.id, 'productId', item.product_id,
              'productName', item.product_name, 'size', item.size,
              'color', item.color, 'quantity', item.quantity,
              'unitPrice', item.unit_price, 'currency', item.currency
            ) ORDER BY item.created_at, item.id)
            FROM order_items item WHERE item.order_id = orders.id
          ), '[]'::jsonb) AS items
        FROM orders
        ORDER BY created_at DESC
      `) : EMPTY_QUERY_RESULT),
        (selectedTables.has("payments") ? query(`
          SELECT
            id,
            order_id AS "orderId",
          buyer_username AS "buyerUsername",
          amount_paid::float8 AS "amountPaid",
          currency,
          payment_method AS "paymentMethod",
          transaction_reference AS "transactionReference",
          receipt_number AS "receiptNumber",
          payment_status AS "paymentStatus",
          payer_details AS "payerDetails",
          raw_gateway_response AS "rawGatewayResponse",
          payment_provider AS "paymentProvider",
          payment_number AS "paymentNumber",
          payment_recipient_name AS "paymentRecipientName",
          payment_instructions AS "paymentInstructions",
          row_version AS "rowVersion",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
          FROM payments
          ORDER BY created_at DESC
        `) : EMPTY_QUERY_RESULT),
        (selectedTables.has("messages") ? query(`
          SELECT
            id,
            sender_id AS "senderId",
            receiver_id AS "receiverId",
            conversation_id AS "conversationId",
            conversation_sequence::text AS "conversationSequence",
            message,
            message_type AS "messageType",
            product_id AS "productId",
            product_name AS "productName",
            product_items AS "productItems",
            reply_to_message_id AS "replyToMessageId",
            timestamp,
            created_at AS "createdAt",
            updated_at AS "updatedAt",
            delivered_at AS "deliveredAt",
            read_at AS "readAt",
            (SELECT MIN(r.stored_at) FROM message_device_receipts r WHERE r.message_id=messages.id
              AND r.sender_id=messages.sender_id AND r.receiver_id=messages.receiver_id) AS "deviceDeliveredAt",
            is_delivered AS "isDelivered",
            is_read AS "isRead",
            row_version AS "rowVersion"
          FROM messages
          ORDER BY timestamp ASC
        `) : EMPTY_QUERY_RESULT),
        (selectedTables.has("notifications") ? query(`
          SELECT
            id,
            user_id AS "userId",
            actor_username AS "actorUsername",
            type,
            message_id AS "messageId",
            conversation_id AS "conversationId",
            title,
            body,
            is_read AS "isRead",
            read_at AS "readAt",
            created_at AS "createdAt",
            row_version AS "rowVersion"
          FROM notifications
          ORDER BY created_at DESC
        `) : EMPTY_QUERY_RESULT),
        (selectedTables.has("promotions") ? query(`
          SELECT
            id,
            product_id AS "productId",
            seller_username AS "sellerUsername",
            type,
            status,
            amount_paid::float8 AS "amountPaid",
            payment_method AS "paymentMethod",
            transaction_reference AS "transactionReference",
            payment_status AS "paymentStatus",
            start_date AS "startDate",
            end_date AS "endDate",
            created_at AS "createdAt",
            updated_at AS "updatedAt",
            approved_at AS "approvedAt",
            baseline_views AS "baselineViews",
            baseline_likes AS "baselineLikes",
            disabled_at AS "disabledAt",
            disabled_by AS "disabledBy"
          FROM promotions
          ORDER BY created_at DESC
        `) : EMPTY_QUERY_RESULT),
        (selectedTables.has("reviews") ? query(`
          SELECT
            id,
            user_id AS "userId",
            product_id AS "productId",
            seller_id AS "sellerId",
            rating,
            comment,
            verified_buyer AS "verifiedBuyer",
            date
          FROM reviews
          ORDER BY date DESC
        `) : EMPTY_QUERY_RESULT),
        (selectedTables.has("reports") ? query(`
          SELECT
            id,
          target_type AS "targetType",
          target_user_id AS "targetUserId",
          target_product_id AS "targetProductId",
          reporter_user_id AS "reporterUserId",
          reason,
          description,
          status,
          review_note AS "reviewNote",
          reviewed_by AS "reviewedBy",
          created_at AS "createdAt",
          updated_at AS "updatedAt"
        FROM reports
        ORDER BY created_at DESC
      `) : EMPTY_QUERY_RESULT),
      (selectedTables.has("moderationActions") ? query(`
        SELECT
          id,
          admin_username AS "adminUsername",
          action_type AS "actionType",
          target_user_id AS "targetUserId",
          target_product_id AS "targetProductId",
          reason,
          note,
          created_at AS "createdAt"
        FROM moderation_actions
        ORDER BY created_at DESC
      `) : EMPTY_QUERY_RESULT),
      (selectedTables.has("settings") ? query(`
        SELECT
          settings,
          updated_at AS "updatedAt",
          updated_by AS "updatedBy"
        FROM app_settings
        ORDER BY id ASC
        LIMIT 1
      `) : EMPTY_QUERY_RESULT)
    ]);

    return {
      categories: categoriesResult.rows.map((row) => ({
        ...row,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : ""
      })),
      users: usersResult.rows.map((row) => ({
        ...row,
        sharedPhoneViewerIds: parseJson(row.sharedPhoneViewerIds, []),
        whatsappVerifiedAt: row.whatsappVerifiedAt ? new Date(row.whatsappVerifiedAt).toISOString() : "",
        pendingWhatsappRequestedAt: row.pendingWhatsappRequestedAt ? new Date(row.pendingWhatsappRequestedAt).toISOString() : "",
        pendingWhatsappExpiresAt: row.pendingWhatsappExpiresAt ? new Date(row.pendingWhatsappExpiresAt).toISOString() : "",
        moderatedAt: row.moderatedAt ? new Date(row.moderatedAt).toISOString() : "",
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : "",
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : ""
      })),
      products: productsResult.rows.map((row) => {
        const images = parseJson(row.images, []);
        const mediaItems = normalizeProductMediaItems({
          image: row.image || "",
          images,
          mediaItems: parseJson(row.mediaItems, [])
        });
        return {
          ...row,
          images,
          imageAspectRatios: mediaItems
            .filter((item) => item.type === "image")
            .map((item) => Number(item.aspectRatio || 0)),
          mediaItems,
          viewedBy: parseJson(row.viewedBy, []),
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : "",
          updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : "",
          moderatedAt: row.moderatedAt ? new Date(row.moderatedAt).toISOString() : ""
        };
      }),
      sessions: sessionsResult.rows,
      orders: ordersResult.rows.map((row) => ({
        ...row,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : ""
      })),
        payments: paymentsResult.rows.map((row) => ({
          ...row,
          payerDetails: parseJson(row.payerDetails, {}),
          rawGatewayResponse: parseJson(row.rawGatewayResponse, null),
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : "",
          updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : ""
        })),
        messages: messagesResult.rows.map((row) => ({
          ...row,
          timestamp: row.timestamp ? new Date(row.timestamp).toISOString() : "",
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : "",
          updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : "",
          deliveredAt: row.deliveredAt ? new Date(row.deliveredAt).toISOString() : "",
          readAt: row.readAt ? new Date(row.readAt).toISOString() : ""
        })),
        notifications: notificationsResult.rows.map((row) => ({
          ...row,
          readAt: row.readAt ? new Date(row.readAt).toISOString() : "",
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : ""
        })),
        promotions: promotionsResult.rows.map((row) => ({
          ...row,
          startDate: row.startDate ? new Date(row.startDate).toISOString() : "",
          endDate: row.endDate ? new Date(row.endDate).toISOString() : "",
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : "",
          updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : "",
          approvedAt: row.approvedAt ? new Date(row.approvedAt).toISOString() : "",
          baselineViews: Number(row.baselineViews || 0),
          baselineLikes: Number(row.baselineLikes || 0),
          disabledAt: row.disabledAt ? new Date(row.disabledAt).toISOString() : ""
        })),
        reviews: reviewsResult.rows.map((row) => ({
          ...row,
          date: row.date ? new Date(row.date).toISOString() : ""
        })),
        reports: reportsResult.rows.map((row) => ({
          ...row,
          createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : "",
        updatedAt: row.updatedAt ? new Date(row.updatedAt).toISOString() : ""
      })),
      moderationActions: moderationActionsResult.rows.map((row) => ({
        ...row,
        createdAt: row.createdAt ? new Date(row.createdAt).toISOString() : ""
      })),
      settings: parseJson(settingsResult.rows[0]?.settings, {})
    };
  }

  async function readProductsPage(options = {}) {
    const requestedLimit = Number.parseInt(options.limit, 10);
    const requestedPage = Number.parseInt(options.page, 10);
    const requestedOffset = Number.parseInt(options.offset, 10);
    const requestedMaxLimit = Number.parseInt(options.maxLimit, 10);
    const maxLimit = Number.isFinite(requestedMaxLimit) && requestedMaxLimit > 0
      ? Math.min(Math.floor(requestedMaxLimit), 50)
      : 50;
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), maxLimit)
      : Math.min(12, maxLimit);
    const page = Number.isFinite(requestedPage) && requestedPage > 0 ? Math.floor(requestedPage) : 1;
    const offset = Number.isFinite(requestedOffset) && requestedOffset >= 0
      ? Math.floor(requestedOffset)
      : Math.max(0, (page - 1) * limit);
    const cursor = parseProductCursor(options.cursor);
    const { clauses, params: visibilityParams } = buildProductVisibilityClause({
      viewerUsername: options.viewerUsername,
      isStaffViewer: Boolean(options.isStaffViewer)
    });
    const filterParts = [...clauses];
    const filterParams = [...visibilityParams];
    if(options.productId) {
      filterParams.push(String(options.productId));
      filterParts.push('p.id = $'+filterParams.length);
    }
    const searchQuery = String(options.query || "").trim().slice(0, 120);
    const category = String(options.category || "").trim().slice(0, 80);
    const seller = String(options.seller || "").trim().slice(0, 80);
    let searchParamIndex = 0;

    if (searchQuery) {
      filterParams.push(searchQuery);
      searchParamIndex = filterParams.length;
      filterParts.push(`p.search_vector @@ plainto_tsquery('simple', $${searchParamIndex})`);
    }
    if (category && category !== "all") {
      filterParams.push(category, `${category}-%`);
      filterParts.push(`(category = $${filterParams.length - 1} OR category LIKE $${filterParams.length})`);
    }
    if (seller) {
      filterParams.push(seller);
      filterParts.push(`uploaded_by = $${filterParams.length}`);
    }

    const countWhereParts = [...filterParts];
    const itemWhereParts = [...filterParts];
    const countParams = [...filterParams];
    const itemParams = [...filterParams];

    if (cursor) {
      itemParams.push(cursor.createdAt, cursor.id);
      if (searchParamIndex) {
        itemWhereParts.push(`(
          ts_rank_cd(p.search_vector, plainto_tsquery('simple', $${searchParamIndex})),
          p.created_at,
          p.id
        ) < (
          COALESCE((
            SELECT ts_rank_cd(cursor_product.search_vector, plainto_tsquery('simple', $${searchParamIndex}))
            FROM products cursor_product
            WHERE cursor_product.id = $${itemParams.length}::text
          ), 0),
          $${itemParams.length - 1}::timestamptz,
          $${itemParams.length}::text
        )`);
      } else {
        itemWhereParts.push("(created_at, id) < ($" + (itemParams.length - 1) + "::timestamptz, $" + itemParams.length + "::text)");
      }
    }

    const itemWhereSql = itemWhereParts.length ? `WHERE ${itemWhereParts.join(" AND ")}` : "";
    const countWhereSql = countWhereParts.length ? `WHERE ${countWhereParts.join(" AND ")}` : "";
    const itemLimit = limit + 1;
    let itemsSql = `
      SELECT
        p.id,
        p.name,
        p.price::float8 AS price,
        p.shop,
        p.whatsapp,
        p.image,
        p.images,
        p.media_items AS "mediaItems",
        COALESCE((
          SELECT content_access.visibility
          FROM public_content_visibility content_access
          WHERE content_access.content_type = 'product' AND content_access.content_id = p.id
        ), 'public') AS visibility,
        p.uploaded_by AS "uploadedBy",
        p.category,
        p.status,
        p.availability,
        p.moderation_note AS "moderationNote",
        p.moderated_at AS "moderatedAt",
        p.moderated_by AS "moderatedBy",
        p.original_product_id AS "originalProductId",
        p.original_seller_id AS "originalSellerId",
        p.reseller_id AS "resellerId",
        p.resale_price::float8 AS "resalePrice",
        p.resold_status AS "resoldStatus",
        p.created_at AS "createdAt",
        p.updated_at AS "updatedAt",
        p.likes,
        p.views,
        p.viewed_by AS "viewedBy",
        ${searchParamIndex
          ? `ts_rank_cd(p.search_vector, plainto_tsquery('simple', $${searchParamIndex}))::float8`
          : "0::float8"} AS "searchRank",
        COALESCE(cpis.score, pis.score, 0)::float8 AS "intelligenceScore",
        COALESCE(pis.signals, '{}'::jsonb) AS "intelligenceSignals",
        COALESCE(csis.score, sis.score, 0)::float8 AS "sellerIntelligenceScore",
        COALESCE(attributed_supply.opportunity_id, '') AS "opportunityId",
        COALESCE(attributed_supply.response_id, '') AS "supplyResponseId",
        COALESCE(pds.total_demand, 0)::int AS "demandTotalDemand",
        COALESCE(pds.waiting_users, 0)::int AS "demandWaitingUsers",
        COALESCE(pds.restock_interest, 0)::int AS "demandRestockInterest",
        COALESCE(pds.demand_score, 0)::float8 AS "demandScore",
        COALESCE(pds.action_counts, '{}'::jsonb) AS "demandActionCounts",
        COALESCE(pds.top_colors, '[]'::jsonb) AS "demandTopColors",
        COALESCE(pds.top_sizes, '[]'::jsonb) AS "demandTopSizes",
        pds.last_demand_at AS "demandLastDemandAt"
      FROM products p
      LEFT JOIN product_demand_summaries pds ON pds.product_id = p.id
      LEFT JOIN product_intelligence_scores pis ON pis.product_id = p.id
      LEFT JOIN seller_intelligence_scores sis ON sis.seller_id = p.uploaded_by
      LEFT JOIN intelligence_entity_scores cpis ON cpis.entity_type='product' AND cpis.entity_key=p.id AND cpis.expires_at > NOW()
      LEFT JOIN intelligence_entity_scores csis ON csis.entity_type='seller' AND csis.entity_key=p.uploaded_by AND csis.expires_at > NOW()
      LEFT JOIN LATERAL (
        SELECT sr.response_id, sr.opportunity_id
        FROM supply_responses sr
        WHERE sr.product_id = p.id AND sr.status = 'active'
        ORDER BY sr.created_at DESC, sr.response_id DESC
        LIMIT 1
      ) attributed_supply ON TRUE
      ${itemWhereSql}
      ORDER BY ${searchParamIndex
        ? `"searchRank" DESC, p.created_at DESC, p.id DESC`
        : "p.created_at DESC, p.id DESC"}
      LIMIT $${itemParams.length + 1}
    `;
    if (!cursor) {
      itemParams.push(itemLimit, offset);
      itemsSql += ` OFFSET $${itemParams.length}`;
    } else {
      itemParams.push(itemLimit);
    }

    const countSql = `
      SELECT COUNT(*)::int AS total
      FROM products p
      ${countWhereSql}
    `;

    const productQuery = options.usePrimary ? queryPrimaryRead : readQuery;
    const [itemsResult, countResult] = await Promise.all([
      productQuery(itemsSql, itemParams),
      productQuery(countSql, countParams)
    ]);

    const rawItems = Array.isArray(itemsResult.rows) ? itemsResult.rows : [];
    const hasMore = rawItems.length > limit;
    const items = (hasMore ? rawItems.slice(0, limit) : rawItems)
      .map(normalizeProductRow)
      .filter(Boolean);
    const total = Number(countResult.rows[0]?.total || 0);
    const lastItem = items[items.length - 1] || null;
    const nextCursor = hasMore && lastItem?.createdAt && lastItem?.id
      ? `${lastItem.createdAt}|${lastItem.id}`
      : "";

    return {
      items,
      nextCursor,
      hasMore,
      total,
      page,
      limit
    };
  }

  async function readRediscoveryProducts(options = {}) {
    const audienceType = options.audienceType === "user" ? "user" : "session";
    const audienceKey = String(options.audienceKey || "").trim().slice(0, 64);
    const requestedLimit = Number.parseInt(options.limit, 10);
    const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
      ? Math.min(Math.floor(requestedLimit), 12)
      : 8;
    if (!/^[a-f0-9]{64}$/i.test(audienceKey)) return [];
    const access = buildProductVisibilityClause({
      viewerUsername: options.viewerUsername,
      isStaffViewer: false,
      parameterOffset: 2
    });
    const queryParams = [audienceType, audienceKey, ...access.params, limit];

    const result = await readQuery(
      `WITH eligible AS (
         SELECT DISTINCT ON (re.product_id)
                re.product_id, re.opportunity_id, re.supply_response_id,
                re.reason_code, re.eligible_at
         FROM rediscovery_eligibility re
         WHERE re.audience_type = $1 AND re.audience_key = $2
           AND re.status = 'eligible' AND re.expires_at > NOW()
           AND re.experiment_arm = 'treatment'
         ORDER BY re.product_id, re.eligible_at DESC, re.eligibility_id DESC
       )
       SELECT
         p.id, p.name, p.price::float8 AS price, p.shop, p.whatsapp,
         p.image, p.images, p.media_items AS "mediaItems",
         COALESCE((
           SELECT content_access.visibility
           FROM public_content_visibility content_access
           WHERE content_access.content_type = 'product' AND content_access.content_id = p.id
         ), 'public') AS visibility,
         p.uploaded_by AS "uploadedBy", p.category, p.status, p.availability,
         p.moderation_note AS "moderationNote", p.moderated_at AS "moderatedAt",
         p.moderated_by AS "moderatedBy", p.original_product_id AS "originalProductId",
         p.original_seller_id AS "originalSellerId", p.reseller_id AS "resellerId",
         p.resale_price::float8 AS "resalePrice", p.resold_status AS "resoldStatus",
         p.created_at AS "createdAt", p.updated_at AS "updatedAt",
         p.likes, p.views, p.viewed_by AS "viewedBy",
         COALESCE(cpis.score, pis.score, 0)::float8 AS "intelligenceScore",
         COALESCE(pis.signals, '{}'::jsonb) AS "intelligenceSignals",
         COALESCE(csis.score, sis.score, 0)::float8 AS "sellerIntelligenceScore",
         COALESCE(eligible.opportunity_id, '') AS "opportunityId",
         COALESCE(eligible.supply_response_id, '') AS "supplyResponseId",
         jsonb_build_array(COALESCE(eligible.reason_code, 'rediscovery')) AS "rediscoveryReasonCodes",
         COALESCE(pds.total_demand, 0)::int AS "demandTotalDemand",
         COALESCE(pds.waiting_users, 0)::int AS "demandWaitingUsers",
         COALESCE(pds.restock_interest, 0)::int AS "demandRestockInterest",
         COALESCE(pds.demand_score, 0)::float8 AS "demandScore",
         COALESCE(pds.action_counts, '{}'::jsonb) AS "demandActionCounts",
         COALESCE(pds.top_colors, '[]'::jsonb) AS "demandTopColors",
         COALESCE(pds.top_sizes, '[]'::jsonb) AS "demandTopSizes",
         pds.last_demand_at AS "demandLastDemandAt"
       FROM eligible
       LEFT JOIN products p ON p.id = eligible.product_id
       LEFT JOIN product_demand_summaries pds ON pds.product_id = p.id
       LEFT JOIN product_intelligence_scores pis ON pis.product_id = p.id
       LEFT JOIN seller_intelligence_scores sis ON sis.seller_id = p.uploaded_by
       LEFT JOIN intelligence_entity_scores cpis ON cpis.entity_type='product' AND cpis.entity_key=p.id AND cpis.expires_at > NOW()
       LEFT JOIN intelligence_entity_scores csis ON csis.entity_type='seller' AND csis.entity_key=p.uploaded_by AND csis.expires_at > NOW()
       WHERE p.id IS NOT NULL
         AND ${access.clauses.length ? access.clauses.join(" AND ") : "p.status = 'approved'"}
         AND p.availability IN ('available', 'reserved')
       ORDER BY eligible.eligible_at DESC, p.created_at DESC, p.id DESC
       LIMIT $${queryParams.length}`,
      queryParams
    );
    return (result.rows || []).map(normalizeProductRow).filter(Boolean);
  }

  async function readUserLocalePreference(username = "") {
    const result = await query(
      `SELECT language,
              use_device_language AS "useDeviceLanguage",
              currency,
              timezone,
              row_version AS "rowVersion",
              updated_at AS "updatedAt"
       FROM user_locale_preferences
       WHERE username = $1`,
      [String(username || "")]
    );
    const row = result.rows?.[0];
    return row ? {
      language: row.language || "",
      useDeviceLanguage: row.useDeviceLanguage !== false,
      currency: row.currency || "",
      timezone: row.timezone || "",
      rowVersion: Number(row.rowVersion || 0),
      updatedAt: toISOString(row.updatedAt)
    } : null;
  }

  async function saveUserLocalePreference(username = "", preference = {}, options = {}) {
    const expectedVersion = Math.max(0, Number(options.expectedRowVersion || 0));
    const result = await query(
      `INSERT INTO user_locale_preferences (
         username, language, use_device_language, currency, timezone,
         row_version, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, 1, NOW(), NOW())
       ON CONFLICT (username) DO UPDATE SET
         language = EXCLUDED.language,
         use_device_language = EXCLUDED.use_device_language,
         currency = EXCLUDED.currency,
         timezone = EXCLUDED.timezone,
         row_version = user_locale_preferences.row_version + 1,
         updated_at = NOW()
       WHERE $6::bigint = 0
          OR user_locale_preferences.row_version = $6::bigint
       RETURNING language,
                 use_device_language AS "useDeviceLanguage",
                 currency,
                 timezone,
                 row_version AS "rowVersion",
                 updated_at AS "updatedAt"`,
      [
        String(username || ""),
        preference.language || "",
        preference.useDeviceLanguage !== false,
        preference.currency || "",
        preference.timezone || "",
        expectedVersion
      ]
    );
    const row = result.rows?.[0];
    return row ? {
      updated: true,
      conflict: false,
      preference: {
        language: row.language || "",
        useDeviceLanguage: row.useDeviceLanguage !== false,
        currency: row.currency || "",
        timezone: row.timezone || "",
        rowVersion: Number(row.rowVersion || 0),
        updatedAt: toISOString(row.updatedAt)
      }
    } : { updated: false, conflict: expectedVersion > 0, preference: null };
  }

  async function appendAuditLog(entry) {
    await query(
      "INSERT INTO audit_logs (time, event, entry) VALUES ($1, $2, $3::jsonb)",
      [entry.time || new Date().toISOString(), entry.event || "unknown", JSON.stringify(entry)]
    );
  }

  async function incrementSocialAnalytics(eventName = "", options = {}) {
    const safeEventName = String(eventName || "").trim().toLowerCase();
    if (!SOCIAL_ANALYTICS_EVENTS.has(safeEventName)) {
      return { recorded: false, code: "unsupported_event" };
    }
    const safeSource = String(options.source || "organic")
      .trim().toLowerCase().replace(/[^a-z0-9_-]+/g, "_").slice(0, 40) || "organic";
    const safeCount = Math.max(0, Math.min(Number(options.count || 1) || 0, 100));
    if (!safeCount) return { recorded: false, code: "empty_count" };
    await query(
      `INSERT INTO social_analytics_daily (event_date, event_name, source, event_count, updated_at)
       VALUES (CURRENT_DATE, $1, $2, $3, NOW())
       ON CONFLICT (event_date, event_name, source) DO UPDATE
       SET event_count = social_analytics_daily.event_count + EXCLUDED.event_count,
           updated_at = NOW()`,
      [safeEventName, safeSource, safeCount]
    );
    return { recorded: true, privacy: "aggregate-only" };
  }

  async function readSocialAnalyticsSummary(options = {}) {
    const windowDays = Math.max(1, Math.min(Number(options.windowDays || 30) || 30, 365));
    const result = await query(
      `SELECT event_name AS "eventName", COALESCE(SUM(event_count), 0)::bigint AS count
       FROM social_analytics_daily
       WHERE event_date >= CURRENT_DATE - ($1::int - 1)
       GROUP BY event_name`,
      [windowDays]
    );
    const events = Object.fromEntries(Array.from(SOCIAL_ANALYTICS_EVENTS, (eventName) => [eventName, 0]));
    (result.rows || []).forEach((row) => {
      if (SOCIAL_ANALYTICS_EVENTS.has(row.eventName)) events[row.eventName] = Number(row.count || 0);
    });
    return {
      schemaVersion: "social-analytics-v1",
      privacy: "aggregate-only",
      windowDays,
      events
    };
  }

  async function appendIntelligenceEvent(event, _legacyScores = {}) {
    return withTransaction((client) => persistIntelligenceEvent(client, event));
  }

  async function pruneIntelligenceScorePersistence() {
    return pruneIntelligenceScoreState({ query });
  }

  async function enqueueIntelligenceEvent(event, scores = {}) {
    const result = await query(
      `INSERT INTO intelligence_event_queue (
        event_id, event_payload, score_payload, status, available_at, updated_at
      ) VALUES ($1, $2::jsonb, $3::jsonb, 'pending', NOW(), NOW())
      ON CONFLICT (event_id) DO NOTHING`,
      [
        event.eventId,
        JSON.stringify(event || {}),
        JSON.stringify(scores || {})
      ]
    );
    return { enqueued: Number(result.rowCount || 0) > 0 };
  }

  async function claimIntelligenceQueueBatch(options = {}) {
    const limit = Math.max(1, Math.min(Number(options.limit || 25) || 25, 100));
    const workerId = String(options.workerId || "winga-intelligence-worker").slice(0, 120);
    const result = await query(
      `WITH next_jobs AS (
        SELECT queue_id
        FROM intelligence_event_queue
        WHERE status IN ('pending', 'failed')
          AND available_at <= NOW()
        ORDER BY queue_id ASC
        LIMIT $1
        FOR UPDATE SKIP LOCKED
      )
      UPDATE intelligence_event_queue q
      SET status = 'processing',
          attempts = q.attempts + 1,
          locked_at = NOW(),
          locked_by = $2,
          updated_at = NOW()
      FROM next_jobs
      WHERE q.queue_id = next_jobs.queue_id
      RETURNING
        q.queue_id AS "queueId",
        q.event_id AS "eventId",
        q.event_payload AS "event",
        q.score_payload AS "scores",
        q.attempts`,
      [limit, workerId]
    );
    return result.rows.map((row) => ({
      queueId: Number(row.queueId || 0),
      eventId: row.eventId,
      event: row.event || {},
      scores: row.scores || {},
      attempts: Number(row.attempts || 0)
    }));
  }

  async function completeIntelligenceQueueItem(queueId) {
    await query(
      `UPDATE intelligence_event_queue
       SET status = 'completed',
           processed_at = NOW(),
           locked_at = NULL,
           locked_by = '',
           last_error = '',
           updated_at = NOW()
       WHERE queue_id = $1`,
      [Number(queueId || 0)]
    );
  }

  async function failIntelligenceQueueItem(queueId, error, options = {}) {
    const attempts = Math.max(1, Number(options.attempts || 1) || 1);
    const maxAttempts = Math.max(1, Number(options.maxAttempts || 12) || 12);
    const backoffSeconds = Math.min(3600, Math.max(5, attempts * attempts * 10));
    const terminal = attempts >= maxAttempts;
    await query(
      `UPDATE intelligence_event_queue
       SET status = $2,
           available_at = CASE WHEN $2 = 'failed' THEN NOW() + ($3 || ' seconds')::interval ELSE available_at END,
           locked_at = NULL,
           locked_by = '',
           last_error = $4,
           updated_at = NOW()
       WHERE queue_id = $1`,
      [
        Number(queueId || 0),
        terminal ? "dead" : "failed",
        String(backoffSeconds),
        String(error?.message || error || "unknown").slice(0, 500)
      ]
    );
  }

  async function readIntelligenceQueueJobs(options = {}) {
    const allowedStatuses = new Set(["pending", "processing", "failed", "dead", "completed"]);
    const statuses = (Array.isArray(options.statuses) ? options.statuses : ["failed", "dead"])
      .map((status) => String(status || "").trim().toLowerCase())
      .filter((status) => allowedStatuses.has(status));
    const safeStatuses = statuses.length ? Array.from(new Set(statuses)) : ["failed", "dead"];
    const limit = Math.max(1, Math.min(Number(options.limit || 50) || 50, 100));
    const cursor = Number(options.cursor || 0) || 0;
    const params = [safeStatuses, limit + 1];
    const cursorClause = cursor > 0 ? "AND queue_id < $3" : "";
    if (cursor > 0) {
      params.push(cursor);
    }
    const result = await query(
      `SELECT
         queue_id,
         event_id,
         status,
         attempts,
         available_at,
         locked_at,
         locked_by,
         processed_at,
         last_error,
         created_at,
         updated_at,
         event_payload->>'eventType' AS event_type,
         event_payload->>'productId' AS product_id,
         event_payload->>'sellerId' AS seller_id,
         event_payload->>'sourceEvent' AS source_event
       FROM intelligence_event_queue
       WHERE status = ANY($1::text[])
       ${cursorClause}
       ORDER BY queue_id DESC
       LIMIT $2`,
      params
    );
    const rows = result.rows || [];
    const items = rows.slice(0, limit).map((row) => ({
      queueId: Number(row.queue_id || 0),
      eventId: row.event_id || "",
      eventType: row.event_type || "",
      sourceEvent: row.source_event || "",
      productId: row.product_id || "",
      sellerId: row.seller_id || "",
      status: row.status || "",
      attempts: Number(row.attempts || 0),
      availableAt: row.available_at || null,
      lockedAt: row.locked_at || null,
      lockedBy: row.locked_by || "",
      processedAt: row.processed_at || null,
      lastError: String(row.last_error || "").slice(0, 500),
      createdAt: row.created_at || null,
      updatedAt: row.updated_at || null
    }));
    return {
      items,
      hasMore: rows.length > limit,
      nextCursor: rows.length > limit ? String(items[items.length - 1]?.queueId || "") : "",
      statuses: safeStatuses
    };
  }

  async function retryIntelligenceQueueItems(queueIds = []) {
    const safeIds = Array.from(new Set((Array.isArray(queueIds) ? queueIds : [])
      .map((queueId) => Number(queueId || 0))
      .filter((queueId) => Number.isInteger(queueId) && queueId > 0)))
      .slice(0, 100);
    if (!safeIds.length) {
      return { retried: 0 };
    }
    const result = await query(
      `UPDATE intelligence_event_queue
       SET status = 'pending',
           attempts = 0,
           available_at = NOW(),
           locked_at = NULL,
           locked_by = '',
           processed_at = NULL,
           last_error = '',
           updated_at = NOW()
       WHERE queue_id = ANY($1::bigint[])
         AND status IN ('failed', 'dead')`,
      [safeIds]
    );
    return { retried: Number(result.rowCount || 0), requested: safeIds.length };
  }

  async function markIntelligenceQueueItemsDead(queueIds = [], reason = "") {
    const safeIds = Array.from(new Set((Array.isArray(queueIds) ? queueIds : [])
      .map((queueId) => Number(queueId || 0))
      .filter((queueId) => Number.isInteger(queueId) && queueId > 0)))
      .slice(0, 100);
    if (!safeIds.length) {
      return { markedDead: 0 };
    }
    const safeReason = String(reason || "Manually marked dead by ops").slice(0, 500);
    const result = await query(
      `UPDATE intelligence_event_queue
       SET status = 'dead',
           locked_at = NULL,
           locked_by = '',
           last_error = $2,
           updated_at = NOW()
       WHERE queue_id = ANY($1::bigint[])
         AND status IN ('pending', 'failed', 'processing')`,
      [safeIds, safeReason]
    );
    return { markedDead: Number(result.rowCount || 0), requested: safeIds.length };
  }

  async function readIntelligenceQueueHealth() {
    const metrics = await query(
      `SELECT
         (SELECT COUNT(*)::int FROM intelligence_event_queue WHERE status = 'pending') AS pending,
         (SELECT COUNT(*)::int FROM intelligence_event_queue WHERE status = 'processing') AS processing,
         (SELECT COUNT(*)::int FROM intelligence_event_queue WHERE status = 'failed') AS failed,
         (SELECT COUNT(*)::int FROM intelligence_event_queue WHERE status = 'completed') AS completed,
         (SELECT COUNT(*)::int FROM intelligence_event_queue WHERE status = 'dead') AS dead,
         COALESCE(EXTRACT(EPOCH FROM (NOW() - (
           SELECT created_at
           FROM intelligence_event_queue
           WHERE status = 'pending'
           ORDER BY created_at ASC
           LIMIT 1
         )))::int, 0) AS oldest_pending_age_seconds,
         COALESCE(EXTRACT(EPOCH FROM (NOW() - (
           SELECT updated_at
           FROM intelligence_event_queue
           WHERE status = 'failed'
           ORDER BY updated_at ASC
           LIMIT 1
         )))::int, 0) AS oldest_failed_age_seconds,
         COALESCE(EXTRACT(EPOCH FROM (NOW() - (
           SELECT locked_at
           FROM intelligence_event_queue
           WHERE status = 'processing'
             AND locked_at IS NOT NULL
           ORDER BY locked_at ASC
           LIMIT 1
         )))::int, 0) AS oldest_processing_age_seconds,
         COALESCE(EXTRACT(EPOCH FROM (NOW() - (
           SELECT processed_at
           FROM intelligence_event_queue
           WHERE status = 'completed'
             AND processed_at IS NOT NULL
           ORDER BY processed_at DESC
           LIMIT 1
         )))::int, 0) AS seconds_since_last_completed,
         (
           SELECT processed_at
           FROM intelligence_event_queue
           WHERE status = 'completed'
             AND processed_at IS NOT NULL
           ORDER BY processed_at DESC
           LIMIT 1
         ) AS last_completed_at,
         (
           SELECT updated_at
           FROM intelligence_event_queue
           ORDER BY updated_at DESC
           LIMIT 1
         ) AS last_changed_at,
         COALESCE((SELECT MAX(attempts)::int FROM intelligence_event_queue), 0) AS max_attempts_seen`
    );
    const metricRow = metrics.rows[0] || {};
    return {
      pending: Number(metricRow.pending || 0),
      processing: Number(metricRow.processing || 0),
      failed: Number(metricRow.failed || 0),
      completed: Number(metricRow.completed || 0),
      dead: Number(metricRow.dead || 0),
      oldestPendingAgeSeconds: Number(metricRow.oldest_pending_age_seconds || 0),
      oldestFailedAgeSeconds: Number(metricRow.oldest_failed_age_seconds || 0),
      oldestProcessingAgeSeconds: Number(metricRow.oldest_processing_age_seconds || 0),
      secondsSinceLastCompleted: Number(metricRow.seconds_since_last_completed || 0),
      lastCompletedAt: metricRow.last_completed_at || null,
      lastChangedAt: metricRow.last_changed_at || null,
      maxAttemptsSeen: Number(metricRow.max_attempts_seen || 0)
    };
  }

  async function recoverStaleIntelligenceQueueJobs(options = {}) {
    const staleSeconds = Math.max(60, Math.min(Number(options.staleSeconds || 300) || 300, 86400));
    const result = await query(
      `UPDATE intelligence_event_queue
       SET status = 'failed',
           available_at = NOW(),
           locked_at = NULL,
           locked_by = '',
           last_error = 'Recovered stale processing job',
           updated_at = NOW()
       WHERE status = 'processing'
         AND locked_at < NOW() - ($1 || ' seconds')::interval`,
      [String(staleSeconds)]
    );
    return { recovered: Number(result.rowCount || 0) };
  }

  async function pruneCompletedIntelligenceQueueJobs(options = {}) {
    const retentionHours = Math.max(1, Math.min(Number(options.retentionHours || 72) || 72, 24 * 90));
    const result = await query(
      `DELETE FROM intelligence_event_queue
       WHERE status = 'completed'
         AND processed_at < NOW() - ($1 || ' hours')::interval`,
      [String(retentionHours)]
    );
    return { pruned: Number(result.rowCount || 0) };
  }

  async function pruneIntelligenceRawEvents(options = {}) {
    const intelligenceDays = Math.max(7, Math.min(Number(options.intelligenceDays || 180) || 180, 3650));
    const demandDays = Math.max(30, Math.min(Number(options.demandDays || 730) || 730, 3650));
    const searchDays = Math.max(7, Math.min(Number(options.searchDays || 365) || 365, 3650));
    const [intelligence, demand, search] = await Promise.all([
      query(
        `DELETE FROM intelligence_events
         WHERE happened_at < NOW() - ($1 || ' days')::interval`,
        [String(intelligenceDays)]
      ),
      query(
        `DELETE FROM demand_events
         WHERE created_at < NOW() - ($1 || ' days')::interval`,
        [String(demandDays)]
      ),
      query(
        `DELETE FROM search_demand_events
         WHERE happened_at < NOW() - ($1 || ' days')::interval`,
        [String(searchDays)]
      )
    ]);
    return {
      intelligenceEvents: Number(intelligence.rowCount || 0),
      demandEvents: Number(demand.rowCount || 0),
      searchDemandEvents: Number(search.rowCount || 0),
      retentionDays: {
        intelligence: intelligenceDays,
        demand: demandDays,
        search: searchDays
      }
    };
  }

  async function recordProductAction(productId, username, action, options = {}) {
    const safeProductId = String(productId || "").trim().slice(0, 80);
    const safeUsername = String(username || "").trim().slice(0, 40);
    const safeAction = String(action || "").trim().toLowerCase();
    if (!safeProductId || !safeUsername || !["like", "view"].includes(safeAction)) {
      return null;
    }

    const formatResult = (row, extra = {}) => row ? {
      likes: Number(row.likes || 0),
      views: Number(row.views || 0),
      viewedBy: parseJson(row.viewedBy, []),
      updatedAt: toISOString(row.updatedAt),
      rowVersion: Number(row.rowVersion || 0),
      ...extra
    } : null;

    if (safeAction === "like") {
      const desiredLiked = options?.liked !== false;
      return withTransaction(async (client) => {
        const reactionResult = desiredLiked
          ? await client.query(
              `INSERT INTO product_likes (product_id, user_id)
               VALUES ($1, $2)
               ON CONFLICT (product_id, user_id) DO NOTHING
               RETURNING product_id`,
              [safeProductId, safeUsername]
            )
          : await client.query(
              `DELETE FROM product_likes
               WHERE product_id = $1 AND user_id = $2
               RETURNING product_id`,
              [safeProductId, safeUsername]
            );
        const changed = Number(reactionResult.rowCount || 0) > 0;
        const productResult = changed
          ? await client.query(
              `UPDATE products
               SET likes = GREATEST(likes + $2, 0),
                   updated_at = NOW(),
                   row_version = row_version + 1
               WHERE id = $1
               RETURNING likes, views, viewed_by AS "viewedBy",
                         updated_at AS "updatedAt", row_version AS "rowVersion"`,
              [safeProductId, desiredLiked ? 1 : -1]
            )
          : await client.query(
              `SELECT likes, views, viewed_by AS "viewedBy",
                      updated_at AS "updatedAt", row_version AS "rowVersion"
               FROM products
               WHERE id = $1`,
              [safeProductId]
            );
        return formatResult(productResult.rows?.[0], { changed, liked: desiredLiked });
      });
    }

    const result = await query(
      `UPDATE products
       SET views = views + 1,
           viewed_by = COALESCE(viewed_by, '[]'::jsonb) || to_jsonb($2::text),
           updated_at = NOW(),
           row_version = row_version + 1
       WHERE id = $1
         AND NOT (COALESCE(viewed_by, '[]'::jsonb) ? $2)
       RETURNING
         likes,
         views,
         viewed_by AS "viewedBy",
         updated_at AS "updatedAt",
         row_version AS "rowVersion"`,
      [safeProductId, safeUsername]
    );
    const row = result.rows?.[0];
    if (row) {
      return formatResult(row, { changed: true });
    }
    const current = await query(
      `SELECT likes, views, viewed_by AS "viewedBy",
              updated_at AS "updatedAt", row_version AS "rowVersion"
       FROM products
       WHERE id = $1`,
      [safeProductId]
    );
    return formatResult(current.rows?.[0], { changed: false });
  }

  async function recordAnonymousProductView(productId, audienceKey) {
    const safeProductId = String(productId || "").trim().slice(0, 80);
    const safeAudienceKey = String(audienceKey || "").trim().slice(0, 64);
    if (!safeProductId || !safeAudienceKey) return null;
    return withTransaction(async (client) => {
      const viewResult = await client.query(
        `INSERT INTO anonymous_product_views (product_id, audience_key)
         VALUES ($1, $2)
         ON CONFLICT (product_id, audience_key) DO NOTHING
         RETURNING product_id`,
        [safeProductId, safeAudienceKey]
      );
      const changed = Number(viewResult.rowCount || 0) > 0;
      const productResult = changed
        ? await client.query(
            `UPDATE products
             SET views = views + 1, updated_at = NOW(), row_version = row_version + 1
             WHERE id = $1
             RETURNING likes, views, viewed_by AS "viewedBy",
                       updated_at AS "updatedAt", row_version AS "rowVersion"`,
            [safeProductId]
          )
        : await client.query(
            `SELECT likes, views, viewed_by AS "viewedBy",
                    updated_at AS "updatedAt", row_version AS "rowVersion"
             FROM products WHERE id = $1`,
            [safeProductId]
          );
      const row = productResult.rows?.[0];
      if (!row) return null;
      return {
        likes: Number(row.likes || 0),
        views: Number(row.views || 0),
        viewedBy: parseJson(row.viewedBy, []),
        updatedAt: toISOString(row.updatedAt),
        rowVersion: Number(row.rowVersion || 0),
        changed
      };
    });
  }

  function getProductWriteValues(product = {}) {
    return [
      product.name,
      product.price,
      product.shop,
      product.whatsapp,
      product.image,
      stringifyJson(product.images, []),
      product.uploadedBy,
      product.category,
      product.status || "approved",
      product.availability || "available",
      product.moderationNote || "",
      product.moderatedAt || null,
      product.moderatedBy || "",
      product.originalProductId || "",
      product.originalSellerId || "",
      product.resellerId || "",
      product.resalePrice ?? null,
      product.resoldStatus || "original",
      product.createdAt || new Date().toISOString(),
      product.updatedAt || new Date().toISOString(),
      Number(product.likes || 0),
      Number(product.views || 0),
      stringifyJson(product.viewedBy, []),
      stringifyJson(normalizeProductMediaItems(product), [])
    ];
  }

  async function upsertProductCategory(client, product = {}) {
    const category = String(product.category || "").trim().slice(0, 60);
    if (!category) return;
    await client.query(
      `INSERT INTO categories (value, label, created_at)
       VALUES ($1, $1, NOW())
       ON CONFLICT (value) DO NOTHING`,
      [category]
    );
  }

  async function upsertContentVisibility(client, contentType, contentId, ownerUsername, visibility) {
    const safeType = contentType === "review" ? "review" : "product";
    const safeVisibility = ["public", "followers", "private"].includes(String(visibility || "").toLowerCase())
      ? String(visibility).toLowerCase()
      : "public";
    await client.query(
      `INSERT INTO public_content_visibility (
         content_type, content_id, owner_username, visibility, created_at, updated_at, row_version
       ) VALUES ($1, $2, $3, $4, NOW(), NOW(), 1)
       ON CONFLICT (content_type, content_id) DO UPDATE SET
         visibility = EXCLUDED.visibility,
         updated_at = NOW(),
         row_version = public_content_visibility.row_version + 1
       WHERE public_content_visibility.owner_username = EXCLUDED.owner_username
       RETURNING row_version AS "rowVersion"`,
      [safeType, String(contentId || ""), String(ownerUsername || ""), safeVisibility]
    );
    return safeVisibility;
  }

  async function insertNewReelFollowerNotifications(client, product = {}) {
    const mediaItems = normalizeProductMediaItems(product);
    const isReel = String(product.category || "").trim().toLowerCase() === "reels"
      || mediaItems.some((item) => item.type === "video");
    const visibility = ["public", "followers", "private"].includes(String(product.visibility || "").toLowerCase())
      ? String(product.visibility).toLowerCase()
      : "public";
    if (!isReel || visibility === "private" || product.status !== "approved" || !product.id || !product.uploadedBy) {
      return [];
    }
    const channelId = `creator:${String(product.uploadedBy).slice(0, 40)}:reels`;
    const result = await client.query(
      `WITH eligible_followers AS (
         SELECT follow.follower_username
         FROM user_follows follow
         JOIN users recipient ON recipient.username = follow.follower_username
         WHERE follow.followed_username = $1
           AND follow.status = 'active'
           AND recipient.status = 'active'
           AND NOT EXISTS (
             SELECT 1 FROM user_blocks blocked
             WHERE (blocked.blocker_username = follow.follower_username AND blocked.blocked_username = $1)
                OR (blocked.blocker_username = $1 AND blocked.blocked_username = follow.follower_username)
           )
           AND NOT EXISTS (
             SELECT 1 FROM notifications recent
             WHERE recent.user_id = follow.follower_username
               AND recent.type = 'content'
               AND recent.conversation_id = $3
               AND recent.created_at > NOW() - INTERVAL '6 hours'
           )
           AND (
             SELECT COUNT(*) FROM notifications recipient_recent
             WHERE recipient_recent.user_id = follow.follower_username
               AND recipient_recent.type = 'content'
               AND recipient_recent.created_at > NOW() - INTERVAL '24 hours'
           ) < $5
         ORDER BY follow.created_at ASC, follow.follower_username ASC
         LIMIT 100
       )
       INSERT INTO notifications (
         id, user_id, actor_username, type, message_id, conversation_id, title, body,
         is_read, read_at, created_at, row_version
       )
       SELECT
         'reel:' || MD5($2 || ':' || eligible.follower_username),
         eligible.follower_username,
         $1,
         'content',
         $2,
         $3,
         'Reel mpya kutoka ' || $1,
         $4,
         FALSE,
         NULL,
         NOW(),
         1
       FROM eligible_followers eligible
       ON CONFLICT (id) DO NOTHING
       RETURNING id, user_id AS "userId", actor_username AS "actorUsername", type, message_id AS "messageId",
         conversation_id AS "conversationId", title, body, is_read AS "isRead",
         read_at AS "readAt", created_at AS "createdAt"`,
      [
        String(product.uploadedBy), String(product.id), channelId,
        String(product.name || "Reel").slice(0, 120), SOCIAL_CONTENT_NOTIFICATION_DAILY_LIMIT
      ]
    );
    return result.rows || [];
  }

  function getProductVideoProviderIds(product = {}) {
    return normalizeProductMediaItems(product)
      .filter((item) => item.type === "video")
      .map((item) => String(item.providerId || "").trim())
      .filter(Boolean);
  }

  async function claimProductVideos(client, product = {}) {
    const providerIds = getProductVideoProviderIds(product);
    const claimedVideos = new Map();
    for (const providerId of providerIds) {
      const claim = await client.query(
        `UPDATE video_upload_intents
         SET claimed_at = CASE WHEN product_id IS NULL THEN NOW() ELSE claimed_at END,
           product_id = $3, updated_at = NOW(), row_version = row_version + 1
         WHERE provider_id = $1 AND seller_id = $2 AND status = 'ready'
           AND (product_id IS NULL OR product_id = $3)
         RETURNING provider_id AS "providerId", status,
           moderation_status AS "moderationStatus", poster_url AS "posterUrl",
           duration, width, height, mime_type AS "mimeType"`,
        [providerId, product.uploadedBy, product.id]
      );
      if (!claim.rowCount) {
        const error = new Error("Video is not ready, is owned by another seller, or is already attached.");
        error.code = "VIDEO_CLAIM_REJECTED";
        throw error;
      }
      const row = claim.rows?.[0] || {};
      const width = Math.max(0, Number(row.width || 0) || 0);
      const height = Math.max(0, Number(row.height || 0) || 0);
      claimedVideos.set(providerId, {
        status: String(row.status || "ready"),
        moderationStatus: String(row.moderationStatus || "approved"),
        posterUrl: String(row.posterUrl || ""),
        thumbnailUrl: String(row.posterUrl || ""),
        duration: Math.max(0, Number(row.duration || 0) || 0),
        width,
        height,
        aspectRatio: width > 0 && height > 0 ? width / height : 0,
        mimeType: String(row.mimeType || "").trim().toLowerCase()
      });
    }
    return claimedVideos;
  }

  function applyClaimedVideoMetadata(product = {}, claimedVideos = new Map()) {
    if (!claimedVideos.size) return product;
    return {
      ...product,
      mediaItems: normalizeProductMediaItems(product).map((item) => (
        item.type === "video" && claimedVideos.has(item.providerId)
          ? { ...item, ...claimedVideos.get(item.providerId) }
          : item
      ))
    };
  }
  async function releaseRemovedProductVideos(client, productId, retainedProviderIds = []) {
    await client.query(
      `UPDATE video_upload_intents
       SET product_id = NULL, claimed_at = NULL, updated_at = NOW(), row_version = row_version + 1
       WHERE product_id = $1 AND NOT (provider_id = ANY($2::text[]))`,
      [productId, retainedProviderIds]
    );
  }

  async function createProduct(product = {}) {
    return withTransaction(async (client) => {
      await upsertProductCategory(client, product);
      const claimedVideos = await claimProductVideos(client, product);
      const productForWrite = applyClaimedVideoMetadata(product, claimedVideos);
      const values = getProductWriteValues(productForWrite);
      const result = await client.query(
        `INSERT INTO products (
           id, name, price, shop, whatsapp, image, images, uploaded_by, category,
           status, availability, moderation_note, moderated_at, moderated_by,
           original_product_id, original_seller_id, reseller_id, resale_price,
           resold_status, created_at, updated_at, likes, views, viewed_by, media_items, row_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9,
           $10, $11, $12, $13, $14, $15, $16, $17, $18,
           $19, $20, $21, $22, $23, $24::jsonb, $25::jsonb, 1
         )
         RETURNING row_version AS "rowVersion"`,
        [product.id, ...values]
      );
      await upsertContentVisibility(client, "product", product.id, product.uploadedBy, product.visibility);
      const followerNotifications = await insertNewReelFollowerNotifications(client, productForWrite);
      return {
        created: true,
        rowVersion: Number(result.rows?.[0]?.rowVersion || 1),
        followerNotifications
      };
    });
  }

  async function updateProduct(productId, ownerUsername, product = {}, options = {}) {
    return withTransaction(async (client) => {
      await upsertProductCategory(client, product);
      const claimedVideos = await claimProductVideos(client, { ...product, id: productId, uploadedBy: ownerUsername });
      const productForWrite = applyClaimedVideoMetadata(product, claimedVideos);
      const values = getProductWriteValues(productForWrite);
      const expectedVersion = Number(options.expectedRowVersion || 0);
      const result = await client.query(
        `UPDATE products
         SET name = $3, price = $4, shop = $5, whatsapp = $6, image = $7,
             images = $8::jsonb, uploaded_by = $9, category = $10, status = $11,
             availability = $12, moderation_note = $13, moderated_at = $14,
             moderated_by = $15, original_product_id = $16, original_seller_id = $17,
             reseller_id = $18, resale_price = $19, resold_status = $20,
             created_at = $21, updated_at = $22, likes = $23, views = $24,
             viewed_by = $25::jsonb, media_items = $26::jsonb, row_version = row_version + 1
         WHERE id = $1 AND uploaded_by = $2
           AND ($27::bigint = 0 OR row_version = $27::bigint)
         RETURNING row_version AS "rowVersion"`,
        [productId, ownerUsername, ...values, expectedVersion]
      );
      if (!result.rowCount) {
        return { updated: false, conflict: expectedVersion > 0, rowVersion: 0 };
      }
      await upsertContentVisibility(client, "product", productId, ownerUsername, product.visibility);
      await releaseRemovedProductVideos(client, productId, getProductVideoProviderIds(product));
      return { updated: true, conflict: false, rowVersion: Number(result.rows?.[0]?.rowVersion || 0) };
    });
  }

  async function updateProductImageMediaMetadata(productId, imageUrl, metadata = {}) {
    const safeProductId = String(productId || "").trim();
    const safeImageUrl = String(imageUrl || "").trim();
    const width = Math.max(0, Math.floor(Number(metadata.width || 0) || 0));
    const height = Math.max(0, Math.floor(Number(metadata.height || 0) || 0));
    const aspectRatio = Number(metadata.aspectRatio || (width > 0 && height > 0 ? width / height : 0));
    if (!safeProductId || !safeImageUrl || !width || !height
      || !Number.isFinite(aspectRatio) || aspectRatio <= 0.2 || aspectRatio >= 5) {
      return { updated: false, rowVersion: 0 };
    }
    const result = await query(
      `UPDATE products
       SET media_items = COALESCE((
         SELECT jsonb_agg(
           CASE WHEN item->>'type' = 'image'
             AND item->>'url' = $2
             AND COALESCE(NULLIF(item->>'aspectRatio', '')::double precision, 0) <= 0
             THEN item || jsonb_build_object(
               'width', $3::int,
               'height', $4::int,
               'aspectRatio', $5::double precision
             )
             ELSE item END
           ORDER BY ordinal
         )
         FROM jsonb_array_elements(media_items) WITH ORDINALITY AS entries(item, ordinal)
       ), media_items),
       row_version = row_version + 1
       WHERE id = $1
         AND EXISTS (
           SELECT 1 FROM jsonb_array_elements(media_items) AS entry(item)
           WHERE item->>'type' = 'image'
             AND item->>'url' = $2
             AND COALESCE(NULLIF(item->>'aspectRatio', '')::double precision, 0) <= 0
         )
       RETURNING row_version AS "rowVersion"`,
      [safeProductId, safeImageUrl, width, height, Number(aspectRatio.toFixed(6))]
    );
    return result.rowCount
      ? { updated: true, rowVersion: Number(result.rows?.[0]?.rowVersion || 0) }
      : { updated: false, rowVersion: 0 };
  }

  async function deleteProduct(productId, ownerUsername) {
    return withTransaction(async (client) => {
      const owned = await client.query(
        "SELECT id FROM products WHERE id = $1 AND uploaded_by = $2 FOR UPDATE",
        [productId, ownerUsername]
      );
      if (!owned.rowCount) return { deleted: false };
      await client.query(
        `UPDATE video_upload_intents
         SET product_id = NULL, claimed_at = NULL, updated_at = NOW(), row_version = row_version + 1
         WHERE product_id = $1`,
        [productId]
      );
      await client.query(
        "DELETE FROM public_content_visibility WHERE content_type = 'product' AND content_id = $1 AND owner_username = $2",
        [productId, ownerUsername]
      );
      const result = await client.query(
        "DELETE FROM products WHERE id = $1 AND uploaded_by = $2",
        [productId, ownerUsername]
      );
      return { deleted: Number(result.rowCount || 0) > 0 };
    });
  }

  async function setProductAvailability(productId, ownerUsername, availability) {
    const result = await query(
      `UPDATE products
       SET availability = $3, updated_at = NOW(), row_version = row_version + 1
       WHERE id = $1 AND uploaded_by = $2
       RETURNING row_version AS "rowVersion", updated_at AS "updatedAt"`,
      [productId, ownerUsername, availability]
    );
    const row = result.rows?.[0];
    return row ? {
      updated: true,
      rowVersion: Number(row.rowVersion || 0),
      updatedAt: toISOString(row.updatedAt)
    } : { updated: false, rowVersion: 0, updatedAt: "" };
  }

  async function moderateProduct(productId, moderation = {}, notification = null) {
    return withTransaction(async (client) => {
      const result = await client.query(
        `UPDATE products
         SET status = $2, moderation_note = $3, moderated_at = $4,
             moderated_by = $5, updated_at = $6, row_version = row_version + 1
         WHERE id = $1
         RETURNING row_version AS "rowVersion"`,
        [
          productId,
          moderation.status,
          moderation.moderationNote || "",
          moderation.moderatedAt || new Date().toISOString(),
          moderation.moderatedBy || "",
          moderation.updatedAt || new Date().toISOString()
        ]
      );
      if (!result.rowCount) return { updated: false, rowVersion: 0 };
      await insertNotificationRow(client, notification);
      return { updated: true, rowVersion: Number(result.rows?.[0]?.rowVersion || 0) };
    });
  }

  async function createCommerceOrder(order = {}, payment = {}, notification = null, context = {}) {
    return withTransaction(async (client) => {
      let reservationRequest = null;
      if (context.reserveBeforePayment) {
        reservationRequest = await lockCheckoutReservation(client, order, context);
        if (reservationRequest.code) return { created: false, code: reservationRequest.code };
        if (reservationRequest.existing) return reservationRequest.existing;
        const visibility = buildProductVisibilityClause({ viewerUsername: order.buyerUsername, parameterOffset: 1 });
        const visible = await client.query(`SELECT p.id FROM products p WHERE p.id=$1 AND ${visibility.clauses.join(" AND ")}`,
          [order.productId, ...visibility.params]);
        if (!visible.rowCount) return { created: false, code: "product_not_found" };
        order = { ...order, status: "placed", paymentStatus: "pending", transactionId: "",
          paymentIntentStatus: "awaiting_reference", paymentSubmittedAt: null,
          reserveExpiresAt: new Date(Date.now() + reservationWindowSeconds() * 1000).toISOString() };
        payment = { ...payment, paymentStatus: "pending", transactionReference: "", receiptNumber: "",
          rawGatewayResponse: { provider: "manual_mobile_money", status: "awaiting_reference" } };
      }
      const inventoryItems=Array.isArray(context.inventoryItems)?context.inventoryItems:null;
      if(inventoryItems){
        if(!inventoryItems.length || inventoryItems.length>10 || inventoryItems.some(item=>!item || typeof item.productId!=="string") || inventoryItems[0].productId!==order.productId || context.acceptedOfferId){
          return {created:false,code:"invalid_order_items"};
        }
        await client.query("SELECT id FROM products WHERE id=ANY($1::text[]) ORDER BY id FOR UPDATE",
          [[...new Set(inventoryItems.map(item=>item.productId))].sort()]);
      }
      const productResult = await client.query(
        `SELECT id, price::float8 AS price, uploaded_by AS "uploadedBy", status, availability
         FROM products WHERE id = $1 FOR UPDATE`,
        [order.productId]
      );
      const product = productResult.rows?.[0];
      if (!product) return { created: false, code: "product_not_found" };
      if (product.status !== "approved") return { created: false, code: "product_not_approved" };
      if (product.availability !== "available") return { created: false, code: "product_unavailable" };
      if (product.uploadedBy === order.buyerUsername) return { created: false, code: "self_purchase" };
      if (!inventoryItems) {
        const tracked = await client.query("SELECT 1 FROM product_inventory_variants WHERE product_id=$1 LIMIT 1", [order.productId]);
        if (tracked.rowCount) return { created: false, code: "variant_selection_required" };
      }
      let effectivePrice = Number(product.price);
      let acceptedOffer = null;
      if (context.acceptedOfferId) {
        const offerResult = await client.query(
          `SELECT id, product_id AS "productId", buyer_username AS "buyerUsername",
                  seller_username AS "sellerUsername", amount::float8 AS amount, currency,
                  status, converted_order_id AS "convertedOrderId"
             FROM conversation_offers WHERE id = $1 FOR UPDATE`,
          [context.acceptedOfferId]
        );
        acceptedOffer = offerResult.rows?.[0] || null;
        if (!acceptedOffer) return { created: false, code: "offer_not_found" };
        if (acceptedOffer.status !== "ACCEPTED" || acceptedOffer.convertedOrderId) {
          return { created: false, code: "offer_not_convertible" };
        }
        if (acceptedOffer.productId !== order.productId
          || acceptedOffer.buyerUsername !== order.buyerUsername
          || acceptedOffer.sellerUsername !== product.uploadedBy) {
          return { created: false, code: "offer_mismatch" };
        }
        if (String(acceptedOffer.currency || "TZS").toUpperCase() !== "TZS") {
          return { created: false, code: "offer_currency_mismatch" };
        }
        effectivePrice = Number(acceptedOffer.amount);
      } else if (!inventoryItems && Number(product.price) !== Number(order.price)) {
        return { created: false, code: "price_changed" };
      }

      const activeOrderResult = await client.query(
        `SELECT 1 FROM orders
         WHERE product_id = $1 AND buyer_username = $2
           AND status IN ('placed', 'paid', 'confirmed', 'processing', 'shipped', 'disputed')
         LIMIT 1`,
        [order.productId, order.buyerUsername]
      );
      if (activeOrderResult.rowCount) return { created: false, code: "active_order" };

      const claimResult = context.reserveBeforePayment ? { rowCount: 1 } : await client.query(
        `INSERT INTO payment_transaction_claims (transaction_reference, payment_id, order_id)
         VALUES ($1, $2, $3)
         ON CONFLICT (transaction_reference) DO NOTHING
         RETURNING transaction_reference`,
        [payment.transactionReference, payment.id, order.id]
      );
      if (!claimResult.rowCount) return { created: false, code: "duplicate_transaction" };

      await client.query(
        `INSERT INTO orders (
           id, product_id, product_name, product_image, price, buyer_username,
           seller_username, shop, status, payment_status, payment_method,
           payment_phone_number, transaction_id, payment_submitted_at,
           payment_confirmed_at, payment_confirmed_by, payment_provider,
           payment_recipient_name, payment_instructions, payment_intent_status,
           reserve_expires_at, updated_at, created_at, row_version,
           commerce_audience_key, commerce_measurement_enabled
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12,
           $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23, 1, $24, TRUE
         )`,
        [
          order.id, order.productId, order.productName, order.productImage || "",
          effectivePrice, order.buyerUsername, order.sellerUsername, order.shop || "",
          order.status || "placed", order.paymentStatus || "pending",
          order.paymentMethod || "mobile_money", order.paymentPhoneNumber || "",
          order.transactionId || "", order.paymentSubmittedAt || null,
          order.paymentConfirmedAt || null, order.paymentConfirmedBy || "",
          order.paymentProvider || "", order.paymentRecipientName || "",
          order.paymentInstructions || "", order.paymentIntentStatus || "submitted",
          order.reserveExpiresAt || null, order.updatedAt || order.createdAt,
          order.createdAt || new Date().toISOString(),
          /^[a-f0-9]{64}$/.test(String(context.audienceKey || "")) ? context.audienceKey : ""
        ]
      );
      if(inventoryItems){
        const reserved=await reserveOrderItems(client,order,inventoryItems);
        if(reserved.total!==Number(context.quotedTotal))throw new Error("price_changed");
        effectivePrice=reserved.total;
        await client.query("UPDATE orders SET price=$2 WHERE id=$1",[order.id,effectivePrice]);
      }else{
        await client.query(`INSERT INTO order_items(id,order_id,product_id,product_name,quantity,unit_price,currency)
          VALUES($1,$2,$3,$4,1,$5,$6)`,[`legacy:${order.id}`,order.id,order.productId,order.productName,effectivePrice,order.currency||"TZS"]);
      }
      await client.query(
        `INSERT INTO payments (
           id, order_id, buyer_username, amount_paid, payment_method,
           transaction_reference, receipt_number, payment_status, payer_details,
           raw_gateway_response, payment_provider, payment_number,
           payment_recipient_name, payment_instructions, created_at, updated_at,
           row_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10::jsonb,
           $11, $12, $13, $14, $15, $16, 1
         )`,
        [
          payment.id, payment.orderId, payment.buyerUsername, effectivePrice,
          payment.paymentMethod || "mobile_money", payment.transactionReference,
          payment.receiptNumber || payment.transactionReference,
          payment.paymentStatus || "pending", stringifyJson(payment.payerDetails, {}),
          payment.rawGatewayResponse == null ? null : stringifyJson(payment.rawGatewayResponse, null),
          payment.paymentProvider || "", payment.paymentNumber || "",
          payment.paymentRecipientName || "", payment.paymentInstructions || "",
          payment.createdAt || new Date().toISOString(),
          payment.updatedAt || payment.createdAt || new Date().toISOString()
        ]
      );
      await client.query(
        `UPDATE products SET availability = 'reserved', updated_at = NOW(), row_version = row_version + 1
         WHERE id = $1`,
        [order.productId]
      );
      await transitionCommerceGoalsWithClient(client, {
        userId: order.buyerUsername,
        productId: order.productId,
        toStatus: "ordered",
        source: "order_created",
        sourceEntityType: "order",
        sourceEntityKey: order.id,
        metadata: { privacy: "self-scoped", paymentStatus: order.paymentStatus || "pending" }
      });
      if(inventoryItems)await refreshOrderInventoryAvailability(client,order.id);
      if (acceptedOffer) {
        await client.query(
          `UPDATE conversation_offers
              SET status = 'CONVERTED_TO_ORDER', converted_order_id = $2,
                  updated_at = NOW(), row_version = row_version + 1
            WHERE id = $1 AND status = 'ACCEPTED' AND converted_order_id IS NULL`,
          [acceptedOffer.id, order.id]
        );
        await client.query(
          `INSERT INTO conversation_offer_events (
             id, offer_id, actor_username, action, from_status, to_status, amount, idempotency_key
           ) VALUES ($1,$2,$3,'CONVERT_TO_ORDER','ACCEPTED','CONVERTED_TO_ORDER',$4,$5)`,
          [`offer-event-${order.id}`, acceptedOffer.id, order.buyerUsername, effectivePrice, `offer-convert-${order.id}`]
        );
      }
      await insertNotificationRow(client, notification);
      if (reservationRequest) {
        await client.query(`INSERT INTO checkout_reservation_requests(buyer_username,request_key,request_hash,order_id)
          VALUES($1,$2,$3,$4)`, [order.buyerUsername,reservationRequest.key,reservationRequest.hash,order.id]);
      }
      return { created: true, code: "", orderId: order.id, paymentId: payment.id, price: effectivePrice,
        ...(reservationRequest ? { reserveExpiresAt: order.reserveExpiresAt } : {}) };
    });
  }

  async function applyPaymentResult(orderId, transactionReference, paymentStatus, rawGatewayResponse = null, context = {}) {
    return withTransaction(async (client) => {
      const paymentResult = await client.query(
        `SELECT id, order_id AS "orderId", payment_status AS "paymentStatus",
                transaction_reference AS "transactionReference", amount_paid::float8 AS "amountPaid",
                currency
         FROM payments
         WHERE ($1 <> '' AND order_id = $1)
            OR ($1 = '' AND transaction_reference = $2)
         ORDER BY created_at ASC LIMIT 1 FOR UPDATE`,
        [orderId || "", transactionReference || ""]
      );
      const payment = paymentResult.rows?.[0];
      if (!payment) return { updated: false, code: "payment_not_found" };
      if (transactionReference && transactionReference !== payment.transactionReference) {
        return { updated: false, code: "payment_reference_mismatch", orderId: payment.orderId };
      }
      if (Number.isFinite(Number(context.amount)) && Number(context.amount) > 0 && Number(context.amount) !== Number(payment.amountPaid || 0)) {
        return { updated: false, code: "payment_amount_mismatch", orderId: payment.orderId };
      }
      if (context.currency && String(context.currency).toUpperCase() !== String(payment.currency || "TZS").toUpperCase()) {
        return { updated: false, code: "payment_currency_mismatch", orderId: payment.orderId };
      }
      const orderResult = await client.query(
        `SELECT id, product_id AS "productId", status, payment_status AS "paymentStatus",
                payment_intent_status AS "paymentIntentStatus"
         FROM orders WHERE id = $1 FOR UPDATE`,
        [payment.orderId]
      );
      const order = orderResult.rows?.[0];
      if (!order) return { updated: false, code: "order_not_found" };
      if (paymentStatus === "paid" && order.paymentIntentStatus === "awaiting_reference") {
        return { updated: false, code: "payment_reference_required", orderId: order.id };
      }
      const eventId = String(context.eventId || "").trim().slice(0, 160);
      if (eventId) {
        const eventClaim = await client.query(
          `INSERT INTO payment_webhook_events (
             event_id, payment_id, order_id, transaction_reference, payment_status,
             amount, currency, payload_hash, received_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, NOW())
           ON CONFLICT (event_id) DO NOTHING
           RETURNING event_id`,
          [
            eventId, payment.id, order.id, payment.transactionReference || "", paymentStatus,
            context.amount != null && Number.isFinite(Number(context.amount)) ? Number(context.amount) : Number(payment.amountPaid || 0),
            String(context.currency || payment.currency || "TZS").toUpperCase(),
            String(context.payloadHash || "").slice(0, 64)
          ]
        );
        if (!eventClaim.rowCount) {
          const duplicateEventResult = await client.query(
            `SELECT payment_id AS "paymentId", order_id AS "orderId",
                    payment_status AS "paymentStatus", payload_hash AS "payloadHash"
             FROM payment_webhook_events WHERE event_id = $1`,
            [eventId]
          );
          const duplicateEvent = duplicateEventResult.rows?.[0];
          const sameEvent = duplicateEvent
            && duplicateEvent.paymentId === payment.id
            && duplicateEvent.orderId === order.id
            && duplicateEvent.paymentStatus === paymentStatus
            && duplicateEvent.payloadHash === String(context.payloadHash || "").slice(0, 64);
          if (!sameEvent) {
            return { updated: false, code: "payment_event_conflict", orderId: order.id };
          }
          return {
            updated: true,
            duplicate: true,
            idempotent: true,
            code: "",
            orderId: order.id,
            paymentStatus: payment.paymentStatus,
            orderStatus: order.status
          };
        }
      }
      if (payment.paymentStatus === paymentStatus) {
        return {
          updated: true,
          idempotent: true,
          code: "",
          orderId: order.id,
          paymentStatus,
          orderStatus: order.status
        };
      }
      const requiresReconciliation = paymentStatus === "paid"
        && (order.status === "cancelled" || ["failed", "cancelled"].includes(payment.paymentStatus));
      if (requiresReconciliation) {
        const now = new Date().toISOString();
        await client.query(
          `INSERT INTO payment_reconciliation_cases (
             id, order_id, payment_id, transaction_reference, case_type, status,
             incoming_payment_status, amount, evidence, created_at, updated_at, row_version
           ) VALUES ($1, $2, $3, $4, 'late_payment', 'open', $5, $6, $7::jsonb, $8, $8, 1)
           ON CONFLICT (id) DO UPDATE SET
             evidence = payment_reconciliation_cases.evidence || EXCLUDED.evidence ||
               jsonb_build_object(
                 'callbackCount', COALESCE((payment_reconciliation_cases.evidence->>'callbackCount')::int, 1) + 1
               ),
             updated_at = EXCLUDED.updated_at,
             row_version = payment_reconciliation_cases.row_version + 1`,
          [
            `late_payment:${payment.id}`,
            order.id,
            payment.id,
            payment.transactionReference || transactionReference || "",
            paymentStatus,
            Number(payment.amountPaid || 0),
            stringifyJson({ callbackCount: 1, lastPayload: rawGatewayResponse || {}, receivedAt: now }, {}),
            now
          ]
        );
        await client.query(
          `UPDATE payments
           SET raw_gateway_response = COALESCE($2::jsonb, raw_gateway_response),
               updated_at = $3, row_version = row_version + 1
           WHERE id = $1`,
          [payment.id, rawGatewayResponse == null ? null : stringifyJson(rawGatewayResponse, null), now]
        );
        await client.query(
          `UPDATE orders
           SET payment_intent_status = 'reconciliation_required',
               updated_at = $2, row_version = row_version + 1
           WHERE id = $1`,
          [order.id, now]
        );
        return {
          updated: false,
          reconciliationRequired: true,
          code: "late_payment_requires_reconciliation",
          orderId: order.id,
          paymentStatus: payment.paymentStatus,
          orderStatus: order.status
        };
      }
      if (payment.paymentStatus === "paid" || ["confirmed", "processing", "shipped", "delivered", "disputed"].includes(order.status)) {
        return {
          updated: false,
          code: "payment_state_conflict",
          orderId: order.id,
          paymentStatus: payment.paymentStatus,
          orderStatus: order.status
        };
      }
      const nextOrderStatus = paymentStatus === "paid"
        ? "paid"
        : (["failed", "cancelled"].includes(paymentStatus) ? "cancelled" : order.status);
      const now = new Date().toISOString();
      await client.query(
        `UPDATE payments
         SET payment_status = $2,
             raw_gateway_response = COALESCE($3::jsonb, raw_gateway_response),
             updated_at = $4, row_version = row_version + 1
         WHERE id = $1`,
        [payment.id, paymentStatus, rawGatewayResponse == null ? null : stringifyJson(rawGatewayResponse, null), now]
      );
      await client.query(
        `UPDATE orders
         SET status = $2, payment_status = $3,
             payment_confirmed_at = CASE WHEN $3 = 'paid' THEN $4 ELSE payment_confirmed_at END,
             payment_confirmed_by = CASE WHEN $3 = 'paid' THEN 'system' ELSE payment_confirmed_by END,
             payment_intent_status = CASE WHEN $3 = 'paid' THEN 'verified' WHEN $3 IN ('failed','cancelled') THEN 'cancelled' ELSE payment_intent_status END,
             updated_at = $4, row_version = row_version + 1
         WHERE id = $1`,
        [order.id, nextOrderStatus, paymentStatus, now]
      );
      const availability = nextOrderStatus === "cancelled" ? "available" : "reserved";
      await lockOrderInventoryProducts(client, [order.id]);
      await client.query(
        `UPDATE products SET availability = $2, updated_at = $3, row_version = row_version + 1
         WHERE id = $1`,
        [order.productId, availability, now]
      );
      await settleOrderInventory(client,order.id,nextOrderStatus);
      await refreshOrderInventoryAvailability(client,order.id);
      return { updated: true, code: "", orderId: order.id, paymentStatus, orderStatus: nextOrderStatus };
    });
  }

  async function transitionCommerceOrder(currentOrder = {}, nextOrder = {}, nextPayment = {}, availability, notification = null, context = {}) {
    return withTransaction(async (client) => {
      const expectedVersion = Math.max(1, Number(context.expectedVersion || currentOrder.rowVersion || 1) || 1);
      const idempotencyKey = String(context.idempotencyKey || `${currentOrder.id}:${expectedVersion}:${nextOrder.status}`).slice(0, 180);
      const claimed = await client.query(
        `INSERT INTO order_lifecycle_events (
           event_key, order_id, from_status, to_status, actor_username, actor_role, reason, metadata
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8::jsonb)
         ON CONFLICT (event_key) DO NOTHING RETURNING event_key`,
        [idempotencyKey, currentOrder.id, currentOrder.status, nextOrder.status,
          context.actorUsername || "", context.actorRole || "", context.reason || "", stringifyJson(context.metadata, {})]
      );
      if (!claimed.rowCount) {
        const existing = await client.query(
          `SELECT order_id AS "orderId", from_status AS "fromStatus", to_status AS "toStatus"
           FROM order_lifecycle_events WHERE event_key = $1`,
          [idempotencyKey]
        );
        const event = existing.rows?.[0];
        if (event?.orderId === currentOrder.id && event?.fromStatus === currentOrder.status && event?.toStatus === nextOrder.status) {
          return { updated: true, duplicate: true, rowVersion: expectedVersion };
        }
        return { updated: false, conflict: true, code: "order_event_conflict" };
      }
      const result = await client.query(
        `UPDATE orders
         SET status = $4, payment_status = $5, payment_confirmed_at = $6,
             payment_confirmed_by = $7, payment_intent_status = $8,
             reserve_expires_at = $9, confirmed_at = $10, processing_at = $11,
              shipped_at = $12, delivery_confirm_by = $13, dispute_window_ends_at = $14,
              disputed_at = $15, dispute_reason = $16, delivered_at = $17,
              cancelled_at = $18, cancellation_reason = $19,
              updated_at = NOW(), row_version = row_version + 1
         WHERE id = $1 AND status = $2 AND payment_status = $3 AND row_version = $20
           AND NOT (payment_intent_status = 'awaiting_reference' AND $5 = 'paid')
         RETURNING product_id AS "productId", row_version AS "rowVersion"`,
        [
          currentOrder.id, currentOrder.status, currentOrder.paymentStatus,
          nextOrder.status, nextOrder.paymentStatus, nextOrder.paymentConfirmedAt || null,
          nextOrder.paymentConfirmedBy || "", nextOrder.paymentIntentStatus || "submitted",
          nextOrder.reserveExpiresAt || null, nextOrder.confirmedAt || null,
          nextOrder.processingAt || null, nextOrder.shippedAt || null,
          nextOrder.deliveryConfirmBy || null, nextOrder.disputeWindowEndsAt || null,
          nextOrder.disputedAt || null, nextOrder.disputeReason || "", nextOrder.deliveredAt || null,
          nextOrder.cancelledAt || null, nextOrder.cancellationReason || "", expectedVersion
        ]
      );
      const row = result.rows?.[0];
      if (!row) {
        await client.query("DELETE FROM order_lifecycle_events WHERE event_key = $1", [idempotencyKey]);
        return { updated: false, conflict: true, code: "order_state_conflict" };
      }
      if (nextOrder.status === "disputed") {
        await client.query(
          `INSERT INTO payment_reconciliation_cases (
             id, order_id, payment_id, transaction_reference, case_type, status,
             incoming_payment_status, amount, evidence, created_at, updated_at, row_version
           )
           SELECT $1, o.id, p.id, p.transaction_reference, 'order_dispute', 'open',
                  p.payment_status, p.amount_paid, $2::jsonb, NOW(), NOW(), 1
           FROM orders o JOIN payments p ON p.order_id = o.id
           WHERE o.id = $3
           ON CONFLICT (id) DO UPDATE SET
             evidence = payment_reconciliation_cases.evidence || EXCLUDED.evidence,
             updated_at = NOW(), row_version = payment_reconciliation_cases.row_version + 1`,
          [`order_dispute:${currentOrder.id}`, stringifyJson({ reason: nextOrder.disputeReason || "", openedBy: context.actorUsername || "" }, {}), currentOrder.id]
        );
      }
      await client.query(
        `UPDATE payments SET payment_status = $2, updated_at = NOW(), row_version = row_version + 1
         WHERE order_id = $1`,
        [currentOrder.id, nextPayment.paymentStatus]
      );
      await lockOrderInventoryProducts(client, [currentOrder.id]);
      await client.query(
        `UPDATE products SET availability = $2, updated_at = NOW(), row_version = row_version + 1
         WHERE id = $1`,
        [row.productId, availability]
      );
      await settleOrderInventory(client,currentOrder.id,nextOrder.status);
      await refreshOrderInventoryAvailability(client,currentOrder.id);
      await insertNotificationRow(client, notification);
      return { updated: true, conflict: false, rowVersion: Number(row.rowVersion || 0) };
    });
  }

  async function expireCommerceReservations(options = {}) {
    const batchSize = Math.max(1, Math.min(500, Number(options.batchSize || 100) || 100));
    const now = options.now ? new Date(options.now) : new Date();
    if (!Number.isFinite(now.getTime())) throw new Error("Invalid commerce reservation expiry time.");

    return withTransaction(async (client) => {
      const expiredResult = await client.query(
        `SELECT id, product_id AS "productId"
         FROM orders
         WHERE status = 'placed'
           AND payment_status = 'pending'
           AND reserve_expires_at IS NOT NULL
           AND reserve_expires_at <= $1
         ORDER BY reserve_expires_at ASC, id ASC
         LIMIT $2
         FOR UPDATE SKIP LOCKED`,
        [now.toISOString(), batchSize]
      );
      const expiredOrders = expiredResult.rows || [];
      if (!expiredOrders.length) return { expired: 0, releasedProducts: 0, hasMore: false };

      const orderIds = expiredOrders.map((order) => order.id);
      await lockOrderInventoryProducts(client, orderIds);
      const cancelledResult = await client.query(
        `UPDATE orders
         SET status = 'cancelled', payment_status = 'cancelled',
             payment_intent_status = 'expired', reserve_expires_at = NULL,
             updated_at = $2, row_version = row_version + 1
         WHERE id = ANY($1::text[])
           AND status = 'placed' AND payment_status = 'pending'
         RETURNING id, product_id AS "productId"`,
        [orderIds, now.toISOString()]
      );
      const cancelledOrders = cancelledResult.rows || [];
      const cancelledIds = cancelledOrders.map((order) => order.id);
      const cancelledProductIds = [...new Set(cancelledOrders.map((order) => order.productId).filter(Boolean))];
      for(const expiredOrder of cancelledOrders){
        await settleOrderInventory(client,expiredOrder.id,"cancelled");
        await refreshOrderInventoryAvailability(client,expiredOrder.id);
      }
      if (cancelledIds.length) {
        await client.query(
          `UPDATE payments
           SET payment_status = 'cancelled', updated_at = $2,
               row_version = row_version + 1
           WHERE order_id = ANY($1::text[]) AND payment_status = 'pending'`,
          [cancelledIds, now.toISOString()]
        );
      }
      const releasedResult = cancelledProductIds.length
        ? await client.query(
          `UPDATE products p
           SET availability = 'available', updated_at = $2,
               row_version = row_version + 1
           WHERE p.id = ANY($1::text[])
             AND p.availability = 'reserved'
             AND NOT EXISTS (SELECT 1 FROM product_inventory_variants v WHERE v.product_id = p.id)
             AND NOT EXISTS (
               SELECT 1 FROM orders active
               WHERE active.product_id = p.id
                 AND active.status IN ('placed', 'paid', 'confirmed', 'processing', 'shipped', 'disputed')
             )`,
          [cancelledProductIds, now.toISOString()]
        )
        : { rowCount: 0 };
      return {
        expired: cancelledOrders.length,
        releasedProducts: Number(releasedResult.rowCount || 0),
        hasMore: expiredOrders.length === batchSize
      };
    });
  }
  async function autoCompleteShippedOrders(options = {}) {
    const batchSize = Math.max(1, Math.min(500, Number(options.batchSize || 100) || 100));
    const disputeWindowSeconds = Math.max(86400, Math.min(Number(options.disputeWindowSeconds || 172800) || 172800, 1209600));
    return withTransaction(async (client) => {
      const due = await client.query(
        `SELECT id, product_id AS "productId", product_name AS "productName", buyer_username AS "buyerUsername", seller_username AS "sellerUsername"
         FROM orders WHERE status = 'shipped' AND payment_status = 'paid'
           AND delivery_confirm_by IS NOT NULL AND delivery_confirm_by <= NOW()
         ORDER BY delivery_confirm_by ASC, id ASC LIMIT $1 FOR UPDATE SKIP LOCKED`,
        [batchSize]
      );
      if (!due.rowCount) return { completed: 0, hasMore: false };
      await lockOrderInventoryProducts(client, due.rows.map(order => order.id));
      const now = new Date().toISOString();
      for (const order of due.rows) {
        await client.query(
          `UPDATE orders SET status = 'delivered', delivery_confirm_by = NULL, delivered_at = $2,
             dispute_window_ends_at = $2::timestamptz + ($3 * INTERVAL '1 second'),
             updated_at = $2, row_version = row_version + 1
           WHERE id = $1 AND status = 'shipped'`,
          [order.id, now, disputeWindowSeconds]
        );
        await client.query(
          `UPDATE products SET availability = 'sold_out', updated_at = $2, row_version = row_version + 1 WHERE id = $1`,
          [order.productId, now]
        );
        await settleOrderInventory(client,order.id,"delivered");
        await refreshOrderInventoryAvailability(client,order.id);
        await client.query(
          `INSERT INTO order_lifecycle_events (event_key, order_id, from_status, to_status, actor_username, actor_role, reason, metadata)
           VALUES ($1, $2, 'shipped', 'delivered', 'system', 'system', 'delivery_confirmation_timeout', $3::jsonb)
           ON CONFLICT (event_key) DO NOTHING`,
          [`auto-delivery:${order.id}`, order.id, stringifyJson({ automatic: true }, {})]
        );
        await transitionCommerceGoalsWithClient(client, {
          userId: order.buyerUsername,
          productId: order.productId,
          toStatus: "completed",
          source: "order_auto_delivered",
          sourceEntityType: "order",
          sourceEntityKey: order.id,
          resolution: "delivered_order",
          metadata: { privacy: "self-scoped", automatic: true }
        });
        await attributeIntelligenceDecisionOutcomeWithClient(client, {
          userId: order.buyerUsername,
          productId: order.productId,
          outcomeType: "delivered_order",
          sourceEntityType: "order",
          sourceEntityKey: order.id,
          metadata: { automatic: true }
        });
        for (const recipient of [order.buyerUsername, order.sellerUsername].filter(Boolean)) {
          await insertNotificationRow(client, {
            id: `auto-delivery:${order.id}:${recipient}`, userId: recipient, type: "order", conversationId: order.id,
            title: `Order ya ${order.productName || "bidhaa"} imekamilishwa`,
            body: "Dirisha la kuthibitisha delivery limeisha. Buyer bado anaweza kufungua dispute ndani ya dirisha lililowekwa.",
            isRead: false, createdAt: now
          });
        }
      }
      return { completed: due.rows.length, hasMore: due.rows.length === batchSize };
    });
  }

  async function readPaymentReconciliationPage(options = {}) {
    const limit = Math.max(1, Math.min(100, Number.parseInt(options.limit, 10) || 25));
    const status = String(options.status || "").trim();
    const cursor = parseProductCursor(options.cursor);
    const params = [];
    const filters = [];
    if (status) {
      params.push(status);
      filters.push(`prc.status = $${params.length}`);
    }
    if (cursor) {
      params.push(cursor.createdAt, cursor.id);
      filters.push(`(prc.updated_at, prc.id) < ($${params.length - 1}::timestamptz, $${params.length}::text)`);
    }
    params.push(limit + 1);
    const result = await query(
      `SELECT prc.id, prc.order_id AS "orderId", prc.payment_id AS "paymentId",
              prc.transaction_reference AS "transactionReference", prc.case_type AS "caseType",
              prc.status, prc.incoming_payment_status AS "incomingPaymentStatus", prc.amount::float8 AS amount,
              prc.evidence, prc.resolution, prc.assigned_to AS "assignedTo", prc.resolved_by AS "resolvedBy",
              prc.resolved_at AS "resolvedAt", prc.created_at AS "createdAt", prc.updated_at AS "updatedAt",
              prc.row_version AS "rowVersion", refund.id AS "refundRequestId",
              COALESCE(refund.status, '') AS "refundStatus",
              COALESCE(refund.attempts, 0)::int AS "refundAttempts",
              COALESCE(refund.max_attempts, 0)::int AS "refundMaxAttempts",
              COALESCE(refund.provider_refund_id, '') AS "providerRefundId",
              COALESCE(refund.last_error, '') AS "refundLastError",
              refund.next_attempt_at AS "refundNextAttemptAt"
       FROM payment_reconciliation_cases prc
       LEFT JOIN payment_refund_outbox refund ON refund.reconciliation_case_id = prc.id
       ${filters.length ? `WHERE ${filters.join(" AND ")}` : ""}
       ORDER BY prc.updated_at DESC, prc.id DESC
       LIMIT $${params.length}`,
      params
    );
    const rows = result.rows || [];
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => ({
      ...row,
      amount: Number(row.amount || 0),
      evidence: parseJson(row.evidence, {}),
      resolution: parseJson(row.resolution, {}),
      resolvedAt: toISOString(row.resolvedAt),
      createdAt: toISOString(row.createdAt),
      updatedAt: toISOString(row.updatedAt),
      refundAttempts: Number(row.refundAttempts || 0),
      refundMaxAttempts: Number(row.refundMaxAttempts || 0),
      refundNextAttemptAt: toISOString(row.refundNextAttemptAt),
      rowVersion: Number(row.rowVersion || 1)
    }));
    const lastItem = items[items.length - 1];
    return {
      items,
      hasMore,
      nextCursor: hasMore && lastItem?.updatedAt && lastItem?.id ? `${lastItem.updatedAt}|${lastItem.id}` : ""
    };
  }
  async function transitionPaymentReconciliationCase(caseId, transition = {}) {
    return withTransaction(async (client) => {
      const currentResult = await client.query(
        `SELECT prc.id, prc.order_id AS "orderId", prc.payment_id AS "paymentId",
                prc.transaction_reference AS "transactionReference", prc.amount::float8 AS amount,
                prc.status, prc.row_version AS "rowVersion",
                COALESCE(pay.payment_provider, '') AS "paymentProvider",
                pay.raw_gateway_response AS "rawGatewayResponse"
         FROM payment_reconciliation_cases prc
         LEFT JOIN payments pay ON pay.id = prc.payment_id
         WHERE prc.id = $1 FOR UPDATE OF prc`,
        [caseId]
      );
      const current = currentResult.rows?.[0];
      if (!current) return { updated: false, code: "reconciliation_not_found" };
      const expectedVersion = Number(transition.expectedVersion || 0);
      if (expectedVersion > 0 && Number(current.rowVersion || 0) !== expectedVersion) {
        return { updated: false, code: "reconciliation_version_conflict", currentVersion: Number(current.rowVersion || 0) };
      }
      const allowedTransitions = {
        open: new Set(["in_review", "refund_pending", "rejected"]),
        in_review: new Set(["refund_pending", "resolved", "rejected"]),
        refund_pending: new Set(["resolved", "rejected"])
      };
      if (!allowedTransitions[current.status]?.has(transition.status)) {
        return { updated: false, code: "reconciliation_transition_invalid", currentVersion: Number(current.rowVersion || 0) };
      }
      const now = new Date().toISOString();
      const terminal = ["resolved", "rejected"].includes(transition.status);
      const updatedResult = await client.query(
        `UPDATE payment_reconciliation_cases
         SET status = $2, assigned_to = $3, resolution = $4::jsonb,
             resolved_by = CASE WHEN $5::boolean THEN $3 ELSE '' END,
             resolved_at = CASE WHEN $5::boolean THEN $6::timestamptz ELSE NULL END,
             updated_at = $6, row_version = row_version + 1
         WHERE id = $1 AND status = $7 AND row_version = $8
         RETURNING id, order_id AS "orderId", payment_id AS "paymentId", status,
                   assigned_to AS "assignedTo", resolution, resolved_by AS "resolvedBy",
                   resolved_at AS "resolvedAt", updated_at AS "updatedAt", row_version AS "rowVersion"`,
        [
          caseId,
          transition.status,
          transition.actor || "",
          stringifyJson(transition.resolution, {}),
          terminal,
          now,
          current.status,
          Number(current.rowVersion || 1)
        ]
      );
      const updated = updatedResult.rows?.[0];
      if (!updated) return { updated: false, code: "reconciliation_state_conflict" };

      let refundRequestId = "";
      if (transition.status === "refund_pending") {
        refundRequestId = `refund:${current.id}`;
        const rawGatewayResponse = parseJson(current.rawGatewayResponse, {});
        const providerTransactionId = String(
          rawGatewayResponse?.charge_id
          || rawGatewayResponse?.chargeId
          || rawGatewayResponse?.transaction_id
          || rawGatewayResponse?.transactionId
          || rawGatewayResponse?.data?.charge_id
          || rawGatewayResponse?.data?.chargeId
          || rawGatewayResponse?.data?.transaction_id
          || rawGatewayResponse?.data?.transactionId
          || rawGatewayResponse?.data?.id
          || rawGatewayResponse?.id
          || ""
        ).trim().slice(0, 160);
        const requestPayload = {
          schemaVersion: 1,
          reconciliationCaseId: current.id,
          orderId: current.orderId,
          paymentId: current.paymentId,
          transactionReference: current.transactionReference || "",
          providerTransactionId,
          paymentProvider: current.paymentProvider || "",
          amount: Number(current.amount || 0)
        };
        await client.query(
          `INSERT INTO payment_refund_outbox (
             id, reconciliation_case_id, order_id, payment_id, transaction_reference,
             payment_provider, amount, status, idempotency_key, request_payload,
             created_at, updated_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'pending', $8, $9::jsonb, $10, $10)
           ON CONFLICT (idempotency_key) DO NOTHING`,
          [
            refundRequestId, current.id, current.orderId, current.paymentId,
            current.transactionReference || "", current.paymentProvider || "",
            Number(current.amount || 0), refundRequestId,
            stringifyJson(requestPayload, {}), now
          ]
        );
      }

      return {
        updated: true,
        code: "",
        item: {
          ...updated,
          refundRequestId,
          resolution: parseJson(updated.resolution, {}),
          resolvedAt: toISOString(updated.resolvedAt),
          updatedAt: toISOString(updated.updatedAt),
          rowVersion: Number(updated.rowVersion || 1)
        }
      };
    });
  }

  async function claimPaymentRefundBatch(options = {}) {
    const limit = Math.max(1, Math.min(100, Number(options.limit || 20) || 20));
    const workerId = String(options.workerId || "refund-worker").slice(0, 120);
    const result = await query(
      `WITH ready AS (
         SELECT id FROM payment_refund_outbox
         WHERE ((status IN ('pending', 'failed', 'submitted') AND attempts < max_attempts AND next_attempt_at <= NOW())
            OR (status = 'processing' AND processing_started_at < NOW() - INTERVAL '15 minutes'))
         ORDER BY next_attempt_at ASC, created_at ASC, id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE payment_refund_outbox outbox
       SET status = 'processing', processing_started_at = NOW(), updated_at = NOW(),
           attempts = attempts + 1, row_version = row_version + 1,
           provider_response = outbox.provider_response || jsonb_build_object('lastWorkerId', $2::text)
       FROM ready WHERE outbox.id = ready.id
       RETURNING outbox.id, outbox.reconciliation_case_id AS "reconciliationCaseId",
                 outbox.order_id AS "orderId", outbox.payment_id AS "paymentId",
                 outbox.transaction_reference AS "transactionReference",
                 outbox.payment_provider AS "paymentProvider", outbox.amount::float8 AS amount,
                 outbox.idempotency_key AS "idempotencyKey", outbox.request_payload AS "requestPayload",
                 outbox.attempts, outbox.max_attempts AS "maxAttempts"`,
      [limit, workerId]
    );
    return (result.rows || []).map((row) => ({
      ...row,
      amount: Number(row.amount || 0),
      attempts: Number(row.attempts || 0),
      maxAttempts: Number(row.maxAttempts || 8),
      requestPayload: parseJson(row.requestPayload, {})
    }));
  }

  async function completePaymentRefundDelivery(refundId, outcome = {}) {
    const submitted = outcome.submitted === true;
    const attempts = Math.max(1, Number(outcome.attempts || 1));
    const maxAttempts = Math.max(attempts, Number(outcome.maxAttempts || 8));
    const terminal = !submitted && attempts >= maxAttempts;
    const confirmationTimedOut = submitted && attempts >= maxAttempts;
    const retrySeconds = Math.min(6 * 60 * 60, Math.max(15, 15 * (2 ** Math.min(attempts - 1, 10))));
    const result = await query(
      `UPDATE payment_refund_outbox
       SET status = $2,
           provider_refund_id = CASE WHEN $3 <> '' THEN $3 ELSE provider_refund_id END,
           provider_response = $4::jsonb,
           last_error = $5,
           next_attempt_at = CASE
             WHEN $2 = 'failed' THEN NOW() + ($6::int * INTERVAL '1 second')
             WHEN $2 = 'submitted' THEN NOW() + INTERVAL '15 minutes'
             ELSE next_attempt_at END,
           processing_started_at = NULL, updated_at = NOW(), row_version = row_version + 1
       WHERE id = $1 AND status = 'processing'
       RETURNING id, status, attempts, max_attempts AS "maxAttempts", next_attempt_at AS "nextAttemptAt"`,
      [
        refundId,
        confirmationTimedOut ? "confirmation_timeout" : (submitted ? "submitted" : (terminal ? "dead" : "failed")),
        String(outcome.providerRefundId || "").slice(0, 160),
        stringifyJson(outcome.providerResponse, {}),
        String(outcome.error || "").slice(0, 500),
        retrySeconds
      ]
    );
    const row = result.rows?.[0];
    return row ? { ...row, nextAttemptAt: toISOString(row.nextAttemptAt) } : null;
  }

  async function applyPaymentRefundResult(idempotencyKey, result = {}) {
    return withTransaction(async (client) => {
      const refundResult = await client.query(
        `SELECT id, reconciliation_case_id AS "reconciliationCaseId", order_id AS "orderId", payment_id AS "paymentId", status
         FROM payment_refund_outbox WHERE idempotency_key = $1 FOR UPDATE`,
        [idempotencyKey]
      );
      const refund = refundResult.rows?.[0];
      if (!refund) return { updated: false, code: "refund_not_found" };
      if (refund.status === "confirmed") return { updated: true, duplicate: true, code: "" };
      const confirmed = result.status === "confirmed";
      await client.query(
        `UPDATE payment_refund_outbox
         SET status = $2, provider_refund_id = $3, provider_response = $4::jsonb,
             last_error = $5, processing_started_at = NULL,
             next_attempt_at = CASE WHEN $2 = 'failed' THEN NOW() ELSE next_attempt_at END,
             updated_at = NOW(), row_version = row_version + 1
         WHERE id = $1`,
        [
          refund.id, confirmed ? "confirmed" : "failed",
          String(result.providerRefundId || "").slice(0, 160),
          stringifyJson(result.providerResponse, {}),
          confirmed ? "" : String(result.error || "Provider rejected refund").slice(0, 500)
        ]
      );
      if (confirmed) {
        await client.query(
          `UPDATE payment_reconciliation_cases
           SET status = 'resolved', resolution = resolution || $2::jsonb,
               resolved_by = 'payment_provider', resolved_at = NOW(), updated_at = NOW(),
               row_version = row_version + 1
           WHERE id = $1 AND status = 'refund_pending'`,
          [
            refund.reconciliationCaseId,
            stringifyJson({ outcome: "refunded", providerRefundId: result.providerRefundId || "", confirmedAt: new Date().toISOString() }, {})
          ]
        );
        await client.query(
          `UPDATE payments SET payment_status = 'refunded', updated_at = NOW(), row_version = row_version + 1
           WHERE id = $1 AND payment_status = 'paid'`,
          [refund.paymentId]
        );
        await client.query(
          `UPDATE orders SET status = 'cancelled', payment_status = 'refunded', payment_intent_status = 'cancelled',
             cancelled_at = NOW(), cancellation_reason = 'provider_refund_confirmed', updated_at = NOW(), row_version = row_version + 1
           WHERE id = $1 AND status = 'disputed'`,
          [refund.orderId]
        );
      }
      return { updated: true, duplicate: false, code: "", confirmed };
    });
  }
  async function createMessageWithNotification(message = {}, notification = null, options = {}) {
    // Acceptance is not evidence of receipt by a recipient device.
    message = { ...message, deliveredAt: "", readAt: "", isDelivered: false, isRead: false };
    const retryKey = readMessageIdempotencyKey({}, options.clientMessageId ? { clientMessageId: options.clientMessageId } : {});
    const requestHash = retryKey ? options.requestHash || messageRequestHash(message) : "";
    return withTransaction(async (client) => {
      if (options.authorization) {
        const auth = options.authorization;
        const authorized = auth.owner === message.senderId && await client.query(
          `SELECT s.session_id FROM sessions s JOIN users u ON u.username=s.username
           WHERE s.token=$1 AND s.username=$2 AND s.session_id=$3
             AND s.expires_at>$4 AND u.status='active' FOR SHARE OF s`,
          [auth.token, auth.owner, auth.deviceId, Date.now()]
        );
        if (!authorized || !authorized.rowCount) return { created: false, code: "message_unauthorized" };
        if (auth.requireRegisteredDevice) {
          const device = await client.query(
            `SELECT device_id FROM conversation_delivery_devices
             WHERE device_id=$1 AND owner_id=$2 AND revoked_at IS NULL FOR SHARE`,
            [auth.deviceId, auth.owner]
          );
          if (!device.rowCount) return { created: false, code: "message_unauthorized" };
        }
      }
      const participantKey = [message.senderId, message.receiverId].sort().join(":");
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`winga-message:${participantKey}`]);
      const blockResult = await client.query(
        `SELECT 1 FROM user_blocks
         WHERE (blocker_username = $1 AND blocked_username = $2)
            OR (blocker_username = $2 AND blocked_username = $1)
         LIMIT 1`,
        [message.senderId, message.receiverId]
      );
      if (blockResult.rowCount) return { created: false, code: "message_blocked" };
      if (!await isLegacyConversation(client, message.senderId, message.receiverId)) {
        return { created: false, code: "conversation_encryption_required" };
      }
      if (retryKey) {
        const replay = await reconcileMessageRetry(client, message.senderId, retryKey, requestHash);
        if (replay) return replay;
      }
      const pressureResult = await client.query(
        `SELECT
           COUNT(*)::int AS "burstCount",
           COALESCE(BOOL_OR(
             sender_id = $1 AND receiver_id = $2 AND product_id = $3 AND message = $4
             AND created_at > NOW() - INTERVAL '30 seconds'
           ), FALSE) AS duplicate
         FROM messages
         WHERE sender_id = $1 AND receiver_id = $2
           AND created_at > NOW() - INTERVAL '60 seconds'`,
        [message.senderId, message.receiverId, message.productId || "", message.message || ""]
      );
      const pressure = pressureResult.rows?.[0] || {};
      if (pressure.duplicate && !retryKey) return { created: false, code: "duplicate_message" };
      if (Number(pressure.burstCount || 0) >= 5) return { created: false, code: "message_burst" };

      const insertedMessage = await client.query(
        `INSERT INTO messages (
           id, sender_id, receiver_id, conversation_id, message, message_type,
           product_id, product_name, product_items, reply_to_message_id,
           timestamp, created_at, updated_at, delivered_at, read_at,
           is_delivered, is_read, row_version
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7, $8, $9::jsonb, $10,
           $11, $12, $13, $14, $15, $16, $17, 1
         ) RETURNING conversation_sequence::text AS "conversationSequence"`,
        [
          message.id, message.senderId, message.receiverId, message.conversationId || "",
          message.message || "", message.messageType || "text", message.productId || "",
          message.productName || "", stringifyJson(message.productItems, []),
          message.replyToMessageId || "", message.timestamp || message.createdAt,
          message.createdAt || new Date().toISOString(), message.updatedAt || message.createdAt,
          message.deliveredAt || null,
          message.readAt || null, Boolean(message.isDelivered), Boolean(message.isRead)
        ]
      );
      message.conversationSequence = insertedMessage.rows[0].conversationSequence;
      await enqueueMessagePush(client, message);
      if (message.productId) {
        await transitionCommerceGoalsWithClient(client, {
          userId: message.senderId,
          productId: message.productId,
          toStatus: "contacted",
          source: "product_message",
          sourceEntityType: "message",
          sourceEntityKey: message.id,
          metadata: { privacy: "self-scoped" }
        });
      }
      await insertNotificationRow(client, notification);
      if (options.sharePhoneWith) {
        await client.query(
          `UPDATE users
           SET shared_phone_viewer_ids = CASE
                 WHEN COALESCE(shared_phone_viewer_ids, '[]'::jsonb) ? $2
                   THEN COALESCE(shared_phone_viewer_ids, '[]'::jsonb)
                 ELSE COALESCE(shared_phone_viewer_ids, '[]'::jsonb) || to_jsonb($2::text)
               END,
               updated_at = NOW(), row_version = row_version + 1
           WHERE username = $1`,
          [message.senderId, options.sharePhoneWith]
        );
      }
      if (retryKey) await recordMessageAcceptance(client, message, retryKey, requestHash);
      await appendMessageReplay(client, message);
      const liveEvent = { version: 1, eventId: `message:${message.id}`, message, notification, sharePhoneWith: options.sharePhoneWith || "" };
      let livePayload = JSON.stringify(liveEvent);
      if (Buffer.byteLength(livePayload, "utf8") > 7800) livePayload = JSON.stringify({ ...liveEvent, message: { ...message, productItems: [] } });
      await client.query("SELECT pg_notify('winga_messages', $1)", [livePayload]);
      return { created: true, code: "", conversationSequence: message.conversationSequence };
    });
  }

  function subscribeToMessageEvents(callback, options = {}) {
    if (typeof callback !== "function") throw new TypeError("Message event callback is required.");
    const state = { client: null, timer: null, stopped: false, attempts: 0, connecting: false };
    const baseDelayMs = Math.max(50, Number(options.baseDelayMs || 1000));
    const maxDelayMs = Math.max(baseDelayMs, Number(options.maxDelayMs || 30000));
    const closeClient = async () => {
      const client = state.client;
      state.client = null;
      if (!client) return;
      client.removeAllListeners?.();
      try { await client.end?.(); } catch (_error) {}
    };
    let connect;
    const scheduleReconnect = async () => {
      if (state.stopped || state.timer) return;
      await closeClient();
      const delay = Math.min(maxDelayMs, baseDelayMs * (2 ** Math.min(state.attempts++, 5)));
      state.timer = setTimeout(() => { state.timer = null; connect().catch(() => scheduleReconnect()); }, delay);
      state.timer.unref?.();
    };
    connect = async () => {
      if (state.stopped || state.connecting) return;
      state.connecting = true;
      try {
        const client = await createMessageListenClient();
        state.client = client;
        client.on("notification", (event) => {
          if (event?.channel !== "winga_messages" || !event.payload) return;
          try { Promise.resolve(callback(JSON.parse(event.payload))).catch(() => {}); } catch (_error) {}
        });
        client.on("error", () => scheduleReconnect());
        client.on("end", () => scheduleReconnect());
        await client.connect?.();
        await client.query("LISTEN winga_messages");
        const recoveredFromFailure = state.attempts > 0;
        state.attempts = 0;
        if (recoveredFromFailure && typeof options.onResubscribe === "function") {
          try { Promise.resolve(options.onResubscribe()).catch(() => {}); } catch (_error) {}
        }
      } catch (error) {
        await scheduleReconnect();
        throw error;
      } finally { state.connecting = false; }
    };
    const subscription = { ready: null, async close() { state.stopped = true; if (state.timer) clearTimeout(state.timer); state.timer = null; await closeClient(); messageSubscriptions.delete(subscription); } };
    messageSubscriptions.add(subscription);
    subscription.ready = connect();
    return subscription;
  }
  async function deleteMessage(messageId, senderId) {
    return withTransaction(async (client) => {
      const result = await client.query(
        `DELETE FROM messages WHERE id = $1 AND sender_id = $2
         RETURNING sender_id AS "senderId", receiver_id AS "receiverId"`,
        [messageId, senderId]
      );
      if (result.rowCount) {
        const message = result.rows[0];
        await invalidateMessageReplay(client, [message.senderId, message.receiverId]);
      }
      return { deleted: Number(result.rowCount || 0) > 0 };
    });
  }

  async function markConversationRead(receiverId, senderId) {
    return withTransaction(async (client) => {
      const now = new Date().toISOString();
      const result = await client.query(
        `UPDATE messages
         SET is_read = TRUE, read_at = $3, is_delivered = TRUE, delivered_at = $3,
             updated_at = $3, row_version = row_version + 1
         WHERE receiver_id = $1 AND sender_id = $2 AND is_read = FALSE
         RETURNING conversation_id AS "conversationId"`,
        [receiverId, senderId, now]
      );
      const conversationIds = [...new Set((result.rows || []).map((row) => row.conversationId).filter(Boolean))];
      if (conversationIds.length) {
        await client.query(
          `UPDATE notifications
           SET is_read = TRUE, read_at = $2, row_version = row_version + 1
           WHERE user_id = $1 AND conversation_id = ANY($3::text[]) AND is_read = FALSE`,
          [receiverId, now, conversationIds]
        );
      }
      if (result.rowCount) await invalidateMessageReplay(client, [receiverId, senderId]);
      return {
        changed: Number(result.rowCount || 0) > 0,
        readAt: now,
        conversationId: conversationIds[0] || ""
      };
    });
  }

  async function markNotificationRead(notificationId, userId) {
    const now = new Date().toISOString();
    const result = await query(
      `UPDATE notifications
       SET is_read = TRUE, read_at = COALESCE(read_at, $3), row_version = row_version + 1
       WHERE id = $1 AND user_id = $2
       RETURNING read_at AS "readAt"`,
      [notificationId, userId, now]
    );
    return result.rowCount
      ? { updated: true, readAt: toISOString(result.rows?.[0]?.readAt) || now }
      : { updated: false, readAt: "" };
  }

  async function readUserNotifications(userId = "", options = {}) {
    const username = String(userId || "").trim().slice(0, 40);
    const limit = Math.max(1, Math.min(Number(options.limit || 100) || 100, 100));
    if (!username) return [];
    const result = await query(
      `SELECT
         id,
         user_id AS "userId",
         actor_username AS "actorUsername",
         type,
         message_id AS "messageId",
         conversation_id AS "conversationId",
         title,
         body,
         is_read AS "isRead",
         read_at AS "readAt",
         created_at AS "createdAt",
         (notification.type IN ('message','request') AND EXISTS(
           SELECT 1 FROM conversation_notification_preferences preference
           WHERE preference.owner_id=notification.user_id AND preference.peer_id=notification.actor_username
             AND preference.muted
         )) AS "alertsMuted"
       FROM notifications notification
       WHERE notification.user_id = $1
         AND ($3::text IS NULL OR notification.id=$3)
         AND (
           notification.type NOT IN ('message', 'request', 'follow', 'content', 'demand')
           OR notification.actor_username = ''
           OR notification.actor_username = $1
           OR NOT EXISTS (
             SELECT 1 FROM user_blocks blocked
             WHERE (blocked.blocker_username = $1 AND blocked.blocked_username = notification.actor_username)
                OR (blocked.blocker_username = notification.actor_username AND blocked.blocked_username = $1)
           )
         )
       ORDER BY notification.created_at DESC, notification.id DESC
       LIMIT $2`,
      [username, limit,typeof options.id==='string'?options.id:null]
    );
    return (result.rows || []).map((row) => ({
      ...row,
      isRead: Boolean(row.isRead),
      readAt: toISOString(row.readAt),
      createdAt: toISOString(row.createdAt)
    }));
  }

  async function resetUserPassword(username, passwordHash, options = {}) {
    return withTransaction(async (client) => {
      const expectedVersion = Number(options.expectedRowVersion || 0);
      const result = await client.query(
        `UPDATE users
         SET password = $2, updated_at = NOW(), row_version = row_version + 1
         WHERE username = $1 AND ($3::bigint = 0 OR row_version = $3::bigint)
         RETURNING row_version AS "rowVersion"`,
        [username, passwordHash, expectedVersion]
      );
      if (!result.rowCount) {
        return { updated: false, conflict: expectedVersion > 0, rowVersion: 0 };
      }
      await client.query("DELETE FROM sessions WHERE username = $1", [username]);
      return {
        updated: true,
        conflict: false,
        rowVersion: Number(result.rows?.[0]?.rowVersion || 0)
      };
    });
  }

  async function createPasswordRecoveryChallenge(challenge = {}) {
    return withTransaction(async (client) => {
      await client.query(
        `UPDATE password_recovery_challenges
         SET consumed_at = NOW(), delivery_status = CASE
           WHEN delivery_status = 'pending' THEN 'superseded'
           ELSE delivery_status
         END
         WHERE username = $1 AND consumed_at IS NULL`,
        [challenge.username]
      );
      await client.query(
        `INSERT INTO password_recovery_challenges (
           challenge_id, username, destination_hash, code_hash, requested_ip_hash,
           delivery_status, attempts, max_attempts, expires_at, created_at
         ) VALUES ($1,$2,$3,$4,$5,$6,0,$7,$8,$9)`,
        [
          challenge.challengeId,
          challenge.username,
          challenge.destinationHash,
          challenge.codeHash,
          challenge.requestedIpHash || "",
          challenge.deliveryStatus || "pending",
          Math.max(1, Number(challenge.maxAttempts || 5)),
          challenge.expiresAt,
          challenge.createdAt || new Date().toISOString()
        ]
      );
      await client.query(
        "DELETE FROM password_recovery_challenges WHERE created_at < NOW() - INTERVAL '7 days'"
      );
      return { created: true };
    });
  }

  async function completePasswordRecoveryChallenge(challengeId, codeHash, passwordHash, options = {}) {
    return withTransaction(async (client) => {
      const lookup = await client.query(
        `SELECT challenge_id AS "challengeId", username, code_hash AS "codeHash",
                attempts, max_attempts AS "maxAttempts", expires_at AS "expiresAt",
                consumed_at AS "consumedAt"
         FROM password_recovery_challenges
         WHERE challenge_id = $1
         FOR UPDATE`,
        [challengeId]
      );
      const challenge = lookup.rows?.[0];
      if (!challenge || challenge.consumedAt) {
        return { completed: false, code: "invalid_or_consumed", attemptsRemaining: 0 };
      }

      const expiresAt = new Date(challenge.expiresAt).getTime();
      const attempts = Math.max(0, Number(challenge.attempts || 0));
      const maxAttempts = Math.max(1, Number(challenge.maxAttempts || 5));
      if (!Number.isFinite(expiresAt) || expiresAt <= Date.now()) {
        await client.query(
          "UPDATE password_recovery_challenges SET consumed_at=NOW(), delivery_status='expired' WHERE challenge_id=$1",
          [challengeId]
        );
        return { completed: false, code: "expired", attemptsRemaining: 0 };
      }
      if (attempts >= maxAttempts) {
        await client.query(
          "UPDATE password_recovery_challenges SET consumed_at=NOW(), delivery_status='locked' WHERE challenge_id=$1",
          [challengeId]
        );
        return { completed: false, code: "attempts_exhausted", attemptsRemaining: 0 };
      }
      if (String(challenge.codeHash || "") !== String(codeHash || "")) {
        const nextAttempts = attempts + 1;
        await client.query(
          `UPDATE password_recovery_challenges
           SET attempts=$2,
               consumed_at=CASE WHEN $2 >= max_attempts THEN NOW() ELSE consumed_at END,
               delivery_status=CASE WHEN $2 >= max_attempts THEN 'locked' ELSE delivery_status END
           WHERE challenge_id=$1`,
          [challengeId, nextAttempts]
        );
        return {
          completed: false,
          code: nextAttempts >= maxAttempts ? "attempts_exhausted" : "invalid_code",
          attemptsRemaining: Math.max(0, maxAttempts - nextAttempts)
        };
      }

      const userUpdate = await client.query(
        `UPDATE users
         SET password=$2, updated_at=NOW(), row_version=row_version+1
         WHERE username=$1 AND role NOT IN ('admin','moderator')
         RETURNING username`,
        [challenge.username, passwordHash]
      );
      if (!userUpdate.rowCount) {
        await client.query(
          "UPDATE password_recovery_challenges SET consumed_at=NOW(), delivery_status='rejected' WHERE challenge_id=$1",
          [challengeId]
        );
        return { completed: false, code: "account_unavailable", attemptsRemaining: 0 };
      }

      await client.query("DELETE FROM sessions WHERE username=$1", [challenge.username]);
      await client.query(
        "UPDATE password_recovery_challenges SET consumed_at=NOW(), delivery_status='consumed' WHERE challenge_id=$1",
        [challengeId]
      );
      await insertNotificationRow(client, options.notification
        ? { ...options.notification, userId: challenge.username }
        : null);
      return { completed: true, code: "", username: challenge.username, attemptsRemaining: maxAttempts - attempts };
    });
  }

  async function runBootMaintenance(options = {}) {
    return withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", ["winga-boot-maintenance"]);
      const nowMs = Number(options.nowMs || Date.now()) || Date.now();
      const expiredResult = await client.query(
        "DELETE FROM sessions WHERE expires_at <= $1",
        [nowMs]
      );
      let adminSynced = false;
      const adminUser = options.adminUser;
      if (adminUser?.username && adminUser?.password) {
        const result = await client.query(
          `INSERT INTO users (
             username, full_name, password, phone_number, whatsapp_number,
             national_id, primary_category, role, status, verified_seller,
             verification_status, updated_at, created_at, row_version
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, 'admin', 'active', TRUE,
             'verified', $8, $9, 1
           )
           ON CONFLICT (username) DO UPDATE SET
             full_name = EXCLUDED.full_name,
             password = EXCLUDED.password,
             role = 'admin',
             status = 'active',
             verified_seller = TRUE,
             verification_status = 'verified',
             updated_at = EXCLUDED.updated_at,
             row_version = users.row_version + 1`,
          [
            adminUser.username,
            adminUser.fullName || adminUser.username,
            adminUser.password,
            adminUser.phoneNumber || `staff-${adminUser.username}`,
            adminUser.whatsappNumber || adminUser.phoneNumber || "",
            adminUser.nationalId || null,
            adminUser.primaryCategory || "",
            adminUser.updatedAt || new Date().toISOString(),
            adminUser.createdAt || new Date().toISOString()
          ]
        );
        adminSynced = Number(result.rowCount || 0) > 0;
      }
      return {
        expiredSessions: Number(expiredResult.rowCount || 0),
        adminSynced
      };
    });
  }

  async function updateUserRecord(user = {}, options = {}) {
    try {
      return await withTransaction(async (client) => {
        if (user.primaryCategory) {
          await client.query(
            `INSERT INTO categories (value, label, created_at)
             VALUES ($1, $1, NOW()) ON CONFLICT (value) DO NOTHING`,
            [user.primaryCategory]
          );
        }
        const expectedVersion = Number(options.expectedRowVersion || 0);
        const result = await client.query(
          `UPDATE users
           SET full_name = $2, phone_number = $3, whatsapp_number = $4,
               whatsapp_verification_status = $5, whatsapp_verified_at = $6,
               pending_whatsapp_number = $7, pending_whatsapp_code_hash = $8,
               pending_whatsapp_requested_at = $9, pending_whatsapp_expires_at = $10,
               payment_provider = $11, payment_number = $12,
               payment_recipient_name = $13, payment_instructions = $14,
               national_id = $15, primary_category = $16, role = $17, status = $18,
               moderation_reason = $19, moderation_note = $20, verified_seller = $21,
               profile_image = $22, identity_document_type = $23,
               identity_document_number = $24, identity_document_image = $25,
               verification_status = $26, verification_submitted_at = $27,
               moderated_at = $28, moderated_by = $29,
               shared_phone_viewer_ids = $30::jsonb, updated_at = $31,
               row_version = row_version + 1
           WHERE username = $1 AND ($32::bigint = 0 OR row_version = $32::bigint)
           RETURNING row_version AS "rowVersion"`,
          [
            user.username, user.fullName || user.username, user.phoneNumber,
            user.whatsappNumber || user.phoneNumber || "", user.whatsappVerificationStatus || "verified",
            user.whatsappVerifiedAt || null, user.pendingWhatsappNumber || "",
            user.pendingWhatsappCodeHash || "", user.pendingWhatsappRequestedAt || null,
            user.pendingWhatsappExpiresAt || null, user.paymentProvider || "",
            user.paymentNumber || "", user.paymentRecipientName || user.fullName || user.username,
            user.paymentInstructions || "", user.nationalId || null, user.primaryCategory || "",
            user.role || "seller", user.status || "active", user.moderationReason || "",
            user.moderationNote || "", Boolean(user.verifiedSeller), user.profileImage || "",
            user.identityDocumentType || "", user.identityDocumentNumber || user.nationalId || "",
            user.identityDocumentImage || "", user.verificationStatus || "",
            user.verificationSubmittedAt || null, user.moderatedAt || null,
            user.moderatedBy || "", stringifyJson(user.sharedPhoneViewerIds, []),
            user.updatedAt || new Date().toISOString(), expectedVersion
          ]
        );
        if (!result.rowCount) {
          return { updated: false, conflict: expectedVersion > 0, rowVersion: 0 };
        }
        if (options.revokeSessions) {
          await client.query("DELETE FROM sessions WHERE username = $1", [user.username]);
        } else {
          await client.query(
            `UPDATE sessions
             SET full_name = $2, primary_category = $3, role = $4, status = $5,
                 profile_image = $6, verification_status = $7,
                 row_version = row_version + 1
             WHERE username = $1`,
            [
              user.username, user.fullName || user.username, user.primaryCategory || "",
              user.role || "seller", user.status || "active", user.profileImage || "",
              user.verificationStatus || ""
            ]
          );
        }
        if (options.syncWhatsapp) {
          await client.query(
            `UPDATE products SET whatsapp = $2, updated_at = NOW(), row_version = row_version + 1
             WHERE uploaded_by = $1`,
            [user.username, user.whatsappNumber || user.phoneNumber || ""]
          );
        }
        if (options.hideProducts) {
          await client.query(
            `UPDATE products
             SET status = 'rejected', moderation_note = $2, moderated_at = $3,
                 moderated_by = $4, updated_at = $3, row_version = row_version + 1
             WHERE uploaded_by = $1`,
            [
              user.username,
              options.productModerationNote || `Listing hidden after account ${user.status}.`,
              user.updatedAt || new Date().toISOString(),
              user.moderatedBy || ""
            ]
          );
        }
        await insertNotificationRow(client, options.notification);
        if (options.moderationAction?.id) {
          const action = options.moderationAction;
          await client.query(
            `INSERT INTO moderation_actions (
               id, admin_username, action_type, target_user_id, target_product_id,
               reason, note, created_at
             ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
             ON CONFLICT (id) DO NOTHING`,
            [
              action.id, action.adminUsername, action.actionType, action.targetUserId || "",
              action.targetProductId || "", action.reason || "", action.note || "",
              action.createdAt || new Date().toISOString()
            ]
          );
        }
        return {
          updated: true,
          conflict: false,
          rowVersion: Number(result.rows?.[0]?.rowVersion || 0)
        };
      });
    } catch (error) {
      const conflict = getUserConflictField(error);
      if (conflict) return { updated: false, conflict: true, conflictField: conflict, rowVersion: 0 };
      throw error;
    }
  }

  async function saveAppSettings(settings = {}) {
    const result = await query(
      `INSERT INTO app_settings (id, settings, updated_at, updated_by, row_version)
       VALUES (1, $1::jsonb, $2, $3, 1)
       ON CONFLICT (id) DO UPDATE SET
         settings = EXCLUDED.settings, updated_at = EXCLUDED.updated_at,
         updated_by = EXCLUDED.updated_by, row_version = app_settings.row_version + 1
       RETURNING row_version AS "rowVersion"`,
      [stringifyJson(settings, {}), settings.updatedAt || new Date().toISOString(), settings.updatedBy || ""]
    );
    return { updated: true, rowVersion: Number(result.rows?.[0]?.rowVersion || 1) };
  }

  async function saveCategory(category = {}) {
    const result = await query(
      `INSERT INTO categories (value, label, created_at)
       VALUES ($1, $2, $3)
       ON CONFLICT (value) DO UPDATE SET label = EXCLUDED.label
       RETURNING value`,
      [category.value, category.label, category.createdAt || new Date().toISOString()]
    );
    return { updated: Number(result.rowCount || 0) > 0 };
  }

  async function createPromotion(promotion = {}) {
    return withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [
        `winga-promotion:${promotion.productId}:${promotion.type}`
      ]);
      const productResult = await client.query(
        "SELECT uploaded_by AS \"uploadedBy\" FROM products WHERE id = $1",
        [promotion.productId]
      );
      if (!productResult.rowCount) return { created: false, code: "product_not_found" };
      if (productResult.rows[0].uploadedBy !== promotion.sellerUsername) {
        return { created: false, code: "not_owner" };
      }
      const activeResult = await client.query(
        `SELECT 1 FROM promotions
         WHERE product_id = $1 AND type = $2 AND status IN ('pending', 'active') LIMIT 1`,
        [promotion.productId, promotion.type]
      );
      if (activeResult.rowCount) return { created: false, code: "active_promotion" };
      const paymentClaim = await client.query(
        `SELECT 1 FROM payment_transaction_claims WHERE transaction_reference = $1
         UNION ALL
         SELECT 1 FROM promotion_transaction_claims WHERE transaction_reference = $1
         LIMIT 1`,
        [promotion.transactionReference]
      );
      if (paymentClaim.rowCount) return { created: false, code: "duplicate_transaction" };
      const claimResult = await client.query(
        `INSERT INTO promotion_transaction_claims (transaction_reference, promotion_id)
         VALUES ($1, $2) ON CONFLICT DO NOTHING RETURNING transaction_reference`,
        [promotion.transactionReference, promotion.id]
      );
      if (!claimResult.rowCount) return { created: false, code: "duplicate_transaction" };
      await client.query(
        `INSERT INTO promotions (
           id, product_id, seller_username, type, status, amount_paid, payment_method,
           transaction_reference, payment_status, start_date, end_date, created_at,
           updated_at, approved_at, baseline_views, baseline_likes, disabled_at,
           disabled_by, row_version
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,$18,1)`,
        [
          promotion.id, promotion.productId, promotion.sellerUsername, promotion.type,
          promotion.status || "pending", Number(promotion.amountPaid || 0),
          promotion.paymentMethod || "mobile_money", promotion.transactionReference,
          promotion.paymentStatus || "pending", promotion.startDate, promotion.endDate,
          promotion.createdAt, promotion.updatedAt, promotion.approvedAt || null,
          Number(promotion.baselineViews || 0), Number(promotion.baselineLikes || 0),
          promotion.disabledAt || null, promotion.disabledBy || ""
        ]
      );
      return { created: true, code: "", rowVersion: 1 };
    });
  }

  async function updatePromotion(promotion = {}, expectedStatus = "") {
    const result = await query(
      `UPDATE promotions SET
         status=$2, amount_paid=$3, payment_status=$4, start_date=$5, end_date=$6,
         updated_at=$7, approved_at=$8, baseline_views=$9, baseline_likes=$10,
         disabled_at=$11, disabled_by=$12, row_version=row_version+1
       WHERE id=$1 AND ($13 = '' OR status=$13)
       RETURNING row_version AS "rowVersion"`,
      [
        promotion.id, promotion.status, Number(promotion.amountPaid || 0), promotion.paymentStatus,
        promotion.startDate, promotion.endDate, promotion.updatedAt, promotion.approvedAt || null,
        Number(promotion.baselineViews || 0), Number(promotion.baselineLikes || 0),
        promotion.disabledAt || null, promotion.disabledBy || "", expectedStatus
      ]
    );
    return result.rowCount
      ? { updated: true, rowVersion: Number(result.rows?.[0]?.rowVersion || 0) }
      : { updated: false, rowVersion: 0 };
  }

  async function createReview(review = {}) {
    return withTransaction(async (client) => {
      const delivered = await client.query(
        `SELECT o.seller_username FROM orders o JOIN products p ON p.id=o.product_id
         WHERE o.product_id=$1 AND o.buyer_username=$2 AND o.status='delivered'
           AND o.seller_username<>$2 AND p.uploaded_by<>$2
         ORDER BY o.created_at DESC,o.id LIMIT 1 FOR SHARE OF o,p`,
        [review.productId, review.userId]
      );
      if (!delivered.rowCount) return { created: false, code: "not_delivered" };
      const claim = await client.query(
        `INSERT INTO review_claims (user_id, product_id, review_id)
         VALUES ($1,$2,$3) ON CONFLICT DO NOTHING RETURNING review_id`,
        [review.userId, review.productId, review.id]
      );
      if (!claim.rowCount) return { created: false, code: "duplicate_review" };
      const inserted=await client.query(
        `INSERT INTO reviews (id,user_id,product_id,seller_id,rating,comment,verified_buyer,date,row_version)
         VALUES ($1,$2,$3,$4,$5,$6,TRUE,clock_timestamp(),1) RETURNING seller_id,date`,
        [review.id, review.userId, review.productId, delivered.rows[0].seller_username, Number(review.rating), review.comment]
      );
      await upsertContentVisibility(client, "review", review.id, review.userId, review.visibility);
      return { created: true, code: "",review:{sellerId:inserted.rows[0]?.seller_id||delivered.rows[0].seller_username,date:toISOString(inserted.rows[0]?.date),verifiedBuyer:true} };
    });
  }

  async function readProductReviews(productId = "", options = {}) {
    const safeProductId = String(productId || "").trim().slice(0, 80);
    const viewer = String(options.viewerUsername || "").trim().slice(0, 40);
    const isStaffViewer = Boolean(options.isStaffViewer);
    const params = [safeProductId];
    let accessSql = "visibility.visibility = 'public'";
    let productAccessSql = `product.status = 'approved' AND COALESCE((
      SELECT product_visibility.visibility
      FROM public_content_visibility product_visibility
      WHERE product_visibility.content_type = 'product' AND product_visibility.content_id = product.id
    ), 'public') = 'public'`;
    if (isStaffViewer) {
      accessSql = "TRUE";
      productAccessSql = "TRUE";
    } else if (viewer) {
      params.push(viewer);
      accessSql = `(
        review.user_id = $2
        OR (
          NOT EXISTS (
            SELECT 1 FROM user_blocks review_block
            WHERE (review_block.blocker_username = $2 AND review_block.blocked_username = review.user_id)
               OR (review_block.blocker_username = review.user_id AND review_block.blocked_username = $2)
          )
          AND (
            visibility.visibility = 'public'
            OR (
              visibility.visibility = 'followers'
              AND EXISTS (
                SELECT 1 FROM user_follows review_follow
                WHERE review_follow.follower_username = $2
                  AND review_follow.followed_username = review.user_id
                  AND review_follow.status = 'active'
              )
            )
          )
        )
      )`;
      productAccessSql = `(
        product.uploaded_by = $2
        OR (
          product.status = 'approved'
          AND NOT EXISTS (
            SELECT 1 FROM user_blocks product_block
            WHERE (product_block.blocker_username = $2 AND product_block.blocked_username = product.uploaded_by)
               OR (product_block.blocker_username = product.uploaded_by AND product_block.blocked_username = $2)
          )
          AND (
            COALESCE((SELECT visibility FROM public_content_visibility
                      WHERE content_type = 'product' AND content_id = product.id), 'public') = 'public'
            OR (
              COALESCE((SELECT visibility FROM public_content_visibility
                        WHERE content_type = 'product' AND content_id = product.id), 'public') = 'followers'
              AND EXISTS (
                SELECT 1 FROM user_follows product_follow
                WHERE product_follow.follower_username = $2
                  AND product_follow.followed_username = product.uploaded_by
                  AND product_follow.status = 'active'
              )
            )
          )
        )
      )`;
    }
    const result = await query(
      `SELECT review.id,
              review.user_id AS "userId",
              review.product_id AS "productId",
              review.seller_id AS "sellerId",
              review.rating,
              review.comment,
              review.verified_buyer AS "verifiedBuyer",
              review.date,
              visibility.visibility
       FROM reviews review
       JOIN products product ON product.id = review.product_id
       LEFT JOIN LATERAL (
         SELECT COALESCE((
           SELECT stored_visibility.visibility
           FROM public_content_visibility stored_visibility
           WHERE stored_visibility.content_type = 'review'
             AND stored_visibility.content_id = review.id
         ), 'public') AS visibility
       ) visibility ON TRUE
       WHERE review.product_id = $1 AND review.user_id<>review.seller_id AND review.user_id<>product.uploaded_by AND ${productAccessSql} AND ${accessSql}
       ORDER BY review.date DESC, review.id DESC
       LIMIT 100`,
      params
    );
    return result.rows || [];
  }

  async function setPublicContentVisibility(ownerUsername = "", contentType = "", contentId = "", visibility = "") {
    const owner = String(ownerUsername || "").trim().slice(0, 40);
    const requestedType = String(contentType || "").trim().toLowerCase();
    const storageType = requestedType === "review" ? "review" : "product";
    const id = String(contentId || "").trim().slice(0, 80);
    const nextVisibility = String(visibility || "").trim().toLowerCase();
    if (!owner || !id || !["product", "reel", "review"].includes(requestedType)
      || !["public", "followers", "private"].includes(nextVisibility)) {
      return { updated: false, code: "invalid_visibility" };
    }
    return withTransaction(async (client) => {
      let owned;
      if (storageType === "review") {
        owned = await client.query(
          "SELECT id FROM reviews WHERE id = $1 AND user_id = $2 FOR UPDATE",
          [id, owner]
        );
      } else {
        owned = await client.query(
          `SELECT id, category, media_items AS "mediaItems"
           FROM products WHERE id = $1 AND uploaded_by = $2 FOR UPDATE`,
          [id, owner]
        );
        if (owned.rowCount && requestedType === "reel") {
          const row = owned.rows?.[0] || {};
          const isReel = String(row.category || "") === "reels"
            || normalizeProductMediaItems({ mediaItems: parseJson(row.mediaItems, []) }).some((item) => item.type === "video");
          if (!isReel) return { updated: false, code: "content_type_mismatch" };
        }
      }
      if (!owned.rowCount) return { updated: false, code: "content_not_found" };
      await upsertContentVisibility(client, storageType, id, owner, nextVisibility);
      return { updated: true, contentType: requestedType, contentId: id, visibility: nextVisibility };
    });
  }

  async function createReport(report = {}) {
    return withTransaction(async (client) => {
      const claim = await client.query(
        `INSERT INTO open_report_claims (
           reporter_user_id,target_type,target_user_id,target_product_id,report_id
         ) VALUES ($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING report_id`,
        [report.reporterUserId, report.targetType, report.targetUserId || "", report.targetProductId || "", report.id]
      );
      if (!claim.rowCount) return { created: false, code: "duplicate_report" };
      await client.query(
        `INSERT INTO reports (
           id,target_type,target_user_id,target_product_id,reporter_user_id,reason,
           description,status,review_note,reviewed_by,created_at,updated_at,row_version
         ) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,1)`,
        [
          report.id, report.targetType, report.targetUserId || "", report.targetProductId || "",
          report.reporterUserId, report.reason, report.description || "", report.status || "open",
          report.reviewNote || "", report.reviewedBy || "", report.createdAt, report.updatedAt
        ]
      );
      return { created: true, code: "" };
    });
  }

  async function reviewReport(report = {}, expectedStatus = "open") {
    return withTransaction(async (client) => {
      const result = await client.query(
        `UPDATE reports SET status=$2, review_note=$3, reviewed_by=$4, updated_at=$5,
           row_version=row_version+1
         WHERE id=$1 AND status=$6
         RETURNING reporter_user_id AS "reporterUserId", target_type AS "targetType",
           target_user_id AS "targetUserId", target_product_id AS "targetProductId",
           row_version AS "rowVersion"`,
        [report.id, report.status, report.reviewNote || "", report.reviewedBy || "", report.updatedAt, expectedStatus]
      );
      const row = result.rows?.[0];
      if (!row) return { updated: false, rowVersion: 0 };
      if (report.status !== "open") {
        await client.query(
          `DELETE FROM open_report_claims
           WHERE reporter_user_id=$1 AND target_type=$2 AND target_user_id=$3 AND target_product_id=$4`,
          [row.reporterUserId, row.targetType, row.targetUserId || "", row.targetProductId || ""]
        );
      }
      return { updated: true, rowVersion: Number(row.rowVersion || 0) };
    });
  }

  async function withTransaction(work) {
    const transactionStartedAt = Date.now();
    const ownsClient = typeof pool.connect === "function";
    let client = pool;
    if (ownsClient) {
      const acquireStartedAt = Date.now();
      try {
        client = await pool.connect();
      } catch (error) {
        primaryDatabaseMetrics.transactionErrors += 1;
        throw error;
      } finally {
        const waitMs = Math.max(0, Date.now() - acquireStartedAt);
        primaryDatabaseMetrics.connectionAcquisitions += 1;
        primaryDatabaseMetrics.lastConnectionWaitMs = waitMs;
        primaryDatabaseMetrics.maxConnectionWaitMs = Math.max(primaryDatabaseMetrics.maxConnectionWaitMs, waitMs);
        if (waitMs >= 10) primaryDatabaseMetrics.connectionWaits += 1;
      }
    }
    primaryDatabaseMetrics.transactions += 1;
    try {
      await client.query("BEGIN");
      const result = await work(client);
      await client.query("COMMIT");
      return result;
    } catch (error) {
      primaryDatabaseMetrics.transactionErrors += 1;
      await client.query("ROLLBACK");
      throw error;
    } finally {
      const durationMs = Math.max(0, Date.now() - transactionStartedAt);
      primaryDatabaseMetrics.lastTransactionDurationMs = durationMs;
      primaryDatabaseMetrics.maxTransactionDurationMs = Math.max(primaryDatabaseMetrics.maxTransactionDurationMs, durationMs);
      if (durationMs >= slowQueryThresholdMs) {
        primaryDatabaseMetrics.slowTransactions += 1;
        primaryDatabaseMetrics.lastSlowTransactionAt = new Date().toISOString();
      }
      if (ownsClient && typeof client.release === "function") {
        client.release();
      }
    }
  }

  async function insertNotificationRow(client, notification = {}) {
    if (!notification?.id || !notification?.userId) {
      return;
    }
    await client.query(
      `INSERT INTO notifications (
         id, user_id, actor_username, type, message_id, conversation_id, title, body,
         is_read, read_at, created_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)
       ON CONFLICT (id) DO NOTHING`,
      [
        notification.id,
        notification.userId,
        notification.actorUsername || "",
        notification.type || "message",
        notification.messageId || "",
        notification.conversationId || "",
        notification.title || "",
        notification.body || "",
        Boolean(notification.isRead),
        notification.readAt || null,
        notification.createdAt || new Date().toISOString()
      ]
    );
  }

  async function insertSessionRow(client, session = {}) {
    await client.query(
      `INSERT INTO sessions (
         token, session_id, username, full_name, primary_category, role, status,
         profile_image, verification_status, created_at, last_seen_at, last_rotated_at,
         ip_hash, user_agent_hash, device_type, cf_ray, step_up_verified_at, risk_score,
         risk_level, expires_at, row_version
       ) VALUES (
         $1, $2, $3, $4, $5, $6, $7,
         $8, $9, $10, $11, $12,
         $13, $14, $15, $16, $17, $18,
         $19, $20, 1
       )`,
      [
        session.token,
        session.sessionId || "",
        session.username,
        session.fullName || session.username,
        session.primaryCategory || "",
        session.role || "seller",
        session.status || "active",
        session.profileImage || "",
        session.verificationStatus || "",
        session.createdAt || new Date().toISOString(),
        session.lastSeenAt || session.createdAt || new Date().toISOString(),
        session.lastRotatedAt || session.createdAt || new Date().toISOString(),
        session.ipHash || "",
        session.userAgentHash || "",
        session.deviceType || "unknown",
        session.cfRay || "",
        session.stepUpVerifiedAt || null,
        Math.max(0, Number(session.riskScore || 0)),
        session.riskLevel || "low",
        Number(session.expiresAt || 0)
      ]
    );
  }

  async function enforceActiveSessionLimit(client, username, currentToken, maxActiveSessions = 5) {
    const safeLimit = Math.max(1, Math.min(Number(maxActiveSessions || 5) || 5, 20));
    await client.query(
      `DELETE FROM sessions
       WHERE token IN (
         SELECT token
         FROM sessions
         WHERE username = $1 AND token <> $2
         ORDER BY expires_at DESC, last_seen_at DESC, token DESC
         OFFSET $3
       )`,
      [username, currentToken, Math.max(0, safeLimit - 1)]
    );
  }

  function getUserConflictField(error) {
    if (String(error?.code || "") !== "23505") {
      return "";
    }
    const constraint = String(error?.constraint || "").toLowerCase();
    if (constraint.includes("phone")) return "phoneNumber";
    if (constraint.includes("national")) return "nationalId";
    if (constraint.includes("username") || constraint.includes("users_pkey")) return "username";
    return "user";
  }

  async function createUserWithSession(user = {}, session = {}, options = {}) {
    try {
      return await withTransaction(async (client) => {
        await client.query(
          `INSERT INTO users (
             username, full_name, password, phone_number, national_id, primary_category, role, status,
             moderation_reason, moderation_note, verified_seller, profile_image, identity_document_type,
             identity_document_number, identity_document_image, verification_status,
             verification_submitted_at, moderated_at, moderated_by, updated_at, created_at, row_version
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8,
             $9, $10, $11, $12, $13,
             $14, $15, $16,
             $17, $18, $19, $20, $21, 1
           )`,
          [
            user.username,
            user.fullName || user.username,
            user.password,
            user.phoneNumber,
            user.nationalId || null,
            user.primaryCategory || "",
            user.role || "seller",
            user.status || "active",
            user.moderationReason || "",
            user.moderationNote || "",
            Boolean(user.verifiedSeller),
            user.profileImage || "",
            user.identityDocumentType || "",
            user.identityDocumentNumber || user.nationalId || "",
            user.identityDocumentImage || "",
            user.verificationStatus || "",
            user.verificationSubmittedAt || null,
            user.moderatedAt || null,
            user.moderatedBy || "",
            user.updatedAt || user.createdAt || new Date().toISOString(),
            user.createdAt || new Date().toISOString()
          ]
        );
        await client.query(
          `UPDATE users
           SET whatsapp_number = $2, whatsapp_verification_status = $3,
               whatsapp_verified_at = $4, payment_provider = $5, payment_number = $6,
               payment_recipient_name = $7, payment_instructions = $8,
               shared_phone_viewer_ids = $9::jsonb
           WHERE username = $1`,
          [
            user.username, user.whatsappNumber || user.phoneNumber || "",
            user.whatsappVerificationStatus || "verified", user.whatsappVerifiedAt || user.createdAt || null,
            user.paymentProvider || "", user.paymentNumber || "",
            user.paymentRecipientName || user.fullName || user.username,
            user.paymentInstructions || "", stringifyJson(user.sharedPhoneViewerIds, [])
          ]
        );
        await insertSessionRow(client, session);
        await enforceActiveSessionLimit(client, user.username, session.token, options.maxActiveSessions);
        return { created: true, conflict: "" };
      });
    } catch (error) {
      const conflict = getUserConflictField(error);
      if (conflict) {
        return { created: false, conflict };
      }
      throw error;
    }
  }

  async function createLoginSession(user = {}, session = {}, options = {}) {
    return withTransaction(async (client) => {
      if (options.passwordHash) {
        await client.query(
          `UPDATE users
           SET password = $2, updated_at = NOW(), row_version = row_version + 1
           WHERE username = $1`,
          [user.username, options.passwordHash]
        );
      }
      await client.query("DELETE FROM sessions WHERE expires_at < $1", [Date.now()]);
      await insertSessionRow(client, session);
      await enforceActiveSessionLimit(client, user.username, session.token, options.maxActiveSessions);
      await insertNotificationRow(client, options.notification);
      return { created: true };
    });
  }

  async function replaceSession(currentToken, session = {}, options = {}) {
    const safeCurrentToken = String(currentToken || "").trim().slice(0, 160);
    const safeNextToken = String(session.token || "").trim().slice(0, 160);
    const safeSessionId = String(session.sessionId || "").trim().slice(0, 80);
    if (!safeCurrentToken || !safeNextToken || !safeSessionId) {
      return { updated: false };
    }

    return withTransaction(async (client) => {
      const result = await client.query(
        `UPDATE sessions
         SET token = $2,
             session_id = $3,
             username = $4,
             full_name = $5,
             primary_category = $6,
             role = $7,
             status = $8,
             profile_image = $9,
             verification_status = $10,
             created_at = $11,
             last_seen_at = $12,
             last_rotated_at = $13,
             ip_hash = $14,
             user_agent_hash = $15,
             device_type = $16,
             cf_ray = $17,
             step_up_verified_at = $18,
             risk_score = $19,
             risk_level = $20,
             expires_at = $21,
             row_version = row_version + 1
         WHERE token = $1 OR session_id = $3
         RETURNING row_version AS "rowVersion"`,
        [
          safeCurrentToken,
          safeNextToken,
          safeSessionId,
          String(session.username || "").trim().slice(0, 40),
          String(session.fullName || session.username || "").trim().slice(0, 120),
          String(session.primaryCategory || "").trim().slice(0, 80),
          session.role || "seller",
          session.status || "active",
          session.profileImage || "",
          session.verificationStatus || "",
          session.createdAt || new Date().toISOString(),
          session.lastSeenAt || new Date().toISOString(),
          session.lastRotatedAt || new Date().toISOString(),
          session.ipHash || "",
          session.userAgentHash || "",
          session.deviceType || "unknown",
          session.cfRay || "",
          session.stepUpVerifiedAt || null,
          Math.max(0, Number(session.riskScore || 0)),
          session.riskLevel || "low",
          Number(session.expiresAt || 0)
        ]
      );
      if (!result.rowCount) {
        return { updated: false };
      }
      await insertNotificationRow(client, options.notification);
      return {
        updated: true,
        rowVersion: Number(result.rows?.[0]?.rowVersion || 0)
      };
    });
  }

  async function readRealtimeSession(token, username) {
    const result = await query(
      `SELECT s.username, s.expires_at AS "expiresAt", u.role, u.status
       FROM sessions s JOIN users u ON u.username = s.username
       WHERE s.token = $1 AND s.username = $2 AND s.expires_at > $3`,
      [token, username, Date.now()]
    );
    return result.rows[0] || null;
  }

  async function resolveConversationTransportSession(sessionId, username) {
    const result = await query(`SELECT s.token,s.username,s.session_id AS "sessionId",s.expires_at AS "expiresAt"
      FROM sessions s JOIN users u ON u.username=s.username
      JOIN conversation_delivery_devices d ON d.device_id=s.session_id AND d.owner_id=s.username
      WHERE s.session_id=$1 AND s.username=$2 AND s.expires_at>$3
        AND u.status='active' AND d.revoked_at IS NULL`, [sessionId,username,Date.now()]);
    return result.rows[0] || null;
  }

  async function deleteSessionByToken(token) {
    const safeToken = String(token || "").trim().slice(0, 160);
    if (!safeToken) {
      return { deleted: false };
    }
    const result = await query("DELETE FROM sessions WHERE token = $1", [safeToken]);
    return { deleted: Number(result.rowCount || 0) > 0 };
  }

  async function deleteSessionById(sessionId, options = {}) {
    const safeSessionId = String(sessionId || "").trim().slice(0, 80);
    const safeUsername = String(options.username || "").trim().slice(0, 40);
    if (!safeSessionId) {
      return { deleted: false };
    }
    return withTransaction(async (client) => {
      const params = [safeSessionId];
      const usernameClause = safeUsername ? " AND username = $2" : "";
      if (safeUsername) {
        params.push(safeUsername);
      }
      const result = await client.query(
        `DELETE FROM sessions WHERE session_id = $1${usernameClause}`,
        params
      );
      if (!result.rowCount) {
        return { deleted: false };
      }
      await insertNotificationRow(client, options.notification);
      return { deleted: true };
    });
  }

  async function appendIntelligenceSignals(signals = []) {
    const rows = (Array.isArray(signals) ? signals : []).filter(signal => signal?.signalId).slice(0, 100);
    if (!rows.length) return { inserted: 0, intelligenceTypes: [] };
    const params = [];
    const values = rows.map((signal, index) => {
      const offset = index * 17;
      params.push(
        String(signal.signalId).slice(0, 100), String(signal.schemaVersion || "").slice(0, 80),
        String(signal.intelligenceType || "").slice(0, 60), String(signal.intelligenceVersion || "").slice(0, 40),
        String(signal.subjectType || "").slice(0, 40), String(signal.subjectId || "").slice(0, 120),
        String(signal.signalName || "").slice(0, 80), stringifyJson(signal.value, 0),
        Math.max(0, Math.min(1, Number(signal.confidence || 0))), Math.max(1, Number(signal.evidenceCount || 1)),
        stringifyJson(signal.observedFrom, []), signal.validFrom, signal.validUntil,
        signal.geographicScope ? stringifyJson(signal.geographicScope, {}) : null,
        signal.temporalScope ? stringifyJson(signal.temporalScope, {}) : null,
        String(signal.modelVersion || "").slice(0, 80),
        JSON.stringify({ ruleVersion: String(signal.ruleVersion || "").slice(0, 80), featureVersion: String(signal.featureVersion || "").slice(0, 80) })
      );
      const p = number => `$${offset + number}`;
      return `(${p(1)},${p(2)},${p(3)},${p(4)},${p(5)},${p(6)},${p(7)},${p(8)}::jsonb,${p(9)},${p(10)},${p(11)}::jsonb,${p(12)},${p(13)},${p(14)}::jsonb,${p(15)}::jsonb,${p(16)},(${p(17)}::jsonb->>'ruleVersion'),(${p(17)}::jsonb->>'featureVersion'),NOW())`;
    });
    const inserted = await query(
      `INSERT INTO intelligence_signals (
         signal_id,schema_version,intelligence_type,intelligence_version,subject_type,subject_id,
         signal_name,value,confidence,evidence_count,observed_from,valid_from,valid_until,
         geographic_scope,temporal_scope,model_version,rule_version,feature_version,created_at
       ) VALUES ${values.join(",")}
       ON CONFLICT (signal_id) DO NOTHING
       RETURNING intelligence_type`,
      params
    );
    const counts = (inserted.rows || []).reduce((result, row) => {
      const key = String(row.intelligence_type || "");
      if (key) result.set(key, Number(result.get(key) || 0) + 1);
      return result;
    }, new Map());
    await Promise.all(Array.from(counts.entries()).map(([intelligenceId, count]) => query(
      `INSERT INTO intelligence_module_health (
         intelligence_id,status,processed_count,signal_count,last_success_at,updated_at
       ) VALUES ($1,'healthy',1,$2,NOW(),NOW())
       ON CONFLICT (intelligence_id) DO UPDATE SET
         status='healthy',processed_count=intelligence_module_health.processed_count+1,
         signal_count=intelligence_module_health.signal_count+EXCLUDED.signal_count,
         last_success_at=NOW(),last_failure_code='',updated_at=NOW()`,
      [intelligenceId, count]
    )));
    return { inserted: Number(inserted.rowCount || 0), intelligenceTypes: Array.from(counts.keys()) };
  }

  async function recordIntelligenceLearnerFailure(intelligenceId = "", error = null, options = {}) {
    const safeId = String(intelligenceId || "unknown").trim().toLowerCase().slice(0, 60) || "unknown";
    const failureCode = String(error?.code || options.failureCode || "learner_failed").trim().slice(0, 80);
    const circuitSeconds = Math.max(0, Math.min(Number(options.circuitSeconds || 0) || 0, 3600));
    await query(
      `INSERT INTO intelligence_module_health (
         intelligence_id,status,failure_count,circuit_open_until,last_failure_at,last_failure_code,updated_at
       ) VALUES ($1,$2,1,CASE WHEN $3::int>0 THEN NOW()+($3||' seconds')::interval ELSE NULL END,NOW(),$4,NOW())
       ON CONFLICT (intelligence_id) DO UPDATE SET
         status=EXCLUDED.status,failure_count=intelligence_module_health.failure_count+1,
         circuit_open_until=EXCLUDED.circuit_open_until,last_failure_at=NOW(),
         last_failure_code=EXCLUDED.last_failure_code,updated_at=NOW()`,
      [safeId, circuitSeconds > 0 ? "disabled" : "degraded", circuitSeconds, failureCode]
    );
    return { recorded: true, intelligenceId: safeId };
  }

  async function readWipMindHealth() {
    const result = await readQuery(
      `SELECT
         (SELECT COUNT(*)::int FROM intelligence_signals WHERE valid_until>NOW()) AS "activeSignals",
         (SELECT COUNT(*)::int FROM intelligence_signals WHERE valid_until<=NOW()) AS "staleSignals",
         (SELECT COUNT(*)::int FROM intelligence_decisions WHERE expires_at>NOW()) AS "activeDecisions",
         (SELECT COUNT(*)::int FROM intelligence_action_results WHERE status='EXECUTED') AS "executedActions",
         (SELECT COUNT(*)::int FROM intelligence_action_results WHERE status='FAILED') AS "failedActions",
         COUNT(*) FILTER (WHERE status='healthy')::int AS "healthyLearners",
         COUNT(*) FILTER (WHERE status='degraded')::int AS "degradedLearners",
         COUNT(*) FILTER (WHERE status='disabled' AND circuit_open_until>NOW())::int AS "isolatedLearners",
         COALESCE(SUM(processed_count),0)::int AS "observationsLearned",
         COALESCE(SUM(signal_count),0)::int AS "signalsGenerated",
         COALESCE(SUM(failure_count),0)::int AS "learnerFailures"
       FROM intelligence_module_health`
    );
    const row = result.rows[0] || {};
    return Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value || 0)]));
  }

  async function readWipRuntimeCounts() {
    const [summaryResult, signalResult, decisionResult, actionResult, moduleResult] = await Promise.all([
      query(
        `SELECT
           (SELECT COUNT(*)::int FROM intelligence_signals) AS "totalSignals",
           (SELECT COUNT(*)::int FROM intelligence_signals WHERE valid_until>NOW()) AS "activeSignals",
           (SELECT COUNT(*)::int FROM intelligence_signals WHERE valid_until<=NOW()) AS "staleSignals",
           (SELECT MAX(created_at) FROM intelligence_signals) AS "latestSignalAt",
           (SELECT COUNT(*)::int FROM intelligence_decisions) AS "totalDecisions",
           (SELECT COUNT(*)::int FROM intelligence_decisions WHERE expires_at>NOW()) AS "activeDecisions",
           (SELECT COUNT(*)::int FROM intelligence_decisions WHERE expires_at<=NOW()) AS "expiredDecisions",
           (SELECT MAX(created_at) FROM intelligence_decisions) AS "latestDecisionAt",
           (SELECT COUNT(*)::int FROM intelligence_action_results) AS "totalActions",
           (SELECT MAX(completed_at) FROM intelligence_action_results) AS "latestActionAt",
           (SELECT COUNT(*)::int FROM intelligence_decision_outcomes) AS "totalDecisionOutcomes",
           (SELECT COUNT(*)::int FROM intelligence_decision_outcomes WHERE business_outcome=TRUE) AS "businessDecisionOutcomes",
           (SELECT MAX(occurred_at) FROM intelligence_decision_outcomes) AS "latestDecisionOutcomeAt"`
      ),
      query(
        `SELECT intelligence_type AS "intelligenceType", COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE valid_until>NOW())::int AS active
         FROM intelligence_signals
         GROUP BY intelligence_type
         ORDER BY intelligence_type`
      ),
      query(
        `SELECT decision_type AS "decisionType", COUNT(*)::int AS total,
                COUNT(*) FILTER (WHERE expires_at>NOW())::int AS active
         FROM intelligence_decisions
         GROUP BY decision_type
         ORDER BY decision_type`
      ),
      query(
        `SELECT
           COUNT(*) FILTER (WHERE status='EXECUTED')::int AS executed,
           COUNT(*) FILTER (WHERE status='SKIPPED')::int AS skipped,
           COUNT(*) FILTER (WHERE status='FAILED')::int AS failed,
           COUNT(*) FILTER (WHERE status='EXPIRED')::int AS expired,
           COUNT(*) FILTER (WHERE status='REJECTED_BY_POLICY')::int AS "rejectedByPolicy"
         FROM intelligence_action_results`
      ),
      query(
        `SELECT intelligence_id AS "intelligenceId", status,
                processed_count::int AS "processedCount", signal_count::int AS "signalCount",
                failure_count::int AS "failureCount", circuit_open_until AS "circuitOpenUntil",
                last_success_at AS "lastSuccessAt", last_failure_at AS "lastFailureAt"
         FROM intelligence_module_health
         ORDER BY intelligence_id`
      )
    ]);
    const summary = summaryResult.rows[0] || {};
    return {
      schemaVersion: "2026-09-16.wip-runtime-counts.v2",
      privacy: "ops-aggregate-only",
      source: "postgres-primary",
      countedAt: new Date().toISOString(),
      signals: {
        total: Number(summary.totalSignals || 0),
        active: Number(summary.activeSignals || 0),
        stale: Number(summary.staleSignals || 0),
        latestAt: toISOString(summary.latestSignalAt),
        byIntelligence: (signalResult.rows || []).map((row) => ({
          intelligenceType: row.intelligenceType,
          total: Number(row.total || 0),
          active: Number(row.active || 0)
        }))
      },
      decisions: {
        total: Number(summary.totalDecisions || 0),
        active: Number(summary.activeDecisions || 0),
        expired: Number(summary.expiredDecisions || 0),
        latestAt: toISOString(summary.latestDecisionAt),
        byType: (decisionResult.rows || []).map((row) => ({
          decisionType: row.decisionType,
          total: Number(row.total || 0),
          active: Number(row.active || 0)
        }))
      },
      actions: {
        total: Number(summary.totalActions || 0),
        latestAt: toISOString(summary.latestActionAt),
        byStatus: {
          EXECUTED: Number(actionResult.rows?.[0]?.executed || 0),
          SKIPPED: Number(actionResult.rows?.[0]?.skipped || 0),
          FAILED: Number(actionResult.rows?.[0]?.failed || 0),
          EXPIRED: Number(actionResult.rows?.[0]?.expired || 0),
          REJECTED_BY_POLICY: Number(actionResult.rows?.[0]?.rejectedByPolicy || 0)
        }
      },
      outcomes: {
        total: Number(summary.totalDecisionOutcomes || 0),
        businessOutcomes: Number(summary.businessDecisionOutcomes || 0),
        latestAt: toISOString(summary.latestDecisionOutcomeAt),
        attributionModel: "last_touch_non_causal"
      },
      modules: (moduleResult.rows || []).map((row) => ({
        intelligenceId: row.intelligenceId,
        status: row.status,
        processedCount: Number(row.processedCount || 0),
        signalCount: Number(row.signalCount || 0),
        failureCount: Number(row.failureCount || 0),
        circuitOpenUntil: toISOString(row.circuitOpenUntil),
        lastSuccessAt: toISOString(row.lastSuccessAt),
        lastFailureAt: toISOString(row.lastFailureAt)
      }))
    };
  }

  async function refreshIntelligenceDailySnapshots(options = {}) {
    const windowDays = Math.max(1, Math.min(Number(options.windowDays || 14) || 14, 90));
    const retentionDays = Math.max(30, Math.min(Number(options.retentionDays || 1095) || 1095, 3650));
    const [eventTypes, demandProducts, searchQueries, pruned] = await Promise.all([
      query(
        `INSERT INTO intelligence_daily_snapshots (
           snapshot_date,
           snapshot_type,
           snapshot_key,
           count,
           score,
           metric,
           updated_at
         )
         SELECT
           happened_at::date AS snapshot_date,
           'event_type' AS snapshot_type,
           event_type AS snapshot_key,
           COUNT(*)::int AS count,
           COUNT(*)::numeric(12, 2) AS score,
           jsonb_build_object(
             'sampleProductId', MAX(product_id),
             'sampleSellerId', MAX(seller_id),
             'lastSeenAt', MAX(happened_at)
           ) AS metric,
           NOW() AS updated_at
         FROM intelligence_events
         WHERE happened_at >= NOW() - ($1 || ' days')::interval
           AND event_type <> ''
         GROUP BY happened_at::date, event_type
         ON CONFLICT (snapshot_date, snapshot_type, snapshot_key)
         DO UPDATE SET
           count = EXCLUDED.count,
           score = EXCLUDED.score,
           metric = EXCLUDED.metric,
           updated_at = NOW()`,
        [String(windowDays)]
      ),
      query(
        `INSERT INTO intelligence_daily_snapshots (
           snapshot_date,
           snapshot_type,
           snapshot_key,
           count,
           score,
           metric,
           updated_at
         )
         SELECT
           created_at::date AS snapshot_date,
           'demand_product' AS snapshot_type,
           product_id AS snapshot_key,
           COUNT(*)::int AS count,
           COALESCE(SUM(demand_score), 0)::numeric(12, 2) AS score,
           jsonb_build_object(
             'sellerId', MAX(seller_id),
             'waitingUsers', COUNT(DISTINCT NULLIF(COALESCE(NULLIF(buyer_id, ''), NULLIF(session_id, '')), '')),
             'restockInterest', COUNT(*) FILTER (WHERE action IN ('notify_when_available', 'want_back')),
             'sampleColor', MAX(NULLIF(color, '')),
             'sampleSize', MAX(NULLIF(size, '')),
             'sampleAction', MAX(action),
             'lastDemandAt', MAX(created_at)
           ) AS metric,
           NOW() AS updated_at
         FROM demand_events
         WHERE created_at >= NOW() - ($1 || ' days')::interval
           AND product_id <> ''
         GROUP BY created_at::date, product_id
         ON CONFLICT (snapshot_date, snapshot_type, snapshot_key)
         DO UPDATE SET
           count = EXCLUDED.count,
           score = EXCLUDED.score,
           metric = EXCLUDED.metric,
           updated_at = NOW()`,
        [String(windowDays)]
      ),
      query(
        `INSERT INTO intelligence_daily_snapshots (
           snapshot_date,
           snapshot_type,
           snapshot_key,
           count,
           score,
           metric,
           updated_at
         )
         SELECT
           happened_at::date AS snapshot_date,
           'search_query' AS snapshot_type,
           query_key AS snapshot_key,
           COUNT(*)::int AS count,
           (
             COUNT(*) +
             COUNT(*) FILTER (WHERE zero_result) * 3 +
             COUNT(*) FILTER (WHERE clicked_product_id <> '') * 2
           )::numeric(12, 2) AS score,
           jsonb_build_object(
             'query', MAX(query),
             'category', MAX(detected_category),
             'color', MAX(detected_color),
             'source', MAX(source),
             'zeroResults', COUNT(*) FILTER (WHERE zero_result),
             'clickedResults', COUNT(*) FILTER (WHERE clicked_product_id <> ''),
             'lastSearchedAt', MAX(happened_at)
           ) AS metric,
           NOW() AS updated_at
         FROM search_demand_events
         WHERE happened_at >= NOW() - ($1 || ' days')::interval
           AND query_key <> ''
         GROUP BY happened_at::date, query_key
         ON CONFLICT (snapshot_date, snapshot_type, snapshot_key)
         DO UPDATE SET
           count = EXCLUDED.count,
           score = EXCLUDED.score,
           metric = EXCLUDED.metric,
           updated_at = NOW()`,
        [String(windowDays)]
      ),
      query(
        `DELETE FROM intelligence_daily_snapshots
         WHERE snapshot_date < CURRENT_DATE - ($1 || ' days')::interval`,
        [String(retentionDays)]
      )
    ]);
    return {
      eventTypes: Number(eventTypes.rowCount || 0),
      demandProducts: Number(demandProducts.rowCount || 0),
      searchQueries: Number(searchQueries.rowCount || 0),
      prunedSnapshots: Number(pruned.rowCount || 0),
      windowDays,
      retentionDays
    };
  }

  async function refreshIntelligenceDecisionOutputs(options = {}) {
    const windowDays = Math.max(7, Math.min(Number(options.windowDays || 14) || 14, 90));
    const modelVersion = "deterministic-commerce-v1";
    const startedAt = Date.now();
    const run = await query(
      `INSERT INTO intelligence_job_runs (job_type, status, model_version)
       VALUES ('decision_refresh', 'running', $1) RETURNING run_id`,
      [modelVersion]
    );
    const runId = run.rows[0]?.run_id;
    try {
      const productRelationships = await query(
        `INSERT INTO intelligence_relationships (
           source_type, source_key, relationship_type, target_type, target_key,
           strength, evidence_count, first_seen_at, last_seen_at, metadata, model_version, updated_at
         )
         SELECT 'product', p.id, 'listed_by', 'person', p.uploaded_by,
                1, 1, p.created_at, COALESCE(p.updated_at, p.created_at),
                jsonb_build_object('privacy', 'public-commerce-entity'), $1, NOW()
         FROM products p WHERE p.id <> '' AND p.uploaded_by <> ''
         ON CONFLICT (source_type, source_key, relationship_type, target_type, target_key)
         DO UPDATE SET strength=EXCLUDED.strength, evidence_count=EXCLUDED.evidence_count,
           last_seen_at=EXCLUDED.last_seen_at, metadata=EXCLUDED.metadata,
           model_version=EXCLUDED.model_version, updated_at=NOW()`,
        [modelVersion]
      );
      const categoryRelationships = await query(
        `INSERT INTO intelligence_relationships (
           source_type, source_key, relationship_type, target_type, target_key,
           strength, evidence_count, first_seen_at, last_seen_at, metadata, model_version, updated_at
         )
         SELECT 'category', p.category, 'supplied_by', 'person', p.uploaded_by,
                COUNT(*)::numeric, COUNT(*)::int, MIN(p.created_at), MAX(COALESCE(p.updated_at, p.created_at)),
                jsonb_build_object('availableProducts', COUNT(*) FILTER (WHERE p.availability='available'), 'privacy', 'aggregate-only'), $1, NOW()
         FROM products p WHERE p.category <> '' AND p.uploaded_by <> '' AND p.status='approved'
         GROUP BY p.category, p.uploaded_by
         ON CONFLICT (source_type, source_key, relationship_type, target_type, target_key)
         DO UPDATE SET strength=EXCLUDED.strength, evidence_count=EXCLUDED.evidence_count,
           first_seen_at=LEAST(intelligence_relationships.first_seen_at, EXCLUDED.first_seen_at),
           last_seen_at=EXCLUDED.last_seen_at, metadata=EXCLUDED.metadata,
           model_version=EXCLUDED.model_version, updated_at=NOW()`,
        [modelVersion]
      );
      const regionRelationships = await query(
        `INSERT INTO intelligence_relationships (
           source_type, source_key, relationship_type, target_type, target_key,
           strength, evidence_count, first_seen_at, last_seen_at, metadata, model_version, updated_at
         )
         SELECT 'category', p.category, 'demanded_in', 'region', d.region,
                COALESCE(SUM(d.demand_score), COUNT(*)::numeric), COUNT(*)::int,
                MIN(d.created_at), MAX(d.created_at),
                jsonb_build_object('waitingAudience', COUNT(DISTINCT NULLIF(COALESCE(NULLIF(d.buyer_id,''), NULLIF(d.session_id,'')),'')), 'privacy', 'aggregate-only'), $1, NOW()
         FROM demand_events d JOIN products p ON p.id=d.product_id
         WHERE d.created_at >= NOW() - ($2 || ' days')::interval AND p.category <> '' AND d.region <> ''
         GROUP BY p.category, d.region
         ON CONFLICT (source_type, source_key, relationship_type, target_type, target_key)
         DO UPDATE SET strength=EXCLUDED.strength, evidence_count=EXCLUDED.evidence_count,
           first_seen_at=LEAST(intelligence_relationships.first_seen_at, EXCLUDED.first_seen_at),
           last_seen_at=EXCLUDED.last_seen_at, metadata=EXCLUDED.metadata,
           model_version=EXCLUDED.model_version, updated_at=NOW()`,
        [modelVersion, String(windowDays)]
      );
      const forecasts = await query(
        `WITH evidence AS (
           SELECT snapshot_key,
             SUM(count) FILTER (WHERE snapshot_date >= CURRENT_DATE - 6)::numeric AS recent_value,
             SUM(count) FILTER (WHERE snapshot_date BETWEEN CURRENT_DATE - 13 AND CURRENT_DATE - 7)::numeric AS prior_value,
             COUNT(DISTINCT snapshot_date)::int AS evidence_days,
             SUM(count)::int AS evidence_count
           FROM intelligence_daily_snapshots
           WHERE snapshot_type='demand_product' AND snapshot_date >= CURRENT_DATE - 13
           GROUP BY snapshot_key
         )
         INSERT INTO intelligence_forecasts (
           forecast_type, entity_type, entity_key, horizon_days, predicted_value, baseline_value,
           trend_direction, confidence, evidence_count, evidence_window_days, reasons,
           model_version, generated_at, expires_at
         )
         SELECT 'demand', 'product', snapshot_key, 7,
           GREATEST(0, COALESCE(recent_value,0) + (COALESCE(recent_value,0)-COALESCE(prior_value,0))),
           COALESCE(recent_value,0),
           CASE WHEN COALESCE(recent_value,0) > COALESCE(prior_value,0) * 1.15 THEN 'growing'
                WHEN COALESCE(recent_value,0) < COALESCE(prior_value,0) * 0.85 THEN 'declining' ELSE 'stable' END,
           LEAST(0.95, 0.25 + (evidence_days::numeric / 20)), evidence_count, 14,
           jsonb_build_array('recent_vs_prior_demand', 'deterministic_no_ml'), $1, NOW(), NOW()+INTERVAL '26 hours'
         FROM evidence WHERE evidence_count > 0
         ON CONFLICT (forecast_type, entity_type, entity_key, horizon_days)
         DO UPDATE SET predicted_value=EXCLUDED.predicted_value, baseline_value=EXCLUDED.baseline_value,
           trend_direction=EXCLUDED.trend_direction, confidence=EXCLUDED.confidence,
           evidence_count=EXCLUDED.evidence_count, evidence_window_days=EXCLUDED.evidence_window_days,
           reasons=EXCLUDED.reasons, model_version=EXCLUDED.model_version,
           generated_at=NOW(), expires_at=EXCLUDED.expires_at`,
        [modelVersion]
      );
      const sellerRecommendations = await query(
        `INSERT INTO intelligence_recommendations (
           recommendation_id, audience_type, audience_key, recommendation_type,
           entity_type, entity_key, score, reasons, metadata, model_version, generated_at, expires_at, updated_at
         )
         SELECT 'seller_restock_' || md5(p.uploaded_by || ':' || p.id), 'seller', p.uploaded_by, 'restock',
           'product', p.id, LEAST(1000, pds.demand_score + pds.waiting_users*4 + pds.restock_interest*6),
           jsonb_build_array('unresolved_demand', CASE WHEN p.availability='sold_out' THEN 'sold_out' ELSE 'demand_momentum' END),
           jsonb_build_object('totalDemand', pds.total_demand, 'waitingUsers', pds.waiting_users,
             'restockInterest', pds.restock_interest, 'category', p.category, 'privacy', 'aggregate-only'),
           $1, NOW(), NOW()+INTERVAL '26 hours', NOW()
         FROM product_demand_summaries pds JOIN products p ON p.id=pds.product_id
         WHERE p.status='approved' AND pds.total_demand > 0
         ON CONFLICT (audience_type, audience_key, recommendation_type, entity_type, entity_key)
         DO UPDATE SET score=EXCLUDED.score, reasons=EXCLUDED.reasons, metadata=EXCLUDED.metadata,
           status='active', model_version=EXCLUDED.model_version, generated_at=NOW(),
           expires_at=EXCLUDED.expires_at, updated_at=NOW()`,
        [modelVersion]
      );
      const opportunityRecommendations = await query(
        `WITH eligible AS (
           SELECT o.*, seller.username AS seller_id
           FROM commerce_opportunities o
           JOIN users seller ON seller.status='active'
           WHERE o.status IN ('open','responded') AND o.expires_at>NOW() AND o.category<>''
             AND (
               seller.primary_category=o.category OR o.category LIKE seller.primary_category||'-%'
               OR EXISTS (
                 SELECT 1 FROM products seller_product
                 WHERE seller_product.uploaded_by=seller.username
                   AND seller_product.status='approved' AND seller_product.category=o.category
               )
             )
             AND NOT EXISTS (
               SELECT 1 FROM supply_responses response
               WHERE response.opportunity_id=o.opportunity_id AND response.seller_id=seller.username
                 AND response.status='active'
             )
         )
         INSERT INTO intelligence_recommendations (
           recommendation_id,audience_type,audience_key,recommendation_type,
           entity_type,entity_key,score,reasons,metadata,model_version,generated_at,expires_at,updated_at
         )
         SELECT 'seller_opportunity_'||md5(eligible.seller_id||':'||eligible.opportunity_id),
           'seller',eligible.seller_id,'market_opportunity','opportunity',eligible.opportunity_id,
           LEAST(1000,GREATEST(1,eligible.demand_score*10+eligible.evidence_count*5-eligible.supply_score*3)),
           jsonb_build_array('aggregate_demand_evidence',eligible.type,'seller_category_fit'),
           jsonb_build_object(
             'opportunityId',eligible.opportunity_id,'type',eligible.type,'queryKey',eligible.query_key,
             'productId',eligible.product_id,'category',eligible.category,'region',eligible.region,
             'color',eligible.color,'size',eligible.size,'demandScore',eligible.demand_score,
             'supplyScore',eligible.supply_score,'evidenceCount',eligible.evidence_count,
             'privacy','aggregate-only'
           ),$1,NOW(),eligible.expires_at,NOW()
         FROM eligible
         ON CONFLICT (audience_type,audience_key,recommendation_type,entity_type,entity_key)
         DO UPDATE SET score=EXCLUDED.score,reasons=EXCLUDED.reasons,metadata=EXCLUDED.metadata,
           status='active',model_version=EXCLUDED.model_version,generated_at=NOW(),
           expires_at=EXCLUDED.expires_at,updated_at=NOW()`,
        [modelVersion]
      );
      const buyerRecommendations = await query(
        `INSERT INTO intelligence_recommendations (
           recommendation_id, audience_type, audience_key, recommendation_type,
           entity_type, entity_key, score, reasons, metadata, model_version, generated_at, expires_at, updated_at
         )
         SELECT DISTINCT ON (g.user_id, candidate.id)
           'person_alternative_' || md5(g.user_id || ':' || candidate.id), 'person', g.user_id, 'similar_available',
           'product', candidate.id, COALESCE(cpis.score,pis.score,0) + 25,
           jsonb_build_array('active_commerce_goal', 'same_category', 'knowledge_graph_supplier', 'available_now'),
           jsonb_build_object('goalId', g.goal_id, 'sourceProductId', g.product_id, 'category', candidate.category, 'privacy', 'person-scoped'),
           $1, NOW(), NOW()+INTERVAL '26 hours', NOW()
         FROM commerce_goals g
         JOIN products candidate ON candidate.category=g.category AND candidate.status='approved' AND candidate.availability='available'
         JOIN intelligence_relationships supply_edge
           ON supply_edge.source_type='category' AND supply_edge.source_key=g.category
          AND supply_edge.relationship_type='supplied_by' AND supply_edge.target_type='person'
          AND supply_edge.target_key=candidate.uploaded_by
         LEFT JOIN product_intelligence_scores pis ON pis.product_id=candidate.id
         LEFT JOIN intelligence_entity_scores cpis
           ON cpis.entity_type='product' AND cpis.entity_key=candidate.id AND cpis.expires_at > NOW()
         WHERE g.status IN ('looking','matched','contacted','no_match','sellers_alerted','new_supply_found')
           AND candidate.id <> COALESCE(g.product_id,'') AND candidate.uploaded_by <> g.user_id
         ORDER BY g.user_id, candidate.id, COALESCE(cpis.score,pis.score,0) DESC
         ON CONFLICT (audience_type, audience_key, recommendation_type, entity_type, entity_key)
         DO UPDATE SET score=EXCLUDED.score, reasons=EXCLUDED.reasons, metadata=EXCLUDED.metadata,
           status='active', model_version=EXCLUDED.model_version, generated_at=NOW(),
           expires_at=EXCLUDED.expires_at, updated_at=NOW()`,
        [modelVersion]
      );
      const expired = await query(
        `UPDATE intelligence_recommendations SET status='expired', updated_at=NOW()
         WHERE status='active' AND expires_at <= NOW()`
      );
      const productScores = await query(
        `WITH order_signals AS (
           SELECT product_id,
             COUNT(*)::int AS order_count,
             COUNT(*) FILTER (WHERE status='delivered')::int AS delivered_count
           FROM orders WHERE created_at >= NOW()-INTERVAL '90 days' GROUP BY product_id
         ), category_supply AS (
           SELECT category, COUNT(*) FILTER (WHERE status='approved' AND availability='available')::int AS available_count
           FROM products GROUP BY category
         ), components AS (
           SELECT p.id,
             LEAST(20, GREATEST(0, 20-(EXTRACT(EPOCH FROM (NOW()-p.created_at))/86400/3)))::numeric AS freshness,
             LEAST(25, COALESCE(pds.demand_score,0))::numeric AS demand,
             LEAST(20, COALESCE(pis.score,0)*0.35 + LN(1+GREATEST(0,p.views))*2 + LN(1+GREATEST(0,p.likes))*3)::numeric AS engagement,
             LEAST(20, COALESCE(os.order_count,0)*3 + COALESCE(os.delivered_count,0)*5)::numeric AS commerce,
             LEAST(10, COALESCE(sis.score,0)*0.25)::numeric AS seller_quality,
             LEAST(5, (CASE WHEN p.availability='available' THEN 2 ELSE 0 END) + 3.0/GREATEST(1,COALESCE(cs.available_count,1)))::numeric AS supply_fit,
             (COALESCE(p.views,0)+COALESCE(p.likes,0)+COALESCE(pds.total_demand,0)+COALESCE(os.order_count,0))::int AS evidence_count
           FROM products p
           LEFT JOIN product_demand_summaries pds ON pds.product_id=p.id
           LEFT JOIN product_intelligence_scores pis ON pis.product_id=p.id
           LEFT JOIN seller_intelligence_scores sis ON sis.seller_id=p.uploaded_by
           LEFT JOIN order_signals os ON os.product_id=p.id
           LEFT JOIN category_supply cs ON cs.category=p.category
           WHERE p.status='approved'
         )
         INSERT INTO intelligence_entity_scores (entity_type, entity_key, score, components, evidence_count, model_version, calculated_at, expires_at)
         SELECT 'product', id,
           LEAST(100, freshness+demand+engagement+commerce+seller_quality+supply_fit),
           jsonb_build_object('freshness',ROUND(freshness,2),'demand',ROUND(demand,2),'engagement',ROUND(engagement,2),
             'commerce',ROUND(commerce,2),'sellerQuality',ROUND(seller_quality,2),'supplyFit',ROUND(supply_fit,2)),
           evidence_count, $1, NOW(), NOW()+INTERVAL '26 hours'
         FROM components
         ON CONFLICT (entity_type,entity_key) DO UPDATE SET score=EXCLUDED.score, components=EXCLUDED.components,
           evidence_count=EXCLUDED.evidence_count, model_version=EXCLUDED.model_version,
           calculated_at=NOW(), expires_at=EXCLUDED.expires_at`,
        [modelVersion]
      );
      const sellerScores = await query(
        `WITH seller_products AS (
           SELECT uploaded_by AS seller_id, COUNT(*)::int AS product_count,
             COALESCE(SUM(pds.demand_score),0)::numeric AS demand_score,
             COALESCE(SUM(p.views),0)::int AS views
           FROM products p LEFT JOIN product_demand_summaries pds ON pds.product_id=p.id
           WHERE p.status='approved' GROUP BY uploaded_by
         ), seller_orders AS (
           SELECT seller_username AS seller_id, COUNT(*)::int AS order_count,
             COUNT(*) FILTER (WHERE status='delivered')::int AS delivered_count
           FROM orders WHERE created_at >= NOW()-INTERVAL '90 days' GROUP BY seller_username
         ), seller_messages AS (
           SELECT sender_id AS seller_id, COUNT(*)::int AS response_count
           FROM messages WHERE created_at >= NOW()-INTERVAL '30 days' GROUP BY sender_id
         ), seller_reviews AS (
           SELECT p.uploaded_by AS seller_id, COUNT(r.id)::int AS review_count,
             COALESCE(AVG(r.rating),0)::numeric AS average_rating
           FROM products p LEFT JOIN reviews r ON r.product_id=p.id AND r.user_id<>r.seller_id AND r.user_id<>p.uploaded_by
             AND COALESCE((SELECT visibility FROM public_content_visibility WHERE content_type='review' AND content_id=r.id),'public')='public'
           GROUP BY p.uploaded_by
         ), components AS (
           SELECT sp.seller_id,
             LEAST(20,COALESCE(sis.score,0)*0.4)::numeric AS trust,
             LEAST(20,sp.demand_score*0.4)::numeric AS demand,
             LEAST(15,COALESCE(sm.response_count,0)*1.5)::numeric AS communication,
             LEAST(20,CASE WHEN COALESCE(so.order_count,0)>0 THEN COALESCE(so.delivered_count,0)::numeric/so.order_count*20 ELSE 0 END)::numeric AS fulfillment,
             LEAST(15,COALESCE(so.order_count,0)*2)::numeric AS commerce,
             LEAST(10,COALESCE(sr.average_rating,0)*1.5 + COALESCE(sr.review_count,0)*0.5)::numeric AS reputation,
             (sp.product_count+sp.views+COALESCE(so.order_count,0)+COALESCE(sm.response_count,0)+COALESCE(sr.review_count,0))::int AS evidence_count
           FROM seller_products sp
           LEFT JOIN seller_intelligence_scores sis ON sis.seller_id=sp.seller_id
           LEFT JOIN seller_orders so ON so.seller_id=sp.seller_id
           LEFT JOIN seller_messages sm ON sm.seller_id=sp.seller_id
           LEFT JOIN seller_reviews sr ON sr.seller_id=sp.seller_id
         )
         INSERT INTO intelligence_entity_scores (entity_type, entity_key, score, components, evidence_count, model_version, calculated_at, expires_at)
         SELECT 'seller', seller_id, LEAST(100,trust+demand+communication+fulfillment+commerce+reputation),
           jsonb_build_object('trust',ROUND(trust,2),'demand',ROUND(demand,2),'communication',ROUND(communication,2),
             'fulfillment',ROUND(fulfillment,2),'commerce',ROUND(commerce,2),'reputation',ROUND(reputation,2)),
           evidence_count,$1,NOW(),NOW()+INTERVAL '26 hours' FROM components
         ON CONFLICT (entity_type,entity_key) DO UPDATE SET score=EXCLUDED.score,components=EXCLUDED.components,
           evidence_count=EXCLUDED.evidence_count,model_version=EXCLUDED.model_version,
           calculated_at=NOW(),expires_at=EXCLUDED.expires_at`,
        [modelVersion]
      );
      const aggregateSignals = await query(
        `WITH candidates AS (
           SELECT 'demand'::text AS intelligence_type,'product'::text AS subject_type,pds.product_id AS subject_id,
              'demand_evidence'::text AS signal_name,to_jsonb(pds.demand_score) AS value,
              LEAST(0.95,0.25+LN(1+GREATEST(0,pds.total_demand))/10)::numeric AS confidence,
              GREATEST(1,pds.total_demand)::int AS evidence_count,'[]'::jsonb AS observed_from
            FROM product_demand_summaries pds WHERE pds.total_demand>0
           UNION ALL
           SELECT CASE WHEN ies.entity_type='seller' THEN 'seller_quality' ELSE 'product_quality' END,
              ies.entity_type,ies.entity_key,ies.entity_type||'_composite_score',to_jsonb(ies.score),
              LEAST(0.95,0.25+LN(1+GREATEST(0,ies.evidence_count))/10)::numeric,
              GREATEST(1,ies.evidence_count)::int,'[]'::jsonb
            FROM intelligence_entity_scores ies WHERE ies.expires_at>NOW()
           UNION ALL
           SELECT 'demand','opportunity',o.opportunity_id,'market_opportunity_evidence',
              jsonb_build_object('demandScore',o.demand_score,'supplyScore',o.supply_score,'type',o.type),
              LEAST(0.95,0.30+LN(1+GREATEST(0,o.evidence_count))/10)::numeric,
              GREATEST(1,o.evidence_count)::int,jsonb_build_array(o.opportunity_id)
           FROM commerce_opportunities o
           WHERE o.status IN ('open','responded') AND o.expires_at>NOW() AND o.evidence_count>0
         )
         INSERT INTO intelligence_signals (
           signal_id,schema_version,intelligence_type,intelligence_version,subject_type,subject_id,
           signal_name,value,confidence,evidence_count,observed_from,valid_from,valid_until,
           geographic_scope,temporal_scope,model_version,rule_version,feature_version,created_at
         )
         SELECT 'sig_'||md5(intelligence_type||':'||subject_type||':'||subject_id||':'||CURRENT_DATE::text),
           '2026-09-15.wip-signal.v1',intelligence_type,'1.0.0',subject_type,subject_id,signal_name,value,
            confidence,evidence_count,observed_from,NOW(),NOW()+INTERVAL '26 hours',NULL,
           jsonb_build_object('level','daily','value',CURRENT_DATE),$1,'wip-aggregate-rules-v1',
           'canonical-commerce-features-v1',NOW()
         FROM candidates
         ON CONFLICT (signal_id) DO UPDATE SET value=EXCLUDED.value,confidence=EXCLUDED.confidence,
           evidence_count=EXCLUDED.evidence_count,valid_from=NOW(),valid_until=EXCLUDED.valid_until,
           model_version=EXCLUDED.model_version,created_at=NOW()`,
        [modelVersion]
      );
      const consciousDecisions = await query(
        `INSERT INTO intelligence_decisions (
           decision_id,schema_version,decision_type,subject_id,target_context,selected_action,priority,
           contributing_signals,confidence,policy_version,reason_codes,sponsored,created_at,expires_at,idempotency_key
         )
         SELECT 'dec_'||md5(r.recommendation_id),'2026-09-15.wip-decision.v1',
           CASE WHEN r.audience_type='seller' THEN 'SHOW_MARKET_OPPORTUNITY' ELSE 'RECOMMEND_PRODUCT' END,
           r.entity_key,r.audience_type||'_dashboard',
           CASE WHEN evidence.signal_count>0 THEN 'SURFACE_RECOMMENDATION' ELSE 'NO_ACTION' END,
           LEAST(100,GREATEST(0,ROUND(r.score)))::int,evidence.signal_ids,
           COALESCE(evidence.confidence,0),'wip-conscious-policy-v1',
           r.reasons||jsonb_build_array('organic_intelligence'),FALSE,NOW(),r.expires_at,
           'recommendation:'||r.recommendation_id
         FROM intelligence_recommendations r
         CROSS JOIN LATERAL (
           SELECT COUNT(*)::int AS signal_count,COALESCE(jsonb_agg(s.signal_id),'[]'::jsonb) AS signal_ids,
             COALESCE(AVG(s.confidence),0)::numeric AS confidence
           FROM intelligence_signals s
           WHERE s.subject_type=r.entity_type AND s.subject_id=r.entity_key AND s.valid_until>NOW()
         ) evidence
         WHERE r.status='active' AND r.expires_at>NOW()
         ON CONFLICT (decision_id) DO UPDATE SET selected_action=EXCLUDED.selected_action,
           priority=EXCLUDED.priority,contributing_signals=EXCLUDED.contributing_signals,
           confidence=EXCLUDED.confidence,policy_version=EXCLUDED.policy_version,
           reason_codes=EXCLUDED.reason_codes,expires_at=EXCLUDED.expires_at`,
        []
      );
      const outputCounts = {
        relationships: Number(productRelationships.rowCount || 0) + Number(categoryRelationships.rowCount || 0) + Number(regionRelationships.rowCount || 0),
        forecasts: Number(forecasts.rowCount || 0),
        sellerRecommendations: Number(sellerRecommendations.rowCount || 0),
        opportunityRecommendations: Number(opportunityRecommendations.rowCount || 0),
        buyerRecommendations: Number(buyerRecommendations.rowCount || 0),
        productScores: Number(productScores.rowCount || 0),
        sellerScores: Number(sellerScores.rowCount || 0),
        signals: Number(aggregateSignals.rowCount || 0),
        decisions: Number(consciousDecisions.rowCount || 0),
        expiredRecommendations: Number(expired.rowCount || 0)
      };
      await query(
        `UPDATE intelligence_job_runs SET status='completed', completed_at=NOW(), duration_ms=$2, output_counts=$3::jsonb
         WHERE run_id=$1`,
        [runId, Math.max(0, Date.now() - startedAt), JSON.stringify(outputCounts)]
      );
      return { modelVersion, windowDays, ...outputCounts };
    } catch (error) {
      await query(
        `UPDATE intelligence_job_runs SET status='failed', completed_at=NOW(), duration_ms=$2, error_code=$3
         WHERE run_id=$1`,
        [runId, Math.max(0, Date.now() - startedAt), String(error?.code || 'decision_refresh_failed').slice(0, 80)]
      ).catch(() => {});
      throw error;
    }
  }

  async function readIntelligenceRecommendations(audienceType = "person", audienceKey = "", limit = 10) {
    const safeAudienceType = ["person", "seller", "market"].includes(audienceType) ? audienceType : "person";
    const safeAudienceKey = String(audienceKey || "").trim().slice(0, 80);
    const safeLimit = Math.max(1, Math.min(Number(limit || 10) || 10, 50));
    if (!safeAudienceKey) return [];
    const candidateLimit = Math.min(150, safeLimit * 3);
    const result = await readQuery(
      `SELECT r.recommendation_id AS "recommendationId", r.recommendation_type AS "recommendationType",
              r.entity_type AS "entityType", r.entity_key AS "entityKey", r.score::float8, r.reasons, r.metadata,
              r.model_version AS "modelVersion", r.generated_at AS "generatedAt", r.expires_at AS "expiresAt",
              d.decision_id AS "decisionId", d.confidence::float8 AS "decisionConfidence",
              d.policy_version AS "policyVersion", d.reason_codes AS "decisionReasonCodes", d.sponsored,
              p.uploaded_by AS "targetSellerId", seller_score.score::float8 AS "targetSellerScore"
        FROM intelligence_recommendations r
        JOIN intelligence_decisions d ON d.idempotency_key='recommendation:'||r.recommendation_id
          AND d.selected_action='SURFACE_RECOMMENDATION' AND d.expires_at>NOW()
        LEFT JOIN products p ON r.entity_type='product' AND p.id=r.entity_key AND p.status='approved'
        LEFT JOIN commerce_opportunities o ON r.entity_type='opportunity' AND o.opportunity_id=r.entity_key
        LEFT JOIN intelligence_entity_scores seller_score
          ON p.uploaded_by<>'' AND seller_score.entity_type='seller' AND seller_score.entity_key=p.uploaded_by
         AND seller_score.expires_at>NOW()
        WHERE r.audience_type=$1 AND r.audience_key=$2 AND r.status='active' AND r.expires_at > NOW()
          AND (
            ($1='seller' AND r.entity_type='product' AND p.uploaded_by=$2)
            OR ($1='seller' AND r.entity_type='opportunity' AND o.status IN ('open','responded') AND o.expires_at>NOW()
              AND NOT EXISTS (
                SELECT 1 FROM supply_responses response
                WHERE response.opportunity_id=o.opportunity_id AND response.seller_id=$2 AND response.status='active'
              ))
            OR ($1='person' AND r.entity_type='product' AND p.availability='available')
            OR ($1='market' AND r.entity_type='product' AND p.id IS NOT NULL)
          )
       ORDER BY r.score DESC, r.generated_at DESC LIMIT $3`,
      [safeAudienceType, safeAudienceKey, candidateLimit]
    );
    const candidates = (result.rows || []).map((row) => ({
      ...row,
      score: Number(row.score || 0),
      decisionConfidence: Number(row.decisionConfidence || 0),
      targetSellerScore: row.targetSellerScore == null ? null : Number(row.targetSellerScore),
      reasons: parseJson(row.reasons, []),
      metadata: parseJson(row.metadata, {}),
      decisionReasonCodes: parseJson(row.decisionReasonCodes, []),
      generatedAt: toISOString(row.generatedAt),
      expiresAt: toISOString(row.expiresAt)
    }));
    const accepted = [];
    const sellerCounts = new Map();
    for (const recommendation of candidates) {
      const sellerKey = String(recommendation.targetSellerId || "").trim();
      const sellerCount = Number(sellerCounts.get(sellerKey) || 0);
      const policy = evaluateRecommendationPolicy({
        audienceType: safeAudienceType,
        entityType: recommendation.entityType,
        privacy: recommendation.metadata?.privacy,
        confidence: recommendation.decisionConfidence,
        expiresAt: recommendation.expiresAt,
        targetExists: true,
        permissionAllowed: true,
        targetEligible: true,
        trustAllowed: recommendation.targetSellerScore == null || recommendation.targetSellerScore >= 10,
        fairnessAllowed: safeAudienceType !== "person" || !sellerKey || sellerCount < 2,
        sponsored: recommendation.sponsored,
        decisionReasonCodes: recommendation.decisionReasonCodes
      });
      const result = executeDecision({
        decisionId: recommendation.decisionId,
        selectedAction: "SURFACE_RECOMMENDATION",
        targetContext: `${safeAudienceType}_dashboard`,
        expiresAt: recommendation.expiresAt
      }, {
        targetExists: policy.targetExists,
        permissionAllowed: policy.permissionAllowed,
        policyAllowed: policy.policyAllowed,
        executionKey: policy.executionKey,
        policyVersion: policy.policyVersion,
        policyReasonCodes: policy.reasonCodes,
        outcomeType: "recommendation_delivery",
        businessOutcome: false
      });
      const recorded = await query(
        `INSERT INTO intelligence_action_results (
           action_id,schema_version,decision_id,status,started_at,completed_at,result_metadata,failure_reason
         ) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb,$8) ON CONFLICT (action_id) DO NOTHING`,
        [result.actionId,result.schemaVersion,result.decisionId,result.status,result.startedAt,result.completedAt,
          stringifyJson(result.resultMetadata,{}),result.failureReason]
      );
      if (result.status === "EXECUTED") {
        if (sellerKey) sellerCounts.set(sellerKey, sellerCount + 1);
        if (accepted.length < safeLimit) {
          const { targetSellerId: _targetSellerId, targetSellerScore: _targetSellerScore, ...publicRecommendation } = recommendation;
          accepted.push({
            ...publicRecommendation,
            governingPolicyVersion: policy.policyVersion,
            governingReasonCodes: policy.reasonCodes
          });
        }
        if (safeAudienceType === "person" && recommendation.metadata?.goalId) {
          await advanceCommerceGoalsForInteraction({
            goalId: recommendation.metadata.goalId,
            userId: safeAudienceKey,
            productId: recommendation.entityType === "product" ? recommendation.entityKey : "",
            toStatus: "matched",
            source: "recommendation_delivered",
            sourceEntityType: "recommendation",
            sourceEntityKey: recommendation.recommendationId,
            metadata: { privacy: "self-scoped" }
          }).catch(() => []);
        }
      }
      if (recorded.rowCount && result.status === "EXECUTED") {
        await enqueueIntelligenceEvent({
          eventId: `feedback_${result.actionId}`,
          eventType: "recommendation_surfaced",
          sourceEvent: "executive_action_result",
          timestamp: result.completedAt,
          productId: recommendation.entityType === "product" ? recommendation.entityKey : "",
          sellerId: safeAudienceType === "seller" ? safeAudienceKey : "",
          buyerId: safeAudienceType === "person" ? safeAudienceKey : "",
          sessionId: "",
          feedContext: `${safeAudienceType}_dashboard`,
          location: "",
          deviceType: "",
          appVersion: "",
          metadata: {
            decisionId: result.decisionId,
            actionStatus: result.status,
            outcomeType: "recommendation_delivery",
            businessOutcome: false,
            policyVersion: policy.policyVersion,
            opportunityId: recommendation.entityType === "opportunity" ? recommendation.entityKey : ""
          },
          quality: { known: true, scoreableProduct: false, scoreableSeller: false, confidence: 1, reasons: [] },
          schemaVersion: "2026-09-15.canonical-event.v1",
          platformVersion: "2026-09-15.1"
        }, {});
      }
    }
    return accepted;
  }

  async function readIntelligenceDecisionHealth() {
    const result = await readQuery(
      `SELECT
         COUNT(*) FILTER (WHERE status='active' AND expires_at > NOW())::int AS "activeRecommendations",
         COUNT(*) FILTER (WHERE status='active' AND expires_at <= NOW())::int AS "staleRecommendations",
         (SELECT COUNT(*)::int FROM intelligence_forecasts WHERE expires_at > NOW()) AS "activeForecasts",
         (SELECT COUNT(*)::int FROM intelligence_relationships) AS relationships,
         (SELECT COUNT(*)::int FROM intelligence_entity_scores WHERE expires_at > NOW()) AS "activeEntityScores",
         (SELECT MAX(completed_at) FROM intelligence_job_runs WHERE job_type='decision_refresh' AND status='completed') AS "lastCompletedAt",
         (SELECT MAX(started_at) FROM intelligence_job_runs WHERE job_type='decision_refresh' AND status='failed') AS "lastFailedAt"
       FROM intelligence_recommendations`
    );
    const row = result.rows[0] || {};
    return {
      activeRecommendations: Number(row.activeRecommendations || 0),
      staleRecommendations: Number(row.staleRecommendations || 0),
      activeForecasts: Number(row.activeForecasts || 0),
      relationships: Number(row.relationships || 0),
      activeEntityScores: Number(row.activeEntityScores || 0),
      lastCompletedAt: toISOString(row.lastCompletedAt),
      lastFailedAt: toISOString(row.lastFailedAt)
    };
  }

  async function readIntelligenceSnapshotSummary(options = {}) {
    const days = Math.max(1, Math.min(Number(options.days || 14) || 14, 90));
    const limit = Math.max(1, Math.min(Number(options.limit || 10) || 10, 50));
    const result = await query(
      `SELECT
         snapshot_type AS "snapshotType",
         snapshot_key AS "snapshotKey",
         SUM(count)::int AS count,
         SUM(score)::float8 AS score,
         jsonb_build_object(
           'lastUpdatedAt', MAX(updated_at),
           'lastMetric', (array_agg(metric ORDER BY snapshot_date DESC, updated_at DESC))[1]
         ) AS metric,
         MAX(updated_at) AS "updatedAt"
       FROM intelligence_daily_snapshots
       WHERE snapshot_date >= CURRENT_DATE - ($1 || ' days')::interval
       GROUP BY snapshot_type, snapshot_key
       ORDER BY score DESC, count DESC, snapshot_type ASC, snapshot_key ASC
       LIMIT $2`,
      [String(days), limit]
    );
    return result.rows.map((row) => ({
      snapshotType: row.snapshotType,
      snapshotKey: row.snapshotKey,
      count: Number(row.count || 0),
      score: Number(row.score || 0),
      metric: row.metric || {},
      updatedAt: toISOString(row.updatedAt)
    }));
  }

  async function readIntelligenceSnapshotHealth(options = {}) {
    const windowDays = Math.max(1, Math.min(Number(options.windowDays || 14) || 14, 90));
    const [snapshotEstimate, recentSnapshotMetrics, latestSnapshotMetrics, rawMetrics] = await Promise.all([
      query(
        `SELECT
           GREATEST(COALESCE(reltuples, 0), 0)::bigint AS estimated_total_snapshots
         FROM pg_class
         WHERE oid = 'intelligence_daily_snapshots'::regclass`,
        []
      ),
      query(
        `SELECT COUNT(*)::int AS recent_snapshots
         FROM intelligence_daily_snapshots
         WHERE snapshot_date >= CURRENT_DATE - ($1 || ' days')::interval`,
        [String(windowDays)]
      ),
      query(
        `SELECT
           snapshot_date AS latest_snapshot_date,
           updated_at AS latest_updated_at,
           COALESCE(EXTRACT(EPOCH FROM (NOW() - updated_at))::int, 0) AS seconds_since_latest_update
         FROM intelligence_daily_snapshots
         ORDER BY updated_at DESC
         LIMIT 1`,
        []
      ),
      query(
        `SELECT
           (
             SELECT COUNT(*)::int
             FROM intelligence_events
             WHERE happened_at >= NOW() - ($1 || ' days')::interval
           ) AS intelligence_events,
           (
             SELECT COUNT(*)::int
             FROM demand_events
             WHERE created_at >= NOW() - ($1 || ' days')::interval
           ) AS demand_events,
           (
             SELECT COUNT(*)::int
             FROM search_demand_events
             WHERE happened_at >= NOW() - ($1 || ' days')::interval
           ) AS search_demand_events`,
        [String(windowDays)]
      )
    ]);
    const estimateRow = snapshotEstimate.rows[0] || {};
    const recentSnapshotRow = recentSnapshotMetrics.rows[0] || {};
    const latestSnapshotRow = latestSnapshotMetrics.rows[0] || {};
    const rawRow = rawMetrics.rows[0] || {};
    const raw = {
      intelligenceEvents: Number(rawRow.intelligence_events || 0),
      demandEvents: Number(rawRow.demand_events || 0),
      searchDemandEvents: Number(rawRow.search_demand_events || 0)
    };
    return {
      estimatedTotalSnapshots: Number(estimateRow.estimated_total_snapshots || 0),
      recentSnapshots: Number(recentSnapshotRow.recent_snapshots || 0),
      latestSnapshotDate: latestSnapshotRow.latest_snapshot_date ? String(latestSnapshotRow.latest_snapshot_date).slice(0, 10) : "",
      latestUpdatedAt: toISOString(latestSnapshotRow.latest_updated_at),
      secondsSinceLatestUpdate: Number(latestSnapshotRow.seconds_since_latest_update || 0),
      recentRawEvents: raw,
      recentRawEventCount: raw.intelligenceEvents + raw.demandEvents + raw.searchDemandEvents,
      windowDays
    };
  }

  async function readIntelligenceSummary(limit = 10) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
    const [eventTypes, products, sellers, snapshots] = await Promise.all([
      query(
        `SELECT event_type AS "eventType", COUNT(*)::int AS count
         FROM intelligence_events
         WHERE happened_at >= NOW() - INTERVAL '24 hours'
         GROUP BY event_type
         ORDER BY count DESC, event_type ASC
         LIMIT $1`,
        [safeLimit]
      ),
      query(
        `SELECT product_id AS id, score::float AS score, signals, last_seen_at AS "lastSeenAt"
         FROM product_intelligence_scores
         ORDER BY score DESC, last_seen_at DESC
         LIMIT $1`,
        [safeLimit]
      ),
      query(
        `SELECT seller_id AS id, score::float AS score, signals, last_seen_at AS "lastSeenAt"
         FROM seller_intelligence_scores
         ORDER BY score DESC, last_seen_at DESC
         LIMIT $1`,
        [safeLimit]
      ),
      readIntelligenceSnapshotSummary({ days: 14, limit: safeLimit })
    ]);

    return {
      topEventTypes: eventTypes.rows.map((row) => ({
        eventType: row.eventType,
        count: Number(row.count || 0)
      })),
      topProducts: products.rows.map((row) => ({
        id: row.id,
        score: Number(row.score || 0),
        signals: row.signals || {},
        lastSeenAt: toISOString(row.lastSeenAt)
      })),
      topSellers: sellers.rows.map((row) => ({
        id: row.id,
        score: Number(row.score || 0),
        signals: row.signals || {},
        lastSeenAt: toISOString(row.lastSeenAt)
      })),
      trendSnapshots: snapshots
    };
  }

  async function refreshProductDemandSummary(productId = "") {
    const safeProductId = String(productId || "").trim();
    if (!safeProductId) {
      return null;
    }
    const result = await query(
      `WITH source AS (
         SELECT *
         FROM demand_events
         WHERE product_id = $1
       ),
       aggregate AS (
         SELECT
           product_id,
           MAX(seller_id) AS seller_id,
           COUNT(*)::int AS total_demand,
           COUNT(DISTINCT NULLIF(COALESCE(NULLIF(buyer_id, ''), NULLIF(session_id, '')), ''))::int AS waiting_users,
           COUNT(*) FILTER (WHERE action IN ('notify_when_available', 'want_back'))::int AS restock_interest,
           COALESCE(SUM(demand_score), 0)::float8 AS demand_score,
           MIN(created_at) AS first_demand_at,
           MAX(created_at) AS last_demand_at
         FROM source
         GROUP BY product_id
       ),
       action_counts AS (
         SELECT COALESCE(jsonb_object_agg(action, count), '{}'::jsonb) AS value
         FROM (
           SELECT action, COUNT(*)::int AS count
           FROM source
           GROUP BY action
         ) actions
       ),
       top_colors AS (
         SELECT COALESCE(jsonb_agg(jsonb_build_object('color', color, 'count', count) ORDER BY count DESC, color ASC), '[]'::jsonb) AS value
         FROM (
           SELECT color, COUNT(*)::int AS count
           FROM source
           WHERE color <> ''
           GROUP BY color
           ORDER BY count DESC, color ASC
           LIMIT 5
         ) colors
       ),
       top_sizes AS (
         SELECT COALESCE(jsonb_agg(jsonb_build_object('size', size, 'count', count) ORDER BY count DESC, size ASC), '[]'::jsonb) AS value
         FROM (
           SELECT size, COUNT(*)::int AS count
           FROM source
           WHERE size <> ''
           GROUP BY size
           ORDER BY count DESC, size ASC
           LIMIT 5
         ) sizes
       )
       INSERT INTO product_demand_summaries (
         product_id, seller_id, total_demand, waiting_users, restock_interest,
         demand_score, action_counts, top_colors, top_sizes,
         first_demand_at, last_demand_at, updated_at
       )
       SELECT
         aggregate.product_id,
         aggregate.seller_id,
         aggregate.total_demand,
         aggregate.waiting_users,
         aggregate.restock_interest,
         aggregate.demand_score,
         action_counts.value,
         top_colors.value,
         top_sizes.value,
         aggregate.first_demand_at,
         aggregate.last_demand_at,
         NOW()
       FROM aggregate, action_counts, top_colors, top_sizes
       ON CONFLICT (product_id) DO UPDATE SET
         seller_id = EXCLUDED.seller_id,
         total_demand = EXCLUDED.total_demand,
         waiting_users = EXCLUDED.waiting_users,
         restock_interest = EXCLUDED.restock_interest,
         demand_score = EXCLUDED.demand_score,
         action_counts = EXCLUDED.action_counts,
         top_colors = EXCLUDED.top_colors,
         top_sizes = EXCLUDED.top_sizes,
         first_demand_at = EXCLUDED.first_demand_at,
         last_demand_at = EXCLUDED.last_demand_at,
         updated_at = NOW()
       RETURNING
         product_id AS "productId",
         seller_id AS "sellerId",
         total_demand AS "totalDemand",
         waiting_users AS "waitingUsers",
         restock_interest AS "restockInterest",
         demand_score::float8 AS "demandScore",
         action_counts AS "actionCounts",
         top_colors AS "topColors",
         top_sizes AS "topSizes",
         first_demand_at AS "firstDemandAt",
         last_demand_at AS "lastDemandAt",
         updated_at AS "updatedAt"`,
      [safeProductId]
    );
    const row = result.rows[0];
    return row ? {
      ...row,
      demandScore: Number(row.demandScore || 0),
      firstDemandAt: toISOString(row.firstDemandAt),
      lastDemandAt: toISOString(row.lastDemandAt),
      updatedAt: toISOString(row.updatedAt)
    } : null;
  }

  async function appendDemandEvent(event = {}) {
    const insertResult = await query(
      `INSERT INTO demand_events (
        demand_id, dedupe_key, product_id, seller_id, buyer_id, session_id,
        action, color, size, country, region, demand_score, metadata, created_at,
        audience_type, audience_key
      ) VALUES (
        $1, $2, $3, $4, $5, $6,
        $7, $8, $9, $10, $11, $12, $13::jsonb, $14::timestamptz,
        $15, $16
      )
      ON CONFLICT (dedupe_key) DO NOTHING
      RETURNING demand_id`,
      [
        event.demandId,
        event.dedupeKey,
        event.productId,
        event.sellerId,
        event.buyerId || "",
        event.sessionId || "",
        event.action,
        event.color || "",
        event.size || "",
        event.country || "",
        event.region || "",
        Number(event.demandScore || 0),
        JSON.stringify(event.metadata || {}),
        event.createdAt || new Date().toISOString(),
        event.audienceType === "user" ? "user" : "session",
        String(event.audienceKey || "").slice(0, 64)
      ]
    );
    const inserted = insertResult.rowCount > 0;
    const summary = await refreshProductDemandSummary(event.productId);
    return { inserted, summary };
  }

  async function readSellerDemandSummary(sellerId = "", limit = 10) {
    const safeSellerId = String(sellerId || "").trim().slice(0, 80);
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
    if (!safeSellerId) {
      return [];
    }
    const result = await query(
      `SELECT
         summary.product_id AS "productId",
         summary.seller_id AS "sellerId",
         product.name AS "productName",
         COALESCE(NULLIF(product.image, ''), product.images->>0, '') AS "productImage",
         summary.total_demand AS "totalDemand",
         summary.waiting_users AS "waitingUsers",
         summary.restock_interest AS "restockInterest",
         summary.demand_score::float8 AS "demandScore",
         summary.action_counts AS "actionCounts",
         summary.top_colors AS "topColors",
         summary.top_sizes AS "topSizes",
         summary.first_demand_at AS "firstDemandAt",
         summary.last_demand_at AS "lastDemandAt",
         summary.updated_at AS "updatedAt"
       FROM product_demand_summaries summary
       LEFT JOIN products product
         ON product.id = summary.product_id
        AND product.uploaded_by = summary.seller_id
       WHERE summary.seller_id = $1
       ORDER BY summary.demand_score DESC, summary.last_demand_at DESC NULLS LAST
       LIMIT $2`,
      [safeSellerId, safeLimit]
    );
    return result.rows.map((row) => ({
      ...row,
      productName: String(row.productName || "").trim(),
      productImage: String(row.productImage || "").trim(),
      demandScore: Number(row.demandScore || 0),
      firstDemandAt: toISOString(row.firstDemandAt),
      lastDemandAt: toISOString(row.lastDemandAt),
      updatedAt: toISOString(row.updatedAt)
    }));
  }

  async function transitionCommerceGoalsWithClient(client, input = {}) {
    const toStatus = String(input.toStatus || "").trim().toLowerCase();
    const allowedFromByStatus = {
      matched: ["looking"],
      contacted: ["looking", "matched"],
      ordered: ["looking", "matched", "contacted"],
      completed: ["looking", "matched", "contacted", "ordered"],
      stopped: ["looking", "matched", "contacted", "ordered"]
    };
    const allowedFrom = allowedFromByStatus[toStatus];
    const userId = String(input.userId || "").trim().slice(0, 80);
    const productId = String(input.productId || "").trim().slice(0, 100);
    const goalId = String(input.goalId || "").trim().slice(0, 120);
    if (!userId || !allowedFrom || (!productId && !goalId)) return [];
    const source = String(input.source || "commerce_event").trim().slice(0, 80);
    const sourceEntityType = String(input.sourceEntityType || "").trim().slice(0, 40);
    const sourceEntityKey = String(input.sourceEntityKey || "").trim().slice(0, 120);
    const resolution = String(input.resolution || "").trim().slice(0, 80);
    const metadata = stringifyJson(input.metadata, {});
    const result = await client.query(
      `WITH eligible AS (
         SELECT g.goal_id, g.status
         FROM commerce_goals g
         WHERE g.user_id=$1 AND g.status=ANY($6::text[])
           AND ($2='' OR g.product_id=$2 OR EXISTS (
             SELECT 1 FROM commerce_goal_transitions matched
             WHERE matched.goal_id=g.goal_id AND matched.user_id=$1
               AND matched.from_status='looking' AND matched.to_status='matched'
               AND matched.source='demand_supply_match'
               AND matched.source_entity_type='product' AND matched.source_entity_key=$2
           ) OR EXISTS (
             SELECT 1 FROM intelligence_recommendations r
             WHERE r.audience_type='person' AND r.audience_key=$1
               AND r.entity_type='product' AND r.entity_key=$2
               AND r.metadata->>'goalId'=g.goal_id
           ))
           AND ($3='' OR g.goal_id=$3)
         FOR UPDATE
       ), updated AS (
         UPDATE commerce_goals g
         SET status=$4,
             resolution=CASE WHEN $4 IN ('completed','stopped') THEN $10 ELSE g.resolution END,
             resolved_at=CASE WHEN $4 IN ('completed','stopped') THEN NOW() ELSE NULL END,
             metadata=g.metadata || jsonb_build_object(
               'lastTransitionSource',$5::text,
               'lastTransitionEntityType',$7::text,
               'lastTransitionEntityKey',$8::text
             ),
             updated_at=NOW(), row_version=g.row_version+1
         FROM eligible e WHERE g.goal_id=e.goal_id
         RETURNING g.goal_id, e.status AS from_status, g.status AS to_status, g.resolved_at
       ), logged AS (
         INSERT INTO commerce_goal_transitions (
           transition_id,goal_id,user_id,from_status,to_status,source,
           source_entity_type,source_entity_key,metadata,occurred_at
         )
         SELECT 'goal_transition_'||md5(
             updated.goal_id||':'||updated.to_status||':'||$5::text||':'||$8::text
           ),
           updated.goal_id,$1,updated.from_status,updated.to_status,$5,$7,$8,$9::jsonb,NOW()
         FROM updated
         ON CONFLICT (transition_id) DO NOTHING
         RETURNING goal_id
       )
       SELECT updated.goal_id AS "goalId", updated.from_status AS "fromStatus",
              updated.to_status AS status, updated.resolved_at AS "resolvedAt"
       FROM updated`,
      [userId, productId, goalId, toStatus, source, allowedFrom, sourceEntityType, sourceEntityKey, metadata, resolution]
    );
    return result.rows || [];
  }

  async function advanceCommerceGoalsForInteraction(input = {}) {
    return withTransaction(client => transitionCommerceGoalsWithClient(client, input));
  }

  async function upsertCommerceGoal(input = {}) {
    return withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO commerce_goals (goal_id, user_id, product_id, query_key, category, color, size, region, status, metadata)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,'looking',$9::jsonb)
         ON CONFLICT (user_id, product_id, color, size) WHERE status IN ('looking','matched','contacted','ordered')
         DO UPDATE SET query_key=EXCLUDED.query_key, category=EXCLUDED.category, region=EXCLUDED.region,
           metadata=commerce_goals.metadata||EXCLUDED.metadata,
           updated_at=NOW(), row_version=commerce_goals.row_version+1
         RETURNING goal_id AS "goalId", product_id AS "productId", query_key AS "queryKey", category,
           color, size, region, status, created_at AS "createdAt", updated_at AS "updatedAt"`,
        [input.goalId, input.userId, input.productId || null, input.queryKey || "", input.category || "",
          input.color || "", input.size || "", input.region || "", JSON.stringify(input.metadata || {})]
      );
      const goal = result.rows?.[0] || null;
      if (goal) {
        await client.query(
          `INSERT INTO commerce_goal_transitions (
             transition_id,goal_id,user_id,from_status,to_status,source,
             source_entity_type,source_entity_key,metadata,occurred_at
           ) VALUES (
             'goal_transition_'||md5($1||':looking'),$1,$2,'','looking',$3,'product',$4,$5::jsonb,NOW()
           ) ON CONFLICT (transition_id) DO NOTHING`,
          [goal.goalId, input.userId, String(input.metadata?.source || "demand_recorded").slice(0, 80),
            input.productId || "", stringifyJson({ privacy: "self-scoped" }, {})]
        );
      }
      return goal;
    });
  }

  async function readCommerceGoals(userId = "", limit = 10) {
    const result = await readPool.query(
      `SELECT g.goal_id AS "goalId", g.product_id AS "productId", g.query_key AS "queryKey", g.category,
              g.color, g.size, g.region, g.status, g.created_at AS "createdAt", g.updated_at AS "updatedAt",
              p.name AS "productName", p.image AS "productImage", p.availability,
              COALESCE((SELECT COUNT(*) FROM products m WHERE m.status='approved' AND m.availability='available'
                AND (m.category=g.category OR m.id=g.product_id)),0)::int AS "matchingProducts"
       FROM commerce_goals g LEFT JOIN products p ON p.id=g.product_id
       WHERE g.user_id=$1 AND g.status IN ('looking','matched','contacted','ordered')
       ORDER BY g.updated_at DESC, g.goal_id DESC LIMIT $2`,
      [userId, Math.max(1, Math.min(20, Number(limit) || 10))]
    );
    return result.rows || [];
  }

  async function resolveCommerceGoal(goalId = "", userId = "", resolution = "found") {
    const rows = await advanceCommerceGoalsForInteraction({
      goalId,
      userId,
      toStatus: resolution === "completed" ? "completed" : "stopped",
      source: "user_resolution",
      sourceEntityType: "goal",
      sourceEntityKey: goalId,
      resolution,
      metadata: { privacy: "self-scoped" }
    });
    const goal = rows[0] || null;
    if(goal)return { ...goal, resolution };
    // A committed terminal resolution remains canonical after an uncertain reply.
    const duplicate=await query(`SELECT goal_id AS "goalId",status,resolved_at AS "resolvedAt",resolution
      FROM commerce_goals WHERE goal_id=$1 AND user_id=$2 AND status=$3 AND resolution=$4`,
      [goalId,userId,resolution==='completed'?'completed':'stopped',resolution]);
    return duplicate.rows[0]?{...duplicate.rows[0],duplicate:true}:null;
  }

  async function completeCommerceGoalsForOrder(userId = "", productId = "", orderId = "") {
    const rows = await advanceCommerceGoalsForInteraction({
      userId,
      productId,
      toStatus: "completed",
      source: "order_delivered",
      sourceEntityType: "order",
      sourceEntityKey: orderId,
      resolution: "delivered_order",
      metadata: { privacy: "self-scoped" }
    });
    await attributeIntelligenceDecisionOutcome({
        userId,
        productId,
        outcomeType: "delivered_order",
        sourceEntityType: "order",
        sourceEntityKey: orderId,
        metadata: { resolution: "delivered_order" }
    }).catch(() => ({ attributed: false }));
    return rows.length;
  }

  async function hasRecentVideoCommerceAttribution(buyerId = "", productId = "", options = {}) {
    const safeBuyerId = String(buyerId || "").trim().slice(0, 80);
    const safeProductId = String(productId || "").trim().slice(0, 100);
    const windowHours = Math.max(1, Math.min(Number(options.windowHours || 24) || 24, 168));
    const meaningfulWatchMs = Math.max(1000, Math.min(Number(options.meaningfulWatchMs || 3000) || 3000, 60000));
    if (!safeBuyerId || !safeProductId) return false;

    const result = await query(
      `SELECT EXISTS (
         SELECT 1
         FROM (
           SELECT event_type, metadata, happened_at
           FROM intelligence_events
           WHERE buyer_id = $1
             AND product_id = $2
             AND happened_at >= NOW() - ($3::int * INTERVAL '1 hour')
           UNION ALL
           SELECT
             event_payload->>'eventType' AS event_type,
             COALESCE(event_payload->'metadata', '{}'::jsonb) AS metadata,
             created_at AS happened_at
           FROM intelligence_event_queue
           WHERE status IN ('pending', 'processing', 'failed')
             AND event_payload->>'buyerId' = $1
             AND event_payload->>'productId' = $2
             AND created_at >= NOW() - ($3::int * INTERVAL '1 hour')
         ) recent_video_events
         WHERE event_type IN (
           'video_complete', 'video_replay', 'video_product_click',
           'video_message_seller', 'video_buy_click'
         )
            OR (
              event_type = 'video_watch_summary'
              AND COALESCE(metadata->>'watchedms', '') ~ '^[0-9]+([.][0-9]+)?$'
              AND (metadata->>'watchedms')::float8 >= $4
            )
       ) AS attributed`,
      [safeBuyerId, safeProductId, windowHours, meaningfulWatchMs]
    );
    return result.rows?.[0]?.attributed === true;
  }

  async function readSellerAnalyticsTimeSeries(sellerId = "", options = {}) {
    const safeSellerId = String(sellerId || "").trim().slice(0, 80);
    const requestedWindow = Number(options.windowDays || 30);
    const windowDays = [7, 30, 90].includes(requestedWindow) ? requestedWindow : 30;
    const emptySummary = {
      schemaVersion: "seller-analytics-time-series-v1",
      privacy: "seller-scoped-aggregate-only",
      windowDays,
      timezone: "UTC",
      currency: "TZS",
      points: [],
      current: { views: 0, likes: 0, inquiries: 0, orders: 0, sales: 0 },
      previous: { views: 0, likes: 0, inquiries: 0, orders: 0, sales: 0 },
      growth: { views: 0, likes: 0, inquiries: 0, orders: 0, sales: 0 }
    };
    if (!safeSellerId) return emptySummary;

    const result = await query(
      `WITH bounds AS (
         SELECT
           (TIMEZONE('UTC', NOW())::date - ($2::int - 1)) AS current_start,
           TIMEZONE('UTC', NOW())::date AS current_end,
           (TIMEZONE('UTC', NOW())::date - (($2::int * 2) - 1)) AS previous_start
       ),
       seller_products AS (
         SELECT id FROM products WHERE uploaded_by = $1
       ),
       primary_currency AS (
         SELECT UPPER(COALESCE(NULLIF(o.currency, ''), 'TZS')) AS currency
         FROM orders o, bounds b
         WHERE o.seller_username = $1
           AND o.payment_status = 'paid'
           AND o.payment_confirmed_at IS NOT NULL
           AND (o.payment_confirmed_at AT TIME ZONE 'UTC')::date BETWEEN b.previous_start AND b.current_end
         GROUP BY UPPER(COALESCE(NULLIF(o.currency, ''), 'TZS'))
         ORDER BY SUM(o.price) DESC, currency ASC
         LIMIT 1
       ),
       first_inquiries AS (
         SELECT MIN(COALESCE(m.timestamp, m.created_at)) AS happened_at
         FROM messages m
         WHERE m.receiver_id = $1 AND m.sender_id <> $1
         GROUP BY COALESCE(NULLIF(m.conversation_id, ''), m.sender_id || ':' || COALESCE(m.product_id, ''))
       ),
       audited_product_actions AS (
         SELECT MIN(a.time) AS happened_at, 'views' AS metric
         FROM audit_logs a
         LEFT JOIN seller_products p ON p.id = a.entry->>'productId'
         WHERE a.event = 'product_viewed'
           AND (
             a.entry->>'sellerId' = $1
             OR (COALESCE(a.entry->>'sellerId', '') = '' AND p.id IS NOT NULL)
           )
         GROUP BY a.entry->>'productId', a.entry->>'username'
         UNION ALL
         SELECT a.time, 'likes'
         FROM audit_logs a
         LEFT JOIN seller_products p ON p.id = a.entry->>'productId'
         WHERE a.event = 'product_liked'
           AND (
             a.entry->>'sellerId' = $1
             OR (COALESCE(a.entry->>'sellerId', '') = '' AND p.id IS NOT NULL)
           )
       ),
       activity AS (
         SELECT (a.happened_at AT TIME ZONE 'UTC')::date AS day,
                a.metric,
                1::numeric AS amount
         FROM audited_product_actions a CROSS JOIN bounds b
         WHERE (a.happened_at AT TIME ZONE 'UTC')::date BETWEEN b.previous_start AND b.current_end
         UNION ALL
         SELECT (i.happened_at AT TIME ZONE 'UTC')::date, 'inquiries', 1::numeric
         FROM first_inquiries i CROSS JOIN bounds b
         WHERE (i.happened_at AT TIME ZONE 'UTC')::date BETWEEN b.previous_start AND b.current_end
         UNION ALL
         SELECT (o.created_at AT TIME ZONE 'UTC')::date, 'orders', 1::numeric
         FROM orders o CROSS JOIN bounds b
         WHERE o.seller_username = $1
           AND (o.created_at AT TIME ZONE 'UTC')::date BETWEEN b.previous_start AND b.current_end
         UNION ALL
         SELECT (o.payment_confirmed_at AT TIME ZONE 'UTC')::date, 'sales', o.price::numeric
         FROM orders o CROSS JOIN bounds b
         WHERE o.seller_username = $1
           AND o.payment_status = 'paid'
           AND o.payment_confirmed_at IS NOT NULL
           AND UPPER(COALESCE(NULLIF(o.currency, ''), 'TZS')) = COALESCE((SELECT currency FROM primary_currency), 'TZS')
           AND (o.payment_confirmed_at AT TIME ZONE 'UTC')::date BETWEEN b.previous_start AND b.current_end
       ),
       days AS (
         SELECT GENERATE_SERIES(b.current_start, b.current_end, INTERVAL '1 day')::date AS day
         FROM bounds b
       ),
       daily AS (
         SELECT d.day,
                COALESCE(SUM(a.amount) FILTER (WHERE a.metric = 'views'), 0)::float8 AS views,
                COALESCE(SUM(a.amount) FILTER (WHERE a.metric = 'likes'), 0)::float8 AS likes,
                COALESCE(SUM(a.amount) FILTER (WHERE a.metric = 'inquiries'), 0)::float8 AS inquiries,
                COALESCE(SUM(a.amount) FILTER (WHERE a.metric = 'orders'), 0)::float8 AS orders,
                COALESCE(SUM(a.amount) FILTER (WHERE a.metric = 'sales'), 0)::float8 AS sales
         FROM days d LEFT JOIN activity a ON a.day = d.day
         GROUP BY d.day
       ),
       period_totals AS (
         SELECT
           COALESCE(SUM(amount) FILTER (WHERE metric = 'views' AND day < b.current_start), 0)::float8 AS previous_views,
           COALESCE(SUM(amount) FILTER (WHERE metric = 'likes' AND day < b.current_start), 0)::float8 AS previous_likes,
           COALESCE(SUM(amount) FILTER (WHERE metric = 'inquiries' AND day < b.current_start), 0)::float8 AS previous_inquiries,
           COALESCE(SUM(amount) FILTER (WHERE metric = 'orders' AND day < b.current_start), 0)::float8 AS previous_orders,
           COALESCE(SUM(amount) FILTER (WHERE metric = 'sales' AND day < b.current_start), 0)::float8 AS previous_sales
         FROM activity CROSS JOIN bounds b
       )
       SELECT TO_CHAR(d.day, 'YYYY-MM-DD') AS date,
              d.views, d.likes, d.inquiries, d.orders, d.sales,
              COALESCE((SELECT currency FROM primary_currency), 'TZS') AS currency,
              p.previous_views AS "previousViews",
              p.previous_likes AS "previousLikes",
              p.previous_inquiries AS "previousInquiries",
              p.previous_orders AS "previousOrders",
              p.previous_sales AS "previousSales"
       FROM daily d CROSS JOIN period_totals p
       ORDER BY d.day ASC`,
      [safeSellerId, windowDays]
    );
    const points = (result.rows || []).map((row) => ({
      date: String(row.date || ""),
      views: Number(row.views || 0),
      likes: Number(row.likes || 0),
      inquiries: Number(row.inquiries || 0),
      orders: Number(row.orders || 0),
      sales: Number(row.sales || 0)
    }));
    const current = points.reduce((totals, point) => {
      Object.keys(totals).forEach((key) => { totals[key] += Number(point[key] || 0); });
      return totals;
    }, { views: 0, likes: 0, inquiries: 0, orders: 0, sales: 0 });
    const first = result.rows?.[0] || {};
    const previous = {
      views: Number(first.previousViews || 0),
      likes: Number(first.previousLikes || 0),
      inquiries: Number(first.previousInquiries || 0),
      orders: Number(first.previousOrders || 0),
      sales: Number(first.previousSales || 0)
    };
    const growth = Object.fromEntries(Object.keys(current).map((key) => {
      if (previous[key] === 0) return [key, current[key] === 0 ? 0 : null];
      return [key, Math.round(((current[key] - previous[key]) / previous[key]) * 10000) / 100];
    }));
    return {
      ...emptySummary,
      currency: String(first.currency || "TZS").toUpperCase(),
      points,
      current,
      previous,
      growth
    };
  }

  async function readSellerVideoAnalytics(sellerId = "", options = {}) {
    const safeSellerId = String(sellerId || "").trim().slice(0, 80);
    const windowDays = Math.max(1, Math.min(Number(options.windowDays || 30) || 30, 90));
    const limit = Math.max(1, Math.min(Number(options.limit || 5) || 5, 20));
    const meaningfulWatchMs = Math.max(1000, Math.min(Number(options.meaningfulWatchMs || 3000) || 3000, 60000));
    const emptySummary = {
      completionRateVersion: "matched-playback-sessions-v2",
      measuredPlaySessions: 0,
      completedPlaySessions: 0,
      privacy: "seller-scoped-aggregate-only",
      windowDays,
      meaningfulWatchMs,
      totalVideoProducts: 0,
      videoProductsWithActivity: 0,
      impressions: 0,
      plays: 0,
      completions: 0,
      meaningfulWatches: 0,
      replays: 0,
      errors: 0,
      summaries: 0,
      videoAssistedActions: 0,
      productClicks: 0,
      sellerMessages: 0,
      buyIntents: 0,
      purchaseConversions: 0,
      saves: 0,
      shares: 0,
      completionRate: 0,
      productClickRate: 0,
      purchaseConversionRate: 0,
      errorRate: 0,
      averageBufferRatio: 0,
      averageWatchMs: 0,
      lastEventAt: "",
      topVideos: []
    };
    if (!safeSellerId) {
      return emptySummary;
    }

    const result = await query(
      `WITH seller_videos AS (
         SELECT p.id AS product_id, p.name AS product_name
         FROM products p
         WHERE p.uploaded_by = $1
           AND p.media_items @> '[{"type":"video"}]'::jsonb
       ),
       playback_sessions AS (
         SELECT ie.product_id,
           BOOL_OR(ie.event_type = 'video_play') AS played,
           BOOL_OR(ie.event_type = 'video_complete') AS completed
         FROM intelligence_events ie
         WHERE ie.product_id IN (SELECT product_id FROM seller_videos)
           AND ie.happened_at >= NOW() - ($2::int * INTERVAL '1 day')
           AND ie.event_type IN ('video_play', 'video_complete')
           AND ie.metadata->>'measurementversion' = 'video-session-v2'
           AND COALESCE(ie.metadata->>'playbacksessionid', '') ~ '^[a-zA-Z0-9_-]{16,80}$'
           AND COALESCE(ie.metadata->'signalQuality'->>'known', 'true') = 'true'
         GROUP BY ie.product_id, ie.metadata->>'playbacksessionid'
       ),
       session_totals AS (
         SELECT product_id,
           COUNT(*) FILTER (WHERE played)::int AS measured_sessions,
           COUNT(*) FILTER (WHERE played AND completed)::int AS completed_sessions
         FROM playback_sessions GROUP BY product_id
       ),
       rollups AS (
         SELECT
           sv.product_id,
           sv.product_name,
           COALESCE(MAX(st.measured_sessions), 0)::int AS measured_sessions,
           COALESCE(MAX(st.completed_sessions), 0)::int AS completed_sessions,
           COUNT(ie.event_id)::int AS event_count,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_impression')::int AS impressions,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_play')::int AS plays,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_complete')::int AS completions,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_replay')::int AS replays,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_error')::int AS errors,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_watch_summary')::int AS summaries,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_watch_summary'
             AND COALESCE(ie.metadata->>'watchedms', '') ~ '^[0-9]+([.][0-9]+)?$'
             AND (ie.metadata->>'watchedms')::float8 >= $4)::int AS meaningful_watches,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_product_click')::int AS product_clicks,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_message_seller')::int AS seller_messages,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_buy_click')::int AS buy_intents,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_purchase_conversion')::int AS purchase_conversions,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_save')::int AS saves,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_share')::int AS shares,
           COUNT(*) FILTER (WHERE ie.event_type IN (
             'video_product_click', 'video_message_seller', 'video_buy_click',
             'video_purchase_conversion', 'video_share', 'video_save'
           ))::int AS commerce_actions,
           COALESCE(SUM(CASE WHEN ie.event_type = 'video_watch_summary'
             AND COALESCE(ie.metadata->>'bufferratio', '') ~ '^[0-9]+([.][0-9]+)?$'
             THEN (ie.metadata->>'bufferratio')::float8 ELSE 0 END), 0)::float8 AS buffer_ratio_sum,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_watch_summary'
             AND COALESCE(ie.metadata->>'bufferratio', '') ~ '^[0-9]+([.][0-9]+)?$')::int AS buffer_samples,
           COALESCE(SUM(CASE WHEN ie.event_type = 'video_watch_summary'
             AND COALESCE(ie.metadata->>'watchedms', '') ~ '^[0-9]+([.][0-9]+)?$'
             THEN (ie.metadata->>'watchedms')::float8 ELSE 0 END), 0)::float8 AS watch_ms_sum,
           COUNT(*) FILTER (WHERE ie.event_type = 'video_watch_summary'
             AND COALESCE(ie.metadata->>'watchedms', '') ~ '^[0-9]+([.][0-9]+)?$')::int AS watch_samples,
           MAX(ie.happened_at) AS last_event_at
         FROM seller_videos sv
         LEFT JOIN session_totals st ON st.product_id = sv.product_id
         LEFT JOIN intelligence_events ie
           ON ie.product_id = sv.product_id
          AND ie.happened_at >= NOW() - ($2::int * INTERVAL '1 day')
          AND ie.event_type IN (
            'video_impression', 'video_play', 'video_complete', 'video_replay', 'video_error',
            'video_watch_summary', 'video_product_click', 'video_message_seller',
            'video_buy_click', 'video_purchase_conversion', 'video_share', 'video_save'
          )
          AND COALESCE(ie.metadata->'signalQuality'->>'known', 'true') = 'true'
         GROUP BY sv.product_id, sv.product_name
       ),
       ranked AS (
         SELECT
           rollups.*,
           GREATEST(0,
             completions * 3 + commerce_actions * 4 + plays * 0.25
             + impressions * 0.05 - errors * 2
           )::float8 AS performance_score,
           ROW_NUMBER() OVER (
             ORDER BY
               (event_count > 0) DESC,
               GREATEST(0,
                 completions * 3 + commerce_actions * 4 + plays * 0.25
                 + impressions * 0.05 - errors * 2
               ) DESC,
               last_event_at DESC NULLS LAST,
               product_id ASC
           ) AS activity_rank
         FROM rollups
       )
       SELECT
         COUNT(*)::int AS "totalVideoProducts",
         COUNT(*) FILTER (WHERE event_count > 0)::int AS "videoProductsWithActivity",
         COALESCE(SUM(measured_sessions), 0)::int AS "measuredPlaySessions",
         COALESCE(SUM(completed_sessions), 0)::int AS "completedPlaySessions",
         COALESCE(SUM(impressions), 0)::int AS impressions,
         COALESCE(SUM(plays), 0)::int AS plays,
         COALESCE(SUM(completions), 0)::int AS completions,
         COALESCE(SUM(meaningful_watches), 0)::int AS "meaningfulWatches",
         COALESCE(SUM(replays), 0)::int AS replays,
         COALESCE(SUM(errors), 0)::int AS errors,
         COALESCE(SUM(summaries), 0)::int AS summaries,
         COALESCE(SUM(commerce_actions), 0)::int AS "videoAssistedActions",
         COALESCE(SUM(product_clicks), 0)::int AS "productClicks",
         COALESCE(SUM(seller_messages), 0)::int AS "sellerMessages",
         COALESCE(SUM(buy_intents), 0)::int AS "buyIntents",
         COALESCE(SUM(purchase_conversions), 0)::int AS "purchaseConversions",
         COALESCE(SUM(saves), 0)::int AS saves,
         COALESCE(SUM(shares), 0)::int AS shares,
         COALESCE(SUM(buffer_ratio_sum) / NULLIF(SUM(buffer_samples), 0), 0)::float8 AS "averageBufferRatio",
         COALESCE(SUM(watch_ms_sum) / NULLIF(SUM(watch_samples), 0), 0)::float8 AS "averageWatchMs",
         MAX(last_event_at) AS "lastEventAt",
         COALESCE(jsonb_agg(
           jsonb_build_object(
             'productId', product_id,
             'productName', product_name,
             'impressions', impressions,
             'plays', plays,
             'completions', completions,
             'meaningfulWatches', meaningful_watches,
             'replays', replays,
             'errors', errors,
             'videoAssistedActions', commerce_actions,
             'productClicks', product_clicks,
             'sellerMessages', seller_messages,
             'buyIntents', buy_intents,
             'purchaseConversions', purchase_conversions,
             'saves', saves,
             'shares', shares,
             'measuredPlaySessions', measured_sessions,
             'completedPlaySessions', completed_sessions,
             'completionRate', CASE WHEN measured_sessions > 0 THEN completed_sessions::float8 / measured_sessions ELSE 0 END,
             'productClickRate', CASE WHEN plays > 0 THEN LEAST(1, product_clicks::float8 / plays) ELSE 0 END,
             'purchaseConversionRate', CASE WHEN meaningful_watches > 0 THEN LEAST(1, purchase_conversions::float8 / meaningful_watches) ELSE 0 END,
             'errorRate', CASE WHEN plays + errors > 0 THEN LEAST(1, errors::float8 / (plays + errors)) ELSE 0 END,
             'averageBufferRatio', CASE WHEN buffer_samples > 0 THEN buffer_ratio_sum / buffer_samples ELSE 0 END,
             'averageWatchMs', CASE WHEN watch_samples > 0 THEN watch_ms_sum / watch_samples ELSE 0 END,
             'performanceScore', performance_score,
             'lastEventAt', last_event_at
           ) ORDER BY performance_score DESC, last_event_at DESC NULLS LAST, product_id ASC
         ) FILTER (WHERE event_count > 0 AND activity_rank <= $3), '[]'::jsonb) AS "topVideos"
       FROM ranked`,
      [safeSellerId, windowDays, limit, meaningfulWatchMs]
    );
    const row = result.rows?.[0] || {};
    const plays = Math.max(0, Number(row.plays || 0));
    const completions = Math.max(0, Number(row.completions || 0));
    const errors = Math.max(0, Number(row.errors || 0));
    const meaningfulWatches = Math.max(0, Number(row.meaningfulWatches || 0));
    const productClicks = Math.max(0, Number(row.productClicks || 0));
    const purchaseConversions = Math.max(0, Number(row.purchaseConversions || 0));
    const attempts = plays + errors;
    const normalizeRate = (value) => Math.round(Math.max(0, Math.min(1, Number(value || 0))) * 10000) / 10000;
    const topVideos = Array.isArray(row.topVideos) ? row.topVideos.slice(0, limit).map((item) => ({
      productId: String(item.productId || ""),
      productName: String(item.productName || ""),
      impressions: Math.max(0, Number(item.impressions || 0)),
      plays: Math.max(0, Number(item.plays || 0)),
      completions: Math.max(0, Number(item.completions || 0)),
      meaningfulWatches: Math.max(0, Number(item.meaningfulWatches || 0)),
      replays: Math.max(0, Number(item.replays || 0)),
      errors: Math.max(0, Number(item.errors || 0)),
      videoAssistedActions: Math.max(0, Number(item.videoAssistedActions || 0)),
      productClicks: Math.max(0, Number(item.productClicks || 0)),
      sellerMessages: Math.max(0, Number(item.sellerMessages || 0)),
      buyIntents: Math.max(0, Number(item.buyIntents || 0)),
      purchaseConversions: Math.max(0, Number(item.purchaseConversions || 0)),
      saves: Math.max(0, Number(item.saves || 0)),
      shares: Math.max(0, Number(item.shares || 0)),
      completionRate: normalizeRate(item.completionRate),
      measuredPlaySessions: Math.max(0, Number(item.measuredPlaySessions || 0)),
      completedPlaySessions: Math.max(0, Number(item.completedPlaySessions || 0)),
      productClickRate: normalizeRate(item.productClickRate),
      purchaseConversionRate: normalizeRate(item.purchaseConversionRate),
      errorRate: normalizeRate(item.errorRate),
      averageBufferRatio: normalizeRate(item.averageBufferRatio),
      averageWatchMs: Math.max(0, Math.round(Number(item.averageWatchMs || 0))),
      performanceScore: Math.max(0, Math.round(Number(item.performanceScore || 0) * 100) / 100),
      lastEventAt: toISOString(item.lastEventAt)
    })) : [];

    return {
      ...emptySummary,
      totalVideoProducts: Math.max(0, Number(row.totalVideoProducts || 0)),
      videoProductsWithActivity: Math.max(0, Number(row.videoProductsWithActivity || 0)),
      impressions: Math.max(0, Number(row.impressions || 0)),
      plays,
      completions,
      meaningfulWatches,
      replays: Math.max(0, Number(row.replays || 0)),
      errors,
      summaries: Math.max(0, Number(row.summaries || 0)),
      videoAssistedActions: Math.max(0, Number(row.videoAssistedActions || 0)),
      productClicks,
      sellerMessages: Math.max(0, Number(row.sellerMessages || 0)),
      buyIntents: Math.max(0, Number(row.buyIntents || 0)),
      purchaseConversions,
      saves: Math.max(0, Number(row.saves || 0)),
      shares: Math.max(0, Number(row.shares || 0)),
      measuredPlaySessions: Math.max(0, Number(row.measuredPlaySessions || 0)),
      completedPlaySessions: Math.max(0, Number(row.completedPlaySessions || 0)),
      completionRate: normalizeRate(Number(row.measuredPlaySessions) > 0 ? Number(row.completedPlaySessions) / Number(row.measuredPlaySessions) : 0),
      productClickRate: normalizeRate(plays > 0 ? productClicks / plays : 0),
      purchaseConversionRate: normalizeRate(meaningfulWatches > 0 ? purchaseConversions / meaningfulWatches : 0),
      errorRate: normalizeRate(attempts > 0 ? errors / attempts : 0),
      averageBufferRatio: normalizeRate(row.averageBufferRatio),
      averageWatchMs: Math.max(0, Math.round(Number(row.averageWatchMs || 0))),
      lastEventAt: toISOString(row.lastEventAt),
      topVideos
    };
  }
  async function appendSearchDemandEvents(events = []) {
    const sourceEvents = Array.isArray(events) ? events.slice(0, 25) : [];
    let inserted = 0;
    let updated = 0;
    for (const event of sourceEvents) {
      const result = await query(
        `INSERT INTO search_demand_events (
          event_id, dedupe_key, happened_at, query, query_key, detected_category,
          detected_product_type, detected_color, detected_brand, detected_style,
          price_range, country, region, location, source, result_count,
          clicked_product_id, no_click, zero_result, metadata, audience_type, audience_key
        ) VALUES (
          $1, $2, $3::timestamptz, $4, $5, $6,
          $7, $8, $9, $10,
          $11, $12, $13, $14, $15, $16,
          $17, $18, $19, $20::jsonb, $21, $22
        )
        ON CONFLICT (dedupe_key) DO UPDATE
        SET clicked_product_id = CASE
              WHEN EXCLUDED.clicked_product_id <> '' THEN EXCLUDED.clicked_product_id
              ELSE search_demand_events.clicked_product_id
            END,
            no_click = CASE
              WHEN EXCLUDED.clicked_product_id <> '' OR search_demand_events.clicked_product_id <> '' THEN FALSE
              ELSE search_demand_events.no_click OR EXCLUDED.no_click
            END
        RETURNING (xmax = 0) AS inserted`,
        [
          event.eventId,
          event.dedupeKey,
          event.timestamp || new Date().toISOString(),
          event.query || "",
          event.queryKey,
          event.detectedCategory || "",
          event.detectedProductType || "",
          event.detectedColor || "",
          event.detectedBrand || "",
          event.detectedStyle || "",
          event.priceRange || "",
          event.country || "",
          event.region || "",
          event.location || "",
          event.source || "text",
          Number(event.resultCount || 0),
          event.clickedProductId || "",
          Boolean(event.noClick),
          Boolean(event.zeroResult),
          JSON.stringify(event.metadata || {}),
          event.audienceType === "user" ? "user" : "session",
          String(event.audienceKey || "").slice(0, 64)
        ]
      );
      const wasInserted = result.rows?.[0]?.inserted;
      inserted += wasInserted === false ? 0 : Number(result.rowCount || 0);
      updated += wasInserted === false ? Number(result.rowCount || 0) : 0;
    }
    return { inserted, updated, received: sourceEvents.length };
  }

  async function readSearchDemandSummary(limit = 10) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 10, 50));
    const [queries, categories, colors, regions, zeroResults, lowSupply] = await Promise.all([
      query(
        `SELECT query, query_key AS "queryKey", MAX(detected_category) AS category, MAX(location) AS location,
                COUNT(*)::int AS searches,
                SUM(CASE WHEN happened_at >= NOW() - INTERVAL '7 days' THEN 2 ELSE 1 END)::float8 AS score
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days'
         GROUP BY query, query_key
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $2
         ORDER BY score DESC, searches DESC, query_key ASC
         LIMIT $1`,
        [safeLimit, safeSearchDemandMinimumAudience]
      ),
      query(
        `SELECT detected_category AS category, COUNT(*)::int AS searches
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days' AND detected_category <> ''
         GROUP BY detected_category
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $2
         ORDER BY searches DESC, detected_category ASC
         LIMIT $1`,
        [safeLimit, safeSearchDemandMinimumAudience]
      ),
      query(
        `SELECT detected_color AS color, COUNT(*)::int AS searches
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days' AND detected_color <> ''
         GROUP BY detected_color
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $2
         ORDER BY searches DESC, detected_color ASC
         LIMIT $1`,
        [safeLimit, safeSearchDemandMinimumAudience]
      ),
      query(
        `SELECT location AS region, COUNT(*)::int AS searches
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days' AND location <> ''
         GROUP BY location
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $2
         ORDER BY searches DESC, location ASC
         LIMIT $1`,
        [safeLimit, safeSearchDemandMinimumAudience]
      ),
      query(
        `SELECT query, query_key AS "queryKey", MAX(detected_category) AS category, MAX(location) AS location,
                COUNT(*)::int AS searches
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days' AND zero_result IS TRUE
         GROUP BY query, query_key
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $2
         ORDER BY searches DESC, query_key ASC
         LIMIT $1`,
        [safeLimit, safeSearchDemandMinimumAudience]
      ),
      query(
        `SELECT query, query_key AS "queryKey", MAX(detected_category) AS category,
                COUNT(*)::int AS searches
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days' AND zero_result IS FALSE AND result_count BETWEEN 1 AND 3
         GROUP BY query, query_key
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $2
         ORDER BY searches DESC, query_key ASC
         LIMIT $1`,
        [safeLimit, safeSearchDemandMinimumAudience]
      )
    ]);

    return {
      version: "search-demand-postgres-v1",
      privacy: "anonymous-aggregate-only",
      trendingSearches: queries.rows.map((row) => ({
        query: row.query,
        queryKey: row.queryKey,
        category: row.category || "",
        location: row.location || "",
        searches: Number(row.searches || 0),
        score: Number(row.score || 0)
      })),
      fastestGrowingSearches: queries.rows.slice(0, safeLimit).map((row) => ({
        query: row.query,
        queryKey: row.queryKey,
        category: row.category || "",
        location: row.location || "",
        searches: Number(row.searches || 0),
        score: Number(row.score || 0)
      })),
      mostSearchedCategories: categories.rows.map((row) => ({ category: row.category, searches: Number(row.searches || 0), score: Number(row.searches || 0) })),
      mostSearchedColors: colors.rows.map((row) => ({ color: row.color, searches: Number(row.searches || 0), score: Number(row.searches || 0) })),
      regionalDemand: regions.rows.map((row) => ({ region: row.region, searches: Number(row.searches || 0), score: Number(row.searches || 0) })),
      zeroResultOpportunities: zeroResults.rows.map((row) => ({ query: row.query, queryKey: row.queryKey, category: row.category || "", location: row.location || "", searches: Number(row.searches || 0), opportunity: "high", score: Number(row.searches || 0) })),
      lowSupplyOpportunities: lowSupply.rows.map((row) => ({ query: row.query, queryKey: row.queryKey, category: row.category || "", searches: Number(row.searches || 0), supply: "low", opportunity: Number(row.searches || 0) >= 8 ? "high" : "medium", score: Number(row.searches || 0) }))
    };
  }

  async function readCommerceOpportunityCandidates(limit = 100) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 100, 500));
    const result = await queryPrimaryRead(
      `WITH search_gaps AS (
         SELECT
           CASE WHEN BOOL_AND(zero_result) THEN 'zero_result' ELSE 'low_supply' END AS type,
           query_key, detected_category AS category,
           COALESCE(NULLIF(region, ''), NULLIF(location, ''), '') AS region,
           detected_color AS color,
           COUNT(DISTINCT audience_type || ':' || audience_key)::int AS evidence_count,
           (COUNT(DISTINCT audience_type || ':' || audience_key)
             + COUNT(DISTINCT audience_type || ':' || audience_key)
               FILTER (WHERE happened_at >= NOW() - INTERVAL '7 days'))::float8 AS demand_score,
           MAX(result_count)::float8 AS supply_score
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days'
           AND (zero_result IS TRUE OR result_count BETWEEN 1 AND 3)
           AND NULLIF(audience_key, '') IS NOT NULL
         GROUP BY query_key,detected_category,COALESCE(NULLIF(region, ''), NULLIF(location, ''), ''),detected_color
         HAVING COUNT(DISTINCT audience_type || ':' || audience_key) >= $2
       ), sold_out_gaps AS (
         SELECT 'sold_out_restock'::text AS type, ''::text AS query_key, p.category,
                COALESCE(NULLIF(MAX(de.region), ''), '') AS region,
                COALESCE(NULLIF(MAX(de.color), ''), '') AS color,
                COUNT(DISTINCT de.audience_type || ':' || de.audience_key)::int AS evidence_count,
                (COUNT(DISTINCT de.audience_type || ':' || de.audience_key)
                 + COUNT(DISTINCT de.audience_type || ':' || de.audience_key) FILTER(WHERE de.created_at>=NOW()-INTERVAL '7 days'))::float8 AS demand_score,
                0::float8 AS supply_score,
                p.id AS product_id,
                COALESCE(NULLIF(MAX(de.size), ''), '') AS size
         FROM products p
         LEFT JOIN product_demand_summaries pds ON pds.product_id = p.id
         LEFT JOIN demand_events de ON de.product_id = p.id AND de.created_at >= NOW() - INTERVAL '30 days'
           AND NULLIF(de.audience_key,'') IS NOT NULL AND de.action IN ('notify_when_available','want_back') AND de.seller_id <> de.buyer_id
         WHERE p.availability = 'sold_out'
         GROUP BY p.id, p.category
       ), regional_gaps AS (
         SELECT 'regional_demand'::text AS type, ''::text AS query_key,
                detected_category AS category, COALESCE(NULLIF(region, ''), location) AS region,
                ''::text AS color, COUNT(*)::int AS evidence_count,
                COUNT(*)::float8 AS demand_score,
                MAX(result_count)::float8 AS supply_score
         FROM search_demand_events
         WHERE happened_at >= NOW() - INTERVAL '30 days'
           AND detected_category <> '' AND COALESCE(NULLIF(region, ''), location) <> ''
         GROUP BY detected_category, COALESCE(NULLIF(region, ''), location)
         HAVING COUNT(DISTINCT NULLIF(audience_type || ':' || audience_key, 'session:')) >= $3
       ), variant_gaps AS (
         SELECT 'variant_gap'::text AS type, ''::text AS query_key, p.category,
                COALESCE(NULLIF(MAX(de.region), ''), '') AS region,
                COALESCE(NULLIF(de.color, ''), '') AS color,
                COUNT(DISTINCT de.audience_type || ':' || de.audience_key)::int AS evidence_count,
                (COUNT(DISTINCT de.audience_type || ':' || de.audience_key)
                 + COUNT(DISTINCT de.audience_type || ':' || de.audience_key) FILTER(WHERE de.created_at>=NOW()-INTERVAL '7 days'))::float8 AS demand_score,
                0::float8 AS supply_score,
                de.product_id, COALESCE(NULLIF(de.size, ''), '') AS size
         FROM demand_events de
         LEFT JOIN products p ON p.id = de.product_id
         WHERE de.created_at >= NOW() - INTERVAL '30 days' AND (de.color <> '' OR de.size <> '')
           AND NULLIF(de.audience_key,'') IS NOT NULL AND de.action IN ('notify_when_available','want_back') AND de.seller_id <> de.buyer_id
         GROUP BY de.product_id, p.category, de.color, de.size
       )
       SELECT type, 'search_gap_aggregate'::text AS source, query_key AS "queryKey",
              ''::text AS "productId", category, region, color, ''::text AS size,
              evidence_count AS "evidenceCount", demand_score AS "demandScore",
              supply_score AS "supplyScore"
       FROM search_gaps
       UNION ALL
       SELECT type, 'sold_out_demand_aggregate', query_key, product_id, category, region, color, size,
              evidence_count, demand_score, supply_score FROM sold_out_gaps
       UNION ALL
       SELECT type, 'regional_search_aggregate', query_key, '', category, region, color, '',
              evidence_count, demand_score, supply_score FROM regional_gaps
       UNION ALL
       SELECT type, 'variant_demand_aggregate', query_key, product_id, category, region, color, size,
              evidence_count, demand_score, supply_score FROM variant_gaps
       ORDER BY "demandScore" DESC, "evidenceCount" DESC
       LIMIT $1`,
      [safeLimit, safeSearchOpportunityMinimumAudience, safeSearchDemandMinimumAudience]
    );
    return (result.rows || []).map((row) => ({
      ...row,
      evidenceCount: Number(row.evidenceCount || 0),
      demandScore: Number(row.demandScore || 0),
      supplyScore: Number(row.supplyScore || 0),
      metadata: { evidenceSource: row.source || "aggregate", windowDays: 30 }
    }));
  }

  async function upsertCommerceOpportunities(opportunities = []) {
    const source = Array.isArray(opportunities) ? opportunities.slice(0, 500) : [];
    let upserted = 0;
    for (const opportunity of source) {
      const result = await query(
        `INSERT INTO commerce_opportunities (
           opportunity_id, type, source, query_key, product_id, category, region, color, size,
           demand_score, supply_score, evidence_count, status, expires_at, metadata, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, 'open', $13::timestamptz, $14::jsonb, $15::timestamptz, NOW())
         ON CONFLICT (opportunity_id) DO UPDATE SET
           demand_score = EXCLUDED.demand_score,
           supply_score = EXCLUDED.supply_score,
           evidence_count = EXCLUDED.evidence_count,
           expires_at = EXCLUDED.expires_at,
           metadata = commerce_opportunities.metadata || EXCLUDED.metadata,
           status = CASE WHEN commerce_opportunities.status = 'expired' THEN 'open' ELSE commerce_opportunities.status END,
           updated_at = NOW(), row_version = commerce_opportunities.row_version + 1
         RETURNING opportunity_id`,
        [
          opportunity.opportunityId, opportunity.type, opportunity.source || "commerce_intelligence",
          opportunity.queryKey || "", opportunity.productId || "", opportunity.category || "",
          opportunity.region || "", opportunity.color || "", opportunity.size || "",
          Number(opportunity.demandScore || 0), Number(opportunity.supplyScore || 0),
          Number(opportunity.evidenceCount || 0), opportunity.expiresAt,
          JSON.stringify(opportunity.metadata || {}), opportunity.createdAt || new Date().toISOString()
        ]
      );
      upserted += Number(result.rowCount || 0);
    }
    await query("UPDATE commerce_opportunities SET status = 'expired', updated_at = NOW(), row_version = row_version + 1 WHERE status IN ('open', 'responded') AND expires_at <= NOW()");
    return { received: source.length, upserted };
  }

  async function readSellerCommerceOpportunities(sellerId = "", limit = 20, exactOpportunityId = "") {
    return require('./commerce-opportunity-reader').readSellerCommerceOpportunities({query:exactOpportunityId?query:readQuery},sellerId,limit,exactOpportunityId);
  }

  async function recordSellerOpportunityDecision(input = {}) {
    const sellerId = String(input.sellerId || "").trim().slice(0, 80);
    const opportunityId = String(input.opportunityId || "").trim().slice(0, 100);
    const actionType = normalizeSupplyActionType(input.actionType);
    if (!sellerId || !opportunityId || !["ignore", "dismiss"].includes(actionType)) {
      return { recorded: false, code: "invalid_decision" };
    }
    return withTransaction(async (client) => {
      const opportunityResult = await client.query(
        `SELECT opportunity_id
         FROM commerce_opportunities
         WHERE opportunity_id = $1 AND status IN ('open', 'responded') AND expires_at > NOW()
         FOR UPDATE`,
        [opportunityId]
      );
      if (!opportunityResult.rows?.[0]) return { recorded: false, code: "opportunity_not_found" };

      const responseId = createSupplyResponseId(opportunityId, sellerId, actionType);
      const result = await client.query(
        `INSERT INTO supply_responses (
           response_id, opportunity_id, seller_id, action_type, product_id, variant_id,
           region, status, metadata, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, NULL, '', '', 'active', '{}'::jsonb, NOW(), NOW())
         ON CONFLICT (response_id) DO UPDATE SET
           status = 'active', updated_at = NOW(), row_version = supply_responses.row_version + 1
         RETURNING response_id AS "responseId"`,
        [responseId, opportunityId, sellerId, actionType]
      );
      return {
        recorded: true,
        opportunityId,
        actionType,
        responseId: result.rows?.[0]?.responseId || responseId
      };
    });
  }

  async function refreshRegionalSupplySnapshot(client, region, category) {
    const safeRegion = normalizeKey(region, 80);
    const safeCategory = normalizeKey(category, 100);
    if (!safeRegion || !safeCategory) return null;
    const result = await client.query(
      `INSERT INTO regional_supply_snapshots (
         region, category, product_count, active_seller_count,
         available_inventory_indicator, sold_out_count, metadata, updated_at
       )
       SELECT $1, $2, COUNT(DISTINCT p.id)::int, COUNT(DISTINCT p.uploaded_by)::int,
              COUNT(DISTINCT p.id) FILTER (WHERE p.availability = 'available')::int,
              COUNT(DISTINCT p.id) FILTER (WHERE p.availability = 'sold_out')::int,
              jsonb_build_object('source', 'attributed_supply'), NOW()
       FROM supply_responses sr
       LEFT JOIN products p ON p.id = sr.product_id
       WHERE sr.region = $1 AND p.category = $2 AND sr.status = 'active'
       ON CONFLICT (region, category) DO UPDATE SET
         product_count = EXCLUDED.product_count,
         active_seller_count = EXCLUDED.active_seller_count,
         available_inventory_indicator = EXCLUDED.available_inventory_indicator,
         sold_out_count = EXCLUDED.sold_out_count,
         metadata = EXCLUDED.metadata,
         updated_at = NOW()
       RETURNING region, category, product_count AS "productCount",
                 active_seller_count AS "activeSellerCount",
                 available_inventory_indicator AS "availableInventoryIndicator",
                 sold_out_count AS "soldOutCount", updated_at AS "updatedAt"`,
      [safeRegion, safeCategory]
    );
    return result.rows?.[0] || null;
  }

  async function recordSupplyResponse(input = {}) {
    const sellerId = String(input.sellerId || "").trim().slice(0, 80);
    const productId = String(input.productId || "").trim().slice(0, 100);
    const actionType = normalizeSupplyActionType(input.actionType);
    const explicitOpportunityId = String(input.opportunityId || "").trim().slice(0, 100);
    const variantId = String(input.variantId || "").trim().slice(0, 100);
    if (!sellerId || !productId || !actionType) return { linked: false, code: "invalid_response" };
    return withTransaction(async (client) => {
      const productResult = await client.query(
        `SELECT id, name, category, uploaded_by AS "uploadedBy", availability
         FROM products WHERE id = $1 AND uploaded_by = $2 FOR UPDATE`,
        [productId, sellerId]
      );
      const product = productResult.rows?.[0];
      if (!product) return { linked: false, code: "product_not_owned" };
      const productName = String(product.name || "").toLowerCase();
      const category = normalizeKey(product.category, 100);
      const opportunityResult = await client.query(
        `SELECT * FROM commerce_opportunities o
         WHERE o.status IN ('open', 'responded') AND o.expires_at > NOW()
           AND ($1 = '' OR o.opportunity_id = $1)
           AND (
             (o.product_id <> '' AND o.product_id = $2)
             OR (o.category = $3 AND (o.query_key = '' OR $4 LIKE '%' || replace(o.query_key, '-', '%') || '%'))
           )
         ORDER BY (o.product_id = $2) DESC, o.demand_score DESC, o.created_at DESC
         LIMIT 1 FOR UPDATE`,
        [explicitOpportunityId, productId, category, productName]
      );
      const opportunity = opportunityResult.rows?.[0];
      if (!opportunity) return { linked: false, code: "no_matching_opportunity" };
      const responseId = createSupplyResponseId(opportunity.opportunity_id, sellerId, actionType, productId, variantId);
      const responseResult = await client.query(
        `INSERT INTO supply_responses (
           response_id, opportunity_id, seller_id, action_type, product_id, variant_id,
           region, status, metadata, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'active', $8::jsonb, NOW(), NOW())
         ON CONFLICT (opportunity_id, seller_id, action_type, product_id, variant_id) DO UPDATE SET
           status = 'active', metadata = supply_responses.metadata || EXCLUDED.metadata,
           updated_at = NOW(), row_version = supply_responses.row_version + 1
         RETURNING response_id AS "responseId"`,
        [
          responseId, opportunity.opportunity_id, sellerId, actionType, productId, variantId,
          opportunity.region || normalizeKey(input.region, 80),
          JSON.stringify({ attributionMode: explicitOpportunityId ? "explicit" : "automatic", ...(input.metadata || {}) })
        ]
      );
      await client.query(
        "UPDATE commerce_opportunities SET status = 'responded', updated_at = NOW(), row_version = row_version + 1 WHERE opportunity_id = $1",
        [opportunity.opportunity_id]
      );
      const audienceResult = await client.query(
        `SELECT * FROM (
           SELECT DISTINCT ON(de.audience_type,de.audience_key)
             de.audience_type AS "audienceType",de.audience_key AS "audienceKey",'product_demand'::text AS "reasonCode",
             de.demand_id AS "sourceEventId",'PRODUCT_DEMAND'::text AS "sourceType"
           FROM demand_events de LEFT JOIN products dp ON dp.id=de.product_id
           WHERE de.audience_key<>'' AND de.created_at>=NOW()-INTERVAL '30 days'
             AND de.action IN ('notify_when_available','want_back') AND de.buyer_id<>de.seller_id
             AND (de.product_id=NULLIF($1,'') OR (NULLIF($2,'') IS NOT NULL AND dp.category=$2))
             AND (NULLIF($3,'') IS NULL OR de.region='' OR de.region=$3)
             AND (NULLIF($5,'') IS NULL OR de.color='' OR de.color=$5)
             AND (NULLIF($6,'') IS NULL OR de.size='' OR de.size=$6)
           ORDER BY de.audience_type,de.audience_key,de.created_at,de.demand_id
         ) product_requesters
         UNION ALL SELECT * FROM (
           SELECT DISTINCT ON(se.audience_type,se.audience_key)
             se.audience_type,se.audience_key,'search_gap'::text,se.event_id,'SEARCH_DEMAND'::text
           FROM search_demand_events se
           WHERE se.audience_key<>'' AND se.happened_at>=NOW()-INTERVAL '30 days'
             AND (se.zero_result IS TRUE OR se.result_count BETWEEN 1 AND 3)
             AND ((NULLIF($4,'') IS NOT NULL AND se.query_key=$4)
               OR (NULLIF($4,'') IS NULL AND NULLIF($2,'') IS NOT NULL AND se.detected_category=$2))
             AND (NULLIF($3,'') IS NULL OR COALESCE(NULLIF(se.region,''),se.location,'')=''
               OR COALESCE(NULLIF(se.region,''),se.location)=$3)
             AND (NULLIF($5,'') IS NULL OR se.detected_color='' OR se.detected_color=$5)
           ORDER BY se.audience_type,se.audience_key,se.happened_at,se.event_id
         ) search_requesters LIMIT 5000`,
        [opportunity.product_id || productId, opportunity.category || category, opportunity.region || "", opportunity.query_key || "",opportunity.color||'',opportunity.size||'']
      );
      let eligible = 0;
      for (const audience of audienceResult.rows || []) {
        const experiment = assignCommerceExperimentArm(audience.audienceType, audience.audienceKey, {
          experimentKey: COMMERCE_REDISCOVERY_EXPERIMENT_KEY,
          controlPercent: safeCommerceControlPercent
        });
        const eligibilityId = createEligibilityId(responseId, audience.audienceType, audience.audienceKey, audience.reasonCode);
        const eligibilityResult = await client.query(
          `INSERT INTO rediscovery_eligibility (
             eligibility_id, opportunity_id, supply_response_id, audience_type, audience_key,
             product_id, reason_code, region, status, eligible_at, expires_at, metadata,
             experiment_key, experiment_arm, assigned_at
           ) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, 'eligible', NOW(), $9, $12::jsonb, $10, $11, NOW())
           ON CONFLICT (supply_response_id, audience_type, audience_key, reason_code) DO NOTHING`,
          [eligibilityId, opportunity.opportunity_id, responseId, audience.audienceType, audience.audienceKey, productId, audience.reasonCode, opportunity.region || "", opportunity.expires_at, experiment.experimentKey, experiment.arm, JSON.stringify({schemaVersion:1,sourceType:audience.sourceType,sourceEventId:audience.sourceEventId})]
        );
        eligible += Number(eligibilityResult.rowCount || 0);
      }
      await refreshRegionalSupplySnapshot(client, opportunity.region || input.region, category);
      return {
        linked: true,
        opportunityId: opportunity.opportunity_id,
        responseId: responseResult.rows?.[0]?.responseId || responseId,
        eligibleAudienceCount: eligible
      };
    });
  }

  async function recordFeedExposure(input = {}) {
    const exposure = normalizeFeedExposure(input);
    if (!exposure) return { recorded: false, code: "invalid_exposure" };
    const result = await query(
      `INSERT INTO feed_exposures (
         exposure_id, audience_type, audience_key, product_id, seller_id, module_id,
         rank_position, ranking_source, reason_codes, opportunity_id, supply_response_id,
         shown_at, region, session_id, metadata
       ) SELECT $1, $2, $3, p.id, COALESCE(NULLIF($5, ''), p.uploaded_by), $6,
                $7, $8, $9::jsonb,
                COALESCE(NULLIF($10, ''), attributed.opportunity_id),
                COALESCE(NULLIF($11, ''), attributed.response_id),
                $12::timestamptz, $13, $14, $15::jsonb
         FROM products p
         LEFT JOIN LATERAL (
           SELECT sr.response_id, sr.opportunity_id FROM supply_responses sr
           WHERE sr.product_id = p.id AND sr.status = 'active'
           ORDER BY sr.created_at DESC, sr.response_id DESC LIMIT 1
         ) attributed ON TRUE
         WHERE p.id = $4
       ON CONFLICT (exposure_id) DO NOTHING
       RETURNING exposure_id AS "exposureId", opportunity_id AS "opportunityId",
                 supply_response_id AS "supplyResponseId"`,
      [
        exposure.exposureId, exposure.audienceType, exposure.audienceKey, exposure.productId,
        exposure.sellerId, exposure.moduleId, exposure.rankPosition, exposure.rankingSource,
        JSON.stringify(exposure.reasonCodes), exposure.opportunityId || null, exposure.supplyResponseId || null,
        exposure.shownAt, exposure.region, exposure.sessionId, JSON.stringify(exposure.metadata)
      ]
    );
    const row = result.rows?.[0];
    if (row?.supplyResponseId) {
      await query(
        `UPDATE rediscovery_eligibility SET status = 'exposed', exposed_at = COALESCE(exposed_at, $4::timestamptz)
         WHERE supply_response_id = $1 AND audience_type = $2 AND audience_key = $3 AND status = 'eligible'`,
        [row.supplyResponseId, exposure.audienceType, exposure.audienceKey, exposure.shownAt]
      );
    }
    return row ? { recorded: true, ...row } : { recorded: false, code: "duplicate_or_missing_product" };
  }

  async function attributeIntelligenceDecisionOutcomeWithClient(client, input = {}) {
    const userId = String(input.userId || "").trim().slice(0, 80);
    const productId = String(input.productId || "").trim().slice(0, 100);
    const rawOutcomeType = String(input.outcomeType || "").trim().toLowerCase();
    const outcomeType = rawOutcomeType === "ordered" ? "order_intent" : rawOutcomeType;
    const allowedOutcomes = new Set(["viewed_detail", "liked", "messaged", "order_intent", "delivered_order"]);
    const sourceEntityType = String(input.sourceEntityType || "commerce_event").trim().slice(0, 40);
    const sourceEntityKey = String(input.sourceEntityKey || "").trim().slice(0, 120);
    if (!userId || !productId || !sourceEntityKey || !allowedOutcomes.has(outcomeType)) {
      return { attributed: false, code: "invalid_decision_outcome" };
    }
    const occurredAt = toISOString(input.occurredAt) || new Date().toISOString();
    const candidate = await client.query(
      `SELECT d.decision_id AS "decisionId", ar.action_id AS "actionId"
       FROM intelligence_recommendations r
       JOIN intelligence_decisions d ON d.idempotency_key='recommendation:'||r.recommendation_id
       JOIN intelligence_action_results ar ON ar.decision_id=d.decision_id AND ar.status='EXECUTED'
       WHERE r.audience_type='person' AND r.audience_key=$1
         AND r.entity_type='product' AND r.entity_key=$2
         AND ar.completed_at <= $3::timestamptz
         AND ar.completed_at >= $3::timestamptz - INTERVAL '7 days'
       ORDER BY ar.completed_at DESC, ar.action_id DESC LIMIT 1`,
      [userId, productId, occurredAt]
    );
    const match = candidate.rows?.[0];
    if (!match) return { attributed: false, code: "no_recent_recommendation_action" };
    const outcomeId = stableId("decision_outcome", [match.actionId, outcomeType, sourceEntityType, sourceEntityKey]);
    const businessOutcome = outcomeType === "delivered_order";
    const result = await client.query(
      `INSERT INTO intelligence_decision_outcomes (
         outcome_id,decision_id,action_id,outcome_type,source_entity_type,source_entity_key,
         attribution_model,business_outcome,metadata,occurred_at
       ) VALUES ($1,$2,$3,$4,$5,$6,'last_touch_non_causal',$7,$8::jsonb,$9::timestamptz)
       ON CONFLICT (action_id,outcome_type,source_entity_type,source_entity_key) DO NOTHING
       RETURNING outcome_id AS "outcomeId"`,
      [outcomeId, match.decisionId, match.actionId, outcomeType, sourceEntityType, sourceEntityKey,
        businessOutcome, stringifyJson({ privacy: "aggregate-only", ...(input.metadata || {}) }, {}), occurredAt]
    );
    return result.rowCount
      ? { attributed: true, outcomeId, decisionId: match.decisionId, businessOutcome, attributionModel: "last_touch_non_causal" }
      : { attributed: false, code: "duplicate_decision_outcome", decisionId: match.decisionId };
  }

  async function attributeIntelligenceDecisionOutcome(input = {}) {
    return withTransaction(client => attributeIntelligenceDecisionOutcomeWithClient(client, input));
  }
  async function attributeFeedExposureOutcome(input = {}) {
    const outcomeType = normalizeExposureOutcome(input.outcomeType);
    const audienceType = input.audienceType === "user" ? "user" : "session";
    const audienceKey = String(input.audienceKey || "").trim().slice(0, 64);
    const productId = String(input.productId || "").trim().slice(0, 100);
    if (!outcomeType || !audienceKey || !productId) return { attributed: false, code: "invalid_outcome" };
    const referenceId = String(input.orderId || input.messageId || input.referenceId || "").trim().slice(0, 100);
    const recent = await query(
      `SELECT exposure_id AS "exposureId", supply_response_id AS "supplyResponseId"
       FROM feed_exposures
       WHERE audience_type = $1 AND audience_key = $2 AND product_id = $3
         AND shown_at >= NOW() - INTERVAL '7 days'
       ORDER BY shown_at DESC LIMIT 1`,
      [audienceType, audienceKey, productId]
    );
    const exposure = recent.rows?.[0];
    if (!exposure) return { attributed: false, code: "no_recent_exposure" };
    const dedupeKey = stableId("outcome", [exposure.exposureId, outcomeType, referenceId || "once"]);
    const outcomeId = stableId("out", [dedupeKey]);
    const result = await query(
      `INSERT INTO feed_exposure_outcomes (
         outcome_id, exposure_id, outcome_type, order_id, message_id, dedupe_key, metadata, occurred_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW())
       ON CONFLICT (dedupe_key) DO NOTHING RETURNING outcome_id AS "outcomeId"`,
      [outcomeId, exposure.exposureId, outcomeType, input.orderId || "", input.messageId || "", dedupeKey, JSON.stringify(input.metadata || {})]
    );
    if (result.rowCount && exposure.supplyResponseId) {
      await query(
        `UPDATE rediscovery_eligibility
         SET status = $4, engaged_at = COALESCE(engaged_at, NOW())
         WHERE supply_response_id = $1 AND audience_type = $2 AND audience_key = $3
           AND status IN ('eligible', 'exposed', 'engaged')`,
        [exposure.supplyResponseId, audienceType, audienceKey, outcomeType === "ordered" ? "converted" : "engaged"]
      );
    }
    return result.rowCount
      ? { attributed: true, outcomeId, exposureId: exposure.exposureId, supplyResponseId: exposure.supplyResponseId || "" }
      : { attributed: false, code: "duplicate_outcome", exposureId: exposure.exposureId };
  }

  async function readCommerceLoopMetrics(sellerId = "") {
    const safeSellerId = String(sellerId || "").trim().slice(0, 80);
    const result = await readQuery(
      `SELECT
         COUNT(DISTINCT o.opportunity_id)::int AS "opportunitiesCreated",
         COUNT(DISTINCT o.opportunity_id) FILTER (WHERE sr.response_id IS NOT NULL)::int AS "opportunitiesResponded",
         COUNT(DISTINCT sr.response_id)::int AS "supplyResponses",
         COUNT(DISTINCT sr.response_id) FILTER (WHERE sr.product_id IS NOT NULL)::int AS "supplyCreated",
         COUNT(DISTINCT sr.response_id) FILTER (WHERE sr.product_id IS NOT NULL AND fe.exposure_id IS NOT NULL)::int AS "supplyExposed",
         COUNT(DISTINCT fe.exposure_id)::int AS exposures,
         COUNT(DISTINCT feo.exposure_id) FILTER (WHERE feo.outcome_type = 'viewed_detail')::int AS "detailViews",
         COUNT(DISTINCT feo.exposure_id) FILTER (WHERE feo.outcome_type = 'messaged')::int AS messages,
         COUNT(DISTINCT feo.exposure_id) FILTER (WHERE feo.outcome_type = 'ordered')::int AS orders,
         COUNT(DISTINCT re.eligibility_id) FILTER (WHERE o.type = 'sold_out_restock')::int AS "eligibleRequesters",
         COUNT(DISTINCT re.eligibility_id) FILTER (WHERE o.type = 'sold_out_restock' AND re.status = 'converted')::int AS "requestersSatisfied",
         COUNT(DISTINCT o.opportunity_id) FILTER (
           WHERE o.type = 'regional_demand'
             AND rss.available_inventory_indicator::float8 > o.supply_score
         )::int AS "regionalGapsReduced"
       FROM commerce_opportunities o
       LEFT JOIN supply_responses sr ON sr.opportunity_id = o.opportunity_id AND sr.status = 'active'
         AND sr.action_type NOT IN ('ignore', 'dismiss')
         AND ($1 = '' OR sr.seller_id = $1)
       LEFT JOIN rediscovery_eligibility re ON re.supply_response_id = sr.response_id
       LEFT JOIN feed_exposures fe ON fe.supply_response_id = sr.response_id
       LEFT JOIN feed_exposure_outcomes feo ON feo.exposure_id = fe.exposure_id
       LEFT JOIN regional_supply_snapshots rss ON rss.region = o.region AND rss.category = o.category
       WHERE $1 = '' OR EXISTS (
         SELECT 1 FROM products seller_product
         WHERE seller_product.uploaded_by = $1
           AND (o.category = '' OR seller_product.category = o.category)
       )`,
      [safeSellerId]
    );
    const row = result.rows?.[0] || {};
    const metrics = Object.fromEntries(Object.entries(row).map(([key, value]) => [key, Number(value || 0)]));
    const rate = (numerator, denominator) => denominator > 0 ? Math.round((numerator / denominator) * 10000) / 10000 : 0;
    return {
      ...metrics,
      sellerResponseRate: rate(metrics.opportunitiesResponded, metrics.opportunitiesCreated),
      supplyCreatedRate: rate(metrics.supplyCreated, metrics.supplyResponses),
      buyerExposureRate: rate(metrics.supplyExposed, metrics.supplyCreated),
      detailViewRate: rate(metrics.detailViews, metrics.exposures),
      messageRate: rate(metrics.messages, metrics.exposures),
      orderRate: rate(metrics.orders, metrics.exposures),
      requesterSatisfiedRate: rate(metrics.requestersSatisfied, metrics.eligibleRequesters),
      privacy: "aggregate-only"
    };
  }

  async function readCommerceExperimentMetrics(sellerId = "", options = {}) {
    const safeSellerId = String(sellerId || "").trim().slice(0, 80);
    const experimentKey = String(options.experimentKey || COMMERCE_REDISCOVERY_EXPERIMENT_KEY).trim().slice(0, 100);
    const minimumSamplePerArm = Math.max(20, Math.min(Number(options.minimumSamplePerArm || 100) || 100, 100000));
    const result = await readQuery(
      `WITH audience_cohorts AS (
         SELECT re.experiment_arm AS arm, re.audience_type, re.audience_key,
                BOOL_OR(fe.exposure_id IS NOT NULL) AS exposed,
                BOOL_OR(feo.outcome_type = 'viewed_detail') AS viewed_detail,
                BOOL_OR(feo.outcome_type = 'messaged') AS messaged,
                BOOL_OR(co.outcome_type = 'created') AS ordered,
                BOOL_OR(co.outcome_type = 'paid') AS paid,
                BOOL_OR(co.outcome_type = 'delivered') AS delivered,
                BOOL_OR(co.outcome_type = 'cancelled') AS cancelled,
                BOOL_OR(co.outcome_type = 'refunded') AS refunded,
                BOOL_AND(re.assigned_at + INTERVAL '7 days' <= NOW()) AS matured
         FROM rediscovery_eligibility re
         LEFT JOIN supply_responses sr ON sr.response_id = re.supply_response_id
         LEFT JOIN feed_exposures fe ON fe.supply_response_id = re.supply_response_id
           AND fe.audience_type = re.audience_type AND fe.audience_key = re.audience_key
           AND fe.shown_at >= re.assigned_at AND fe.shown_at < re.assigned_at + INTERVAL '7 days'
         LEFT JOIN feed_exposure_outcomes feo ON feo.exposure_id = fe.exposure_id
           AND feo.occurred_at >= fe.shown_at AND feo.occurred_at < re.assigned_at + INTERVAL '7 days'
         LEFT JOIN commerce_order_outcomes co ON co.eligibility_id = re.eligibility_id
           AND co.experiment_key = re.experiment_key AND co.experiment_arm = re.experiment_arm
           AND co.audience_key = re.audience_key AND re.audience_type = 'user'
           AND co.product_id = re.product_id
           AND co.occurred_at >= co.assigned_at AND co.occurred_at < co.observation_ends_at
         WHERE re.experiment_key = $2
           AND re.audience_type = 'user' AND re.audience_key <> ''
           AND re.assigned_at >= (SELECT applied_at FROM schema_migrations
             WHERE migration_id = '2026091402_authoritative_commerce_outcomes')
           AND sr.action_type NOT IN ('ignore', 'dismiss')
           AND ($1 = '' OR sr.seller_id = $1)
         GROUP BY re.experiment_arm, re.audience_type, re.audience_key
       )
       SELECT arm,
              COUNT(*)::int AS "assignedAudience",
              COUNT(*) FILTER (WHERE exposed)::int AS "exposedAudience",
              COUNT(*) FILTER (WHERE viewed_detail)::int AS "detailViewAudience",
              COUNT(*) FILTER (WHERE messaged)::int AS "messagedAudience",
              COUNT(*) FILTER (WHERE ordered)::int AS "orderedAudience",
              COUNT(*) FILTER (WHERE paid)::int AS "paidAudience",
              COUNT(*) FILTER (WHERE delivered)::int AS "deliveredAudience",
              COUNT(*) FILTER (WHERE cancelled)::int AS "cancelledAudience",
              COUNT(*) FILTER (WHERE refunded)::int AS "refundedAudience",
              COUNT(*) FILTER (WHERE matured)::int AS "maturedAudience"
       FROM audience_cohorts GROUP BY arm ORDER BY arm`,
      [safeSellerId, experimentKey]
    );
    const rate = (numerator, denominator) => denominator > 0 ? Math.round((numerator / denominator) * 10000) / 10000 : 0;
    const normalizeArm = (arm) => {
      const row = (result.rows || []).find((item) => item.arm === arm) || {};
      const assignedAudience = Number(row.assignedAudience || 0);
      const exposedAudience = Number(row.exposedAudience || 0);
      const detailViewAudience = Number(row.detailViewAudience || 0);
      const messagedAudience = Number(row.messagedAudience || 0);
      const orderedAudience = Number(row.orderedAudience || 0);
      return {
        arm,
        assignedAudience,
        exposedAudience,
        detailViewAudience,
        messagedAudience,
        orderedAudience,
        paidAudience: Number(row.paidAudience || 0),
        deliveredAudience: Number(row.deliveredAudience || 0),
        cancelledAudience: Number(row.cancelledAudience || 0),
        refundedAudience: Number(row.refundedAudience || 0),
        maturedAudience: Number(row.maturedAudience || 0),
        exposureRate: rate(exposedAudience, assignedAudience),
        detailViewRate: rate(detailViewAudience, assignedAudience),
        messageRate: rate(messagedAudience, assignedAudience),
        orderRate: rate(orderedAudience, assignedAudience)
      };
    };
    const control = normalizeArm("control");
    const treatment = normalizeArm("treatment");
    const ready = control.maturedAudience >= minimumSamplePerArm
      && treatment.maturedAudience >= minimumSamplePerArm
      && control.maturedAudience === control.assignedAudience
      && treatment.maturedAudience === treatment.assignedAudience;
    const absoluteOrderLift = ready
      ? Math.round((treatment.orderRate - control.orderRate) * 10000) / 10000
      : null;
    const relativeOrderLift = ready && control.orderRate > 0
      ? Math.round(((treatment.orderRate - control.orderRate) / control.orderRate) * 10000) / 10000
      : null;
    return {
      experimentKey,
      measurementVersion: "authoritative-commerce-outcomes-v1",
      audienceCoverage: "authenticated_assignments_after_measurement_started",
      observationWindowDays: 7,
      orderOutcome: "created_not_paid",
      deliveryOutcome: "order_status_not_independent_delivery_verification",
      causalClaim: false,
      status: ready ? "ready" : "collecting",
      minimumSamplePerArm,
      arms: { control, treatment },
      absoluteOrderLift,
      relativeOrderLift,
      privacy: "aggregate-only"
    };
  }

  async function readCommerceOutcomeMetrics(sellerId = "") {
    const result = await readQuery(
      `WITH milestones AS (
         SELECT initial.order_id, initial.eligibility_id,
                BOOL_OR(outcome.outcome_type = 'paid') AS paid,
                BOOL_OR(outcome.outcome_type = 'delivered') AS delivered,
                BOOL_OR(outcome.outcome_type = 'cancelled') AS cancelled,
                BOOL_OR(outcome.outcome_type = 'refunded') AS refunded
         FROM commerce_order_outcomes initial
         LEFT JOIN commerce_order_outcomes outcome ON outcome.order_id = initial.order_id
         WHERE initial.outcome_type = 'created' AND initial.occurred_at >= NOW() - INTERVAL '30 days'
           AND ($1 = '' OR initial.seller_id = $1)
         GROUP BY initial.order_id, initial.eligibility_id
       )
       SELECT COUNT(*)::int AS "trackedOrders",
              COUNT(*) FILTER (WHERE eligibility_id IS NOT NULL)::int AS "experimentLinkedOrders",
              COUNT(*) FILTER (WHERE paid)::int AS "paidOrders",
              COUNT(*) FILTER (WHERE delivered)::int AS "deliveredOrders",
              COUNT(*) FILTER (WHERE cancelled)::int AS "cancelledOrders",
              COUNT(*) FILTER (WHERE refunded)::int AS "refundedOrders",
              COUNT(*) FILTER (WHERE paid AND NOT cancelled AND NOT refunded)::int AS "retainedPaidOrders"
       FROM milestones`,
      [String(sellerId || "").trim().slice(0, 80)]
    );
    const row = result.rows?.[0] || {};
    const counts = {};
    for (const key of ["trackedOrders", "experimentLinkedOrders", "paidOrders", "deliveredOrders", "cancelledOrders", "refundedOrders", "retainedPaidOrders"]) {
      counts[key] = Math.max(0, Number(row[key] || 0));
    }
    return { ...counts, version: "authoritative-commerce-outcomes-v1", windowDays: 30,
      coverage: "orders_created_after_capture_enabled", exposureRequired: false,
      deliveryOutcome: "order_status_not_independent_delivery_verification", privacy: "aggregate-only" };
  }

  async function readRegionalSupplySnapshots(limit = 50) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const result = await readQuery(
      `SELECT region, category, product_count AS "productCount",
              active_seller_count AS "activeSellerCount",
              available_inventory_indicator AS "availableInventoryIndicator",
              sold_out_count AS "soldOutCount", updated_at AS "updatedAt"
       FROM regional_supply_snapshots ORDER BY updated_at DESC, region, category LIMIT $1`,
      [safeLimit]
    );
    return (result.rows || []).map((row) => ({
      ...row,
      productCount: Number(row.productCount || 0),
      activeSellerCount: Number(row.activeSellerCount || 0),
      availableInventoryIndicator: Number(row.availableInventoryIndicator || 0),
      soldOutCount: Number(row.soldOutCount || 0),
      updatedAt: toISOString(row.updatedAt)
    }));
  }

  async function readRecentAuditLogs(limit = 50) {
    const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
    const result = await query(
      "SELECT entry FROM audit_logs ORDER BY time DESC LIMIT $1",
      [safeLimit]
    );
    return result.rows.map((row) => row.entry || {}).filter(Boolean);
  }

  async function pruneSuspiciousLoginAttempts(windowMs) {
    const safeWindowMs = Math.max(60 * 1000, Math.min(Number(windowMs || 15 * 60 * 1000) || 15 * 60 * 1000, 24 * 60 * 60 * 1000));
    await query(
      "DELETE FROM suspicious_login_attempts WHERE attempt_at < NOW() - ($1::text)::interval",
      [`${Math.ceil(safeWindowMs / 1000)} seconds`]
    );
  }

  async function readSuspiciousLoginAttempts(keyHash, options = {}) {
    const safeKeyHash = String(keyHash || "").slice(0, 120);
    if (!safeKeyHash) {
      return [];
    }
    const safeWindowMs = Math.max(60 * 1000, Math.min(Number(options.windowMs || 15 * 60 * 1000) || 15 * 60 * 1000, 24 * 60 * 60 * 1000));
    const result = await query(
      `SELECT attempt_at AS "attemptAt"
       FROM suspicious_login_attempts
       WHERE key_hash = $1 AND attempt_at >= NOW() - ($2::text)::interval
       ORDER BY attempt_at ASC`,
      [safeKeyHash, `${Math.ceil(safeWindowMs / 1000)} seconds`]
    );
    return result.rows.map((row) => toISOString(row.attemptAt)).filter(Boolean);
  }

  async function recordSuspiciousLoginAttempt(keyHash, options = {}) {
    const safeKeyHash = String(keyHash || "").slice(0, 120);
    if (!safeKeyHash) {
      return { attempts: 0 };
    }
    const scope = String(options.scope || "public").slice(0, 40) || "public";
    const safeWindowMs = Math.max(60 * 1000, Math.min(Number(options.windowMs || 15 * 60 * 1000) || 15 * 60 * 1000, 24 * 60 * 60 * 1000));
    await query(
      "INSERT INTO suspicious_login_attempts (key_hash, scope, attempt_at) VALUES ($1, $2, NOW())",
      [safeKeyHash, scope]
    );
    await pruneSuspiciousLoginAttempts(safeWindowMs);
    const attempts = await readSuspiciousLoginAttempts(safeKeyHash, { windowMs: safeWindowMs });
    return { attempts: attempts.length };
  }

  async function clearSuspiciousLoginAttempts(keyHash) {
    const safeKeyHash = String(keyHash || "").slice(0, 120);
    if (!safeKeyHash) {
      return { cleared: 0 };
    }
    const result = await query(
      "DELETE FROM suspicious_login_attempts WHERE key_hash = $1",
      [safeKeyHash]
    );
    return { cleared: Number(result.rowCount || 0) };
  }

  async function recordApiRateLimitHit(keyHash, options = {}) {
    const safeKeyHash = String(keyHash || "").slice(0, 120);
    if (!safeKeyHash) {
      return { count: 0, limited: false, retryAfterSeconds: 0 };
    }
    const safeLimit = Math.max(1, Math.min(Number(options.limit || 60) || 60, 100000));
    const safeWindowMs = Math.max(1000, Math.min(Number(options.windowMs || 60 * 1000) || 60 * 1000, 24 * 60 * 60 * 1000));
    const now = Number(options.now || Date.now()) || Date.now();
    const bucketId = Math.floor(now / safeWindowMs);
    const windowStartedAt = new Date(bucketId * safeWindowMs);
    const expiresAt = new Date(windowStartedAt.getTime() + safeWindowMs);
    const scope = String(options.scope || "").slice(0, 120);
    const result = await query(
      `INSERT INTO api_rate_limit_buckets (
         key_hash, bucket_id, scope, count, window_started_at, expires_at, updated_at
       )
       VALUES ($1, $2, $3, 1, $4, $5, NOW())
       ON CONFLICT (key_hash, bucket_id)
       DO UPDATE SET
         count = api_rate_limit_buckets.count + 1,
         scope = EXCLUDED.scope,
         expires_at = EXCLUDED.expires_at,
         updated_at = NOW()
       RETURNING count, expires_at AS "expiresAt"`,
      [safeKeyHash, bucketId, scope, windowStartedAt.toISOString(), expiresAt.toISOString()]
    );
    const count = Number(result.rows[0]?.count || 0);
    const retryAfterMs = count > safeLimit ? Math.max(1000, expiresAt.getTime() - now) : 0;
    return {
      count,
      limited: count > safeLimit,
      limit: safeLimit,
      remaining: Math.max(0, safeLimit - count),
      retryAfterSeconds: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 0,
      resetAt: expiresAt.toISOString()
    };
  }

  async function pruneApiRateLimitBuckets() {
    const result = await query(
      "DELETE FROM api_rate_limit_buckets WHERE expires_at < NOW() - INTERVAL '5 minutes'"
    );
    return { pruned: Number(result.rowCount || 0) };
  }

  async function createVideoUploadIntent(intent = {}) {
    const result = await query(
      `INSERT INTO video_upload_intents (
         provider_id, seller_id, upload_id, status, moderation_status, upload_expires_at,
         mime_type, source_size_bytes, upload_url, upload_protocol, max_duration_seconds,
         request_fingerprint, created_at, updated_at
       ) VALUES ($1, $2, $3, 'uploading', 'approved', $4, $5, $6, $7, $8, $9, $10, NOW(), NOW())
       ON CONFLICT DO NOTHING
       RETURNING provider_id AS "providerId", seller_id AS "sellerId", upload_id AS "uploadId",
         status, status AS "processingStatus", provider_id AS "mediaId", provider_id AS "storageKey",
         mime_type AS "mimeType", source_size_bytes::float8 AS "sourceSizeBytes",
         upload_url AS "uploadUrl", upload_protocol AS "uploadProtocol",
         max_duration_seconds AS "maxDurationSeconds", request_fingerprint AS "requestFingerprint",
         upload_expires_at AS "uploadExpiresAt", row_version AS "rowVersion"`,
      [intent.providerId, intent.sellerId, intent.uploadId, intent.uploadExpiresAt,
        String(intent.mimeType || "").trim().toLowerCase().slice(0, 120),
        Math.max(0, Math.trunc(Number(intent.sourceSizeBytes || 0) || 0)),
        String(intent.uploadUrl || "").trim().slice(0, 4096),
        ["basic", "tus"].includes(String(intent.uploadProtocol || "").trim().toLowerCase())
          ? String(intent.uploadProtocol).trim().toLowerCase() : "",
        Math.max(0, Math.trunc(Number(intent.maxDurationSeconds || 0) || 0)),
        String(intent.requestFingerprint || "").trim().slice(0, 64)]
    );
    return result.rows[0] || null;
  }
  async function readVideoUploadIntent(providerId, sellerId = "") {
    const params = [String(providerId || "")];
    const ownerClause = sellerId ? " AND seller_id = $2" : "";
    if (sellerId) params.push(String(sellerId));
    const result = await query(
      `SELECT provider_id AS "providerId", seller_id AS "sellerId", upload_id AS "uploadId",
         status, moderation_status AS "moderationStatus", moderation_note AS "moderationNote",
         moderated_at AS "moderatedAt", moderated_by AS "moderatedBy",
         safety_status AS "safetyStatus", safety_score::float8 AS "safetyScore",
         safety_labels AS "safetyLabels", safety_scores AS "safetyScores",
         safety_provider AS "safetyProvider", safety_model_version AS "safetyModelVersion",
         safety_checked_at AS "safetyCheckedAt",
         status AS "processingStatus", provider_id AS "mediaId", provider_id AS "storageKey",
         upload_expires_at AS "uploadExpiresAt", duration, width, height,
         CASE WHEN height > 0 THEN width::float8 / height::float8 ELSE 0::float8 END AS "aspectRatio",
         mime_type AS "mimeType", source_size_bytes::float8 AS "sourceSizeBytes",
         poster_url AS "posterUrl", hls_url AS "hlsUrl", dash_url AS "dashUrl",
         error_code AS "errorCode", error_message AS "errorMessage",
         created_at AS "createdAt", updated_at AS "updatedAt", row_version AS "rowVersion"
       FROM video_upload_intents
       WHERE provider_id = $1${ownerClause}
       LIMIT 1`,
      params
    );
    return result.rows[0] || null;
  }

  async function readVideoUploadIntentByUploadId(uploadId, sellerId) {
    const safeUploadId = String(uploadId || "").trim();
    const safeSellerId = String(sellerId || "").trim();
    if (!safeUploadId || !safeSellerId) return null;
    const result = await query(
      `SELECT provider_id AS "providerId", seller_id AS "sellerId", upload_id AS "uploadId",
         status, status AS "processingStatus", provider_id AS "mediaId", provider_id AS "storageKey",
         mime_type AS "mimeType", source_size_bytes::float8 AS "sourceSizeBytes",
         upload_url AS "uploadUrl", upload_protocol AS "uploadProtocol",
         max_duration_seconds AS "maxDurationSeconds", request_fingerprint AS "requestFingerprint",
         upload_expires_at AS "uploadExpiresAt", created_at AS "createdAt",
         updated_at AS "updatedAt", row_version AS "rowVersion"
       FROM video_upload_intents
       WHERE upload_id = $1 AND seller_id = $2
       LIMIT 1`,
      [safeUploadId, safeSellerId]
    );
    return result.rows[0] || null;
  }
  async function readPlayableVideo(providerId, options = {}) {
    const viewerUsername = String(options.viewerUsername || "").trim().slice(0, 40);
    const result = await query(
      `SELECT vui.provider_id AS "providerId", vui.seller_id AS "sellerId",
         vui.status, vui.moderation_status AS "moderationStatus",
         vui.safety_status AS "safetyStatus", vui.safety_score::float8 AS "safetyScore",
         vui.product_id AS "productId", vui.claimed_at AS "claimedAt",
         vui.poster_url AS "posterUrl", vui.hls_url AS "hlsUrl", vui.dash_url AS "dashUrl",
         p.status AS "productStatus",
         COALESCE((
           SELECT content_access.visibility
           FROM public_content_visibility content_access
           WHERE content_access.content_type = 'product' AND content_access.content_id = p.id
         ), 'public') AS "contentVisibility",
         EXISTS (
           SELECT 1 FROM user_follows playback_follow
           WHERE playback_follow.follower_username = $2
             AND playback_follow.followed_username = vui.seller_id
             AND playback_follow.status = 'active'
         ) AS "viewerFollowsOwner",
         EXISTS (
           SELECT 1 FROM user_blocks playback_block
           WHERE (playback_block.blocker_username = $2 AND playback_block.blocked_username = vui.seller_id)
              OR (playback_block.blocker_username = vui.seller_id AND playback_block.blocked_username = $2)
         ) AS "viewerBlocked"
       FROM video_upload_intents vui
       LEFT JOIN products p ON p.id = vui.product_id
       WHERE vui.provider_id = $1
       LIMIT 1`,
      [String(providerId || ""), viewerUsername]
    );
    return result.rows[0] || null;
  }
  async function listVideoModerationQueue(options = {}) {
    const requestedStatus = String(options.status || "pending");
    const status = ["pending", "approved", "rejected"].includes(requestedStatus) ? requestedStatus : "pending";
    const limit = Math.max(1, Math.min(Number(options.limit || 50) || 50, 100));
    const result = await query(
      `SELECT vui.provider_id AS "providerId", vui.seller_id AS "sellerId",
         vui.product_id AS "productId", vui.status, vui.moderation_status AS "moderationStatus",
         vui.moderation_note AS "moderationNote", vui.moderated_at AS "moderatedAt",
         vui.moderated_by AS "moderatedBy", vui.safety_status AS "safetyStatus",
         vui.safety_score::float8 AS "safetyScore", vui.safety_labels AS "safetyLabels",
         vui.safety_scores AS "safetyScores", vui.safety_provider AS "safetyProvider",
         vui.safety_model_version AS "safetyModelVersion", vui.safety_checked_at AS "safetyCheckedAt",
         vui.duration, vui.width, vui.height,
         vui.poster_url AS "posterUrl", vui.created_at AS "createdAt", vui.updated_at AS "updatedAt",
         p.name AS "productName", p.shop, p.category
       FROM video_upload_intents vui
       LEFT JOIN products p ON p.id = vui.product_id
       WHERE vui.status = 'ready' AND vui.product_id IS NOT NULL AND vui.moderation_status = $1
       ORDER BY vui.updated_at ASC, vui.provider_id ASC
       LIMIT $2`,
      [status, limit]
    );
    return result.rows || [];
  }

  async function moderateProductVideo(providerId, moderation = {}, notification = null) {
    const status = ["approved", "rejected"].includes(String(moderation.status || ""))
      ? String(moderation.status) : "";
    if (!status) return { updated: false, code: "invalid_status" };
    return withTransaction(async (client) => {
      const result = await client.query(
        `UPDATE video_upload_intents
         SET moderation_status = $2, moderation_note = $3, moderated_at = NOW(),
           moderated_by = $4, updated_at = NOW(), row_version = row_version + 1
         WHERE provider_id = $1 AND status = 'ready' AND product_id IS NOT NULL
         RETURNING product_id AS "productId", seller_id AS "sellerId", row_version AS "rowVersion"`,
        [String(providerId || ""), status, String(moderation.note || "").slice(0, 500), String(moderation.moderatedBy || "")]
      );
      const row = result.rows?.[0];
      if (!row) return { updated: false, code: "not_found" };
      await client.query(
        `UPDATE products
         SET media_items = COALESCE((
           SELECT jsonb_agg(
             CASE WHEN item->>'type' = 'video' AND item->>'providerId' = $1
               THEN jsonb_set(item, '{moderationStatus}', to_jsonb($2::text), true)
               ELSE item END
             ORDER BY ordinal
           )
           FROM jsonb_array_elements(media_items) WITH ORDINALITY AS entries(item, ordinal)
         ), '[]'::jsonb), updated_at = NOW(), row_version = row_version + 1
         WHERE id = $3`,
        [String(providerId || ""), status, row.productId]
      );
      await insertNotificationRow(client, notification ? { ...notification, userId: row.sellerId } : null);
      return { updated: true, code: "", productId: row.productId, sellerId: row.sellerId, rowVersion: Number(row.rowVersion || 0) };
    });
  }
  async function enqueueVideoSafetyJob(providerId, options = {}) {
    const maxAttempts = Math.max(1, Math.min(Number(options.maxAttempts || 6) || 6, 20));
    return withTransaction(async (client) => {
      const result = await client.query(
        `INSERT INTO video_safety_jobs (provider_id, idempotency_key, status, max_attempts, next_attempt_at)
         SELECT provider_id, 'video-safety:' || provider_id, 'pending', $2, NOW()
         FROM video_upload_intents
         WHERE provider_id = $1 AND status = 'ready'
         ON CONFLICT (provider_id) DO NOTHING
         RETURNING provider_id AS "providerId", idempotency_key AS "idempotencyKey"`,
        [String(providerId || ""), maxAttempts]
      );
      if (result.rowCount) {
        await client.query(
          `UPDATE video_upload_intents SET safety_status = 'pending', updated_at = NOW(), row_version = row_version + 1
           WHERE provider_id = $1 AND safety_status = 'not_configured'`,
          [String(providerId || "")]
        );
      }
      return result.rows[0] || null;
    });
  }

  async function claimVideoSafetyBatch(options = {}) {
    const limit = Math.max(1, Math.min(Number(options.limit || 20) || 20, 100));
    const workerId = String(options.workerId || "video-safety-worker").slice(0, 120);
    const leaseSeconds = Math.max(30, Math.min(Number(options.leaseSeconds || 600) || 600, 3600));
    const result = await withTransaction(async (client) => client.query(
      `WITH stale_dead AS (
         UPDATE video_safety_jobs
         SET status = 'dead', locked_by = '', locked_at = NULL,
           last_error = CASE WHEN last_error = '' THEN 'worker_lease_exhausted' ELSE last_error END,
           updated_at = NOW()
         WHERE status = 'processing' AND attempts >= max_attempts
           AND locked_at < NOW() - ($3::int * INTERVAL '1 second')
         RETURNING provider_id
       ), candidates AS (
         SELECT provider_id FROM video_safety_jobs
         WHERE attempts < max_attempts AND (
           (status IN ('pending', 'retry') AND next_attempt_at <= NOW())
           OR (status = 'processing' AND locked_at < NOW() - ($3::int * INTERVAL '1 second'))
         )
         ORDER BY next_attempt_at ASC, created_at ASC
         FOR UPDATE SKIP LOCKED LIMIT $1
       )
       UPDATE video_safety_jobs jobs
       SET status = 'processing', attempts = jobs.attempts + 1,
         locked_by = $2, locked_at = NOW(), updated_at = NOW()
       FROM candidates WHERE jobs.provider_id = candidates.provider_id
       RETURNING jobs.provider_id AS "providerId", jobs.idempotency_key AS "idempotencyKey",
         jobs.attempts, jobs.max_attempts AS "maxAttempts", jobs.locked_by AS "lockedBy"`,
      [limit, workerId, leaseSeconds]
    ));
    return result.rows || [];
  }

  async function completeVideoSafetyDelivery(providerId, outcome = {}) {
    const submitted = outcome.submitted === true;
    const attempts = Math.max(1, Number(outcome.attempts || 1) || 1);
    const retrySeconds = Math.min(3600, Math.max(30, 30 * (2 ** Math.min(attempts - 1, 7))));
    const workerId = String(outcome.workerId || "").slice(0, 120);
    const result = await query(
      `UPDATE video_safety_jobs SET
         status = CASE WHEN $3::boolean THEN 'submitted'
           WHEN attempts >= max_attempts THEN 'dead' ELSE 'retry' END,
         submitted_at = CASE WHEN $3::boolean THEN NOW() ELSE submitted_at END,
         next_attempt_at = CASE WHEN $3::boolean OR attempts >= max_attempts
           THEN next_attempt_at ELSE NOW() + ($4::int * INTERVAL '1 second') END,
         locked_by = '', locked_at = NULL, last_error = $5, updated_at = NOW()
       WHERE provider_id = $1 AND status = 'processing' AND locked_by = $2
       RETURNING provider_id AS "providerId", status, attempts`,
      [String(providerId || ""), workerId, submitted, retrySeconds, String(outcome.error || "").slice(0, 500)]
    );
    if (result.rows[0]) return result.rows[0];
    // The synchronous V3 callback can commit before the scan response arrives.
    // It may also commit when that response is lost. Never retry or report a
    // lost lease for a job whose durable result is already completed.
    const completed = await query(
      `SELECT jobs.provider_id AS "providerId", jobs.status, jobs.attempts
       FROM video_safety_jobs jobs
       JOIN video_upload_intents intent ON intent.provider_id = jobs.provider_id
       WHERE jobs.provider_id = $1 AND jobs.status = 'completed'
         AND intent.safety_result_id <> '' LIMIT 1`,
      [String(providerId || "")]
    );
    return completed.rows[0] || null;
  }

  async function retryDeadVideoSafetyJobs(options = {}) {
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit || 1) || 1), 100));
    const result = await query(
      `WITH candidates AS (
         SELECT provider_id
         FROM video_safety_jobs
         WHERE status = 'dead'
         ORDER BY updated_at ASC, provider_id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $1
       )
       UPDATE video_safety_jobs jobs
       SET status = 'retry', attempts = 0, next_attempt_at = NOW(),
         locked_by = '', locked_at = NULL,
         last_error = LEFT('ops_retry_after_configuration_fix; previous=' ||
           COALESCE(NULLIF(jobs.last_error, ''), 'none'), 500),
         updated_at = NOW()
       FROM candidates
       WHERE jobs.provider_id = candidates.provider_id AND jobs.status = 'dead'
       RETURNING jobs.provider_id AS "providerId"`,
      [limit]
    );
    return { retried: Number(result.rowCount || 0), requested: limit };
  }

  async function pruneStaleVideoWorkerHeartbeats(options = {}) {
    const olderThanSeconds = Math.max(60, Math.min(Math.trunc(Number(options.olderThanSeconds || 300) || 300), 86400));
    const limit = Math.max(1, Math.min(Math.trunc(Number(options.limit || 100) || 100), 1000));
    const result = await query(
      `WITH stale AS (
         SELECT worker_id
         FROM video_worker_heartbeats
         WHERE last_seen_at < NOW() - ($1::int * INTERVAL '1 second')
         ORDER BY last_seen_at ASC, worker_id ASC
         FOR UPDATE SKIP LOCKED
         LIMIT $2
       )
       DELETE FROM video_worker_heartbeats heartbeats
       USING stale
       WHERE heartbeats.worker_id = stale.worker_id
         AND heartbeats.last_seen_at < NOW() - ($1::int * INTERVAL '1 second')
       RETURNING heartbeats.worker_id AS "workerId"`,
      [olderThanSeconds, limit]
    );
    return { pruned: Number(result.rowCount || 0), olderThanSeconds, requested: limit };
  }

  async function applyVideoSafetyResult(result = {}) {
    const providerId = String(result.providerId || "");
    const resultId = String(result.resultId || "");
    if (!providerId || !resultId) return { updated: false, code: "invalid_result" };
    const verdict = ["safe", "review", "blocked", "error"].includes(String(result.verdict || ""))
      ? String(result.verdict) : "error";
    const moderationStatus = verdict === "blocked" ? "rejected" : "approved";
    try {
      return await withTransaction(async (client) => {
        const updated = await client.query(
          `UPDATE video_upload_intents SET safety_status = $2, safety_score = $3,
             safety_labels = $4::jsonb, safety_scores = $5::jsonb, safety_provider = $6,
             safety_model_version = $7, safety_result_id = $8, safety_checked_at = $9::timestamptz,
             moderation_status = $10,
             moderation_note = CASE WHEN $10 = 'rejected' THEN 'Automated safety policy blocked this video.' ELSE moderation_note END,
             moderated_at = CASE WHEN $10 IN ('approved', 'rejected') THEN NOW() ELSE moderated_at END,
             moderated_by = CASE WHEN $10 IN ('approved', 'rejected') THEN 'video-safety' ELSE moderated_by END,
             updated_at = NOW(), row_version = row_version + 1
           WHERE provider_id = $1 AND safety_result_id = ''
           RETURNING provider_id AS "providerId", product_id AS "productId", seller_id AS "sellerId",
             moderation_status AS "moderationStatus"`,
          [providerId, verdict, Number(result.riskScore || 0), stringifyJson(result.labels, []),
            stringifyJson(result.scores, {}), result.provider || "", result.modelVersion || "",
            resultId, result.checkedAt || new Date().toISOString(), moderationStatus]
        );
        const row = updated.rows[0];
        if (!row) {
          const existing = await client.query(
            `SELECT safety_result_id AS "resultId" FROM video_upload_intents
             WHERE provider_id = $1 LIMIT 1`,
            [providerId]
          );
          const currentResultId = String(existing.rows?.[0]?.resultId || "");
          if (currentResultId && currentResultId === resultId) {
            return { updated: false, duplicate: true, code: "duplicate" };
          }
          return {
            updated: false,
            duplicate: false,
            code: currentResultId ? "result_conflict" : "not_found"
          };
        }
        if (row.productId) {
          await client.query(
            `UPDATE products
             SET media_items = COALESCE((
               SELECT jsonb_agg(
                 CASE WHEN item->>'type' = 'video' AND item->>'providerId' = $1
                   THEN jsonb_set(item, '{moderationStatus}', to_jsonb($2::text), true)
                   ELSE item END
                 ORDER BY ordinal
               )
               FROM jsonb_array_elements(media_items) WITH ORDINALITY AS entries(item, ordinal)
             ), '[]'::jsonb), updated_at = NOW(), row_version = row_version + 1
             WHERE id = $3`,
            [providerId, moderationStatus, row.productId]
          );
        }
        await client.query(
          `UPDATE video_safety_jobs SET status = 'completed', completed_at = NOW(),
             locked_by = '', locked_at = NULL, updated_at = NOW() WHERE provider_id = $1`,
          [providerId]
        );
        return { updated: true, duplicate: false, code: "", ...row };
      });
    } catch (error) {
      if (String(error?.code || "") === "23505") {
        return { updated: false, duplicate: false, code: "result_conflict" };
      }
      throw error;
    }
  }
  async function readVideoPipelineHealth(options = {}) {
    const processingAgeSeconds = Math.max(60, Math.min(Number(options.processingAgeSeconds || 900) || 900, 86400));
    const workerHeartbeatAgeSeconds = Math.max(15, Math.min(Number(options.workerHeartbeatAgeSeconds || 60) || 60, 600));
    const result = await query(
      `SELECT
         COUNT(*)::int AS total,
         COUNT(*) FILTER (WHERE status = 'uploading')::int AS uploading,
         COUNT(*) FILTER (WHERE status = 'processing')::int AS processing,
         COUNT(*) FILTER (WHERE status = 'ready')::int AS ready,
         COUNT(*) FILTER (WHERE status = 'ready' AND COALESCE(poster_url, '') = '')::int AS "readyWithoutPoster",
         COUNT(*) FILTER (WHERE status = 'cleanup_pending')::int AS "cleanupPending",
         COUNT(*) FILTER (WHERE status = 'cleanup_dead')::int AS "cleanupDead",
         COUNT(*) FILTER (
           WHERE status = 'cleanup_pending' AND (
             cleanup_locked_at IS NULL OR cleanup_locked_at < NOW() - ($2::int * INTERVAL '1 second')
           )
         )::int AS "cleanupStalled",
         COUNT(*) FILTER (WHERE status = 'failed')::int AS failed,
         COUNT(*) FILTER (
           WHERE status IN ('failed', 'cleanup_failed', 'cleanup_dead') AND updated_at >= NOW() - INTERVAL '24 hours'
         )::int AS "failedRecent",
         COUNT(*) FILTER (WHERE status = 'cleanup_failed')::int AS "cleanupFailed",
         COUNT(*) FILTER (WHERE status = 'ready' AND product_id IS NULL)::int AS "readyUnclaimed",
         COUNT(*) FILTER (
           WHERE status IN ('uploading', 'processing', 'cleanup_pending')
             AND updated_at < NOW() - ($1::int * INTERVAL '1 second')
         )::int AS stalled,
         COALESCE(EXTRACT(EPOCH FROM (NOW() - (MIN(updated_at) FILTER (
           WHERE status IN ('uploading', 'processing', 'cleanup_pending')
         )))), 0)::float8 AS "oldestPendingAgeSeconds",
         COALESCE(AVG(EXTRACT(EPOCH FROM (updated_at - created_at))) FILTER (
           WHERE status = 'ready'
         ), 0)::float8 AS "averageReadyLatencySeconds",
         COALESCE(MAX(updated_at), TO_TIMESTAMP(0)) AS "lastChangedAt",
         COALESCE((SELECT jsonb_build_object(
           'pending', COUNT(*) FILTER (WHERE status = 'pending'),
           'processing', COUNT(*) FILTER (WHERE status = 'processing'),
           'retry', COUNT(*) FILTER (WHERE status = 'retry'),
           'submitted', COUNT(*) FILTER (WHERE status = 'submitted'),
           'completed', COUNT(*) FILTER (WHERE status = 'completed'),
           'dead', COUNT(*) FILTER (WHERE status = 'dead'),
           'stalled', COUNT(*) FILTER (
             WHERE status = 'processing' AND locked_at < NOW() - ($1::int * INTERVAL '1 second')
           ),
           'oldestPendingAgeSeconds', COALESCE(EXTRACT(EPOCH FROM (NOW() - (MIN(created_at) FILTER (
             WHERE status IN ('pending', 'retry', 'processing')
           )))), 0),
           'latestFailure', COALESCE((ARRAY_AGG(NULLIF(last_error, '') ORDER BY updated_at DESC)
             FILTER (WHERE status IN ('retry', 'dead') AND COALESCE(last_error, '') <> ''))[1], '')
         ) FROM video_safety_jobs), '{}'::jsonb) AS "safetyQueue",
         COALESCE((SELECT jsonb_build_object(
           'active', COUNT(*) FILTER (
             WHERE last_seen_at >= NOW() - ($2::int * INTERVAL '1 second')
           ),
           'safetyConfigured', COUNT(*) FILTER (
             WHERE last_seen_at >= NOW() - ($2::int * INTERVAL '1 second')
               AND metrics->>'safetyConfigured' = 'true'
           ),
           'cleanupConfigured', COUNT(*) FILTER (
             WHERE last_seen_at >= NOW() - ($2::int * INTERVAL '1 second')
               AND metrics->>'cleanupConfigured' = 'true'
           ),
           'stale', COUNT(*) FILTER (
             WHERE last_seen_at < NOW() - ($2::int * INTERVAL '1 second')
           ),
           'lastSeenAt', MAX(last_seen_at)
         ) FROM video_worker_heartbeats), '{}'::jsonb) AS "workerFleet",
         COALESCE((SELECT jsonb_build_object(
           'windowHours', 24,
           'impressions', COUNT(*) FILTER (WHERE event_type = 'video_impression'),
           'plays', COUNT(*) FILTER (WHERE event_type = 'video_play'),
           'pauses', COUNT(*) FILTER (WHERE event_type = 'video_pause'),
           'resumes', COUNT(*) FILTER (WHERE event_type = 'video_resume'),
           'replays', COUNT(*) FILTER (WHERE event_type = 'video_replay'),
           'mutes', COUNT(*) FILTER (WHERE event_type = 'video_mute'),
           'unmutes', COUNT(*) FILTER (WHERE event_type = 'video_unmute'),
           'completions', COUNT(*) FILTER (WHERE event_type = 'video_complete'),
           'errors', COUNT(*) FILTER (WHERE event_type = 'video_error'),
           'summaries', COUNT(*) FILTER (WHERE event_type = 'video_watch_summary'),
           'commerceActions', COUNT(*) FILTER (WHERE event_type IN (
             'video_product_click', 'video_message_seller', 'video_buy_click', 'video_purchase_conversion', 'video_share', 'video_save'
           )),
           'averageStartLatencyMs', COALESCE(AVG(
             CASE WHEN event_type = 'video_play'
               AND COALESCE(metadata->>'latencyms', '') ~ '^[0-9]+([.][0-9]+)?$'
               THEN (metadata->>'latencyms')::float8 END
           ), 0),
           'p95StartLatencyMs', COALESCE(PERCENTILE_CONT(0.95) WITHIN GROUP (
             ORDER BY (metadata->>'latencyms')::float8
           ) FILTER (WHERE event_type = 'video_play'
             AND COALESCE(metadata->>'latencyms', '') ~ '^[0-9]+([.][0-9]+)?$'), 0),
           'tokenCacheHits', COUNT(*) FILTER (WHERE event_type = 'video_play' AND metadata->>'tokencached' = 'true'),
           'prewarmedPlays', COUNT(*) FILTER (WHERE event_type = 'video_play' AND metadata->>'prewarmed' = 'true'),
           'bigPipePrefetchedPlays', COUNT(*) FILTER (WHERE event_type = 'video_play' AND metadata->>'bigpipeprefetched' = 'true'),
           'averageBufferRatio', COALESCE(AVG(
             CASE WHEN event_type = 'video_watch_summary'
               AND COALESCE(metadata->>'bufferratio', '') ~ '^[0-9]+([.][0-9]+)?$'
               THEN (metadata->>'bufferratio')::float8 END
           ), 0),
           'averageWatchMs', COALESCE(AVG(
             CASE WHEN event_type = 'video_watch_summary'
               AND COALESCE(metadata->>'watchedms', '') ~ '^[0-9]+([.][0-9]+)?$'
               THEN (metadata->>'watchedms')::float8 END
           ), 0)
         )
         FROM intelligence_events
         WHERE happened_at >= NOW() - INTERVAL '24 hours'
           AND event_type IN (
             'video_impression', 'video_play', 'video_pause', 'video_resume', 'video_replay',
             'video_complete', 'video_mute', 'video_unmute', 'video_error',
             'video_watch_summary', 'video_product_click', 'video_message_seller',
             'video_buy_click', 'video_purchase_conversion', 'video_share', 'video_save'
           )), '{}'::jsonb) AS playback
       FROM video_upload_intents`,
      [processingAgeSeconds, workerHeartbeatAgeSeconds]
    );
    const row = result.rows[0] || {};
    const safetyQueue = row.safetyQueue && typeof row.safetyQueue === "object" ? row.safetyQueue : {};
    const playback = row.playback && typeof row.playback === "object" ? row.playback : {};
    const workerFleet = row.workerFleet && typeof row.workerFleet === "object" ? row.workerFleet : {};
    const playbackPlays = Math.max(0, Number(playback.plays || 0));
    const playbackErrors = Math.max(0, Number(playback.errors || 0));
    const playbackCompletions = Math.max(0, Number(playback.completions || 0));
    const playbackAttempts = playbackPlays + playbackErrors;
    const uploading = Math.max(0, Number(row.uploading || 0));
    const processing = Math.max(0, Number(row.processing || 0));
    const cleanupPending = Math.max(0, Number(row.cleanupPending || 0));
    const cleanupFailed = Math.max(0, Number(row.cleanupFailed || 0));
    const safetyPending = Math.max(0, Number(safetyQueue.pending || 0));
    const safetyProcessing = Math.max(0, Number(safetyQueue.processing || 0));
    const safetyRetry = Math.max(0, Number(safetyQueue.retry || 0));
    const latestSafetyFailure = String(safetyQueue.latestFailure || "").toLowerCase();
    const knownSafetyFailureCodes = [
      "stream_signing_key_invalid", "stream_customer_code_missing", "stream_invalid_provider_response",
      "stream_not_configured", "stream_download_pending", "stream_download_timeout",
      "stream_provider_auth_rejected", "stream_video_not_found",
      "stream_provider_rate_limited", "stream_provider_unavailable", "stream_provider_request_rejected",
      "adapter_timeout", "adapter_signature_rejected", "adapter_payload_rejected", "adapter_rate_limited",
      "adapter_provider_unavailable", "adapter_network_error", "hive_provider_auth_rejected",
      "hive_provider_rate_limited", "hive_provider_unavailable", "hive_provider_request_rejected",
      "video_safety_delivery_failed"
    ];
    const safetyLastFailureCode = knownSafetyFailureCodes.find((code) => latestSafetyFailure.includes(code))
      || (latestSafetyFailure.includes("cloudflare stream") ? "stream_provider_request_rejected" : "");
    const ready = Math.max(0, Number(row.ready || 0));
    const failed = Math.max(0, Number(row.failed || 0));
    const readyWithoutPoster = Math.max(0, Number(row.readyWithoutPoster || 0));
    const terminalTranscodes = ready + failed;
    const playbackErrorRate = playbackAttempts > 0
      ? Math.round(Math.min(1, playbackErrors / playbackAttempts) * 10000) / 10000
      : 0;
    const playbackCompletionRate = playbackPlays > 0
      ? Math.round(Math.min(1, playbackCompletions / playbackPlays) * 10000) / 10000
      : 0;
    return {
      total: Number(row.total || 0),
      uploading,
      processing,
      processingQueueDepth: uploading + processing,
      ready,
      readyWithoutPoster,
      cleanupPending,
      cleanupQueueDepth: cleanupPending + cleanupFailed,
      cleanupDead: Number(row.cleanupDead || 0),
      cleanupStalled: Number(row.cleanupStalled || 0),
      failed,
      failedRecent: Number(row.failedRecent || 0),
      cleanupFailed,
      readyUnclaimed: Number(row.readyUnclaimed || 0),
      stalled: Number(row.stalled || 0),
      oldestPendingAgeSeconds: Math.max(0, Number(row.oldestPendingAgeSeconds || 0)),
      averageReadyLatencySeconds: Math.max(0, Number(row.averageReadyLatencySeconds || 0)),
      transcodeFailureRate: terminalTranscodes > 0
        ? Math.round(Math.min(1, failed / terminalTranscodes) * 10000) / 10000
        : 0,
      posterFailureRate: ready > 0
        ? Math.round(Math.min(1, readyWithoutPoster / ready) * 10000) / 10000
        : 0,
      lastChangedAt: row.lastChangedAt || null,
      safetyPending,
      safetyProcessing,
      safetyRetry,
      safetyQueueDepth: safetyPending + safetyProcessing + safetyRetry,
      safetySubmitted: Number(safetyQueue.submitted || 0),
      safetyCompleted: Number(safetyQueue.completed || 0),
      safetyDead: Number(safetyQueue.dead || 0),
      safetyStalled: Number(safetyQueue.stalled || 0),
      safetyLastFailureCode,
      oldestSafetyPendingAgeSeconds: Math.max(0, Number(safetyQueue.oldestPendingAgeSeconds || 0)),
      activeVideoWorkers: Math.max(0, Number(workerFleet.active || 0)),
      activeVideoSafetyWorkers: Math.max(0, Number(workerFleet.safetyConfigured || 0)),
      activeVideoCleanupWorkers: Math.max(0, Number(workerFleet.cleanupConfigured || 0)),
      staleVideoWorkers: Math.max(0, Number(workerFleet.stale || 0)),
      lastVideoWorkerHeartbeatAt: workerFleet.lastSeenAt || null,
      playbackWindowHours: Math.max(1, Number(playback.windowHours || 24)),
      playbackImpressions: Math.max(0, Number(playback.impressions || 0)),
      playbackPlays,
      playbackPauses: Math.max(0, Number(playback.pauses || 0)),
      playbackResumes: Math.max(0, Number(playback.resumes || 0)),
      playbackReplays: Math.max(0, Number(playback.replays || 0)),
      playbackMutes: Math.max(0, Number(playback.mutes || 0)),
      playbackUnmutes: Math.max(0, Number(playback.unmutes || 0)),
      playbackCompletions,
      playbackErrors,
      playbackSummaries: Math.max(0, Number(playback.summaries || 0)),
      playbackCommerceActions: Math.max(0, Number(playback.commerceActions || 0)),
      playbackErrorRate,
      playbackCompletionRate,
      averagePlaybackStartLatencyMs: Math.max(0, Number(playback.averageStartLatencyMs || 0)),
      p95PlaybackStartLatencyMs: Math.max(0, Number(playback.p95StartLatencyMs || 0)),
      playbackTokenCacheHitRate: playbackPlays > 0
        ? Math.round(Math.min(1, Number(playback.tokenCacheHits || 0) / playbackPlays) * 10000) / 10000
        : 0,
      playbackPrewarmHitRate: playbackPlays > 0
        ? Math.round(Math.min(1, Number(playback.prewarmedPlays || 0) / playbackPlays) * 10000) / 10000
        : 0,
      playbackBigPipePrefetchHitRate: playbackPlays > 0
        ? Math.round(Math.min(1, Number(playback.bigPipePrefetchedPlays || 0) / playbackPlays) * 10000) / 10000
        : 0,
      averagePlaybackBufferRatio: Math.max(0, Math.min(1, Number(playback.averageBufferRatio || 0))),
      averagePlaybackWatchMs: Math.max(0, Number(playback.averageWatchMs || 0))
    };
  }
  async function claimVideoCleanupBatch(options = {}) {
    const limit = Math.max(1, Math.min(Number(options.limit || 25) || 25, 100));
    const failedRetentionDays = Math.max(1, Math.min(Number(options.failedRetentionDays || 7) || 7, 365));
    const retryAfterSeconds = Math.max(30, Math.min(Number(options.retryAfterSeconds || 3600) || 3600, 86400));
    const leaseSeconds = Math.max(30, Math.min(Number(options.leaseSeconds || 600) || 600, 3600));
    const maxAttempts = Math.max(1, Math.min(Number(options.maxAttempts || 8) || 8, 20));
    const workerId = String(options.workerId || "video-cleanup-worker").slice(0, 120);
    return withTransaction(async (client) => {
      const result = await client.query(
        `WITH stale_dead AS (
           UPDATE video_upload_intents
           SET status = 'cleanup_dead', cleanup_locked_by = '', cleanup_locked_at = NULL,
             error_code = 'provider_cleanup_exhausted', updated_at = NOW(), row_version = row_version + 1
           WHERE product_id IS NULL AND status = 'cleanup_pending'
             AND cleanup_attempts >= cleanup_max_attempts
             AND (cleanup_locked_at IS NULL OR cleanup_locked_at < NOW() - ($5::int * INTERVAL '1 second'))
           RETURNING provider_id
         ), candidates AS (
           SELECT provider_id
           FROM video_upload_intents
           WHERE product_id IS NULL AND cleanup_attempts < cleanup_max_attempts
             AND (
               (status IN ('uploading', 'processing') AND upload_expires_at < NOW())
               OR (status = 'failed' AND updated_at < NOW() - ($1::int * INTERVAL '1 day'))
               OR (status = 'cleanup_failed' AND updated_at < NOW() - ($2::int * INTERVAL '1 second'))
               OR (status = 'cleanup_pending' AND (
                 cleanup_locked_at IS NULL OR cleanup_locked_at < NOW() - ($5::int * INTERVAL '1 second')
               ))
             )
           ORDER BY updated_at ASC, provider_id ASC
           LIMIT $3
           FOR UPDATE SKIP LOCKED
         )
         UPDATE video_upload_intents vui
         SET status = 'cleanup_pending',
           cleanup_max_attempts = CASE WHEN cleanup_attempts = 0 THEN $6 ELSE cleanup_max_attempts END,
           cleanup_attempts = cleanup_attempts + 1,
           cleanup_locked_by = $4, cleanup_locked_at = NOW(),
           updated_at = NOW(), row_version = row_version + 1
         FROM candidates
         WHERE vui.provider_id = candidates.provider_id
           AND vui.product_id IS NULL
         RETURNING vui.provider_id AS "providerId", vui.status,
           vui.cleanup_attempts AS attempts, vui.cleanup_max_attempts AS "maxAttempts",
           vui.cleanup_locked_by AS "lockedBy", vui.updated_at AS "updatedAt",
           vui.row_version AS "rowVersion"`,
        [failedRetentionDays, retryAfterSeconds, limit, workerId, leaseSeconds, maxAttempts]
      );
      return result.rows || [];
    });
  }

  async function completeVideoCleanup(providerId, outcome = {}) {
    const safeProviderId = String(providerId || "");
    const workerId = String(outcome.workerId || "").slice(0, 120);
    if (outcome.deleted === true) {
      const result = await query(
        `DELETE FROM video_upload_intents
         WHERE provider_id = $1 AND status = 'cleanup_pending'
           AND product_id IS NULL AND cleanup_locked_by = $2`,
        [safeProviderId, workerId]
      );
      return { deleted: Number(result.rowCount || 0) > 0, retryScheduled: false, dead: false };
    }
    const result = await query(
      `UPDATE video_upload_intents
       SET status = CASE WHEN cleanup_attempts >= cleanup_max_attempts
           THEN 'cleanup_dead' ELSE 'cleanup_failed' END,
         error_code = CASE WHEN cleanup_attempts >= cleanup_max_attempts
           THEN 'provider_cleanup_exhausted' ELSE 'provider_cleanup_failed' END,
         error_message = $3, cleanup_locked_by = '', cleanup_locked_at = NULL,
         updated_at = NOW(), row_version = row_version + 1
       WHERE provider_id = $1 AND status = 'cleanup_pending'
         AND product_id IS NULL AND cleanup_locked_by = $2
       RETURNING status`,
      [safeProviderId, workerId, String(outcome.error || "Video provider cleanup failed.").slice(0, 500)]
    );
    const status = String(result.rows?.[0]?.status || "");
    return {
      deleted: false,
      retryScheduled: status === "cleanup_failed",
      dead: status === "cleanup_dead"
    };
  }

  async function heartbeatVideoWorker(workerId, metrics = {}) {
    const safeWorkerId = String(workerId || "").trim().slice(0, 120);
    if (!safeWorkerId) throw new TypeError("A video worker ID is required.");
    const status = String(metrics.status || "idle").trim().toLowerCase().slice(0, 24);
    const safeMetrics = { ...metrics };
    delete safeMetrics.status;
    const result = await query(
      `INSERT INTO video_worker_heartbeats (worker_id, status, metrics, started_at, last_seen_at)
       VALUES ($1, $2, $3::jsonb, NOW(), NOW())
       ON CONFLICT (worker_id) DO UPDATE SET
         status = EXCLUDED.status, metrics = EXCLUDED.metrics, last_seen_at = NOW()
       RETURNING worker_id AS "workerId", status, started_at AS "startedAt",
         last_seen_at AS "lastSeenAt"`,
      [safeWorkerId, status || "idle", stringifyJson(safeMetrics, {})]
    );
    return result.rows[0] || null;
  }

  async function removeVideoWorkerHeartbeat(workerId) {
    const result = await query(
      "DELETE FROM video_worker_heartbeats WHERE worker_id = $1",
      [String(workerId || "").trim().slice(0, 120)]
    );
    return { removed: Number(result.rowCount || 0) > 0 };
  }
  async function applyVideoUploadWebhook(video = {}) {
    const providerId = String(video.providerId || "");
    const incomingStatus = ["processing", "ready", "failed"].includes(String(video.status || ""))
      ? String(video.status) : "processing";
    const params = [
      providerId, incomingStatus, Number(video.duration || 0), Number(video.width || 0),
      Number(video.height || 0), video.posterUrl || "", video.hlsUrl || "", video.dashUrl || "",
      String(video.mimeType || "").trim().toLowerCase().slice(0, 120),
      video.errorCode || "", video.errorMessage || "", stringifyJson(video.providerPayload, {})
    ];
    const updated = await query(
      `UPDATE video_upload_intents
       SET status = $2,
         upload_url = CASE WHEN $2 IN ('ready', 'failed') THEN '' ELSE upload_url END,
         duration = CASE WHEN $3::float8 > 0 THEN $3::float8 ELSE duration END,
         width = CASE WHEN $4::int > 0 THEN $4::int ELSE width END,
         height = CASE WHEN $5::int > 0 THEN $5::int ELSE height END,
         poster_url = COALESCE(NULLIF($6, ''), poster_url),
         hls_url = COALESCE(NULLIF($7, ''), hls_url),
         dash_url = COALESCE(NULLIF($8, ''), dash_url),
         mime_type = COALESCE(NULLIF($9, ''), mime_type),
         error_code = CASE WHEN $2 = 'ready' THEN '' ELSE COALESCE(NULLIF($10, ''), error_code) END,
         error_message = CASE WHEN $2 = 'ready' THEN '' ELSE COALESCE(NULLIF($11, ''), error_message) END,
         provider_payload = provider_payload || $12::jsonb,
         updated_at = NOW(), row_version = row_version + 1
       WHERE provider_id = $1
         AND (
           (status IN ('uploading', 'processing') AND $2 IN ('processing', 'ready', 'failed'))
           OR (status = 'ready' AND $2 = 'ready')
           OR (status = 'failed' AND $2 = 'failed')
         )
         AND (
           status IS DISTINCT FROM $2
           OR ($3::float8 > 0 AND duration IS DISTINCT FROM $3::float8)
           OR ($4::int > 0 AND width IS DISTINCT FROM $4::int)
           OR ($5::int > 0 AND height IS DISTINCT FROM $5::int)
           OR (NULLIF($6, '') IS NOT NULL AND poster_url IS DISTINCT FROM $6)
           OR (NULLIF($7, '') IS NOT NULL AND hls_url IS DISTINCT FROM $7)
           OR (NULLIF($8, '') IS NOT NULL AND dash_url IS DISTINCT FROM $8)
           OR (NULLIF($9, '') IS NOT NULL AND mime_type IS DISTINCT FROM $9)
           OR ($2 <> 'ready' AND NULLIF($10, '') IS NOT NULL AND error_code IS DISTINCT FROM $10)
           OR ($2 <> 'ready' AND NULLIF($11, '') IS NOT NULL AND error_message IS DISTINCT FROM $11)
           OR ($2 = 'ready' AND (error_code <> '' OR error_message <> ''))
           OR ($2 IN ('ready', 'failed') AND upload_url <> '')
           OR provider_payload IS DISTINCT FROM provider_payload || $12::jsonb
         )
       RETURNING provider_id AS "providerId", seller_id AS "sellerId", upload_id AS "uploadId",
         status, status AS "processingStatus", provider_id AS "mediaId", provider_id AS "storageKey",
         duration, width, height,
         CASE WHEN height > 0 THEN width::float8 / height::float8 ELSE 0::float8 END AS "aspectRatio",
         mime_type AS "mimeType", source_size_bytes::float8 AS "sourceSizeBytes", poster_url AS "posterUrl",
         hls_url AS "hlsUrl", dash_url AS "dashUrl", error_code AS "errorCode",
         error_message AS "errorMessage", updated_at AS "updatedAt", row_version AS "rowVersion"`,
      params
    );
    if (updated.rows[0]) {
      return { ...updated.rows[0], applied: true, duplicate: false, stale: false };
    }
    const current = await query(
      `SELECT provider_id AS "providerId", seller_id AS "sellerId", upload_id AS "uploadId",
         status, status AS "processingStatus", provider_id AS "mediaId", provider_id AS "storageKey",
         duration, width, height,
         CASE WHEN height > 0 THEN width::float8 / height::float8 ELSE 0::float8 END AS "aspectRatio",
         mime_type AS "mimeType", source_size_bytes::float8 AS "sourceSizeBytes", poster_url AS "posterUrl",
         hls_url AS "hlsUrl", dash_url AS "dashUrl", error_code AS "errorCode",
         error_message AS "errorMessage", updated_at AS "updatedAt", row_version AS "rowVersion"
       FROM video_upload_intents WHERE provider_id = $1 LIMIT 1`,
      [providerId]
    );
    const row = current.rows[0];
    if (!row) return null;
    return {
      ...row,
      applied: false,
      duplicate: row.status === incomingStatus,
      stale: row.status !== incomingStatus
    };
  }

  function normalizePublicCollectionRow(row = {}) {
    const parsedItems = parseJson(row.items, []);
    return {
      id: row.id || "",
      ownerUsername: row.ownerUsername || "",
      title: row.title || "",
      description: row.description || "",
      status: row.status || "draft",
      visibility: ["public", "followers", "private"].includes(String(row.visibility || "").toLowerCase())
        ? String(row.visibility).toLowerCase()
        : "public",
      items: (Array.isArray(parsedItems) ? parsedItems : []).slice(0, 12),
      itemCount: Math.max(0, Number(row.itemCount || 0)),
      createdAt: toISOString(row.createdAt),
      updatedAt: toISOString(row.updatedAt),
      publishedAt: toISOString(row.publishedAt),
      rowVersion: Math.max(1, Number(row.rowVersion || 1))
    };
  }

  async function createUserCollection(ownerUsername = "", collection = {}) {
    const owner = String(ownerUsername || "").trim().slice(0, 40);
    const id = String(collection.id || "").trim().slice(0, 80);
    const title = String(collection.title || "").trim().slice(0, 120);
    const description = String(collection.description || "").trim().slice(0, 500);
    const visibility = ["public", "followers", "private"].includes(String(collection.visibility || "").toLowerCase())
      ? String(collection.visibility).toLowerCase()
      : "public";
    if (!owner || !id || !title) return { created: false, code: "invalid_collection" };
    return withTransaction(async (client) => {
      const activeOwner = await client.query(
        "SELECT 1 FROM users WHERE username = $1 AND status = 'active' LIMIT 1",
        [owner]
      );
      if (!activeOwner.rowCount) return { created: false, code: "owner_not_found" };
      const inserted = await client.query(
        `INSERT INTO public_collections (
           id, owner_username, title, description, status, created_at, updated_at, row_version
         ) VALUES ($1, $2, $3, $4, 'draft', NOW(), NOW(), 1)
         ON CONFLICT (id) DO NOTHING
         RETURNING id, owner_username AS "ownerUsername", title, description, status,
           created_at AS "createdAt", updated_at AS "updatedAt",
           published_at AS "publishedAt", row_version AS "rowVersion"`,
        [id, owner, title, description]
      );
      if (!inserted.rowCount) return { created: false, code: "collection_conflict" };
      await upsertContentVisibility(client, "collection", id, owner, visibility);
      return {
        created: true,
        code: "",
        collection: normalizePublicCollectionRow({ ...inserted.rows[0], visibility })
      };
    });
  }

  async function setUserCollectionItem(ownerUsername = "", collectionId = "", productId = "", options = {}) {
    const owner = String(ownerUsername || "").trim().slice(0, 40);
    const safeCollectionId = String(collectionId || "").trim().slice(0, 80);
    const safeProductId = String(productId || "").trim().slice(0, 80);
    const remove = Boolean(options.remove);
    const position = Math.max(0, Math.min(Number(options.position || 0) || 0, 1000));
    const note = String(options.note || "").trim().slice(0, 240);
    if (!owner || !safeCollectionId || !safeProductId) return { updated: false, code: "invalid_collection_item" };
    return withTransaction(async (client) => {
      const collectionResult = await client.query(
        `SELECT id, status FROM public_collections
         WHERE id = $1 AND owner_username = $2
         FOR UPDATE`,
        [safeCollectionId, owner]
      );
      if (!collectionResult.rowCount) return { updated: false, code: "collection_not_found" };
      if (collectionResult.rows[0].status === "archived") return { updated: false, code: "collection_archived" };
      if (remove) {
        const removed = await client.query(
          "DELETE FROM public_collection_items WHERE collection_id = $1 AND product_id = $2",
          [safeCollectionId, safeProductId]
        );
        if (removed.rowCount) {
          await client.query(
            "UPDATE public_collections SET updated_at = NOW(), row_version = row_version + 1 WHERE id = $1",
            [safeCollectionId]
          );
        }
        return { updated: true, changed: Boolean(removed.rowCount), removed: true };
      }
      const productResult = await client.query(
        `SELECT p.id
         FROM products p
         WHERE p.id = $1
           AND p.status = 'approved'
           AND (
             p.uploaded_by = $2
             OR (
               NOT EXISTS (
                 SELECT 1 FROM user_blocks collection_block
                 WHERE (collection_block.blocker_username = $2 AND collection_block.blocked_username = p.uploaded_by)
                    OR (collection_block.blocker_username = p.uploaded_by AND collection_block.blocked_username = $2)
               )
               AND (
                 COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'product' AND content_id = p.id), 'public') = 'public'
                 OR (
                   COALESCE((SELECT visibility FROM public_content_visibility
                             WHERE content_type = 'product' AND content_id = p.id), 'public') = 'followers'
                   AND EXISTS (
                     SELECT 1 FROM user_follows collection_follow
                     WHERE collection_follow.follower_username = $2
                       AND collection_follow.followed_username = p.uploaded_by
                       AND collection_follow.status = 'active'
                   )
                 )
               )
             )
           )
         LIMIT 1`,
        [safeProductId, owner]
      );
      if (!productResult.rowCount) return { updated: false, code: "product_not_available" };
      const countResult = await client.query(
        "SELECT COUNT(*)::int AS count FROM public_collection_items WHERE collection_id = $1",
        [safeCollectionId]
      );
      const existingResult = await client.query(
        "SELECT 1 FROM public_collection_items WHERE collection_id = $1 AND product_id = $2",
        [safeCollectionId, safeProductId]
      );
      if (!existingResult.rowCount && Number(countResult.rows?.[0]?.count || 0) >= 100) {
        return { updated: false, code: "collection_item_limit" };
      }
      const inserted = await client.query(
        `INSERT INTO public_collection_items (collection_id, product_id, position, note, added_at)
         VALUES ($1, $2, $3, $4, NOW())
         ON CONFLICT (collection_id, product_id)
         DO UPDATE SET position = EXCLUDED.position, note = EXCLUDED.note
         RETURNING collection_id AS "collectionId", product_id AS "productId", position, note,
           added_at AS "addedAt"`,
        [safeCollectionId, safeProductId, position, note]
      );
      await client.query(
        "UPDATE public_collections SET updated_at = NOW(), row_version = row_version + 1 WHERE id = $1",
        [safeCollectionId]
      );
      return { updated: true, changed: true, removed: false, item: inserted.rows[0] };
    });
  }

  async function updateUserCollection(ownerUsername = "", collectionId = "", updates = {}) {
    const owner = String(ownerUsername || "").trim().slice(0, 40);
    const id = String(collectionId || "").trim().slice(0, 80);
    const expectedRowVersion = Math.max(1, Number(updates.expectedRowVersion || 1) || 1);
    if (!owner || !id) return { updated: false, code: "invalid_collection" };
    return withTransaction(async (client) => {
      const currentResult = await client.query(
        `SELECT id, owner_username AS "ownerUsername", title, description, status,
           created_at AS "createdAt", updated_at AS "updatedAt",
           published_at AS "publishedAt", row_version AS "rowVersion"
         FROM public_collections
         WHERE id = $1 AND owner_username = $2
         FOR UPDATE`,
        [id, owner]
      );
      const current = currentResult.rows?.[0];
      if (!current) return { updated: false, code: "collection_not_found" };
      if (current.status === "archived" && String(updates.status || "archived").toLowerCase() !== "archived") {
        return { updated: false, code: "collection_archived", rowVersion: Number(current.rowVersion || 0) };
      }
      if (Number(current.rowVersion || 0) !== expectedRowVersion) {
        return { updated: false, code: "collection_conflict", rowVersion: Number(current.rowVersion || 0) };
      }
      const title = updates.title == null ? current.title : String(updates.title || "").trim().slice(0, 120);
      const description = updates.description == null
        ? current.description
        : String(updates.description || "").trim().slice(0, 500);
      const status = ["draft", "published", "archived"].includes(String(updates.status || "").toLowerCase())
        ? String(updates.status).toLowerCase()
        : current.status;
      const visibility = ["public", "followers", "private"].includes(String(updates.visibility || "").toLowerCase())
        ? String(updates.visibility).toLowerCase()
        : null;
      if (!title) return { updated: false, code: "invalid_collection" };
      if (status === "published" && current.status !== "published") {
        const items = await client.query(
          "SELECT 1 FROM public_collection_items WHERE collection_id = $1 LIMIT 1",
          [id]
        );
        if (!items.rowCount) return { updated: false, code: "empty_collection" };
      }
      const updatedResult = await client.query(
        `UPDATE public_collections SET
           title = $3,
           description = $4,
           status = $5,
           published_at = CASE
             WHEN $5 = 'published' AND status <> 'published' THEN NOW()
             WHEN $5 <> 'published' THEN NULL
             ELSE published_at
           END,
           updated_at = NOW(),
           row_version = row_version + 1
         WHERE id = $1 AND owner_username = $2 AND row_version = $6
         RETURNING id, owner_username AS "ownerUsername", title, description, status,
           created_at AS "createdAt", updated_at AS "updatedAt",
           published_at AS "publishedAt", row_version AS "rowVersion"`,
        [id, owner, title, description, status, expectedRowVersion]
      );
      if (!updatedResult.rowCount) return { updated: false, code: "collection_conflict" };
      const existingVisibility = await client.query(
        `SELECT visibility FROM public_content_visibility
         WHERE content_type = 'collection' AND content_id = $1 AND owner_username = $2
         LIMIT 1`,
        [id, owner]
      );
      const nextVisibility = visibility || existingVisibility.rows?.[0]?.visibility || "public";
      await upsertContentVisibility(client, "collection", id, owner, nextVisibility);
      const newlyPublished = current.status !== "published" && status === "published" && nextVisibility !== "private";
      let followerNotifications = [];
      if (newlyPublished) {
        const channelId = `creator:${owner}:collections`;
        const notifications = await client.query(
          `WITH eligible_followers AS (
             SELECT follow.follower_username
             FROM user_follows follow
             JOIN users recipient ON recipient.username = follow.follower_username
             WHERE follow.followed_username = $1
               AND follow.status = 'active'
               AND recipient.status = 'active'
               AND NOT EXISTS (
                 SELECT 1 FROM user_blocks blocked
                 WHERE (blocked.blocker_username = follow.follower_username AND blocked.blocked_username = $1)
                    OR (blocked.blocker_username = $1 AND blocked.blocked_username = follow.follower_username)
               )
               AND NOT EXISTS (
                 SELECT 1 FROM notifications recent
                 WHERE recent.user_id = follow.follower_username
                   AND recent.type = 'content'
                   AND recent.conversation_id = $3
                   AND recent.created_at > NOW() - INTERVAL '6 hours'
               )
               AND (
                 SELECT COUNT(*) FROM notifications recipient_recent
                 WHERE recipient_recent.user_id = follow.follower_username
                   AND recipient_recent.type = 'content'
                   AND recipient_recent.created_at > NOW() - INTERVAL '24 hours'
               ) < $5
             ORDER BY follow.created_at ASC, follow.follower_username ASC
             LIMIT 100
           )
           INSERT INTO notifications (
             id, user_id, actor_username, type, message_id, conversation_id, title, body,
             is_read, read_at, created_at, row_version
           )
           SELECT
             'collection:' || MD5($2 || ':' || eligible.follower_username),
             eligible.follower_username, $1, 'content', $2, $3,
             'Collection mpya kutoka ' || $1, $4,
             FALSE, NULL, NOW(), 1
           FROM eligible_followers eligible
           ON CONFLICT (id) DO NOTHING
           RETURNING id, user_id AS "userId", actor_username AS "actorUsername", type, message_id AS "messageId",
             conversation_id AS "conversationId", title, body, is_read AS "isRead",
             read_at AS "readAt", created_at AS "createdAt"`,
          [owner, id, channelId, title, SOCIAL_CONTENT_NOTIFICATION_DAILY_LIMIT]
        );
        followerNotifications = notifications.rows || [];
      }
      return {
        updated: true,
        code: "",
        collection: normalizePublicCollectionRow({ ...updatedResult.rows[0], visibility: nextVisibility }),
        followerNotifications
      };
    });
  }

  async function readUserCollectionsPage(profileUsername = "", viewerUsername = "", options = {}) {
    const profile = String(profileUsername || "").trim().slice(0, 40);
    const viewer = String(viewerUsername || "").trim().slice(0, 40);
    const limit = Math.max(1, Math.min(Number(options.limit || 12) || 12, 30));
    const cursorTime = options.cursorTime ? new Date(options.cursorTime) : null;
    const cursorId = String(options.cursorId || "").trim().slice(0, 80);
    if (!profile || (cursorTime && !Number.isFinite(cursorTime.getTime()))) {
      return { items: [], nextCursor: "", hasMore: false, limit };
    }
    const params = [profile];
    let viewerParam = "";
    if (viewer) {
      params.push(viewer);
      viewerParam = `$${params.length}`;
    }
    const collectionVisibilitySql = `COALESCE((
      SELECT collection_visibility.visibility
      FROM public_content_visibility collection_visibility
      WHERE collection_visibility.content_type = 'collection'
        AND collection_visibility.content_id = c.id
    ), 'public')`;
    let cursorClause = "";
    if(options.collectionId) {
      params.push(String(options.collectionId));
      cursorClause='AND c.id = $'+params.length;
    }
    if (cursorTime && cursorId && !options.collectionId) {
      params.push(cursorTime.toISOString(), cursorId);
      cursorClause = `AND (c.created_at, c.id) < ($${params.length - 1}::timestamptz, $${params.length})`;
    }
    const collectionAccess = viewer
      ? `(
          c.owner_username = ${viewerParam}
          OR (
            c.status = 'published'
            AND NOT EXISTS (
              SELECT 1 FROM user_blocks collection_block
              WHERE (collection_block.blocker_username = ${viewerParam} AND collection_block.blocked_username = c.owner_username)
                 OR (collection_block.blocker_username = c.owner_username AND collection_block.blocked_username = ${viewerParam})
            )
            AND (
              ${collectionVisibilitySql} = 'public'
              OR (
                ${collectionVisibilitySql} = 'followers'
                AND EXISTS (
                  SELECT 1 FROM user_follows collection_follow
                  WHERE collection_follow.follower_username = ${viewerParam}
                    AND collection_follow.followed_username = c.owner_username
                    AND collection_follow.status = 'active'
                )
              )
            )
          )
        )`
      : `c.status = 'published' AND ${collectionVisibilitySql} = 'public'`;
    const productAccess = viewer
      ? `(
          product.uploaded_by = $2
          OR (
            NOT EXISTS (
              SELECT 1 FROM user_blocks item_block
              WHERE (item_block.blocker_username = $2 AND item_block.blocked_username = product.uploaded_by)
                 OR (item_block.blocker_username = product.uploaded_by AND item_block.blocked_username = $2)
            )
            AND (
              COALESCE((SELECT visibility FROM public_content_visibility
                        WHERE content_type = 'product' AND content_id = product.id), 'public') = 'public'
              OR (
                COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'product' AND content_id = product.id), 'public') = 'followers'
                AND EXISTS (
                  SELECT 1 FROM user_follows item_follow
                  WHERE item_follow.follower_username = $2
                    AND item_follow.followed_username = product.uploaded_by
                    AND item_follow.status = 'active'
                )
              )
            )
          )
        )`
      : `COALESCE((SELECT visibility FROM public_content_visibility
                    WHERE content_type = 'product' AND content_id = product.id), 'public') = 'public'`;
    params.push(limit + 1);
    const limitParam = `$${params.length}`;
    const result = await query(
      `SELECT c.id,
         c.owner_username AS "ownerUsername",
         c.title,
         c.description,
         c.status,
         ${collectionVisibilitySql} AS visibility,
         c.created_at AS "createdAt",
         c.updated_at AS "updatedAt",
         c.published_at AS "publishedAt",
         c.row_version AS "rowVersion"
       FROM public_collections c
       JOIN users collection_owner ON collection_owner.username=c.owner_username AND collection_owner.status='active'
       WHERE c.owner_username = $1
         AND ${collectionAccess}
         ${cursorClause}
       ORDER BY c.created_at DESC, c.id DESC
       LIMIT ${limitParam}`,
      params
    );
    const rows = result.rows || [];
    const hasMore = rows.length > limit;
    const pageRows = rows.slice(0, limit);
    const collectionIds = pageRows.map((row) => String(row.id || "")).filter(Boolean);
    const visibleItemsByCollection = new Map();
    if (collectionIds.length) {
      const visibleItems = await query(
        `SELECT collection_item.collection_id AS "collectionId",
           collection_item.position,
           collection_item.added_at AS "addedAt",
           collection_item.product_id AS "productId",
           product.name,
           product.image,
           product.uploaded_by AS "uploadedBy",
           product.category,
           collection_item.note
         FROM public_collection_items collection_item
         JOIN products product ON product.id = collection_item.product_id
         JOIN users product_seller ON product_seller.username=product.uploaded_by AND product_seller.status='active'
         WHERE collection_item.collection_id = ANY($1::text[])
           AND product.status = 'approved'
           AND ${productAccess}
         ORDER BY collection_item.collection_id, collection_item.position,
           collection_item.added_at, collection_item.product_id`,
        viewer ? [collectionIds, viewer] : [collectionIds]
      );
      for (const item of visibleItems.rows || []) {
        const collectionId = String(item.collectionId || "");
        const entry = visibleItemsByCollection.get(collectionId) || { count: 0, items: [] };
        entry.count += 1;
        if (entry.items.length < 12) {
          entry.items.push({
            productId: item.productId || "",
            name: item.name || "",
            image: item.image || "",
            uploadedBy: item.uploadedBy || "",
            category: item.category || "",
            note: item.note || ""
          });
        }
        visibleItemsByCollection.set(collectionId, entry);
      }
    }
    const items = pageRows.map((row) => {
      const visible = visibleItemsByCollection.get(String(row.id || "")) || { count: 0, items: [] };
      return normalizePublicCollectionRow({ ...row, items: visible.items, itemCount: visible.count });
    });
    const tail = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && tail ? `${tail.createdAt}|${tail.id}` : "",
      hasMore,
      limit
    };
  }

  function buildPublicPersonCapabilities(row = {}) {
    const capabilities = [];
    if (row.verifiedSeller || Number(row.publicProductCount || 0) > 0) capabilities.push("seller");
    if (Number(row.publicReelCount || 0) > 0 || Number(row.publicReviewCount || 0) > 0) capabilities.push("creator");
    if (Number(row.publicCollectionCount || 0) > 0) capabilities.push("curator");
    return capabilities;
  }

  function normalizePublicPersonSummary(row = {}) {
    const publicContent = {
      products: Math.max(0, Number(row.publicProductCount || 0)),
      reels: Math.max(0, Number(row.publicReelCount || 0)),
      reviews: Math.max(0, Number(row.publicReviewCount || 0)),
      collections: Math.max(0, Number(row.publicCollectionCount || 0)),
      recommendations: 0
    };
    return {
      username: row.username || "",
      fullName: row.fullName || row.username || "",
      profileImage: row.profileImage || "",
      verifiedSeller: Boolean(row.verifiedSeller),
      capabilities: buildPublicPersonCapabilities(row),
      publicContent
    };
  }

  async function readUserFollowSummary(profileUsername = "", viewerUsername = "") {
    const profile = String(profileUsername || "").trim().slice(0, 40);
    const viewer = String(viewerUsername || "").trim().slice(0, 40);
    if (!profile) return null;
    const result = await query(
      `SELECT
         u.username,
         u.full_name AS "fullName",
         u.profile_image AS "profileImage",
         u.role,
         u.verified_seller AS "verifiedSeller",
         (SELECT COUNT(*)::int FROM products public_product
          WHERE public_product.uploaded_by = u.username AND public_product.status = 'approved'
            AND (
              public_product.uploaded_by = $2
              OR COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'product' AND content_id = public_product.id), 'public') = 'public'
              OR (
                COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'product' AND content_id = public_product.id), 'public') = 'followers'
                AND EXISTS (SELECT 1 FROM user_follows profile_follow
                            WHERE profile_follow.follower_username = $2
                              AND profile_follow.followed_username = u.username
                              AND profile_follow.status = 'active')
              )
            )) AS "publicProductCount",
         (SELECT COUNT(*)::int FROM products public_reel
          WHERE public_reel.uploaded_by = u.username AND public_reel.status = 'approved'
            AND (public_reel.category = 'reels' OR public_reel.media_items @> '[{"type":"video"}]'::jsonb)
            AND (
              public_reel.uploaded_by = $2
              OR COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'product' AND content_id = public_reel.id), 'public') = 'public'
              OR (
                COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'product' AND content_id = public_reel.id), 'public') = 'followers'
                AND EXISTS (SELECT 1 FROM user_follows profile_reel_follow
                            WHERE profile_reel_follow.follower_username = $2
                              AND profile_reel_follow.followed_username = u.username
                              AND profile_reel_follow.status = 'active')
              )
            )) AS "publicReelCount",
         (SELECT COUNT(*)::int FROM reviews public_review
          WHERE public_review.user_id = u.username
            AND (
              public_review.user_id = $2
              OR COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'review' AND content_id = public_review.id), 'public') = 'public'
              OR (
                COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'review' AND content_id = public_review.id), 'public') = 'followers'
                AND EXISTS (SELECT 1 FROM user_follows profile_review_follow
                            WHERE profile_review_follow.follower_username = $2
                              AND profile_review_follow.followed_username = u.username
                              AND profile_review_follow.status = 'active')
              )
            )) AS "publicReviewCount",
         (SELECT COUNT(*)::int FROM public_collections public_collection
          WHERE public_collection.owner_username = u.username
            AND (
              public_collection.owner_username = $2
              OR (
                public_collection.status = 'published'
                AND (
                  COALESCE((SELECT visibility FROM public_content_visibility
                            WHERE content_type = 'collection' AND content_id = public_collection.id), 'public') = 'public'
                  OR (
                    COALESCE((SELECT visibility FROM public_content_visibility
                              WHERE content_type = 'collection' AND content_id = public_collection.id), 'public') = 'followers'
                    AND EXISTS (SELECT 1 FROM user_follows profile_collection_follow
                                WHERE profile_collection_follow.follower_username = $2
                                  AND profile_collection_follow.followed_username = u.username
                                  AND profile_collection_follow.status = 'active')
                  )
                )
              )
            )) AS "publicCollectionCount",
         COUNT(*) FILTER (WHERE outgoing.status = 'active')::int AS "followingCount",
         (SELECT COUNT(*)::int FROM user_follows incoming
          WHERE incoming.followed_username = u.username AND incoming.status = 'active') AS "followerCount",
         EXISTS (
           SELECT 1 FROM user_follows mine
           WHERE mine.follower_username = $2 AND mine.followed_username = u.username AND mine.status = 'active'
         ) AS "viewerFollows",
         EXISTS (
           SELECT 1 FROM user_blocks block_edge
           WHERE (block_edge.blocker_username = $2 AND block_edge.blocked_username = u.username)
              OR (block_edge.blocker_username = u.username AND block_edge.blocked_username = $2)
         ) AS "blocked"
       FROM users u
       LEFT JOIN user_follows outgoing ON outgoing.follower_username = u.username
       WHERE u.username = $1 AND u.status = 'active'
       GROUP BY u.username, u.full_name, u.profile_image, u.role, u.verified_seller`,
      [profile, viewer]
    );
    const row = result.rows?.[0];
    return row ? {
      ...normalizePublicPersonSummary(row),
      followingCount: Number(row.followingCount || 0),
      followerCount: Number(row.followerCount || 0),
      viewerFollows: Boolean(row.viewerFollows),
      blocked: Boolean(row.blocked)
    } : null;
  }

  async function readUserFollowSuggestions(username = "", options = {}) {
    const viewer = String(username || "").trim().slice(0, 40);
    const limit = Math.max(1, Math.min(Number(options.limit || 12) || 12, 30));
    if (!viewer) return { items: [], limit, privacy: "public-activity-only" };
    const result = await query(
      `SELECT
         candidate.username,
         candidate.full_name AS "fullName",
         candidate.profile_image AS "profileImage",
         candidate.role,
         candidate.verified_seller AS "verifiedSeller",
         (SELECT COUNT(*)::int FROM products public_product
          WHERE public_product.uploaded_by = candidate.username AND public_product.status = 'approved'
            AND COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'product' AND content_id = public_product.id), 'public') = 'public') AS "publicProductCount",
         (SELECT COUNT(*)::int FROM products public_reel
          WHERE public_reel.uploaded_by = candidate.username AND public_reel.status = 'approved'
            AND (public_reel.category = 'reels' OR public_reel.media_items @> '[{"type":"video"}]'::jsonb)
            AND COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'product' AND content_id = public_reel.id), 'public') = 'public') AS "publicReelCount",
         (SELECT COUNT(*)::int FROM reviews public_review
          WHERE public_review.user_id = candidate.username
            AND COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'review' AND content_id = public_review.id), 'public') = 'public') AS "publicReviewCount",
         (SELECT COUNT(*)::int FROM public_collections public_collection
          WHERE public_collection.owner_username = candidate.username
            AND public_collection.status = 'published'
            AND COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'collection' AND content_id = public_collection.id), 'public') = 'public') AS "publicCollectionCount",
         (SELECT COUNT(*)::int FROM user_follows incoming
          WHERE incoming.followed_username = candidate.username AND incoming.status = 'active') AS "followerCount",
         (SELECT COUNT(*)::int
          FROM user_follows mine
          JOIN user_follows theirs ON theirs.followed_username = mine.followed_username
          WHERE mine.follower_username = $1 AND mine.status = 'active'
            AND theirs.follower_username = candidate.username AND theirs.status = 'active') AS "mutualConnectionCount",
         (SELECT COUNT(DISTINCT mine_product.category)::int
          FROM products mine_product
          JOIN products candidate_product ON candidate_product.category = mine_product.category
          WHERE mine_product.uploaded_by = $1 AND mine_product.status = 'approved'
            AND candidate_product.uploaded_by = candidate.username AND candidate_product.status = 'approved'
            AND COALESCE((SELECT visibility FROM public_content_visibility
                          WHERE content_type = 'product' AND content_id = candidate_product.id), 'public') = 'public') AS "sharedPublicCategoryCount"
       FROM users candidate
       WHERE candidate.username <> $1
         AND candidate.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM user_follows existing
           WHERE existing.follower_username = $1 AND existing.followed_username = candidate.username
             AND existing.status = 'active'
         )
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks block_edge
           WHERE (block_edge.blocker_username = $1 AND block_edge.blocked_username = candidate.username)
              OR (block_edge.blocker_username = candidate.username AND block_edge.blocked_username = $1)
         )
         AND (
           EXISTS (SELECT 1 FROM products p WHERE p.uploaded_by = candidate.username AND p.status = 'approved'
             AND COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'product' AND content_id = p.id), 'public') = 'public')
           OR EXISTS (SELECT 1 FROM reviews r WHERE r.user_id = candidate.username
             AND COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'review' AND content_id = r.id), 'public') = 'public')
           OR EXISTS (SELECT 1 FROM public_collections c WHERE c.owner_username = candidate.username
             AND c.status = 'published'
             AND COALESCE((SELECT visibility FROM public_content_visibility
                           WHERE content_type = 'collection' AND content_id = c.id), 'public') = 'public')
           OR EXISTS (SELECT 1 FROM user_follows f WHERE f.followed_username = candidate.username AND f.status = 'active')
         )
       ORDER BY "sharedPublicCategoryCount" DESC, "mutualConnectionCount" DESC,
         "publicCollectionCount" DESC, "publicReelCount" DESC, "publicReviewCount" DESC, "followerCount" DESC,
         candidate.created_at DESC, candidate.username ASC
       LIMIT $2`,
      [viewer, limit]
    );
    const items = (result.rows || []).map((row) => {
      const person = normalizePublicPersonSummary(row);
      const reasonContext = {
        mutualConnections: Math.max(0, Number(row.mutualConnectionCount || 0)),
        sharedPublicCategories: Math.max(0, Number(row.sharedPublicCategoryCount || 0)),
        publicReels: person.publicContent.reels,
        publicReviews: person.publicContent.reviews,
        publicCollections: person.publicContent.collections,
        followers: Math.max(0, Number(row.followerCount || 0))
      };
      const reasonCode = reasonContext.sharedPublicCategories > 0
        ? "similar_public_categories"
        : reasonContext.mutualConnections > 0
          ? "mutual_public_connections"
          : reasonContext.publicReels > 0
            ? "public_creator_activity"
            : reasonContext.publicCollections > 0
              ? "public_curator_activity"
            : reasonContext.publicReviews > 0
              ? "public_reviewer_activity"
              : "public_profile_activity";
      return { ...person, followerCount: reasonContext.followers, reasonCode, reasonContext };
    });
    return { items, limit, privacy: "public-activity-only" };
  }

  async function readUserFollowPage(username = "", options = {}) {
    const profile = String(username || "").trim().slice(0, 40);
    const viewer = String(options.viewerUsername || "").trim().slice(0, 40);
    const direction = String(options.direction || "following").toLowerCase() === "followers" ? "followers" : "following";
    const limit = Math.max(1, Math.min(Number(options.limit || 30) || 30, 100));
    const cursorTime = options.cursorTime ? new Date(options.cursorTime) : null;
    const cursorUsername = String(options.cursorUsername || "").trim().slice(0, 40);
    if (!profile || (cursorTime && !Number.isFinite(cursorTime.getTime()))) {
      return { items: [], nextCursor: "", hasMore: false, limit, direction };
    }
    const ownerColumn = direction === "followers" ? "followed_username" : "follower_username";
    const personColumn = direction === "followers" ? "follower_username" : "followed_username";
    const params = [profile, viewer, limit + 1];
    let cursorClause = "";
    if (cursorTime && cursorUsername) {
      params.push(cursorTime.toISOString(), cursorUsername);
      cursorClause = `AND (uf.created_at, uf.${personColumn}) < ($4::timestamptz, $5)`;
    }
    const result = await query(
      `SELECT
         u.username,
         u.full_name AS "fullName",
         u.profile_image AS "profileImage",
         u.role,
         u.verified_seller AS "verifiedSeller",
         EXISTS (
           SELECT 1 FROM user_follows viewer_edge
           WHERE viewer_edge.follower_username = $2
             AND viewer_edge.followed_username = u.username
             AND viewer_edge.status = 'active'
         ) AS "viewerFollows",
         uf.created_at AS "followedAt"
       FROM user_follows uf
       JOIN users u ON u.username = uf.${personColumn}
       WHERE uf.${ownerColumn} = $1
         AND uf.status = 'active'
         AND u.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks block_edge
           WHERE (block_edge.blocker_username = $2 AND block_edge.blocked_username = u.username)
              OR (block_edge.blocker_username = u.username AND block_edge.blocked_username = $2)
         )
         ${cursorClause}
       ORDER BY uf.created_at DESC, uf.${personColumn} DESC
       LIMIT $3`,
      params
    );
    const rows = result.rows || [];
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => ({
      ...row,
      viewerFollows: Boolean(row.viewerFollows),
      followedAt: toISOString(row.followedAt)
    }));
    const tail = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && tail ? `${tail.followedAt}|${tail.username}` : "",
      hasMore,
      limit,
      direction
    };
  }

  async function setUserFollow(followerUsername = "", followedUsername = "", following = true) {
    const follower = String(followerUsername || "").trim().slice(0, 40);
    const followed = String(followedUsername || "").trim().slice(0, 40);
    if (!follower || !followed || follower === followed) return { updated: false, code: "invalid_follow" };
    return withTransaction(async (client) => {
      const users = await client.query(
        `SELECT username FROM users WHERE username = ANY($1::text[]) AND status = 'active'`,
        [[follower, followed]]
      );
      if (users.rowCount !== 2) return { updated: false, code: "user_not_found" };
      const blocked = await client.query(
        `SELECT 1 FROM user_blocks
         WHERE (blocker_username = $1 AND blocked_username = $2)
            OR (blocker_username = $2 AND blocked_username = $1)
         LIMIT 1`,
        [follower, followed]
      );
      if (following && blocked.rowCount) return { updated: false, code: "follow_blocked" };
      const existing = await client.query(
        `SELECT status FROM user_follows
         WHERE follower_username = $1 AND followed_username = $2
         FOR UPDATE`,
        [follower, followed]
      );
      const status = following ? "active" : "removed";
      const changed = String(existing.rows?.[0]?.status || "") !== status;
      await client.query(
        `INSERT INTO user_follows (follower_username, followed_username, status, created_at, updated_at)
         VALUES ($1, $2, $3, NOW(), NOW())
         ON CONFLICT (follower_username, followed_username)
         DO UPDATE SET status = EXCLUDED.status,
           created_at = CASE WHEN user_follows.status = 'active' THEN user_follows.created_at ELSE NOW() END,
           updated_at = NOW()`,
        [follower, followed, status]
      );
      const notification = changed && following ? {
        id: stableId("follow", [follower, followed]),
        userId: followed,
        actorUsername: follower,
        type: "follow",
        title: `${follower} amekufuata`,
        body: "Anaweza kuona public commerce activity unayoshiriki.",
        createdAt: new Date().toISOString()
      } : null;
      if (notification) {
        await insertNotificationRow(client, notification);
      }
      const summary = await client.query(
        `SELECT
           (SELECT COUNT(*)::int FROM user_follows WHERE followed_username = $1 AND status = 'active') AS "followerCount",
           (SELECT COUNT(*)::int FROM user_follows WHERE follower_username = $2 AND status = 'active') AS "followingCount"`,
        [followed, follower]
      );

      return {
        updated: true,
        changed,
        following,
        notification,
        followerCount: Number(summary.rows?.[0]?.followerCount || 0),
        followingCount: Number(summary.rows?.[0]?.followingCount || 0)
      };
    });
  }

  async function importUserFollows(followerUsername = "", usernames = []) {
    const follower = String(followerUsername || "").trim().slice(0, 40);
    const targets = Array.from(new Set((Array.isArray(usernames) ? usernames : [])
      .map((value) => String(value || "").trim().slice(0, 40))
      .filter((value) => value && value !== follower))).slice(0, 100);
    if (!follower || !targets.length) return { imported: 0 };
    const result = await query(
      `INSERT INTO user_follows (follower_username, followed_username, status, created_at, updated_at)
       SELECT $1, candidate.username, 'active', NOW(), NOW()
       FROM users candidate
       WHERE candidate.username = ANY($2::text[])
         AND candidate.status = 'active'
         AND NOT EXISTS (
           SELECT 1 FROM user_blocks block_edge
           WHERE (block_edge.blocker_username = $1 AND block_edge.blocked_username = candidate.username)
              OR (block_edge.blocker_username = candidate.username AND block_edge.blocked_username = $1)
         )
       ON CONFLICT (follower_username, followed_username) DO NOTHING`,
      [follower, targets]
    );
    return { imported: Number(result.rowCount || 0) };
  }

  async function hasUserBlockBetween(firstUsername = "", secondUsername = "") {
    const first = String(firstUsername || "").trim().slice(0, 40);
    const second = String(secondUsername || "").trim().slice(0, 40);
    if (!first || !second || first === second) return false;
    const result = await query(
      `SELECT 1 FROM user_blocks
       WHERE (blocker_username = $1 AND blocked_username = $2)
          OR (blocker_username = $2 AND blocked_username = $1)
       LIMIT 1`,
      [first, second]
    );
    return Boolean(result.rowCount);
  }

  async function readUserBlockRelationships(username = "") {
    const viewer = String(username || "").trim().slice(0, 40);
    if (!viewer) return [];
    const result = await query(
      `SELECT CASE
         WHEN blocker_username = $1 THEN blocked_username
         ELSE blocker_username
       END AS username
       FROM user_blocks
       WHERE blocker_username = $1 OR blocked_username = $1`,
      [viewer]
    );
    return Array.from(new Set((result.rows || []).map((row) => String(row.username || "").trim()).filter(Boolean)));
  }

  async function readUserBlockedPage(blockerUsername = "", options = {}) {
    const blocker = String(blockerUsername || "").trim().slice(0, 40);
    const limit = Math.max(1, Math.min(Number(options.limit || 30) || 30, 100));
    const cursorTime = options.cursorTime ? new Date(options.cursorTime) : null;
    const cursorUsername = String(options.cursorUsername || "").trim().slice(0, 40);
    if (!blocker || (cursorTime && !Number.isFinite(cursorTime.getTime()))) {
      return { items: [], nextCursor: "", hasMore: false, limit, privacy: "owner-only" };
    }
    const params = [blocker, limit + 1];
    let cursorClause = "";
    if (cursorTime && cursorUsername) {
      params.push(cursorTime.toISOString(), cursorUsername);
      cursorClause = "AND (block_edge.created_at, block_edge.blocked_username) < ($3::timestamptz, $4)";
    }
    const result = await query(
      `SELECT
         block_edge.blocked_username AS username,
         CASE WHEN blocked_user.status = 'active' THEN blocked_user.full_name ELSE '' END AS "fullName",
         CASE WHEN blocked_user.status = 'active' THEN blocked_user.profile_image ELSE '' END AS "profileImage",
         (blocked_user.status = 'active') AS active,
         block_edge.created_at AS "blockedAt"
       FROM user_blocks block_edge
       JOIN users blocked_user ON blocked_user.username = block_edge.blocked_username
       WHERE block_edge.blocker_username = $1
         ${cursorClause}
       ORDER BY block_edge.created_at DESC, block_edge.blocked_username DESC
       LIMIT $2`,
      params
    );
    const rows = result.rows || [];
    const hasMore = rows.length > limit;
    const items = rows.slice(0, limit).map((row) => ({
      username: String(row.username || ""),
      fullName: String(row.fullName || ""),
      profileImage: String(row.profileImage || ""),
      active: Boolean(row.active),
      blockedAt: toISOString(row.blockedAt)
    }));
    const tail = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && tail ? `${tail.blockedAt}|${tail.username}` : "",
      hasMore,
      limit,
      privacy: "owner-only"
    };
  }

  async function setUserBlock(blockerUsername = "", blockedUsername = "", blocked = true) {
    const blocker = String(blockerUsername || "").trim().slice(0, 40);
    const target = String(blockedUsername || "").trim().slice(0, 40);
    if (!blocker || !target || blocker === target) return { updated: false, code: "invalid_block" };
    return withTransaction(async (client) => {
      await client.query("SELECT pg_advisory_xact_lock(hashtext($1))", [`winga-message:${[blocker, target].sort().join(":")}`]);
      const user = await client.query("SELECT username FROM users WHERE username = $1 AND status = 'active'", [target]);
      if (!user.rowCount) return { updated: false, code: "user_not_found" };
      if (blocked) {
        await client.query(
          `INSERT INTO user_blocks (blocker_username, blocked_username, created_at)
           VALUES ($1, $2, NOW()) ON CONFLICT DO NOTHING`,
          [blocker, target]
        );
        await client.query(
          `UPDATE user_follows SET status = 'removed', updated_at = NOW()
           WHERE (follower_username = $1 AND followed_username = $2)
              OR (follower_username = $2 AND followed_username = $1)`,
          [blocker, target]
        );
        await client.query(
          `UPDATE users
           SET shared_phone_viewer_ids = CASE
                 WHEN username = $1 THEN COALESCE(shared_phone_viewer_ids, '[]'::jsonb) - $2
                 ELSE COALESCE(shared_phone_viewer_ids, '[]'::jsonb) - $1
               END,
               updated_at = NOW(), row_version = row_version + 1
           WHERE username = $1 OR username = $2`,
          [blocker, target]
        );
      } else {
        await client.query(
          "DELETE FROM user_blocks WHERE blocker_username = $1 AND blocked_username = $2",
          [blocker, target]
        );
      }
      return { updated: true, blocked };
    });
  }
  const adsStore = createAdsStore({
    query,
    withTransaction,
    parseJson,
    stringifyJson,
    toISOString
  });
  const organizationStore = createOrganizationStore({ query, withTransaction, toISOString });
  const conversationOffersStore = createConversationOffersStore({
    query,
    withTransaction,
    toISOString
  });
  const conversationAvailabilityStore = createConversationAvailabilityStore({
    query,
    withTransaction,
    toISOString
  });

  async function init(getLegacyStore) {
    await runSchemaMigrations({
      pool,
      beforeMigrations: ensureSchema
    });

    if (await isEmpty()) {
      const legacyStore = typeof getLegacyStore === "function" ? getLegacyStore() : null;
      if (legacyStore) {
        await writeStore(legacyStore);
      }
    }
  }

  async function close() {
    await Promise.all(Array.from(messageSubscriptions, (subscription) => subscription.close()));
    if (ownsReadPool && typeof readPool.end === "function") {
      await readPool.end();
    }
    if (!queryClient && typeof pool.end === "function") {
      await pool.end();
    }
  }

  return {
    init,
    ...require('./growth-store').createGrowthStore({ query, withTransaction }),
    ...require('./growth-cohorts').createGrowthCohorts({query}),
    ...require('./growth-marketplace').createMarketplaceGrowth({readQuery}),
    ...require('./growth-network-health').createNetworkGrowth({readQuery}),
    ...require('./demand-resolution').createDemandResolution({withTransaction,transitionGoal:transitionCommerceGoalsWithClient,insertNotification:insertNotificationRow,enabled:demandResolutionEnabled}),
    ...createCheckoutReservationStore({ withTransaction, insertNotificationRow }),
    readStore,
    readProductsPage,
    readRediscoveryProducts,
    getReadReplicaHealth,
    getDatabaseHealth,
    recordProductAction,
    recordAnonymousProductView,
    createProduct,
    updateProduct,
    updateProductImageMediaMetadata,
    deleteProduct,
    setProductAvailability,
    moderateProduct,
    createCommerceOrder,
    applyPaymentResult,
    transitionCommerceOrder,
    expireCommerceReservations,
    autoCompleteShippedOrders,
    readPaymentReconciliationPage,
    transitionPaymentReconciliationCase,
    claimPaymentRefundBatch,
    completePaymentRefundDelivery,
    applyPaymentRefundResult,
    createMessageWithNotification,
    subscribeToMessageEvents,
    deleteMessage,
    markConversationRead,
    readUserNotifications,
    markNotificationRead,
    resetUserPassword,
    createPasswordRecoveryChallenge,
    completePasswordRecoveryChallenge,
    runBootMaintenance,
    updateUserRecord,
    saveAppSettings,
    saveCategory,
    createPromotion,
    updatePromotion,
    createReview,
    readProductReviews,
    setPublicContentVisibility,
    createReport,
    reviewReport,
    replaceSession,
    deleteSessionByToken,
    readRealtimeSession,
    resolveConversationTransportSession,
    deleteSessionById,
    createUserWithSession,
    createLoginSession,
    writeStore,
    appendIntelligenceEvent,
    appendIntelligenceSignals,
    recordIntelligenceLearnerFailure,
    readWipMindHealth,
    readWipRuntimeCounts,
    enqueueIntelligenceEvent,
    claimIntelligenceQueueBatch,
    completeIntelligenceQueueItem,
    failIntelligenceQueueItem,
    readIntelligenceQueueJobs,
    retryIntelligenceQueueItems,
    markIntelligenceQueueItemsDead,
    readIntelligenceQueueHealth,
    recoverStaleIntelligenceQueueJobs,
    pruneCompletedIntelligenceQueueJobs,
    pruneIntelligenceRawEvents,
    pruneIntelligenceScorePersistence,
    refreshIntelligenceDailySnapshots,
    refreshIntelligenceDecisionOutputs,
    readIntelligenceRecommendations,
    readIntelligenceDecisionHealth,
    readIntelligenceSnapshotSummary,
    readIntelligenceSnapshotHealth,
    readIntelligenceSummary,
    appendDemandEvent,
    readSellerDemandSummary,
    upsertCommerceGoal,
    advanceCommerceGoalsForInteraction,
    readCommerceGoals,
    resolveCommerceGoal,
    completeCommerceGoalsForOrder,
    readSellerAnalyticsTimeSeries,
    hasRecentVideoCommerceAttribution,
    readSellerVideoAnalytics,
    appendSearchDemandEvents,
    readSearchDemandSummary,
    readCommerceOpportunityCandidates,
    upsertCommerceOpportunities,
    readSellerCommerceOpportunities,
    recordSellerOpportunityDecision,
    recordSupplyResponse,
    recordFeedExposure,
    attributeFeedExposureOutcome,
    attributeIntelligenceDecisionOutcome,
    readCommerceLoopMetrics,
    readCommerceExperimentMetrics,
    readCommerceOutcomeMetrics,
    readRegionalSupplySnapshots,
    readUserLocalePreference,
    saveUserLocalePreference,
    readUserFollowSummary,
    readPeopleSearch: (viewer, options) => peopleSearch.readPeopleSearch(query, viewer, options),
    readUserFollowSuggestions,
    readUserFollowPage,
    readUserBlockedPage,
    hasUserBlockBetween,
    readUserBlockRelationships,
    createUserCollection,
    updateUserCollection,
    setUserCollectionItem,
    readUserCollectionsPage,
    async readConversationCollection(id,viewer) {
      const result=await queryPrimaryRead('SELECT owner_username FROM public_collections WHERE id=$1',[id]);
      const owner=result.rows?.[0]?.owner_username;if(!owner)return null;
      return (await readUserCollectionsPage(owner,viewer,{limit:1,collectionId:id})).items[0]||null;
    },
    setUserFollow,
    importUserFollows,
    setUserBlock,
    appendAuditLog,
    incrementSocialAnalytics,
    readSocialAnalyticsSummary,
    readRecentAuditLogs,
    pruneSuspiciousLoginAttempts,
    readSuspiciousLoginAttempts,
    recordSuspiciousLoginAttempt,
    clearSuspiciousLoginAttempts,
    recordApiRateLimitHit,
    pruneApiRateLimitBuckets,
    createVideoUploadIntent,
    readVideoUploadIntent,
    readVideoUploadIntentByUploadId,
    readPlayableVideo,
    listVideoModerationQueue,
    moderateProductVideo,
    enqueueVideoSafetyJob,
    claimVideoSafetyBatch,
    completeVideoSafetyDelivery,
    retryDeadVideoSafetyJobs,
    applyVideoSafetyResult,
    readVideoPipelineHealth,
    claimVideoCleanupBatch,
    completeVideoCleanup,
    heartbeatVideoWorker,
    removeVideoWorkerHeartbeat,
    pruneStaleVideoWorkerHeartbeats,
    applyVideoUploadWebhook,
    ...adsStore,
    ...organizationStore,
    ...conversationOffersStore,
    ...conversationAvailabilityStore,
    ...createMessagePagesStore({ query }),
    ...createLegacyPublicMediaStore({ query }),
    ...createLegacyUploadCompatibilityStore({ query }),
    ...createMessageReplayStore({ query }),
    ...createMessageDispatchStore({ query, withTransaction }),
    ...require('./conversation-experience-store').createConversationExperienceStore({withTransaction}),
    ...require('./conversation-operations-store').createConversationOperationsStore({withTransaction,getPoolHealth:()=>{
      const available=[pool.totalCount,pool.idleCount,pool.waitingCount,pool.options?.max].every(Number.isSafeInteger);
      return available?{available,scope:'backend-process',total:pool.totalCount,idle:pool.idleCount,waiting:pool.waitingCount,max:pool.options.max}:{available:false};
    }}),
    ...createMessageDeviceReceiptsStore({ withTransaction }),
    ...createMessageWebPushStore({ query, withTransaction, encrypted: true,roomsEnabled:process.env.WINGA_ENCRYPTED_ROOMS_ENABLED==='true' }),
    ...createConversationReportStore({withTransaction}),
    ...createConversationEventStore({ withTransaction }),
    ...createEncryptedConversationBackupStore({ withTransaction }),
    ...createConversationCryptoDeviceStore({ withTransaction, recordSecurityNotice:require('./conversation-device-notices').recordDeviceSecurityNotice }),
    ...createCryptoKeyPackageStore({ withTransaction }),
    ...createEncryptedConversationStore({ withTransaction, enqueuePush: enqueueMessagePush,mediaEnabled:process.env.WINGA_ENCRYPTED_MEDIA_ENABLED==='true',
      multiDeviceEnabled:process.env.WINGA_ENCRYPTED_MULTIDEVICE_ENABLED==='true',
      roomsEnabled:process.env.WINGA_ENCRYPTED_ROOMS_ENABLED==='true',
      roomLimits:require('./encrypted-room-limits').readRoomLimits(),
      newConversationLimitPerHour:process.env.WINGA_ENCRYPTED_NEW_CONVERSATIONS_PER_HOUR || 20 }),
    close
  };
}

module.exports = {
  createPostgresStore,
  resolveDatabasePoolMax
};
