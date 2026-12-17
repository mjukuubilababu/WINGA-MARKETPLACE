require("./load-env");

const http = require("http");
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { readStableLocalFile } = require("./stable-local-file");
const { createPostgresStore } = require("./db");
const { readMessageIdempotencyKey, messageRequestHash } = require("./message-idempotency");
const { getMessageStateEventOwners } = require("./message-replay");
const { createMessageDispatchWorker } = require("./message-dispatch");
const { createAuthorizedRealtimeClient } = require("./realtime-client");
const { createIntelligencePlatform } = require("./intelligence-platform");
const { learnFromObservation } = require("./wip-mind");
const { createDemandService, summarizeDemandEvents } = require("./demand-service");
const { createSearchDemandService, summarizeSearchDemandEvents } = require("./search-demand-service");
const { buildRequestGlobalContext, normalizeUserPreference, validateUserPreference, formatPrice } = require("./global-context");
const { isR2StorageEnabled, uploadImageToR2 } = require("./storage-r2");
const { readMediaStoragePolicy } = require("./media-storage-policy");
const { createLegacyPublicMediaHandler, readLegacyLocalMedia } = require("./legacy-public-media");
const { createLegacyUploadCompatibilityHandler } = require("./legacy-upload-compatibility");
const { MAX_PRODUCT_IMAGE_BYTES, createProductImageVariants, readProductImageMetadata } = require("./image-processing");
const { MAX_PRODUCT_MEDIA_ITEMS, normalizeProductMediaItems } = require("./product-media");
const { buildAudienceKey, buildCommerceOpportunities } = require("./commerce-opportunity");
const {
  createCloudflareStreamClient,
  normalizeStreamVideo,
  readCloudflareStreamConfig,
  verifyCloudflareStreamWebhook
} = require("./cloudflare-stream");
const {
  isVideoSafetyConfigured,
  normalizeVideoSafetyResult,
  readVideoSafetyConfig,
  verifyVideoSafetyResult
} = require("./video-safety");
const { getOrSetCache, deleteCachePrefix, closeCache } = require("./cache");
const { createAdsApi } = require("./ads-api");
const { createOrganizationsApi } = require("./organizations-api");
const { createGrowthApi } = require('./growth-api');
const { createConversationOffersApi } = require("./conversation-offers-api");
const { createConversationAvailabilityApi } = require("./conversation-availability-api");
const { createConversationTransport, MAX_COMMAND_BYTES } = require("./conversation-transport");
const { createEncryptedConversationBackupsApi } = require("./encrypted-conversation-backups-api");
const { createPrivateMediaStorage } = require("./conversation-private-media");
const { createReportFileApi } = require("./report-file-api");
const { createEncryptedMediaApi, createEncryptedMediaCleanup } = require("./encrypted-media-api");
const { createConversationCryptoDevicesApi } = require("./conversation-crypto-devices-api");
const { createEncryptedConversationsApi } = require("./encrypted-conversations-api");
const { requireLegacyPayload } = require("./encrypted-content-contract");
const { createConversationReferenceReader } = require("./conversation-references");
const conversationTransport = createConversationTransport();

const PORT = process.env.PORT || 3000;
const DATABASE_URL = process.env.DATABASE_URL || "";
const DATABASE_SSL = String(process.env.DATABASE_SSL || "").toLowerCase() === "true";
const MEDIA_STORAGE_POLICY = readMediaStoragePolicy();
const DATA_DIR = process.env.WINGA_DATA_DIR
  ? path.resolve(process.env.WINGA_DATA_DIR)
  : path.join(__dirname, "data");
const DATA_FILE = path.join(DATA_DIR, "store.json");
const BACKUP_DIR = path.join(DATA_DIR, "backups");
const AUDIT_FILE = path.join(DATA_DIR, "audit.log");
const UPLOADS_DIR = process.env.WINGA_UPLOADS_DIR
  ? path.resolve(process.env.WINGA_UPLOADS_DIR)
  : path.join(__dirname, "uploads");
const PUBLIC_DIR = path.join(__dirname, "..", "public");
const APP_HTML_TEMPLATE_PATH = path.join(__dirname, "..", "index.html");
const APP_HTML_TEMPLATE = fs.existsSync(APP_HTML_TEMPLATE_PATH)
  ? fs.readFileSync(APP_HTML_TEMPLATE_PATH, "utf8")
  : "";
const APP_BUILD_VERSION_MATCH = APP_HTML_TEMPLATE.match(/<meta name="winga-build" content="([^"]*)"/i);
const APP_BUILD_VERSION = APP_BUILD_VERSION_MATCH?.[1] || "";
const NODE_ENV = process.env.NODE_ENV || "development";
const PAYMENT_WEBHOOK_SECRET = String(process.env.PAYMENT_WEBHOOK_SECRET || "").trim();
const PAYMENT_WEBHOOK_MAX_AGE_SECONDS = 300;
const CLOUDFLARE_STREAM_CONFIG = readCloudflareStreamConfig();
const CLOUDFLARE_STREAM_CLIENT = createCloudflareStreamClient({ config: CLOUDFLARE_STREAM_CONFIG });
const VIDEO_SAFETY_CONFIG = readVideoSafetyConfig();
const VIDEO_SAFETY_ENABLED = isVideoSafetyConfigured(VIDEO_SAFETY_CONFIG);
const VIDEO_COMMERCE_ATTRIBUTION_WINDOW_HOURS = Math.max(1, Math.min(168,
  Number(process.env.VIDEO_COMMERCE_ATTRIBUTION_WINDOW_HOURS || 24) || 24));
const VIDEO_MEANINGFUL_WATCH_MS = Math.max(1000, Math.min(60000,
  Number(process.env.VIDEO_MEANINGFUL_WATCH_MS || 3000) || 3000));
const PAYMENT_REFUND_WEBHOOK_URL = String(process.env.PAYMENT_REFUND_WEBHOOK_URL || "").trim();
const PAYMENT_REFUND_WEBHOOK_SECRET = String(process.env.PAYMENT_REFUND_WEBHOOK_SECRET || "").trim();
const PAYMENT_REFUND_CALLBACK_SECRET = String(process.env.PAYMENT_REFUND_CALLBACK_SECRET || "").trim();
const QUEUE_WEBHOOK_SECRET = String(process.env.QUEUE_WEBHOOK_SECRET || "").trim();
const ALLOW_UNVERIFIED_MANUAL_PAYMENTS = String(process.env.ALLOW_UNVERIFIED_MANUAL_PAYMENTS || "").toLowerCase() === "true";
const HASH_PREFIX = "scrypt";
const SESSION_TTL_MS = 7 * 24 * 60 * 60 * 1000;
const SESSION_TOUCH_INTERVAL_MS = 5 * 60 * 1000;
const SESSION_ROTATION_INTERVAL_MS = 30 * 60 * 1000;
const SESSION_MAX_ACTIVE_PER_USER = 5;
const SUSPICIOUS_LOGIN_WINDOW_MS = 15 * 60 * 1000;
const SUSPICIOUS_LOGIN_MAX_FAILURES = 4;
const STEP_UP_CONTEXT_CHANGE_THRESHOLD = 2;
const SESSION_MFA_POLICY = String(process.env.SESSION_MFA_POLICY || "optional").trim().toLowerCase();
const SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL = String(process.env.SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL || "").trim();
const SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET = String(process.env.SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET || "").trim();
const ACCOUNT_RECOVERY_SECRET = String(process.env.ACCOUNT_RECOVERY_SECRET || "").trim();
const ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL = String(process.env.ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL || "").trim();
const ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET = String(process.env.ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET || "").trim();
const ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_ID = String(process.env.ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_ID || "").trim();
const ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_SECRET = String(process.env.ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_SECRET || "").trim();
const ACCOUNT_RECOVERY_CODE_TTL_MS = 10 * 60 * 1000;
const ACCOUNT_RECOVERY_MAX_ATTEMPTS = 5;
const ADMIN_SEED_USERNAME = String(process.env.ADMIN_SEED_USERNAME || "admin").trim();
const ADMIN_SEED_FULL_NAME = String(process.env.ADMIN_SEED_FULL_NAME || "WILHARD MMBANDO").trim();
const ADMIN_SEED_PASSWORD = process.env.ADMIN_SEED_PASSWORD || "";
const MODERATOR_SEED_PASSWORD = process.env.MODERATOR_SEED_PASSWORD || "";
const ADMIN_SEED = {
  username: ADMIN_SEED_USERNAME || "admin",
  fullName: ADMIN_SEED_FULL_NAME || "WILHARD MMBANDO",
  password: ADMIN_SEED_PASSWORD || "Admin1234",
  phoneNumber: "255700000000",
  nationalId: "ADMIN001",
  primaryCategory: "wanawake",
  role: "admin"
};
const MODERATOR_SEED = {
  username: "moderator",
  password: MODERATOR_SEED_PASSWORD || "Moderator1234",
  phoneNumber: "255700000001",
  nationalId: "MOD001",
  primaryCategory: "wanawake",
  role: "moderator"
};
const DEFAULT_CATEGORIES = [
  { value: "wanawake", label: "WANAWAKE" },
  { value: "wanawake-magauni", label: "Magauni" },
  { value: "wanawake-sketi", label: "Sketi" },
  { value: "wanawake-blouse", label: "Blouse" },
  { value: "wanawake-suruali", label: "Suruali" },
  { value: "wanawake-seti", label: "Seti" },
  { value: "wanawake-underwear", label: "Underwear" },
  { value: "wanawake-vitenge", label: "Vitenge" },
  { value: "wanawake-bazin", label: "Bazin" },
  { value: "wanawake-bazee", label: "Bazee" },
  { value: "wanawake-lace", label: "Lace" },
  { value: "wanawake-kanga", label: "Kanga" },
  { value: "wanawake-vikoi", label: "Vikoi" },
  { value: "wanawake-mitandio", label: "Mitandio" },
  { value: "wanawake-vijora", label: "Vijora" },
  { value: "wanawake-madera", label: "Madera" },
  { value: "wanawake-baibui", label: "Baibui" },
  { value: "wanawake-hijabu", label: "Hijabu" },
  { value: "wanawake-abaya", label: "Abaya" },
  { value: "wanawake-shungi", label: "Shungi" },
  { value: "wanawake-crop-top", label: "Crop top" },
  { value: "wanaume", label: "WANAUME" },
  { value: "wanaume-mashati", label: "Mashati" },
  { value: "wanaume-t-shirt", label: "T-shirt" },
  { value: "wanaume-sweater", label: "Sweater" },
  { value: "wanaume-koti", label: "Koti" },
  { value: "wanaume-jacket", label: "Jacket" },
  { value: "wanaume-tracksuit", label: "Tracksuit" },
  { value: "wanaume-suruali-kitambaa", label: "Suruali-kitambaa" },
  { value: "wanaume-jeans", label: "Jeans" },
  { value: "wanaume-suti", label: "Suti" },
  { value: "wanaume-boxer", label: "Boxer" },
  { value: "wanaume-crocs", label: "Crocs" },
  { value: "sherehe", label: "SHEREHE" },
  { value: "sherehe-mavazi", label: "Mavazi ya sherehe" },
  { value: "sherehe-viatu", label: "Viatu vya sherehe" },
  { value: "sherehe-accessories", label: "Accessories za sherehe" },
  { value: "casual", label: "CASUAL" },
  { value: "casual-mavazi", label: "Mavazi ya casual" },
  { value: "casual-viatu", label: "Viatu vya casual" },
  { value: "casual-kila-siku", label: "Seti za kila siku" },
  { value: "watoto", label: "WATOTO" },
  { value: "watoto-wavulana", label: "Wavulana" },
  { value: "watoto-wasichana", label: "Wasichana" },
  { value: "watoto-viatu-vya-watoto", label: "Viatu vya watoto" },
  { value: "watoto-seti-za-watoto", label: "Seti za watoto" },
  { value: "viatu", label: "VIATU" },
  { value: "viatu-sneakers", label: "Sneakers" },
  { value: "viatu-sandals", label: "Sandals" },
  { value: "viatu-high-heels", label: "High heels" },
  { value: "viatu-boots", label: "Boots" },
  { value: "viatu-vikali", label: "Viatu vikali" },
  { value: "viatu-raba-kali", label: "Raba kali" },
  { value: "viatu-miguu-mikali", label: "Miguu mikali" },
  { value: "viatu-official", label: "Official" },
  { value: "vyombo", label: "VYOMBO" },
  { value: "vyombo-sufuria", label: "Sufuria" },
  { value: "vyombo-sahani", label: "Sahani" },
  { value: "vyombo-vikombe", label: "Vikombe" },
  { value: "vyombo-seti", label: "Seti za vyombo" },
  { value: "electronics", label: "ELECTRONICS" },
  { value: "electronics-simu", label: "Simu" },
  { value: "electronics-desktop", label: "Desktop" },
  { value: "electronics-radio", label: "Radio" },
  { value: "electronics-tv", label: "Tv" },
  { value: "electronics-laptop", label: "Laptop" },
  { value: "vitu-used", label: "VITU USED" },
  { value: "accessories", label: "ACCESSORIES" },
  { value: "accessories-mabegi", label: "Mabegi" },
  { value: "accessories-mikanda", label: "Mikanda" },
  { value: "accessories-kofia", label: "Kofia" },
  { value: "accessories-saa", label: "Saa" }
];
const ALLOWED_ROLES = ["buyer", "seller", "admin", "moderator"];
const ALLOWED_PRODUCT_STATUSES = ["pending", "approved", "rejected"];
const ALLOWED_ORDER_STATUSES = ["placed", "paid", "confirmed", "processing", "shipped", "delivered", "disputed", "cancelled"];
const ALLOWED_PAYMENT_STATUSES = ["pending", "paid", "failed", "cancelled", "refunded"];
const ALLOWED_USER_STATUSES = ["active", "suspended", "banned", "flagged", "deactivated"];
const ALLOWED_REPORT_STATUSES = ["open", "reviewed", "resolved"];
const ALLOWED_REPORT_TARGETS = ["user", "product"];
const ALLOWED_NOTIFICATION_TYPES = ["message", "request", "order", "offer", "follow", "content", "demand", "crypto-device-register", "crypto-device-approve", "crypto-device-revoke"];
const ALLOWED_CONTENT_VISIBILITY = ["public", "followers", "private"];
const ALLOWED_PROMOTION_TYPES = ["starter_day", "boost_3day", "growth_7day", "premium_14day", "boost", "featured", "category_boost", "pin_top"];
const ALLOWED_PROMOTION_STATUSES = ["pending", "active", "rejected", "expired", "disabled"];
const ALLOWED_IDENTITY_DOCUMENT_TYPES = ["NIDA", "VOTER_ID"];
const ALLOWED_VERIFICATION_STATUSES = ["unverified", "pending", "verified", "rejected"];
const PROMOTION_CONFIG = {
  starter_day: { amount: 1000, durationDays: 1, label: "1 day visibility" },
  boost_3day: { amount: 3000, durationDays: 3, label: "3 day visibility" },
  growth_7day: { amount: 7000, durationDays: 7, label: "7 day visibility" },
  premium_14day: { amount: 14000, durationDays: 14, label: "14 day visibility" },
  boost: { amount: 5000, durationDays: 3, label: "Boost Product" },
  featured: { amount: 10000, durationDays: 7, label: "Featured Section" },
  category_boost: { amount: 7000, durationDays: 5, label: "Category Boost" },
  pin_top: { amount: 12000, durationDays: 2, label: "Pin To Top" }
};
const MAX_IMAGE_COUNT = 5;
const MAX_IMAGE_SIZE_MB = 8;
const MAX_IMAGE_BINARY_BYTES = MAX_PRODUCT_IMAGE_BYTES;
const MAX_DATA_URL_LENGTH = Math.ceil(MAX_IMAGE_BINARY_BYTES * 1.37) + 256;
const ALLOWED_DATA_IMAGE_MIME_TYPES = new Set(["image/jpeg", "image/png", "image/webp", "image/avif", "image/gif"]);
const MAX_REQUEST_BODY_BYTES = 16 * 1024 * 1024;
const MAX_BACKUP_FILES = 5;
const RATE_LIMIT_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_BUCKETS = 5000;
const SHUTDOWN_GRACE_MS = Math.max(5000, Math.min(Number(process.env.SHUTDOWN_GRACE_MS || 25000) || 25000, 29000));
const serverLifecycle = {
  phase: "starting",
  startedAt: new Date().toISOString(),
  readyAt: "",
  drainingAt: ""
};
let shutdownPromise = null;
const PRODUCT_IMAGE_METADATA_QUEUE_LIMIT = 100;
const PRODUCT_IMAGE_METADATA_CONCURRENCY = 2;
const PRODUCT_IMAGE_METADATA_SEEN_LIMIT = 5000;
const PRODUCT_IMAGE_METADATA_RETRY_MS = 6 * 60 * 60 * 1000;
const productImageMetadataQueue = [];
const productImageMetadataSeen = new Map();
let productImageMetadataBackfillRunning = false;
const BUYER_CANCEL_WINDOW_MS = 48 * 60 * 60 * 1000;
const DELIVERY_CONFIRM_WINDOW_MS = Math.max(24 * 60 * 60 * 1000, Math.min(Number(process.env.DELIVERY_CONFIRM_WINDOW_MS || 7 * 24 * 60 * 60 * 1000) || 7 * 24 * 60 * 60 * 1000, 30 * 24 * 60 * 60 * 1000));
const DELIVERY_DISPUTE_WINDOW_MS = Math.max(24 * 60 * 60 * 1000, Math.min(Number(process.env.DELIVERY_DISPUTE_WINDOW_MS || 48 * 60 * 60 * 1000) || 48 * 60 * 60 * 1000, 14 * 24 * 60 * 60 * 1000));
const COMMERCE_RESERVATION_SWEEP_INTERVAL_MS = Math.max(30 * 1000, Math.min(Number(process.env.COMMERCE_RESERVATION_SWEEP_INTERVAL_MS || 5 * 60 * 1000) || 5 * 60 * 1000, 60 * 60 * 1000));
const COMMERCE_RESERVATION_SWEEP_BATCH_SIZE = Math.max(1, Math.min(500, Number(process.env.COMMERCE_RESERVATION_SWEEP_BATCH_SIZE || 100) || 100));
let commerceReservationSweepTimer = null;
let commerceReservationSweepRunning = false;
const configuredConversationAckRetentionDays = Number(process.env.CONVERSATION_ACK_RETENTION_DAYS || 30);
const CONVERSATION_ACK_RETENTION_DAYS = Number.isInteger(configuredConversationAckRetentionDays)
  ? Math.max(7, Math.min(365, configuredConversationAckRetentionDays)) : 30;
const CONVERSATION_ACK_SWEEP_INTERVAL_MS = 15 * 60 * 1000;
let conversationAckSweepTimer = null;
let conversationAckSweepRunning = false;
const PAYMENT_REFUND_SWEEP_INTERVAL_MS = Math.max(15 * 1000, Math.min(Number(process.env.PAYMENT_REFUND_SWEEP_INTERVAL_MS || 60 * 1000) || 60 * 1000, 30 * 60 * 1000));
const PAYMENT_REFUND_SWEEP_BATCH_SIZE = Math.max(1, Math.min(100, Number(process.env.PAYMENT_REFUND_SWEEP_BATCH_SIZE || 20) || 20));
const PAYMENT_REFUND_WORKER_ID = `${process.env.RENDER_INSTANCE_ID || process.pid}:refunds`;
let paymentRefundSweepTimer = null;
let paymentRefundSweepRunning = false;
const MIN_PASSWORD_LENGTH = 12;
const WHATSAPP_VERIFICATION_CODE_TTL_MS = 10 * 60 * 1000;
const WHATSAPP_VERIFICATION_PREVIEW_MODE = NODE_ENV !== "production";
const WHATSAPP_VERIFICATION_MAX_ATTEMPTS = 5;
const RATE_LIMIT_RULES = {
  "/api/auth/login": { limit: 10, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/auth/admin-login": { limit: 8, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/auth/signup": { limit: 6, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/auth/recovery/request": { limit: 4, windowMs: 15 * 60 * 1000 },
  "/api/auth/recovery/complete": { limit: 8, windowMs: 15 * 60 * 1000 },
  "/api/auth/recover-password": { limit: 2, windowMs: 15 * 60 * 1000 },
  "/api/products": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/feed/rediscovery": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages": { limit: 24, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/read": { limit: 40, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/receipts": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/device-events/poll": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/device-events/ack": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/push/subscription": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/push/mute": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/push/mute/state": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/push/archive": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/push/archive/state": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/push/archive/list": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/orders": { limit: 12, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/orders/reservations": { limit: 12, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/reviews": { limit: 10, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/promotions": { limit: 8, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/reports": { limit: 8, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/reports": { limit: 8, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/admin/reports/evidence": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/messages/reports/files": { limit: 12, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/admin/reports/files": { limit: 20, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/client-events": { limit: 20, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/growth/shares": { limit: 60, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/growth/events": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/search-demand": { limit: 18, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/opportunities": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/users/me/whatsapp/request-change": { limit: 6, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/users/me/whatsapp/verify-change": { limit: 12, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/users/me/locale-preference": { limit: 20, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/media/videos/direct-upload": { limit: 6, windowMs: 15 * 60 * 1000 }
};
const STORE_TABLE_COUNT = 13;
const PRODUCT_LIST_STORE_TABLES = Object.freeze(["users", "sessions"]);
const SESSION_ONLY_STORE_TABLES = Object.freeze(["sessions"]);

const READ_RATE_LIMIT_RULES = {
  "/api/products": { limit: 240, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/feed/rediscovery": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/bootstrap": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/auth/session": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/global-context": { limit: 180, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/users/me/locale-preference": { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/analytics/summary": { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS },
  "/api/opportunities": { limit: 60, windowMs: RATE_LIMIT_WINDOW_MS }
};
const rateLimitStore = new Map();
const suspiciousLoginStore = new Map();
const CLIENT_EVENT_DEDUPE_TTL_MS = Math.max(1000, Math.min(Number(process.env.CLIENT_EVENT_DEDUPE_TTL_MS || 30000) || 30000, 10 * 60 * 1000));
const CLIENT_EVENT_DEDUPE_MAX_KEYS = Math.max(1000, Math.min(Number(process.env.CLIENT_EVENT_DEDUPE_MAX_KEYS || 50000) || 50000, 500000));
const CLIENT_EVENT_BOT_DROP_ENABLED = String(process.env.CLIENT_EVENT_BOT_DROP_ENABLED || "true").toLowerCase() !== "false";
const recentClientEventDedupeKeys = new Map();
const AUTOMATION_USER_AGENT_PATTERN = /\b(bot|crawler|spider|scraper|curl|wget|python-requests|httpclient|headlesschrome|phantomjs|selenium|playwright)\b/i;
const liveClients = new Map();
const realtimeBootId = crypto.randomUUID();
let messageEventSubscription = null;
let messageDispatchWorker = null;
let conversationMetricsWorker = null;
const readConversationOperationsHealth=require('./conversation-operations-health').createConversationOperationsHealth({getStore:()=>postgresStore});
let webPushWorker = null;
let encryptedMediaStorage = null;
let reportFileStorage = null;
let encryptedMediaCleanup = null;
const encryptedMediaEnabled = () => ['WINGA_ENCRYPTED_CONVERSATIONS_ENABLED','WINGA_CRYPTO_DEVICES_ENABLED','WINGA_MLS_CANDIDATE_ENABLED','WINGA_ENCRYPTED_MEDIA_ENABLED'].every(key=>process.env[key]==='true');
function getEncryptedMediaStorage() {
  if(!encryptedMediaStorage)encryptedMediaStorage=createPrivateMediaStorage({authorize:(context,object,action)=>postgresStore.authorizeEncryptedMedia(context,object,action)});
  return encryptedMediaStorage;
}
function getReportFileStorage() {
  if(!reportFileStorage)reportFileStorage=createPrivateMediaStorage({purpose:'report-evidence',
    authorize:(context,object,action)=>postgresStore.authorizeReportFile(context,object,action)});
  return reportFileStorage;
}
const postgresStore = DATABASE_URL
  ? createPostgresStore({
    databaseUrl: DATABASE_URL,
    ssl: DATABASE_SSL
  })
  : null;
const CONFIGURED_ALLOWED_ORIGINS = String(process.env.ALLOWED_ORIGINS || "")
  .split(",")
  .map((origin) => origin.trim())
  .filter(Boolean);
const handleLegacyPublicMedia = createLegacyPublicMediaHandler({
  enabled: process.env.WINGA_LEGACY_PUBLIC_R2_READ_ENABLED === "true",
  authorize: (name) => {
    if (!postgresStore) throw new Error("LEGACY_MEDIA_DATABASE_REQUIRED");
    return postgresStore.authorizeLegacyPublicMedia(name);
  },
  readLocal: (name) => MEDIA_STORAGE_POLICY.remoteOnly ? null : readLegacyLocalMedia(UPLOADS_DIR, name),
  onOutcome: (result) => logStructuredEvent(result.status >= 500 ? "warn" : "info", "legacy_public_media_read", result)
});
const handleLegacyUploadCompatibility = createLegacyUploadCompatibilityHandler({
  enabled: process.env.WINGA_LEGACY_UPLOADS_R2_COMPAT_ENABLED === "true",
  authorize: (name) => {
    if (!postgresStore) throw new Error("LEGACY_MEDIA_DATABASE_REQUIRED");
    return postgresStore.authorizeLegacyUploadCompatibility(name);
  },
  onOutcome: (result) => logStructuredEvent(result.status >= 500 ? "warn" : "info", "legacy_upload_compatibility_read", result)
});
const ALLOW_LOCAL_DATA_STORE_IN_PRODUCTION = String(process.env.ALLOW_LOCAL_DATA_STORE_IN_PRODUCTION || "").toLowerCase() === "true";
const ALLOW_DEFAULT_ORIGIN_FALLBACK = String(process.env.ALLOW_DEFAULT_ORIGIN_FALLBACK || "").toLowerCase() === "true";
const TRUST_PROXY_HEADERS = String(process.env.TRUST_PROXY_HEADERS || "").toLowerCase() === "true";
const ALLOW_LEGACY_BEARER_AUTH = NODE_ENV !== "production"
  && String(process.env.ALLOW_LEGACY_BEARER_AUTH || "true").toLowerCase() !== "false";
const SAFE_IMAGE_PLACEHOLDER_PATH = "/share-og.svg";
const DEFAULT_BOOTSTRAP_PRODUCT_LIMIT = 12;
const MAX_BOOTSTRAP_PRODUCT_LIMIT = 24;
const MAX_API_PRODUCT_LIMIT = 50;
const PUBLIC_PRODUCT_CACHE_TTL_SECONDS = Math.max(15, Math.min(Number(process.env.PRODUCT_FEED_CACHE_TTL_SECONDS || 20) || 20, 30));
const AUTH_COOKIE_NAME = "winga_auth";
const CSRF_COOKIE_NAME = "winga_csrf";
const CSRF_TOKEN_TTL_MS = 2 * 60 * 60 * 1000;
const STRICT_TRANSPORT_SECURITY_HEADER = "max-age=31536000; includeSubDomains; preload";
const RAW_CSRF_SECRET = String(process.env.CSRF_SECRET || "").trim();
const AUTH_COOKIE_SAMESITE = normalizeCookieSameSite(process.env.AUTH_COOKIE_SAMESITE || "Lax");
const DEVELOPMENT_CSRF_SECRET = "winga-development-csrf-secret";
const CSRF_SECRET = NODE_ENV === "production" ? RAW_CSRF_SECRET : (RAW_CSRF_SECRET || DEVELOPMENT_CSRF_SECRET);
let requestSequence = 0;
let commerceOpportunityRefreshPromise = null;
let commerceOpportunityLastRefreshAt = 0;
const COMMERCE_OPPORTUNITY_REFRESH_INTERVAL_MS = 30 * 1000;

function getCommerceAudience(session, anonymousReference = "") {
  const audienceType = session?.username ? "user" : "session";
  const reference = session?.username || sanitizePlainText(anonymousReference, 200);
  const audienceKey = buildAudienceKey(audienceType, reference, CSRF_SECRET);
  return {
    audienceType,
    audienceKey,
    sessionId: audienceType === "session" ? audienceKey : ""
  };
}

function runCommerceLearningTask(label, task) {
  Promise.resolve().then(task).catch((error) => {
    console.warn(`[WINGA] Commerce learning ${label} failed open.`, error?.message || error);
  });
}

async function refreshCommerceOpportunities(options = {}) {
  if (!postgresStore?.readCommerceOpportunityCandidates || !postgresStore?.upsertCommerceOpportunities) {
    return { received: 0, upserted: 0 };
  }
  const now = Date.now();
  if (!options.force && now - commerceOpportunityLastRefreshAt < COMMERCE_OPPORTUNITY_REFRESH_INTERVAL_MS) {
    return { skipped: true };
  }
  if (commerceOpportunityRefreshPromise) return commerceOpportunityRefreshPromise;
  commerceOpportunityRefreshPromise = (async () => {
    const candidates = await postgresStore.readCommerceOpportunityCandidates(200);
    const opportunities = buildCommerceOpportunities(candidates, { now: new Date() });
    const result = await postgresStore.upsertCommerceOpportunities(opportunities);
    commerceOpportunityLastRefreshAt = Date.now();
    return result;
  })().finally(() => {
    commerceOpportunityRefreshPromise = null;
  });
  return commerceOpportunityRefreshPromise;
}

function scheduleCommerceOutcomeAttribution({ session, anonymousReference = "", productId = "", outcomeType = "", orderId = "", messageId = "", metadata = {} } = {}) {
  if (!postgresStore?.attributeFeedExposureOutcome || !productId || !outcomeType) return;
  const audience = getCommerceAudience(session, anonymousReference);
  if (!audience.audienceKey) return;
  runCommerceLearningTask("outcome attribution", async () => {
    const tasks = [postgresStore.attributeFeedExposureOutcome({
      ...audience,
      productId,
      outcomeType,
      orderId,
      messageId,
      metadata
    })];
    if (session?.username && postgresStore.attributeIntelligenceDecisionOutcome) {
      tasks.push(postgresStore.attributeIntelligenceDecisionOutcome({
        userId: session.username,
        productId,
        outcomeType,
        sourceEntityType: orderId ? "order" : (messageId ? "message" : "product_action"),
        sourceEntityKey: orderId || messageId || `${outcomeType}:${productId}`,
        metadata
      }));
    }
    await Promise.allSettled(tasks);
  });
}

function normalizeCookieSameSite(value = "Lax") {
  const normalized = String(value || "Lax").trim().toLowerCase();
  if (normalized === "strict") return "Strict";
  if (normalized === "none") return "None";
  return "Lax";
}

function validateRuntimeConfiguration() {
  const warnings = [];
  const errors = [];

  if (NODE_ENV === "production") {
    if (!DATABASE_URL && !ALLOW_LOCAL_DATA_STORE_IN_PRODUCTION) {
      errors.push("DATABASE_URL is required in production unless ALLOW_LOCAL_DATA_STORE_IN_PRODUCTION=true is set intentionally.");
    }
    if (!CONFIGURED_ALLOWED_ORIGINS.length && !ALLOW_DEFAULT_ORIGIN_FALLBACK) {
      errors.push("ALLOWED_ORIGINS must be configured in production unless ALLOW_DEFAULT_ORIGIN_FALLBACK=true is explicitly allowed.");
    }
    if (ADMIN_SEED_PASSWORD && ADMIN_SEED_PASSWORD === "Admin1234") {
      errors.push("ADMIN_SEED_PASSWORD must not use the default seed password in production.");
    }
    if (MODERATOR_SEED_PASSWORD && MODERATOR_SEED_PASSWORD === "Moderator1234") {
      errors.push("MODERATOR_SEED_PASSWORD must not use the default seed password in production.");
    }
    if (DATABASE_URL && !DATABASE_SSL) {
      warnings.push("DATABASE_SSL is disabled while DATABASE_URL is configured in production.");
    }
    if (!ADMIN_SEED_PASSWORD) {
      warnings.push("ADMIN_SEED_PASSWORD is not configured in production. Default staff credentials remain active until this is set.");
    }
    if (!MODERATOR_SEED_PASSWORD) {
      warnings.push("MODERATOR_SEED_PASSWORD is not configured in production. Default moderator credentials remain active until this is set.");
    }
    if (!PAYMENT_WEBHOOK_SECRET && !ALLOW_UNVERIFIED_MANUAL_PAYMENTS) {
      errors.push("PAYMENT_WEBHOOK_SECRET is required in production unless ALLOW_UNVERIFIED_MANUAL_PAYMENTS=true is explicitly allowed.");
    } else if (PAYMENT_WEBHOOK_SECRET && PAYMENT_WEBHOOK_SECRET.length < 32) {
      errors.push("PAYMENT_WEBHOOK_SECRET must be at least 32 characters in production.");
    }
    if (!PAYMENT_REFUND_WEBHOOK_URL || !PAYMENT_REFUND_WEBHOOK_SECRET || !PAYMENT_REFUND_CALLBACK_SECRET) {
      warnings.push("Automated payment refunds are disabled until refund webhook URL, delivery secret, and callback secret are configured.");
    } else if (!/^https:\/\//i.test(PAYMENT_REFUND_WEBHOOK_URL)) {
      errors.push("PAYMENT_REFUND_WEBHOOK_URL must use HTTPS in production.");
    }
    if (PAYMENT_REFUND_WEBHOOK_URL && PAYMENT_REFUND_WEBHOOK_SECRET && PAYMENT_REFUND_CALLBACK_SECRET) {
      if (PAYMENT_REFUND_WEBHOOK_SECRET.length < 32 || PAYMENT_REFUND_CALLBACK_SECRET.length < 32) {
        errors.push("Payment refund delivery and callback secrets must each be at least 32 characters in production.");
      }
      if (PAYMENT_REFUND_WEBHOOK_SECRET === PAYMENT_REFUND_CALLBACK_SECRET) {
        errors.push("Payment refund delivery and callback secrets must be distinct.");
      }
    }
    if (!RAW_CSRF_SECRET) {
      errors.push("CSRF_SECRET is required in production. Set a high-entropy secret that is separate from admin, session, and webhook secrets.");
    } else if (RAW_CSRF_SECRET.length < 32) {
      errors.push("CSRF_SECRET must be at least 32 characters in production.");
    }
    if (!ACCOUNT_RECOVERY_SECRET || ACCOUNT_RECOVERY_SECRET.length < 32) {
      warnings.push("Account recovery is disabled until ACCOUNT_RECOVERY_SECRET is configured with at least 32 characters.");
    }
    if (!ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL || !ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET) {
      warnings.push("Account recovery delivery is disabled until its webhook URL and secret are configured.");
    }
    if (Boolean(ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_ID) !== Boolean(ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_SECRET)) {
      warnings.push("Account recovery Cloudflare Access service-token configuration is incomplete.");
    }
    if (!CLOUDFLARE_STREAM_CLIENT.isConfigured() || !CLOUDFLARE_STREAM_CONFIG.webhookSecret || !CLOUDFLARE_STREAM_CONFIG.customerCode) {
      warnings.push("Video uploads are disabled until Cloudflare Stream configuration is complete.");
    }
    const hasAnyVideoSafetySetting = Boolean(
      VIDEO_SAFETY_CONFIG.scanUrl || VIDEO_SAFETY_CONFIG.callbackUrl
      || VIDEO_SAFETY_CONFIG.deliverySecret || VIDEO_SAFETY_CONFIG.callbackSecret
    );
    if (hasAnyVideoSafetySetting && !VIDEO_SAFETY_ENABLED) {
      warnings.push("Automated video safety is disabled because its HTTPS URLs or distinct 32-character secrets are incomplete.");
    }    if (String(process.env.AUTH_COOKIE_SAMESITE || "").trim().toLowerCase() === "none" && !TRUST_PROXY_HEADERS) {
      warnings.push("AUTH_COOKIE_SAMESITE=None is enabled. Only use this for an intentional cross-site frontend/API deployment with HTTPS.");
    }
  } else {
    if (!DATABASE_URL) {
      warnings.push("Backend is running on the local file store. This is acceptable for dev/test but not ideal for broader rollout.");
    }
    if (!CONFIGURED_ALLOWED_ORIGINS.length) {
      warnings.push("ALLOWED_ORIGINS is not configured. Default same-host / localhost behavior is active.");
    }
  }

  return {
    warnings,
    errors,
    storageMode: DATABASE_URL ? "postgres" : "local-file"
  };
}

const runtimeConfiguration = validateRuntimeConfiguration();
if (runtimeConfiguration.errors.length) {
  console.error("[WING] runtime configuration errors", runtimeConfiguration.errors);
  console.error("[WING] runtime configuration summary", {
    environment: NODE_ENV,
    storageMode: runtimeConfiguration.storageMode,
    hasDatabaseUrl: Boolean(DATABASE_URL),
    databaseSsl: DATABASE_SSL,
    allowedOriginsCount: CONFIGURED_ALLOWED_ORIGINS.length,
    hasAdminSeedPassword: Boolean(ADMIN_SEED_PASSWORD),
    hasModeratorSeedPassword: Boolean(MODERATOR_SEED_PASSWORD),
    hasCsrfSecret: Boolean(RAW_CSRF_SECRET),
    hasPaymentWebhookSecret: Boolean(PAYMENT_WEBHOOK_SECRET),
    allowUnverifiedManualPayments: ALLOW_UNVERIFIED_MANUAL_PAYMENTS,
    allowLocalDataStoreInProduction: ALLOW_LOCAL_DATA_STORE_IN_PRODUCTION,
    allowDefaultOriginFallback: ALLOW_DEFAULT_ORIGIN_FALLBACK
  });
  throw new Error(`Runtime configuration invalid:\n- ${runtimeConfiguration.errors.join("\n- ")}`);
}

function getSeedUsersForEnvironment() {
  return [ADMIN_SEED, MODERATOR_SEED];
}

function normalizeClientIp(value = "") {
  let candidate = String(value || "").trim();
  if (!candidate) {
    return "";
  }
  if (candidate.startsWith("::ffff:")) {
    candidate = candidate.slice(7);
  }
  if (/^\d{1,3}(?:\.\d{1,3}){3}:\d+$/.test(candidate)) {
    candidate = candidate.split(":")[0];
  }
  candidate = candidate.replace(/^\[|\]$/g, "");
  return /^[a-f0-9:.]+$/i.test(candidate) ? candidate.slice(0, 64) : "";
}

function ensureLocalArtifacts() {
  if (MEDIA_STORAGE_POLICY.remoteOnly) throw new Error("MEDIA_REMOTE_LOCAL_STORE_DISABLED");
  if (!fs.existsSync(DATA_DIR)) {
    fs.mkdirSync(DATA_DIR, { recursive: true });
  }

  if (!fs.existsSync(BACKUP_DIR)) {
    fs.mkdirSync(BACKUP_DIR, { recursive: true });
  }

  if (!fs.existsSync(UPLOADS_DIR)) {
    fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  }

  if (!fs.existsSync(DATA_FILE)) {
    const seededUsers = getSeedUsersForEnvironment().map((seedUser) => ({
      ...seedUser,
      password: createPasswordHash(seedUser.password),
      createdAt: new Date().toISOString()
    }));
    try {
      fs.writeFileSync(DATA_FILE, JSON.stringify({
        categories: DEFAULT_CATEGORIES,
        users: seededUsers,
        products: [],
        sessions: [],
        orders: [],
        payments: [],
        messages: [],
        notifications: [],
        promotions: [],
        reviews: [],
        reports: [],
        moderationActions: [],
        settings: {
          heroSectionVisible: false,
          standaloneShowcaseVisible: false,
          splashScreenVisible: true,
          sessionExpiryMinutes: 120,
          cachePolicy: "balanced",
          requireExplicitSignOut: true,
          messageReviewRequiresReason: true
        }
      }, null, 2), { flag: "wx", mode: 0o600 });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }
  }
}

function createRequestId() {
  requestSequence = (requestSequence + 1) % 1000000000;
  return `req-${Date.now().toString(36)}-${requestSequence.toString(36)}`;
}

function getMemoryUsageSnapshot() {
  const usage = process.memoryUsage();
  return {
    rssMb: Number((usage.rss / (1024 * 1024)).toFixed(1)),
    heapUsedMb: Number((usage.heapUsed / (1024 * 1024)).toFixed(1)),
    heapTotalMb: Number((usage.heapTotal / (1024 * 1024)).toFixed(1)),
    externalMb: Number((usage.external / (1024 * 1024)).toFixed(1))
  };
}

function logStructuredEvent(level, event, detail = {}) {
  const payload = {
    level,
    event,
    time: new Date().toISOString(),
    ...detail
  };
  const line = JSON.stringify(payload);
  if (level === "error") {
    console.error(line);
    return;
  }
  if (level === "warn") {
    console.warn(line);
    return;
  }
  console.log(line);
}

function logRouteSummary(meta, extra = {}) {
  logStructuredEvent("info", "route_summary", {
    requestId: meta.requestId,
    route: meta.route,
    method: meta.method,
    durationMs: Date.now() - meta.startedAt,
    statusCode: meta.statusCode || 200,
    cfRay: meta.cfRay || "",
    memory: getMemoryUsageSnapshot(),
    ...extra
  });
}

function logRouteMemoryStage(meta, stage, extra = {}) {
  logStructuredEvent("info", "route_memory_stage", {
    requestId: meta.requestId,
    route: meta.route,
    method: meta.method,
    stage,
    cfRay: meta.cfRay || "",
    memory: getMemoryUsageSnapshot(),
    ...extra
  });
}

function getBackupStatus() {
  if (postgresStore) {
    return {
      mode: "external",
      fileCount: 0,
      latestBackupAt: "",
      latestBackupName: "",
      note: "Use managed PostgreSQL backups or scheduled pg_dump snapshots."
    };
  }

  ensureLocalArtifacts();
  const backupFiles = fs.readdirSync(BACKUP_DIR)
    .map((fileName) => {
      const filePath = path.join(BACKUP_DIR, fileName);
      const stats = fs.statSync(filePath);
      return {
        fileName,
        mtimeMs: stats.mtimeMs
      };
    })
    .sort((first, second) => second.mtimeMs - first.mtimeMs);
  const latest = backupFiles[0] || null;
  return {
    mode: "local-file",
    fileCount: backupFiles.length,
    latestBackupAt: latest ? new Date(latest.mtimeMs).toISOString() : "",
    latestBackupName: latest?.fileName || "",
    note: latest
      ? "Local store backups are rolling automatically before each write."
      : "No local backup snapshot has been written yet."
  };
}

function safeConsole(method, message, details) {
  if (NODE_ENV === "production" && method !== "error" && method !== "warn") {
    return;
  }

  const logger = console[method] || console.log;
  if (details) {
    logger(message, details);
    return;
  }
  logger(message);
}

if (runtimeConfiguration.warnings.length) {
  console.warn("[WINGA] runtime configuration warnings", runtimeConfiguration.warnings);
}

function sanitizePlainText(value, maxLength = 120) {
  return String(value || "")
    .replace(/[<>"'`]/g, "")
    .replace(/[\u0000-\u001F\u007F]/g, " ")
    .replace(/\s+/g, " ")
    .trim()
    .slice(0, maxLength);
}

function normalizeVideoUploadIdempotencyKey(value) {
  const key = String(value || "").trim();
  return /^[A-Za-z0-9][A-Za-z0-9._:-]{15,159}$/.test(key) ? key : "";
}

function buildVideoUploadOperationId(sellerId, idempotencyKey) {
  const digest = crypto.createHash("sha256")
    .update(`${String(sellerId || "")}\0${String(idempotencyKey || "")}`)
    .digest("hex")
    .slice(0, 48);
  return `video-upload-${digest}`;
}

function buildVideoUploadRequestFingerprint({ fileName, contentType, fileSize } = {}) {
  return crypto.createHash("sha256")
    .update([String(fileName || "").toLowerCase(), String(contentType || "").toLowerCase(), String(fileSize || 0)].join("\n"))
    .digest("hex");
}
function normalizeIdentifier(value, maxLength = 40) {
  return sanitizePlainText(value, maxLength).toLowerCase();
}

function getAdminSeedIdentity() {
  return {
    username: normalizeIdentifier(ADMIN_SEED_USERNAME || "admin", 40) || "admin",
    fullName: sanitizePlainText(ADMIN_SEED_FULL_NAME || ADMIN_SEED.fullName || "WILHARD MMBANDO", 120) || "WILHARD MMBANDO"
  };
}

function getAdminSeedPassword() {
  return String(ADMIN_SEED_PASSWORD || ADMIN_SEED.password || "").trim();
}

const DEFAULT_APP_SETTINGS = {
  heroSectionVisible: false,
  standaloneShowcaseVisible: false,
  splashScreenVisible: true,
  sessionExpiryMinutes: 120,
  cachePolicy: "balanced",
  requireExplicitSignOut: true,
  messageReviewRequiresReason: true
};

function normalizeAppSettings(settings = {}) {
  const source = settings && typeof settings === "object" && !Array.isArray(settings) ? settings : {};
  const sessionExpiryMinutes = Number.parseInt(source.sessionExpiryMinutes, 10);
  const cachePolicy = sanitizePlainText(source.cachePolicy, 24).toLowerCase();
  return {
    heroSectionVisible: typeof source.heroSectionVisible === "boolean" ? source.heroSectionVisible : DEFAULT_APP_SETTINGS.heroSectionVisible,
    standaloneShowcaseVisible: typeof source.standaloneShowcaseVisible === "boolean" ? source.standaloneShowcaseVisible : DEFAULT_APP_SETTINGS.standaloneShowcaseVisible,
    splashScreenVisible: typeof source.splashScreenVisible === "boolean" ? source.splashScreenVisible : DEFAULT_APP_SETTINGS.splashScreenVisible,
    sessionExpiryMinutes: Number.isFinite(sessionExpiryMinutes) ? Math.max(15, Math.min(1440, sessionExpiryMinutes)) : DEFAULT_APP_SETTINGS.sessionExpiryMinutes,
    cachePolicy: ["balanced", "cache-first", "network-first"].includes(cachePolicy) ? cachePolicy : DEFAULT_APP_SETTINGS.cachePolicy,
    requireExplicitSignOut: source.requireExplicitSignOut !== false,
    messageReviewRequiresReason: source.messageReviewRequiresReason !== false,
    updatedAt: sanitizePlainText(source.updatedAt, 40),
    updatedBy: sanitizePlainText(source.updatedBy, 40)
  };
}

function buildPublicAppSettings(settings = {}) {
  const normalized = normalizeAppSettings(settings);
  return {
    heroSectionVisible: normalized.heroSectionVisible,
    standaloneShowcaseVisible: normalized.standaloneShowcaseVisible,
    splashScreenVisible: normalized.splashScreenVisible,
    sessionExpiryMinutes: normalized.sessionExpiryMinutes,
    cachePolicy: normalized.cachePolicy,
    requireExplicitSignOut: normalized.requireExplicitSignOut,
    messageReviewRequiresReason: normalized.messageReviewRequiresReason,
    updatedAt: normalized.updatedAt,
    updatedBy: normalized.updatedBy
  };
}

function validateAppSettingsPayload(payload) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "Settings payload si sahihi.";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "heroSectionVisible") && typeof payload.heroSectionVisible !== "boolean") {
    return "Hero visibility si sahihi.";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "standaloneShowcaseVisible") && typeof payload.standaloneShowcaseVisible !== "boolean") {
    return "Showcase visibility si sahihi.";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "splashScreenVisible") && typeof payload.splashScreenVisible !== "boolean") {
    return "Splash visibility si sahihi.";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "requireExplicitSignOut") && typeof payload.requireExplicitSignOut !== "boolean") {
    return "Sign-out policy si sahihi.";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "messageReviewRequiresReason") && typeof payload.messageReviewRequiresReason !== "boolean") {
    return "Message review policy si sahihi.";
  }
  if (Object.prototype.hasOwnProperty.call(payload, "sessionExpiryMinutes")) {
    const minutes = Number.parseInt(payload.sessionExpiryMinutes, 10);
    if (!Number.isFinite(minutes) || minutes < 15 || minutes > 1440) {
      return "Session expiry lazima iwe kati ya dakika 15 na 1440.";
    }
  }
  if (Object.prototype.hasOwnProperty.call(payload, "cachePolicy")) {
    const cachePolicy = sanitizePlainText(payload.cachePolicy, 24).toLowerCase();
    if (!["balanced", "cache-first", "network-first"].includes(cachePolicy)) {
      return "Cache policy si sahihi.";
    }
  }
  return "";
}

function syncConfiguredAdminCredentials(store) {
  const nextStore = {
    ...store,
    users: Array.isArray(store?.users) ? [...store.users] : []
  };
  const adminIdentity = getAdminSeedIdentity();
  const adminPassword = getAdminSeedPassword();
  if (!adminPassword) {
    return { store: nextStore, didChange: false };
  }

  const adminIndex = nextStore.users.findIndex((user) => {
    const normalizedUsername = normalizeIdentifier(user?.username || "", 40);
    const normalizedFullName = normalizeIdentifier(user?.fullName || "", 120);
    return user?.role === "admin"
      || normalizedUsername === adminIdentity.username
      || normalizedFullName === normalizeIdentifier(ADMIN_SEED_FULL_NAME || "", 120)
      || normalizedUsername === "admin";
  });

  const adminRecord = normalizeUserRecord({
    ...(adminIndex >= 0 ? nextStore.users[adminIndex] : {}),
    username: adminIdentity.username,
    fullName: adminIdentity.fullName,
    role: "admin",
    password: createPasswordHash(adminPassword)
  });

  if (adminIndex >= 0) {
    const before = JSON.stringify(nextStore.users[adminIndex] || {});
    const after = JSON.stringify(adminRecord);
    if (before !== after) {
      nextStore.users[adminIndex] = adminRecord;
      return { store: nextStore, didChange: true };
    }
    return { store: nextStore, didChange: false };
  }

  nextStore.users.unshift(adminRecord);
  return { store: nextStore, didChange: true };
}

function normalizeOptionalPrice(value) {
  if (value == null) {
    return null;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return null;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
  }
  const parsed = Number(value);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

function slugifyCategoryLabel(label) {
  return String(label || "")
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 40);
}

function normalizeCategoryLabelText(label) {
  return String(label || "").trim().replace(/\s+/g, " ");
}

function formatTopCategoryLabel(label) {
  return normalizeCategoryLabelText(label).toUpperCase();
}

function formatSubcategoryLabel(label) {
  const normalized = normalizeCategoryLabelText(label).toLowerCase();
  return normalized ? `${normalized.charAt(0).toUpperCase()}${normalized.slice(1)}` : "";
}

function normalizeCategoryEntry(entry) {
  const rawLabel = typeof entry?.label === "string" ? entry.label.trim() : "";
  const rawValue = typeof entry?.value === "string" ? entry.value.trim() : "";
  const value = slugifyCategoryLabel(rawValue || rawLabel);
  const fallbackLabel = value.replace(/-/g, " ");
  const label = value.includes("-")
    ? formatSubcategoryLabel(rawLabel || fallbackLabel)
    : formatTopCategoryLabel(rawLabel || fallbackLabel);

  if (!value || !label) {
    return null;
  }

  return {
    value,
    label,
    createdAt: entry?.createdAt || new Date().toISOString()
  };
}

function mergeCategories(...categoryLists) {
  const categoryMap = new Map();
  [...DEFAULT_CATEGORIES, ...categoryLists.flat()]
    .map(normalizeCategoryEntry)
    .filter(Boolean)
    .forEach((category) => {
      if (!categoryMap.has(category.value)) {
        categoryMap.set(category.value, category);
      }
    });
  return Array.from(categoryMap.values());
}

function readLegacyStore() {
  ensureLocalArtifacts();
  const parsed = JSON.parse(fs.readFileSync(DATA_FILE, "utf8"));
  const users = syncConfiguredAdminIdentity(Array.isArray(parsed.users) ? parsed.users.map(normalizeUserRecord) : []);
  getSeedUsersForEnvironment().forEach((seedUser) => {
    if (!users.find((user) => user.username === seedUser.username)) {
      users.unshift({
        ...seedUser,
        password: createPasswordHash(seedUser.password),
        createdAt: new Date().toISOString()
      });
    }
  });
  const products = Array.isArray(parsed.products) ? parsed.products : [];
  const sessions = Array.isArray(parsed.sessions) ? parsed.sessions : [];
  const orders = Array.isArray(parsed.orders) ? parsed.orders : [];
  const payments = Array.isArray(parsed.payments) ? parsed.payments : [];
  const messages = Array.isArray(parsed.messages) ? parsed.messages : [];
  const notifications = Array.isArray(parsed.notifications) ? parsed.notifications : [];
  const promotions = Array.isArray(parsed.promotions) ? parsed.promotions : [];
  const reviews = Array.isArray(parsed.reviews) ? parsed.reviews : [];
  const reports = Array.isArray(parsed.reports) ? parsed.reports : [];
  const moderationActions = Array.isArray(parsed.moderationActions) ? parsed.moderationActions : [];
  const demandEvents = Array.isArray(parsed.demandEvents) ? parsed.demandEvents : [];
  const productDemandSummaries = Array.isArray(parsed.productDemandSummaries) ? parsed.productDemandSummaries : [];
  const searchDemandEvents = Array.isArray(parsed.searchDemandEvents) ? parsed.searchDemandEvents : [];
  const passwordRecoveryChallenges = Array.isArray(parsed.passwordRecoveryChallenges)
    ? parsed.passwordRecoveryChallenges.slice(-5000)
    : [];
  const searchDemandSummary = parsed.searchDemandSummary && typeof parsed.searchDemandSummary === "object"
    ? parsed.searchDemandSummary
    : null;
  return {
    categories: mergeCategories(parsed.categories || []),
    users,
    products,
    orders: orders.map(normalizeOrderRecord),
    payments: payments.map(normalizePaymentRecord),
    messages: messages.map(normalizeMessageRecord),
    notifications: notifications.map(normalizeNotificationRecord),
    promotions: promotions.map(normalizePromotionRecord),
    reviews: reviews.map(normalizeReviewRecord),
    reports: reports.map(normalizeReportRecord),
    moderationActions: moderationActions.map(normalizeModerationActionRecord),
    demandEvents,
    productDemandSummaries,
    searchDemandEvents,
    searchDemandSummary,
    passwordRecoveryChallenges,
    settings: normalizeAppSettings(parsed.settings || DEFAULT_APP_SETTINGS),
    sessions: sessions.map((session) => {
      const sessionUser = users.find((user) => user.username === session.username);
      return normalizeSessionRecord(session, sessionUser);
    })
  };
}

function syncConfiguredAdminIdentity(users = []) {
  const adminIdentity = getAdminSeedIdentity();
  const normalizedUsers = Array.isArray(users) ? [...users] : [];
  const adminIndex = normalizedUsers.findIndex((user) => {
    const normalizedUsername = normalizeIdentifier(user?.username || "", 40);
    const normalizedFullName = normalizeIdentifier(user?.fullName || "", 120);
    return user?.role === "admin"
      || normalizedUsername === adminIdentity.username
      || normalizedFullName === normalizeIdentifier(ADMIN_SEED_FULL_NAME || "", 120)
      || normalizedUsername === "admin";
  });

  if (adminIndex >= 0) {
    normalizedUsers[adminIndex] = normalizeUserRecord({
      ...normalizedUsers[adminIndex],
      username: adminIdentity.username,
      fullName: adminIdentity.fullName,
      role: "admin"
    });
  }

  return normalizedUsers;
}

function writeLegacyStore(store, options = {}) {
  ensureLocalArtifacts();
  const skipBackup = Boolean(options.skipBackup);
  if (!skipBackup && fs.existsSync(DATA_FILE)) {
    const backupName = `store-${new Date().toISOString().replace(/[:.]/g, "-")}.json`;
    fs.copyFileSync(DATA_FILE, path.join(BACKUP_DIR, backupName));

    const backupFiles = fs.readdirSync(BACKUP_DIR)
      .map((fileName) => ({
        fileName,
        filePath: path.join(BACKUP_DIR, fileName),
        stats: fs.statSync(path.join(BACKUP_DIR, fileName))
      }))
      .sort((first, second) => second.stats.mtimeMs - first.stats.mtimeMs);

    backupFiles.slice(MAX_BACKUP_FILES).forEach((file) => {
      fs.unlinkSync(file.filePath);
    });
  }

  const nextStorePayload = JSON.stringify(store, null, 2);
  const tempFile = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tempFile, nextStorePayload);
  fs.renameSync(tempFile, DATA_FILE);
}

async function appendAuditLog(entry) {
  entry={...entry,path:require('../src/growth/contract').telemetryPath(entry?.path||'')};
  if (!MEDIA_STORAGE_POLICY.remoteOnly) {
    ensureLocalArtifacts();
    fs.appendFileSync(AUDIT_FILE, `${JSON.stringify(entry)}\n`);
  }
  if (postgresStore) {
    await postgresStore.appendAuditLog(entry);
  }
}

async function recordSocialAggregate(eventName, options = {}) {
  if (!postgresStore?.incrementSocialAnalytics) return;
  try {
    await postgresStore.incrementSocialAnalytics(eventName, {
      source: options.source || "organic",
      count: options.count || 1
    });
  } catch (error) {
    console.warn("[WINGA] Social aggregate recording failed open.", eventName, error?.message || error);
  }
}

async function readRecentAuditEntries(limit = 50) {
  const safeLimit = Math.max(1, Math.min(Number(limit) || 50, 200));
  if (postgresStore?.readRecentAuditLogs) {
    return postgresStore.readRecentAuditLogs(safeLimit);
  }

  ensureLocalArtifacts();
  if (!fs.existsSync(AUDIT_FILE)) {
    return [];
  }

  const lines = fs.readFileSync(AUDIT_FILE, "utf8")
    .split(/\r?\n/)
    .filter(Boolean)
    .slice(-safeLimit)
    .reverse();

  return lines.map((line) => {
    try {
      return JSON.parse(line);
    } catch (error) {
      return null;
    }
  }).filter(Boolean);
}

async function readStore(tables) {
  if (postgresStore) {
    return postgresStore.readStore(tables);
  }
  return readLegacyStore();
}

async function writeStore(store) {
  return writeStoreWithOptions(store, {});
}

async function writeStoreWithOptions(store, options = {}) {
  if (postgresStore) {
    throw new Error("PostgreSQL bulk store replacement is disabled; use an atomic repository operation.");
  }
  writeLegacyStore(store, options);
}

function recordAuditLog(entry) {
  appendAuditLog(entry).catch((error) => {
    console.warn("[WINGA] Audit log write failed.", error);
  });
}

const intelligencePlatform = createIntelligencePlatform({
  appendEvent: appendAuditLog,
  persistEvent: async (event, scores) => {
    if (postgresStore?.enqueueIntelligenceEvent) {
      await postgresStore.enqueueIntelligenceEvent(event, scores);
      return;
    }
    if (postgresStore?.appendIntelligenceEvent) {
      await postgresStore.appendIntelligenceEvent(event, scores);
    }
  },
  logger: console
});

function dispatchBusinessIntelligenceEvent({ event, req, session, product, productId, sellerId, context = {} } = {}) {
  const resolvedProductId = sanitizePlainText(productId || product?.id || "", 100);
  const resolvedSellerId = sanitizePlainText(sellerId || product?.uploadedBy || "", 80);
  setImmediate(() => {
    intelligencePlatform.ingestClientEvent({
      level: "info",
      event,
      productId: resolvedProductId,
      sellerId: resolvedSellerId,
      context: {
        ...context,
        productId: resolvedProductId,
        sellerId: resolvedSellerId,
        source: "server_business_event"
      }
    }, {
      req,
      session,
      store: product ? { products: [product] } : undefined,
      appVersion: APP_BUILD_VERSION
    }).catch((error) => {
      console.warn("[WINGA] Business intelligence event failed open.", {
        event,
        message: error?.message || String(error)
      });
    });
  });
}

function scheduleVideoPurchaseConversionAttribution({ req, session, product, orderId = "" } = {}) {
  const buyerId = sanitizePlainText(session?.username || "", 80);
  const productId = sanitizePlainText(product?.id || "", 100);
  const safeOrderId = sanitizePlainText(orderId, 100);
  if (!buyerId || !productId || !postgresStore?.hasRecentVideoCommerceAttribution) {
    return false;
  }

  const requestHeaders = { ...(req?.headers || {}) };
  const productSnapshot = {
    id: productId,
    uploadedBy: sanitizePlainText(product?.uploadedBy || "", 80)
  };
  setImmediate(() => {
    Promise.resolve(postgresStore.hasRecentVideoCommerceAttribution(buyerId, productId, {
      windowHours: VIDEO_COMMERCE_ATTRIBUTION_WINDOW_HOURS,
      meaningfulWatchMs: VIDEO_MEANINGFUL_WATCH_MS
    })).then((attributed) => {
      if (!attributed) return null;
      return intelligencePlatform.ingestClientEvent({
        level: "info",
        event: "video_purchase_conversion",
        category: "commerce",
        message: "Successful order was attributed to recent meaningful video engagement.",
        fingerprint: `video:purchase:${safeOrderId || productId}`.slice(0, 120),
        context: {
          productId,
          sellerId: productSnapshot.uploadedBy,
          orderId: safeOrderId,
          surface: "checkout",
          attributionWindowHours: VIDEO_COMMERCE_ATTRIBUTION_WINDOW_HOURS,
          meaningfulWatchMs: VIDEO_MEANINGFUL_WATCH_MS,
          attributionModel: "server_verified_recent_video_v1"
        }
      }, {
        req: { headers: requestHeaders },
        session: { username: buyerId },
        store: { products: [productSnapshot] },
        appVersion: APP_BUILD_VERSION
      });
    }).catch((error) => {
      console.warn("[WINGA] Video purchase attribution failed open.", error);
    });
  });
  return true;
}

const demandService = createDemandService();
const searchDemandService = createSearchDemandService();
const recentDemandDedupeKeys = new Map();
const MAX_RECENT_DEMAND_DEDUPE_KEYS = 10000;
const INTELLIGENCE_QUEUE_WORKER_ID = `winga-intelligence-${process.pid}`;
const INTELLIGENCE_HEALTH_SCHEMA_VERSION = "2026-07-07.intelligence-health.v1";
const INTELLIGENCE_QUEUE_BATCH_SIZE = Math.max(1, Math.min(Number(process.env.INTELLIGENCE_QUEUE_BATCH_SIZE || 25) || 25, 100));
const INTELLIGENCE_QUEUE_INTERVAL_MS = Math.max(1000, Math.min(Number(process.env.INTELLIGENCE_QUEUE_INTERVAL_MS || 5000) || 5000, 60000));
const INTELLIGENCE_QUEUE_MAX_ATTEMPTS = Math.max(1, Math.min(Number(process.env.INTELLIGENCE_QUEUE_MAX_ATTEMPTS || 12) || 12, 50));
const INTELLIGENCE_QUEUE_STALE_SECONDS = Math.max(60, Math.min(Number(process.env.INTELLIGENCE_QUEUE_STALE_SECONDS || 300) || 300, 86400));
const INTELLIGENCE_QUEUE_COMPLETED_RETENTION_HOURS = Math.max(1, Math.min(Number(process.env.INTELLIGENCE_QUEUE_COMPLETED_RETENTION_HOURS || 72) || 72, 24 * 90));
const INTELLIGENCE_RAW_EVENT_RETENTION_DAYS = Math.max(7, Math.min(Number(process.env.INTELLIGENCE_RAW_EVENT_RETENTION_DAYS || 180) || 180, 3650));
const DEMAND_RAW_EVENT_RETENTION_DAYS = Math.max(30, Math.min(Number(process.env.DEMAND_RAW_EVENT_RETENTION_DAYS || 730) || 730, 3650));
const SEARCH_DEMAND_RAW_EVENT_RETENTION_DAYS = Math.max(7, Math.min(Number(process.env.SEARCH_DEMAND_RAW_EVENT_RETENTION_DAYS || 365) || 365, 3650));
const INTELLIGENCE_SNAPSHOT_WINDOW_DAYS = Math.max(1, Math.min(Number(process.env.INTELLIGENCE_SNAPSHOT_WINDOW_DAYS || 14) || 14, 90));
const INTELLIGENCE_SNAPSHOT_RETENTION_DAYS = Math.max(30, Math.min(Number(process.env.INTELLIGENCE_SNAPSHOT_RETENTION_DAYS || 1095) || 1095, 3650));
const INTELLIGENCE_SNAPSHOT_STALE_SECONDS = Math.max(60 * 60, Math.min(Number(process.env.INTELLIGENCE_SNAPSHOT_STALE_SECONDS || 26 * 60 * 60) || 26 * 60 * 60, 14 * 24 * 60 * 60));
const INTELLIGENCE_DECISION_STALE_SECONDS = Math.max(60 * 60, Math.min(Number(process.env.INTELLIGENCE_DECISION_STALE_SECONDS || 27 * 60 * 60) || 27 * 60 * 60, 14 * 24 * 60 * 60));
const INTELLIGENCE_QUEUE_LEGACY_EMBEDDED_ENABLED = String(process.env.INTELLIGENCE_QUEUE_EMBEDDED_WORKER || "true").toLowerCase() !== "false";
const INTELLIGENCE_QUEUE_PROCESSOR_MODE = normalizeIntelligenceQueueProcessorMode(
  process.env.INTELLIGENCE_QUEUE_PROCESSOR_MODE || (INTELLIGENCE_QUEUE_LEGACY_EMBEDDED_ENABLED ? "primary" : "off")
);
const INTELLIGENCE_QUEUE_EMBEDDED_WORKER_ENABLED = INTELLIGENCE_QUEUE_PROCESSOR_MODE !== "off";
const INTELLIGENCE_QUEUE_STANDBY_CHECK_INTERVAL_MS = Math.max(5000, Math.min(Number(process.env.INTELLIGENCE_QUEUE_STANDBY_CHECK_INTERVAL_MS || 60000) || 60000, 15 * 60 * 1000));
const INTELLIGENCE_QUEUE_STANDBY_AFTER_SECONDS = Math.max(60, Math.min(Number(process.env.INTELLIGENCE_QUEUE_STANDBY_AFTER_SECONDS || 180) || 180, 3600));
const INTELLIGENCE_QUEUE_PENDING_ALERT_THRESHOLD = Math.max(1, Number(process.env.INTELLIGENCE_QUEUE_PENDING_ALERT_THRESHOLD || 1000) || 1000);
const INTELLIGENCE_QUEUE_FAILED_ALERT_THRESHOLD = Math.max(1, Number(process.env.INTELLIGENCE_QUEUE_FAILED_ALERT_THRESHOLD || 25) || 25);
const INTELLIGENCE_QUEUE_DEAD_ALERT_THRESHOLD = Math.max(1, Number(process.env.INTELLIGENCE_QUEUE_DEAD_ALERT_THRESHOLD || 1) || 1);
const INTELLIGENCE_QUEUE_PENDING_AGE_ALERT_SECONDS = Math.max(60, Number(process.env.INTELLIGENCE_QUEUE_PENDING_AGE_ALERT_SECONDS || 300) || 300);
const INTELLIGENCE_QUEUE_FAILED_AGE_ALERT_SECONDS = Math.max(60, Number(process.env.INTELLIGENCE_QUEUE_FAILED_AGE_ALERT_SECONDS || 900) || 900);
const INTELLIGENCE_QUEUE_PROCESSING_AGE_ALERT_SECONDS = Math.max(60, Number(process.env.INTELLIGENCE_QUEUE_PROCESSING_AGE_ALERT_SECONDS || 600) || 600);
const OPS_HEALTH_TOKEN = String(process.env.OPS_HEALTH_TOKEN || "").trim();
let adLifecycleTimer = null;
let adLifecycleRunning = false;
let intelligenceQueueWorkerTimer = null;
let intelligenceQueueWorkerRunning = false;
let intelligenceSignalCircuitOpenUntil = 0;
const intelligenceQueueWorkerState = {
  enabled: false,
  embeddedEnabled: INTELLIGENCE_QUEUE_EMBEDDED_WORKER_ENABLED,
  processorMode: INTELLIGENCE_QUEUE_PROCESSOR_MODE,
  workerId: INTELLIGENCE_QUEUE_WORKER_ID,
  batches: 0,
  processed: 0,
  failed: 0,
  signalsGenerated: 0,
  learnerFailures: 0,
  recovered: 0,
  pruned: 0,
  rawPruned: {
    intelligenceEvents: 0,
    demandEvents: 0,
    searchDemandEvents: 0
  },
  snapshots: {
    eventTypes: 0,
    demandProducts: 0,
    searchQueries: 0,
    prunedSnapshots: 0
  },
  decisions: {
    relationships: 0,
    forecasts: 0,
    sellerRecommendations: 0,
    buyerRecommendations: 0,
    productScores: 0,
    sellerScores: 0
  },
  standbySkips: 0,
  standbyFallbackRuns: 0,
  lastRunAt: "",
  lastSuccessAt: "",
  lastFailureAt: "",
  lastMaintenanceAt: "",
  lastSkippedAt: "",
  lastError: ""
};

function normalizeIntelligenceQueueProcessorMode(value = "") {
  const mode = String(value || "").trim().toLowerCase();
  if (mode === "external" || mode === "disabled" || mode === "false") {
    return "off";
  }
  if (mode === "standby" || mode === "fallback") {
    return "standby";
  }
  if (mode === "off") {
    return "off";
  }
  return "primary";
}

function shouldRunStandbyIntelligenceQueue(health = {}) {
  const pending = Number(health.pending || 0);
  const failed = Number(health.failed || 0);
  const oldestPendingAge = Number(health.oldestPendingAgeSeconds || 0);
  const oldestFailedAge = Number(health.oldestFailedAgeSeconds || 0);
  const oldestProcessingAge = Number(health.oldestProcessingAgeSeconds || 0);
  return (pending > 0 && oldestPendingAge >= INTELLIGENCE_QUEUE_STANDBY_AFTER_SECONDS)
    || (failed > 0 && oldestFailedAge >= INTELLIGENCE_QUEUE_STANDBY_AFTER_SECONDS)
    || oldestProcessingAge >= INTELLIGENCE_QUEUE_PROCESSING_AGE_ALERT_SECONDS;
}

async function processIntelligenceQueueOnce(options = {}) {
  if (!postgresStore?.claimIntelligenceQueueBatch || intelligenceQueueWorkerRunning) {
    return;
  }
  const standby = options.standby === true || INTELLIGENCE_QUEUE_PROCESSOR_MODE === "standby";
  if (standby && postgresStore?.readIntelligenceQueueHealth) {
    try {
      const health = await postgresStore.readIntelligenceQueueHealth();
      if (!shouldRunStandbyIntelligenceQueue(health)) {
        intelligenceQueueWorkerState.standbySkips += 1;
        intelligenceQueueWorkerState.lastRunAt = new Date().toISOString();
        intelligenceQueueWorkerState.lastSkippedAt = intelligenceQueueWorkerState.lastRunAt;
        return;
      }
      intelligenceQueueWorkerState.standbyFallbackRuns += 1;
    } catch (error) {
      intelligenceQueueWorkerState.failed += 1;
      intelligenceQueueWorkerState.lastFailureAt = new Date().toISOString();
      intelligenceQueueWorkerState.lastError = String(error?.message || error || "unknown").slice(0, 240);
      console.warn("[WINGA] Intelligence standby health check failed.", error);
      return;
    }
  }
  intelligenceQueueWorkerRunning = true;
  intelligenceQueueWorkerState.enabled = true;
  intelligenceQueueWorkerState.lastRunAt = new Date().toISOString();
  try {
    if (postgresStore.recoverStaleIntelligenceQueueJobs) {
      const recovery = await postgresStore.recoverStaleIntelligenceQueueJobs({
        staleSeconds: INTELLIGENCE_QUEUE_STALE_SECONDS
      });
      intelligenceQueueWorkerState.recovered += Number(recovery?.recovered || 0);
    }
    const shouldPrune = !intelligenceQueueWorkerState.lastMaintenanceAt
      || Date.now() - new Date(intelligenceQueueWorkerState.lastMaintenanceAt).getTime() > 60 * 60 * 1000;
    if (shouldPrune && postgresStore.pruneCompletedIntelligenceQueueJobs) {
      const prune = await postgresStore.pruneCompletedIntelligenceQueueJobs({
        retentionHours: INTELLIGENCE_QUEUE_COMPLETED_RETENTION_HOURS
      });
      intelligenceQueueWorkerState.pruned += Number(prune?.pruned || 0);
      if (postgresStore.refreshIntelligenceDailySnapshots) {
        const snapshots = await postgresStore.refreshIntelligenceDailySnapshots({
          windowDays: INTELLIGENCE_SNAPSHOT_WINDOW_DAYS,
          retentionDays: INTELLIGENCE_SNAPSHOT_RETENTION_DAYS
        });
        intelligenceQueueWorkerState.snapshots.eventTypes += Number(snapshots?.eventTypes || 0);
        intelligenceQueueWorkerState.snapshots.demandProducts += Number(snapshots?.demandProducts || 0);
        intelligenceQueueWorkerState.snapshots.searchQueries += Number(snapshots?.searchQueries || 0);
        intelligenceQueueWorkerState.snapshots.prunedSnapshots += Number(snapshots?.prunedSnapshots || 0);
      }
      if (postgresStore.refreshIntelligenceDecisionOutputs) {
        const decisions = await postgresStore.refreshIntelligenceDecisionOutputs({
          windowDays: INTELLIGENCE_SNAPSHOT_WINDOW_DAYS
        });
        intelligenceQueueWorkerState.decisions.relationships += Number(decisions?.relationships || 0);
        intelligenceQueueWorkerState.decisions.forecasts += Number(decisions?.forecasts || 0);
        intelligenceQueueWorkerState.decisions.sellerRecommendations += Number(decisions?.sellerRecommendations || 0);
        intelligenceQueueWorkerState.decisions.buyerRecommendations += Number(decisions?.buyerRecommendations || 0);
        intelligenceQueueWorkerState.decisions.productScores += Number(decisions?.productScores || 0);
        intelligenceQueueWorkerState.decisions.sellerScores += Number(decisions?.sellerScores || 0);
      }
      if (postgresStore.pruneIntelligenceRawEvents) {
        const rawPrune = await postgresStore.pruneIntelligenceRawEvents({
          intelligenceDays: INTELLIGENCE_RAW_EVENT_RETENTION_DAYS,
          demandDays: DEMAND_RAW_EVENT_RETENTION_DAYS,
          searchDays: SEARCH_DEMAND_RAW_EVENT_RETENTION_DAYS
        });
        intelligenceQueueWorkerState.rawPruned.intelligenceEvents += Number(rawPrune?.intelligenceEvents || 0);
        intelligenceQueueWorkerState.rawPruned.demandEvents += Number(rawPrune?.demandEvents || 0);
        intelligenceQueueWorkerState.rawPruned.searchDemandEvents += Number(rawPrune?.searchDemandEvents || 0);
      }
      intelligenceQueueWorkerState.lastMaintenanceAt = new Date().toISOString();
    }
    if(postgresStore.processDemandResolutions && Date.now()-(intelligenceQueueWorkerState.lastDemandResolutionAt||0)>=30000){
      intelligenceQueueWorkerState.lastDemandResolutionAt=Date.now();
      try{await postgresStore.processDemandResolutions({batchSize:50});}catch{console.warn('[WINGA] Demand resolution processing deferred.');}
    }
    if(postgresStore.processGrowthEventJobs)try{await postgresStore.reconcileRoomGrowthEvents({batchSize:50});await postgresStore.reconcileSellerReferralEvents?.({batchSize:50});await postgresStore.processGrowthEventJobs({batchSize:50});}catch{console.warn('[WINGA] Growth metadata processing deferred.');}
    const jobs = await postgresStore.claimIntelligenceQueueBatch({
      limit: INTELLIGENCE_QUEUE_BATCH_SIZE,
      workerId: INTELLIGENCE_QUEUE_WORKER_ID
    });
    if (jobs.length) {
      intelligenceQueueWorkerState.batches += 1;
    }
    for (const job of jobs) {
      try {
        await postgresStore.appendIntelligenceEvent(job.event, job.scores);
        try {
          if (Date.now() < intelligenceSignalCircuitOpenUntil) throw Object.assign(new Error("WIP signal circuit is open."), { code: "learner_circuit_open" });
          const learned = learnFromObservation(job.event);
          const persisted = await postgresStore.appendIntelligenceSignals(learned.signals);
          intelligenceQueueWorkerState.signalsGenerated += Number(persisted?.inserted || 0);
        } catch (learnerError) {
          intelligenceQueueWorkerState.learnerFailures += 1;
          if (learnerError?.code !== "learner_circuit_open") {
            intelligenceSignalCircuitOpenUntil = Date.now() + 60_000;
            await postgresStore.recordIntelligenceLearnerFailure?.("wip_signal_pipeline", learnerError, {
              circuitSeconds: Math.max(1, Math.ceil((intelligenceSignalCircuitOpenUntil - Date.now()) / 1000))
            }).catch(() => {});
          }
        }
        await postgresStore.completeIntelligenceQueueItem(job.queueId);
        intelligenceQueueWorkerState.processed += 1;
        intelligenceQueueWorkerState.lastSuccessAt = new Date().toISOString();
      } catch (error) {
        await postgresStore.failIntelligenceQueueItem(job.queueId, error, {
          attempts: job.attempts,
          maxAttempts: INTELLIGENCE_QUEUE_MAX_ATTEMPTS
        });
        intelligenceQueueWorkerState.failed += 1;
        intelligenceQueueWorkerState.lastFailureAt = new Date().toISOString();
        intelligenceQueueWorkerState.lastError = String(error?.message || error || "unknown").slice(0, 240);
      }
    }
  } catch (error) {
    intelligenceQueueWorkerState.failed += 1;
    intelligenceQueueWorkerState.lastFailureAt = new Date().toISOString();
    intelligenceQueueWorkerState.lastError = String(error?.message || error || "unknown").slice(0, 240);
    console.warn("[WINGA] Intelligence durable queue worker failed.", error);
  } finally {
    intelligenceQueueWorkerRunning = false;
  }
}

async function sweepExpiredCommerceReservations() {
  if (commerceReservationSweepRunning || !postgresStore?.expireCommerceReservations) return;
  commerceReservationSweepRunning = true;
  try {
    let hasMore = true;
    let batches = 0;
    let expired = 0;
    let releasedProducts = 0;
    while (hasMore && batches < 10) {
      const result = await postgresStore.expireCommerceReservations({
        now: new Date().toISOString(),
        batchSize: COMMERCE_RESERVATION_SWEEP_BATCH_SIZE
      });
      batches += 1;
      expired += Number(result?.expired || 0);
      releasedProducts += Number(result?.releasedProducts || 0);
      hasMore = Boolean(result?.hasMore);
    }
    if (expired > 0) {
      logStructuredEvent("info", "commerce_reservations_expired", { expired, releasedProducts, batches });
    }
    if (postgresStore?.autoCompleteShippedOrders) {
      let deliveryHasMore = true;
      let completed = 0;
      let deliveryBatches = 0;
      while (deliveryHasMore && deliveryBatches < 10) {
        const result = await postgresStore.autoCompleteShippedOrders({
          batchSize: COMMERCE_RESERVATION_SWEEP_BATCH_SIZE,
          disputeWindowSeconds: Math.floor(DELIVERY_DISPUTE_WINDOW_MS / 1000)
        });
        completed += Number(result?.completed || 0);
        deliveryHasMore = Boolean(result?.hasMore);
        deliveryBatches += 1;
      }
      if (completed > 0) logStructuredEvent("info", "commerce_deliveries_auto_completed", { completed, batches: deliveryBatches });
    }
  } catch (error) {
    safeConsole("error", "Commerce reservation sweep failed", error?.message || error);
  } finally {
    commerceReservationSweepRunning = false;
  }
}

function createPaymentRefundSignature(timestamp, body) {
  return crypto.createHmac("sha256", PAYMENT_REFUND_WEBHOOK_SECRET)
    .update(`${timestamp}.${body}`)
    .digest("hex");
}

async function dispatchPaymentRefund(job) {
  const body = JSON.stringify({
    version: "payment-refund-v1",
    idempotencyKey: job.idempotencyKey,
    refundId: job.id,
    reconciliationCaseId: job.reconciliationCaseId,
    orderId: job.orderId,
    paymentId: job.paymentId,
    transactionReference: job.transactionReference || "",
    providerTransactionId: job.requestPayload?.providerTransactionId || "",
    paymentProvider: job.paymentProvider || "",
    amount: Number(job.amount || 0)
  });
  const timestamp = String(Math.floor(Date.now() / 1000));
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 10000);
  try {
    const response = await fetch(PAYMENT_REFUND_WEBHOOK_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Idempotency-Key": job.idempotencyKey,
        "X-Winga-Refund-Timestamp": timestamp,
        "X-Winga-Refund-Signature": `sha256=${createPaymentRefundSignature(timestamp, body)}`,
        "User-Agent": "winga-payment-refund-worker/1"
      },
      body,
      signal: controller.signal
    });
    const responseText = (await response.text()).slice(0, 8192);
    let providerResponse = {};
    try {
      providerResponse = responseText ? JSON.parse(responseText) : {};
    } catch {
      providerResponse = { responseText };
    }
    if (!response.ok) {
      throw new Error(`Refund provider returned HTTP ${response.status}`);
    }
    return {
      submitted: true,
      providerRefundId: String(providerResponse.providerRefundId || providerResponse.refundId || "").slice(0, 160),
      providerResponse
    };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function processPaymentRefundsOnce() {
  if (paymentRefundSweepRunning || !postgresStore?.claimPaymentRefundBatch
    || !PAYMENT_REFUND_WEBHOOK_URL || !PAYMENT_REFUND_WEBHOOK_SECRET || typeof fetch !== "function") {
    return;
  }
  paymentRefundSweepRunning = true;
  try {
    const jobs = await postgresStore.claimPaymentRefundBatch({
      limit: PAYMENT_REFUND_SWEEP_BATCH_SIZE,
      workerId: PAYMENT_REFUND_WORKER_ID
    });
    for (const job of jobs) {
      try {
        const outcome = await dispatchPaymentRefund(job);
        await postgresStore.completePaymentRefundDelivery(job.id, {
          ...outcome,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts
        });
        logStructuredEvent("info", "payment_refund_submitted", {
          refundId: job.id,
          reconciliationCaseId: job.reconciliationCaseId,
          attempt: job.attempts
        });
      } catch (error) {
        await postgresStore.completePaymentRefundDelivery(job.id, {
          submitted: false,
          attempts: job.attempts,
          maxAttempts: job.maxAttempts,
          error: String(error?.message || error || "Refund delivery failed").slice(0, 500)
        });
        safeConsole("error", "Payment refund delivery failed", {
          refundId: job.id,
          attempt: job.attempts,
          error: String(error?.message || error || "unknown").slice(0, 160)
        });
      }
    }
  } catch (error) {
    safeConsole("error", "Payment refund sweep failed", error?.message || error);
  } finally {
    paymentRefundSweepRunning = false;
  }
}

function startPaymentRefundSweeper() {
  if (!postgresStore?.claimPaymentRefundBatch || paymentRefundSweepTimer
    || !PAYMENT_REFUND_WEBHOOK_URL || !PAYMENT_REFUND_WEBHOOK_SECRET) return;
  processPaymentRefundsOnce();
  paymentRefundSweepTimer = setInterval(processPaymentRefundsOnce, PAYMENT_REFUND_SWEEP_INTERVAL_MS);
  paymentRefundSweepTimer.unref?.();
}

function stopPaymentRefundSweeper() {
  if (paymentRefundSweepTimer) {
    clearInterval(paymentRefundSweepTimer);
    paymentRefundSweepTimer = null;
  }
}

function isValidPaymentRefundCallback(req, payload) {
  if (!PAYMENT_REFUND_CALLBACK_SECRET) return false;
  const timestamp = String(req.headers["x-winga-refund-timestamp"] || "").trim();
  const signature = String(req.headers["x-winga-refund-signature"] || "").trim().replace(/^sha256=/i, "");
  const timestampSeconds = Number(timestamp);
  if (!timestamp || !signature || !Number.isFinite(timestampSeconds)
    || Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) > 300) return false;
  const signedPayload = [
    timestamp,
    String(payload?.idempotencyKey || ""),
    String(payload?.status || ""),
    String(payload?.providerRefundId || "")
  ].join(".");
  const expected = crypto.createHmac("sha256", PAYMENT_REFUND_CALLBACK_SECRET)
    .update(signedPayload)
    .digest("hex");
  return timingSafeStringEqual(signature, expected);
}
async function sweepAdLifecycle() {
  if (adLifecycleRunning || !postgresStore?.transitionAdCampaignLifecycle) return;
  adLifecycleRunning = true;
  try {
    const result = await postgresStore.transitionAdCampaignLifecycle();
    if (result.activated || result.expired) logStructuredEvent("info", "ad_lifecycle_transition", result);
  } catch (error) {
    safeConsole("error", "Ads lifecycle sweep failed", error?.message || error);
  } finally {
    adLifecycleRunning = false;
  }
}

function startAdLifecycleSweeper() {
  if (adLifecycleTimer || !postgresStore?.transitionAdCampaignLifecycle) return;
  sweepAdLifecycle();
  adLifecycleTimer = setInterval(sweepAdLifecycle, 30000);
  adLifecycleTimer.unref?.();
}

function stopAdLifecycleSweeper() {
  if (!adLifecycleTimer) return;
  clearInterval(adLifecycleTimer);
  adLifecycleTimer = null;
}

function startCommerceReservationSweeper() {
  if (!postgresStore?.expireCommerceReservations || commerceReservationSweepTimer) return;
  sweepExpiredCommerceReservations();
  commerceReservationSweepTimer = setInterval(sweepExpiredCommerceReservations, COMMERCE_RESERVATION_SWEEP_INTERVAL_MS);
  commerceReservationSweepTimer.unref?.();
}
function stopCommerceReservationSweeper() {
  if (commerceReservationSweepTimer) {
    clearInterval(commerceReservationSweepTimer);
    commerceReservationSweepTimer = null;
  }
}

async function sweepAcknowledgedConversationEvents() {
  if(process.env.CONVERSATION_RETENTION_SWEEP_ENABLED==='false')return;
  if (!postgresStore?.pruneAcknowledgedConversationDeliveries || conversationAckSweepRunning) return;
  conversationAckSweepRunning = true;
  try {
    if(postgresStore.pruneEncryptedNativeHistory){
      let historyPruned=0;
      for(let page=0;page<5;page++){
        const result=await postgresStore.pruneEncryptedNativeHistory({batchSize:100});historyPruned+=result.pruned;
        if(result.pruned<100)break;
      }
      if(historyPruned)logStructuredEvent('info','encrypted_history_retention',{privacy:'aggregate-only',pruned:historyPruned});
    }
    let pruned = 0;
    for (let page = 0; page < 5; page += 1) {
      const result = await postgresStore.pruneAcknowledgedConversationDeliveries({
        retentionDays: CONVERSATION_ACK_RETENTION_DAYS, batchSize: 200
      });
      pruned += result.pruned;
      if (result.pruned < 200) break;
    }
    if (pruned) logStructuredEvent("info", "conversation_ack_retention", { pruned });
  } catch (error) {
    safeConsole("warn", "Conversation ACK retention failed", error?.message || error);
  } finally {
    conversationAckSweepRunning = false;
  }
}
function startConversationAckSweeper() {
  if (!postgresStore?.pruneAcknowledgedConversationDeliveries || conversationAckSweepTimer) return;
  sweepAcknowledgedConversationEvents();
  conversationAckSweepTimer = setInterval(sweepAcknowledgedConversationEvents, CONVERSATION_ACK_SWEEP_INTERVAL_MS);
  conversationAckSweepTimer.unref?.();
}
function stopConversationAckSweeper() {
  if (conversationAckSweepTimer) clearInterval(conversationAckSweepTimer);
  conversationAckSweepTimer = null;
}

function startIntelligenceQueueWorker() {
  if (!INTELLIGENCE_QUEUE_EMBEDDED_WORKER_ENABLED || !postgresStore?.claimIntelligenceQueueBatch || intelligenceQueueWorkerTimer) {
    return;
  }
  intelligenceQueueWorkerState.enabled = true;
  const standby = INTELLIGENCE_QUEUE_PROCESSOR_MODE === "standby";
  if (!standby) {
    processIntelligenceQueueOnce().catch((error) => {
      console.warn("[WINGA] Intelligence queue startup drain failed.", error);
    });
  }
  intelligenceQueueWorkerTimer = setInterval(() => {
    processIntelligenceQueueOnce({ standby }).catch((error) => {
      console.warn("[WINGA] Intelligence queue interval failed.", error);
    });
  }, standby ? INTELLIGENCE_QUEUE_STANDBY_CHECK_INTERVAL_MS : INTELLIGENCE_QUEUE_INTERVAL_MS);
  intelligenceQueueWorkerTimer.unref?.();
}

function stopIntelligenceQueueWorker() {
  if (intelligenceQueueWorkerTimer) {
    clearInterval(intelligenceQueueWorkerTimer);
    intelligenceQueueWorkerTimer = null;
  }
  intelligenceQueueWorkerState.enabled = false;
}

function getIntelligenceQueueAlerts(health = {}, snapshotHealth = {}, decisionHealth = {}, wipMindHealth = {}) {
  const alerts = [];
  if (Number(health.dead || 0) >= INTELLIGENCE_QUEUE_DEAD_ALERT_THRESHOLD) {
    alerts.push({
      level: "critical",
      type: "dead_jobs",
      message: "Intelligence queue has dead jobs that require inspection.",
      count: Number(health.dead || 0)
    });
  }
  if (Number(health.failed || 0) >= INTELLIGENCE_QUEUE_FAILED_ALERT_THRESHOLD) {
    alerts.push({
      level: "high",
      type: "failed_jobs",
      message: "Intelligence queue retry backlog is above threshold.",
      count: Number(health.failed || 0)
    });
  }
  if (Number(health.pending || 0) >= INTELLIGENCE_QUEUE_PENDING_ALERT_THRESHOLD) {
    alerts.push({
      level: "medium",
      type: "pending_backlog",
      message: "Intelligence queue pending backlog is above threshold.",
      count: Number(health.pending || 0)
    });
  }
  if (Number(health.oldestPendingAgeSeconds || 0) >= INTELLIGENCE_QUEUE_PENDING_AGE_ALERT_SECONDS) {
    alerts.push({
      level: "high",
      type: "pending_lag",
      message: "Oldest intelligence queue pending job is too old.",
      ageSeconds: Number(health.oldestPendingAgeSeconds || 0)
    });
  }
  if (Number(health.oldestFailedAgeSeconds || 0) >= INTELLIGENCE_QUEUE_FAILED_AGE_ALERT_SECONDS) {
    alerts.push({
      level: "high",
      type: "failed_lag",
      message: "Failed intelligence queue jobs have not recovered quickly enough.",
      ageSeconds: Number(health.oldestFailedAgeSeconds || 0)
    });
  }
  if (Number(health.oldestProcessingAgeSeconds || 0) >= INTELLIGENCE_QUEUE_PROCESSING_AGE_ALERT_SECONDS) {
    alerts.push({
      level: "critical",
      type: "processing_stall",
      message: "An intelligence queue job appears stuck in processing.",
      ageSeconds: Number(health.oldestProcessingAgeSeconds || 0)
    });
  }
  if (snapshotHealth?.error) {
    alerts.push({
      level: "high",
      type: "snapshot_health_unavailable",
      message: "Intelligence snapshot health could not be read."
    });
  } else {
    const recentRawEvents = Number(snapshotHealth.recentRawEventCount || 0);
    const recentSnapshots = Number(snapshotHealth.recentSnapshots || 0);
    const secondsSinceLatestUpdate = Number(snapshotHealth.secondsSinceLatestUpdate || 0);
    if (recentRawEvents > 0 && recentSnapshots <= 0) {
      alerts.push({
        level: "high",
        type: "snapshot_missing",
        message: "Recent intelligence events exist but daily snapshots have not been created.",
        count: recentRawEvents
      });
    } else if (recentRawEvents > 0 && secondsSinceLatestUpdate >= INTELLIGENCE_SNAPSHOT_STALE_SECONDS) {
      alerts.push({
        level: "medium",
        type: "snapshot_stale",
        message: "Daily intelligence snapshots are older than the freshness threshold.",
        ageSeconds: secondsSinceLatestUpdate
      });
    }
  }
  if (decisionHealth?.error) {
    alerts.push({
      level: "high",
      type: "decision_health_unavailable",
      message: "Intelligence decision health could not be read."
    });
  } else {
    const lastCompletedAt = Date.parse(String(decisionHealth.lastCompletedAt || ""));
    const lastFailedAt = Date.parse(String(decisionHealth.lastFailedAt || ""));
    if (Number.isFinite(lastFailedAt) && (!Number.isFinite(lastCompletedAt) || lastFailedAt > lastCompletedAt)) {
      alerts.push({
        level: "high",
        type: "decision_refresh_failed",
        message: "The latest intelligence decision refresh failed."
      });
    }
    if (Number.isFinite(lastCompletedAt)) {
      const ageSeconds = Math.max(0, Math.floor((Date.now() - lastCompletedAt) / 1000));
      if (ageSeconds >= INTELLIGENCE_DECISION_STALE_SECONDS) {
        alerts.push({
          level: "medium",
          type: "decision_refresh_stale",
          message: "Intelligence decision outputs are older than the freshness threshold.",
          ageSeconds
        });
      }
    }
    if (Number(decisionHealth.staleRecommendations || 0) > 0) {
      alerts.push({
        level: "medium",
        type: "stale_recommendations",
        message: "Expired intelligence recommendations are awaiting cleanup.",
        count: Number(decisionHealth.staleRecommendations || 0)
      });
    }
  }
  if (wipMindHealth?.error) {
    alerts.push({ level: "high", type: "wip_mind_health_unavailable", message: "WIP layer health could not be read." });
  } else if (Number(wipMindHealth.isolatedLearners || 0) > 0) {
    alerts.push({
      level: "high", type: "wip_learner_isolated", message: "One or more WIP learners are isolated by a circuit breaker.",
      count: Number(wipMindHealth.isolatedLearners || 0)
    });
  } else if (Number(wipMindHealth.degradedLearners || 0) > 0) {
    alerts.push({
      level: "medium", type: "wip_learner_degraded", message: "One or more WIP learners are degraded.",
      count: Number(wipMindHealth.degradedLearners || 0)
    });
  }
  return alerts;
}

function getIntelligenceQueueReadiness(health = {}, alerts = []) {
  if (health?.error) {
    return "unavailable";
  }
  if (alerts.some((alert) => alert.level === "critical")) {
    return "critical";
  }
  if (alerts.some((alert) => alert.level === "high")) {
    return "degraded";
  }
  if (alerts.length) {
    return "watch";
  }
  return "ready";
}

function isValidOpsHealthToken(req) {
  if (!OPS_HEALTH_TOKEN) {
    return NODE_ENV !== "production";
  }
  const bearer = String(req.headers.authorization || "").replace(/^Bearer\s+/i, "").trim();
  const headerToken = String(req.headers["x-ops-health-token"] || "").trim();
  return timingSafeStringEqual(headerToken, OPS_HEALTH_TOKEN) || timingSafeStringEqual(bearer, OPS_HEALTH_TOKEN);
}

async function buildIntelligenceQueueHealthReport() {
  const health = postgresStore?.readIntelligenceQueueHealth
    ? await postgresStore.readIntelligenceQueueHealth()
    : { error: "postgres_queue_unavailable" };
  const snapshotHealth = postgresStore?.readIntelligenceSnapshotHealth
    ? await postgresStore.readIntelligenceSnapshotHealth({ windowDays: INTELLIGENCE_SNAPSHOT_WINDOW_DAYS })
    : { error: "postgres_snapshot_health_unavailable" };
  const decisionHealth = postgresStore?.readIntelligenceDecisionHealth
    ? await postgresStore.readIntelligenceDecisionHealth()
    : { error: "postgres_decision_health_unavailable" };
  const wipMindHealth = postgresStore?.readWipMindHealth
    ? await postgresStore.readWipMindHealth()
    : { error: "postgres_wip_mind_health_unavailable" };
  const alerts = getIntelligenceQueueAlerts(health, snapshotHealth, decisionHealth, wipMindHealth);
  return {
    schemaVersion: INTELLIGENCE_HEALTH_SCHEMA_VERSION,
    privacy: "ops-aggregate-only",
    criticalPath: false,
    ok: getIntelligenceQueueReadiness(health, alerts) === "ready",
    readiness: getIntelligenceQueueReadiness(health, alerts),
    time: new Date().toISOString(),
    worker: { ...intelligenceQueueWorkerState },
    health,
    snapshotHealth,
    decisionHealth,
    wipMindHealth,
    alerts,
    thresholds: {
      pending: INTELLIGENCE_QUEUE_PENDING_ALERT_THRESHOLD,
      failed: INTELLIGENCE_QUEUE_FAILED_ALERT_THRESHOLD,
      dead: INTELLIGENCE_QUEUE_DEAD_ALERT_THRESHOLD,
      pendingAgeSeconds: INTELLIGENCE_QUEUE_PENDING_AGE_ALERT_SECONDS,
      failedAgeSeconds: INTELLIGENCE_QUEUE_FAILED_AGE_ALERT_SECONDS,
      processingAgeSeconds: INTELLIGENCE_QUEUE_PROCESSING_AGE_ALERT_SECONDS,
      standbyAfterSeconds: INTELLIGENCE_QUEUE_STANDBY_AFTER_SECONDS,
      standbyCheckIntervalMs: INTELLIGENCE_QUEUE_STANDBY_CHECK_INTERVAL_MS,
      rawEventRetentionDays: {
        intelligence: INTELLIGENCE_RAW_EVENT_RETENTION_DAYS,
        demand: DEMAND_RAW_EVENT_RETENTION_DAYS,
        searchDemand: SEARCH_DEMAND_RAW_EVENT_RETENTION_DAYS
      },
      snapshotWindowDays: INTELLIGENCE_SNAPSHOT_WINDOW_DAYS,
      snapshotRetentionDays: INTELLIGENCE_SNAPSHOT_RETENTION_DAYS,
      snapshotStaleSeconds: INTELLIGENCE_SNAPSHOT_STALE_SECONDS,
      decisionStaleSeconds: INTELLIGENCE_DECISION_STALE_SECONDS
    }
  };
}

function buildIntelligenceOpsSnapshot(intelligenceSummary = {}) {
  const durableQueue = intelligenceSummary.durableQueue || {};
  const health = durableQueue.health || {};
  const worker = durableQueue.worker || {};
  const persistent = intelligenceSummary.persistent || {};
  return {
    schemaVersion: INTELLIGENCE_HEALTH_SCHEMA_VERSION,
    privacy: "ops-aggregate-only",
    criticalPath: false,
    readiness: getIntelligenceQueueReadiness(health, durableQueue.alerts || []),
    processorMode: String(worker.processorMode || INTELLIGENCE_QUEUE_PROCESSOR_MODE || "primary"),
    workerEnabled: Boolean(worker.enabled),
    pending: Number(health.pending || 0),
    processing: Number(health.processing || 0),
    failed: Number(health.failed || 0),
    dead: Number(health.dead || 0),
    oldestPendingAgeSeconds: Number(health.oldestPendingAgeSeconds || 0),
    oldestProcessingAgeSeconds: Number(health.oldestProcessingAgeSeconds || 0),
    processed: Number(worker.processed || 0),
    failedWorkerRuns: Number(worker.failed || 0),
    rawPruned: worker.rawPruned && typeof worker.rawPruned === "object" ? {
      intelligenceEvents: Number(worker.rawPruned.intelligenceEvents || 0),
      demandEvents: Number(worker.rawPruned.demandEvents || 0),
      searchDemandEvents: Number(worker.rawPruned.searchDemandEvents || 0)
    } : {
      intelligenceEvents: 0,
      demandEvents: 0,
      searchDemandEvents: 0
    },
    snapshots: worker.snapshots && typeof worker.snapshots === "object" ? {
      eventTypes: Number(worker.snapshots.eventTypes || 0),
      demandProducts: Number(worker.snapshots.demandProducts || 0),
      searchQueries: Number(worker.snapshots.searchQueries || 0),
      prunedSnapshots: Number(worker.snapshots.prunedSnapshots || 0)
    } : {
      eventTypes: 0,
      demandProducts: 0,
      searchQueries: 0,
      prunedSnapshots: 0
    },
    standbySkips: Number(worker.standbySkips || 0),
    standbyFallbackRuns: Number(worker.standbyFallbackRuns || 0),
    lastSuccessAt: String(worker.lastSuccessAt || ""),
    lastFailureAt: String(worker.lastFailureAt || ""),
    alertCount: Array.isArray(durableQueue.alerts) ? durableQueue.alerts.length : 0,
    topEventTypes: Array.isArray(persistent.topEventTypes) ? persistent.topEventTypes.slice(0, 5).map((entry) => ({
      eventType: String(entry.eventType || ""),
      count: Number(entry.count || 0)
    })) : [],
    topProducts: Array.isArray(persistent.topProducts) ? persistent.topProducts.slice(0, 5).map((entry) => ({
      id: String(entry.id || ""),
      score: Number(entry.score || 0)
    })) : [],
    topSellers: Array.isArray(persistent.topSellers) ? persistent.topSellers.slice(0, 5).map((entry) => ({
      id: String(entry.id || ""),
      score: Number(entry.score || 0)
    })) : [],
    trendSnapshots: Array.isArray(persistent.trendSnapshots) ? persistent.trendSnapshots.slice(0, 10).map((entry) => ({
      snapshotType: String(entry.snapshotType || ""),
      snapshotKey: String(entry.snapshotKey || ""),
      count: Number(entry.count || 0),
      score: Number(entry.score || 0)
    })) : []
  };
}

function normalizeQueueRecoveryIds(payload = {}) {
  return Array.from(new Set((Array.isArray(payload?.queueIds) ? payload.queueIds : [])
    .map((queueId) => Number(queueId || 0))
    .filter((queueId) => Number.isInteger(queueId) && queueId > 0)))
    .slice(0, 100);
}

function normalizeIntelligenceQueueStatuses(value = "failed,dead") {
  return String(value || "failed,dead")
    .split(",")
    .map((status) => status.trim().toLowerCase())
    .filter(Boolean)
    .slice(0, 8);
}

function normalizeIntelligenceQueueLimit(value, fallback = 50) {
  return Math.max(1, Math.min(Number.parseInt(value, 10) || fallback, 100));
}

function normalizeIntelligenceQueueCursor(value) {
  return Math.max(0, Number.parseInt(value, 10) || 0);
}

function rememberDemandDedupeKey(key = "") {
  const safeKey = String(key || "").trim();
  if (!safeKey) {
    return;
  }
  recentDemandDedupeKeys.set(safeKey, Date.now());
  if (recentDemandDedupeKeys.size > MAX_RECENT_DEMAND_DEDUPE_KEYS) {
    const overflow = recentDemandDedupeKeys.size - MAX_RECENT_DEMAND_DEDUPE_KEYS;
    Array.from(recentDemandDedupeKeys.keys()).slice(0, overflow).forEach((entryKey) => {
      recentDemandDedupeKeys.delete(entryKey);
    });
  }
}

function createPasswordHash(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = crypto.scryptSync(password, salt, 64).toString("hex");
  return `${HASH_PREFIX}:${salt}:${hash}`;
}
function derivePasswordHashAsync(password, salt) {
  return new Promise((resolve, reject) => {
    crypto.scrypt(password, salt, 64, (error, derivedKey) => {
      if (error) {
        reject(error);
        return;
      }
      resolve(derivedKey.toString("hex"));
    });
  });
}

async function createPasswordHashAsync(password) {
  const salt = crypto.randomBytes(16).toString("hex");
  const hash = await derivePasswordHashAsync(password, salt);
  return HASH_PREFIX + ":" + salt + ":" + hash;
}
function isPasswordHashed(passwordValue) {
  return typeof passwordValue === "string" && passwordValue.startsWith(`${HASH_PREFIX}:`);
}

function verifyPassword(password, passwordValue) {
  if (!passwordValue) return false;

  if (!isPasswordHashed(passwordValue)) {
    return passwordValue === password;
  }

  const [, salt, storedHash] = passwordValue.split(":");
  if (!salt || !storedHash) return false;

  const candidateHash = crypto.scryptSync(password, salt, 64).toString("hex");
  const storedBuffer = Buffer.from(storedHash, "hex");
  const candidateBuffer = Buffer.from(candidateHash, "hex");

  if (storedBuffer.length !== candidateBuffer.length) {
    return false;
  }

  return crypto.timingSafeEqual(storedBuffer, candidateBuffer);
}
async function verifyPasswordAsync(password, passwordValue) {
  if (!passwordValue) return false;
  if (!isPasswordHashed(passwordValue)) {
    return passwordValue === password;
  }
  const [, salt, storedHash] = passwordValue.split(":");
  if (!salt || !storedHash) return false;
  const candidateHash = await derivePasswordHashAsync(password, salt);
  const storedBuffer = Buffer.from(storedHash, "hex");
  const candidateBuffer = Buffer.from(candidateHash, "hex");
  return storedBuffer.length === candidateBuffer.length
    && crypto.timingSafeEqual(storedBuffer, candidateBuffer);
}
function sendJson(res, statusCode, data, extraHeaders = {}) {
  const request = res.__wingaReq;
  const requestCookies = request ? parseCookies(request) : {};
  const hasAuthCredentials = Boolean(
    String(requestCookies[AUTH_COOKIE_NAME] || "").trim()
    || String(request?.headers?.authorization || "").trim()
  );
  const setsCookie = Object.keys(extraHeaders).some((name) => name.toLowerCase() === "set-cookie");
  const isSensitiveResponse = statusCode >= 400 || hasAuthCredentials || setsCookie;
  res.writeHead(statusCode, buildSecurityHeaders(statusCode, {
    "Content-Type": "application/json",
    "Cache-Control": isSensitiveResponse ? "no-store" : "no-cache",
    ...(isSensitiveResponse ? { "Pragma": "no-cache" } : {}),
    ...extraHeaders,
    ...(res.__wingaMeta?.requestId ? { "X-Request-Id": res.__wingaMeta.requestId } : {})
  }, request));
  res.end(JSON.stringify(data));
}

async function denyJson(res, statusCode, errorMessage, context = {}) {
  await appendAuditLog({
    time: new Date().toISOString(),
    ip: context.ip || "unknown",
    method: context.method || "",
    path: context.path || "",
    event: context.event || "access_denied",
    username: context.username || "",
    targetUserId: context.targetUserId || "",
    targetProductId: context.targetProductId || "",
    reason: context.reason || "",
    statusCode
  }).catch(() => {});
  sendJson(res, statusCode, { error: errorMessage });
}

function sendHtml(res, statusCode, html, req = null, extraHeaders = {}) {
  res.writeHead(statusCode, buildSecurityHeaders(statusCode, {
    "Content-Type": "text/html; charset=UTF-8",
    "Cache-Control": "no-store",
    ...extraHeaders
  }, req));
  res.end(html);
}

function sendWebVtt(res, statusCode, body, req = null, extraHeaders = {}) {
  res.writeHead(statusCode, buildSecurityHeaders(statusCode, {
    "Content-Type": "text/vtt; charset=UTF-8",
    "Cache-Control": "private, max-age=300",
    "X-Content-Type-Options": "nosniff",
    ...extraHeaders
  }, req));
  res.end(String(body || ""));
}

function escapeHtml(value) {
  return String(value || "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function getPublicRequestOrigin(req) {
  const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "").split(",")[0].trim();
  const protocol = forwardedProto || (req?.socket?.encrypted ? "https" : "http");
  const forwardedHost = String(req?.headers?.["x-forwarded-host"] || "").split(",")[0].trim();
  const host = forwardedHost || String(req?.headers?.host || "").trim();

  if (host) {
    return `${protocol}://${host}`;
  }

  const configuredDomain = String(process.env.WINGA_DOMAIN || "").trim();
  if (configuredDomain) {
    return `https://${configuredDomain.replace(/^https?:\/\//i, "")}`;
  }

  return `${protocol}://localhost:${PORT}`;
}

function getProductShareAssetOrigin(req) {
  const configuredBaseUrl = String(
    process.env.WINGA_SHARE_API_BASE_URL
    || process.env.WINGA_PRODUCTION_API_BASE_URL
    || process.env.RENDER_EXTERNAL_URL
    || ""
  ).trim();

  if (configuredBaseUrl) {
    try {
      const parsed = new URL(configuredBaseUrl);
      if (parsed.pathname.endsWith("/api")) {
        parsed.pathname = parsed.pathname.replace(/\/api\/?$/, "/");
      } else if (!parsed.pathname || parsed.pathname === "/") {
        parsed.pathname = "/";
      }
      return `${parsed.origin}${parsed.pathname === "/" ? "" : parsed.pathname.replace(/\/+$/, "")}`.replace(/\/+$/, "");
    } catch (error) {
      // Fall through to the defaults below.
    }
  }

  const requestOrigin = getPublicRequestOrigin(req);
  if (/onrender\.com$/i.test(requestOrigin)) {
    return requestOrigin.replace(/\/+$/, "");
  }

  return "https://winga-pflp.onrender.com";
}

function isCrawlerRequest(req) {
  const userAgent = String(req?.headers?.["user-agent"] || "").toLowerCase();
  return /(facebookexternalhit|facebot|twitterbot|linkedinbot|slackbot|telegrambot|whatsapp|googlebot|bingbot|discordbot|skypeuripreview|applebot)/i.test(userAgent);
}

function getProductShareImageUrl(product, publicOrigin, assetOrigin) {
  const candidates = [
    ...(Array.isArray(product?.images) ? product.images : []),
    product?.image || ""
  ].filter(Boolean);

  for (const candidate of candidates) {
    const delivered = resolveProductImageForDelivery(candidate, "");
    if (!delivered) {
      continue;
    }
    if (/^https?:\/\//i.test(delivered)) {
      return delivered;
    }
    if (delivered.startsWith("/uploads/")) {
      return `${assetOrigin.replace(/\/+$/, "")}${delivered}`;
    }
    if (delivered.startsWith("/")) {
      return `${publicOrigin.replace(/\/+$/, "")}${delivered}`;
    }
  }

  return `${publicOrigin}/share-og.svg`;
}

function getProductShareImageVersion(product) {
  const candidate = String(product?.updatedAt || product?.createdAt || "").trim();
  if (!candidate) {
    return "";
  }
  return candidate.replace(/[^0-9A-Za-z]/g, "");
}

function appendImageVersion(url, version) {
  const safeUrl = String(url || "").trim();
  const safeVersion = String(version || "").trim();
  if (!safeUrl || !safeVersion) {
    return safeUrl;
  }
  return `${safeUrl}${safeUrl.includes("?") ? "&" : "?"}v=${encodeURIComponent(safeVersion)}`;
}

function getOgImageMimeType(imageUrl) {
  const safeUrl = String(imageUrl || "").trim().toLowerCase();
  if (!safeUrl) {
    return "";
  }
  if (safeUrl.includes(".png")) {
    return "image/png";
  }
  if (safeUrl.includes(".webp")) {
    return "image/webp";
  }
  if (safeUrl.includes(".avif")) {
    return "image/avif";
  }
  if (safeUrl.includes(".gif")) {
    return "image/gif";
  }
  if (safeUrl.includes(".svg")) {
    return "image/svg+xml";
  }
  if (safeUrl.includes(".jpg") || safeUrl.includes(".jpeg")) {
    return "image/jpeg";
  }
  return "";
}

function getOgImageDimensions(imageUrl) {
  const safeUrl = String(imageUrl || "").trim().toLowerCase();
  if (!safeUrl) {
    return { width: "", height: "" };
  }
  if (safeUrl.includes("/share-og.svg") || safeUrl.includes(".svg")) {
    return { width: "1200", height: "630" };
  }
  return { width: "1200", height: "1200" };
}

function getProductShareTitle(product) {
  const name = sanitizePlainText(product?.name || "", 120);
  return name || "Winga product";
}

function getProductShareDescription(product) {
  const caption = sanitizePlainText(product?.description || product?.caption || "", 180);
  if (caption) {
    return caption;
  }

  const parts = [];
  const category = sanitizePlainText(product?.category || "", 60);
  const price = normalizeOptionalPrice(product?.price);

  if (category) parts.push(category);
  if (price != null) parts.push(`Bei ${formatPrice(price, { locale: "sw-TZ", currencyCode: "TZS" })}`);

  if (parts.length) {
    return parts.join(" · ");
  }

  return "Tazama bidhaa hii kwenye Winga.";
}

function buildProductShareHtml({ title, description, canonicalUrl, imageUrl }) {
  const safeTitle = escapeHtml(title);
  const safeDescription = escapeHtml(description);
  const safeCanonicalUrl = escapeHtml(canonicalUrl);
  const safeImageUrl = escapeHtml(imageUrl || `${new URL(canonicalUrl).origin}/share-og.svg`);
  const ogImageType = getOgImageMimeType(imageUrl || "");
  const ogImageDimensions = getOgImageDimensions(imageUrl || "");
  const ogImageTags = `
  <meta property="og:image" content="${safeImageUrl}">
  <meta property="og:image:secure_url" content="${safeImageUrl}">
  ${ogImageType ? `<meta property="og:image:type" content="${escapeHtml(ogImageType)}">` : ""}
  ${ogImageDimensions.width ? `<meta property="og:image:width" content="${ogImageDimensions.width}">` : ""}
  ${ogImageDimensions.height ? `<meta property="og:image:height" content="${ogImageDimensions.height}">` : ""}
  <meta property="og:image:alt" content="${safeTitle}">
  <meta name="twitter:image" content="${safeImageUrl}">
  <meta name="twitter:image:alt" content="${safeTitle}">`;

  const metaBlock = `
  <meta name="description" content="${safeDescription}">
  <link rel="canonical" href="${safeCanonicalUrl}">
  <meta property="og:type" content="product">
  <meta property="og:title" content="${safeTitle}">
  <meta property="og:description" content="${safeDescription}">
  <meta property="og:url" content="${safeCanonicalUrl}">${ogImageTags}
  <meta property="og:site_name" content="Winga">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:title" content="${safeTitle}">
  <meta name="twitter:description" content="${safeDescription}">`;

  const baseHtml = String(APP_HTML_TEMPLATE || "")
    .replace(/<meta\s+(?:name="description"|property="og:[^"]+"|name="twitter:[^"]+")[^>]*>\s*/gi, "")
    .replace(/<link\s+rel="canonical"[^>]*>\s*/gi, "")
    || `<!DOCTYPE html>
<html lang="sw">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <meta name="winga-build" content="">
  <title>${safeTitle}</title>
</head>
<body>
  <div id="app-container"></div>
</body>
</html>`;

  const titlePatched = baseHtml.replace(/<title>[^<]*<\/title>/i, `<title>${safeTitle}</title>`);
  if (titlePatched.includes('name="winga-build"')) {
    return titlePatched.replace(/(<meta name="winga-build" content="[^"]*">)/i, `$1${metaBlock}`);
  }
  return titlePatched.replace(/(<meta name="viewport" content="width=device-width, initial-scale=1.0">)/i, `$1${metaBlock}`);
}

function getAllowedOrigins() {
  if (CONFIGURED_ALLOWED_ORIGINS.length) {
    return CONFIGURED_ALLOWED_ORIGINS;
  }

  if (NODE_ENV !== "production") {
    return [
      "http://localhost:3000",
      "http://127.0.0.1:3000",
      "http://localhost:5173",
      "http://127.0.0.1:5173",
      "http://localhost:4173",
      "http://127.0.0.1:4173",
      "http://localhost:5500",
      "http://127.0.0.1:5500"
    ];
  }

  return [];
}

function getCorsOrigin(req) {
  const origin = String(req.headers.origin || "").trim();
  if (!origin) {
    return "";
  }
  return getAllowedOrigins().includes(origin) ? origin : "";
}

function isUnsafeApiMethod(method = "GET") {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(String(method || "GET").toUpperCase());
}

function validateUnsafeApiOrigin(req, pathname = "") {
  if (!String(pathname || "").startsWith("/api/") || !isUnsafeApiMethod(req.method) || isServerToServerWebhookPath(pathname)) {
    return { ok: true };
  }
  const fetchSite = String(req.headers["sec-fetch-site"] || "").trim().toLowerCase();
  if (fetchSite === "cross-site") {
    return {
      ok: false,
      reason: "cross_site_fetch_metadata",
      origin: String(req.headers.origin || "").trim()
    };
  }
  const origin = String(req.headers.origin || "").trim();
  if (!origin) {
    return { ok: true };
  }
  if (getAllowedOrigins().includes(origin)) {
    return { ok: true };
  }
  return {
    ok: false,
    origin
  };
}

function getCspHeader(req) {
  const allowedOrigins = Array.from(new Set(["'self'", ...getAllowedOrigins()]));
  return [
    "default-src 'self'",
    "base-uri 'self'",
    "form-action 'self'",
    "frame-ancestors 'none'",
    "object-src 'none'",
    "img-src 'self' data: blob: https://media.wingamarket.com https://wingamarket.com https://*.cloudflarestream.com https://*.videodelivery.net",
    "font-src 'self' data:",
    "media-src 'self' data: blob: https://*.cloudflarestream.com https://*.videodelivery.net",
    "script-src 'self'",
    "script-src-elem 'self'",
    "script-src-attr 'none'",
    "style-src 'self'",
    "style-src-elem 'self' 'unsafe-inline'",
    "style-src-attr 'unsafe-inline'",
    `connect-src wss://winga-phoenix.onrender.com ${allowedOrigins.join(" ")} https://*.cloudflarestream.com https://*.videodelivery.net`,
    "worker-src 'self'",
    "manifest-src 'self'",
    "frame-src https://*.cloudflarestream.com https://*.videodelivery.net",
    "upgrade-insecure-requests"
  ].join("; ");
}

function buildSecurityHeaders(statusCode, extraHeaders = {}, req = null) {
  const corsOrigin = req ? getCorsOrigin(req) : "";
  const headers = {
    "X-Content-Type-Options": "nosniff",
    "X-Frame-Options": "DENY",
    "Referrer-Policy": "no-referrer",
    "Permissions-Policy": "camera=(), microphone=(), geolocation=(), payment=()",
    "Content-Security-Policy": getCspHeader(req),
    ...extraHeaders
  };

  if (NODE_ENV === "production" || String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase() === "https") {
    headers["Strict-Transport-Security"] = STRICT_TRANSPORT_SECURITY_HEADER;
  }

  if (corsOrigin) {
    headers["Access-Control-Allow-Origin"] = corsOrigin;
    headers["Vary"] = "Origin";
    headers["Access-Control-Allow-Methods"] = "GET,POST,PUT,PATCH,DELETE,OPTIONS";
    headers["Access-Control-Allow-Headers"] = "Content-Type, X-CSRF-Token, X-Winga-CSRF-Token, X-Winga-Audience-Id, X-Winga-Crypto-Proof, Idempotency-Key";
    headers["Access-Control-Allow-Credentials"] = "true";
  }

  if (statusCode >= 400 && !headers["Cache-Control"]) {
    headers["Cache-Control"] = "no-store";
  }

  return headers;
}

function buildPublicImageHeaders(filePath, contentType, req, cacheControl = "public, max-age=3600") {
  const stats = fs.statSync(filePath);
  return buildSecurityHeaders(200, {
    "Content-Type": contentType,
    "Content-Length": String(stats.size),
    "Cache-Control": cacheControl,
    "Cross-Origin-Resource-Policy": "cross-origin",
    "Access-Control-Allow-Origin": "*",
    "Timing-Allow-Origin": "*",
    "Content-Disposition": `inline; filename="${path.basename(filePath).replace(/"/g, "")}"`,
    "Last-Modified": stats.mtime.toUTCString()
  }, req);
}

function normalizeSharedPhoneViewerIds(value) {
  if (!Array.isArray(value)) {
    return [];
  }
  return Array.from(new Set(
    value
      .map((item) => normalizeIdentifier(item, 40))
      .filter(Boolean)
  )).slice(0, 60);
}

function getSharedPhoneViewerIds(user) {
  return normalizeSharedPhoneViewerIds(user?.sharedPhoneViewerIds);
}

function hasPersonCommerceRelationship(store, firstUsername, secondUsername) {
  const safeFirstUsername = normalizeIdentifier(firstUsername, 40);
  const safeSecondUsername = normalizeIdentifier(secondUsername, 40);
  if (!safeFirstUsername || !safeSecondUsername || safeFirstUsername === safeSecondUsername) {
    return false;
  }

  const hasOrderRelationship = (store.orders || []).some((order) => {
    const normalizedOrder = normalizeOrderRecord(order);
    return (
      normalizedOrder.buyerUsername === safeFirstUsername
      && normalizedOrder.sellerUsername === safeSecondUsername
    ) || (
      normalizedOrder.buyerUsername === safeSecondUsername
      && normalizedOrder.sellerUsername === safeFirstUsername
    );
  });
  if (hasOrderRelationship) {
    return true;
  }

  return (store.messages || []).some((message) => {
    const normalizedMessage = normalizeMessageRecord(message);
    const participants = new Set([normalizedMessage.senderId, normalizedMessage.receiverId].filter(Boolean));
    return participants.has(safeFirstUsername) && participants.has(safeSecondUsername);
  });
}

function canViewerSeeUserPhone(user, viewer = null) {
  if (!user) {
    return false;
  }
  if (!viewer) {
    return false;
  }
  if (isStaffRole(viewer.role) || viewer.username === user.username) {
    return true;
  }
  return getSharedPhoneViewerIds(user).includes(viewer.username);
}

function shouldExposeRelatedPersonRecord(user, viewer, store) {
  return Boolean(
    user
    && viewer
    && canCreateMarketplaceSupply(user.role)
    && canCreateMarketplaceSupply(viewer.role)
    && !isRestrictedUserStatus(user.status)
    && !isRestrictedUserStatus(viewer.status)
    && hasPersonCommerceRelationship(store, user.username, viewer.username)
  );
}

function roundTrustScore(value) {
  return Math.max(0, Math.min(100, Math.round(Number(value) || 0)));
}

function getTrustTierFromScore(score) {
  if (score >= 85) {
    return "Trusted";
  }
  if (score >= 70) {
    return "Strong";
  }
  if (score >= 55) {
    return "Growing";
  }
  return "New";
}

function buildSellerPublicStats(store, username = "") {
  const safeUsername = normalizeIdentifier(username, 40);
  if (!safeUsername) {
    return null;
  }

  const products = (store.products || []).map(normalizeProductRecord);
  const reviews = (store.reviews || []).map(normalizeReviewRecord);
  const orders = (store.orders || []).map(normalizeOrderRecord);
  const reports = (store.reports || []).map(normalizeReportRecord);
  const users = (store.users || []).map(normalizeUserRecord);

  const sellerProducts = products.filter((product) => product.uploadedBy === safeUsername);
  const approvedProducts = sellerProducts.filter((product) => product.status === "approved");
  const sellerProductIds = new Set(sellerProducts.map((product) => product.id));
  const sellerOrders = orders.filter((order) => order.sellerUsername === safeUsername);
  const completedOrders = sellerOrders.filter((order) => order.status === "delivered");
  const repeatBuyers = Object.values(
    sellerOrders.reduce((accumulator, order) => {
      if (!order.buyerUsername) {
        return accumulator;
      }
      accumulator[order.buyerUsername] = (accumulator[order.buyerUsername] || 0) + 1;
      return accumulator;
    }, {})
  ).filter((count) => count > 1).length;
  const sellerReviews = reviews.filter((review) => normalizeIdentifier(review.sellerId, 40) === safeUsername);
  const averageRating = sellerReviews.length
    ? sellerReviews.reduce((sum, review) => sum + Number(review.rating || 0), 0) / sellerReviews.length
    : 0;
  const openReports = reports.filter((report) =>
    report.status === "open"
    && (
      normalizeIdentifier(report.targetUserId, 40) === safeUsername
      || sellerProductIds.has(sanitizePlainText(report.targetProductId, 80))
    )
  ).length;
  const sellerRecord = users.find((user) => user.username === safeUsername) || null;

  let trustScore = 25;
  if (sellerRecord?.verifiedSeller) {
    trustScore += 22;
  }
  trustScore += Math.min(18, approvedProducts.length * 3);
  trustScore += Math.min(14, completedOrders.length * 2);
  trustScore += Math.min(16, Math.round(averageRating * 3));
  trustScore += Math.min(10, sellerReviews.length * 2);
  trustScore -= Math.min(18, openReports * 6);

  const roundedScore = roundTrustScore(trustScore);
  return {
    trustScore: roundedScore,
    trustTier: getTrustTierFromScore(roundedScore),
    approvedProducts: approvedProducts.length,
    completedOrders: completedOrders.length,
    repeatBuyers,
    averageRating: Number(averageRating.toFixed(1)),
    totalReviews: sellerReviews.length,
    openReports
  };
}

function sanitizeUser(user, options = {}) {
  const viewer = options.viewer || null;
  const store = options.store || null;
  const isSelf = Boolean(viewer && viewer.username === user.username);
  const hasSellingActivity = Boolean(
    user.verifiedSeller
    || user.verificationSubmittedAt
    || (store?.products || []).some((product) =>
      product.uploadedBy === user.username && product.status !== "rejected"
    )
  );
  const sellingDetailsVisible = isSelf || hasSellingActivity;
  const phoneVisible = canViewerSeeUserPhone(user, viewer);
  const phoneVisibility = isSelf
    ? "self"
    : phoneVisible ? "shared" : "private";
  return {
    username: user.username,
    fullName: user.fullName || user.username,
    primaryCategory: user.primaryCategory || "",
    role: user.role || "seller",
    status: user.status || "active",
    whatsappNumber: phoneVisible
      ? String(user.whatsappNumber || user.phoneNumber || "").replace(/\D/g, "").slice(0, 20)
      : "",
    whatsappVerificationStatus: user.whatsappVerificationStatus || "verified",
    whatsappVerifiedAt: user.whatsappVerifiedAt || "",
    verifiedSeller: Boolean(user.verifiedSeller),
    verificationStatus: user.verificationStatus || (user.verifiedSeller ? "verified" : "unverified"),
    profileImage: user.profileImage || "",
    paymentProvider: sellingDetailsVisible ? (user.paymentProvider || "") : "",
    paymentNumber: sellingDetailsVisible ? String(user.paymentNumber || "").replace(/\D/g, "").slice(0, 20) : "",
    paymentRecipientName: sellingDetailsVisible ? (user.paymentRecipientName || user.fullName || user.username) : "",
    paymentInstructions: sellingDetailsVisible ? (user.paymentInstructions || "") : "",
    createdAt: user.createdAt || "",
    phoneVisibility,
    hasSellingActivity,
    sellerStats: hasSellingActivity && store ? buildSellerPublicStats(store, user.username) : null,
    canReceivePhoneShare: Boolean(
      viewer
      && viewer.username !== user.username
      && canCreateMarketplaceSupply(viewer.role)
      && canCreateMarketplaceSupply(user.role)
      && !isRestrictedUserStatus(viewer.status)
      && !isRestrictedUserStatus(user.status)
      && hasPersonCommerceRelationship(store, viewer.username, user.username)
    )
  };
}

function buildSelfSessionPayload(user, options = {}) {
  const sessionId = options.session?.username === user.username
    ? sanitizePlainText(options.session.sessionId || "", 80)
    : "";
  return {
    ...sanitizeUser(user, { viewer: user }),
    ...(sessionId ? { sessionId } : {}),
    phoneNumber: String(user.phoneNumber || "").replace(/\D/g, "").slice(0, 20),
    paymentProvider: user.paymentProvider || "",
    paymentNumber: String(user.paymentNumber || "").replace(/\D/g, "").slice(0, 20),
    paymentRecipientName: user.paymentRecipientName || user.fullName || user.username,
    paymentInstructions: user.paymentInstructions || "",
    pendingWhatsappNumber: String(user.pendingWhatsappNumber || "").replace(/\D/g, "").slice(0, 20),
    pendingWhatsappExpiresAt: user.pendingWhatsappExpiresAt || "",
    sessionPolicy: buildSessionPolicyPayload(),
    ...(options.security ? { security: options.security } : {})
  };
}

function sanitizeModeratorUser(user) {
  return {
    username: user.username,
    fullName: user.fullName || user.username,
    phoneNumber: maskSensitiveValue(user.phoneNumber || ""),
    nationalIdMasked: maskSensitiveValue(user.nationalId || ""),
    primaryCategory: user.primaryCategory || "",
    role: user.role || "seller",
    status: user.status || "active",
    verifiedSeller: Boolean(user.verifiedSeller),
    verificationStatus: user.verificationStatus || (user.verifiedSeller ? "verified" : "unverified"),
    verificationSubmittedAt: user.verificationSubmittedAt || "",
    identityDocumentType: user.identityDocumentType || "",
    hasIdentityDocument: Boolean(user.identityDocumentImage),
    moderatedAt: user.moderatedAt || "",
    moderatedBy: user.moderatedBy || "",
    moderationReason: user.moderationReason || "",
    moderationNote: user.moderationNote || ""
  };
}

function sanitizeAdminUser(user) {
  return {
    username: user.username,
    fullName: user.fullName || user.username,
    phoneNumber: user.phoneNumber || "",
    nationalIdMasked: maskSensitiveValue(user.nationalId || ""),
    primaryCategory: user.primaryCategory || "",
    role: user.role || "seller",
    status: user.status || "active",
    verifiedSeller: Boolean(user.verifiedSeller),
    verificationStatus: user.verificationStatus || (user.verifiedSeller ? "verified" : "unverified"),
    verificationSubmittedAt: user.verificationSubmittedAt || "",
    identityDocumentType: user.identityDocumentType || "",
    identityDocumentNumberMasked: maskSensitiveValue(user.identityDocumentNumber || user.nationalId || ""),
    hasIdentityDocumentImage: Boolean(user.identityDocumentImage),
    identityDocumentImage: user.identityDocumentImage || "",
    profileImage: user.profileImage || "",
    moderationReason: user.moderationReason || "",
    moderationNote: user.moderationNote || "",
    moderatedAt: user.moderatedAt || "",
    moderatedBy: user.moderatedBy || "",
    createdAt: user.createdAt || ""
  };
}

function sanitizeVisibleProduct(product, viewer = null, storeRef = null) {
  const normalizedProduct = normalizeProductRecord(product);
  const storedDemandSummary = product?.demandSummary && typeof product.demandSummary === "object"
    ? product.demandSummary
    : (Array.isArray(storeRef?.productDemandSummaries)
      ? storeRef.productDemandSummaries.find((summary) => summary?.productId === normalizedProduct.id)
      : null);
  const demandSummary = storedDemandSummary && typeof storedDemandSummary === "object"
    ? {
      totalDemand: Math.max(0, Number(storedDemandSummary.totalDemand || 0)),
      waitingUsers: Math.max(0, Number(storedDemandSummary.waitingUsers || 0)),
      restockInterest: Math.max(0, Number(storedDemandSummary.restockInterest || 0)),
      demandScore: Math.max(0, Number(storedDemandSummary.demandScore || 0)),
      topColors: Array.isArray(storedDemandSummary.topColors) ? storedDemandSummary.topColors.slice(0, 5) : [],
      topSizes: Array.isArray(storedDemandSummary.topSizes) ? storedDemandSummary.topSizes.slice(0, 5) : [],
      lastDemandAt: sanitizePlainText(storedDemandSummary.lastDemandAt || "", 40)
    }
    : null;
  const allowPlaceholder = Boolean(product?.imageFallbackEligible || normalizedProduct.imageFallbackEligible);
  const deliveredImages = (Array.isArray(normalizedProduct.images) ? normalizedProduct.images : [])
    .map((image) => resolveProductImageForDelivery(image, "", allowPlaceholder))
    .filter(Boolean);
  const deliveredPrimaryImage = resolveProductImageForDelivery(
    normalizedProduct.image || deliveredImages[0] || "",
    "",
    allowPlaceholder
  );
  const isStaffViewer = Boolean(viewer && isStaffRole(viewer.role));
  const isOwner = Boolean(viewer && normalizedProduct.uploadedBy === viewer.username);
  const canSeeModerationData = isStaffViewer || isOwner;
  const owner = storeRef ? getUserByUsername(storeRef, normalizedProduct.uploadedBy) : null;

  if (!canSeeModerationData && normalizedProduct.status !== "approved") {
    return null;
  }
  if (!canSeeModerationData && ((!viewer && normalizedProduct.visibility !== 'public')
    || (owner && owner.status !== 'active'))) return null;

  const safeProduct = {
    ...normalizedProduct,
    image: deliveredPrimaryImage || deliveredImages[0] || "",
    images: deliveredImages.length ? deliveredImages : [deliveredPrimaryImage].filter(Boolean),
    mediaItems: normalizeProductMediaItems(normalizedProduct).map((item) => item.type === "image"
      ? {
        ...item,
        url: resolveProductImageForDelivery(item.url, "", allowPlaceholder),
        posterUrl: resolveProductImageForDelivery(item.posterUrl, "", allowPlaceholder),
        thumbnailUrl: resolveProductImageForDelivery(item.thumbnailUrl, "", allowPlaceholder)
      }
      : item),
    whatsapp: normalizedProduct.whatsapp || String(owner?.whatsappNumber || owner?.phoneNumber || "").replace(/\D/g, "").slice(0, 20),
    demandSummary
  };
  const hasPublicReadyVideo = safeProduct.mediaItems.some((item) => item.type === "video"
    && item.status === "ready"
    && item.moderationStatus !== "rejected"
    && item.provider === "cloudflare-stream"
    && /^[A-Za-z0-9_-]{8,128}$/.test(String(item.providerId || "")));
  if (!safeProduct.image && (!Array.isArray(safeProduct.images) || safeProduct.images.length === 0) && !hasPublicReadyVideo && !canSeeModerationData) {
    return null;
  }
  if (!canSeeModerationData) {
    safeProduct.moderationNote = "";
    safeProduct.moderatedAt = "";
    safeProduct.moderatedBy = "";
    safeProduct.originalProductId = "";
    safeProduct.originalSellerId = "";
    safeProduct.resellerId = "";
    safeProduct.resalePrice = null;
    safeProduct.resoldStatus = "original";
  }
  delete safeProduct.imageArchives;
  delete safeProduct.imageFallbackEligible;
  return safeProduct;
}

function buildVisibleProducts(store, viewer = null) {
  return (store.products || [])
    .map((product) => sanitizeVisibleProduct(product, viewer, store))
    .filter(Boolean)
    .sort((first, second) => {
      const parsedSecondTime = new Date(second?.createdAt || second?.updatedAt || 0).getTime();
      const parsedFirstTime = new Date(first?.createdAt || first?.updatedAt || 0).getTime();
      const secondTime = Number.isFinite(parsedSecondTime) ? parsedSecondTime : 0;
      const firstTime = Number.isFinite(parsedFirstTime) ? parsedFirstTime : 0;
      if (secondTime !== firstTime) {
        return secondTime - firstTime;
      }
      return String(second?.id || "").localeCompare(String(first?.id || ""));
    });
}

function toProductListItem(product) {
  if (!product || typeof product !== "object") {
    return null;
  }
  return {
    id: product.id || "",
    name: product.name || "",
    price: Number(product.price || 0),
    image: product.image || "",
    images: Array.isArray(product.images) ? product.images : [],
    mediaItems: normalizeProductMediaItems(product),
    shop: product.shop || "",
    category: product.category || "",
    uploadedBy: product.uploadedBy || "",
    verifiedSeller: Boolean(product.verifiedSeller),
    status: product.status || "approved",
    availability: product.availability || "available",
    fitMode: product.fitMode || "cover",
    createdAt: product.createdAt || "",
    whatsapp: product.whatsapp || "",
    imageCount: Array.isArray(product.images) ? product.images.length : 0
  };
}

function paginateProducts(products, options = {}) {
  const source = Array.isArray(products) ? products : [];
  const requestedOffset = Number.parseInt(options.offset, 10);
  const requestedLimit = Number.parseInt(options.limit, 10);
  const offset = Number.isFinite(requestedOffset) && requestedOffset > 0 ? requestedOffset : 0;
  const maxLimit = Number.isFinite(options.maxLimit) && options.maxLimit > 0 ? options.maxLimit : MAX_API_PRODUCT_LIMIT;
  const fallbackLimit = Number.isFinite(options.fallbackLimit) && options.fallbackLimit > 0 ? options.fallbackLimit : maxLimit;
  const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
    ? Math.min(requestedLimit, maxLimit)
    : Math.min(fallbackLimit, maxLimit);
  const items = source.slice(offset, offset + limit);
  const lastItem = items[items.length - 1] || null;
  return {
    items,
    offset,
    limit,
    total: source.length,
    hasMore: offset + items.length < source.length,
    nextCursor: offset + items.length < source.length && lastItem?.createdAt && lastItem?.id
      ? `${lastItem.createdAt}|${lastItem.id}`
      : ""
  };
}

function buildVisibleUsers(store, viewer = null, blockedUsernames = new Set()) {
  const isStaffViewer = Boolean(viewer && isStaffRole(viewer.role));
  return (store.users || [])
    .filter((user) => {
      if (isStaffViewer) {
        return true;
      }
      if (viewer && user.username === viewer.username) {
        return true;
      }
      if (blockedUsernames.has(user.username)) {
        return false;
      }
      if (user.role === "seller" && !isRestrictedUserStatus(user.status)) {
        return true;
      }
      return shouldExposeRelatedPersonRecord(user, viewer, store);
    })
    .map((user) => sanitizeUser(user, { viewer, store }));
}

function clearPendingWhatsappState(user, overrides = {}) {
  return {
    ...user,
    pendingWhatsappNumber: "",
    pendingWhatsappCodeHash: "",
    pendingWhatsappRequestedAt: "",
    pendingWhatsappExpiresAt: "",
    ...overrides
  };
}

function applySellerWhatsappToProducts(store, username, whatsappNumber) {
  const normalizedWhatsapp = String(whatsappNumber || "").replace(/\D/g, "").slice(0, 20);
  return (store.products || []).map((product) =>
    product.uploadedBy === username
      ? {
          ...product,
          whatsapp: normalizedWhatsapp,
          updatedAt: new Date().toISOString()
        }
      : product
  );
}
async function persistSelfUserRecordChange(store, currentUser, nextUser, options = {}) {
  const syncWhatsapp = options.syncWhatsapp === true;
  if (postgresStore?.updateUserRecord) {
    const result = await postgresStore.updateUserRecord(nextUser, {
      expectedRowVersion: Number(currentUser.rowVersion || 0),
      syncWhatsapp
    });
    if (!result.updated) {
      return {
        updated: false,
        conflictField: result.conflictField || "",
        user: nextUser
      };
    }
    return {
      updated: true,
      conflictField: "",
      user: { ...nextUser, rowVersion: result.rowVersion }
    };
  }

  const users = (store.users || []).map((item) => item.username === currentUser.username ? nextUser : item);
  const sessions = syncWhatsapp
    ? (store.sessions || []).map((item) => item.username === currentUser.username
      ? {
          ...item,
          fullName: nextUser.fullName || item.fullName || item.username,
          role: nextUser.role || item.role || "seller",
          status: nextUser.status || item.status || "active",
          profileImage: nextUser.profileImage || "",
          verificationStatus: nextUser.verificationStatus || item.verificationStatus || "",
          whatsappNumber: nextUser.whatsappNumber || item.whatsappNumber || "",
          whatsappVerificationStatus: nextUser.whatsappVerificationStatus || item.whatsappVerificationStatus || "verified",
          primaryCategory: nextUser.primaryCategory || item.primaryCategory || ""
        }
      : item)
    : (store.sessions || []);
  const products = syncWhatsapp
    ? applySellerWhatsappToProducts(store, currentUser.username, nextUser.whatsappNumber || nextUser.phoneNumber || "")
    : (store.products || []);
  await writeStore({ ...store, users, sessions, products });
  return { updated: true, conflictField: "", user: nextUser };
}

function readWebhookSecret(req) {
  const directSecret = String(req.headers["x-winga-webhook-secret"] || "").trim();
  if (directSecret) {
    return directSecret;
  }
  return String(req.headers["x-webhook-secret"] || "").trim();
}

function verifyPaymentWebhookRequest(req, rawBody = "") {
  if (!PAYMENT_WEBHOOK_SECRET) {
    return NODE_ENV !== "production" && ALLOW_UNVERIFIED_MANUAL_PAYMENTS;
  }
  const timestamp = String(req.headers["x-winga-payment-timestamp"] || "").trim();
  const signature = String(req.headers["x-winga-payment-signature"] || "").trim().replace(/^sha256=/i, "");
  const timestampSeconds = Number(timestamp);
  const fresh = Number.isFinite(timestampSeconds)
    && Math.abs(Math.floor(Date.now() / 1000) - timestampSeconds) <= PAYMENT_WEBHOOK_MAX_AGE_SECONDS;
  if (fresh && /^[0-9a-f]{64}$/i.test(signature)) {
    const expected = crypto.createHmac("sha256", PAYMENT_WEBHOOK_SECRET)
      .update(`${timestamp}.${rawBody}`)
      .digest("hex");
    return timingSafeStringEqual(expected, signature);
  }
  return NODE_ENV !== "production" && timingSafeStringEqual(readWebhookSecret(req), PAYMENT_WEBHOOK_SECRET);
}

function createSession(user, req = null) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const context = getSessionRequestContext(req);
  return {
    sessionId: `sess-${crypto.randomBytes(12).toString("hex")}`,
    token: crypto.randomBytes(32).toString("hex"),
    username: user.username,
    fullName: user.fullName || user.username,
    primaryCategory: user.primaryCategory || "",
    role: user.role || "seller",
    status: user.status || "active",
    whatsappNumber: String(user.whatsappNumber || user.phoneNumber || "").replace(/\D/g, "").slice(0, 20),
    paymentProvider: user.paymentProvider || "",
    paymentNumber: String(user.paymentNumber || "").replace(/\D/g, "").slice(0, 20),
    paymentRecipientName: user.paymentRecipientName || user.fullName || user.username,
    paymentInstructions: user.paymentInstructions || "",
    whatsappVerificationStatus: user.whatsappVerificationStatus || "verified",
    profileImage: user.profileImage || "",
    verificationStatus: user.verificationStatus || (user.verifiedSeller ? "verified" : "unverified"),
    createdAt: nowIso,
    lastSeenAt: nowIso,
    lastRotatedAt: nowIso,
    ipHash: context.ipHash,
    userAgentHash: context.userAgentHash,
    deviceType: context.deviceType,
    cfRay: context.cfRay,
    stepUpVerifiedAt: nowIso,
    riskScore: 0,
    riskLevel: "low",
    expiresAt: now + SESSION_TTL_MS
  };
}

function maskSensitiveValue(value) {
  const source = String(value || "");
  if (!source) return "";
  if (source.length <= 4) return "*".repeat(source.length);
  return `${"*".repeat(Math.max(0, source.length - 4))}${source.slice(-4)}`;
}

function isValidRole(role) {
  return ALLOWED_ROLES.includes(role);
}

function isValidUserStatus(status) {
  return ALLOWED_USER_STATUSES.includes(status);
}

function isValidProductStatus(status) {
  return ALLOWED_PRODUCT_STATUSES.includes(status);
}

function isValidOrderStatus(status) {
  return ALLOWED_ORDER_STATUSES.includes(status);
}

function isValidPaymentStatus(status) {
  return ALLOWED_PAYMENT_STATUSES.includes(status);
}

function normalizeUserRecord(user) {
  const adminIdentity = getAdminSeedIdentity();
  const username = normalizeIdentifier(user.username, 40);
  const fullName = username === adminIdentity.username
    ? sanitizePlainText(user.fullName || user.displayName || adminIdentity.fullName || user.username, 120)
    : sanitizePlainText(user.fullName || user.displayName || user.username, 120);
  const phoneNumber = String(user.phoneNumber || "").replace(/\D/g, "").slice(0, 20);
  const whatsappNumber = String(user.whatsappNumber || phoneNumber || "").replace(/\D/g, "").slice(0, 20);
  const paymentNumber = String(user.paymentNumber || "").replace(/\D/g, "").slice(0, 20);
  const paymentProvider = sanitizePlainText(user.paymentProvider || "", 40).toLowerCase();
  const paymentRecipientName = sanitizePlainText(user.paymentRecipientName || user.fullName || user.username, 120);
  const paymentInstructions = sanitizePlainText(user.paymentInstructions || "", 240);
  return {
    ...user,
    username,
    fullName,
    phoneNumber,
    whatsappNumber,
    paymentProvider,
    paymentNumber,
    paymentRecipientName,
    paymentInstructions,
    whatsappVerificationStatus: user.whatsappVerificationStatus === "pending" ? "pending" : "verified",
    whatsappVerifiedAt: user.whatsappVerifiedAt || (whatsappNumber ? (user.createdAt || new Date().toISOString()) : ""),
    pendingWhatsappNumber: String(user.pendingWhatsappNumber || "").replace(/\D/g, "").slice(0, 20),
    pendingWhatsappCodeHash: sanitizePlainText(user.pendingWhatsappCodeHash, 160),
    pendingWhatsappRequestedAt: user.pendingWhatsappRequestedAt || "",
    pendingWhatsappExpiresAt: user.pendingWhatsappExpiresAt || "",
    nationalId: sanitizePlainText(user.nationalId, 40).toUpperCase(),
    identityDocumentNumber: sanitizePlainText(user.identityDocumentNumber || user.nationalId, 40).toUpperCase(),
    primaryCategory: sanitizePlainText(user.primaryCategory, 60).toLowerCase(),
    role: isValidRole(user.role) ? user.role : (username === adminIdentity.username ? "admin" : "seller"),
    status: isValidUserStatus(user.status) ? user.status : "active",
    moderationReason: sanitizePlainText(user.moderationReason, 120),
    moderationNote: sanitizePlainText(user.moderationNote, 300),
    sharedPhoneViewerIds: normalizeSharedPhoneViewerIds(user.sharedPhoneViewerIds),
    verifiedSeller: Boolean(user.verifiedSeller),
    profileImage: isValidPrivateImageValue(user.profileImage || "") ? user.profileImage : "",
    identityDocumentType: ALLOWED_IDENTITY_DOCUMENT_TYPES.includes(user.identityDocumentType) ? user.identityDocumentType : "",
    identityDocumentImage: isValidPrivateImageValue(user.identityDocumentImage || "") ? user.identityDocumentImage : "",
    verificationStatus: ALLOWED_VERIFICATION_STATUSES.includes(user.verificationStatus)
      ? user.verificationStatus
      : (Boolean(user.verifiedSeller) ? "verified" : "unverified"),
    verificationSubmittedAt: user.verificationSubmittedAt || (Boolean(user.verifiedSeller) ? (user.createdAt || new Date().toISOString()) : ""),
    moderatedAt: user.moderatedAt || "",
    moderatedBy: normalizeIdentifier(user.moderatedBy, 40),
    updatedAt: user.updatedAt || user.createdAt || new Date().toISOString(),
    createdAt: user.createdAt || new Date().toISOString()
  };
}

function normalizeProductRecord(product) {
  const now = new Date().toISOString();
  const hasLegacyModerationFields = Object.prototype.hasOwnProperty.call(product, "status")
    || Object.prototype.hasOwnProperty.call(product, "moderationNote")
    || Object.prototype.hasOwnProperty.call(product, "moderatedAt")
    || Object.prototype.hasOwnProperty.call(product, "moderatedBy");
  const inferredStatus = "approved";
  const originalProductId = sanitizePlainText(product.originalProductId, 80);
  const originalSellerId = normalizeIdentifier(product.originalSellerId, 40);
  const resellerId = normalizeIdentifier(product.resellerId, 40);
  const normalizedResalePrice = normalizeOptionalPrice(product.resalePrice);
  const derivedResoldStatus = product.resoldStatus === "reposted" || originalProductId || originalSellerId || resellerId
    ? "reposted"
    : "original";
  const fitMode = String(product.fitMode || "").trim().toLowerCase() === "contain" ? "contain" : "cover";
  const mediaItems = normalizeProductMediaItems(product);
  return {
    ...product,
    name: sanitizePlainText(product.name, 120),
    price: normalizeOptionalPrice(product.price),
    shop: sanitizePlainText(product.shop, 120),
    whatsapp: String(product.whatsapp || "").replace(/\D/g, "").slice(0, 20),
    uploadedBy: normalizeIdentifier(product.uploadedBy, 40),
    category: sanitizePlainText(product.category, 60).toLowerCase(),
    visibility: ALLOWED_CONTENT_VISIBILITY.includes(String(product.visibility || "").toLowerCase())
      ? String(product.visibility).toLowerCase()
      : "public",
    status: isValidProductStatus(product.status) ? product.status : (hasLegacyModerationFields ? inferredStatus : "approved"),
    availability: product.availability === "sold_out"
      ? "sold_out"
      : product.availability === "reserved"
        ? "reserved"
        : "available",
    moderationNote: sanitizePlainText(product.moderationNote, 240),
    moderatedAt: product.moderatedAt || "",
    moderatedBy: normalizeIdentifier(product.moderatedBy, 40),
    originalProductId,
    originalSellerId,
    resellerId,
    resalePrice: derivedResoldStatus === "reposted" ? (normalizedResalePrice ?? normalizeOptionalPrice(product.price)) : null,
    resoldStatus: derivedResoldStatus,
    fitMode,
    mediaItems,
    createdAt: product.createdAt || now,
    updatedAt: product.updatedAt || now
  };
}

function normalizeOrderRecord(order) {
  const normalizedStatus = isValidOrderStatus(order.status) ? order.status : "placed";
  const normalizedPaymentStatus = isValidPaymentStatus(order.paymentStatus)
    ? order.paymentStatus
    : (["paid", "confirmed", "processing", "shipped", "delivered", "disputed"].includes(normalizedStatus) ? "paid" : "pending");
  const createdAt = order.createdAt || new Date().toISOString();
  const reserveExpiresAt = order.reserveExpiresAt
    || (normalizedStatus === "placed" && normalizedPaymentStatus === "pending"
      ? new Date(new Date(createdAt).getTime() + (24 * 60 * 60 * 1000)).toISOString()
      : "");
  const paymentIntentStatus = ["awaiting_reference", "submitted", "verified", "cancelled", "expired", "reconciliation_required"].includes(String(order.paymentIntentStatus || "").toLowerCase())
    ? String(order.paymentIntentStatus || "").toLowerCase()
    : (normalizedStatus === "cancelled" || normalizedPaymentStatus === "failed" || normalizedPaymentStatus === "cancelled"
      ? "cancelled"
      : normalizedPaymentStatus === "paid"
        ? "verified"
        : "submitted");
  return {
    ...order,
    productName: sanitizePlainText(order.productName, 120),
    items: (Array.isArray(order.items) ? order.items : []).slice(0, 10).map((item) => ({
      id: sanitizePlainText(item.id, 180),
      productId: sanitizePlainText(item.productId, 80),
      productName: sanitizePlainText(item.productName, 120),
      size: sanitizePlainText(item.size, 40),
      color: sanitizePlainText(item.color, 40),
      quantity: Math.max(1, Math.min(99, Math.trunc(Number(item.quantity) || 1))),
      unitPrice: Number.isFinite(Number(item.unitPrice)) ? Math.max(0, Number(item.unitPrice)) : 0,
      currency: sanitizePlainText(item.currency || order.currency || "TZS", 3).toUpperCase()
    })),
    productImage: order.productImage || "",
    shop: sanitizePlainText(order.shop, 120),
    sellerUsername: normalizeIdentifier(order.sellerUsername, 40),
    buyerUsername: normalizeIdentifier(order.buyerUsername, 40),
    status: normalizedStatus,
    paymentStatus: normalizedPaymentStatus,
    paymentMethod: sanitizePlainText(order.paymentMethod || "mobile_money", 40).toLowerCase() || "mobile_money",
    paymentPhoneNumber: String(order.paymentPhoneNumber || "").replace(/\D/g, "").slice(0, 20),
    paymentProvider: sanitizePlainText(order.paymentProvider || "", 40).toLowerCase(),
    currency: sanitizePlainText(order.currency || "TZS", 3).toUpperCase() || "TZS",
    paymentRecipientName: sanitizePlainText(order.paymentRecipientName || order.sellerUsername || "", 120),
    paymentInstructions: sanitizePlainText(order.paymentInstructions || "", 240),
    transactionId: sanitizePlainText(order.transactionId, 80).toUpperCase(),
    paymentSubmittedAt: paymentIntentStatus === "awaiting_reference" ? "" : (order.paymentSubmittedAt || order.createdAt || new Date().toISOString()),
    paymentConfirmedAt: order.paymentConfirmedAt || "",
    paymentConfirmedBy: normalizeIdentifier(order.paymentConfirmedBy, 40),
    paymentIntentStatus,
    reserveExpiresAt,
    confirmedAt: order.confirmedAt || "",
    processingAt: order.processingAt || "",
    shippedAt: order.shippedAt || "",
    deliveryConfirmBy: order.deliveryConfirmBy || "",
    disputeWindowEndsAt: order.disputeWindowEndsAt || "",
    disputedAt: order.disputedAt || "",
    disputeReason: sanitizePlainText(order.disputeReason || "", 500),
    deliveredAt: order.deliveredAt || "",
    cancelledAt: order.cancelledAt || "",
    cancellationReason: sanitizePlainText(order.cancellationReason || "", 240),
    rowVersion: Math.max(1, Number(order.rowVersion || 1) || 1),
    createdAt
  };
}

function deriveProductAvailabilityFromOrders(orders, productId) {
  const productOrders = (Array.isArray(orders) ? orders : [])
    .map(normalizeOrderRecord)
    .filter((order) => order.productId === productId);

  if (productOrders.some((order) => order.status === "delivered")) {
    return "sold_out";
  }
  if (productOrders.some((order) => ["placed", "paid", "confirmed", "processing", "shipped", "disputed"].includes(order.status))) {
    return "reserved";
  }
  return "available";
}

function normalizePaymentRecord(payment) {
  const now = new Date().toISOString();
  return {
    id: sanitizePlainText(payment.id, 80) || `payment-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    orderId: sanitizePlainText(payment.orderId, 80),
    buyerUsername: normalizeIdentifier(payment.buyerUsername, 40),
    amountPaid: Number(payment.amountPaid || 0),
    currency: sanitizePlainText(payment.currency || "TZS", 3).toUpperCase() || "TZS",
    paymentMethod: sanitizePlainText(payment.paymentMethod || "mobile_money", 40).toLowerCase() || "mobile_money",
    paymentProvider: sanitizePlainText(payment.paymentProvider || "", 40).toLowerCase(),
    paymentNumber: String(payment.paymentNumber || "").replace(/\D/g, "").slice(0, 20),
    paymentRecipientName: sanitizePlainText(payment.paymentRecipientName || "", 120),
    paymentInstructions: sanitizePlainText(payment.paymentInstructions || "", 240),
    transactionReference: sanitizePlainText(payment.transactionReference || payment.receiptNumber || "", 80).toUpperCase(),
    receiptNumber: sanitizePlainText(payment.receiptNumber || payment.transactionReference || "", 80).toUpperCase(),
    paymentStatus: isValidPaymentStatus(payment.paymentStatus) ? payment.paymentStatus : "pending",
    payerDetails: {
      name: sanitizePlainText(payment?.payerDetails?.name || "", 120),
      phoneNumber: String(payment?.payerDetails?.phoneNumber || "").replace(/\D/g, "").slice(0, 20)
    },
    rawGatewayResponse: payment?.rawGatewayResponse && typeof payment.rawGatewayResponse === "object"
      ? payment.rawGatewayResponse
      : null,
    createdAt: payment.createdAt || now,
    updatedAt: payment.updatedAt || payment.createdAt || now
  };
}

function normalizeMessageRecord(message) {
  const now = new Date().toISOString();
  const senderId = normalizeIdentifier(message.senderId || message.senderUsername, 40);
  const receiverId = normalizeIdentifier(message.receiverId || message.receiverUsername, 40);
  const productId = sanitizePlainText(message.productId, 80);
  const conversationId = sanitizePlainText(message.conversationId, 160)
    || buildConversationId(senderId, receiverId, productId);
  const productItems = Array.isArray(message.productItems)
    ? message.productItems
        .map((item) => ({
          productId: sanitizePlainText(item?.productId, 80),
          productName: sanitizePlainText(item?.productName, 120),
          productImage: sanitizePlainText(item?.productImage, MAX_DATA_URL_LENGTH),
          price: normalizeOptionalPrice(item?.price),
          sellerId: normalizeIdentifier(item?.sellerId, 40),
          category: sanitizePlainText(item?.category, 80)
        }))
        .filter((item) => item.productId && item.productName)
        .slice(0, 10)
    : [];
  const messageType = ["text", "product_reference", "product_inquiry", "contact_share"].includes(message.messageType)
    ? message.messageType
    : (productItems.length > 1 ? "product_inquiry" : productItems.length === 1 ? "product_reference" : "text");
  return {
    id: sanitizePlainText(message.id, 80) || `msg-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    senderId,
    receiverId,
    conversationId,
    conversationSequence: typeof message.conversationSequence === "string" && /^[1-9][0-9]{0,18}$/.test(message.conversationSequence)
      ? message.conversationSequence : null,
    message: sanitizePlainText(message.message, 1000),
    messageType,
    productId,
    productName: sanitizePlainText(message.productName, 120),
    productItems,
    replyToMessageId: sanitizePlainText(message.replyToMessageId, 80),
    timestamp: message.timestamp || message.createdAt || now,
    createdAt: message.createdAt || message.timestamp || now,
    updatedAt: message.updatedAt || message.createdAt || message.timestamp || now,
    deliveredAt: message.deliveredAt || "",
    deviceDeliveredAt: message.deviceDeliveredAt || "",
    readAt: message.readAt || "",
    isDelivered: typeof message.isDelivered === "boolean" ? message.isDelivered : false,
    isRead: typeof message.isRead === "boolean" ? message.isRead : Boolean(message.readAt)
  };
}

function normalizeNotificationRecord(notification) {
  const now = new Date().toISOString();
  const type = ALLOWED_NOTIFICATION_TYPES.includes(notification.type) ? notification.type : "message";
  const variant = ["success", "warning", "error", "info"].includes(notification.variant)
    ? notification.variant
    : (type === "order" || type === "request" ? "success" : "info");
  return {
    id: sanitizePlainText(notification.id, 80) || `note-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    userId: normalizeIdentifier(notification.userId || notification.username, 40),
    actorUsername: normalizeIdentifier(notification.actorUsername || notification.actorId, 40),
    type,
    variant,
    messageId: sanitizePlainText(notification.messageId, 80),
    conversationId: sanitizePlainText(notification.conversationId, 160),
    title: sanitizePlainText(notification.title, 120),
    body: sanitizePlainText(notification.body, 240),
    readAt: notification.readAt || "",
    isRead: typeof notification.isRead === "boolean" ? notification.isRead : Boolean(notification.readAt),
    createdAt: notification.createdAt || now
  };
}

function buildOrderNotification({ recipientId, actorUsername, order, stage }) {
  const safeRecipientId = normalizeIdentifier(recipientId, 40);
  const safeActor = normalizeIdentifier(actorUsername, 40);
  const safeOrder = normalizeOrderRecord(order || {});
  const productLabel = sanitizePlainText(safeOrder.productName || "your product", 80);

  let title = "Order update";
  let body = `${productLabel} has a new update.`;

  if (stage === "created") {
    title = `${safeActor || "Mnunuzi"} ameweka order`;
    body = `Kuna order mpya ya ${productLabel}. Fungua order uone maelezo ya mnunuzi.`;
  } else if (stage === "paid") {
    title = `Malipo ya ${productLabel} yamethibitishwa`;
    body = `${safeActor || "Muuzaji"} amehakiki payment proof. Order iko tayari kwa uthibitisho wa muuzaji na maandalizi ya kuendelea.`;
  } else if (stage === "payment_rejected") {
    title = `Payment proof ya ${productLabel} imekataliwa`;
    body = `${safeActor || "Muuzaji"} hakuweza kuthibitisha malipo ya order hii. Fungua chat au jaribu tena ukiwa na reference sahihi.`;
  } else if (stage === "confirmed") {
    title = `Muuzaji amethibitisha ${productLabel}`;
    body = "Order imethibitishwa na sasa itaingia kwenye maandalizi ya usafirishaji.";
  } else if (stage === "processing") {
    title = `${productLabel} inaandaliwa`;
    body = "Muuzaji ameanza kuandaa order yako kwa usafirishaji.";
  } else if (stage === "shipped") {
    title = `${productLabel} imesafirishwa`;
    body = "Order imesafirishwa. Buyer atathibitisha baada ya kuipokea.";
  } else if (stage === "disputed") {
    title = `Dispute imefunguliwa kwa ${productLabel}`;
    body = "Order imesimamishwa kwa uchunguzi. Malipo na historia vitaendelea kulindwa hadi dispute iamuliwe.";
  } else if (stage === "delivered") {
    title = `Order ya ${productLabel} imekamilika`;
    body = `${safeActor || "Mnunuzi"} amethibitisha kupokea bidhaa hii.`;
  } else if (stage === "cancelled") {
    title = `Order ya ${productLabel} imefutwa`;
    body = `${safeActor || "Mnunuzi"} ameghairi order hii.`;
  }

  return normalizeNotificationRecord({
    userId: safeRecipientId,
    actorUsername: safeActor,
    type: "order",
    conversationId: safeOrder.id,
    title,
    body,
    variant: stage === "cancelled" || stage === "payment_rejected" || stage === "disputed" ? "warning" : "success",
    isRead: false,
    createdAt: new Date().toISOString()
  });
}

function buildSessionSecurityNotification({ userId, title, body, variant = "warning" }) {
  return normalizeNotificationRecord({
    userId,
    type: "message",
    title: title || "Session security update",
    body: body || "Kuna mabadiliko kwenye session yako ya Winga.",
    variant,
    isRead: false,
    createdAt: new Date().toISOString()
  });
}

function buildExternalSessionSecurityEvent({ event, userId, session = {}, req = null, risk = null, metadata = {} }) {
  const context = getSessionRequestContext(req);
  return {
    version: "session-security-event-v1",
    event: sanitizePlainText(event || "session_security_event", 80),
    userId: normalizeIdentifier(userId || session.username || "", 40),
    sessionId: sanitizePlainText(session.sessionId || "", 80),
    deviceType: session.deviceType || context.deviceType || "unknown",
    riskLevel: risk?.riskLevel || session.riskLevel || "low",
    riskScore: Math.max(0, Number(risk?.riskScore ?? session.riskScore ?? 0) || 0),
    reasons: Array.isArray(risk?.reasons) ? risk.reasons.slice(0, 6).map((item) => sanitizePlainText(item, 80)) : [],
    ipHash: context.ipHash || session.ipHash || "",
    userAgentHash: context.userAgentHash || session.userAgentHash || "",
    cfRay: context.cfRay || session.cfRay || "",
    createdAt: new Date().toISOString(),
    metadata: Object.fromEntries(Object.entries(metadata || {}).slice(0, 8).map(([key, value]) => [
      sanitizePlainText(key, 60),
      sanitizePlainText(value, 160)
    ]))
  };
}

function dispatchSessionSecurityEvent(eventPayload = {}) {
  if (!SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL || !SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET || typeof fetch !== "function") {
    return;
  }
  const targetUrl = SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL;
  setTimeout(() => {
    fetch(targetUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "X-Winga-Session-Security-Secret": SESSION_SECURITY_NOTIFICATION_WEBHOOK_SECRET,
        "User-Agent": "winga-session-security-dispatcher"
      },
      body: JSON.stringify(eventPayload)
    }).catch((error) => {
      console.warn("[WINGA] Session security notification dispatch failed.", error);
    });
  }, 0);
}

function getAccountRecoverySigningSecret() {
  if (ACCOUNT_RECOVERY_SECRET) {
    return ACCOUNT_RECOVERY_SECRET;
  }
  return NODE_ENV === "production"
    ? ""
    : crypto.createHash("sha256").update(CSRF_SECRET || DEVELOPMENT_CSRF_SECRET).digest("hex");
}

function isAccountRecoveryReady() {
  const hasSigningSecret = getAccountRecoverySigningSecret().length >= 32;
  if (NODE_ENV !== "production") {
    return hasSigningSecret;
  }
  return hasSigningSecret
    && Boolean(ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL)
    && Boolean(ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET)
    && Boolean(ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_ID) === Boolean(ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_SECRET);
}

function createAccountRecoveryCodeHash(challengeId, code) {
  const secret = getAccountRecoverySigningSecret();
  if (!secret) {
    return "";
  }
  return crypto.createHmac("sha256", secret)
    .update(`${String(challengeId || "")}:${String(code || "")}`)
    .digest("hex");
}
function createWhatsappVerificationCodeHash(username, destination, code) {
  const secret = getAccountRecoverySigningSecret();
  if (!secret) {
    return "";
  }
  return crypto.createHmac("sha256", secret)
    .update(`whatsapp-change:${normalizeIdentifier(username, 40)}:${String(destination || "")}:${String(code || "")}`)
    .digest("hex");
}

function serializePendingWhatsappCodeHash(codeHash, attempts = 0) {
  const safeHash = /^[0-9a-f]{64}$/i.test(String(codeHash || "")) ? String(codeHash).toLowerCase() : "";
  return safeHash ? `v1:${Math.max(0, Math.min(WHATSAPP_VERIFICATION_MAX_ATTEMPTS, Number(attempts || 0) || 0))}:${safeHash}` : "";
}

function parsePendingWhatsappCodeHash(value) {
  const source = String(value || "");
  const versionedMatch = source.match(/^v1:(\d+):([0-9a-f]{64})$/i);
  if (versionedMatch) {
    return {
      attempts: Math.max(0, Math.min(WHATSAPP_VERIFICATION_MAX_ATTEMPTS, Number(versionedMatch[1] || 0) || 0)),
      codeHash: versionedMatch[2].toLowerCase()
    };
  }
  return {
    attempts: 0,
    codeHash: /^[0-9a-f]{64}$/i.test(source) ? source.toLowerCase() : ""
  };
}

function buildAccountRecoveryRelayHeaders(userAgent) {
  const headers = {
    "Content-Type": "application/json",
    "X-Winga-Recovery-Secret": ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET,
    "User-Agent": userAgent
  };
  if (ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_ID && ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_SECRET) {
    headers["CF-Access-Client-Id"] = ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_ID;
    headers["CF-Access-Client-Secret"] = ACCOUNT_RECOVERY_CF_ACCESS_CLIENT_SECRET;
  }
  return headers;
}

async function isAccountRecoveryRelayAccepted(response) {
  if (!response?.ok) {
    return false;
  }
  const contentType = String(response.headers?.get?.("content-type") || "").toLowerCase();
  if (!contentType.includes("application/json")) {
    return false;
  }
  try {
    const relayPayload = await response.json();
    return relayPayload?.ok === true
      && (relayPayload.accepted === true || relayPayload.deduped === true || relayPayload.queued === true);
  } catch {
    return false;
  }
}
async function dispatchAccountRecoveryCode({ challengeId, username, destination, code, expiresAt, suppress = false }) {
  if (NODE_ENV !== "production" && !ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL) {
    return { delivered: true, mode: "preview" };
  }
  if (!ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL || !ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET || typeof fetch !== "function") {
    return { delivered: false, mode: "unavailable" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL, {
      method: "POST",
      headers: buildAccountRecoveryRelayHeaders("winga-account-recovery"),
      body: JSON.stringify({
        version: "account-recovery-code-v1",
        challengeId,
        userId: username || "privacy-envelope",
        destination: suppress ? "00000000" : destination,
        channel: "sms",
        code,
        expiresAt,
        suppress: Boolean(suppress)
      }),
      signal: controller.signal
    });
    const accepted = await isAccountRecoveryRelayAccepted(response);
    return { delivered: accepted, mode: accepted ? "queued" : "relay_error" };
  } catch (error) {
    console.warn("[WINGA] Account recovery relay request failed.", {
      error: String(error?.message || error || "unknown").slice(0, 160)
    });
    return { delivered: false, mode: "relay_error" };
  } finally {
    clearTimeout(timeoutId);
  }
}

async function dispatchWhatsappVerificationCode({ challengeId, username, destination, code, expiresAt }) {
  if (NODE_ENV !== "production" && !ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL) {
    return { delivered: true, mode: "preview" };
  }
  if (!ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL || !ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET || typeof fetch !== "function") {
    return { delivered: false, mode: "unavailable" };
  }

  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), 8000);
  try {
    const response = await fetch(ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_URL, {
      method: "POST",
      headers: buildAccountRecoveryRelayHeaders("winga-phone-verification"),
      body: JSON.stringify({
        version: "account-verification-code-v1",
        challengeId,
        userId: username,
        destination,
        channel: "sms",
        purpose: "phone_change",
        code,
        expiresAt,
        suppress: false
      }),
      signal: controller.signal
    });
    const accepted = await isAccountRecoveryRelayAccepted(response);
    return { delivered: accepted, mode: accepted ? "queued" : "relay_error" };
  } catch (error) {
    console.warn("[WINGA] Phone verification relay request failed.", {
      error: String(error?.message || error || "unknown").slice(0, 160)
    });
    return { delivered: false, mode: "relay_error" };
  } finally {
    clearTimeout(timeoutId);
  }
}
function normalizePromotionRecord(promotion) {
  const now = new Date().toISOString();
  const type = ALLOWED_PROMOTION_TYPES.includes(promotion.type) ? promotion.type : "starter_day";
  const config = PROMOTION_CONFIG[type] || PROMOTION_CONFIG.starter_day;
  return {
    id: sanitizePlainText(promotion.id, 80) || `promo-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    productId: sanitizePlainText(promotion.productId, 80),
    sellerUsername: normalizeIdentifier(promotion.sellerUsername, 40),
    type,
    status: ALLOWED_PROMOTION_STATUSES.includes(promotion.status) ? promotion.status : "pending",
    amountPaid: Number(promotion.amountPaid || config.amount || 0),
    paymentMethod: sanitizePlainText(promotion.paymentMethod || "mobile_money", 40).toLowerCase() || "mobile_money",
    transactionReference: sanitizePlainText(promotion.transactionReference, 80).toUpperCase(),
    paymentStatus: isValidPaymentStatus(promotion.paymentStatus) ? promotion.paymentStatus : "pending",
    startDate: promotion.startDate || now,
    endDate: promotion.endDate || new Date(Date.now() + (config.durationDays * 24 * 60 * 60 * 1000)).toISOString(),
    createdAt: promotion.createdAt || now,
    updatedAt: promotion.updatedAt || promotion.createdAt || now,
    approvedAt: promotion.approvedAt || "",
    baselineViews: Math.max(0, Number(promotion.baselineViews || 0)),
    baselineLikes: Math.max(0, Number(promotion.baselineLikes || 0)),
    disabledAt: promotion.disabledAt || "",
    disabledBy: normalizeIdentifier(promotion.disabledBy, 40)
  };
}

function normalizeReviewRecord(review) {
  const now = new Date().toISOString();
  return {
    id: sanitizePlainText(review.id, 80) || `review-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    userId: normalizeIdentifier(review.userId || review.username, 40),
    productId: sanitizePlainText(review.productId, 80),
    sellerId: normalizeIdentifier(review.sellerId || review.uploadedBy, 40),
    rating: Math.max(1, Math.min(5, Number(review.rating || 0))),
    comment: sanitizePlainText(review.comment, 500),
    visibility: ALLOWED_CONTENT_VISIBILITY.includes(String(review.visibility || "").toLowerCase())
      ? String(review.visibility).toLowerCase()
      : "public",
    verifiedBuyer: Boolean(review.verifiedBuyer),
    date: review.date || review.createdAt || now
  };
}

function normalizeReportRecord(report) {
  const now = new Date().toISOString();
  return {
    id: sanitizePlainText(report.id, 80) || `report-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    targetType: ALLOWED_REPORT_TARGETS.includes(report.targetType) ? report.targetType : "product",
    targetUserId: normalizeIdentifier(report.targetUserId, 40),
    targetProductId: sanitizePlainText(report.targetProductId, 80),
    reporterUserId: normalizeIdentifier(report.reporterUserId, 40),
    reason: sanitizePlainText(report.reason, 120),
    description: sanitizePlainText(report.description, 500),
    status: ALLOWED_REPORT_STATUSES.includes(report.status) ? report.status : "open",
    reviewNote: sanitizePlainText(report.reviewNote, 300),
    reviewedBy: normalizeIdentifier(report.reviewedBy, 40),
    createdAt: report.createdAt || now,
    updatedAt: report.updatedAt || report.createdAt || now
  };
}

function normalizeModerationActionRecord(action) {
  return {
    id: sanitizePlainText(action.id, 80) || `mod-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
    adminUsername: normalizeIdentifier(action.adminUsername, 40),
    actionType: sanitizePlainText(action.actionType, 80),
    targetUserId: normalizeIdentifier(action.targetUserId, 40),
    targetProductId: sanitizePlainText(action.targetProductId, 80),
    reason: sanitizePlainText(action.reason, 120),
    note: sanitizePlainText(action.note, 300),
    createdAt: action.createdAt || new Date().toISOString()
  };
}

function isAdminSession(session) {
  return session?.role === "admin" && !isRestrictedUserStatus(session?.status);
}

function getAnalyticsAccessScope(user, session) {
  if (!user || !session || user.role !== session.role) {
    return "";
  }
  if (user.role === "admin" && isAdminSession(session)) {
    return "platform";
  }
  if ((user.role === "buyer" || user.role === "seller") && !isRestrictedUserStatus(user.status)) {
    return "self";
  }
  return "";
}

function isStaffRole(role) {
  return role === "admin" || role === "moderator";
}

function canModerateSession(session) {
  return (session?.role === "admin" || session?.role === "moderator")
    && !isRestrictedUserStatus(session?.status);
}

function getPlayableVideoAccess(intent, session) {
  const viewerUsername = String(session?.username || "").trim();
  const isOwner = Boolean(viewerUsername && intent?.sellerId === viewerUsername);
  const isStaffPreview = Boolean(
    canModerateSession(session)
    && intent?.status === "ready"
    && intent?.productId
    && intent?.claimedAt
  );
  const isSafetyBlocked = intent?.moderationStatus === "rejected" || intent?.safetyStatus === "blocked";
  const contentVisibility = ALLOWED_CONTENT_VISIBILITY.includes(String(intent?.contentVisibility || "").toLowerCase())
    ? String(intent.contentVisibility).toLowerCase()
    : "public";
  const visibilityAllowed = !intent?.viewerBlocked && (
    contentVisibility === "public"
    || (contentVisibility === "followers" && Boolean(intent?.viewerFollowsOwner))
  );
  const isPublicProductVideo = Boolean(
    intent?.status === "ready"
    && intent?.productId
    && intent?.claimedAt
    && !isSafetyBlocked
    && intent?.productStatus === "approved"
    && visibilityAllowed
  );
  return {
    isOwner,
    isStaffPreview,
    isPublicProductVideo,
    allowed: Boolean(intent?.status === "ready" && (isOwner || isStaffPreview || isPublicProductVideo))
  };
}

function isRestrictedUserStatus(status) {
  return status === "suspended" || status === "banned" || status === "deactivated";
}

function getUserRestrictionMessage(status) {
  if (status === "banned") return "Akaunti hii imezuiwa kutumia Winga.";
  if (status === "suspended") return "Akaunti hii imesimamishwa kwa muda.";
  if (status === "deactivated") return "Akaunti hii imezimwa.";
  return "Huna ruhusa ya kutumia action hii.";
}

function hashSessionContextValue(value = "") {
  const source = String(value || "").trim();
  if (!source) {
    return "";
  }
  return crypto
    .createHmac("sha256", CSRF_SECRET || "winga-session-context")
    .update(source)
    .digest("base64url")
    .slice(0, 32);
}

function getClientDeviceType(req) {
  const userAgent = String(req?.headers?.["user-agent"] || "").toLowerCase();
  if (/mobile|android|iphone|ipod|opera mini|iemobile/.test(userAgent)) {
    return "mobile";
  }
  if (/ipad|tablet/.test(userAgent)) {
    return "tablet";
  }
  if (userAgent) {
    return "desktop";
  }
  return "unknown";
}

function getSessionRequestContext(req) {
  const userAgent = String(req?.headers?.["user-agent"] || "").slice(0, 240);
  const ip = getClientIp(req);
  return {
    ipHash: hashSessionContextValue(ip),
    userAgentHash: hashSessionContextValue(userAgent),
    deviceType: getClientDeviceType(req),
    cfRay: sanitizePlainText(req?.headers?.["cf-ray"] || "", 80)
  };
}

function parseCookies(req) {
  const cookieHeader = String(req?.headers?.cookie || "");
  if (!cookieHeader) {
    return Object.create(null);
  }
  return cookieHeader.split(";").reduce((cookies, part) => {
    const separatorIndex = part.indexOf("=");
    if (separatorIndex <= 0) {
      return cookies;
    }
    const name = part.slice(0, separatorIndex).trim();
    const value = part.slice(separatorIndex + 1).trim();
    if (!name) {
      return cookies;
    }
    try {
      cookies[name] = decodeURIComponent(value);
    } catch (error) {
      cookies[name] = value;
    }
    return cookies;
  }, Object.create(null));
}

function getAuthCookieSameSite() {
  return AUTH_COOKIE_SAMESITE;
}

function shouldUseSecureAuthCookie(req) {
  if (NODE_ENV === "production") {
    return true;
  }
  const forwardedProto = String(req?.headers?.["x-forwarded-proto"] || "").toLowerCase();
  return forwardedProto === "https";
}

function buildAuthCookieHeader(token, req) {
  const attributes = [
    `${AUTH_COOKIE_NAME}=${encodeURIComponent(String(token || ""))}`,
    "HttpOnly",
    "Path=/",
    `Max-Age=${Math.floor(SESSION_TTL_MS / 1000)}`,
    `SameSite=${getAuthCookieSameSite()}`,
    "Priority=High"
  ];
  if (shouldUseSecureAuthCookie(req)) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

function buildClearAuthCookieHeader(req) {
  const attributes = [
    `${AUTH_COOKIE_NAME}=`,
    "HttpOnly",
    "Path=/",
    "Max-Age=0",
    "Expires=Thu, 01 Jan 1970 00:00:00 GMT",
    `SameSite=${getAuthCookieSameSite()}`,
    "Priority=High"
  ];
  if (shouldUseSecureAuthCookie(req)) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

function buildCsrfCookieHeader(token, req) {
  const attributes = [
    `${CSRF_COOKIE_NAME}=${encodeURIComponent(String(token || ""))}`,
    "HttpOnly",
    "Path=/",
    `Max-Age=${Math.floor(CSRF_TOKEN_TTL_MS / 1000)}`,
    `SameSite=${getAuthCookieSameSite()}`,
    "Priority=High"
  ];
  if (shouldUseSecureAuthCookie(req)) {
    attributes.push("Secure");
  }
  return attributes.join("; ");
}

function signCsrfPayload(payload) {
  return crypto
    .createHmac("sha256", CSRF_SECRET)
    .update(String(payload || ""))
    .digest("base64url");
}

function createCsrfToken() {
  const nonce = crypto.randomBytes(24).toString("base64url");
  const expiresAt = Date.now() + CSRF_TOKEN_TTL_MS;
  const payload = `${nonce}.${expiresAt}`;
  return `${payload}.${signCsrfPayload(payload)}`;
}

function timingSafeStringEqual(first = "", second = "") {
  const firstBuffer = Buffer.from(String(first || ""));
  const secondBuffer = Buffer.from(String(second || ""));
  if (firstBuffer.length !== secondBuffer.length) {
    return false;
  }
  return crypto.timingSafeEqual(firstBuffer, secondBuffer);
}

function isValidCsrfToken(token = "") {
  const parts = String(token || "").split(".");
  if (parts.length !== 3) {
    return false;
  }
  const [nonce, expiresAtText, signature] = parts;
  if (!nonce || !expiresAtText || !signature) {
    return false;
  }
  const expiresAt = Number(expiresAtText);
  if (!Number.isFinite(expiresAt) || expiresAt < Date.now()) {
    return false;
  }
  const payload = `${nonce}.${expiresAtText}`;
  return timingSafeStringEqual(signature, signCsrfPayload(payload));
}

function isCsrfProtectedMethod(method = "GET") {
  return ["POST", "PUT", "PATCH", "DELETE"].includes(String(method || "GET").toUpperCase());
}

function isServerToServerWebhookPath(pathname = "") {
  return pathname === "/api/payments/webhook"
    || pathname === "/api/payments/refunds/webhook"
    || pathname === "/api/intelligence/queue-events"
    || pathname === "/api/media/videos/webhook"
    || pathname === "/api/media/videos/safety-results";
}

function isCsrfExemptPath(pathname = "") {
  return pathname === "/api/auth/csrf-token" || pathname === "/api/health" || isServerToServerWebhookPath(pathname);
}

function validateCsrfRequest(req, pathname = "") {
  if (!String(pathname || "").startsWith("/api/") || !isCsrfProtectedMethod(req.method) || isCsrfExemptPath(pathname)) {
    return { ok: true };
  }
  const cookies = parseCookies(req);
  const cookieToken = String(cookies[CSRF_COOKIE_NAME] || "").trim();
  const headerToken = String(req.headers["x-csrf-token"] || req.headers["x-winga-csrf-token"] || "").trim();
  if (!cookieToken || !headerToken) {
    return { ok: false, reason: "missing" };
  }
  if (!timingSafeStringEqual(cookieToken, headerToken) || !isValidCsrfToken(headerToken)) {
    return { ok: false, reason: "invalid" };
  }
  return { ok: true };
}

function readAuthToken(req) {
  const cookieToken = String(parseCookies(req)[AUTH_COOKIE_NAME] || "").trim();
  if (cookieToken) {
    return cookieToken;
  }
  if (!ALLOW_LEGACY_BEARER_AUTH) {
    return "";
  }
  const header = req.headers.authorization || "";
  if (!header.startsWith("Bearer ")) {
    return "";
  }
  return header.slice(7).trim();
}

function findSession(store, token) {
  if (!token) return null;
  const session = (store.sessions || []).find((item) => item.token === token);
  if (!session) return null;
  if (session.expiresAt < Date.now()) {
    return null;
  }
  const user = getUserByUsername(store, session.username);
  if (!user) {
    return null;
  }
  return {
    ...session,
    role: user.role || session.role,
    status: user.status || session.status,
    fullName: user.fullName || session.fullName,
    primaryCategory: user.primaryCategory || session.primaryCategory
  };
}

function cleanupSessions(store) {
  return {
    ...store,
    sessions: (store.sessions || []).filter((item) => item.expiresAt >= Date.now())
  };
}

function normalizeSessionRecord(session = {}, user = null) {
  const now = Date.now();
  const createdAt = session.createdAt || new Date(now).toISOString();
  return {
    ...session,
    sessionId: sanitizePlainText(session.sessionId || "", 80) || `sess-${crypto.randomBytes(12).toString("hex")}`,
    createdAt,
    lastSeenAt: session.lastSeenAt || createdAt,
    lastRotatedAt: session.lastRotatedAt || createdAt,
    ipHash: sanitizePlainText(session.ipHash || "", 80),
    userAgentHash: sanitizePlainText(session.userAgentHash || "", 80),
    deviceType: ["mobile", "tablet", "desktop", "unknown"].includes(session.deviceType) ? session.deviceType : "unknown",
    cfRay: sanitizePlainText(session.cfRay || "", 80),
    stepUpVerifiedAt: session.stepUpVerifiedAt || session.createdAt || "",
    riskScore: Math.max(0, Math.min(Number(session.riskScore || 0) || 0, 10)),
    riskLevel: ["low", "medium", "high"].includes(session.riskLevel) ? session.riskLevel : "low",
    primaryCategory: session.primaryCategory || user?.primaryCategory || "",
    role: isValidRole(session.role) ? session.role : (user?.role || "seller")
  };
}

function replaceUserSessions(store, username, nextSession) {
  const safeUsername = normalizeIdentifier(username, 40);
  const now = Date.now();
  const activeOtherSessions = (store.sessions || []).filter((item) =>
    item
    && item.expiresAt >= now
    && normalizeIdentifier(item.username, 40) !== safeUsername
  );
  const activeUserSessions = (store.sessions || [])
    .filter((item) =>
      item
      && item.expiresAt >= now
      && normalizeIdentifier(item.username, 40) === safeUsername
      && item.token !== nextSession.token
    )
    .sort((first, second) => Number(second.expiresAt || 0) - Number(first.expiresAt || 0))
    .slice(0, Math.max(0, SESSION_MAX_ACTIVE_PER_USER - 1));
  return [...activeOtherSessions, ...activeUserSessions, nextSession];
}

function shouldRotateSession(session) {
  const lastRotatedAt = session?.lastRotatedAt ? new Date(session.lastRotatedAt).getTime() : 0;
  if (!Number.isFinite(lastRotatedAt) || lastRotatedAt <= 0) {
    return true;
  }
  return Date.now() - lastRotatedAt >= SESSION_ROTATION_INTERVAL_MS;
}

function shouldTouchSession(session) {
  const lastSeenAt = session?.lastSeenAt ? new Date(session.lastSeenAt).getTime() : 0;
  if (!Number.isFinite(lastSeenAt) || lastSeenAt <= 0) {
    return true;
  }
  return Date.now() - lastSeenAt >= SESSION_TOUCH_INTERVAL_MS;
}

function refreshSessionRecord(session, req = null, options = {}) {
  const now = Date.now();
  const nowIso = new Date(now).toISOString();
  const context = getSessionRequestContext(req);
  const rotate = options.rotate === true;
  return {
    ...session,
    token: rotate ? crypto.randomBytes(32).toString("hex") : session.token,
    lastSeenAt: nowIso,
    lastRotatedAt: rotate ? nowIso : (session.lastRotatedAt || nowIso),
    ipHash: context.ipHash || session.ipHash || "",
    userAgentHash: context.userAgentHash || session.userAgentHash || "",
    deviceType: context.deviceType || session.deviceType || "unknown",
    cfRay: context.cfRay || session.cfRay || "",
    stepUpVerifiedAt: options.stepUp === true ? nowIso : (session.stepUpVerifiedAt || ""),
    riskScore: Number.isFinite(Number(options.riskScore)) ? Math.max(0, Math.min(Number(options.riskScore), 10)) : Math.max(0, Number(session.riskScore || 0)),
    riskLevel: options.riskLevel || session.riskLevel || "low",
    expiresAt: now + SESSION_TTL_MS
  };
}

function updateSessionInStore(store, currentToken, nextSession) {
  return (store.sessions || []).map((item) =>
    item.token === currentToken || item.sessionId === nextSession.sessionId
      ? nextSession
      : item
  );
}

function sanitizeSessionForAdmin(session = {}) {
  const expiresAt = Number(session.expiresAt || 0);
  return {
    sessionId: sanitizePlainText(session.sessionId || "", 80),
    username: normalizeIdentifier(session.username, 40),
    role: session.role || "",
    deviceType: session.deviceType || "unknown",
    createdAt: session.createdAt || "",
    lastSeenAt: session.lastSeenAt || "",
    lastRotatedAt: session.lastRotatedAt || "",
    expiresAt,
    expiresAtIso: expiresAt ? new Date(expiresAt).toISOString() : "",
    tokenLast4: String(session.token || "").slice(-4),
    ipHash: sanitizePlainText(session.ipHash || "", 80),
    userAgentHash: sanitizePlainText(session.userAgentHash || "", 80),
    riskScore: Math.max(0, Number(session.riskScore || 0)),
    riskLevel: session.riskLevel || "low",
    stepUpVerifiedAt: session.stepUpVerifiedAt || ""
  };
}

function sanitizeSessionForSelf(session = {}, currentToken = "") {
  const adminView = sanitizeSessionForAdmin(session);
  return {
    sessionId: adminView.sessionId,
    current: Boolean(currentToken && session.token === currentToken),
    deviceType: adminView.deviceType,
    createdAt: adminView.createdAt,
    lastSeenAt: adminView.lastSeenAt,
    lastRotatedAt: adminView.lastRotatedAt,
    expiresAt: adminView.expiresAt,
    expiresAtIso: adminView.expiresAtIso,
    riskScore: adminView.riskScore,
    riskLevel: adminView.riskLevel,
    stepUpVerifiedAt: adminView.stepUpVerifiedAt
  };
}

function buildSessionPolicyPayload() {
  const mfaRequiredFor = SESSION_MFA_POLICY === "required"
    ? ["login", "step_up", "payment", "admin"]
    : SESSION_MFA_POLICY === "staff"
      ? ["staff_login", "admin", "moderation"]
      : ["high_risk_step_up"];
  return {
    version: "session-policy-v1",
    ttlSeconds: Math.floor(SESSION_TTL_MS / 1000),
    touchIntervalSeconds: Math.floor(SESSION_TOUCH_INTERVAL_MS / 1000),
    rotationIntervalSeconds: Math.floor(SESSION_ROTATION_INTERVAL_MS / 1000),
    maxActivePerUser: SESSION_MAX_ACTIVE_PER_USER,
    suspiciousLoginWindowSeconds: Math.floor(SUSPICIOUS_LOGIN_WINDOW_MS / 1000),
    suspiciousLoginMaxFailures: SUSPICIOUS_LOGIN_MAX_FAILURES,
    stepUpContextChangeThreshold: STEP_UP_CONTEXT_CHANGE_THRESHOLD,
    mfa: {
      status: SESSION_MFA_POLICY === "required" || SESSION_MFA_POLICY === "staff" ? "provider_required" : "optional_ready",
      policy: ["required", "staff", "optional"].includes(SESSION_MFA_POLICY) ? SESSION_MFA_POLICY : "optional",
      requiredFor: mfaRequiredFor,
      providerConfigured: false,
      supportedMethods: ["password_step_up", "totp_ready", "webauthn_ready", "otp_provider_ready"]
    },
    notifications: {
      inApp: true,
      externalWebhookConfigured: Boolean(SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL),
      providerReady: Boolean(SESSION_SECURITY_NOTIFICATION_WEBHOOK_URL)
    }
  };
}

async function buildSessionAuditTrail(username = "", options = {}) {
  const safeUsername = normalizeIdentifier(username, 40);
  const limit = Math.max(1, Math.min(Number(options.limit || 12) || 12, 30));
  const events = new Set([
    "login_success",
    "admin_login_success",
    "login_failed",
    "admin_login_failed",
    "login_throttled",
    "admin_login_throttled",
    "session_rotated",
    "session_context_step_up_required",
    "session_step_up_failed",
    "session_step_up_success",
    "sensitive_action_step_up_required",
    "self_session_revoked",
    "admin_session_revoked",
    "logout_success"
  ]);
  const source = await readRecentAuditEntries(Math.max(80, limit * 8));
  return source
    .filter((entry) => !safeUsername || normalizeIdentifier(entry?.username || entry?.targetUserId || "", 40) === safeUsername)
    .filter((entry) => events.has(String(entry?.event || "")))
    .slice(0, limit)
    .map((entry) => ({
      time: entry.time || "",
      event: sanitizePlainText(entry.event || "", 80),
      path: sanitizePlainText(entry.path || "", 120),
      reason: sanitizePlainText(entry.reason || "", 120),
      sessionId: sanitizePlainText(entry.sessionId || "", 80),
      riskLevel: sanitizePlainText(entry.riskLevel || "", 20),
      attempts: Math.max(0, Number(entry.attempts || 0) || 0)
    }));
}

function evaluateSessionRisk(session = {}, req = null) {
  const context = getSessionRequestContext(req);
  let score = 0;
  const reasons = [];
  if (session.ipHash && context.ipHash && session.ipHash !== context.ipHash) {
    score += 1;
    reasons.push("network_changed");
  }
  if (session.userAgentHash && context.userAgentHash && session.userAgentHash !== context.userAgentHash) {
    score += 1;
    reasons.push("browser_changed");
  }
  if (session.deviceType && context.deviceType && session.deviceType !== "unknown" && context.deviceType !== "unknown" && session.deviceType !== context.deviceType) {
    score += 1;
    reasons.push("device_type_changed");
  }
  const riskLevel = score >= STEP_UP_CONTEXT_CHANGE_THRESHOLD ? "high" : score > 0 ? "medium" : "low";
  return {
    score,
    riskLevel,
    reasons,
    requiresStepUp: score >= STEP_UP_CONTEXT_CHANGE_THRESHOLD
  };
}

function isSessionStepUpFresh(session = {}) {
  const verifiedAt = session.stepUpVerifiedAt ? new Date(session.stepUpVerifiedAt).getTime() : 0;
  return Number.isFinite(verifiedAt) && verifiedAt > 0 && Date.now() - verifiedAt <= SESSION_ROTATION_INTERVAL_MS;
}

function buildSessionSecurityPayload(session = {}, req = null) {
  const risk = evaluateSessionRisk(session, req);
  return {
    version: "session-security-v1",
    riskScore: Math.max(Number(session.riskScore || 0), risk.score),
    riskLevel: risk.riskLevel,
    reasons: risk.reasons,
    requiresStepUp: risk.requiresStepUp && !isSessionStepUpFresh(session),
    stepUpFresh: isSessionStepUpFresh(session),
    rotationIntervalSeconds: Math.floor(SESSION_ROTATION_INTERVAL_MS / 1000),
    policy: buildSessionPolicyPayload()
  };
}

async function requireFreshStepUpForSensitiveAction({ session, user, req, res, clientIp, action }) {
  if (isSessionStepUpFresh(session)) {
    return true;
  }
  const security = {
    ...buildSessionSecurityPayload(session, req),
    requiresStepUp: true,
    stepUpFresh: false
  };
  await appendAuditLog({
    time: new Date().toISOString(),
    ip: clientIp,
    method: req.method,
    path: require('../src/growth/contract').telemetryPath(req.url || ""),
    event: "sensitive_action_step_up_required",
    username: user.username,
    sessionId: session.sessionId,
    reason: action
  });
  dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
    event: "sensitive_action_step_up_required",
    userId: user.username,
    session,
    req,
    risk: security,
    metadata: { action }
  }));
  sendJson(res, 403, {
    error: "Thibitisha session yako kwa password kabla ya kubadilisha taarifa nyeti za akaunti.",
    code: "step_up_required",
    action,
    security
  }, {
    "Cache-Control": "no-store"
  });
  return false;
}

function getProductIdFromPath(pathname) {
  const match = pathname.match(/^\/api\/products\/([^/]+)$/);
  return match ? decodeURIComponent(match[1]) : "";
}

function getProductActionMatch(pathname) {
  return pathname.match(/^\/api\/products\/([^/]+)\/(like|view)$/);
}

function getOpportunityDecisionMatch(pathname) {
  return pathname.match(/^\/api\/opportunities\/([^/]+)\/decision$/);
}

function isNonEmptyString(value, min = 1, max = 120) {
  return typeof value === "string" && value.trim().length >= min && value.trim().length <= max;
}

function isSafeIdentifier(value, min = 3, max = 40) {
  return /^[a-z0-9._-]+$/i.test(String(value || "")) && isNonEmptyString(value, min, max);
}

function isValidWhatsapp(value) {
  return typeof value === "string" && /^\d{10,15}$/.test(value);
}

function isValidNationalId(value) {
  return typeof value === "string" && /^[A-Z0-9]{8,20}$/.test(value);
}

function isValidVerificationCode(value) {
  return typeof value === "string" && /^\d{6}$/.test(value);
}

function generateVerificationCode() {
  return String(crypto.randomInt(100000, 1000000));
}

function isValidCategory(category) {
  return typeof category === "string" && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(category) && category.length <= 40;
}

function parseDataImageValue(value) {
  const match = typeof value === "string"
    ? value.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([A-Za-z0-9+/]+={0,2})$/)
    : null;
  if (!match) {
    return null;
  }
  const mimeType = String(match[1] || "").toLowerCase();
  const encoded = String(match[2] || "");
  if (!ALLOWED_DATA_IMAGE_MIME_TYPES.has(mimeType) || encoded.length % 4 !== 0) {
    return null;
  }
  const buffer = Buffer.from(encoded, "base64");
  if (!buffer.length || buffer.length > MAX_IMAGE_BINARY_BYTES) {
    return null;
  }
  return { mimeType, encoded, buffer };
}

function getDeclaredDataImageMimeType(value) {
  const match = typeof value === "string"
    ? value.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,/i)
    : null;
  return String(match?.[1] || "").toLowerCase();
}

function createProductImageError(code, message) {
  const error = new Error(message);
  error.code = code;
  return error;
}

function imageBufferMatchesMime(buffer, mimeType) {
  if (!Buffer.isBuffer(buffer) || !buffer.length) {
    return false;
  }
  switch (mimeType) {
    case "image/jpeg":
      return buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff;
    case "image/png":
      return buffer.length >= 8
        && buffer[0] === 0x89
        && buffer[1] === 0x50
        && buffer[2] === 0x4e
        && buffer[3] === 0x47
        && buffer[4] === 0x0d
        && buffer[5] === 0x0a
        && buffer[6] === 0x1a
        && buffer[7] === 0x0a;
    case "image/gif":
      return buffer.length >= 6 && (buffer.subarray(0, 6).toString("ascii") === "GIF87a" || buffer.subarray(0, 6).toString("ascii") === "GIF89a");
    case "image/webp":
      return buffer.length >= 12 && buffer.subarray(0, 4).toString("ascii") === "RIFF" && buffer.subarray(8, 12).toString("ascii") === "WEBP";
    case "image/avif": {
      if (buffer.length < 16 || buffer.subarray(4, 8).toString("ascii") !== "ftyp") {
        return false;
      }
      const brands = buffer.subarray(8, Math.min(buffer.length, 64)).toString("ascii");
      return brands.includes("avif") || brands.includes("avis");
    }
    default:
      return false;
  }
}

function isValidDataImageValue(value) {
  if (typeof value !== "string" || value.length > MAX_DATA_URL_LENGTH) {
    return false;
  }
  const parsed = parseDataImageValue(value);
  return Boolean(parsed && imageBufferMatchesMime(parsed.buffer, parsed.mimeType));
}

function isValidImageValue(value) {
  if (typeof value !== "string" || !value) return false;
  if (value.startsWith("data:image/")) {
    return isValidDataImageValue(value);
  }
  return /^https?:\/\//i.test(value) || /^\/uploads\/[a-zA-Z0-9._-]+$/.test(value);
}

function isValidPrivateImageValue(value) {
  return isValidDataImageValue(value);
}

function getMimeExtension(mimeType) {
  const knownExtensions = {
    "image/jpeg": ".jpg",
    "image/png": ".png",
    "image/webp": ".webp",
    "image/avif": ".avif",
    "image/gif": ".gif"
  };
  return knownExtensions[mimeType] || "";
}

function getMimeTypeFromExtension(extension) {
  const normalized = String(extension || "").toLowerCase();
  const knownTypes = {
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
    ".png": "image/png",
    ".webp": "image/webp",
    ".avif": "image/avif",
    ".gif": "image/gif"
  };
  return knownTypes[normalized] || "";
}

function normalizeStoredImageReference(value) {
  if (typeof value !== "string" || !value) {
    return value;
  }

  if (value.startsWith("/uploads/")) {
    return value;
  }

  try {
    const parsed = new URL(value);
    if (parsed.pathname.startsWith("/uploads/")) {
      return parsed.pathname;
    }
  } catch (error) {
    return value;
  }

  return value;
}

function saveDataUrlImage(value) {
  const normalizedValue = normalizeStoredImageReference(value);
  // Historical records are read-only here. New uploads use the async R2 pipeline.
  if (MEDIA_STORAGE_POLICY.remoteOnly) return normalizedValue;
  const parsedImage = parseDataImageValue(value);

  if (!parsedImage) {
    return normalizedValue;
  }

  const { mimeType, buffer } = parsedImage;
  if (!imageBufferMatchesMime(buffer, mimeType)) {
    throw createProductImageError("INVALID_PRODUCT_IMAGE", "Picha haiwezi kusomwa au kuboreshwa kwa usalama.");
  }
  const extension = getMimeExtension(mimeType);
  if (!extension) {
    throw createProductImageError("UNSUPPORTED_IMAGE_TYPE", "Aina ya picha haijaruhusiwa.");
  }

  const fileName = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}${extension}`;
  const filePath = path.join(UPLOADS_DIR, fileName);
  fs.writeFileSync(filePath, buffer);
  return `/uploads/${fileName}`;
}

async function persistIncomingProductImages(product) {
  const persistedValues = new Map();
  const persistedMetadata = new Map();
  const persistValue = async (value) => {
    if (typeof value !== "string" || !value.startsWith("data:image/")) return value;
    if (!persistedValues.has(value)) {
      persistedValues.set(value, (async () => {
        const declaredMimeType = getDeclaredDataImageMimeType(value);
        if (declaredMimeType && !ALLOWED_DATA_IMAGE_MIME_TYPES.has(declaredMimeType)) {
          throw createProductImageError("UNSUPPORTED_IMAGE_TYPE", "Aina ya picha haijaruhusiwa.");
        }
        const parsedImage = parseDataImageValue(value);
        if (!parsedImage || !imageBufferMatchesMime(parsedImage.buffer, parsedImage.mimeType)) {
          throw createProductImageError("INVALID_PRODUCT_IMAGE", "Picha haiwezi kusomwa au kuboreshwa kwa usalama.");
        }
        let processed;
        try {
          processed = await createProductImageVariants(parsedImage.buffer);
        } catch (error) {
          const invalidImageError = new Error("Picha haiwezi kusomwa au kuboreshwa kwa usalama.");
          invalidImageError.code = "INVALID_PRODUCT_IMAGE";
          throw invalidImageError;
        }
        const stem = `${Date.now()}-${crypto.randomBytes(8).toString("hex")}`;
        const storedVariants = await Promise.all(processed.variants.map(async (variant) => {
          const fileName = `${stem}-${variant.width}.webp`;
          if (MEDIA_STORAGE_POLICY.remoteOnly || isR2StorageEnabled()) {
            return uploadImageToR2(variant.buffer, `products/${fileName}`, {
              contentType: variant.contentType
            });
          }
          await fs.promises.writeFile(path.join(UPLOADS_DIR, fileName), variant.buffer);
          return `/uploads/${fileName}`;
        }));
        const canonicalUrl = storedVariants[storedVariants.length - 1];
        const canonical = processed.canonical || {};
        const width = Math.max(0, Number(canonical.actualWidth || 0) || 0);
        const height = Math.max(0, Number(canonical.actualHeight || 0) || 0);
        persistedMetadata.set(value, {
          width,
          height,
          aspectRatio: width > 0 && height > 0 ? Number((width / height).toFixed(6)) : 0
        });
        return canonicalUrl;
      })());
    }
    return persistedValues.get(value);
  };

  const images = [];
  if (Array.isArray(product.images)) {
    for (const value of product.images) {
      images.push(await persistValue(value));
    }
  }

  const image = await persistValue(product.image);
  const mediaItems = [];
  const sourceImages = new Set([...(Array.isArray(product.images) ? product.images : []), product.image].filter(Boolean));
  const sourceMediaItems = Array.isArray(product.mediaItems) && product.mediaItems.length
    ? product.mediaItems.slice(0, MAX_PRODUCT_MEDIA_ITEMS)
    : normalizeProductMediaItems(product);
  for (const item of sourceMediaItems) {
    if (String(item?.type || "").toLowerCase() !== "image") {
      mediaItems.push(item);
      continue;
    }
    const sourceUrl = item.url;
    if (!sourceImages.has(sourceUrl)) continue;
    const persistedUrl = await persistValue(sourceUrl);
    const processedMetadata = persistedMetadata.get(sourceUrl);
    mediaItems.push({
      ...item,
      ...(processedMetadata || {}),
      url: persistedUrl,
      posterUrl: item.posterUrl ? await persistValue(item.posterUrl) : "",
      thumbnailUrl: item.thumbnailUrl ? await persistValue(item.thumbnailUrl) : persistedUrl
    });
  }
  const normalizedMediaItems = normalizeProductMediaItems({ ...product, image, images, mediaItems });
  return {
    ...product,
    images: Array.isArray(product.images) ? images : product.images,
    image,
    imageAspectRatios: normalizedMediaItems
      .filter((item) => item.type === "image")
      .map((item) => Number(item.aspectRatio || 0)),
    mediaItems: normalizedMediaItems
  };
}

function buildPersistentImageArchive(value) {
  return "";
}

function isMissingLocalUploadReference(value) {
  if (MEDIA_STORAGE_POLICY.remoteOnly) return false;
  const normalizedValue = normalizeStoredImageReference(value);
  if (typeof normalizedValue !== "string" || !normalizedValue.startsWith("/uploads/")) {
    return false;
  }
  const filePath = getLocalUploadFilePath(normalizedValue);
  return !filePath || !fs.existsSync(filePath);
}

function pruneProductImageMetadataSeen(now = Date.now()) {
  for (const [key, recordedAt] of productImageMetadataSeen) {
    if (productImageMetadataSeen.size <= PRODUCT_IMAGE_METADATA_SEEN_LIMIT
      && now - recordedAt < PRODUCT_IMAGE_METADATA_RETRY_MS) break;
    productImageMetadataSeen.delete(key);
  }
}

async function enrichStoredProductImageMetadata(job) {
  if (MEDIA_STORAGE_POLICY.remoteOnly) return false;
  const filePath = getLocalUploadFilePath(job.imageUrl);
  if (!filePath || path.dirname(filePath) !== UPLOADS_DIR) return false;
  const bytes = await readStableLocalFile(filePath, { maxBytes: MAX_PRODUCT_IMAGE_BYTES });
  const metadata = await readProductImageMetadata(bytes);
  const result = await postgresStore.updateProductImageMediaMetadata(job.productId, job.imageUrl, metadata);
  return Boolean(result?.updated);
}

async function processProductImageMetadataQueue() {
  if (productImageMetadataBackfillRunning || serverLifecycle.phase === "draining"
    || !postgresStore?.updateProductImageMediaMetadata) return;
  productImageMetadataBackfillRunning = true;
  let processed = 0;
  let updated = 0;
  try {
    while (productImageMetadataQueue.length && serverLifecycle.phase !== "draining") {
      const batch = productImageMetadataQueue.splice(0, PRODUCT_IMAGE_METADATA_CONCURRENCY);
      const results = await Promise.allSettled(batch.map(enrichStoredProductImageMetadata));
      processed += batch.length;
      updated += results.filter((result) => result.status === "fulfilled" && result.value).length;
      await new Promise((resolve) => setImmediate(resolve));
    }
    if (updated > 0) {
      logStructuredEvent("info", "product_image_metadata_backfilled", { processed, updated });
    }
  } catch (error) {
    safeConsole("warn", "Product image metadata backfill failed", error?.message || error);
  } finally {
    productImageMetadataBackfillRunning = false;
    if (productImageMetadataQueue.length && serverLifecycle.phase !== "draining") {
      setImmediate(processProductImageMetadataQueue);
    }
  }
}

function scheduleProductImageMetadataBackfill(products = []) {
  if (MEDIA_STORAGE_POLICY.remoteOnly) return;
  if (!postgresStore?.updateProductImageMediaMetadata || !Array.isArray(products)) return;
  const now = Date.now();
  pruneProductImageMetadataSeen(now);
  for (const product of products) {
    const productId = String(product?.id || "").trim();
    if (!productId) continue;
    for (const item of normalizeProductMediaItems(product)) {
      const imageUrl = String(item?.url || "").trim();
      const aspectRatio = Number(item?.aspectRatio || 0);
      if (item?.type !== "image" || aspectRatio > 0 || !imageUrl.startsWith("/uploads/")) continue;
      const key = `${productId}:${imageUrl}`;
      const lastSeenAt = Number(productImageMetadataSeen.get(key) || 0);
      if (lastSeenAt && now - lastSeenAt < PRODUCT_IMAGE_METADATA_RETRY_MS) continue;
      if (productImageMetadataQueue.length >= PRODUCT_IMAGE_METADATA_QUEUE_LIMIT) break;
      productImageMetadataSeen.set(key, now);
      productImageMetadataQueue.push({ productId, imageUrl });
    }
    if (productImageMetadataQueue.length >= PRODUCT_IMAGE_METADATA_QUEUE_LIMIT) break;
  }
  if (productImageMetadataQueue.length && !productImageMetadataBackfillRunning) {
    setImmediate(processProductImageMetadataQueue);
  }
}

function resolveProductImageForDelivery(value, archiveValue, allowPlaceholder = false) {
  const normalizedValue = normalizeStoredImageReference(value);
  // Absence on this node says nothing about R2. The media route authorizes reads.
  if (MEDIA_STORAGE_POLICY.remoteOnly) return normalizedValue;
  if (typeof normalizedValue === "string" && normalizedValue.startsWith("/uploads/")) {
    const filePath = getLocalUploadFilePath(normalizedValue);
    if (!filePath || !fs.existsSync(filePath)) {
      return allowPlaceholder ? SAFE_IMAGE_PLACEHOLDER_PATH : "";
    }
  }
  return normalizedValue;
}

function repairNormalizedProductImageState(product) {
  const normalizedProduct = normalizeProductRecord(product);
  const sourceImages = Array.isArray(normalizedProduct.images) && normalizedProduct.images.length
    ? normalizedProduct.images.map((image) => normalizeStoredImageReference(image))
    : [normalizeStoredImageReference(normalizedProduct.image || "")].filter(Boolean);
  const allowPlaceholder = Boolean(normalizedProduct.imageFallbackEligible);
  const repairedEntries = sourceImages
    .map((image, index) => {
      const deliveredImage = resolveProductImageForDelivery(image, "", allowPlaceholder);
      if (!deliveredImage) {
        return null;
      }
      if (isMissingLocalUploadReference(image) && deliveredImage !== image) {
        return {
          image: deliveredImage,
          archive: ""
        };
      }
      return {
        image,
        archive: ""
      };
    })
    .filter(Boolean);

  const repairedImages = repairedEntries.map((entry) => entry.image).filter(Boolean);
  const repairedArchives = repairedEntries.map((entry) => entry.archive || "");

  return {
    ...normalizedProduct,
    image: repairedImages[0] || "",
    images: repairedImages,
    imageArchives: [],
    imageFallbackEligible: allowPlaceholder
  };
}

function summarizeProductImageConsistency(store) {
  if (MEDIA_STORAGE_POLICY.remoteOnly) {
    return { verification: "not_checked", productsWithBrokenImages: null, brokenImageReferences: null, archiveFallbackImages: null };
  }
  const products = Array.isArray(store?.products) ? store.products : [];
  let productsWithBrokenImages = 0;
  let brokenImageReferences = 0;
  let archiveFallbackImages = 0;

  products.forEach((product) => {
    const normalizedProduct = normalizeProductRecord(product);
    const images = Array.isArray(normalizedProduct.images) ? normalizedProduct.images : [];
    let productHasBrokenImages = false;
    images.forEach((image, index) => {
      if (!isMissingLocalUploadReference(image)) {
        return;
      }
      productHasBrokenImages = true;
      brokenImageReferences += 1;
      archiveFallbackImages += 0;
    });
    if (productHasBrokenImages) {
      productsWithBrokenImages += 1;
    }
  });

  return {
    productsWithBrokenImages,
    brokenImageReferences,
    archiveFallbackImages
  };
}

function normalizeProductImages(product) {
  const sourceImages = Array.isArray(product.images) ? product.images : [];
  const images = sourceImages.map(saveDataUrlImage);
  const imageFallbackEligible = sourceImages.some((sourceImage, index) => {
    if (typeof sourceImage === "string" && sourceImage.startsWith("data:image/")) {
      return true;
    }
    const normalizedImage = normalizeStoredImageReference(images[index] || sourceImage || "");
    const filePath = getLocalUploadFilePath(normalizedImage);
    return Boolean(!MEDIA_STORAGE_POLICY.remoteOnly && filePath && fs.existsSync(filePath));
  }) || Boolean(product.imageFallbackEligible);
  return {
    ...product,
    images,
    image: images[0] || normalizeStoredImageReference(product.image) || "",
    mediaItems: normalizeProductMediaItems({ ...product, images, image: images[0] || product.image || "" }),
    imageArchives: [],
    imageFallbackEligible
  };
}

function getLocalUploadFilePath(value) {
  const normalizedValue = normalizeStoredImageReference(value);
  if (typeof normalizedValue !== "string" || !normalizedValue.startsWith("/uploads/")) {
    return "";
  }

  const fileName = path.basename(normalizedValue);
  return path.join(UPLOADS_DIR, fileName);
}

function resolveProxyImageTarget(value, req) {
  const normalizedValue = String(value || "").trim();
  if (!normalizedValue) {
    return null;
  }

  let parsedTarget;
  try {
    parsedTarget = new URL(normalizedValue, getPublicRequestOrigin(req));
  } catch (error) {
    return null;
  }

  if (!parsedTarget.pathname.startsWith("/uploads/")) {
    return null;
  }

  const filePath = getLocalUploadFilePath(parsedTarget.pathname);
  if (!filePath || !filePath.startsWith(UPLOADS_DIR)) {
    return null;
  }

  return {
    filePath,
    contentType: getMimeTypeFromExtension(path.extname(filePath).toLowerCase()) || "application/octet-stream"
  };
}

function cleanupUnusedLocalImages(previousProduct, nextProduct, allProducts) {
  if (MEDIA_STORAGE_POLICY.remoteOnly) return;
  const nextImages = new Set((nextProduct?.images || []).filter((image) => image.startsWith("/uploads/")));
  const usedByOtherProducts = new Set(
    (allProducts || [])
      .filter((product) => !nextProduct || product.id !== nextProduct.id)
      .flatMap((product) => product.images || [])
      .filter((image) => typeof image === "string" && image.startsWith("/uploads/"))
  );

  (previousProduct?.images || [])
    .filter((image) => typeof image === "string" && image.startsWith("/uploads/"))
    .forEach((image) => {
      if (nextImages.has(image) || usedByOtherProducts.has(image)) {
        return;
      }

      const filePath = getLocalUploadFilePath(image);
      if (filePath && fs.existsSync(filePath)) {
        fs.unlinkSync(filePath);
      }
    });
}

function migrateLegacyStore(store) {
  const normalizedUsers = syncConfiguredAdminIdentity((store.users || []).map(normalizeUserRecord));
  getSeedUsersForEnvironment().forEach((seedUser) => {
    if (!normalizedUsers.some((user) => user.username === seedUser.username)) {
      normalizedUsers.unshift({
        ...seedUser,
        password: createPasswordHash(seedUser.password),
        createdAt: new Date().toISOString()
      });
    }
  });
  const rawProducts = Array.isArray(store.products) ? store.products : [];
  const normalizedOrders = (store.orders || []).map(normalizeOrderRecord);
  const normalizedPayments = (store.payments || []).map(normalizePaymentRecord);
  const normalizedMessages = (store.messages || []).map(normalizeMessageRecord);
  const normalizedNotifications = (store.notifications || []).map(normalizeNotificationRecord);
  const normalizedPromotions = (store.promotions || []).map(normalizePromotionRecord);
  const normalizedReviews = (store.reviews || []).map(normalizeReviewRecord);
  const normalizedReports = (store.reports || []).map(normalizeReportRecord);
  const normalizedModerationActions = (store.moderationActions || []).map(normalizeModerationActionRecord);
  const normalizedDemandEvents = Array.isArray(store.demandEvents) ? store.demandEvents : [];
  const normalizedProductDemandSummaries = Array.isArray(store.productDemandSummaries) ? store.productDemandSummaries : [];
  const normalizedSettings = normalizeAppSettings(store.settings || DEFAULT_APP_SETTINGS);
  const mergedCategories = mergeCategories(
    store.categories || [],
    normalizedUsers.map((user) => ({ value: user.primaryCategory, label: user.primaryCategory })),
    rawProducts.map((product) => ({ value: product.category, label: product.category }))
  );
  let didChange = JSON.stringify(normalizedUsers) !== JSON.stringify(store.users || []);

  const migratedProducts = rawProducts.map((product) => {
    const originalImages = Array.isArray(product.images) ? product.images : [];
    const originalImage = product.image || "";
    const originalArchives = Array.isArray(product.imageArchives) ? product.imageArchives : [];
    const normalizedProduct = repairNormalizedProductImageState(normalizeProductImages(product));
    const imagesChanged = JSON.stringify(normalizedProduct.images) !== JSON.stringify(originalImages);
    const archivesChanged = originalArchives.length > 0;
    const imageChanged = normalizedProduct.image !== originalImage
      || normalizedProduct.status !== product.status
      || normalizedProduct.moderationNote !== (product.moderationNote || "")
      || normalizedProduct.createdAt !== (product.createdAt || "")
      || normalizedProduct.moderatedAt !== (product.moderatedAt || "")
      || normalizedProduct.moderatedBy !== (product.moderatedBy || "");

    if (imagesChanged || archivesChanged || imageChanged) {
      didChange = true;
    }

    return normalizedProduct;
  });

  const normalizedSessions = (store.sessions || []).map((session) => {
    const sessionUser = normalizedUsers.find((user) => user.username === session.username);
    return normalizeSessionRecord(session, sessionUser);
  });

  if (JSON.stringify(normalizedSessions) !== JSON.stringify(store.sessions || [])) {
    didChange = true;
  }

  const paymentsFromOrders = normalizedOrders
    .filter((order) => order.transactionId)
    .filter((order) => !normalizedPayments.some((payment) => payment.orderId === order.id))
    .map((order) => normalizePaymentRecord({
      id: `payment-${order.id}`,
      orderId: order.id,
      buyerUsername: order.buyerUsername,
      amountPaid: Number(order.price || 0),
      paymentMethod: order.paymentMethod || "mobile_money",
      transactionReference: order.transactionId,
      receiptNumber: order.transactionId,
      paymentStatus: order.paymentStatus || (["paid", "confirmed", "processing", "shipped", "delivered", "disputed"].includes(order.status) ? "paid" : "pending"),
      payerDetails: {},
      rawGatewayResponse: null,
      createdAt: order.paymentSubmittedAt || order.createdAt,
      updatedAt: order.paymentConfirmedAt || order.paymentSubmittedAt || order.createdAt
    }));

  if (paymentsFromOrders.length > 0 || JSON.stringify(normalizedPayments) !== JSON.stringify(store.payments || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedMessages) !== JSON.stringify(store.messages || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedNotifications) !== JSON.stringify(store.notifications || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedPromotions) !== JSON.stringify(store.promotions || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedReviews) !== JSON.stringify(store.reviews || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedReports) !== JSON.stringify(store.reports || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedModerationActions) !== JSON.stringify(store.moderationActions || [])) {
    didChange = true;
  }
  if (JSON.stringify(normalizedSettings) !== JSON.stringify(normalizeAppSettings(store.settings || DEFAULT_APP_SETTINGS))) {
    didChange = true;
  }

  if (didChange) {
    const migratedStore = {
      ...store,
      categories: mergedCategories,
      users: normalizedUsers,
      products: migratedProducts,
      orders: normalizedOrders,
      payments: [...normalizedPayments, ...paymentsFromOrders],
      messages: normalizedMessages,
      notifications: normalizedNotifications,
      promotions: normalizedPromotions,
      reviews: normalizedReviews,
      reports: normalizedReports,
      moderationActions: normalizedModerationActions,
      demandEvents: normalizedDemandEvents,
      productDemandSummaries: normalizedProductDemandSummaries,
      settings: normalizedSettings,
      sessions: normalizedSessions
    };
    return {
      store: migratedStore,
      didChange: true,
      auditEntry: {
        time: new Date().toISOString(),
        event: "legacy_products_migrated",
        migratedCount: migratedProducts.length
      }
    };
  }

  return {
    store: {
      ...store,
      categories: mergedCategories,
        users: normalizedUsers,
        products: migratedProducts.map((product) => normalizeProductRecord(product)),
        orders: normalizedOrders,
        payments: [...normalizedPayments, ...paymentsFromOrders],
        messages: normalizedMessages,
        notifications: normalizedNotifications,
        promotions: normalizedPromotions,
        reviews: normalizedReviews,
      reports: normalizedReports,
      moderationActions: normalizedModerationActions,
      demandEvents: normalizedDemandEvents,
      productDemandSummaries: normalizedProductDemandSummaries,
      settings: normalizedSettings,
      sessions: normalizedSessions
    },
    didChange: false,
    auditEntry: null
  };
}

async function initializeStoreAtBoot() {
  if (!MEDIA_STORAGE_POLICY.remoteOnly) ensureLocalArtifacts();
  logStructuredEvent("info", "media_storage_policy", {
    mode: MEDIA_STORAGE_POLICY.mode,
    localMediaAccessAllowed: !MEDIA_STORAGE_POLICY.remoteOnly,
    diskRemovalReady: false
  });
  logStructuredEvent("info", "boot_memory_stage", {
    stage: "before_initialize_store",
    memory: getMemoryUsageSnapshot()
  });

  if (postgresStore) {
    await postgresStore.init(() => readLegacyStore());
  }

  const rawStore = await readStore();
  const cleanedStore = cleanupSessions(rawStore);
  const sessionsChanged = (rawStore.sessions || []).length !== (cleanedStore.sessions || []).length;
  const migrationResult = migrateLegacyStore(cleanedStore);
  const adminSyncResult = syncConfiguredAdminCredentials(migrationResult.store);
  const migratedStore = adminSyncResult.store;
  const shouldWrite = sessionsChanged || migrationResult.didChange || adminSyncResult.didChange;

  if (postgresStore?.runBootMaintenance) {
    const configuredAdmin = adminSyncResult.didChange
      ? migratedStore.users.find((user) => user.role === "admin" && user.username === getAdminSeedIdentity().username)
      : null;
    await postgresStore.runBootMaintenance({
      nowMs: Date.now(),
      adminUser: configuredAdmin || null
    });
  } else if (shouldWrite) {
    await writeStore(migratedStore);
  }

  if (migrationResult.auditEntry) {
    await appendAuditLog(migrationResult.auditEntry);
  }

  logStructuredEvent("info", "boot_memory_stage", {
    stage: "after_initialize_store",
    memory: getMemoryUsageSnapshot(),
    users: Array.isArray(migratedStore?.users) ? migratedStore.users.length : 0,
    products: Array.isArray(migratedStore?.products) ? migratedStore.products.length : 0,
    sessions: Array.isArray(migratedStore?.sessions) ? migratedStore.sessions.length : 0
  });

  return migratedStore;
}

function getNormalizedSignupIdentity(payload = {}) {
  return {
    idType: sanitizePlainText(payload.id_type || payload.identityDocumentType, 30).toUpperCase(),
    idNumber: sanitizePlainText(payload.id_number || payload.identityDocumentNumber || payload.nationalId, 40).toUpperCase(),
    idImage: payload.id_image || payload.identityDocumentImage || ""
  };
}

function stripSignupCategoryFields(payload = {}) {
  if (!payload || typeof payload !== "object") {
    return payload;
  }

  const {
    primaryCategory,
    category,
    subcategory,
    categoryId,
    subcategoryId,
    ...rest
  } = payload;

  return {
    ...rest,
    primaryCategory: ""
  };
}

function validateSignupPayload(payload) {
  if (!payload || !isValidRole(payload.role || "seller")) {
    return "Account type si sahihi.";
  }
  if (!isNonEmptyString(payload.password, MIN_PASSWORD_LENGTH, 120)) {
    return `Password inapaswa kuwa angalau herufi ${MIN_PASSWORD_LENGTH}.`;
  }
  if (!isValidWhatsapp(payload.phoneNumber || "")) {
    return "Namba ya simu si sahihi.";
  }
  if (!isNonEmptyString(payload.fullName || payload.username, 1, 120)) {
    return "Jina la kuonekana si sahihi.";
  }
  return "";
}

function validateSellerUpgradePayload(payload, user = {}) {
  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return "Taarifa za selling verification si sahihi.";
  }

  const fullName = sanitizePlainText(payload.fullName || user.fullName || user.username, 120);
  if (!isNonEmptyString(fullName, 3, 120)) {
    return "Jina la duka si sahihi.";
  }

  const phoneNumber = String(payload.phoneNumber || user.phoneNumber || user.whatsappNumber || "").replace(/\D/g, "").slice(0, 20);
  if (!isValidWhatsapp(phoneNumber)) {
    return "Namba ya simu si sahihi.";
  }

  const primaryCategory = sanitizePlainText(payload.primaryCategory || user.primaryCategory || "", 60).toLowerCase();
  if (payload.primaryCategory && !isValidCategory(primaryCategory)) {
    return "Category ya seller si sahihi.";
  }

  return "";
}

function validatePasswordRecoveryRequestPayload(payload) {
  const identifier = sanitizePlainText(payload?.identifier || payload?.username, 120);
  if (!isNonEmptyString(identifier, 3, 120)) {
    return "Weka username, full name, au namba ya simu ya akaunti.";
  }
  return "";
}

function validatePasswordRecoveryCompletePayload(payload) {
  const challengeId = sanitizePlainText(payload?.challengeId, 120);
  const code = String(payload?.code || "").replace(/\D/g, "");
  const nextPassword = String(payload?.newPassword || payload?.password || "");
  if (!isNonEmptyString(challengeId, 24, 120)) {
    return "Recovery challenge si sahihi. Omba code mpya.";
  }
  if (!/^\d{6}$/.test(code)) {
    return "Weka recovery code yenye tarakimu 6.";
  }
  if (!isNonEmptyString(nextPassword, MIN_PASSWORD_LENGTH, 120)) {
    return `Password mpya inapaswa kuwa angalau herufi ${MIN_PASSWORD_LENGTH}.`;
  }
  return "";
}

function findUserIndexByPublicIdentifier(users, rawIdentifier) {
  const normalizedIdentifier = normalizeIdentifier(rawIdentifier, 120);
  const normalizedPhone = String(rawIdentifier || "").replace(/\D/g, "").slice(0, 20);
  const adminIdentity = getAdminSeedIdentity();
  return (users || []).findIndex((item) =>
    normalizeIdentifier(item.username, 120) === normalizedIdentifier
    || normalizeIdentifier(item.fullName || "", 120) === normalizedIdentifier
    || (normalizeIdentifier(item.username, 120) === adminIdentity.username && normalizedIdentifier === normalizeIdentifier(adminIdentity.fullName, 120))
    || String(item.phoneNumber || "") === normalizedPhone
  );
}

function validateUserModerationPayload(payload) {
  const hasStatus = typeof payload?.status === "string" && payload.status.length > 0;
  const hasVerificationUpdate = Boolean(payload?.verificationStatus) || typeof payload?.verifiedSeller === "boolean";
  const hasRoleChange = typeof payload?.role === "string" && payload.role.length > 0;
  const hasDeleteRequest = payload?.deleteUser === true;
  if (!payload || (!hasStatus && !hasVerificationUpdate && !hasRoleChange && !hasDeleteRequest)) {
    return "Hakuna moderation action sahihi.";
  }
  if (hasStatus && !isValidUserStatus(payload.status)) {
    return "User status si sahihi.";
  }
  if (hasStatus && (payload.status === "suspended" || payload.status === "banned" || payload.status === "deactivated" || payload.status === "flagged") && !isNonEmptyString(payload.reason, 3, 120)) {
    return "Weka sababu ya moderation.";
  }
  if (payload.note && !isNonEmptyString(payload.note, 3, 300)) {
    return "Moderation note si sahihi.";
  }
  if (hasRoleChange && !["buyer", "seller"].includes(String(payload.role || "").trim().toLowerCase())) {
    return "Role ya user si sahihi.";
  }
  if (payload.verificationStatus && !ALLOWED_VERIFICATION_STATUSES.includes(payload.verificationStatus)) {
    return "Verification status si sahihi.";
  }
  return "";
}

function validateInvestigationRequestPayload(payload) {
  if (!payload || !isNonEmptyString(payload.reason, 6, 240)) {
    return "Weka sababu ya fraud review kabla ya kufungua investigation.";
  }
  return "";
}

function buildAdminUserSummary(store, user) {
  const normalizedUser = normalizeUserRecord(user || {});
  const username = normalizedUser.username;
  const userProducts = (store.products || [])
    .map(normalizeProductRecord)
    .filter((product) => product.uploadedBy === username);
  const productIds = new Set(userProducts.map((product) => product.id));
  const reports = (store.reports || []).map(normalizeReportRecord);
  const userReports = reports.filter((report) =>
    report.targetUserId === username
    || productIds.has(report.targetProductId)
  );
  const activeSessionCount = (store.sessions || []).filter((session) =>
    normalizeIdentifier(session.username, 40) === username
    && Number(session.expiresAt || 0) >= Date.now()
  ).length;
  const openReportsCount = userReports.filter((report) => report.status === "open").length;
  const reportsFiledCount = reports.filter((report) => report.reporterUserId === username).length;
  const suspiciousSignalCount = [
    openReportsCount > 0,
    activeSessionCount > 2,
    normalizedUser.status === "flagged",
    normalizedUser.verificationStatus === "rejected"
  ].filter(Boolean).length;

  return {
    productCount: userProducts.length,
    activeSessionCount,
    openReportsCount,
    reportsFiledCount,
    suspiciousSignalCount
  };
}

async function buildAdminUserInvestigation(store, user, options = {}) {
  const normalizedUser = normalizeUserRecord(user || {});
  const username = normalizedUser.username;
  const reason = sanitizePlainText(options.reason, 240);
  const allProducts = (store.products || []).map(normalizeProductRecord);
  const userProducts = allProducts.filter((product) => product.uploadedBy === username);
  const productIds = new Set(userProducts.map((product) => product.id));
  const reports = (store.reports || []).map(normalizeReportRecord);
  const relatedReports = reports.filter((report) =>
    report.targetUserId === username
    || productIds.has(report.targetProductId)
    || report.reporterUserId === username
  );
  const orders = (store.orders || []).map(normalizeOrderRecord);
  const userOrdersAsBuyer = orders.filter((order) => order.buyerUsername === username);
  const userOrdersAsSeller = orders.filter((order) => order.sellerUsername === username);
  const messages = (store.messages || []).map(normalizeMessageRecord);
  const relatedMessages = messages.filter((message) =>
    message.senderId === username
    || message.receiverId === username
  );
  const activeSessions = (store.sessions || [])
    .filter((session) =>
      normalizeIdentifier(session.username, 40) === username
      && Number(session.expiresAt || 0) >= Date.now()
    )
    .map((session) => ({
      tokenLast4: String(session.token || "").slice(-4),
      createdAt: session.createdAt || "",
      expiresAt: session.expiresAt || 0
    }));
  const recentAuditEntries = (await readRecentAuditEntries(240)).filter((entry) => {
    const entryUsername = normalizeIdentifier(entry?.username, 40);
    const entryTargetUser = normalizeIdentifier(entry?.targetUserId, 40);
    const entryTargetProduct = sanitizePlainText(entry?.targetProductId, 80);
    return entryUsername === username
      || entryTargetUser === username
      || productIds.has(entryTargetProduct);
  });
  const loginHistory = recentAuditEntries
    .filter((entry) => {
      const event = String(entry?.event || "");
      return event.includes("login") || event.includes("signup");
    })
    .slice(0, 12)
    .map((entry) => ({
      time: entry.time || "",
      event: entry.event || "",
      statusCode: entry.statusCode || 0,
      reason: entry.reason || ""
    }));
  const failedLogins24h = recentAuditEntries.filter((entry) => {
    const event = String(entry?.event || "");
    const time = entry?.time ? new Date(entry.time).getTime() : 0;
    return time
      && (Date.now() - time) <= 24 * 60 * 60 * 1000
      && (event === "login_failed" || event === "login_blocked");
  }).length;
  const reportedConversationEvidenceCount = relatedReports.filter((report) =>
    /message|chat|conversation|abuse|fraud/i.test(`${report.reason || ""} ${report.description || ""}`)
  ).length;
  const suspiciousActivityIndicators = [];
  if (normalizedUser.status === "flagged") {
    suspiciousActivityIndicators.push({
      label: "Suspicious Activity",
      severity: "high",
      detail: "Akaunti hii imewekwa flagged kwenye moderation."
    });
  }
  if (failedLogins24h >= 3) {
    suspiciousActivityIndicators.push({
      label: "Repeated login failures",
      severity: "medium",
      detail: `${failedLogins24h} failed login attempts in the last 24 hours.`
    });
  }
  if (activeSessions.length > 2) {
    suspiciousActivityIndicators.push({
      label: "Multiple active sessions",
      severity: "medium",
      detail: `${activeSessions.length} active sessions are still open.`
    });
  }
  if (relatedReports.some((report) => report.status === "open")) {
    suspiciousActivityIndicators.push({
      label: "Reported",
      severity: "medium",
      detail: `${relatedReports.filter((report) => report.status === "open").length} open reports need review.`
    });
  }
  if (normalizedUser.verificationStatus === "rejected") {
    suspiciousActivityIndicators.push({
      label: "Identity verification issue",
      severity: "high",
      detail: "Identity verification was rejected earlier."
    });
  }

  return {
    profile: sanitizeAdminUser(normalizedUser),
    identityVerificationStatus: normalizedUser.verificationStatus || (normalizedUser.verifiedSeller ? "verified" : "not_verified"),
    fraudReview: {
      requestedReason: reason,
      directMessageAccess: "restricted",
      directMessagesExposed: false,
      reportedConversationEvidenceCount,
      policy: "Direct private messages are not shown here by default. Use reports and audit history for fraud review."
    },
    accountActivitySummary: {
      productCount: userProducts.length,
      approvedProductCount: userProducts.filter((product) => product.status === "approved").length,
      pendingProductCount: userProducts.filter((product) => product.status === "pending").length,
      rejectedProductCount: userProducts.filter((product) => product.status === "rejected").length,
      ordersAsBuyerCount: userOrdersAsBuyer.length,
      ordersAsSellerCount: userOrdersAsSeller.length,
      openReportsCount: relatedReports.filter((report) => report.status === "open").length,
      reportsFiledCount: relatedReports.filter((report) => report.reporterUserId === username).length,
      activeSessionCount: activeSessions.length,
      messageTouchpointsCount: relatedMessages.length
    },
    loginActivity: loginHistory,
    activeSessions,
    recentActivity: recentAuditEntries.slice(0, 16).map((entry) => ({
      time: entry.time || "",
      event: entry.event || "",
      reason: entry.reason || "",
      path: entry.path || ""
    })),
    reports: relatedReports.slice(0, 12).map((report) => ({
      id: report.id,
      targetType: report.targetType,
      targetProductId: report.targetProductId || "",
      reporterUserId: report.reporterUserId || "",
      reason: report.reason || "",
      description: report.description || "",
      status: report.status || "open",
      createdAt: report.createdAt || ""
    })),
    suspiciousActivityIndicators
  };
}

function canCreateMarketplaceSupply(role) {
  return role === "buyer" || role === "seller";
}

function validateReportPayload(payload) {
  if (!payload || !ALLOWED_REPORT_TARGETS.includes(payload.targetType)) {
    return "Target ya report si sahihi.";
  }
  if (!isNonEmptyString(payload.reason, 3, 120)) {
    return "Sababu ya report si sahihi.";
  }
  if (payload.description && !isNonEmptyString(payload.description, 3, 500)) {
    return "Maelezo ya report si sahihi.";
  }
  if (payload.targetType === "user" && !isSafeIdentifier(payload.targetUserId, 3, 40)) {
    return "Reported user si sahihi.";
  }
  if (payload.targetType === "product" && !isNonEmptyString(payload.targetProductId, 8, 80)) {
    return "Reported product si sahihi.";
  }
  return "";
}

function validateMessagePayload(payload) {
  if (!payload || !isSafeIdentifier(payload.receiverId, 3, 40)) {
    return "Mpokeaji wa ujumbe si sahihi.";
  }
  const hasTextMessage = isNonEmptyString(payload.message, 1, 1000);
  const productItems = Array.isArray(payload.productItems) ? payload.productItems : [];
  const isContactShare = payload.messageType === "contact_share";
  if (!hasTextMessage && productItems.length === 0 && !isContactShare) {
    return "Ujumbe au bidhaa ya kuulizia inahitajika.";
  }
  if (payload.productId && !isNonEmptyString(payload.productId, 3, 80)) {
    return "Bidhaa ya chat si sahihi.";
  }
  if (payload.productName && !isNonEmptyString(payload.productName, 2, 120)) {
    return "Jina la bidhaa si sahihi.";
  }
  if (payload.replyToMessageId && !isNonEmptyString(payload.replyToMessageId, 3, 80)) {
    return "Reply message si sahihi.";
  }
  if (productItems.length > 10) {
    return "Chagua bidhaa zisizozidi 10 kwa inquiry moja.";
  }
  if (productItems.some((item) => !item || !isNonEmptyString(item.productId, 3, 80) || !isNonEmptyString(item.productName, 2, 120))) {
    return "Moja ya bidhaa za inquiry si sahihi.";
  }
  return "";
}

function validateMarkReadPayload(payload) {
  if (!payload || !isSafeIdentifier(payload.withUser, 3, 40)) {
    return "Conversation user si sahihi.";
  }
  return "";
}

function validatePromotionPayload(payload) {
  if (!payload || !isNonEmptyString(payload.productId, 3, 80)) {
    return "Bidhaa ya promotion si sahihi.";
  }
  if (!ALLOWED_PROMOTION_TYPES.includes(payload.type)) {
    return "Promotion type si sahihi.";
  }
  if (!isNonEmptyString(payload.transactionReference, 4, 80)) {
    return "Transaction reference ya promotion si sahihi.";
  }
  if (!/^[A-Z0-9._/-]+$/i.test(String(payload.transactionReference || "").trim())) {
    return "Transaction reference ya promotion ina herufi zisizoruhusiwa.";
  }
  return "";
}

function validatePromotionReviewPayload(payload) {
  const status = sanitizePlainText(payload?.status, 20).toLowerCase();
  if (!["active", "rejected"].includes(status)) {
    return "Promotion review action si sahihi.";
  }
  return "";
}

function isValidTransactionReference(value) {
  return /^[A-Z0-9._/-]{4,80}$/i.test(String(value || "").trim());
}

function validateReviewPayload(payload) {
  if (!payload || !isNonEmptyString(payload.productId, 3, 80)) {
    return "Bidhaa ya review si sahihi.";
  }
  if (!Number.isInteger(Number(payload.rating)) || Number(payload.rating) < 1 || Number(payload.rating) > 5) {
    return "Rating inapaswa kuwa kati ya 1 na 5.";
  }
  if (!isNonEmptyString(payload.comment, 3, 500)) {
    return "Review lazima iwe na maoni mafupi yenye maana.";
  }
  if (payload.visibility && !ALLOWED_CONTENT_VISIBILITY.includes(String(payload.visibility).toLowerCase())) {
    return "Review visibility si sahihi.";
  }
  return "";
}

function validateReportReviewPayload(payload) {
  if (!payload || !ALLOWED_REPORT_STATUSES.includes(payload.status)) {
    return "Report status si sahihi.";
  }
  if (payload.reviewNote && !isNonEmptyString(payload.reviewNote, 3, 300)) {
    return "Review note si sahihi.";
  }
  return "";
}

function buildDemandAnalytics(store, username = "", isAdmin = false) {
  const products = Array.isArray(store.products) ? store.products.map(normalizeProductRecord) : [];
  const demandEvents = Array.isArray(store.demandEvents) ? store.demandEvents : [];
  const summaries = summarizeDemandEvents(demandEvents, products)
    .filter((summary) => isAdmin || summary.sellerId === username)
    .sort((first, second) => Number(second.demandScore || 0) - Number(first.demandScore || 0));
  return {
    totalDemand: summaries.reduce((sum, item) => sum + Number(item.totalDemand || 0), 0),
    waitingUsers: summaries.reduce((sum, item) => sum + Number(item.waitingUsers || 0), 0),
    restockInterest: summaries.reduce((sum, item) => sum + Number(item.restockInterest || 0), 0),
    mostRequestedProducts: summaries.slice(0, 8),
    mostRequestedColors: Object.entries(
      summaries.reduce((accumulator, summary) => {
        (summary.topColors || []).forEach((item) => {
          const color = String(item.color || "").trim();
          if (color) accumulator[color] = (accumulator[color] || 0) + Number(item.count || 0);
        });
        return accumulator;
      }, {})
    ).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([color, count]) => ({ color, count })),
    mostRequestedSizes: Object.entries(
      summaries.reduce((accumulator, summary) => {
        (summary.topSizes || []).forEach((item) => {
          const size = String(item.size || "").trim();
          if (size) accumulator[size] = (accumulator[size] || 0) + Number(item.count || 0);
        });
        return accumulator;
      }, {})
    ).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([size, count]) => ({ size, count }))
  };
}

function buildEmptySellerVideoAnalytics(windowDays = 30) {
  return {
    privacy: "seller-scoped-aggregate-only",
    windowDays,
    totalVideoProducts: 0,
    videoProductsWithActivity: 0,
    impressions: 0,
    plays: 0,
    completions: 0,
    errors: 0,
    summaries: 0,
    meaningfulWatchMs: VIDEO_MEANINGFUL_WATCH_MS,
    meaningfulWatches: 0,
    replays: 0,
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
}
function buildAnalytics(store, username = "", isAdmin = false) {
  const products = Array.isArray(store.products) ? store.products : [];
  const visibleProducts = isAdmin ? products : products.filter((product) => product.uploadedBy === username);
  const approvedProducts = products.filter((product) => product.status === "approved");
  const pendingProducts = products.filter((product) => product.status === "pending");
  const rejectedProducts = products.filter((product) => product.status === "rejected");
  const messages = (store.messages || []).map(normalizeMessageRecord);
  const orders = (store.orders || []).map(normalizeOrderRecord);
  const relevantMessages = isAdmin
    ? messages
    : messages.filter((message) => message.senderId === username || message.receiverId === username);
  const conversationThreads = new Set(
    relevantMessages
      .map((message) => {
        const partner = message.senderId === username ? message.receiverId : message.senderId;
        return normalizeIdentifier(partner, 40);
      })
      .filter(Boolean)
  );
  const unreadInquiryThreads = new Set(
    relevantMessages
      .filter((message) =>
        message.receiverId === username
        && !message.isRead
        && ["text", "product_reference", "product_inquiry", "contact_share"].includes(message.messageType || "text")
      )
      .map((message) => normalizeIdentifier(message.senderId, 40))
      .filter(Boolean)
  );
  const sellerOrders = isAdmin ? orders : orders.filter((order) => order.sellerUsername === username);
  const openOrders = sellerOrders.filter((order) => ["placed", "paid", "confirmed", "processing", "shipped", "disputed"].includes(order.status)).length;
  const completedOrders = sellerOrders.filter((order) => order.status === "delivered").length;
  const repeatBuyers = Object.values(
    sellerOrders.reduce((accumulator, order) => {
      if (!order.buyerUsername) {
        return accumulator;
      }
      accumulator[order.buyerUsername] = (accumulator[order.buyerUsername] || 0) + 1;
      return accumulator;
    }, {})
  ).filter((count) => count > 1).length;
  const conversionRate = conversationThreads.size > 0
    ? Math.round(((openOrders + completedOrders) / conversationThreads.size) * 100)
    : 0;
  const sellerStats = !isAdmin && username ? buildSellerPublicStats(store, username) : null;
  const demand = buildDemandAnalytics(store, username, isAdmin);

  return {
    usersCount: (store.users || []).length,
    flaggedUsers: (store.users || []).filter((user) => user.status === "flagged").length,
    totalProducts: visibleProducts.length,
    approvedProducts: isAdmin ? approvedProducts.length : visibleProducts.filter((product) => product.status === "approved").length,
    pendingProducts: isAdmin ? pendingProducts.length : visibleProducts.filter((product) => product.status === "pending").length,
    rejectedProducts: isAdmin ? rejectedProducts.length : visibleProducts.filter((product) => product.status === "rejected").length,
    totalViews: visibleProducts.reduce((sum, product) => sum + Number(product.views || 0), 0),
    totalLikes: visibleProducts.reduce((sum, product) => sum + Number(product.likes || 0), 0),
    conversationThreads: conversationThreads.size,
    newInquiries: unreadInquiryThreads.size,
    openOrders,
    completedOrders,
    repeatBuyers,
    conversionRate,
    trustScore: sellerStats?.trustScore || 0,
    trustTier: sellerStats?.trustTier || "",
    demand,
    video: !isAdmin && username ? buildEmptySellerVideoAnalytics() : undefined,
    openReports: (store.reports || []).filter((report) => report.status === "open").length,
    topCategories: Object.entries(
      visibleProducts.reduce((accumulator, product) => {
        const key = product.category || "other";
        accumulator[key] = (accumulator[key] || 0) + 1;
        return accumulator;
      }, {})
    )
      .sort((first, second) => second[1] - first[1])
      .slice(0, 5)
      .map(([category, count]) => ({ category, count })),
    topProducts: visibleProducts
      .slice()
      .sort((first, second) => {
        const engagementDifference = (Number(second.views || 0) + Number(second.likes || 0))
          - (Number(first.views || 0) + Number(first.likes || 0));
        if (engagementDifference !== 0) return engagementDifference;
        return new Date(second.updatedAt || second.createdAt || 0).getTime()
          - new Date(first.updatedAt || first.createdAt || 0).getTime();
      })
      .slice(0, 5)
      .map((product) => ({
        id: product.id,
        name: product.name,
        category: product.category || "other",
        status: product.status,
        views: Number(product.views || 0),
        likes: Number(product.likes || 0)
      })),
    recentProducts: visibleProducts
      .slice()
      .sort((first, second) => new Date(second.createdAt || 0).getTime() - new Date(first.createdAt || 0).getTime())
      .slice(0, 5)
      .map((product) => ({
        id: product.id,
        name: product.name,
        status: product.status,
        shop: product.shop,
        createdAt: product.createdAt || ""
      }))
  };
}

async function buildOpsSummary() {
  const recentAuditEntries = await readRecentAuditEntries(80);
  const intelligenceSummary = intelligencePlatform.getSummary();
  if (postgresStore?.readIntelligenceSummary) {
    try {
      intelligenceSummary.persistent = await postgresStore.readIntelligenceSummary(10);
    } catch (error) {
      intelligenceSummary.persistent = {
        error: "unavailable"
      };
    }
  }
  intelligenceSummary.durableQueue = {
    worker: { ...intelligenceQueueWorkerState },
    health: null,
    snapshotHealth: null,
    alerts: []
  };
  if (postgresStore?.readIntelligenceQueueHealth) {
    try {
      intelligenceSummary.durableQueue.health = await postgresStore.readIntelligenceQueueHealth();
      intelligenceSummary.durableQueue.snapshotHealth = postgresStore?.readIntelligenceSnapshotHealth
        ? await postgresStore.readIntelligenceSnapshotHealth({ windowDays: INTELLIGENCE_SNAPSHOT_WINDOW_DAYS })
        : { error: "unavailable" };
      intelligenceSummary.durableQueue.alerts = getIntelligenceQueueAlerts(
        intelligenceSummary.durableQueue.health,
        intelligenceSummary.durableQueue.snapshotHealth
      );
    } catch (error) {
      intelligenceSummary.durableQueue.health = { error: "unavailable" };
      intelligenceSummary.durableQueue.snapshotHealth = { error: "unavailable" };
      intelligenceSummary.durableQueue.alerts = [{
        level: "high",
        type: "health_unavailable",
        message: "Intelligence queue health could not be read.",
        count: 1
      }];
    }
  }
  intelligenceSummary.opsSnapshot = buildIntelligenceOpsSnapshot(intelligenceSummary);
  let conversations={privacy:'aggregate-only',readiness:'unavailable',alerts:[]},conversationTimer;
  if(postgresStore?.readConversationOperationsHealth) {
    try {
      const result=await Promise.race([readConversationOperationsHealth(),new Promise(resolve=>{
        conversationTimer=setTimeout(()=>resolve(null),2000);
      })]);
      if(result)conversations={privacy:result.privacy,readiness:result.readiness,alerts:result.alerts,
        metrics:result.metrics,dispatch:result.dispatch,push:result.push,media:result.media,durable:result.durable,invariants:result.invariants,
        reliability:result.reliability,pool:result.pool,transport:result.transport,experience:result.experience,
        clientReliability:result.clientReliability,multiDevice:result.multiDevice,observation:result.observation};
    }catch{}finally{clearTimeout(conversationTimer);}
  }
  const backupStatus = getBackupStatus();
  const now = Date.now();
  const last24Hours = recentAuditEntries.filter((entry) => {
    const time = entry?.time ? new Date(entry.time).getTime() : 0;
    return time && (now - time) <= 24 * 60 * 60 * 1000;
  });
  const failureSignals = last24Hours.filter((entry) => {
    const event = String(entry?.event || "");
    const level = String(entry?.level || "");
    return level === "error"
      || event.includes("failed")
      || event.includes("denied")
      || event.includes("blocked")
      || event === "rate_limited";
  });
  const alertCandidates = last24Hours.filter((entry) => {
    const severity = String(entry?.alertSeverity || "").toLowerCase();
    return severity === "high" || severity === "critical";
  });

  return {
    environment: NODE_ENV,
    storageMode: runtimeConfiguration.storageMode,
    configWarnings: runtimeConfiguration.warnings,
    backupStatus,
    counts: {
      auditEvents24h: last24Hours.length,
      failureSignals24h: failureSignals.length,
      authFailures24h: last24Hours.filter((entry) => {
        const event = String(entry?.event || "");
        return event.includes("login_failed") || event.includes("login_blocked");
      }).length,
      alertCandidates24h: alertCandidates.length,
      runtimeClientErrors24h: last24Hours.filter((entry) => String(entry?.category || "") === "runtime" && String(entry?.level || "") === "error").length,
      deniedActions24h: last24Hours.filter((entry) => {
        const event = String(entry?.event || "");
        return event.includes("denied") || event.includes("blocked");
      }).length,
      staleSessions24h: last24Hours.filter((entry) => String(entry?.event || "").includes("session_invalid")).length,
      rateLimited24h: last24Hours.filter((entry) => entry?.event === "rate_limited").length,
      moderationActions24h: last24Hours.filter((entry) => String(entry?.event || "").includes("moderated") || entry?.event === "report_reviewed").length
    },
    intelligence: intelligenceSummary,
    conversations,
    recentAlerts: alertCandidates.slice(0, 10),
    recentFailures: failureSignals.slice(0, 12),
    recentAuditEntries: recentAuditEntries.slice(0, 20)
  };
}

async function reconcilePendingVideoUploadIntent(intent, sellerUsername) {
  const status = String(intent?.status || "").trim().toLowerCase();
  if (!intent?.providerId || !["uploading", "processing"].includes(status)) return intent;
  if (!postgresStore?.applyVideoUploadWebhook || typeof CLOUDFLARE_STREAM_CLIENT.readVideoDetails !== "function") return intent;
  try {
    const providerVideo = await CLOUDFLARE_STREAM_CLIENT.readVideoDetails(intent.providerId);
    if (!providerVideo?.providerId || providerVideo.providerId !== intent.providerId) return intent;
    const reconciled = await postgresStore.applyVideoUploadWebhook({
      ...providerVideo,
      providerPayload: {
        readyToStream: providerVideo.status === "ready",
        status: providerVideo.status,
        source: "authenticated_status_poll"
      }
    });
    if (!reconciled) return intent;
    if (reconciled.applied && ["ready", "failed"].includes(String(reconciled.status || ""))) {
      await appendAuditLog({
        time: new Date().toISOString(),
        method: "GET",
        path: "/api/media/videos/:providerId",
        event: "video_upload_status_reconciled",
        username: sellerUsername,
        providerId: intent.providerId,
        status: reconciled.status
      }).catch(() => {});
    }
    return { ...intent, ...reconciled };
  } catch (_error) {
    // Webhooks remain authoritative; provider polling is a bounded recovery path.
    return intent;
  }
}

function applyVideoModerationPolicy(mediaItems = [], existingMediaItems = []) {
  const existingByProvider = new Map(
    (Array.isArray(existingMediaItems) ? existingMediaItems : [])
      .filter((item) => item?.type === "video" && item?.providerId)
      .map((item) => [String(item.providerId), item])
  );
  return (Array.isArray(mediaItems) ? mediaItems : []).map((item) => {
    if (item?.type !== "video" || !item?.providerId) return item;
    const existing = existingByProvider.get(String(item.providerId));
    return {
      ...item,
      moderationStatus: existing ? String(existing.moderationStatus || "approved") : "approved"
    };
  });
}
function validateProductPayload(payload) {
  if (!payload || !isNonEmptyString(payload.id, 8, 80)) {
    return "ID ya bidhaa si sahihi.";
  }
  if (!isNonEmptyString(payload.name, 3, 120)) {
    return "Jina la bidhaa si sahihi.";
  }
  const normalizedPrice = normalizeOptionalPrice(payload.price);
  const hasExplicitPrice = !(payload.price == null || (typeof payload.price === "string" && !payload.price.trim()));
  if (hasExplicitPrice && (normalizedPrice === null || normalizedPrice < 500 || normalizedPrice > 1000000000)) {
    return "Bei ya bidhaa si sahihi.";
  }
  const shopName = typeof payload.shop === "string" && payload.shop.trim()
    ? payload.shop.trim()
    : (payload.uploadedBy || "");
  if (!isNonEmptyString(shopName, 2, 120)) {
    return "Jina la duka si sahihi.";
  }
  if (!isValidWhatsapp(payload.whatsapp || "")) {
    return "Namba ya WhatsApp si sahihi.";
  }
  if (!isSafeIdentifier(payload.uploadedBy, 3, 40)) {
    return "Mmiliki wa bidhaa si sahihi.";
  }
  if (!isValidCategory(payload.category)) {
    return "Category ya bidhaa si sahihi.";
  }
  if (payload.visibility && !ALLOWED_CONTENT_VISIBILITY.includes(String(payload.visibility).toLowerCase())) {
    return "Product visibility si sahihi.";
  }
  const videoItems = Array.isArray(payload.mediaItems)
    ? payload.mediaItems.filter((item) => String(item?.type || "").toLowerCase() === "video")
    : [];
  if (videoItems.length > 1) {
    return "Bidhaa inaweza kuwa na video moja tu.";
  }
  if (videoItems.some((item) =>
    String(item?.provider || "").toLowerCase() !== "cloudflare-stream"
    || !/^[A-Za-z0-9_-]{8,128}$/.test(String(item?.providerId || ""))
    || /^(?:data|blob):/i.test(String(item?.url || ""))
  )) {
    return "Video ya bidhaa si sahihi.";
  }
  const imageItems = Array.isArray(payload.images) ? payload.images : [];
  if (imageItems.length > MAX_IMAGE_COUNT) {
    return "Idadi ya picha si sahihi.";
  }
  if (imageItems.length === 0 && videoItems.length === 0) {
    return "Chagua picha au video ya bidhaa.";
  }
  if (!imageItems.every(isValidImageValue)) {
    return "Moja ya picha si sahihi au ni kubwa sana.";
  }
  if (imageItems.length > 0 && !isValidImageValue(payload.image || imageItems[0] || "")) {
    return "Picha kuu si sahihi.";
  }
  if (payload.imageSignature && !/^[01]{64}$/.test(payload.imageSignature)) {
    return "Image signature si sahihi.";
  }
  if (payload.originalProductId && !isNonEmptyString(payload.originalProductId, 8, 80)) {
    return "Original product si sahihi.";
  }
  if (payload.originalSellerId && !isSafeIdentifier(payload.originalSellerId, 3, 40)) {
    return "Original seller si sahihi.";
  }
  if (payload.resellerId && !isSafeIdentifier(payload.resellerId, 3, 40)) {
    return "Reseller si sahihi.";
  }
  if (payload.resoldStatus && !["original", "reposted"].includes(payload.resoldStatus)) {
    return "Resold status si sahihi.";
  }
  if (payload.resoldStatus === "reposted" || payload.originalProductId || payload.originalSellerId || payload.resellerId) {
    if (!isNonEmptyString(payload.originalProductId, 8, 80)) {
      return "Original product si sahihi.";
    }
    if (!isSafeIdentifier(payload.originalSellerId, 3, 40)) {
      return "Original seller si sahihi.";
    }
    if (!isSafeIdentifier(payload.resellerId || payload.uploadedBy, 3, 40)) {
      return "Reseller si sahihi.";
    }
    const resalePrice = normalizeOptionalPrice(payload.resalePrice ?? payload.price);
    if (resalePrice === null || resalePrice < 500 || resalePrice > 1000000000) {
      return "Resale price si sahihi.";
    }
  }
  return "";
}

function buildOrdersSummary(store, username) {
  const payments = (store.payments || []).map(normalizePaymentRecord);
  const orders = (store.orders || []).map(normalizeOrderRecord);
  const viewer = getUserByUsername(store, username);
  const hydrateOrder = (order) => {
    const payment = payments.find((item) => item.orderId === order.id);
    if (!payment) {
      return order;
    }

    const buyer = getUserByUsername(store, order.buyerUsername);
    const payerPhoneVisible = order.buyerUsername === username
      || isStaffRole(viewer?.role || "")
      || canViewerSeeUserPhone(buyer, viewer);

    return {
      ...order,
      paymentStatus: payment.paymentStatus,
      transactionId: payment.transactionReference || order.transactionId,
      paymentDate: payment.createdAt,
      payerDetails: {
        ...(payment.payerDetails || {}),
        phoneNumber: payerPhoneVisible ? String(payment?.payerDetails?.phoneNumber || "").replace(/\D/g, "").slice(0, 20) : ""
      }
    };
  };
  return {
    purchases: orders.filter((order) => order.buyerUsername === username).map(hydrateOrder),
    sales: orders.filter((order) => order.sellerUsername === username).map(hydrateOrder)
  };
}

function getOrderById(store, orderId) {
  return (store.orders || []).find((order) => order.id === orderId);
}

function getProductById(store, productId) {
  return (store.products || []).find((product) => product.id === productId);
}

function getPaymentByOrderId(store, orderId) {
  return (store.payments || []).find((payment) => payment.orderId === orderId);
}

function buildMessagesSummary(store, username, blockedUsernames = new Set()) {
  return (store.messages || [])
    .map(normalizeMessageRecord)
    .filter((message) => message.senderId === username || message.receiverId === username)
    .filter((message) => {
      const counterpart = message.senderId === username ? message.receiverId : message.senderId;
      return !blockedUsernames.has(counterpart);
    })
    .sort((first, second) => new Date(first.timestamp).getTime() - new Date(second.timestamp).getTime());
}

function buildAdminMessageThreadSummaries(store) {
  const messages = (store.messages || []).map(normalizeMessageRecord);
  const users = new Map((store.users || []).map((user) => {
    const normalized = normalizeUserRecord(user);
    return [normalized.username, normalized];
  }));
  const reports = (store.reports || []).map(normalizeReportRecord);
  const threadMap = new Map();

  messages.forEach((message) => {
    const conversationId = message.conversationId || buildConversationId(message.senderId, message.receiverId, message.productId || "");
    const existing = threadMap.get(conversationId) || {
      conversationId,
      senderId: message.senderId,
      receiverId: message.receiverId,
      senderName: users.get(message.senderId)?.fullName || message.senderId,
      receiverName: users.get(message.receiverId)?.fullName || message.receiverId,
      productId: message.productId || "",
      productName: message.productName || "",
      messageType: message.messageType || "text",
      messageCount: 0,
      unreadCount: 0,
      lastMessageAt: "",
      lastMessagePreview: "",
      reportCount: 0
    };
    existing.messageCount += 1;
    if (!message.isRead) {
      existing.unreadCount += 1;
    }
    const nextTime = new Date(message.timestamp || message.createdAt || 0).getTime();
    const currentTime = new Date(existing.lastMessageAt || 0).getTime();
    if (!existing.lastMessageAt || nextTime >= currentTime) {
      existing.lastMessageAt = message.timestamp || message.createdAt || "";
      existing.lastMessagePreview = sanitizePlainText(message.message || "", 160);
      existing.messageType = message.messageType || existing.messageType;
      existing.productId = message.productId || existing.productId;
      existing.productName = message.productName || existing.productName;
      existing.senderId = message.senderId;
      existing.receiverId = message.receiverId;
      existing.senderName = users.get(message.senderId)?.fullName || message.senderId;
      existing.receiverName = users.get(message.receiverId)?.fullName || message.receiverId;
    }
    threadMap.set(conversationId, existing);
  });

  return Array.from(threadMap.values())
    .map((thread) => {
      const relatedReports = reports.filter((report) =>
        report.targetUserId === thread.senderId
        || report.targetUserId === thread.receiverId
        || report.targetProductId === thread.productId
        || /message|chat|conversation|abuse|fraud/i.test(`${report.reason || ""} ${report.description || ""}`)
      );
      return {
        ...thread,
        reportCount: relatedReports.length,
        hasReportedContent: relatedReports.length > 0
      };
    })
    .sort((first, second) => new Date(second.lastMessageAt || 0).getTime() - new Date(first.lastMessageAt || 0).getTime());
}

function buildAdminMessageReviewDetails(store, conversationId, reason, reviewerUsername) {
  const normalizedConversationId = sanitizePlainText(conversationId, 160);
  const messages = (store.messages || [])
    .map(normalizeMessageRecord)
    .filter((message) => message.conversationId === normalizedConversationId)
    .sort((first, second) => new Date(first.timestamp).getTime() - new Date(second.timestamp).getTime());
  if (!messages.length) {
    return null;
  }

  const users = new Map((store.users || []).map((user) => {
    const normalized = normalizeUserRecord(user);
    return [normalized.username, normalized];
  }));
  const summary = buildAdminMessageThreadSummaries(store).find((thread) => thread.conversationId === normalizedConversationId) || null;
  const lastMessage = messages[messages.length - 1];
  const participants = {
    sender: users.get(lastMessage.senderId) ? {
      username: lastMessage.senderId,
      fullName: users.get(lastMessage.senderId)?.fullName || lastMessage.senderId,
      role: users.get(lastMessage.senderId)?.role || ""
    } : {
      username: lastMessage.senderId,
      fullName: lastMessage.senderId,
      role: ""
    },
    receiver: users.get(lastMessage.receiverId) ? {
      username: lastMessage.receiverId,
      fullName: users.get(lastMessage.receiverId)?.fullName || lastMessage.receiverId,
      role: users.get(lastMessage.receiverId)?.role || ""
    } : {
      username: lastMessage.receiverId,
      fullName: lastMessage.receiverId,
      role: ""
    }
  };

  return {
    conversationId: normalizedConversationId,
    reason: sanitizePlainText(reason, 240),
    reviewedBy: sanitizePlainText(reviewerUsername, 40),
    reviewedAt: new Date().toISOString(),
    participants,
    summary: summary || {
      conversationId: normalizedConversationId,
      senderId: lastMessage.senderId,
      receiverId: lastMessage.receiverId,
      productId: lastMessage.productId || "",
      productName: lastMessage.productName || "",
      messageCount: messages.length,
      unreadCount: messages.filter((message) => !message.isRead).length,
      lastMessageAt: lastMessage.timestamp || lastMessage.createdAt || "",
      lastMessagePreview: sanitizePlainText(lastMessage.message || "", 160),
      reportCount: 0,
      hasReportedContent: false
    },
    messages: messages.map((message) => ({
      id: message.id,
      senderId: message.senderId,
      receiverId: message.receiverId,
      productId: message.productId || "",
      productName: message.productName || "",
      messageType: message.messageType || "text",
      message: message.message || "",
      timestamp: message.timestamp || "",
      createdAt: message.createdAt || "",
      updatedAt: message.updatedAt || "",
      deliveredAt: message.deliveredAt || "",
      readAt: message.readAt || "",
      isDelivered: Boolean(message.isDelivered),
      isRead: Boolean(message.isRead)
    }))
  };
}

function buildNotificationsSummary(store, username) {
  return (store.notifications || [])
    .map(normalizeNotificationRecord)
    .filter((notification) => notification.userId === username)
    .sort((first, second) => new Date(second.createdAt || 0).getTime() - new Date(first.createdAt || 0).getTime());
}

function getPromotionDisplayStatus(promotion, now = Date.now()) {
  const normalized = normalizePromotionRecord(promotion);
  if (normalized.status === "disabled") {
    return "disabled";
  }
  if (normalized.status === "rejected") {
    return "rejected";
  }
  if (normalized.status === "pending") {
    return "pending";
  }
  if (normalized.paymentStatus !== "paid") {
    return "pending";
  }
  if (new Date(normalized.endDate || 0).getTime() <= now) {
    return "expired";
  }
  return normalized.status === "active" ? "active" : normalized.status;
}

function buildPromotionsSummary(store, options = {}) {
  const now = Date.now();
  const username = options.username || "";
  const productId = options.productId || "";
  const admin = Boolean(options.admin);
  return (store.promotions || [])
    .map(normalizePromotionRecord)
    .map((promotion) => ({
      ...promotion,
      status: getPromotionDisplayStatus(promotion, now)
    }))
    .filter((promotion) => admin || !username || promotion.sellerUsername === username)
    .filter((promotion) => !productId || promotion.productId === productId)
    .sort((first, second) => new Date(second.createdAt || 0).getTime() - new Date(first.createdAt || 0).getTime());
}

function buildConversationId(senderId, receiverId) {
  return [senderId, receiverId].filter(Boolean).sort().join("::");
}

function getConversationParticipantsMatch(message, firstUser, secondUser) {
  const normalized = normalizeMessageRecord(message);
  return [normalized.senderId, normalized.receiverId].sort().join("::") === [firstUser, secondUser].sort().join("::");
}

function notificationBelongsToUserPair(store, notification, username, withUser) {
  const targetMessageId = sanitizePlainText(notification.messageId, 80);
  if (!targetMessageId) {
    return false;
  }
  const matchingMessage = (store.messages || [])
    .map(normalizeMessageRecord)
    .find((message) => message.id === targetMessageId);
  return matchingMessage ? getConversationParticipantsMatch(matchingMessage, username, withUser) : false;
}

function markConversationRead(store, username, withUser) {
  const now = new Date().toISOString();
  const conversationId = buildConversationId(username, withUser);
  let didChange = false;

  const messages = (store.messages || []).map((message) => {
    const normalized = normalizeMessageRecord(message);
    if (
      getConversationParticipantsMatch(normalized, username, withUser)
      && normalized.receiverId === username
      && !normalized.isRead
    ) {
      didChange = true;
      return normalizeMessageRecord({
        ...normalized,
        isRead: true,
        readAt: now,
        isDelivered: true,
        deliveredAt: now,
        updatedAt: now
      });
    }
    return normalized;
  });

  const notifications = (store.notifications || []).map((notification) => {
    const normalized = normalizeNotificationRecord(notification);
    if (
      normalized.userId === username
      && normalized.type === "message"
      && !normalized.isRead
      && notificationBelongsToUserPair(store, normalized, username, withUser)
    ) {
      didChange = true;
      return normalizeNotificationRecord({
        ...normalized,
        isRead: true,
        readAt: now
      });
    }
    return normalized;
  });

  return {
    didChange,
    store: didChange ? { ...store, messages, notifications } : store,
    conversationId,
    readAt: now
  };
}

function buildReviewSummary(store, productId = "") {
  const source = (store.reviews || []).map(normalizeReviewRecord);
  const reviews = productId ? source.filter((review) => review.productId === productId) : source;
  const totalReviews = reviews.length;
  const averageRating = totalReviews
    ? Number((reviews.reduce((sum, review) => sum + Number(review.rating || 0), 0) / totalReviews).toFixed(1))
    : 0;

  return {
    averageRating,
    totalReviews,
    reviews: reviews
      .slice()
      .sort((first, second) => new Date(second.date || 0).getTime() - new Date(first.date || 0).getTime())
  };
}

function getUserByUsername(store, username) {
  return (store.users || []).find((user) => user.username === username);
}

function registerLiveClient(username, res) {
  if (!liveClients.has(username)) {
    liveClients.set(username, new Set());
  }
  liveClients.get(username).add(res);
}

function removeLiveClient(username, res) {
  const clients = liveClients.get(username);
  if (!clients) {
    return;
  }
  clients.delete(res);
  if (!clients.size) {
    liveClients.delete(username);
  }
}

function emitLiveEvent(username, eventName, payload) {
  const clients = liveClients.get(username);
  if (!clients?.size) {
    return;
  }

  clients.forEach((client) => {
    try {
      client.send(eventName, payload);
    } catch (error) {
      client.close();
    }
  });
}

function requestMessageReplayForLiveClients() {
  for (const username of liveClients.keys()) {
    emitLiveEvent(username, "replay_required", { version: 1 });
  }
}

const BLOCK_FILTERED_NOTIFICATION_TYPES = new Set(["message", "request", "offer", "follow", "content", "demand"]);

async function emitAuthorizedNotifications(notificationRecords = []) {
  const notifications = (Array.isArray(notificationRecords) ? notificationRecords : [notificationRecords])
    .map((notification) => normalizeNotificationRecord(notification || {}))
    .filter((notification) => notification.userId);
  const socialActors = Array.from(new Set(notifications
    .filter((notification) => notification.actorUsername
      && notification.actorUsername !== notification.userId
      && BLOCK_FILTERED_NOTIFICATION_TYPES.has(notification.type))
    .map((notification) => notification.actorUsername)));
  const blockedByActor = new Map();
  if (socialActors.length && postgresStore?.readUserBlockRelationships) {
    await Promise.all(socialActors.map(async (actorUsername) => {
      try {
        blockedByActor.set(actorUsername, new Set(await postgresStore.readUserBlockRelationships(actorUsername)));
      } catch (error) {
        safeConsole("warn", "Notification authorization check failed", error?.message || error);
        blockedByActor.set(actorUsername, null);
      }
    }));
  }
  let emitted = 0;
  notifications.forEach((notification) => {
    const blockedRecipients = blockedByActor.get(notification.actorUsername);
    if (blockedRecipients === null || blockedRecipients?.has(notification.userId)) return;
    emitLiveEvent(notification.userId, "notification", { notification });
    emitted += 1;
  });
  return emitted;
}

async function emitAuthorizedNotification(notificationRecord) {
  return (await emitAuthorizedNotifications([notificationRecord])) === 1;
}

async function deliverPostgresMessageEvent(event) {
  if(event?.type==='crypto_device_security_changed'){
    if(typeof event.owner!=='string'||!/^[A-Za-z0-9._:-]{1,40}$/.test(event.owner)
      ||typeof event.notificationId!=='string'||!/^crypto-notice-[a-f0-9]{64}$/.test(event.notificationId))return;
    const records=await postgresStore.readUserNotifications(event.owner,{id:event.notificationId});
    const notification=records.find(n=>n.id===event.notificationId&&n.userId===event.owner);
    if(notification)await emitAuthorizedNotification(normalizeNotificationRecord(notification));
    return;
  }
  if (event?.type === "message_state_changed") {
    for (const owner of getMessageStateEventOwners(event)) {
      emitLiveEvent(owner, "message_state_changed", { version: 1 });
    }
    return;
  }
  const message = normalizeMessageRecord(event?.message || {});
  const notification = event?.notification ? normalizeNotificationRecord(event.notification) : null;
  if (!message.id || !message.senderId || !message.receiverId) return;
  emitLiveEvent(message.senderId, "message", { message });
  emitLiveEvent(message.receiverId, "message", { message });
  if (notification?.userId) await emitAuthorizedNotification(notification);
  if (event.sharePhoneWith) {
    emitLiveEvent(message.senderId, "users", { reason: "contact_share", username: message.senderId });
    emitLiveEvent(message.receiverId, "users", { reason: "contact_share", username: message.senderId });
  }
}
function ensureMarketplaceUser(store, session, res, options = {}) {
  if (!session) {
    sendJson(res, 401, { error: "Session imeisha au si sahihi." });
    return null;
  }

  const user = getUserByUsername(store, session.username);
  if (!user) {
    sendJson(res, 401, { error: "Session user hakupatikana." });
    return null;
  }

  if (!options.allowRestricted && isRestrictedUserStatus(user.status)) {
    sendJson(res, 403, { error: getUserRestrictionMessage(user.status) });
    return null;
  }

  if (!options.allowStaff && isStaffRole(user.role)) {
    sendJson(res, 403, { error: "Staff accounts hutumia admin access route na admin actions pekee." });
    return null;
  }

  return user;
}

function hasDeliveredOrder(store, productId) {
  return (store.orders || []).some((order) => order.productId === productId && order.status === "delivered");
}

function canBuyerCancelOrder(order, session) {
  const isBuyer = order.buyerUsername === session.username;
  if (!isBuyer || order.status !== "placed" || order.paymentStatus !== "pending") {
    return false;
  }

  return Date.now() - new Date(order.createdAt || 0).getTime() >= BUYER_CANCEL_WINDOW_MS;
}

function canUpdateOrderStatus(order, session, nextStatus) {
  const isBuyer = order.buyerUsername === session.username;
  const isSeller = order.sellerUsername === session.username;
  const pendingVerification = order.status === "placed"
    && order.paymentStatus === "pending"
    && (order.paymentIntentStatus || "submitted") === "submitted";

  if (nextStatus === "paid") {
    return isSeller && pendingVerification;
  }

  if (nextStatus === "confirmed") {
    return isSeller && order.status === "paid" && order.paymentStatus === "paid";
  }

  if (nextStatus === "processing") {
    return isSeller && order.status === "confirmed" && order.paymentStatus === "paid";
  }

  if (nextStatus === "shipped") {
    return isSeller && order.status === "processing" && order.paymentStatus === "paid";
  }

  if (nextStatus === "delivered") {
    return isBuyer && order.status === "shipped" && order.paymentStatus === "paid";
  }

  if (nextStatus === "disputed") {
    const deadline = new Date(order.disputeWindowEndsAt || order.deliveryConfirmBy || 0).getTime();
    return isBuyer && ["shipped", "delivered"].includes(order.status)
      && order.paymentStatus === "paid" && Number.isFinite(deadline) && Date.now() <= deadline;
  }

  if (nextStatus === "cancelled") {
    return canBuyerCancelOrder(order, session) || (isSeller && pendingVerification);
  }

  return false;
}

function updateOrderAndPaymentFromPaymentResult(store, orderId, paymentStatus, context = {}) {
  const existingOrder = getOrderById(store, orderId);
  const existingPayment = getPaymentByOrderId(store, orderId);

  if (!existingOrder || !existingPayment) {
    return store;
  }

  const normalizedPaymentStatus = isValidPaymentStatus(paymentStatus) ? paymentStatus : "pending";
  const requiresReconciliation = normalizedPaymentStatus === "paid"
    && (existingOrder.status === "cancelled" || ["failed", "cancelled"].includes(existingPayment.paymentStatus));
  if (requiresReconciliation) {
    const now = new Date().toISOString();
    return {
      ...store,
      orders: (store.orders || []).map((order) => order.id === orderId
        ? normalizeOrderRecord({ ...order, paymentIntentStatus: "reconciliation_required", updatedAt: now })
        : normalizeOrderRecord(order)),
      payments: (store.payments || []).map((payment) => payment.orderId === orderId
        ? normalizePaymentRecord({ ...payment, rawGatewayResponse: context.rawGatewayResponse || payment.rawGatewayResponse, updatedAt: now })
        : normalizePaymentRecord(payment))
    };
  }
  let nextOrderStatus = existingOrder.status;
  if (normalizedPaymentStatus === "paid") {
    nextOrderStatus = "paid";
  } else if (normalizedPaymentStatus === "failed" || normalizedPaymentStatus === "cancelled") {
    nextOrderStatus = "cancelled";
  }

  const now = new Date().toISOString();
  const updatedPayment = normalizePaymentRecord({
    ...existingPayment,
    paymentStatus: normalizedPaymentStatus,
    rawGatewayResponse: context.rawGatewayResponse || existingPayment.rawGatewayResponse,
    updatedAt: now
  });
  const updatedOrder = normalizeOrderRecord({
    ...existingOrder,
    status: nextOrderStatus,
    paymentStatus: normalizedPaymentStatus,
    paymentConfirmedAt: normalizedPaymentStatus === "paid" ? now : existingOrder.paymentConfirmedAt,
    paymentConfirmedBy: normalizedPaymentStatus === "paid" ? "system" : existingOrder.paymentConfirmedBy
  });
  const nextOrders = (store.orders || []).map((order) => order.id === orderId ? updatedOrder : normalizeOrderRecord(order));
  const nextAvailability = deriveProductAvailabilityFromOrders(nextOrders, existingOrder.productId);

  return {
    ...store,
    orders: nextOrders,
    payments: (store.payments || []).map((payment) => payment.orderId === orderId ? updatedPayment : normalizePaymentRecord(payment)),
    products: (store.products || []).map((product) =>
      product.id === existingOrder.productId
        ? { ...product, availability: nextAvailability, updatedAt: now }
        : product
    )
  };
}

function validateClientEventPayload(payload) {
  const allowedLevels = ["info", "warn", "error"];
  const allowedAlertSeverities = ["low", "medium", "high", "critical"];
  if (!payload || !allowedLevels.includes(payload.level)) {
    return "Client event level si sahihi.";
  }
  if (!isNonEmptyString(payload.event, 3, 80)) {
    return "Client event si sahihi.";
  }
  if (payload.message && !isNonEmptyString(payload.message, 3, 300)) {
    return "Client event message si sahihi.";
  }
  if (payload.category && !isNonEmptyString(payload.category, 2, 40)) {
    return "Client event category si sahihi.";
  }
  if (payload.alertSeverity && !allowedAlertSeverities.includes(String(payload.alertSeverity))) {
    return "Client event alert severity si sahihi.";
  }
  if (payload.fingerprint && !isNonEmptyString(payload.fingerprint, 3, 120)) {
    return "Client event fingerprint si sahihi.";
  }
  if (payload.context && (typeof payload.context !== "object" || Array.isArray(payload.context))) {
    return "Client event context si sahihi.";
  }
  return "";
}

function normalizeClientEventName(value = "") {
  return sanitizePlainText(value, 80).toLowerCase().replace(/[^a-z0-9_:-]+/g, "_");
}

function pruneRecentClientEventDedupeKeys(now = Date.now()) {
  for (const [key, timestamp] of recentClientEventDedupeKeys.entries()) {
    if (now - timestamp > CLIENT_EVENT_DEDUPE_TTL_MS) {
      recentClientEventDedupeKeys.delete(key);
    }
  }
  while (recentClientEventDedupeKeys.size > CLIENT_EVENT_DEDUPE_MAX_KEYS) {
    const oldestKey = recentClientEventDedupeKeys.keys().next().value;
    if (!oldestKey) {
      break;
    }
    recentClientEventDedupeKeys.delete(oldestKey);
  }
}

function getClientEventDedupeIdentity(req, session) {
  if (session?.username) {
    return `user:${session.username}`;
  }
  return `ip:${getClientIp(req)}`;
}

function buildClientEventDedupeKey(payload = {}, req, session) {
  const context = payload?.context && typeof payload.context === "object" && !Array.isArray(payload.context)
    ? payload.context
    : {};
  const event = normalizeClientEventName(payload.event);
  const productId = sanitizePlainText(context.productId || context.product_id || payload.productId || "", 100);
  const route = sanitizePlainText(context.route || context.surface || context.view || "", 80);
  const fingerprint = sanitizePlainText(payload.fingerprint || context.fingerprint || "", 120);
  const identity = getClientEventDedupeIdentity(req, session);
  const source = JSON.stringify({
    identity,
    event,
    productId,
    route,
    fingerprint
  });
  return crypto.createHash("sha256").update(source).digest("hex");
}

function isLikelyAutomationUserAgent(req) {
  const userAgent = String(req.headers["user-agent"] || "");
  return CLIENT_EVENT_BOT_DROP_ENABLED && AUTOMATION_USER_AGENT_PATTERN.test(userAgent);
}

function evaluateClientEventIngestion(payload = {}, req, session) {
  const eventName = normalizeClientEventName(payload.event);
  const now = Date.now();
  pruneRecentClientEventDedupeKeys(now);
  if (isLikelyAutomationUserAgent(req) && !session?.username) {
    return {
      accepted: false,
      reason: "automation_user_agent",
      eventName
    };
  }
  const dedupeKey = buildClientEventDedupeKey(payload, req, session);
  const previous = recentClientEventDedupeKeys.get(dedupeKey);
  if (previous && now - previous <= CLIENT_EVENT_DEDUPE_TTL_MS) {
    return {
      accepted: false,
      reason: "duplicate_event",
      eventName,
      dedupeKey
    };
  }
  recentClientEventDedupeKeys.set(dedupeKey, now);
  return {
    accepted: true,
    reason: "accepted",
    eventName,
    dedupeKey
  };
}

async function handleMessageSend(req, res, { store, clientIp, url, transportContext = null, transportPayload = null }) {
  const token = transportContext?.token || readAuthToken(req);
  const session = transportContext || findSession(store, token);
  const sender = ensureMarketplaceUser(store, session, res);
  if (!sender) {
    return;
  }

  const payload = transportPayload || await collectBody(req);
  try { requireLegacyPayload(payload); }
  catch (error) {
    sendJson(res, error.status, { code: error.code });
    return;
  }
  let clientMessageId;
  try {
    clientMessageId = readMessageIdempotencyKey(req.headers, payload);
  } catch (error) {
    sendJson(res, 400, { error: error.message, code: "invalid_message_idempotency_key" });
    return;
  }
  if (clientMessageId && !postgresStore?.createMessageWithNotification) {
    sendJson(res, 503, { error: "Durable message retries require PostgreSQL.", code: "message_idempotency_unavailable" });
    return;
  }
  const normalizedPayload = normalizeMessageRecord({
    ...payload,
    senderId: sender.username,
    conversationSequence: null
  });
  const requestHash = clientMessageId ? messageRequestHash(normalizedPayload) : "";
  const validationError = validateMessagePayload(normalizedPayload);
  if (validationError) {
    sendJson(res, 400, { error: validationError });
    return;
  }

  if (normalizedPayload.receiverId === sender.username) {
    sendJson(res, 400, { error: "Huwezi kujitumia ujumbe mwenyewe." });
    return;
  }

  const receiver = getUserByUsername(store, normalizedPayload.receiverId);
  if (!receiver) {
    sendJson(res, 404, { error: "User wa kuongea naye hajapatikana." });
    return;
  }
  if (isRestrictedUserStatus(receiver.status)) {
    sendJson(res, 403, { error: "Akaunti hiyo haiwezi kupokea chat kwa sasa." });
    return;
  }
  if (postgresStore?.hasUserBlockBetween
    && await postgresStore.hasUserBlockBetween(sender.username, receiver.username)) {
    sendJson(res, 403, { error: "Mazungumzo haya yamezuiwa.", code: "conversation_blocked" });
    return;
  }

  if (normalizedPayload.messageType === "contact_share") {
    const isPersonToPersonShare = canCreateMarketplaceSupply(sender.role)
      && canCreateMarketplaceSupply(receiver.role);
    if (!isPersonToPersonShare) {
      sendJson(res, 403, { error: "Phone sharing inaruhusiwa kati ya accounts za kawaida tu." });
      return;
    }
    if (!hasPersonCommerceRelationship(store, sender.username, receiver.username)) {
      sendJson(res, 403, { error: "Shiriki namba baada ya kuanza mazungumzo au order na mtu huyu." });
      return;
    }
    normalizedPayload.message = normalizedPayload.message || "Nimekushirikisha namba yangu kwa mawasiliano ya moja kwa moja.";
  }

  if (normalizedPayload.productId) {
    const relatedProduct = getProductById(store, normalizedPayload.productId);
    if (!relatedProduct) {
      sendJson(res, 404, { error: "Bidhaa ya chat haijapatikana." });
      return;
    }
    normalizedPayload.productName = normalizedPayload.productName || relatedProduct.name;
    if (normalizedPayload.receiverId !== relatedProduct.uploadedBy && sender.username !== relatedProduct.uploadedBy) {
      sendJson(res, 403, { error: "Chat hii haihusiani na seller wa bidhaa hiyo." });
      return;
    }
  }

  const recentDuplicateMessage = ((store.messages || []).map(normalizeMessageRecord)).find((item) =>
    item.senderId === sender.username
    && item.receiverId === normalizedPayload.receiverId
    && item.productId === normalizedPayload.productId
    && item.message === normalizedPayload.message
    && (Date.now() - new Date(item.createdAt || item.timestamp || 0).getTime()) < 30 * 1000
  );
  if (recentDuplicateMessage && !clientMessageId) {
    sendJson(res, 429, { error: "Ujumbe huo huo umetumwa hivi karibuni. Subiri kidogo kabla ya kurudia." });
    return;
  }
  const recentBurstCount = ((store.messages || []).map(normalizeMessageRecord)).filter((item) =>
    item.senderId === sender.username
    && item.receiverId === normalizedPayload.receiverId
    && (Date.now() - new Date(item.createdAt || item.timestamp || 0).getTime()) < 60 * 1000
  ).length;
  if (recentBurstCount >= 5 && !clientMessageId) {
    sendJson(res, 429, { error: "Ujumbe mwingi sana umetumwa kwa muda mfupi. Subiri kidogo ujaribu tena." });
    return;
  }

  const now = new Date().toISOString();
  const nextMessage = normalizeMessageRecord({
    ...normalizedPayload,
    createdAt: now,
    updatedAt: now,
    timestamp: now,
    deliveredAt: "",
    isDelivered: false,
    isRead: false,
    readAt: ""
  });
  const notificationType = nextMessage.messageType === "product_inquiry" ? "request" : "message";
  const requestSummary = nextMessage.productItems.length > 1
    ? `${nextMessage.productItems.length} bidhaa`
    : sanitizePlainText(nextMessage.productName || "bidhaa", 80);
  const messageSnippet = sanitizePlainText(nextMessage.message, 140);
  const senderDisplayName = sanitizePlainText(sender.fullName || sender.username, 80) || sender.username;
  const notification = normalizeNotificationRecord({
    userId: normalizedPayload.receiverId,
    actorUsername: sender.username,
    type: notificationType,
    messageId: nextMessage.id,
    conversationId: nextMessage.conversationId,
    title: nextMessage.messageType === "contact_share"
      ? `${senderDisplayName} ameshare namba yake`
      : notificationType === "request"
        ? `${senderDisplayName} ameomba maelezo kuhusu ${requestSummary}`
        : `${senderDisplayName} ame reply kuhusu ${sanitizePlainText(nextMessage.productName || "bidhaa yako", 80)}`,
    body: nextMessage.messageType === "contact_share"
      ? "Sasa unaweza kumuona na kuwasiliana naye moja kwa moja ukiihitaji."
      : notificationType === "request"
        ? (messageSnippet || "Fungua mazungumzo uone bidhaa alizochagua na maelezo yake.")
        : (messageSnippet || "Fungua mazungumzo uone ujumbe mpya."),
    variant: notificationType === "request" ? "success" : "info",
    isRead: false,
    createdAt: now
  });

  const messages = [...((store.messages || []).map(normalizeMessageRecord)), nextMessage];
  const notifications = [notification, ...((store.notifications || []).map(normalizeNotificationRecord))];
  let users = (store.users || []).map(normalizeUserRecord);
  if (nextMessage.messageType === "contact_share") {
    users = users.map((user) => {
      if (user.username !== sender.username) {
        return user;
      }
      return normalizeUserRecord({
        ...user,
        sharedPhoneViewerIds: [...getSharedPhoneViewerIds(user), receiver.username],
        updatedAt: now
      });
    });
  }
  store = { ...store, users, messages, notifications };
  if (postgresStore?.createMessageWithNotification) {
    const messageResult = await postgresStore.createMessageWithNotification(
      nextMessage,
      notification,
      {
        clientMessageId,
        requestHash,
        authorization: { token, owner: sender.username, deviceId: session.sessionId,
          requireRegisteredDevice: Boolean(transportContext) },
        sharePhoneWith: nextMessage.messageType === "contact_share" ? receiver.username : ""
      }
    );
    if (messageResult.replayed) {
      sendJson(res, 200, normalizeMessageRecord(messageResult.message));
      return;
    }
    if (!messageResult.created) {
      if (messageResult.code === "conversation_encryption_required") {
        sendJson(res, 409, { code: "conversation_encryption_required" });
        return;
      }
      if (messageResult.code === "message_unauthorized") {
        sendJson(res, 401, { code: "message_unauthorized" });
        return;
      }
      if (["message_idempotency_conflict", "message_retry_deleted"].includes(messageResult.code)) {
        sendJson(res, messageResult.code === "message_retry_deleted" ? 410 : 409, {
          error: "The message retry cannot be applied.", code: messageResult.code
        });
        return;
      }
      if (messageResult.code === "message_blocked") {
        sendJson(res, 403, { error: "Mazungumzo haya yamezuiwa.", code: "conversation_blocked" });
        return;
      }
      const isDuplicate = messageResult.code === "duplicate_message";
      sendJson(res, 429, {
        error: isDuplicate
          ? "Ujumbe huo huo umetumwa hivi karibuni. Subiri kidogo kabla ya kurudia."
          : "Ujumbe mwingi sana umetumwa kwa muda mfupi. Subiri kidogo ujaribu tena.",
        code: messageResult.code
      });
      return;
    }
    nextMessage.conversationSequence = messageResult.conversationSequence;
  } else {
    await writeStore(store);
  }
  await appendAuditLog({
    time: now,
    ip: clientIp,
    method: req.method,
    path: url.pathname,
    event: "message_sent",
    username: sender.username,
    receiverId: normalizedPayload.receiverId,
    productId: normalizedPayload.productId || ""
  });
  dispatchBusinessIntelligenceEvent({
    event: "conversation_signal",
    req,
    session,
    productId: normalizedPayload.productId,
    sellerId: normalizedPayload.receiverId,
    context: { messageId: nextMessage.id, messageType: nextMessage.messageType }
  });
  if (normalizedPayload.productId) {
    scheduleCommerceOutcomeAttribution({
      session,
      productId: normalizedPayload.productId,
      outcomeType: "messaged",
      messageId: nextMessage.id,
      metadata: { source: "product_message" }
    });
  }
  if (!postgresStore) {
    emitLiveEvent(sender.username, "message", { message: nextMessage });
    emitLiveEvent(normalizedPayload.receiverId, "message", { message: nextMessage });
    await emitAuthorizedNotification(notification);
    if (nextMessage.messageType === "contact_share") {
      emitLiveEvent(sender.username, "users", { reason: "contact_share", username: sender.username });
      emitLiveEvent(normalizedPayload.receiverId, "users", { reason: "contact_share", username: sender.username });
    }
  }
  sendJson(res, 200, nextMessage);
  return;
}

function collectBody(req, options = {}) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let totalBytes = 0;
    let settled = false;
    const cleanup = () => {
      req.removeListener("data", handleData);
      req.removeListener("end", handleEnd);
      req.removeListener("error", handleError);
    };
    const fail = (error) => {
      if (settled) {
        return;
      }
      settled = true;
      cleanup();
      try {
        req.pause?.();
      } catch (pauseError) {
        // Ignore pause failures while aborting oversized bodies.
      }
      try {
        req.resume?.();
      } catch (resumeError) {
        // Ignore resume failures while draining the socket safely.
      }
      reject(error);
    };
    const handleData = (chunk) => {
      if (settled) {
        return;
      }
      totalBytes += chunk.length;
      if (totalBytes > Math.min(options.maxBytes || MAX_REQUEST_BODY_BYTES, MAX_REQUEST_BODY_BYTES)) {
        const error = new Error("PAYLOAD_TOO_LARGE");
        error.code = "PAYLOAD_TOO_LARGE";
        error.status = 413;
        error.totalBytes = totalBytes;
        fail(error);
        return;
      }
      chunks.push(chunk);
    };
    const handleEnd = () => {
      if (settled) {
        return;
      }
      const raw = chunks.length ? Buffer.concat(chunks).toString("utf8") : "";
      try {
        const parsedBody = raw ? JSON.parse(raw) : null;
        settled = true;
        cleanup();
        resolve(options.includeRaw ? { payload: parsedBody, raw } : parsedBody);
      } catch (error) {
        error.code = "INVALID_JSON";
        error.status = 400;
        fail(error);
      }
    };
    const handleError = (error) => {
      fail(error);
    };
    req.on("data", handleData);
    req.on("end", handleEnd);
    req.on("error", handleError);
  });
}

function isJsonContentType(contentType) {
  const mediaType = String(contentType || "").split(";")[0].trim().toLowerCase();
  return mediaType === "application/json" || mediaType.endsWith("+json");
}

function requiresJsonRequestBody(req, pathname) {
  const method = String(req.method || "GET").toUpperCase();
  if (!pathname.startsWith("/api/")) {
    return false;
  }
  if (!["POST", "PUT", "PATCH"].includes(method)) {
    return false;
  }
  if (isBodylessApiActionPath(method, pathname)) {
    return false;
  }
  return true;
}

function isBodylessApiActionPath(method, pathname) {
  if (method === "POST" && pathname === "/api/auth/logout") {
    return true;
  }
  if (method === "POST" && getProductActionMatch(pathname)) {
    return true;
  }
  if (method === "PATCH" && /^\/api\/admin\/promotions\/[^/]+\/disable$/.test(pathname)) {
    return true;
  }
  if (method === "PATCH" && /^\/api\/notifications\/[^/]+\/read$/.test(pathname)) {
    return true;
  }
  return false;
}

function validateJsonRequestContentType(req, pathname) {
  if(req.method==='PUT' && /^\/api\/conversations\/encrypted\/media\/[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(pathname)
    && req.headers['content-type']==='application/octet-stream')return {ok:true};
  if (!requiresJsonRequestBody(req, pathname)) {
    return { ok: true };
  }
  if (isJsonContentType(req.headers["content-type"])) {
    return { ok: true };
  }
  return {
    ok: false,
    reason: "unsupported_media_type"
  };
}

function getClientIp(req) {
  if (TRUST_PROXY_HEADERS) {
    const forwarded = req.headers["x-forwarded-for"];
    if (typeof forwarded === "string" && forwarded.trim()) {
      const forwardedIp = normalizeClientIp(forwarded.split(",")[0].trim());
      if (forwardedIp) {
        return forwardedIp;
      }
    }
  }
  return normalizeClientIp(req.socket.remoteAddress || "") || "unknown";
}

function getRateLimitIdentity(req, store) {
  const token = readAuthToken(req);
  if (token) {
    const session = findSession(store, token);
    if (session?.username) {
      return `user:${session.username}`;
    }
  }
  return `ip:${getClientIp(req)}`;
}

function getRateLimitRule(pathname, method = "GET") {
  const normalizedMethod = String(method || "GET").toUpperCase();
  if (pathname.startsWith('/api/growth/shares/') || pathname.startsWith('/api/growth/internal/') || pathname.startsWith('/api/admin/growth/')) {
    return { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS, key: '/api/growth/read' };
  }
  if (pathname.startsWith('/api/growth/invites/') || pathname.startsWith('/api/growth/referrals/')) {
    return {limit: 120,windowMs:RATE_LIMIT_WINDOW_MS,key:'/api/growth/invite-preview'};
  }
  if (pathname === '/api/growth/room-events' || pathname === '/api/growth/invite-preferences') {
    return {limit:120,windowMs:RATE_LIMIT_WINDOW_MS,key:'/api/growth/invite-actions'};
  }
  if (normalizedMethod === "POST" && /^\/api\/orders\/[^/]+\/payment-reference$/.test(pathname)) {
    return { ...RATE_LIMIT_RULES["/api/orders"], key: "/api/orders/payment-reference" };
  }
  if (normalizedMethod === "GET" && READ_RATE_LIMIT_RULES[pathname]) {
    return {
      ...READ_RATE_LIMIT_RULES[pathname],
      key: pathname
    };
  }
  if (RATE_LIMIT_RULES[pathname]) {
    return {
      ...RATE_LIMIT_RULES[pathname],
      key: pathname
    };
  }
  if (normalizedMethod === "GET" && pathname.startsWith("/api/products/")) {
    return {
      ...READ_RATE_LIMIT_RULES["/api/products"],
      key: "/api/products"
    };
  }
  if (pathname.startsWith("/api/products/")) {
    return {
      ...RATE_LIMIT_RULES["/api/products"],
      key: "/api/products"
    };
  }
  if (/^\/api\/opportunities\/[^/]+\/decision$/.test(pathname)) {
    return {
      ...RATE_LIMIT_RULES["/api/opportunities"],
      key: "/api/opportunities/:id/decision"
    };
  }
  if (/^\/api\/admin\/users\/[^/]+\/moderation$/.test(pathname)) {
    return {
      limit: 18,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/admin/users/:username/moderation"
    };
  }
  if (/^\/api\/admin\/products\/[^/]+\/moderate$/.test(pathname)) {
    return {
      limit: 24,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/admin/products/:id/moderate"
    };
  }
  if (/^\/api\/admin\/reports\/[^/]+$/.test(pathname)) {
    return {
      limit: 20,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/admin/reports/:id"
    };
  }
  if (/^\/api\/admin\/promotions\/[^/]+\/disable$/.test(pathname)) {
    return {
      limit: 12,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/admin/promotions/:id/disable"
    };
  }
  if (/^\/api\/admin\/promotions\/[^/]+\/review$/.test(pathname)) {
    return {
      limit: 16,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/admin/promotions/:id/review"
    };
  }
  if (/^\/api\/media\/videos\/[^/]+\/playback-token$/.test(pathname) && normalizedMethod === "POST") {
    return {
      limit: 120,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/media/videos/:providerId/playback-token"
    };
  }
  if (pathname.startsWith("/api/media/legacy-public/")) {
    return { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS, key: "/api/media/legacy-public" };
  }
  if (normalizedMethod === "GET" && /^\/api\/media\/videos\/[^/]+\/captions(?:\/[^/]+[.]vtt)?$/.test(pathname)) {
    return {
      limit: 240,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/media/videos/:providerId/captions"
    };
  }
  if (normalizedMethod === 'GET' && pathname === '/api/social/people') return {limit:60,windowMs:RATE_LIMIT_WINDOW_MS,key:'/api/social/people'};
  if (normalizedMethod === "GET" && (pathname === "/api/social/follows" || pathname === "/api/social/blocks" || pathname === "/api/social/suggestions" || /^\/api\/social\/users\/[^/]+(?:\/collections)?$/.test(pathname))) {
    return { limit: 120, windowMs: RATE_LIMIT_WINDOW_MS, key: "/api/social/read" };
  }
  if (/^\/api\/social\/(?:follows|blocks)\/[^/]+$/.test(pathname) || pathname === "/api/social/follows/import") {
    return { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS, key: "/api/social/write" };
  }
  if (/^\/api\/social\/content\/(?:product|reel|review)\/[^/]+\/visibility$/.test(pathname)) {
    return { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS, key: "/api/social/content/visibility" };
  }
  if (pathname === "/api/social/collections" || /^\/api\/social\/collections\/[^/]+(?:\/items\/[^/]+)?$/.test(pathname)) {
    return { limit: 30, windowMs: RATE_LIMIT_WINDOW_MS, key: "/api/social/collections/write" };
  }
  if (/^\/api\/notifications\/[^/]+\/read$/.test(pathname)) {
    return {
      limit: 40,
      windowMs: RATE_LIMIT_WINDOW_MS,
      key: "/api/notifications/:id/read"
    };
  }
  return null;
}

function pruneRateLimitStore(now = Date.now()) {
  if (rateLimitStore.size <= RATE_LIMIT_MAX_BUCKETS) {
    return;
  }
  for (const [key, timestamps] of rateLimitStore.entries()) {
    const fresh = (Array.isArray(timestamps) ? timestamps : []).filter((timestamp) => now - timestamp < RATE_LIMIT_WINDOW_MS);
    if (fresh.length) {
      rateLimitStore.set(key, fresh);
    } else {
      rateLimitStore.delete(key);
    }
  }
  while (rateLimitStore.size > RATE_LIMIT_MAX_BUCKETS) {
    const oldestKey = rateLimitStore.keys().next().value;
    if (!oldestKey) {
      break;
    }
    rateLimitStore.delete(oldestKey);
  }
}

function evaluateMemoryRateLimit(key, rule, now = Date.now()) {
  const existing = rateLimitStore.get(key) || [];
  const fresh = existing.filter((timestamp) => now - timestamp < rule.windowMs);
  fresh.push(now);
  rateLimitStore.set(key, fresh);
  pruneRateLimitStore(now);
  const limited = fresh.length > rule.limit;
  const retryAfterMs = limited ? Math.max(1000, rule.windowMs - (now - fresh[0])) : 0;
  return {
    limited,
    limit: rule.limit,
    remaining: Math.max(0, rule.limit - fresh.length),
    retryAfterSeconds: retryAfterMs ? Math.ceil(retryAfterMs / 1000) : 0,
    storage: "memory"
  };
}

async function evaluateRateLimit(req, store) {
  if (process.env.WINGA_DISABLE_RATE_LIMIT === "1") {
    return { limited: false };
  }
  const rule = getRateLimitRule(new URL(req.url, `http://${req.headers.host}`).pathname, req.method);
  if (!rule) {
    return { limited: false };
  }

  const identity = getRateLimitIdentity(req, store);
  const key = `${identity}:${req.method}:${rule.key}`;
  const now = Date.now();
  if (postgresStore?.recordApiRateLimitHit) {
    try {
      const durable = await postgresStore.recordApiRateLimitHit(hashSessionContextValue(key), {
        limit: rule.limit,
        windowMs: rule.windowMs,
        scope: rule.key,
        now
      });
      return {
        limited: Boolean(durable.limited),
        limit: Number(durable.limit || rule.limit),
        remaining: Math.max(0, Number(durable.remaining || 0)),
        retryAfterSeconds: Math.max(0, Number(durable.retryAfterSeconds || 0)),
        resetAt: durable.resetAt || "",
        storage: "postgres"
      };
    } catch (error) {
      console.warn("[WINGA] Durable API rate limiter failed; using local fallback.", {
        route: rule.key,
        error: String(error?.message || error || "unknown").slice(0, 160)
      });
    }
  }
  return evaluateMemoryRateLimit(key, rule, now);
}

function getSuspiciousLoginKey(req, identifier = "", scope = "public") {
  const safeIdentifier = normalizeIdentifier(identifier || "unknown", 120) || "unknown";
  return hashSessionContextValue(`${scope}:${getClientIp(req)}:${safeIdentifier}`);
}

function pruneSuspiciousLoginStore(now = Date.now()) {
  for (const [key, attempts] of suspiciousLoginStore.entries()) {
    const fresh = (Array.isArray(attempts) ? attempts : []).filter((timestamp) => now - timestamp < SUSPICIOUS_LOGIN_WINDOW_MS);
    if (fresh.length) {
      suspiciousLoginStore.set(key, fresh);
    } else {
      suspiciousLoginStore.delete(key);
    }
  }
  while (suspiciousLoginStore.size > RATE_LIMIT_MAX_BUCKETS) {
    const oldestKey = suspiciousLoginStore.keys().next().value;
    if (!oldestKey) break;
    suspiciousLoginStore.delete(oldestKey);
  }
}

async function getSuspiciousLoginStatus(req, identifier = "", scope = "public") {
  const now = Date.now();
  const key = getSuspiciousLoginKey(req, identifier, scope);
  let attempts = [];
  if (postgresStore?.readSuspiciousLoginAttempts) {
    attempts = (await postgresStore.readSuspiciousLoginAttempts(key, { windowMs: SUSPICIOUS_LOGIN_WINDOW_MS }))
      .map((timestamp) => new Date(timestamp).getTime())
      .filter((timestamp) => Number.isFinite(timestamp) && now - timestamp < SUSPICIOUS_LOGIN_WINDOW_MS);
  } else {
    pruneSuspiciousLoginStore(now);
    attempts = (suspiciousLoginStore.get(key) || []).filter((timestamp) => now - timestamp < SUSPICIOUS_LOGIN_WINDOW_MS);
  }
  const blocked = attempts.length >= SUSPICIOUS_LOGIN_MAX_FAILURES;
  return {
    blocked,
    key,
    attempts: attempts.length,
    retryAfterSeconds: blocked ? Math.max(1, Math.ceil((SUSPICIOUS_LOGIN_WINDOW_MS - (now - attempts[0])) / 1000)) : 0
  };
}

async function recordSuspiciousLoginFailure(req, identifier = "", scope = "public") {
  const now = Date.now();
  const key = getSuspiciousLoginKey(req, identifier, scope);
  if (postgresStore?.recordSuspiciousLoginAttempt) {
    const result = await postgresStore.recordSuspiciousLoginAttempt(key, {
      scope,
      windowMs: SUSPICIOUS_LOGIN_WINDOW_MS
    });
    return Number(result?.attempts || 0);
  }
  const attempts = (suspiciousLoginStore.get(key) || []).filter((timestamp) => now - timestamp < SUSPICIOUS_LOGIN_WINDOW_MS);
  attempts.push(now);
  suspiciousLoginStore.set(key, attempts);
  pruneSuspiciousLoginStore(now);
  return attempts.length;
}

async function clearSuspiciousLoginFailures(req, identifier = "", scope = "public") {
  const key = getSuspiciousLoginKey(req, identifier, scope);
  if (postgresStore?.clearSuspiciousLoginAttempts) {
    await postgresStore.clearSuspiciousLoginAttempts(key);
    return;
  }
  suspiciousLoginStore.delete(key);
}

const server = http.createServer(async (req, res) => {
  res.__wingaReq = req;
  const requestMeta = {
    requestId: createRequestId(),
    route: "",
    method: req.method || "GET",
    startedAt: Date.now(),
    cfRay: String(req.headers["cf-ray"] || "").trim(),
    statusCode: 200
  };
  res.__wingaMeta = requestMeta;
  if (req.method === "OPTIONS") {
    res.writeHead(204, buildSecurityHeaders(204, {}, req));
    res.end();
    return;
  }

  const url = new URL(req.url, `http://${req.headers.host}`);
  requestMeta.route = url.pathname;

  if (req.method === "GET" && url.pathname === "/health") {
    const ready = serverLifecycle.phase === "ready";
    requestMeta.statusCode = ready ? 200 : 503;
    logRouteSummary(requestMeta, { lightweight: true, readiness: serverLifecycle.phase });
    sendJson(res, requestMeta.statusCode, {
      ok: ready,
      readiness: ready ? "ready" : "unavailable",
      phase: serverLifecycle.phase,
      time: new Date().toISOString(),
      environment: NODE_ENV
    }, {
      "Cache-Control": "no-store",
      ...require("./deployment-identity").releaseHeaders()
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/health") {
    const ready = serverLifecycle.phase === "ready";
    requestMeta.statusCode = ready ? 200 : 503;
    logRouteSummary(requestMeta, {
      lightweight: true,
      readiness: serverLifecycle.phase,
      storageMode: runtimeConfiguration.storageMode
    });
    sendJson(res, requestMeta.statusCode, {
      ok: ready,
      readiness: ready ? "ready" : "unavailable",
      phase: serverLifecycle.phase,
      time: new Date().toISOString(),
      environment: NODE_ENV,
      storageMode: runtimeConfiguration.storageMode,
      configWarningsCount: runtimeConfiguration.warnings.length
    }, {
      "Cache-Control": "no-store",
      ...require("./deployment-identity").releaseHeaders()
    });
    return;
  }

  if (serverLifecycle.phase !== "ready") {
    requestMeta.statusCode = 503;
    logRouteSummary(requestMeta, { lightweight: true, readiness: serverLifecycle.phase });
    sendJson(res, 503, {
      ok: false,
      error: "Service unavailable",
      readiness: "unavailable",
      phase: serverLifecycle.phase
    }, {
      "Cache-Control": "no-store",
      "Retry-After": "1",
      "Connection": "close"
    });
    return;
  }

  const clientIp = getClientIp(req);

  if (req.method === "GET" && url.pathname === "/api/ops/database/health") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_database_health_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    if (!postgresStore?.getDatabaseHealth) {
      requestMeta.statusCode = 503;
      logRouteSummary(requestMeta, { lightweight: true, readiness: "unavailable" });
      sendJson(res, 503, {
        ok: false,
        readiness: "unavailable",
        error: "PostgreSQL health metrics are unavailable."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const health = postgresStore.getDatabaseHealth();
    const statusCode = health.status === "degraded" ? 503 : 200;
    requestMeta.statusCode = statusCode;
    logRouteSummary(requestMeta, {
      lightweight: true,
      readiness: health.status,
      primaryPoolUtilizationPercent: health.primary?.pool?.utilizationPercent || 0,
      primaryWaitingClients: health.primary?.pool?.waitingClients || 0,
      primarySlowQueries: health.primary?.metrics?.slowQueries || 0,
      primarySlowTransactions: health.primary?.metrics?.slowTransactions || 0
    });
    sendJson(res, statusCode, {
      ok: health.status === "ready",
      readiness: health.status,
      time: new Date().toISOString(),
      health
    }, {
      "Cache-Control": "no-store"
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ops/database/read-replica-health") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_read_replica_health_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    if (!postgresStore?.getReadReplicaHealth) {
      requestMeta.statusCode = 503;
      logRouteSummary(requestMeta, { lightweight: true, readiness: "unavailable" });
      sendJson(res, 503, {
        ok: false,
        readiness: "unavailable",
        error: "PostgreSQL read replica health is unavailable."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const health = postgresStore.getReadReplicaHealth();
    const readiness = health.status === "ready"
      ? "ready"
      : (health.status === "warming" ? "warming" : (health.status === "disabled" ? "disabled" : "degraded"));
    const statusCode = readiness === "degraded" ? 503 : 200;
    requestMeta.statusCode = statusCode;
    logRouteSummary(requestMeta, {
      lightweight: true,
      readiness,
      replicaConfigured: health.configured,
      replicaEnabled: health.enabled,
      replicaFallbackReads: health.metrics?.fallbackReads || 0
    });
    sendJson(res, statusCode, {
      ok: readiness === "ready" || readiness === "warming",
      readiness,
      time: new Date().toISOString(),
      health
    }, {
      "Cache-Control": "no-store"
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ops/media/videos/health") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_video_health_denied" });
      sendJson(res, requestMeta.statusCode, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, { "Cache-Control": "no-store" });
      return;
    }
    if (!postgresStore?.readVideoPipelineHealth) {
      requestMeta.statusCode = 503;
      sendJson(res, 503, {
        ok: false,
        readiness: "unavailable",
        error: "Video pipeline health is unavailable."
      }, { "Cache-Control": "no-store" });
      return;
    }
    const processingAgeSeconds = Math.max(60, Math.min(
      Number(process.env.VIDEO_PROCESSING_STALL_SECONDS || 900) || 900,
      86400
    ));
    const failedThreshold = Math.max(1, Math.min(
      Number(process.env.VIDEO_FAILED_ALERT_THRESHOLD || 25) || 25,
      100000
    ));
    const safetyDeadThreshold = Math.max(1, Math.min(
      Number(process.env.VIDEO_SAFETY_DEAD_ALERT_THRESHOLD || 1) || 1,
      100000
    ));
    const playbackMinSampleSize = Math.max(5, Math.min(
      Number(process.env.VIDEO_PLAYBACK_MIN_SAMPLE_SIZE || 20) || 20,
      1000000
    ));
    const playbackErrorRateThreshold = Math.max(0.01, Math.min(
      Number(process.env.VIDEO_PLAYBACK_ERROR_RATE_THRESHOLD || 0.1) || 0.1,
      1
    ));
    const playbackBufferRatioThreshold = Math.max(0.01, Math.min(
      Number(process.env.VIDEO_PLAYBACK_BUFFER_RATIO_THRESHOLD || 0.2) || 0.2,
      1
    ));
    const playbackStartLatencyThresholdMs = Math.max(250, Math.min(
      Number(process.env.VIDEO_PLAYBACK_START_LATENCY_THRESHOLD_MS || 2500) || 2500,
      60000
    ));
    const pipelineMinSampleSize = Math.max(5, Math.min(
      Number(process.env.VIDEO_PIPELINE_MIN_SAMPLE_SIZE || 20) || 20,
      1000000
    ));
    const transcodeFailureRateThreshold = Math.max(0.01, Math.min(
      Number(process.env.VIDEO_TRANSCODE_FAILURE_RATE_THRESHOLD || 0.1) || 0.1,
      1
    ));
    const posterFailureRateThreshold = Math.max(0.01, Math.min(
      Number(process.env.VIDEO_POSTER_FAILURE_RATE_THRESHOLD || 0.02) || 0.02,
      1
    ));
    const processingLatencyThresholdSeconds = Math.max(30, Math.min(
      Number(process.env.VIDEO_PROCESSING_LATENCY_THRESHOLD_SECONDS || 600) || 600,
      86400
    ));
    const workerHeartbeatAgeSeconds = Math.max(15, Math.min(
      Number(process.env.VIDEO_WORKER_HEARTBEAT_MAX_AGE_SECONDS || 60) || 60,
      600
    ));
    const minimumActiveWorkers = Math.max(1, Math.min(
      Number(process.env.VIDEO_WORKER_MIN_ACTIVE || 1) || 1,
      100
    ));
    const processingQueueDepthThreshold = Math.max(100, Math.min(
      Number(process.env.VIDEO_PROCESSING_QUEUE_DEPTH_ALERT_THRESHOLD || 10000) || 10000,
      10000000
    ));
    const safetyQueueDepthThreshold = Math.max(100, Math.min(
      Number(process.env.VIDEO_SAFETY_QUEUE_DEPTH_ALERT_THRESHOLD || 1000) || 1000,
      10000000
    ));
    const safetyQueueAgeThresholdSeconds = Math.max(60, Math.min(
      Number(process.env.VIDEO_SAFETY_QUEUE_AGE_ALERT_SECONDS || 300) || 300,
      86400
    ));
    const cleanupQueueDepthThreshold = Math.max(100, Math.min(
      Number(process.env.VIDEO_CLEANUP_QUEUE_DEPTH_ALERT_THRESHOLD || 1000) || 1000,
      10000000
    ));
    const health = await postgresStore.readVideoPipelineHealth({
      processingAgeSeconds,
      workerHeartbeatAgeSeconds
    });
    const alerts = [];
    if (health.stalled > 0) alerts.push("stalled_video_processing");
    if (health.cleanupStalled > 0) alerts.push("stalled_video_cleanup");
    if (health.cleanupDead > 0) alerts.push("video_cleanup_dead_letter_threshold_exceeded");
    if (health.activeVideoWorkers < minimumActiveWorkers) alerts.push("video_worker_capacity_below_minimum");
    if (health.safetyQueueDepth > 0 && health.activeVideoSafetyWorkers < minimumActiveWorkers) {
      alerts.push("video_safety_worker_capacity_below_minimum");
    }
    if (health.processingQueueDepth >= processingQueueDepthThreshold) alerts.push("video_processing_queue_depth_exceeded");
    if (health.safetyQueueDepth >= safetyQueueDepthThreshold) alerts.push("video_safety_queue_depth_exceeded");
    if (health.safetyQueueDepth > 0 && health.oldestSafetyPendingAgeSeconds >= safetyQueueAgeThresholdSeconds) {
      alerts.push("video_safety_queue_age_exceeded");
    }
    if (health.cleanupQueueDepth >= cleanupQueueDepthThreshold) alerts.push("video_cleanup_queue_depth_exceeded");
    if (health.failedRecent >= failedThreshold) alerts.push("video_failure_threshold_exceeded");
    if (health.safetyStalled > 0) alerts.push("stalled_video_safety");
    if (health.safetyDead >= safetyDeadThreshold) alerts.push("video_safety_dead_letter_threshold_exceeded");
    const terminalTranscodes = health.ready + health.failed;
    if (
      terminalTranscodes >= pipelineMinSampleSize
      && health.transcodeFailureRate >= transcodeFailureRateThreshold
    ) {
      alerts.push("video_transcode_failure_rate_exceeded");
    }
    if (
      health.ready >= pipelineMinSampleSize
      && health.posterFailureRate >= posterFailureRateThreshold
    ) {
      alerts.push("video_poster_failure_rate_exceeded");
    }
    if (
      health.ready >= pipelineMinSampleSize
      && health.averageReadyLatencySeconds >= processingLatencyThresholdSeconds
    ) {
      alerts.push("video_processing_latency_exceeded");
    }
    const playbackAttempts = health.playbackPlays + health.playbackErrors;
    if (
      playbackAttempts >= playbackMinSampleSize
      && health.playbackErrorRate >= playbackErrorRateThreshold
    ) {
      alerts.push("video_playback_error_rate_exceeded");
    }
    if (
      health.playbackSummaries >= playbackMinSampleSize
      && health.averagePlaybackBufferRatio >= playbackBufferRatioThreshold
    ) {
      alerts.push("video_playback_buffer_ratio_exceeded");
    }
    if (
      health.playbackPlays >= playbackMinSampleSize
      && health.p95PlaybackStartLatencyMs >= playbackStartLatencyThresholdMs
    ) {
      alerts.push("video_playback_start_latency_exceeded");
    }
    const readiness = alerts.length ? "degraded" : "ready";
    const statusCode = readiness === "degraded" ? 503 : 200;
    requestMeta.statusCode = statusCode;
    logRouteSummary(requestMeta, {
      lightweight: true,
      readiness,
      videoPending: health.uploading + health.processing,
      videoProcessingQueueDepth: health.processingQueueDepth,
      videoSafetyQueueDepth: health.safetyQueueDepth,
      videoCleanupQueueDepth: health.cleanupQueueDepth,
      videoStalled: health.stalled,
      videoFailedRecent: health.failedRecent,
      videoActiveWorkers: health.activeVideoWorkers,
      videoCleanupDead: health.cleanupDead,
      videoTranscodeFailureRate: health.transcodeFailureRate,
      videoPosterFailureRate: health.posterFailureRate,
      videoProcessingLatencySeconds: health.averageReadyLatencySeconds,
      videoPlaybackAttempts: playbackAttempts,
      videoPlaybackErrorRate: health.playbackErrorRate,
      videoPlaybackBufferRatio: health.averagePlaybackBufferRatio,
      videoPlaybackP95StartLatencyMs: health.p95PlaybackStartLatencyMs
    });
    sendJson(res, statusCode, {
      ok: readiness === "ready",
      readiness,
      time: new Date().toISOString(),
      health,
      alerts,
      thresholds: {
        processingAgeSeconds,
        workerHeartbeatAgeSeconds,
        minimumActiveWorkers,
        processingQueueDepth: processingQueueDepthThreshold,
        safetyQueueDepth: safetyQueueDepthThreshold,
        safetyQueueAgeSeconds: safetyQueueAgeThresholdSeconds,
        cleanupQueueDepth: cleanupQueueDepthThreshold,
        failed: failedThreshold,
        safetyDead: safetyDeadThreshold,
        pipelineMinSampleSize,
        transcodeFailureRate: transcodeFailureRateThreshold,
        posterFailureRate: posterFailureRateThreshold,
        processingLatencySeconds: processingLatencyThresholdSeconds,
        playbackMinSampleSize,
        playbackErrorRate: playbackErrorRateThreshold,
        playbackBufferRatio: playbackBufferRatioThreshold,
        playbackStartLatencyMs: playbackStartLatencyThresholdMs
      }
    }, { "Cache-Control": "no-store" });
    return;
  }
  if (req.method === "POST" && url.pathname === "/api/ops/media/videos/recover") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_video_recovery_denied" });
      sendJson(res, requestMeta.statusCode, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, { "Cache-Control": "no-store" });
      return;
    }
    if (!postgresStore?.retryDeadVideoSafetyJobs || !postgresStore?.pruneStaleVideoWorkerHeartbeats) {
      requestMeta.statusCode = 503;
      sendJson(res, 503, {
        ok: false,
        error: "Video operations recovery is unavailable."
      }, { "Cache-Control": "no-store" });
      return;
    }
    const applied = {};
    try {
      const payload = await collectBody(req);
      if (String(payload?.confirmation || "") !== "recover-video-operations") {
        requestMeta.statusCode = 400;
        sendJson(res, 400, {
          ok: false,
          error: "A valid recovery confirmation is required."
        }, { "Cache-Control": "no-store" });
        return;
      }
      const retryDeadLimit = Math.max(0, Math.min(Number.parseInt(payload?.retryDeadLimit, 10) || 0, 100));
      const pruneStaleWorkers = payload?.pruneStaleWorkers === true;
      const staleWorkerAgeSeconds = Math.max(60, Math.min(Number.parseInt(payload?.staleWorkerAgeSeconds, 10) || 300, 86400));
      const staleWorkerLimit = Math.max(1, Math.min(Number.parseInt(payload?.staleWorkerLimit, 10) || 100, 1000));
      if (!retryDeadLimit && !pruneStaleWorkers) {
        requestMeta.statusCode = 400;
        sendJson(res, 400, {
          ok: false,
          error: "At least one bounded recovery action is required."
        }, { "Cache-Control": "no-store" });
        return;
      }
      const safety = retryDeadLimit
        ? await postgresStore.retryDeadVideoSafetyJobs({ limit: retryDeadLimit })
        : { retried: 0, requested: 0 };
      applied.safety = safety;
      const workers = pruneStaleWorkers
        ? await postgresStore.pruneStaleVideoWorkerHeartbeats({
          olderThanSeconds: staleWorkerAgeSeconds,
          limit: staleWorkerLimit
        })
        : { pruned: 0, olderThanSeconds: staleWorkerAgeSeconds, requested: 0 };
      applied.workers = workers;
      const result = { safety, workers };
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "ops_token_video_recovery",
        username: "ops-token",
        statusCode: 200,
        requestId: requestMeta.requestId,
        details: result
      });
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        lightweight: true,
        event: "ops_video_recovery",
        videoSafetyRetried: safety.retried,
        videoWorkersPruned: workers.pruned
      });
      sendJson(res, 200, {
        ok: true,
        privacy: "ops-aggregate-only",
        criticalPath: false,
        ...result
      }, { "Cache-Control": "no-store" });
    } catch (error) {
      const code = error?.code === "INVALID_JSON" ? "invalid_json"
        : error?.code === "PAYLOAD_TOO_LARGE" ? "payload_too_large" : "video_recovery_failed";
      requestMeta.statusCode = code === "invalid_json" ? 400 : code === "payload_too_large" ? 413 : 503;
      logRouteSummary(requestMeta, {
        lightweight: true,
        event: "ops_video_recovery_failed",
        code,
        videoSafetyRetried: applied.safety?.retried || 0,
        videoWorkersPruned: applied.workers?.pruned || 0
      });
      sendJson(res, requestMeta.statusCode, {
        ok: false,
        code,
        error: code === "invalid_json" ? "Invalid JSON request body."
          : code === "payload_too_large" ? "Request body is too large." : "Video operations recovery failed.",
        privacy: "ops-aggregate-only",
        criticalPath: false,
        ...applied
      }, { "Cache-Control": "no-store" });
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/ops/messages/dispatch-health") {
    if (!isValidOpsHealthToken(req)) {
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, { ok: false, error: "Unauthorized" }, { "Cache-Control": "no-store" });
      return;
    }
    if (!postgresStore?.readMessageDispatchHealth) {
      sendJson(res, 503, { ok: false, code: "message_dispatch_unavailable" }, { "Cache-Control": "no-store" });
      return;
    }
    try {
      const health = await postgresStore.readMessageDispatchHealth();
      sendJson(res, 200, { ok: true, privacy: "aggregate-only", workerEnabled: Boolean(messageDispatchWorker), ...health }, { "Cache-Control": "no-store" });
    } catch (_) {
      sendJson(res, 503, { ok: false, code: "message_dispatch_unavailable" }, { "Cache-Control": "no-store" });
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/ops/media/storage-policy") {
    if (!isValidOpsHealthToken(req)) {
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, { ok: false, error: "Unauthorized" }, { "Cache-Control": "no-store" });
      return;
    }
    sendJson(res, 200, {
      ok: true, privacy: "ops-aggregate-only", mode: MEDIA_STORAGE_POLICY.mode,
      localMediaAccessAllowed: !MEDIA_STORAGE_POLICY.remoteOnly,
      localArtifactWritesAllowed: !MEDIA_STORAGE_POLICY.remoteOnly,
      legacyCompatibilityEnabled: process.env.WINGA_LEGACY_UPLOADS_R2_COMPAT_ENABLED === "true",
      diskRemovalReady: false, crossNodeFailoverProven: false
    }, { "Cache-Control": "no-store" });
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/ops/conversations/metrics") {
    if (!isValidOpsHealthToken(req)) {
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, { ok:false, code:"ops_auth_required" }, { "Cache-Control":"no-store" });
      return;
    }
    sendJson(res,200,{ok:true,...require("./conversation-metrics").conversationMetrics.snapshot()},{ "Cache-Control":"private, no-store" });
    return;
  }

  if(req.method==='GET'&&url.pathname==='/api/ops/conversations/health') {
    if(!isValidOpsHealthToken(req)) {
      sendJson(res,OPS_HEALTH_TOKEN?401:503,{error:OPS_HEALTH_TOKEN?'Unauthorized.':'Operations health token is not configured.'});return;
    }
    try {
      const health=await readConversationOperationsHealth();
      sendJson(res,health.ok?200:503,health,{'Cache-Control':'private, no-store'});
    }catch {
      sendJson(res,503,{ok:false,readiness:'unavailable',privacy:'aggregate-only',errorCode:'CONVERSATION_HEALTH_UNAVAILABLE'},
        {'Cache-Control':'private, no-store'});
    }
    return;
  }
  if (req.method === "GET" && url.pathname === "/api/ops/intelligence/queue-health") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_health_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const report = await buildIntelligenceQueueHealthReport();
    requestMeta.statusCode = report.readiness === "critical" ? 503 : 200;
    logRouteSummary(requestMeta, {
      lightweight: true,
      readiness: report.readiness,
      alerts: report.alerts.length
    });
    sendJson(res, report.readiness === "critical" ? 503 : 200, report, {
      "Cache-Control": "no-store"
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ops/intelligence/wip-runtime") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_wip_runtime_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, { "Cache-Control": "no-store" });
      return;
    }
    if (!postgresStore?.readWipRuntimeCounts) {
      requestMeta.statusCode = 503;
      sendJson(res, 503, {
        ok: false,
        error: "WIP runtime counts are unavailable."
      }, { "Cache-Control": "no-store" });
      return;
    }
    try {
      const runtime = await postgresStore.readWipRuntimeCounts();
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        lightweight: true,
        totalSignals: runtime.signals.total,
        totalDecisions: runtime.decisions.total,
        totalActions: runtime.actions.total
      });
      sendJson(res, 200, { ok: true, criticalPath: false, ...runtime }, { "Cache-Control": "no-store" });
    } catch (error) {
      requestMeta.statusCode = 503;
      logRouteSummary(requestMeta, { lightweight: true, error: "wip_runtime_unavailable" });
      sendJson(res, 503, {
        ok: false,
        privacy: "ops-aggregate-only",
        criticalPath: false,
        error: "WIP runtime counts are unavailable."
      }, { "Cache-Control": "no-store" });
    }
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/ops/intelligence/queue-items") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_queue_items_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    if (!postgresStore?.readIntelligenceQueueJobs) {
      sendJson(res, 503, {
        ok: false,
        error: "Durable intelligence queue is unavailable."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const statuses = normalizeIntelligenceQueueStatuses(url.searchParams.get("status") || "failed,dead");
    const limit = normalizeIntelligenceQueueLimit(url.searchParams.get("limit"), 50);
    const cursor = normalizeIntelligenceQueueCursor(url.searchParams.get("cursor"));
    const page = await postgresStore.readIntelligenceQueueJobs({ statuses, limit, cursor });
    requestMeta.statusCode = 200;
    logRouteSummary(requestMeta, {
      lightweight: true,
      event: "ops_queue_items_read",
      statuses: page.statuses?.join(",") || "",
      count: Array.isArray(page.items) ? page.items.length : 0
    });
    sendJson(res, 200, {
      ok: true,
      schemaVersion: INTELLIGENCE_HEALTH_SCHEMA_VERSION,
      privacy: "ops-aggregate-only",
      criticalPath: false,
      ...page
    }, {
      "Cache-Control": "no-store"
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ops/intelligence/queue-retry") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_queue_retry_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    if (!postgresStore?.retryIntelligenceQueueItems) {
      sendJson(res, 503, {
        ok: false,
        error: "Durable intelligence queue is unavailable."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const payload = await collectBody(req);
    const queueIds = normalizeQueueRecoveryIds(payload);
    if (!queueIds.length) {
      sendJson(res, 400, {
        ok: false,
        error: "queueIds must include at least one valid queue id."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const result = await postgresStore.retryIntelligenceQueueItems(queueIds);
    await appendAuditLog({
      time: new Date().toISOString(),
      ip: clientIp,
      method: req.method,
      path: url.pathname,
      event: "ops_token_queue_retry",
      username: "ops-token",
      statusCode: 200,
      requestId: requestMeta.requestId,
      details: result
    });
    sendJson(res, 200, {
      ok: true,
      schemaVersion: INTELLIGENCE_HEALTH_SCHEMA_VERSION,
      privacy: "ops-aggregate-only",
      criticalPath: false,
      ...result
    }, {
      "Cache-Control": "no-store"
    });
    return;
  }

  if (req.method === "POST" && url.pathname === "/api/ops/intelligence/queue-dead") {
    if (!isValidOpsHealthToken(req)) {
      requestMeta.statusCode = OPS_HEALTH_TOKEN ? 401 : 503;
      logRouteSummary(requestMeta, { lightweight: true, auth: "ops_queue_dead_denied" });
      sendJson(res, OPS_HEALTH_TOKEN ? 401 : 503, {
        ok: false,
        error: OPS_HEALTH_TOKEN ? "Unauthorized" : "OPS_HEALTH_TOKEN is not configured."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    if (!postgresStore?.markIntelligenceQueueItemsDead) {
      sendJson(res, 503, {
        ok: false,
        error: "Durable intelligence queue is unavailable."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const payload = await collectBody(req);
    const queueIds = normalizeQueueRecoveryIds(payload);
    if (!queueIds.length) {
      sendJson(res, 400, {
        ok: false,
        error: "queueIds must include at least one valid queue id."
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }
    const result = await postgresStore.markIntelligenceQueueItemsDead(queueIds, payload?.reason);
    await appendAuditLog({
      time: new Date().toISOString(),
      ip: clientIp,
      method: req.method,
      path: url.pathname,
      event: "ops_token_queue_mark_dead",
      username: "ops-token",
      statusCode: 200,
      requestId: requestMeta.requestId,
      details: result
    });
    sendJson(res, 200, {
      ok: true,
      schemaVersion: INTELLIGENCE_HEALTH_SCHEMA_VERSION,
      privacy: "ops-aggregate-only",
      criticalPath: false,
      ...result
    }, {
      "Cache-Control": "no-store"
    });
    return;
  }

  if (req.method === "GET" && url.pathname === "/api/auth/csrf-token") {
    const csrfToken = createCsrfToken();
    sendJson(
      res,
      200,
      {
        csrfToken,
        expiresInSeconds: Math.floor(CSRF_TOKEN_TTL_MS / 1000)
      },
      {
        "Cache-Control": "no-store",
        "Set-Cookie": buildCsrfCookieHeader(csrfToken, req)
      }
    );
    return;
  }

  if (url.pathname === "/api/internal/conversations/command") {
    res.setHeader("Cache-Control", "private, no-store");
    if (!conversationTransport.enabled) { sendJson(res, 404, { code: "not_found" }); return; }
    if (req.method !== "POST" || !conversationTransport.serviceAllowed(req)) {
      sendJson(res, 401, { code: "transport_unauthorized" }, { "Cache-Control": "no-store" }); return;
    }
    if (!postgresStore?.resolveConversationTransportSession) {
      sendJson(res, 503, { code: "transport_unavailable" }); return;
    }
    let transportCommand;
    try {
      if (!isJsonContentType(req.headers["content-type"])) {
        sendJson(res, 415, { code: "unsupported_media_type" }); return;
      }
      const command = conversationTransport.validateCommand(await collectBody(req, { maxBytes: MAX_COMMAND_BYTES }));
      transportCommand = command.command;
      const context = await conversationTransport.authorize(command.ticket, postgresStore);
      if (command.command === "send") {
        const messageStore = migrateLegacyStore(cleanupSessions(await readStore())).store;
        await handleMessageSend(req, res, { store: messageStore, clientIp: getClientIp(req), url,
          transportContext: context, transportPayload: command.payload });
      } else {
        sendJson(res, 200, await conversationTransport.execute(context, command, postgresStore),
          { "Cache-Control": "private, no-store" });
      }
    } catch (error) {
      const status = [400,401,403,404,409,410,413,429].includes(error.status) ? error.status : 503;
      const native = transportCommand === "native";
      const headers = { "Cache-Control": "no-store" };
      if (native && status === 429 && Number.isInteger(error.retryAfterSeconds)
        && error.retryAfterSeconds > 0 && error.retryAfterSeconds <= 3600) headers["Retry-After"] = String(error.retryAfterSeconds);
      sendJson(res, status, { code: native && /^[a-z][a-z0-9_]{0,79}$/.test(error.code || "")
        ? error.code : "transport_request_rejected" }, headers);
    }
    return;
  }

  const originStatus = validateUnsafeApiOrigin(req, url.pathname);
  if (!originStatus.ok) {
    requestMeta.statusCode = 403;
    logRouteSummary(requestMeta, {
      origin: "blocked"
    });
    sendJson(res, 403, {
      error: "Origin hairuhusiwi kwa request hii.",
      code: "origin_not_allowed"
    });
    return;
  }

  const csrfStatus = validateCsrfRequest(req, url.pathname);
  if (!csrfStatus.ok) {
    requestMeta.statusCode = 403;
    logRouteSummary(requestMeta, {
      csrf: csrfStatus.reason || "blocked"
    });
    sendJson(res, 403, {
      error: "CSRF token haipo au si sahihi.",
      code: "csrf_failed"
    });
    return;
  }

  const jsonContentTypeStatus = validateJsonRequestContentType(req, url.pathname);
  if (!jsonContentTypeStatus.ok) {
    requestMeta.statusCode = 415;
    logRouteSummary(requestMeta, {
      bodyContract: jsonContentTypeStatus.reason || "unsupported_media_type"
    });
    sendJson(res, 415, {
      error: "Content-Type lazima iwe application/json kwa request hii.",
      code: "unsupported_media_type"
    });
    return;
  }

  const shouldLogRouteMemory = url.pathname === "/api/bootstrap"
    || url.pathname === "/api/products"
    || url.pathname === "/api/auth/login"
    || url.pathname === "/api/auth/signup"
    || url.pathname === "/api/auth/admin-login"
    || url.pathname === "/api/auth/session";
  const isVideoPlaybackRequest = req.method === "POST"
    && /^\/api\/media\/videos\/[^/]+\/playback-token$/.test(url.pathname);
  const requestedStoreTables = postgresStore
    ? ((req.method === "GET" && ["/api/messages/inbox", "/api/messages/history", "/api/messages/capabilities", "/api/messages/replay", "/api/messages/device", "/api/messages/pending-delivery"].includes(url.pathname))
      || (req.method === "POST" && url.pathname === "/api/messages/receipts")
      || url.pathname.startsWith("/api/messages/device-events/") || url.pathname === "/api/messages/events"
      || url.pathname.startsWith("/api/messages/push/")
      || url.pathname === "/api/messages/transport-ticket"
      || url.pathname === "/api/conversations/recovery"
      ? ["sessions", "users"]
      : req.method === "GET" && url.pathname === "/api/products"
      ? PRODUCT_LIST_STORE_TABLES
      : (isVideoPlaybackRequest ? SESSION_ONLY_STORE_TABLES : undefined))
    : undefined;
  const storeTablesRequested = requestedStoreTables?.length || STORE_TABLE_COUNT;
  const storeTablesSkipped = requestedStoreTables ? STORE_TABLE_COUNT - storeTablesRequested : 0;
  if (shouldLogRouteMemory) {
    logRouteMemoryStage(requestMeta, "before_read_store", {
      storeTablesRequested,
      storeTablesSkipped
    });
  }
  let store = migrateLegacyStore(cleanupSessions(await readStore(requestedStoreTables))).store;
  if (shouldLogRouteMemory) {
    logRouteMemoryStage(requestMeta, "after_read_store", {
      users: Array.isArray(store?.users) ? store.users.length : 0,
      products: Array.isArray(store?.products) ? store.products.length : 0,
      sessions: Array.isArray(store?.sessions) ? store.sessions.length : 0,
      storeTablesRequested,
      storeTablesSkipped
    });
  }

  const rateLimitStatus = await evaluateRateLimit(req, store);
  if (rateLimitStatus.limited) {
    await appendAuditLog({
      time: new Date().toISOString(),
      ip: clientIp,
      method: req.method,
      path: url.pathname,
      event: "rate_limited",
      storage: rateLimitStatus.storage || ""
    });
    sendJson(
      res,
      429,
      { error: "Majaribio ni mengi sana, subiri kidogo ujaribu tena.", code: "rate_limited" },
      {
        "Retry-After": String(rateLimitStatus.retryAfterSeconds || 60),
        "X-RateLimit-Limit": String(rateLimitStatus.limit || ""),
        "X-RateLimit-Remaining": "0"
      }
    );
    return;
  }

  try {
    if (url.pathname.startsWith("/api/organizations") || url.pathname.startsWith("/api/admin/organizations")) {
      const organizationsApi = createOrganizationsApi({
        collectBody, sendJson,
        findSession: token => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        isAdminSession, denyJson, getPostgresStore: () => postgresStore,
        clientIpForRequest: getClientIp
      });
      if (await organizationsApi.handle(req, res, url)) return;
    }
    if (url.pathname.startsWith('/api/growth/') || url.pathname.startsWith('/api/admin/growth/')) {
      const growthApi = createGrowthApi({ collectBody, sendJson,
        findSession: token => findSession(store, token), readAuthToken,
        ensureUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        isAdminSession, clientIp: getClientIp, getStore: () => postgresStore,
        reportInvite:(reporterUserId,targetUserId,reason)=>{
          if(!postgresStore?.createReport)throw Object.assign(new Error('growth_unavailable'),{status:503});
          return postgresStore.createReport(normalizeReportRecord({reporterUserId,targetUserId,targetType:'user',reason,description:'Unwanted shared content or invitation.'}));
        },
        cohort: require('./growth-policy').createGrowthPolicy(process.env),
        accountRolloutEnabled:process.env.WINGA_GROWTH_ACCOUNT_ROLLOUT_ENABLED==='true',
        productSharingEnabled: process.env.WINGA_GROWTH_PRODUCT_SHARING_ENABLED === 'true',
        collectionSharingEnabled:process.env.WINGA_GROWTH_COLLECTION_SHARING_ENABLED==='true',profileSharingEnabled:process.env.WINGA_GROWTH_PROFILE_SHARING_ENABLED==='true',creatorSharingEnabled:process.env.WINGA_GROWTH_CREATOR_SHARING_ENABLED==='true',
        sellerReferralEnabled:process.env.WINGA_GROWTH_SELLER_REFERRAL_ENABLED==='true',
        measurementEnabled: process.env.WINGA_GROWTH_MEASUREMENT_ENABLED === 'true' });
      if (await growthApi.handle(req, res, url)) return;
    }
    if (url.pathname.startsWith("/api/conversations/") || url.pathname.startsWith("/api/conversation-offers/")) {
      const cryptoDevices = createConversationCryptoDevicesApi({
        collectBody, sendJson, findSession: token => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        getPostgresStore: () => postgresStore, enabled: process.env.WINGA_CRYPTO_DEVICES_ENABLED === "true",
        packagesEnabled: process.env.WINGA_MLS_CANDIDATE_ENABLED === "true"
      });
      if (await cryptoDevices.handle(req, res, url)) return;
      const encryptedTransport = createEncryptedConversationsApi({
        collectBody, sendJson, findSession: token => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        getPostgresStore: () => postgresStore,
        legacyOnly: !process.env.DATABASE_URL,
        mediaEnabled:encryptedMediaEnabled(),
        multiDeviceEnabled:process.env.WINGA_ENCRYPTED_MULTIDEVICE_ENABLED==='true',
        roomsEnabled:process.env.WINGA_ENCRYPTED_ROOMS_ENABLED==='true',
        roomInvitesEnabled:process.env.WINGA_GROWTH_ROOM_INVITES_ENABLED==='true',clientIp:getClientIp,
        roomLimits:require('./encrypted-room-limits').readRoomLimits(),
        enabled: process.env.WINGA_ENCRYPTED_CONVERSATIONS_ENABLED === "true"
          && process.env.WINGA_CRYPTO_DEVICES_ENABLED === "true" && process.env.WINGA_MLS_CANDIDATE_ENABLED === "true"
      });
      if (await encryptedTransport.handle(req, res, url)) return;
      const encryptedMedia=createEncryptedMediaApi({sendJson,findSession:token=>findSession(store,token),readAuthToken,
        ensureMarketplaceUser:(session,targetRes)=>ensureMarketplaceUser(store,session,targetRes),
        getPostgresStore:()=>postgresStore,getStorage:getEncryptedMediaStorage,enabled:encryptedMediaEnabled()});
      if(await encryptedMedia.handle(req,res,url))return;
      const encryptedBackups = createEncryptedConversationBackupsApi({
        collectBody, sendJson,
        findSession: token => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        getPostgresStore: () => postgresStore,
        enabled: process.env.WINGA_ENCRYPTED_BACKUP_ENABLED === "true"
      });
      if (await encryptedBackups.handle(req, res, url)) return;
      const offersApi = createConversationOffersApi({
        collectBody, sendJson,
        findSession: (token) => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        getPostgresStore: () => postgresStore
      });
      if (await offersApi.handle(req, res, url)) return;
    }
    if (url.pathname.startsWith("/api/conversations/") || url.pathname.startsWith("/api/conversation-availability/")) {
      const availabilityApi = createConversationAvailabilityApi({
        collectBody, sendJson,
        findSession: (token) => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes) => ensureMarketplaceUser(store, session, targetRes),
        getPostgresStore: () => postgresStore
      });
      if (await availabilityApi.handle(req, res, url)) return;
    }
    if (url.pathname.startsWith("/api/ads") || url.pathname.startsWith("/api/admin/ads")) {
      const adsApi = createAdsApi({
        collectBody, sendJson,
        findSession: (token) => findSession(store, token), readAuthToken,
        ensureMarketplaceUser: (session, targetRes, options) => ensureMarketplaceUser(store, session, targetRes, options),
        isAdminSession, denyJson, getPostgresStore: () => postgresStore, clientIpForRequest: getClientIp
      });
      if (await adsApi.handle(req, res, url)) return;
    }
    if (req.method === "GET" && url.pathname === "/api/global-context") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = session
        ? (store.users || []).find((item) => item.username === session.username)
        : null;
      let userPreference = user?.localePreference || {};
      if (user && postgresStore?.readUserLocalePreference) {
        userPreference = await postgresStore.readUserLocalePreference(user.username) || userPreference;
      }
      const globalContext = buildRequestGlobalContext(req, { userPreference });
      sendJson(res, 200, globalContext, {
        "Cache-Control": token ? "private, no-store" : "public, max-age=300, stale-while-revalidate=3600",
        "Vary": "Accept-Language, CF-IPCountry"
      });
      return;
    }
    if ((req.method === "GET" || req.method === "PATCH") && url.pathname === "/api/users/me/locale-preference") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      const currentPreference = postgresStore?.readUserLocalePreference
        ? await postgresStore.readUserLocalePreference(user.username)
        : (user.localePreference || null);
      if (req.method === "GET") {
        const preference = normalizeUserPreference(currentPreference || {});
        sendJson(res, 200, {
          preference,
          context: buildRequestGlobalContext(req, { userPreference: preference })
        }, { "Cache-Control": "private, no-store" });
        return;
      }
      const payload = await collectBody(req);
      const validation = validateUserPreference(payload);
      if (!validation.ok) {
        sendJson(res, 400, { error: validation.error, code: "invalid_locale_preference" });
        return;
      }
      const preference = normalizeUserPreference(payload, currentPreference || {});
      let savedPreference = preference;
      if (postgresStore?.saveUserLocalePreference) {
        const result = await postgresStore.saveUserLocalePreference(user.username, preference, {
          expectedRowVersion: preference.rowVersion
        });
        if (!result.updated) {
          const latest = await postgresStore.readUserLocalePreference(user.username);
          sendJson(res, 409, {
            error: "Language preference changed on another device.",
            code: "locale_preference_conflict",
            preference: latest
          });
          return;
        }
        savedPreference = result.preference;
      } else {
        const currentVersion = Number(currentPreference?.rowVersion || 0);
        if (preference.rowVersion > 0 && preference.rowVersion !== currentVersion) {
          sendJson(res, 409, {
            error: "Language preference changed on another device.",
            code: "locale_preference_conflict",
            preference: currentPreference
          });
          return;
        }
        savedPreference = {
          ...preference,
          rowVersion: currentVersion + 1,
          updatedAt: new Date().toISOString()
        };
        const users = (store.users || []).map((item) => item.username === user.username
          ? { ...item, localePreference: savedPreference }
          : item);
        await writeStore({ ...store, users });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "locale_preference_updated",
        username: user.username,
        rowVersion: savedPreference.rowVersion
      });
      sendJson(res, 200, {
        preference: savedPreference,
        context: buildRequestGlobalContext(req, { userPreference: savedPreference })
      }, { "Cache-Control": "private, no-store" });
      return;
    }
    const collectionDestination=/^\/api\/social\/collections\/([A-Za-z0-9._:-]{1,128})$/.exec(url.pathname);
    if(req.method==='GET' && collectionDestination){
      const session=findSession(store,readAuthToken(req));
      if(session&&!ensureMarketplaceUser(store,session,res,{allowStaff:true}))return;
      if(!postgresStore?.readConversationCollection){sendJson(res,503,{code:'collections_unavailable'});return;}
      const collection=await postgresStore.readConversationCollection(collectionDestination[1],session?.username||'');
      if(!collection){sendJson(res,404,{code:'collection_unavailable'});return;}
      sendJson(res,200,collection,{'Cache-Control':'private, no-store'});return;
    }

    const socialCollectionsReadMatch = url.pathname.match(/^\/api\/social\/users\/([^/]+)\/collections$/);
    if (req.method === "GET" && socialCollectionsReadMatch) {
      res.setHeader("X-Winga-Collections-Schema", "public-collections-v1");
      const profileUsername = normalizeIdentifier(decodeURIComponent(socialCollectionsReadMatch[1] || ""), 40);
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const viewerUsername = session?.username || "";
      if (!postgresStore?.readUserFollowSummary || !postgresStore?.readUserCollectionsPage) {
        sendJson(res, 503, { error: "Collections hazipatikani kwa sasa.", code: "collections_unavailable" });
        return;
      }
      const profile = await postgresStore.readUserFollowSummary(profileUsername, viewerUsername);
      if (!profile || (profile.blocked && viewerUsername !== profileUsername)) {
        sendJson(res, 404, { error: "Profile haijapatikana.", code: "social_profile_not_found" });
        return;
      }
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 12) || 12, 30));
      const rawCursor = String(url.searchParams.get("cursor") || "").trim();
      const separator = rawCursor.lastIndexOf("|");
      const cursorTime = separator > 0 ? rawCursor.slice(0, separator) : "";
      const cursorId = separator > 0 ? sanitizePlainText(rawCursor.slice(separator + 1), 80) : "";
      if (rawCursor && (separator <= 0 || !cursorId || Number.isNaN(new Date(cursorTime).getTime()))) {
        sendJson(res, 400, { error: "Cursor si sahihi.", code: "invalid_collection_cursor" });
        return;
      }
      const page = await postgresStore.readUserCollectionsPage(profileUsername, viewerUsername, {
        limit, cursorTime, cursorId
      });
      sendJson(res, 200, page, { "Cache-Control": viewerUsername ? "private, no-store" : "public, max-age=30" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/social/collections") {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.createUserCollection) {
        sendJson(res, 503, { error: "Collections hazipatikani kwa sasa.", code: "collections_unavailable" });
        return;
      }
      const payload = await collectBody(req);
      const title = sanitizePlainText(payload?.title || "", 120);
      const description = sanitizePlainText(payload?.description || "", 500);
      const visibility = String(payload?.visibility || "public").trim().toLowerCase();
      if (!title || !ALLOWED_CONTENT_VISIBILITY.includes(visibility)) {
        sendJson(res, 400, { error: "Collection si sahihi.", code: "invalid_collection" });
        return;
      }
      const result = await postgresStore.createUserCollection(user.username, {
        id: `collection-${crypto.randomUUID()}`,
        title,
        description,
        visibility
      });
      if (!result.created) {
        sendJson(res, result.code === "collection_conflict" ? 409 : 400, { error: "Collection haikutengenezwa.", code: result.code });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: "collection_created", username: user.username, collectionId: result.collection.id
      });
      sendJson(res, 201, result, { "Cache-Control": "private, no-store" });
      return;
    }

    const socialCollectionItemMatch = url.pathname.match(/^\/api\/social\/collections\/([^/]+)\/items\/([^/]+)$/);
    if ((req.method === "PUT" || req.method === "DELETE") && socialCollectionItemMatch) {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.setUserCollectionItem) {
        sendJson(res, 503, { error: "Collections hazipatikani kwa sasa.", code: "collections_unavailable" });
        return;
      }
      const collectionId = sanitizePlainText(decodeURIComponent(socialCollectionItemMatch[1] || ""), 80);
      const productId = sanitizePlainText(decodeURIComponent(socialCollectionItemMatch[2] || ""), 80);
      const payload = req.method === "PUT" ? await collectBody(req) : {};
      const result = await postgresStore.setUserCollectionItem(user.username, collectionId, productId, {
        remove: req.method === "DELETE",
        position: Math.max(0, Math.min(Number(payload?.position || 0) || 0, 1000)),
        note: sanitizePlainText(payload?.note || "", 240)
      });
      if (!result.updated) {
        const status = result.code === "collection_not_found" || result.code === "product_not_available"
          ? 404
          : result.code === "collection_item_limit" || result.code === "collection_archived" ? 409 : 400;
        sendJson(res, status, { error: "Collection item haikubadilika.", code: result.code });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: req.method === "DELETE" ? "collection_item_removed" : "collection_item_added",
        username: user.username, collectionId, productId
      });
      sendJson(res, 200, { ok: true, ...result }, { "Cache-Control": "private, no-store" });
      return;
    }

    const socialCollectionMatch = url.pathname.match(/^\/api\/social\/collections\/([^/]+)$/);
    if (req.method === "PATCH" && socialCollectionMatch) {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.updateUserCollection) {
        sendJson(res, 503, { error: "Collections hazipatikani kwa sasa.", code: "collections_unavailable" });
        return;
      }
      const collectionId = sanitizePlainText(decodeURIComponent(socialCollectionMatch[1] || ""), 80);
      const payload = await collectBody(req);
      const hasVisibility = Object.prototype.hasOwnProperty.call(payload || {}, "visibility");
      const hasStatus = Object.prototype.hasOwnProperty.call(payload || {}, "status");
      const updates = {
        expectedRowVersion: Number(payload?.expectedRowVersion || 0),
        ...(Object.prototype.hasOwnProperty.call(payload || {}, "title") ? { title: sanitizePlainText(payload.title || "", 120) } : {}),
        ...(Object.prototype.hasOwnProperty.call(payload || {}, "description") ? { description: sanitizePlainText(payload.description || "", 500) } : {}),
        ...(hasVisibility ? { visibility: String(payload.visibility || "").trim().toLowerCase() } : {}),
        ...(hasStatus ? { status: String(payload.status || "").trim().toLowerCase() } : {})
      };
      if (!Number.isInteger(updates.expectedRowVersion) || updates.expectedRowVersion < 1
        || (hasVisibility && !ALLOWED_CONTENT_VISIBILITY.includes(updates.visibility))
        || (hasStatus && !["draft", "published", "archived"].includes(updates.status))) {
        sendJson(res, 400, { error: "Collection update si sahihi.", code: "invalid_collection" });
        return;
      }
      const result = await postgresStore.updateUserCollection(user.username, collectionId, updates);
      if (!result.updated) {
        const status = result.code === "collection_not_found" ? 404
          : ["collection_conflict", "empty_collection", "collection_archived"].includes(result.code) ? 409 : 400;
        sendJson(res, status, { error: "Collection haikubadilika.", code: result.code, rowVersion: result.rowVersion || 0 });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: result.collection.status === "published" ? "collection_published" : "collection_updated",
        username: user.username, collectionId, status: result.collection.status
      });
      await emitAuthorizedNotifications(result.followerNotifications || []);
      const { followerNotifications: _notifications, ...publicResult } = result;
      sendJson(res, 200, publicResult, { "Cache-Control": "private, no-store" });
      return;
    }

    const socialUserMatch = url.pathname.match(/^\/api\/social\/users\/([^/]+)$/);
    if (req.method === "GET" && socialUserMatch) {
      const profileUsername = normalizeIdentifier(decodeURIComponent(socialUserMatch[1] || ""), 40);
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const viewerUsername = session?.username || "";
      if (!postgresStore?.readUserFollowSummary) {
        sendJson(res, 503, { error: "Social graph haipatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const summary = await postgresStore.readUserFollowSummary(profileUsername, viewerUsername);
      if (!summary || (summary.blocked && viewerUsername !== profileUsername)) {
        sendJson(res, 404, { error: "Profile haijapatikana.", code: "social_profile_not_found" });
        return;
      }
      if (viewerUsername && url.searchParams.get("source") === "follow") {
        await recordSocialAggregate("profile_from_follow_click", { source: "follow" });
      }
      sendJson(res, 200, { profile: summary }, { "Cache-Control": viewerUsername ? "private, no-store" : "public, max-age=30" });
      return;
    }

    if (req.method === 'GET' && url.pathname === '/api/social/people') {
      const session=findSession(store,readAuthToken(req));
      const user=ensureMarketplaceUser(store,session,res);
      if(!user)return;
      const query=url.searchParams.get('q')||'';
      if(!require('./people-search').normalizePeopleQuery(query)||[...url.searchParams.keys()].some(key=>!['q','limit'].includes(key))){sendJson(res,400,{code:'people_search_invalid'});return;}
      if(!postgresStore?.readPeopleSearch){sendJson(res,503,{code:'people_search_unavailable'});return;}
      try{sendJson(res,200,await postgresStore.readPeopleSearch(user.username,{query,limit:url.searchParams.get('limit')}),{'Cache-Control':'private, no-store','Vary':'Cookie, Authorization'});}
      catch{sendJson(res,503,{code:'people_search_unavailable'});}return;
    }
    if (req.method === "GET" && url.pathname === "/api/social/suggestions") {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.readUserFollowSuggestions) {
        sendJson(res, 503, { error: "Social graph haipatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 12) || 12, 30));
      const suggestions = await postgresStore.readUserFollowSuggestions(user.username, { limit });
      await recordSocialAggregate("suggested_follow_impression", {
        source: "profile_suggestions",
        count: suggestions.items.length
      });
      sendJson(res, 200, suggestions, { "Cache-Control": "private, no-store" });
      return;
    }

    const socialVisibilityMatch = url.pathname.match(/^\/api\/social\/content\/(product|reel|review)\/([^/]+)\/visibility$/);
    if (req.method === "PATCH" && socialVisibilityMatch) {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.setPublicContentVisibility) {
        sendJson(res, 503, { error: "Content visibility haipatikani kwa sasa.", code: "content_visibility_unavailable" });
        return;
      }
      const contentType = socialVisibilityMatch[1];
      const contentId = sanitizePlainText(decodeURIComponent(socialVisibilityMatch[2] || ""), 80);
      const payload = await collectBody(req);
      const visibility = String(payload?.visibility || "").trim().toLowerCase();
      if (!ALLOWED_CONTENT_VISIBILITY.includes(visibility)) {
        sendJson(res, 400, { error: "Content visibility si sahihi.", code: "invalid_visibility" });
        return;
      }
      const result = await postgresStore.setPublicContentVisibility(
        user.username,
        contentType,
        contentId,
        visibility
      );
      if (!result.updated) {
        const status = result.code === "content_not_found" ? 404 : result.code === "content_type_mismatch" ? 409 : 400;
        sendJson(res, status, { error: "Content visibility haikubadilika.", code: result.code });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: "content_visibility_changed", username: user.username,
        contentType, contentId, visibility
      });
      if (contentType === "product" || contentType === "reel") {
        await deleteCachePrefix("products:v1:");
      }
      sendJson(res, 200, { ok: true, ...result }, { "Cache-Control": "private, no-store" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/social/follows") {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.readUserFollowPage) {
        sendJson(res, 503, { error: "Social graph haipatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const direction = String(url.searchParams.get("direction") || "following").toLowerCase() === "followers" ? "followers" : "following";
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 30) || 30, 100));
      const rawCursor = String(url.searchParams.get("cursor") || "").trim();
      const separator = rawCursor.lastIndexOf("|");
      const cursorTime = separator > 0 ? rawCursor.slice(0, separator) : "";
      const cursorUsername = separator > 0 ? normalizeIdentifier(rawCursor.slice(separator + 1), 40) : "";
      if (rawCursor && (separator <= 0 || !cursorUsername || Number.isNaN(new Date(cursorTime).getTime()))) {
        sendJson(res, 400, { error: "Cursor si sahihi.", code: "invalid_social_cursor" });
        return;
      }
      const page = await postgresStore.readUserFollowPage(user.username, {
        viewerUsername: user.username,
        direction,
        limit,
        cursorTime,
        cursorUsername
      });
      sendJson(res, 200, page, { "Cache-Control": "private, no-store" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/social/follows/import") {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.importUserFollows) {
        sendJson(res, 503, { error: "Social graph haipatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const payload = await collectBody(req);
      const usernames = Array.isArray(payload?.usernames)
        ? payload.usernames.map((value) => normalizeIdentifier(value, 40)).filter(Boolean).slice(0, 100)
        : [];
      const result = await postgresStore.importUserFollows(user.username, usernames);
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: "person_follows_migrated", username: user.username, imported: result.imported
      });
      sendJson(res, 200, { ok: true, ...result }, { "Cache-Control": "private, no-store" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/social/blocks") {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.readUserBlockedPage) {
        sendJson(res, 503, { error: "Blocked people hawapatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const limit = Math.max(1, Math.min(Number(url.searchParams.get("limit") || 30) || 30, 100));
      const rawCursor = String(url.searchParams.get("cursor") || "").trim();
      const separator = rawCursor.lastIndexOf("|");
      const cursorTime = separator > 0 ? rawCursor.slice(0, separator) : "";
      const cursorUsername = separator > 0 ? normalizeIdentifier(rawCursor.slice(separator + 1), 40) : "";
      if (rawCursor && (separator <= 0 || !cursorUsername || Number.isNaN(new Date(cursorTime).getTime()))) {
        sendJson(res, 400, { error: "Cursor si sahihi.", code: "invalid_social_cursor" });
        return;
      }
      const page = await postgresStore.readUserBlockedPage(user.username, {
        limit,
        cursorTime,
        cursorUsername
      });
      sendJson(res, 200, page, { "Cache-Control": "private, no-store" });
      return;
    }

    const socialFollowMatch = url.pathname.match(/^\/api\/social\/follows\/([^/]+)$/);
    if ((req.method === "PUT" || req.method === "DELETE") && socialFollowMatch) {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.setUserFollow) {
        sendJson(res, 503, { error: "Social graph haipatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const followedUsername = normalizeIdentifier(decodeURIComponent(socialFollowMatch[1] || ""), 40);
      if (!followedUsername || followedUsername === user.username) {
        sendJson(res, 400, { error: "Huwezi kujifuata mwenyewe.", code: "invalid_follow" });
        return;
      }
      const following = req.method === "PUT";
      const payload = following ? await collectBody(req) : {};
      const source = normalizeIdentifier(payload?.source || "", 40);
      const result = await postgresStore.setUserFollow(user.username, followedUsername, following);
      if (!result.updated) {
        const status = result.code === "user_not_found" ? 404 : (result.code === "follow_blocked" ? 409 : 400);
        sendJson(res, status, { error: result.code === "follow_blocked" ? "Relationship hii imezuiwa." : "Follow haikukamilika.", code: result.code });
        return;
      }
      if (result.changed !== false) {
        await recordSocialAggregate(following ? "follow_created" : "follow_removed", {
          source: source === "suggested_follow" ? "suggested_follow" : "organic"
        });
        if (following && source === "suggested_follow") {
          await recordSocialAggregate("suggested_follow_accept", { source: "profile_suggestions" });
        }
        if (following && result.notification) {
          await emitAuthorizedNotification(result.notification);
        }
        dispatchBusinessIntelligenceEvent({
          event: following ? "person_followed" : "person_unfollowed",
          req,
          session,
          sellerId: followedUsername,
          context: { followedUserId: followedUsername, source: source || "organic" }
        });
      }
      const { notification: _notification, ...publicResult } = result;
      sendJson(res, 200, { ok: true, followedUsername, ...publicResult }, { "Cache-Control": "private, no-store" });
      return;
    }

    const socialBlockMatch = url.pathname.match(/^\/api\/social\/blocks\/([^/]+)$/);
    if ((req.method === "PUT" || req.method === "DELETE") && socialBlockMatch) {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) return;
      if (!postgresStore?.setUserBlock) {
        sendJson(res, 503, { error: "Social graph haipatikani kwa sasa.", code: "social_graph_unavailable" });
        return;
      }
      const blockedUsername = normalizeIdentifier(decodeURIComponent(socialBlockMatch[1] || ""), 40);
      if (!blockedUsername || blockedUsername === user.username) {
        sendJson(res, 400, { error: "Huwezi kujizuia mwenyewe.", code: "invalid_block" });
        return;
      }
      const blocked = req.method === "PUT";
      if (blocked) await collectBody(req);
      const result = await postgresStore.setUserBlock(user.username, blockedUsername, blocked);
      if (!result.updated) {
        sendJson(res, result.code === "user_not_found" ? 404 : 400, { error: "Block haikukamilika.", code: result.code });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: blocked ? "user_blocked" : "user_unblocked", username: user.username,
        blockedUsername
      });
      sendJson(res, 200, { ok: true, blockedUsername, blocked }, { "Cache-Control": "private, no-store" });
      return;
    }
    if (url.pathname.startsWith("/api/media/legacy-public/") && await handleLegacyPublicMedia(req, res, url.pathname)) return;

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname === "/__winga-image__") {
      const target = resolveProxyImageTarget(url.searchParams.get("u") || "", req);
      if (target && await handleLegacyUploadCompatibility(req, res, "/uploads/" + path.basename(target.filePath))) return;
      if (!target || MEDIA_STORAGE_POLICY.remoteOnly || !fs.existsSync(target.filePath)) {
        sendJson(res, 404, { error: "Picha haijapatikana." }, { "Cache-Control": "private, no-store" });
        return;
      }

      res.writeHead(200, buildPublicImageHeaders(target.filePath, target.contentType, req, "public, max-age=31536000, immutable"));
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(target.filePath).pipe(res);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && url.pathname.startsWith("/uploads/")) {
      if (await handleLegacyUploadCompatibility(req, res, url.pathname)) return;
      const filePath = getLocalUploadFilePath(url.pathname);
      if (MEDIA_STORAGE_POLICY.remoteOnly || !filePath || !filePath.startsWith(UPLOADS_DIR) || !fs.existsSync(filePath)) {
        sendJson(res, 404, { error: "Picha haijapatikana." }, { "Cache-Control": "private, no-store" });
        return;
      }

      const extension = path.extname(filePath).toLowerCase();
      const contentTypes = {
        ".jpg": "image/jpeg",
        ".jpeg": "image/jpeg",
        ".png": "image/png",
        ".webp": "image/webp",
        ".avif": "image/avif",
        ".gif": "image/gif"
      };

      res.writeHead(200, buildPublicImageHeaders(filePath, contentTypes[extension] || "application/octet-stream", req));
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    if ((req.method === "GET" || req.method === "HEAD") && ["/share-og.svg", "/winga-icon.svg", "/winga-maskable-icon.svg"].includes(url.pathname)) {
      const filePath = path.join(PUBLIC_DIR, path.basename(url.pathname));
      if (!filePath.startsWith(PUBLIC_DIR) || !fs.existsSync(filePath)) {
        sendJson(res, 404, { error: "Asset haijapatikana." });
        return;
      }
      res.writeHead(200, buildSecurityHeaders(200, {
        "Content-Type": "image/svg+xml",
        "Cache-Control": "public, max-age=3600"
      }, req));
      if (req.method === "HEAD") {
        res.end();
        return;
      }
      fs.createReadStream(filePath).pipe(res);
      return;
    }

    const productDeepLinkMatch = url.pathname.match(/^\/product\/([^/]+)\/?$/);
    if (req.method === "GET" && productDeepLinkMatch) {
      const target = require('../src/growth/contract').parseDestination(url.href,url.origin);
      const productId = target?.id || '';
      const origin = getPublicRequestOrigin(req);
      const assetOrigin = getProductShareAssetOrigin(req);
      const canonicalUrl = `${origin}/product/${encodeURIComponent(productId)}`;
      const foundProduct = productId && postgresStore?.readProductsPage
        ? (await postgresStore.readProductsPage({ productId, limit: 1 })).items?.[0]
        : productId ? getProductById(store, productId) : null;
      const owner = foundProduct ? getUserByUsername(store,foundProduct.uploadedBy) : null;
      const previewViewer = findSession(store,readAuthToken(req));
      const blockedOwners = previewViewer?.username && postgresStore?.readUserBlockRelationships
        ? new Set(await postgresStore.readUserBlockRelationships(previewViewer.username)) : new Set();
      const publicEligible = foundProduct?.status === 'approved' && (foundProduct.visibility || 'public') === 'public'
        && owner?.status === 'active' && !blockedOwners.has(foundProduct.uploadedBy);
      const product = publicEligible ? repairNormalizedProductImageState(foundProduct) : null;
      const crawlerRequest = isCrawlerRequest(req);

      if (!product) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "product_deep_link_missing",
          productId,
          crawler: crawlerRequest
        }).catch(() => {});
        const fallbackHtml = buildProductShareHtml({
          title: "Bidhaa haijapatikana | Winga",
          description: "Bidhaa hii haijapatikana kwenye Winga.",
          canonicalUrl,
          imageUrl: ""
        }).replace(/<body>/i, `<body><main style="min-height:100vh;display:flex;align-items:center;justify-content:center;font-family:system-ui,sans-serif;padding:24px;text-align:center;color:#111;"><div><h1>Bidhaa haijapatikana</h1><p>Jaribu product nyingine au rudi Home.</p></div></main>`);
        sendHtml(res, 404, fallbackHtml, req, { "Cache-Control": "no-store" });
        return;
      }

      const shareHtml = buildProductShareHtml({
        title: getProductShareTitle(product),
        description: getProductShareDescription(product),
        canonicalUrl,
        imageUrl: appendImageVersion(
          getProductShareImageUrl(product, origin, assetOrigin),
          getProductShareImageVersion(product)
        )
      });
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "product_deep_link_resolved",
        productId,
        crawler: crawlerRequest
      }).catch(() => {});
      sendHtml(res, 200, shareHtml, req, { "Cache-Control": "no-store" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/bootstrap") {
      logRouteMemoryStage(requestMeta, "before_bootstrap_build");
      const visibleProducts = buildVisibleProducts(store, null);
      const bootstrapPage = paginateProducts(visibleProducts, {
        limit: url.searchParams.get("limit"),
        offset: url.searchParams.get("offset"),
        maxLimit: MAX_BOOTSTRAP_PRODUCT_LIMIT,
        fallbackLimit: DEFAULT_BOOTSTRAP_PRODUCT_LIMIT
      });
      const bootstrapProducts = bootstrapPage.items
        .map(toProductListItem)
        .filter(Boolean);
      logRouteMemoryStage(requestMeta, "after_bootstrap_build", {
        returnedProducts: bootstrapProducts.length,
        totalProducts: bootstrapPage.total
      });
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        returnedProducts: bootstrapProducts.length,
        totalProducts: bootstrapPage.total,
        hasMore: bootstrapPage.hasMore
      });
      sendJson(res, 200, {
        categories: store.categories || [],
        products: bootstrapProducts,
        pagination: {
          offset: bootstrapPage.offset,
          limit: bootstrapPage.limit,
          total: bootstrapPage.total,
          hasMore: bootstrapPage.hasMore
        }
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/messages/stream") {
      // SSE uses the same HttpOnly session cookie as every other browser route.
      // Tokens in URLs leak through history, access logs, and intermediary tooling.
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) {
        return;
      }

      const opsNodeHeaders = OPS_HEALTH_TOKEN && isValidOpsHealthToken(req)
        ? {
            "X-Winga-Ops-Instance": String(process.env.RENDER_INSTANCE_ID || "local"),
            "X-Winga-Ops-Boot": realtimeBootId,
            "X-Winga-Ops-Commit": String(process.env.RENDER_GIT_COMMIT || "local")
          }
        : {};
      res.writeHead(200, buildSecurityHeaders(200, {
        "Content-Type": "text/event-stream",
        "Cache-Control": "no-cache, no-transform",
        "Connection": "keep-alive",
        "X-Accel-Buffering": "no",
        ...opsNodeHeaders
      }, req));
      const client = createAuthorizedRealtimeClient({
        response: res,
        authorize: async () => {
          const current = postgresStore
            ? await postgresStore.readRealtimeSession(token, user.username)
            : findSession(await readStore(["users", "sessions"]), token);
          return Boolean(current && current.username === user.username
            && Number(current.expiresAt) > Date.now()
            && !isRestrictedUserStatus(current.status) && !isStaffRole(current.role));
        },
        onClose: () => removeLiveClient(user.username, client)
      });
      registerLiveClient(user.username, client);
      client.send("welcome", { ok: true, time: new Date().toISOString() });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/users") {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const viewer = session ? getUserByUsername(store, session.username) : null;
      const blockedUsernames = viewer && !isStaffRole(viewer.role) && postgresStore?.readUserBlockRelationships
        ? new Set(await postgresStore.readUserBlockRelationships(viewer.username))
        : new Set();
      sendJson(res, 200, buildVisibleUsers(store, viewer, blockedUsernames));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/users") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_users_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }

      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_users_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      sendJson(
        res,
        200,
        (store.users || []).map((user) => ({
          ...(isAdminSession(session) ? sanitizeAdminUser(user) : sanitizeModeratorUser(user)),
          ...buildAdminUserSummary(store, user)
        }))
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/sessions") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_sessions_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_sessions_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }
      const usernameFilter = normalizeIdentifier(url.searchParams.get("username") || "", 40);
      const activeSessions = (store.sessions || [])
        .filter((item) => Number(item?.expiresAt || 0) >= Date.now())
        .filter((item) => !usernameFilter || normalizeIdentifier(item.username, 40) === usernameFilter)
        .map(sanitizeSessionForAdmin)
        .sort((first, second) => String(second.lastSeenAt || second.createdAt || "").localeCompare(String(first.lastSeenAt || first.createdAt || "")));
      const auditTrail = usernameFilter ? await buildSessionAuditTrail(usernameFilter, { limit: 20 }) : [];
      sendJson(res, 200, {
        items: activeSessions,
        count: activeSessions.length,
        maxActivePerUser: SESSION_MAX_ACTIVE_PER_USER,
        rotationIntervalSeconds: Math.floor(SESSION_ROTATION_INTERVAL_MS / 1000),
        policy: buildSessionPolicyPayload(),
        auditTrail
      });
      return;
    }

    const revokeSessionMatch = url.pathname.match(/^\/api\/admin\/sessions\/([^/]+)$/);
    if (req.method === "DELETE" && revokeSessionMatch) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_session_revoke_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_session_revoke_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }
      const adminUser = getUserByUsername(store, session.username);
      if (!adminUser || !await requireFreshStepUpForSensitiveAction({
        session,
        user: adminUser,
        req,
        res,
        clientIp,
        action: "admin_session_revoke"
      })) {
        return;
      }
      const targetSessionId = sanitizePlainText(decodeURIComponent(revokeSessionMatch[1] || ""), 80);
      const targetSession = (store.sessions || []).find((item) => item.sessionId === targetSessionId);
      if (!targetSession) {
        sendJson(res, 404, { error: "Session haijapatikana.", code: "session_not_found" });
        return;
      }
      if (targetSession.token === token) {
        sendJson(res, 400, { error: "Huwezi kurevoke session unayotumia sasa.", code: "cannot_revoke_current_session" });
        return;
      }
      const revocationNotification = buildSessionSecurityNotification({
            userId: targetSession.username || "",
            title: "Session revoked",
            body: "Moja ya device sessions zako imefungwa na admin kwa usalama.",
            variant: "warning"
      });
      if (postgresStore?.deleteSessionById) {
        await postgresStore.deleteSessionById(targetSessionId, {
          notification: revocationNotification
        });
      } else {
        const nextSessions = (store.sessions || []).filter((item) => item.sessionId !== targetSessionId);
        await writeStoreWithOptions({
          ...store,
          sessions: nextSessions,
          notifications: [
            revocationNotification,
            ...((store.notifications || []).map(normalizeNotificationRecord))
          ]
        }, {
          skipBackup: true
        });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_session_revoked",
        adminUsername: session.username,
        targetUserId: targetSession.username || "",
        sessionId: targetSessionId
      });
      dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
        event: "admin_session_revoked",
        userId: targetSession.username || "",
        session: targetSession,
        req,
        metadata: {
          adminUsername: session.username,
          route: "admin_session_revoke"
        }
      }));
      sendJson(res, 200, { ok: true, revokedSessionId: targetSessionId });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/reports") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_reports_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_reports_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      const statusFilter = url.searchParams.get("status") || "";
      const reports = (store.reports || [])
        .map(normalizeReportRecord)
        .filter((report) => !statusFilter || report.status === statusFilter);
      let sharedIds=[];
      try {
        if(postgresStore?.readConversationReportFlags)
          sharedIds=await postgresStore.readConversationReportFlags({owner:session.username,token,deviceId:session.sessionId});
      }catch(error){
        if(![401,403].includes(error.status))throw error;
        sendJson(res,error.status,{code:"conversation_report_rejected"},{"Cache-Control":"private, no-store"});return;
      }
      const shared=new Set(sharedIds);
      sendJson(res, 200, reports.map(report=>({...report,hasSharedEvidence:shared.has(report.id)})),{"Cache-Control":"private, no-store"});
      return;
    }

    if(req.method==="POST" && ["/api/messages/reports/files","/api/admin/reports/files"].includes(url.pathname)) {
      const token=readAuthToken(req),session=findSession(store,token);
      const user=ensureMarketplaceUser(store,session,res);if(!user)return;
      if(!postgresStore?.prepareReportFile||!encryptedMediaEnabled()) {
        sendJson(res,503,{code:'conversation_report_files_unavailable'},{'Cache-Control':'private, no-store'});return;
      }
      try {
        const uploading=url.pathname==='/api/messages/reports/files';
        const payload=await collectBody(req,{maxBytes:uploading?3*1024*1024:4096});
        const api=createReportFileApi({store:postgresStore,storage:getReportFileStorage()});
        const context={owner:user.username,token,deviceId:session.sessionId};
        const result=uploading?await api.upload(context,payload):await api.download(context,payload);
        sendJson(res,200,result,{'Cache-Control':'private, no-store'});
      }catch(error){
        const status=[400,401,403,404,409,413,503].includes(error.status)?error.status:503;
        sendJson(res,status,{code:'conversation_report_file_rejected'},{'Cache-Control':'private, no-store'});
      }
      return;
    }

    if(req.method==="POST" && ["/api/messages/reports","/api/admin/reports/evidence"].includes(url.pathname)) {
      const token=readAuthToken(req),session=findSession(store,token);
      const user=ensureMarketplaceUser(store,session,res);if(!user)return;
      if(!postgresStore?.submitConversationReport){sendJson(res,503,{code:"conversation_reports_unavailable"},{"Cache-Control":"no-store"});return;}
      const context={owner:user.username,token,deviceId:session.sessionId};
      try {
        const payload=await collectBody(req,{maxBytes:65536});
        const result=url.pathname==="/api/messages/reports"
          ?await postgresStore.submitConversationReport(context,payload)
          :await postgresStore.readConversationReportEvidence(context,payload);
        sendJson(res,200,result,{"Cache-Control":"private, no-store"});
      }catch(error){
        if(![400,401,403,404,409,413].includes(error.status))throw error;
        sendJson(res,error.status,{code:"conversation_report_rejected"},{"Cache-Control":"private, no-store"});
      }
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/moderation-actions") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "moderation_actions_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "moderation_actions_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      sendJson(res, 200, (store.moderationActions || []).map(normalizeModerationActionRecord));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/ops/summary") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_ops_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_ops_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      sendJson(res, 200, await buildOpsSummary(),{'Cache-Control':'private, no-store'});
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/ops/intelligence-queue") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session ? "Hii area ni ya admin tu." : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_ops_queue_denied",
          username: session?.username || "",
          reason: session ? "insufficient_role" : "missing_or_invalid_session"
        });
        return;
      }
      if (!postgresStore?.readIntelligenceQueueJobs) {
        sendJson(res, 503, { error: "Durable intelligence queue is unavailable." });
        return;
      }
      const statuses = String(url.searchParams.get("status") || "failed,dead")
        .split(",")
        .map((status) => status.trim())
        .filter(Boolean);
      const limit = Number.parseInt(url.searchParams.get("limit"), 10) || 50;
      const cursor = Number.parseInt(url.searchParams.get("cursor"), 10) || 0;
      sendJson(res, 200, await postgresStore.readIntelligenceQueueJobs({ statuses, limit, cursor }), {
        "Cache-Control": "no-store"
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/ops/intelligence-queue/retry") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session ? "Hii area ni ya admin tu." : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_ops_queue_retry_denied",
          username: session?.username || "",
          reason: session ? "insufficient_role" : "missing_or_invalid_session"
        });
        return;
      }
      if (!postgresStore?.retryIntelligenceQueueItems) {
        sendJson(res, 503, { error: "Durable intelligence queue is unavailable." });
        return;
      }
      const payload = await collectBody(req);
      const queueIds = normalizeQueueRecoveryIds(payload);
      if (!queueIds.length) {
        sendJson(res, 400, { error: "queueIds must include at least one valid queue id." });
        return;
      }
      const result = await postgresStore.retryIntelligenceQueueItems(queueIds);
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_ops_queue_retry",
        username: session.username,
        statusCode: 200,
        requestId: requestMeta.requestId,
        details: result
      });
      sendJson(res, 200, result, { "Cache-Control": "no-store" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/admin/ops/intelligence-queue/dead") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session ? "Hii area ni ya admin tu." : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_ops_queue_dead_denied",
          username: session?.username || "",
          reason: session ? "insufficient_role" : "missing_or_invalid_session"
        });
        return;
      }
      if (!postgresStore?.markIntelligenceQueueItemsDead) {
        sendJson(res, 503, { error: "Durable intelligence queue is unavailable." });
        return;
      }
      const payload = await collectBody(req);
      const queueIds = normalizeQueueRecoveryIds(payload);
      if (!queueIds.length) {
        sendJson(res, 400, { error: "queueIds must include at least one valid queue id." });
        return;
      }
      const result = await postgresStore.markIntelligenceQueueItemsDead(queueIds, payload?.reason);
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_ops_queue_mark_dead",
        username: session.username,
        statusCode: 200,
        requestId: requestMeta.requestId,
        details: result
      });
      sendJson(res, 200, result, { "Cache-Control": "no-store" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/messages") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_messages_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_messages_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }
      sendJson(res, 200, buildAdminMessageThreadSummaries(store));
      return;
    }

    if (req.method === "POST" && /^\/api\/admin\/messages\/[^/]+\/review$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session
          ? "Message review inaruhusiwa kwa admin mkuu tu."
          : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_message_review_denied",
          username: session?.username || "",
          reason: !session ? "missing_or_invalid_session" : "insufficient_role"
        });
        return;
      }

      const conversationId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[4] || ""), 160);
      const payload = await collectBody(req);
      const requiresReason = normalizeAppSettings(store.settings || DEFAULT_APP_SETTINGS).messageReviewRequiresReason !== false;
      const reason = sanitizePlainText(payload?.reason, 240);
      if (requiresReason && !reason) {
        sendJson(res, 400, { error: "Weka sababu ya kufungua message content." });
        return;
      }

      const review = buildAdminMessageReviewDetails(store, conversationId, reason, session.username);
      if (!review) {
        sendJson(res, 404, { error: "Conversation haijapatikana." });
        return;
      }

      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_message_thread_viewed",
        adminUsername: session.username,
        conversationId,
        reason,
        messageCount: review.messages.length,
        participants: {
          senderId: review.participants?.sender?.username || "",
          receiverId: review.participants?.receiver?.username || ""
        }
      });
      sendJson(res, 200, review);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/settings") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session
          ? "Admin settings ni za admin mkuu tu."
          : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_settings_denied",
          username: session?.username || "",
          reason: !session ? "missing_or_invalid_session" : "insufficient_role"
        });
        return;
      }
      sendJson(res, 200, buildPublicAppSettings(store.settings || DEFAULT_APP_SETTINGS));
      return;
    }

    if (req.method === "PATCH" && url.pathname === "/api/admin/settings") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session
          ? "Admin settings ni za admin mkuu tu."
          : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_settings_denied",
          username: session?.username || "",
          reason: !session ? "missing_or_invalid_session" : "insufficient_role"
        });
        return;
      }

      const payload = await collectBody(req);
      const validationError = validateAppSettingsPayload(payload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }

      const nextSettings = normalizeAppSettings({
        ...(store.settings || DEFAULT_APP_SETTINGS),
        ...(typeof payload.heroSectionVisible === "boolean" ? { heroSectionVisible: payload.heroSectionVisible } : {}),
        ...(typeof payload.standaloneShowcaseVisible === "boolean" ? { standaloneShowcaseVisible: payload.standaloneShowcaseVisible } : {}),
        ...(typeof payload.splashScreenVisible === "boolean" ? { splashScreenVisible: payload.splashScreenVisible } : {}),
        ...(typeof payload.requireExplicitSignOut === "boolean" ? { requireExplicitSignOut: payload.requireExplicitSignOut } : {}),
        ...(typeof payload.messageReviewRequiresReason === "boolean" ? { messageReviewRequiresReason: payload.messageReviewRequiresReason } : {}),
        ...(Object.prototype.hasOwnProperty.call(payload, "sessionExpiryMinutes") ? { sessionExpiryMinutes: Number.parseInt(payload.sessionExpiryMinutes, 10) } : {}),
        ...(Object.prototype.hasOwnProperty.call(payload, "cachePolicy") ? { cachePolicy: sanitizePlainText(payload.cachePolicy, 24).toLowerCase() } : {}),
        updatedAt: new Date().toISOString(),
        updatedBy: session.username
      });

      const nextStore = {
        ...store,
        settings: nextSettings
      };
      if (postgresStore?.saveAppSettings) {
        await postgresStore.saveAppSettings(nextSettings);
      } else {
        await writeStore(nextStore);
      }
      store = nextStore;

      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "app_settings_updated",
        adminUsername: session.username,
        settings: buildPublicAppSettings(nextSettings)
      });
      sendJson(res, 200, buildPublicAppSettings(nextSettings));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/categories") {
      sendJson(res, 200, store.categories || mergeCategories());
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/settings") {
      sendJson(res, 200, buildPublicAppSettings(store.settings || DEFAULT_APP_SETTINGS));
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/users") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, 403, "Action hii inahitaji admin.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_users_bulk_save_denied",
          username: session?.username || ""
        });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_users_bulk_save_retired",
        username: session.username
      });
      sendJson(res, 410, {
        error: "Bulk user replacement imeondolewa. Tumia endpoint ya profile au moderation yenye atomic update.",
        code: "bulk_user_replace_retired"
      });
      return;
    }

    if (req.method === "POST" && /^\/api\/admin\/users\/[^/]+\/investigation$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !isAdminSession(session)) {
        await denyJson(res, session ? 403 : 401, session
          ? "Fraud review inaruhusiwa kwa admin mkuu tu."
          : "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "user_investigation_denied",
          username: session?.username || "",
          reason: !session ? "missing_or_invalid_session" : "insufficient_role"
        });
        return;
      }

      const targetUsername = normalizeIdentifier(decodeURIComponent(url.pathname.split("/")[4] || ""), 40);
      const payload = await collectBody(req);
      const validationError = validateInvestigationRequestPayload(payload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }

      const targetUser = getUserByUsername(store, targetUsername);
      if (!targetUser) {
        sendJson(res, 404, { error: "User hakupatikana." });
        return;
      }

      const now = new Date().toISOString();
      const reason = sanitizePlainText(payload.reason, 240);
      const investigation = await buildAdminUserInvestigation(store, targetUser, { reason });
      await appendAuditLog({
        time: now,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "user_investigation_viewed",
        adminUsername: session.username,
        username: session.username,
        targetUserId: targetUsername,
        reason,
        actionType: "fraud_review"
      });
      sendJson(res, 200, investigation);
      return;
    }

    if (req.method === "PATCH" && /^\/api\/admin\/users\/[^/]+\/moderation$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session || !canModerateSession(session)) {
        await denyJson(res, 403, "Action hii inahitaji admin au moderator.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "user_moderation_denied",
          username: session?.username || "",
          reason: !session ? "missing_or_invalid_session" : "insufficient_role"
        });
        return;
      }

      const targetUsername = normalizeIdentifier(decodeURIComponent(url.pathname.split("/")[4] || ""), 40);
      const payload = await collectBody(req);
      const validationError = validateUserModerationPayload(payload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }

      if (targetUsername === getAdminSeedIdentity().username) {
        sendJson(res, 400, { error: "Admin mkuu hawezi kubadilishwa status hapa." });
        return;
      }

      const targetUser = getUserByUsername(store, targetUsername);
      if (!targetUser) {
        sendJson(res, 404, { error: "User hakupatikana." });
        return;
      }

      const requestedStatusChange = typeof payload.status === "string" && payload.status !== targetUser.status;
      const requestedVerificationUpdate = Boolean(payload.verificationStatus) || typeof payload.verifiedSeller === "boolean";
      const requestedRoleChange = typeof payload.role === "string" && payload.role.trim() && payload.role.trim().toLowerCase() !== targetUser.role;
      const requestedDelete = payload.deleteUser === true;
      const requiresAdminStepUp = isAdminSession(session)
        && (requestedStatusChange || requestedRoleChange || requestedDelete);
      if (requiresAdminStepUp) {
        const adminUser = getUserByUsername(store, session.username);
        const sensitiveAction = requestedDelete
          ? "admin_user_delete"
          : requestedRoleChange
            ? "admin_user_role_change"
            : "admin_user_status_change";
        if (!adminUser || !await requireFreshStepUpForSensitiveAction({
          session,
          user: adminUser,
          req,
          res,
          clientIp,
          action: sensitiveAction
        })) {
          return;
        }
      }
      if (requestedVerificationUpdate && !canCreateMarketplaceSupply(targetUser.role)) {
        sendJson(res, 400, { error: "Selling verification review inaruhusiwa kwa Winga accounts tu." });
        return;
      }
      const hasVerificationRequest = Boolean(
        targetUser.verificationSubmittedAt
        || targetUser.identityDocumentImage
        || targetUser.identityDocumentNumber
      );
      if (requestedVerificationUpdate && payload.verifiedSeller === true && !hasVerificationRequest) {
        sendJson(res, 400, { error: "Account hii haijawasilisha selling verification request." });
        return;
      }
      if (!isAdminSession(session) && (requestedStatusChange || requestedRoleChange || requestedDelete)) {
        await denyJson(res, 403, "Moderator anaweza kureview verification tu. Kususpend au kuban ni admin pekee.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "user_moderation_denied",
          username: session.username,
          targetUserId: targetUsername,
          reason: requestedRoleChange || requestedDelete ? "moderator_role_or_delete_blocked" : "moderator_status_change_blocked"
        });
        return;
      }
      if (!isAdminSession(session) && !requestedVerificationUpdate) {
        await denyJson(res, 403, "Moderator anaweza kupokea malalamiko na kureview verification ya user mpya tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "user_moderation_denied",
          username: session.username,
          targetUserId: targetUsername,
          reason: "moderator_invalid_action"
        });
        return;
      }
      if (requestedDelete && !isNonEmptyString(payload.reason, 3, 120)) {
        sendJson(res, 400, { error: "Weka sababu ya kufuta akaunti." });
        return;
      }
      if (requestedRoleChange && !["buyer", "seller"].includes(String(payload.role || "").trim().toLowerCase())) {
        sendJson(res, 400, { error: "Role ya user si sahihi." });
        return;
      }

      const now = new Date().toISOString();
      const nextVerificationStatus = payload.verificationStatus
        || (typeof payload.verifiedSeller === "boolean"
          ? (payload.verifiedSeller ? "verified" : (targetUser.verificationStatus === "verified" ? "pending" : targetUser.verificationStatus || "unverified"))
          : targetUser.verificationStatus);
      const nextRole = requestedRoleChange ? String(payload.role || "").trim().toLowerCase() : targetUser.role;
      const nextStatus = requestedDelete ? "deactivated" : (requestedStatusChange ? payload.status : targetUser.status);
      const roleResetFields = requestedRoleChange ? (nextRole === "buyer"
        ? {
          verifiedSeller: false,
          verificationStatus: "",
          verificationSubmittedAt: null,
          identityDocumentType: "",
          identityDocumentNumber: "",
          identityDocumentImage: "",
          nationalId: null,
          primaryCategory: ""
        }
        : {
          verifiedSeller: false,
          verificationStatus: "unverified",
          verificationSubmittedAt: targetUser.verificationSubmittedAt || null
        }) : {};
      const updatedUser = normalizeUserRecord({
        ...targetUser,
        role: nextRole,
        status: nextStatus,
        moderationReason: requestedDelete
          ? (payload.reason || "deleted_by_admin")
          : (requestedStatusChange ? (payload.reason || "") : (payload.reason || targetUser.moderationReason || "")),
        moderationNote: payload.note || targetUser.moderationNote || "",
        verifiedSeller: typeof payload.verifiedSeller === "boolean"
          ? payload.verifiedSeller
          : nextVerificationStatus === "verified",
        verificationStatus: nextVerificationStatus || targetUser.verificationStatus || "",
        moderatedAt: now,
        moderatedBy: session.username,
        updatedAt: now,
        ...roleResetFields
      });

      const users = (store.users || []).map((user) => user.username === targetUsername ? updatedUser : user);
      const sessions = (store.sessions || []).filter((item) => {
        if (item.username !== targetUsername) return true;
        return !isRestrictedUserStatus(updatedUser.status);
      });
      const products = (store.products || []).map((product) => {
        if (product.uploadedBy !== targetUsername) {
          return product;
        }
        if (requestedStatusChange && (updatedUser.status === "banned" || updatedUser.status === "deactivated")) {
          return {
            ...product,
            status: "rejected",
            moderationNote: `Listing hidden after account ${updatedUser.status}.`,
            moderatedAt: now,
            moderatedBy: session.username,
            updatedAt: now
          };
        }
        return product;
      });
      const moderationNotification = normalizeNotificationRecord({
        userId: targetUsername,
        type: "message",
        variant: nextStatus === "deactivated" || nextStatus === "banned" || nextStatus === "suspended" ? "warning" : "info",
        title: requestedDelete ? "Akaunti imeondolewa" : (requestedRoleChange ? "Role ya akaunti imebadilishwa" : "Akaunti imesasishwa"),
        body: requestedDelete
          ? `Akaunti yako imeondolewa na admin ${session.username}. Sababu: ${payload.reason || "N/A"}`
          : `Admin ${session.username} amesasisha akaunti yako. Status: ${nextStatus}.`,
        conversationId: "",
        isRead: false,
        createdAt: now
      });
      const moderationAction = normalizeModerationActionRecord({
        adminUsername: session.username,
        actionType: requestedDelete
          ? "user_deleted"
          : requestedRoleChange
            ? `user_role_${nextRole}`
            : requestedStatusChange
            ? `user_${payload.status}`
            : `user_verification_${updatedUser.verificationStatus || "unverified"}`,
        targetUserId: targetUsername,
        reason: payload.reason || updatedUser.verificationStatus || "",
        note: payload.note || "",
        createdAt: now
      });

      if (postgresStore?.updateUserRecord) {
        const userResult = await postgresStore.updateUserRecord(updatedUser, {
          expectedRowVersion: Number(targetUser.rowVersion || 0),
          revokeSessions: isRestrictedUserStatus(updatedUser.status),
          hideProducts: requestedStatusChange && ["banned", "deactivated"].includes(updatedUser.status),
          productModerationNote: `Listing hidden after account ${updatedUser.status}.`,
          notification: moderationNotification,
          moderationAction
        });
        if (!userResult.updated) {
          sendJson(res, 409, {
            error: "User amebadilika wakati wa moderation. Refresh kabla ya kuendelea.",
            code: "user_state_conflict"
          });
          return;
        }
        updatedUser.rowVersion = userResult.rowVersion;
      } else {
        await writeStore({
          ...store,
          users,
          products,
          sessions,
          notifications: [moderationNotification, ...((store.notifications || []).map(normalizeNotificationRecord))],
          moderationActions: [moderationAction, ...((store.moderationActions || []).map(normalizeModerationActionRecord))]
        });
      }
      await appendAuditLog({
        time: now,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "user_moderated",
        adminUsername: session.username,
        targetUserId: targetUsername,
        status: updatedUser.status,
        role: updatedUser.role,
        reason: payload.reason || updatedUser.verificationStatus || ""
      });
      emitLiveEvent(targetUsername, "notification", { notification: moderationNotification });
      sendJson(res, 200, sanitizeAdminUser(updatedUser));
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/products") {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const viewer = session ? getUserByUsername(store, session.username) : null;
      const requestedLimit = Number.parseInt(url.searchParams.get("limit"), 10);
      const requestedPage = Number.parseInt(url.searchParams.get("page"), 10);
      const requestedCursor = String(url.searchParams.get("cursor") || "").trim();
      const requestedQuery = String(url.searchParams.get("q") || "").trim().slice(0, 120);
      const requestedCategory = String(url.searchParams.get("category") || "").trim().slice(0, 80);
      const requestedSeller = String(url.searchParams.get("seller") || "").trim().slice(0, 80);
      const requestedProductId = String(url.searchParams.get("productId") || "").trim();
      if(requestedProductId&&!/^[A-Za-z0-9._:-]{1,128}$/.test(requestedProductId)){sendJson(res,400,{code:"invalid_product_reference"});return;}
      const pageLimit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), MAX_API_PRODUCT_LIMIT)
        : 12;
      const safePage = Number.isFinite(requestedPage) && requestedPage > 0 ? Math.floor(requestedPage) : 1;
      const isStaffViewer = Boolean(viewer && isStaffRole(viewer.role));

      logRouteMemoryStage(requestMeta, "before_product_list_build", {
        limit: pageLimit,
        page: safePage,
        cursor: requestedCursor
      });

      if (postgresStore?.readProductsPage) {
        const readProductPage = () => postgresStore.readProductsPage({
          limit: pageLimit,
          page: safePage,
          cursor: requestedCursor,
          query: requestedQuery,
          category: requestedCategory,
          seller: requestedSeller,
          productId: requestedProductId,
          maxLimit: MAX_API_PRODUCT_LIMIT,
          viewerUsername: viewer?.username || "",
          isStaffViewer,
          usePrimary: Boolean(viewer)
        });
        const publicCacheKey = `products:v1:${crypto.createHash("sha256").update(JSON.stringify({
          limit: pageLimit,
          page: safePage,
          cursor: requestedCursor,
          query: requestedQuery,
          category: requestedCategory,
          seller: requestedSeller,
          productId: requestedProductId
        })).digest("hex")}`;
        const pageData = token
          ? await readProductPage()
          : await getOrSetCache(publicCacheKey, PUBLIC_PRODUCT_CACHE_TTL_SECONDS, readProductPage);
        scheduleProductImageMetadataBackfill(pageData.items);
        const visibleProducts = (Array.isArray(pageData.items) ? pageData.items : [])
          .map((product) => sanitizeVisibleProduct(product, viewer, store))
          .filter(Boolean);
        const payload = {
          items: visibleProducts,
          nextCursor: String(pageData.nextCursor || ""),
          hasMore: Boolean(pageData.hasMore),
          total: Number(pageData.total || 0),
          page: Number(pageData.page || safePage),
          limit: Number(pageData.limit || pageLimit)
        };
        logRouteMemoryStage(requestMeta, "after_product_list_build", {
          returnedProducts: visibleProducts.length,
          totalProducts: payload.total,
          hasMore: payload.hasMore
        });
        requestMeta.statusCode = 200;
        logRouteSummary(requestMeta, {
          returnedProducts: visibleProducts.length,
          totalProducts: payload.total,
          hasMore: payload.hasMore
        });
        sendJson(res, 200, payload);
        return;
      }

      const visibleProducts = buildVisibleProducts(store, viewer).filter((product) => {
        if(requestedProductId&&product.id!==requestedProductId)return false;
        if (requestedSeller && String(product?.uploadedBy || "") !== requestedSeller) {
          return false;
        }
        if (
          requestedCategory
          && requestedCategory !== "all"
          && String(product?.category || "") !== requestedCategory
          && !String(product?.category || "").startsWith(`${requestedCategory}-`)
        ) {
          return false;
        }
        if (requestedQuery) {
          const haystack = [
            product?.name,
            product?.shop,
            product?.uploadedBy,
            product?.category
          ].map((value) => String(value || "").toLowerCase()).join(" ");
          if (!haystack.includes(requestedQuery.toLowerCase())) {
            return false;
          }
        }
        return true;
      });
      const fallbackCursorIndex = requestedCursor
        ? visibleProducts.findIndex((product) => `${product.createdAt || ""}|${product.id || ""}` === requestedCursor)
        : -1;
      const fallbackPagination = requestedCursor && fallbackCursorIndex >= 0
        ? (() => {
            const cursorOffset = fallbackCursorIndex + 1;
            const items = visibleProducts.slice(cursorOffset, cursorOffset + pageLimit);
            const lastItem = items[items.length - 1] || null;
            return {
              items,
              total: visibleProducts.length,
              hasMore: cursorOffset + items.length < visibleProducts.length,
              nextCursor: cursorOffset + items.length < visibleProducts.length && lastItem?.createdAt && lastItem?.id
                ? `${lastItem.createdAt}|${lastItem.id}`
                : ""
            };
          })()
        : paginateProducts(visibleProducts, {
            limit: pageLimit,
            offset: Math.max(0, (safePage - 1) * pageLimit),
            maxLimit: MAX_API_PRODUCT_LIMIT,
            fallbackLimit: 12
          });
      const fallbackVisibleProducts = (Array.isArray(fallbackPagination.items) ? fallbackPagination.items : [])
        .map((product) => sanitizeVisibleProduct(product, viewer, store))
        .filter(Boolean);
      const fallbackPayload = {
        items: fallbackVisibleProducts,
        nextCursor: String(fallbackPagination.nextCursor || ""),
        hasMore: Boolean(fallbackPagination.hasMore),
        total: Number(fallbackPagination.total || 0),
        page: safePage,
        limit: pageLimit
      };
      logRouteMemoryStage(requestMeta, "after_product_list_build", {
        returnedProducts: fallbackVisibleProducts.length,
        totalProducts: fallbackPayload.total,
        hasMore: fallbackPayload.hasMore
      });
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        returnedProducts: fallbackVisibleProducts.length,
        totalProducts: fallbackPayload.total,
        hasMore: fallbackPayload.hasMore
      });
      sendJson(res, 200, fallbackPayload);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/feed/rediscovery") {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const viewer = session ? getUserByUsername(store, session.username) : null;
      const anonymousReference = sanitizePlainText(req.headers["x-winga-audience-id"] || "", 200);
      const audience = getCommerceAudience(session, anonymousReference);
      const requestedLimit = Number.parseInt(url.searchParams.get("limit"), 10);
      const limit = Number.isFinite(requestedLimit) && requestedLimit > 0
        ? Math.min(Math.floor(requestedLimit), 12)
        : 8;
      if (!audience.audienceKey || !postgresStore?.readRediscoveryProducts) {
        sendJson(res, 200, { items: [], privacy: "audience-keyed", unavailable: !postgresStore?.readRediscoveryProducts }, { "Cache-Control": "private, no-store", "Pragma": "no-cache" });
        return;
      }
      try {
        const items = await postgresStore.readRediscoveryProducts({
          ...audience,
          limit,
          viewerUsername: viewer?.username || ""
        });
        const visibleItems = (Array.isArray(items) ? items : [])
          .map((product) => sanitizeVisibleProduct(product, viewer, store))
          .filter(Boolean);
        scheduleProductImageMetadataBackfill(visibleItems);
        sendJson(res, 200, { items: visibleItems, privacy: "audience-keyed" }, { "Cache-Control": "private, no-store", "Pragma": "no-cache" });
      } catch (error) {
        console.warn("[WINGA] Buyer rediscovery failed open.", error?.message || error);
        sendJson(res, 200, { items: [], privacy: "audience-keyed", unavailable: true }, { "Cache-Control": "private, no-store", "Pragma": "no-cache" });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/signup") {
      logRouteMemoryStage(requestMeta, "before_signup_collect_body");
      const rawPayload = await collectBody(req) || {};
      const requestedRole = typeof rawPayload.role === "string" ? rawPayload.role.trim() : "";
      if (requestedRole && requestedRole !== "buyer" && requestedRole !== "seller") {
        sendJson(res, 403, { error: "Public signup ni ya Winga account ya kawaida; staff hutumia staff access." });
        return;
      }
      const normalizedRole = "buyer";
      const personUsername = sanitizePlainText(rawPayload.username || "", 60)
        || `person-${Date.now()}-${crypto.randomBytes(3).toString("hex")}`;
      const payload = normalizeUserRecord({
        ...stripSignupCategoryFields(rawPayload),
        primaryCategory: "",
        role: normalizedRole,
        username: personUsername,
        fullName: rawPayload.fullName || rawPayload.username || ""
      });
      const users = store.users || [];
      const signupError = validateSignupPayload(payload);

      if (signupError) {
        sendJson(res, 400, { error: signupError });
        return;
      }

      if (users.find((item) => String(item.phoneNumber || "") === payload.phoneNumber)) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "signup_rejected",
          username: payload.username,
          reason: "duplicate_phone"
        });
        sendJson(res, 409, { error: "Namba hiyo ya simu tayari imesajiliwa." });
        return;
      }

      const normalizedIdentity = getNormalizedSignupIdentity(rawPayload).idNumber;
      const identityProvided = Boolean(normalizedIdentity || String(rawPayload.id_type || rawPayload.identityDocumentType || "").trim() || String(rawPayload.id_image || rawPayload.identityDocumentImage || "").trim());
      const normalizedCardNumber = sanitizePlainText(rawPayload.nationalId || "", 40).toUpperCase();
      if (identityProvided && normalizedCardNumber && normalizedIdentity && normalizedCardNumber !== normalizedIdentity) {
        sendJson(res, 400, { error: "The card number and the number you entered do not match. Please enter the same number shown on the card." });
        return;
      }
      if (normalizedIdentity) {
        const duplicateIdentity = users.find((item) =>
          sanitizePlainText(item.nationalId || item.identityDocumentNumber || item.idNumber || "", 40).toUpperCase() === normalizedIdentity
        );
        if (duplicateIdentity) {
          recordAuditLog({
            time: new Date().toISOString(),
            ip: clientIp,
            method: req.method,
            path: url.pathname,
            event: "signup_rejected",
            username: payload.username,
            reason: "duplicate_identity"
          });
          sendJson(res, 409, { error: "This identity number is already registered. Please contact the moderator." });
          return;
        }
      }

      const normalizedPhone = String(payload.phoneNumber || "").replace(/\D/g, "").slice(0, 20);
      const displayName = sanitizePlainText(payload.fullName || payload.username || "", 120);
      const generatedUsername = sanitizePlainText(rawPayload.username || "", 60)
        || `person-${normalizedPhone || Date.now()}`;

      const createdUser = {
        ...payload,
        role: normalizedRole,
        primaryCategory: "",
        username: generatedUsername,
        fullName: displayName || generatedUsername,
        nationalId: normalizedIdentity || "",
        status: "active",
        moderationReason: "",
        moderationNote: "",
        verifiedSeller: false,
        profileImage: payload.profileImage || "",
        identityDocumentType: getNormalizedSignupIdentity(rawPayload).idType || "",
        identityDocumentNumber: normalizedIdentity || "",
        identityDocumentImage: getNormalizedSignupIdentity(rawPayload).idImage || "",
        verificationStatus: identityProvided ? "pending" : "unverified",
        verificationSubmittedAt: identityProvided ? new Date().toISOString() : "",
        moderatedAt: "",
        moderatedBy: "",
        updatedAt: new Date().toISOString(),
        createdAt: new Date().toISOString(),
        password: await createPasswordHashAsync(payload.password)
      };
      const session = createSession(createdUser, req);
      const nextSessions = replaceUserSessions(store, createdUser.username, session);
      users.push(createdUser);
      logRouteMemoryStage(requestMeta, "before_signup_write", {
        users: users.length,
        sessions: nextSessions.length
      });
      if (postgresStore?.createUserWithSession) {
        const signupResult = await postgresStore.createUserWithSession(createdUser, session, {
          maxActiveSessions: SESSION_MAX_ACTIVE_PER_USER
        });
        if (!signupResult.created) {
          const conflictMessages = {
            phoneNumber: "Namba hiyo ya simu tayari imesajiliwa.",
            nationalId: "This identity number is already registered. Please contact the moderator.",
            username: "Jina hilo la account tayari linatumika.",
            user: "Account hiyo tayari imesajiliwa."
          };
          sendJson(res, 409, { error: conflictMessages[signupResult.conflict] || conflictMessages.user });
          return;
        }
      } else {
        await writeStoreWithOptions({
          ...store,
          categories: mergeCategories(store.categories || []),
          users,
          sessions: nextSessions
        }, {
          skipBackup: true
        });
      }
      recordAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "signup_success",
        username: createdUser.username
      });
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        username: createdUser.username,
        role: createdUser.role || "buyer"
      });
      sendJson(
        res,
        200,
        buildSelfSessionPayload(createdUser, { session }),
        { "Set-Cookie": buildAuthCookieHeader(session.token, req) }
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/recover-password") {
      sendJson(res, 410, {
        error: "Password recovery hii imeondolewa. Omba one-time code kupitia recovery flow mpya.",
        code: "legacy_password_recovery_retired"
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/recovery/request") {
      const recoveryRequestStartedAt = Date.now();
      const payload = await collectBody(req) || {};
      const validationError = validatePasswordRecoveryRequestPayload(payload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }
      if (!isAccountRecoveryReady()) {
        sendJson(res, 503, {
          error: "Account recovery haijapatikana kwa sasa. Jaribu tena baadaye.",
          code: "account_recovery_unavailable"
        });
        return;
      }

      const rawIdentifier = sanitizePlainText(payload.identifier || payload.username, 120);
      const users = store.users || [];
      const userIndex = findUserIndexByPublicIdentifier(users, rawIdentifier);
      const user = userIndex >= 0 ? users[userIndex] : null;
      const eligibleUser = user && !isStaffRole(user.role) && user.status === "active" ? user : null;
      const challengeId = `recovery-${crypto.randomUUID()}`;
      const code = String(crypto.randomInt(100000, 1000000));
      const createdAt = new Date().toISOString();
      const expiresAt = new Date(Date.now() + ACCOUNT_RECOVERY_CODE_TTL_MS).toISOString();
      let previewCode = "";

      let recoveryDelivery = { delivered: true, mode: "privacy_envelope" };
      if (eligibleUser) {
        const destination = String(eligibleUser.whatsappNumber || eligibleUser.phoneNumber || "").replace(/\D/g, "").slice(0, 20);
        const challenge = {
          challengeId,
          username: eligibleUser.username,
          destinationHash: hashSessionContextValue(destination),
          codeHash: createAccountRecoveryCodeHash(challengeId, code),
          requestedIpHash: hashSessionContextValue(clientIp),
          deliveryStatus: "pending",
          maxAttempts: ACCOUNT_RECOVERY_MAX_ATTEMPTS,
          expiresAt,
          createdAt
        };
        if (postgresStore?.createPasswordRecoveryChallenge) {
          await postgresStore.createPasswordRecoveryChallenge(challenge);
        } else {
          const retainedChallenges = (store.passwordRecoveryChallenges || [])
            .filter((item) => item.username !== eligibleUser.username && Date.now() - new Date(item.createdAt || 0).getTime() < 7 * 24 * 60 * 60 * 1000)
            .slice(-4999);
          await writeStore({
            ...store,
            passwordRecoveryChallenges: [...retainedChallenges, { ...challenge, attempts: 0, consumedAt: "" }]
          });
        }

        recoveryDelivery = await dispatchAccountRecoveryCode({
          challengeId,
          username: eligibleUser.username,
          destination,
          code,
          expiresAt
        });
        if (NODE_ENV !== "production" && recoveryDelivery.mode === "preview") {
          previewCode = code;
        }
        await appendAuditLog({
          time: createdAt,
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: recoveryDelivery.delivered ? "password_recovery_code_requested" : "password_recovery_delivery_failed",
          username: eligibleUser.username,
          reason: recoveryDelivery.mode
        });
      } else {
        recoveryDelivery = await dispatchAccountRecoveryCode({
          challengeId,
          username: "privacy-envelope",
          destination: "00000000",
          code,
          expiresAt,
          suppress: true
        });
        await appendAuditLog({
          time: createdAt,
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "password_recovery_code_requested",
          username: "",
          reason: recoveryDelivery.delivered ? "privacy_envelope" : "relay_error"
        });
      }

      if (NODE_ENV === "production" && !recoveryDelivery.delivered) {
        sendJson(res, 503, {
          error: "Account recovery haijapatikana kwa sasa. Jaribu tena baadaye.",
          code: "account_recovery_unavailable"
        });
        return;
      }

      const minimumResponseDelayMs = 140;
      const remainingDelayMs = minimumResponseDelayMs - (Date.now() - recoveryRequestStartedAt);
      if (remainingDelayMs > 0) {
        await new Promise((resolve) => setTimeout(resolve, remainingDelayMs));
      }

      sendJson(res, 202, {
        ok: true,
        challengeId,
        expiresInSeconds: Math.floor(ACCOUNT_RECOVERY_CODE_TTL_MS / 1000),
        message: "Kama account inaruhusiwa, recovery code imetumwa kwenye namba iliyothibitishwa.",
        ...(previewCode ? { previewCode } : {})
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/recovery/complete") {
      const payload = await collectBody(req) || {};
      const validationError = validatePasswordRecoveryCompletePayload(payload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }
      if (!isAccountRecoveryReady()) {
        sendJson(res, 503, {
          error: "Account recovery haijapatikana kwa sasa. Jaribu tena baadaye.",
          code: "account_recovery_unavailable"
        });
        return;
      }

      const challengeId = sanitizePlainText(payload.challengeId, 120);
      const code = String(payload.code || "").replace(/\D/g, "");
      const codeHash = createAccountRecoveryCodeHash(challengeId, code);
      const passwordHash = await createPasswordHashAsync(String(payload.newPassword || payload.password || ""));
      let result = null;
      let recoveredUsername = "";

      if (postgresStore?.completePasswordRecoveryChallenge) {
        const challengeNotification = buildSessionSecurityNotification({
          userId: "pending-recovery-user",
          title: "Password yako imebadilishwa",
          body: "Password ya Winga imebadilishwa na sessions zote za zamani zimeondolewa.",
          variant: "warning"
        });
        result = await postgresStore.completePasswordRecoveryChallenge(
          challengeId,
          codeHash,
          passwordHash,
          { notification: challengeNotification }
        );
        recoveredUsername = result?.username || "";
      } else {
        const challenges = Array.isArray(store.passwordRecoveryChallenges) ? [...store.passwordRecoveryChallenges] : [];
        const challengeIndex = challenges.findIndex((item) => item.challengeId === challengeId);
        const challenge = challengeIndex >= 0 ? challenges[challengeIndex] : null;
        const expired = !challenge || new Date(challenge.expiresAt || 0).getTime() <= Date.now();
        const exhausted = challenge && Number(challenge.attempts || 0) >= Number(challenge.maxAttempts || ACCOUNT_RECOVERY_MAX_ATTEMPTS);
        if (!challenge || challenge.consumedAt || expired || exhausted) {
          result = { completed: false, code: expired ? "expired" : "invalid_or_consumed" };
        } else if (!timingSafeStringEqual(challenge.codeHash, codeHash)) {
          const nextAttempts = Number(challenge.attempts || 0) + 1;
          challenges[challengeIndex] = {
            ...challenge,
            attempts: nextAttempts,
            consumedAt: nextAttempts >= Number(challenge.maxAttempts || ACCOUNT_RECOVERY_MAX_ATTEMPTS) ? new Date().toISOString() : ""
          };
          await writeStore({ ...store, passwordRecoveryChallenges: challenges });
          result = { completed: false, code: nextAttempts >= ACCOUNT_RECOVERY_MAX_ATTEMPTS ? "attempts_exhausted" : "invalid_code" };
        } else {
          const users = [...(store.users || [])];
          const userIndex = users.findIndex((item) => item.username === challenge.username && !isStaffRole(item.role));
          if (userIndex < 0) {
            result = { completed: false, code: "account_unavailable" };
          } else {
            recoveredUsername = users[userIndex].username;
            users[userIndex] = { ...users[userIndex], password: passwordHash, updatedAt: new Date().toISOString() };
            challenges[challengeIndex] = { ...challenge, consumedAt: new Date().toISOString(), deliveryStatus: "consumed" };
            const notification = buildSessionSecurityNotification({
              userId: recoveredUsername,
              title: "Password yako imebadilishwa",
              body: "Password ya Winga imebadilishwa na sessions zote za zamani zimeondolewa.",
              variant: "warning"
            });
            await writeStore({
              ...store,
              users,
              sessions: (store.sessions || []).filter((session) => session.username !== recoveredUsername),
              notifications: [notification, ...(store.notifications || [])],
              passwordRecoveryChallenges: challenges
            });
            result = { completed: true, code: "", username: recoveredUsername };
          }
        }
      }

      if (!result?.completed) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "password_recovery_failed",
          username: "",
          reason: result?.code || "invalid_recovery"
        });
        sendJson(res, 400, {
          error: "Recovery code si sahihi au imeisha. Omba code mpya.",
          code: "invalid_recovery_code"
        });
        return;
      }

      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "password_recovered",
        username: recoveredUsername
      });
      dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
        event: "password_recovered",
        userId: recoveredUsername,
        req,
        risk: { riskLevel: "medium", riskScore: 35, reasons: ["password_recovery_completed"] }
      }));
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/login") {
      logRouteMemoryStage(requestMeta, "before_login_collect_body");
      const payload = await collectBody(req);
      const rawIdentifier = sanitizePlainText(payload?.identifier || payload?.username, 120);
      if (!payload || !isNonEmptyString(rawIdentifier, 3, 120) || !isNonEmptyString(payload.password, 4, 120)) {
        sendJson(res, 400, { error: "Identifier au password si sahihi." });
        return;
      }

      const users = store.users || [];
      const userIndex = findUserIndexByPublicIdentifier(users, rawIdentifier);
      const user = userIndex >= 0 ? users[userIndex] : null;
      const normalizedIdentifier = normalizeIdentifier(rawIdentifier, 120);
      const suspiciousStatus = await getSuspiciousLoginStatus(req, normalizedIdentifier, "public");
      if (suspiciousStatus.blocked) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "login_throttled",
          username: normalizedIdentifier,
          attempts: suspiciousStatus.attempts
        });
        sendJson(
          res,
          429,
          { error: "Majaribio ya login ni mengi sana. Subiri kidogo ujaribu tena.", code: "login_throttled" },
          { "Retry-After": String(suspiciousStatus.retryAfterSeconds || 60) }
        );
        return;
      }

      if (!user || !(await verifyPasswordAsync(payload.password, user.password))) {
        const attempts = await recordSuspiciousLoginFailure(req, normalizedIdentifier, "public");
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "login_failed",
          username: normalizedIdentifier,
          attempts
        });
        sendJson(res, 401, { error: "Taarifa za login si sahihi. Hakikisha username na password ni sahihi." });
        return;
      }

      if (isRestrictedUserStatus(user.status)) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "login_blocked",
          username: normalizedIdentifier,
          status: user.status
        });
        sendJson(res, 403, { error: getUserRestrictionMessage(user.status) });
        return;
      }

      if (isStaffRole(user.role)) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "staff_login_blocked_on_public_route",
          username: user.username
        });
        sendJson(res, 403, { error: "Admin au moderator wanapaswa kutumia admin login route ya Winga." });
        return;
      }

      let upgradedPasswordHash = "";
      if (!isPasswordHashed(user.password)) {
        upgradedPasswordHash = await createPasswordHashAsync(payload.password);
        users[userIndex] = {
          ...user,
          password: upgradedPasswordHash
        };
        store = { ...store, users };
      }

      const freshUser = normalizeUserRecord(users[userIndex] || user);
      await clearSuspiciousLoginFailures(req, normalizedIdentifier, "public");
      const session = createSession(freshUser, req);
      const nextSessions = replaceUserSessions(store, freshUser.username, session);
      logRouteMemoryStage(requestMeta, "before_login_write", {
        sessions: nextSessions.length
      });
      const loginNotification = buildSessionSecurityNotification({
            userId: freshUser.username,
            title: "New login",
            body: `Winga account yako imefunguliwa kwenye ${session.deviceType || "device"} mpya.`,
            variant: "info"
      });
      if (postgresStore?.createLoginSession) {
        await postgresStore.createLoginSession(freshUser, session, {
          passwordHash: upgradedPasswordHash,
          notification: loginNotification,
          maxActiveSessions: SESSION_MAX_ACTIVE_PER_USER
        });
      } else {
        await writeStoreWithOptions({
          ...store,
          sessions: nextSessions,
          notifications: [
            loginNotification,
            ...((store.notifications || []).map(normalizeNotificationRecord))
          ]
        }, {
          skipBackup: true
        });
      }
      recordAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "login_success",
        username: freshUser.username
      });
      dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
        event: "login_success",
        userId: freshUser.username,
        session,
        req,
        metadata: { route: "public_login" }
      }));
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        username: freshUser.username,
        role: freshUser.role || "buyer"
      });
      sendJson(
        res,
        200,
        buildSelfSessionPayload(freshUser, { session }),
        { "Set-Cookie": buildAuthCookieHeader(session.token, req) }
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/admin-login") {
      logRouteMemoryStage(requestMeta, "before_admin_login_collect_body");
      const payload = await collectBody(req);
      const rawIdentifier = sanitizePlainText(payload?.identifier || payload?.username, 120);
      if (!payload || !isNonEmptyString(rawIdentifier, 3, 120) || !isNonEmptyString(payload.password, 4, 120)) {
        sendJson(res, 400, { error: "Identifier au password si sahihi." });
        return;
      }

      const users = store.users || [];
      const userIndex = findUserIndexByPublicIdentifier(users, rawIdentifier);
      const user = userIndex >= 0 ? users[userIndex] : null;
      const normalizedIdentifier = normalizeIdentifier(rawIdentifier, 120);
      const suspiciousStatus = await getSuspiciousLoginStatus(req, normalizedIdentifier, "staff");
      if (suspiciousStatus.blocked) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_login_throttled",
          username: normalizedIdentifier,
          attempts: suspiciousStatus.attempts
        });
        sendJson(
          res,
          429,
          { error: "Majaribio ya admin login ni mengi sana. Subiri kidogo ujaribu tena.", code: "login_throttled" },
          { "Retry-After": String(suspiciousStatus.retryAfterSeconds || 60) }
        );
        return;
      }

      if (!user || !(await verifyPasswordAsync(payload.password, user.password)) || !isStaffRole(user.role)) {
        const attempts = await recordSuspiciousLoginFailure(req, normalizedIdentifier, "staff");
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_login_failed",
          username: normalizedIdentifier,
          attempts
        });
        sendJson(res, 401, { error: "Taarifa za admin login si sahihi." });
        return;
      }

      if (isRestrictedUserStatus(user.status)) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_login_blocked",
          username: normalizedIdentifier,
          status: user.status
        });
        sendJson(res, 403, { error: getUserRestrictionMessage(user.status) });
        return;
      }

      let upgradedPasswordHash = "";
      if (!isPasswordHashed(user.password)) {
        upgradedPasswordHash = await createPasswordHashAsync(payload.password);
        users[userIndex] = {
          ...user,
          password: upgradedPasswordHash
        };
        store = { ...store, users };
      }

      const freshUser = normalizeUserRecord(users[userIndex] || user);
      await clearSuspiciousLoginFailures(req, normalizedIdentifier, "staff");
      const session = createSession(freshUser, req);
      const nextSessions = replaceUserSessions(store, freshUser.username, session);
      logRouteMemoryStage(requestMeta, "before_admin_login_write", {
        sessions: nextSessions.length
      });
      const staffLoginNotification = buildSessionSecurityNotification({
            userId: freshUser.username,
            title: "Staff login",
            body: `Staff account yako imefunguliwa kwenye ${session.deviceType || "device"} mpya.`,
            variant: "warning"
      });
      if (postgresStore?.createLoginSession) {
        await postgresStore.createLoginSession(freshUser, session, {
          passwordHash: upgradedPasswordHash,
          notification: staffLoginNotification,
          maxActiveSessions: SESSION_MAX_ACTIVE_PER_USER
        });
      } else {
        await writeStoreWithOptions({
          ...store,
          sessions: nextSessions,
          notifications: [
            staffLoginNotification,
            ...((store.notifications || []).map(normalizeNotificationRecord))
          ]
        }, {
          skipBackup: true
        });
      }
      recordAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_login_success",
        username: freshUser.username
      });
      dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
        event: "admin_login_success",
        userId: freshUser.username,
        session,
        req,
        metadata: { route: "staff_login" }
      }));
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        username: freshUser.username,
        role: freshUser.role || "admin"
      });
      sendJson(
        res,
        200,
        buildSelfSessionPayload(freshUser, { session }),
        { "Set-Cookie": buildAuthCookieHeader(session.token, req) }
      );
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/client-events") {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const envelope = await collectBody(req);
      const isBatch = Array.isArray(envelope?.events);
      const payloads = isBatch ? envelope.events.slice(0, 25) : [envelope];
      if (!payloads.length) {
        sendJson(res, 400, { error: "Client event batch haina events." });
        return;
      }
      const invalidIndex = payloads.findIndex((payload) => Boolean(validateClientEventPayload(payload)));
      if (invalidIndex >= 0) {
        sendJson(res, 400, {
          error: validateClientEventPayload(payloads[invalidIndex]),
          index: invalidIndex
        });
        return;
      }

      let acceptedCount = 0;
      let droppedCount = 0;
      const droppedReasons = {};
      for (const payload of payloads) {
        const ingestionDecision = evaluateClientEventIngestion(payload, req, session);
        if (!ingestionDecision.accepted) {
          droppedCount += 1;
          droppedReasons[ingestionDecision.reason] = Number(droppedReasons[ingestionDecision.reason] || 0) + 1;
          continue;
        }
        acceptedCount += 1;
        const eventName = normalizeClientEventName(payload.event);
        if (eventName !== "feed_exposure") {
          intelligencePlatform.ingestClientEvent(payload, {
            req,
            session,
            store,
            appVersion: APP_BUILD_VERSION
          }).catch((error) => {
            console.warn("[WINGA] Intelligence ingestion failed.", error);
          });
        }
        if (eventName === "feed_exposure" && postgresStore?.recordFeedExposure) {
          const eventContext = payload.context && typeof payload.context === "object" && !Array.isArray(payload.context)
            ? payload.context
            : {};
          const audience = getCommerceAudience(session, eventContext.anonymousId || payload.fingerprint);
          if (audience.audienceKey) {
            runCommerceLearningTask("feed exposure", () => postgresStore.recordFeedExposure({
              ...audience,
              exposureId: eventContext.exposureId,
              productId: eventContext.productId || payload.productId,
              sellerId: eventContext.sellerId || payload.sellerId,
              moduleId: eventContext.moduleId || "home_feed",
              rankPosition: eventContext.rankPosition,
              rankingSource: eventContext.rankingSource || "organic",
              reasonCodes: eventContext.reasonCodes,
              opportunityId: eventContext.opportunityId,
              supplyResponseId: eventContext.supplyResponseId,
              shownAt: eventContext.shownAt,
              region: eventContext.region,
              metadata: { viewportThreshold: eventContext.viewportThreshold || "" }
            }));
          }
        }
        if (!isBatch || payload.level !== "info") {
          await appendAuditLog({
            time: new Date().toISOString(),
            ip: clientIp,
            path: url.pathname,
            event: sanitizePlainText(payload.event, 80),
            level: payload.level,
            message: sanitizePlainText(payload.message || "", 300),
            username: session?.username || "",
            category: sanitizePlainText(payload.category || "", 40).toLowerCase(),
            alertSeverity: sanitizePlainText(payload.alertSeverity || "", 20).toLowerCase(),
            fingerprint: sanitizePlainText(payload.fingerprint || "", 120),
            context: payload.context && typeof payload.context === "object" && !Array.isArray(payload.context)
              ? Object.fromEntries(
                  Object.entries(payload.context)
                    .slice(0, 10)
                    .map(([key, value]) => [sanitizePlainText(key, 40), sanitizePlainText(value, 120)])
                )
              : {}
          });
        }
      }

      if (isBatch) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          path: url.pathname,
          event: "client_event_batch_received",
          level: "info",
          message: "Bounded client telemetry batch received.",
          username: session?.username || "",
          category: "observability",
          alertSeverity: "low",
          context: {
            batchSize: payloads.length,
            acceptedCount,
            droppedCount
          }
        });
      } else if (droppedCount > 0) {
        const reason = Object.keys(droppedReasons)[0] || "dropped";
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          path: url.pathname,
          event: "client_event_dropped",
          level: "info",
          message: "Client event dropped before intelligence ingestion.",
          username: session?.username || "",
          category: sanitizePlainText(payloads[0].category || "", 40).toLowerCase(),
          alertSeverity: "low",
          fingerprint: sanitizePlainText(payloads[0].fingerprint || "", 120),
          context: {
            reason,
            event: normalizeClientEventName(payloads[0].event)
          }
        });
      }

      sendJson(res, 202, isBatch
        ? { ok: true, accepted: acceptedCount, dropped: droppedCount, reasons: droppedReasons }
        : {
            ok: true,
            accepted: acceptedCount === 1,
            reason: acceptedCount === 1 ? "accepted" : (Object.keys(droppedReasons)[0] || "dropped")
          });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/intelligence/queue-events") {
      const providedSecret = String(req.headers["x-winga-queue-secret"] || "").trim();
      if (!QUEUE_WEBHOOK_SECRET || !providedSecret || !timingSafeStringEqual(providedSecret, QUEUE_WEBHOOK_SECRET)) {
        await denyJson(res, 403, "Queue webhook haijaruhusiwa.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "intelligence_queue_webhook_denied",
          reason: QUEUE_WEBHOOK_SECRET ? "invalid_secret" : "missing_server_secret"
        });
        return;
      }
      const payload = await collectBody(req);
      const messages = Array.isArray(payload?.messages)
        ? payload.messages
        : Array.isArray(payload)
          ? payload
          : [payload];
      const safeMessages = messages
        .filter((item) => item && typeof item === "object" && !Array.isArray(item))
        .slice(0, 100);
      for (const message of safeMessages) {
        intelligencePlatform.ingestClientEvent(message.event && typeof message.event === "object" ? message.event : message, {
          req,
          session: null,
          store,
          appVersion: APP_BUILD_VERSION
        }).catch((error) => {
          console.warn("[WINGA] Queue intelligence ingestion failed.", error);
        });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "intelligence_queue_batch_received",
        accepted: safeMessages.length
      });
      sendJson(res, 202, {
        ok: true,
        accepted: safeMessages.length
      });
      return;
    }

    if(req.method==='POST' && url.pathname==='/api/search-demand/subscriptions'){
      const session=findSession(store,readAuthToken(req)),user=ensureMarketplaceUser(store,session,res);
      if(!user)return;
      if(!postgresStore?.subscribeSearchDemand){sendJson(res,503,{code:'demand_resolution_unavailable'});return;}
      const payload=await collectBody(req,{maxBytes:1024});
      if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).join(',')!=='query'||typeof payload.query!=='string'||payload.query.length>160){sendJson(res,400,{code:'demand_subscription_invalid'});return;}
      try{
        const result=await postgresStore.subscribeSearchDemand({userId:user.username,audienceKey:getCommerceAudience(session).audienceKey,query:payload.query});
        sendJson(res,200,result,{'Cache-Control':'private, no-store'});
      }catch(error){sendJson(res,[400,404,409,429].includes(error.status)?error.status:503,{code:error.code||'demand_resolution_unavailable'});}
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/search-demand") {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const payload = await collectBody(req);
      let events = [];
      try {
        events = searchDemandService.normalizeBatch(payload, {
          req,
          headers: req.headers,
          clientIp,
          audienceReference: session?.username || "",
          timestamp: new Date().toISOString()
        });
      } catch (error) {
        sendJson(res, 400, { error: error.message || "Search demand payload si sahihi." });
        return;
      }
      if (!events.length) {
        sendJson(res, 202, { ok: true, accepted: 0, inserted: 0 });
        return;
      }
      const rawEvents = Array.isArray(payload?.events) ? payload.events : [];
      events = events.map((event, index) => ({
        ...event,
        ...getCommerceAudience(session, rawEvents[index]?.anonymousId || payload?.anonymousId || "")
      }));

      let inserted = events.length;
      let updated = 0;
      let summary = null;
      if (postgresStore?.appendSearchDemandEvents) {
        const result = await postgresStore.appendSearchDemandEvents(events);
        inserted = Number(result?.inserted || 0);
        updated = Number(result?.updated || 0);
        summary = postgresStore.readSearchDemandSummary ? await postgresStore.readSearchDemandSummary(10) : null;
      } else {
        const existingEvents = Array.isArray(store.searchDemandEvents) ? store.searchDemandEvents : [];
        const incomingByKey = new Map(events.map((event) => [event.dedupeKey, event]).filter(([key]) => Boolean(key)));
        const existingKeys = new Set(existingEvents.map((event) => event.dedupeKey).filter(Boolean));
        const nextEvents = [];
        events.forEach((event) => {
          if (!existingKeys.has(event.dedupeKey)) {
            existingKeys.add(event.dedupeKey);
            nextEvents.push(event);
          }
        });
        inserted = nextEvents.length;
        const searchDemandEvents = [
          ...nextEvents,
          ...existingEvents.map((event) => {
            const incoming = incomingByKey.get(event.dedupeKey);
            if (!incoming) return event;
            updated += 1;
            const clickedProductId = incoming.clickedProductId || event.clickedProductId || "";
            return {
              ...event,
              clickedProductId,
              noClick: clickedProductId ? false : Boolean(event.noClick || incoming.noClick)
            };
          })
        ].slice(0, 5000);
        summary = summarizeSearchDemandEvents(searchDemandEvents, {
          minimumAudienceCount: 2
        });
        store = {
          ...store,
          searchDemandEvents,
          searchDemandSummary: summary
        };
        await writeStore(store);
      }

      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "search_demand_batch_recorded",
        accepted: events.length,
        inserted,
        updated
      });
      intelligencePlatform.ingestClientEvent({
        level: "info",
        event: "search_submitted",
        message: "Anonymous search demand batch recorded.",
        context: {
          count: String(events.length),
          inserted: String(inserted),
          source: events[0]?.source || "",
          queryKey: events[0]?.queryKey || "",
          category: events[0]?.detectedCategory || "",
          zeroResult: String(events.some((event) => event.zeroResult))
        }
      }, {
        req,
        session,
        store,
        appVersion: APP_BUILD_VERSION
      }).catch((error) => {
        console.warn("[WINGA] Search demand intelligence ingestion failed.", error);
      });
      runCommerceLearningTask("opportunity refresh", () => refreshCommerceOpportunities());
      sendJson(res, 202, {
        ok: true,
        accepted: events.length,
        inserted,
        updated,
        summary
      });
      return;
    }

    if (req.method === "POST" && /^\/api\/products\/[^/]+\/demand$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const productId = decodeURIComponent(url.pathname.split("/")[3] || "");
      const product = getProductById(store, productId);
      if (!product) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }
      if (product.status !== "approved") {
        sendJson(res, 403, { error: "Bidhaa hii haipo tayari kupokea demand." });
        return;
      }
      if (product.availability !== "sold_out") {
        sendJson(res, 409, { error: "Demand collection inaruhusiwa kwa bidhaa zilizo sold out." });
        return;
      }

      const payload = await collectBody(req);
      let demandEvent;
      try {
        demandEvent = demandService.recordDemand(payload, product, {
          req,
          headers: req.headers,
          username: session?.username || "",
          sessionId: sanitizePlainText(payload?.sessionId || "", 120),
          anonymousId: sanitizePlainText(payload?.anonymousId || "", 120),
          clientIp,
          source: "product_detail"
        });
        Object.assign(demandEvent, getCommerceAudience(session, payload?.anonymousId || payload?.sessionId || ""));
      } catch (error) {
        sendJson(res, 400, { error: error.message || "Demand request si sahihi." });
        return;
      }

      let inserted = true;
      let demandSummary = null;
      if (recentDemandDedupeKeys.has(demandEvent.dedupeKey)) {
        inserted = false;
        demandSummary = summarizeDemandEvents(Array.isArray(store.demandEvents) ? store.demandEvents : [], store.products || [])
          .find((summary) => summary.productId === demandEvent.productId) || null;
      } else if (postgresStore?.appendDemandEvent) {
        const result = await postgresStore.appendDemandEvent(demandEvent);
        inserted = Boolean(result?.inserted);
        demandSummary = result?.summary || null;
      } else {
        const existingEvents = Array.isArray(store.demandEvents) ? store.demandEvents : [];
        inserted = !existingEvents.some((event) =>
          event.dedupeKey === demandEvent.dedupeKey
          || (
            event.productId === demandEvent.productId
            && event.action === demandEvent.action
            && event.color === demandEvent.color
            && event.size === demandEvent.size
            && (event.buyerId || event.sessionId || "") === (demandEvent.buyerId || demandEvent.sessionId || "")
            && String(event.createdAt || "").slice(0, 10) === String(demandEvent.createdAt || "").slice(0, 10)
          )
        );
        const demandEvents = inserted ? [demandEvent, ...existingEvents] : existingEvents;
        const summaries = summarizeDemandEvents(demandEvents, store.products || []);
        demandSummary = summaries.find((summary) => summary.productId === demandEvent.productId) || null;
        store = {
          ...store,
          demandEvents,
          productDemandSummaries: summaries
        };
        await writeStore(store);
      }
      rememberDemandDedupeKey(demandEvent.dedupeKey);
      let commerceGoal = null;
      if (session?.username && ["notify_when_available","want_back"].includes(demandEvent.action) && postgresStore?.upsertCommerceGoal) {
        try {
        commerceGoal = await postgresStore.upsertCommerceGoal({
          goalId: `goal_${crypto.randomUUID()}`,
          userId: session.username,
          productId: demandEvent.productId,
          queryKey: sanitizePlainText(product.name || "", 120).toLowerCase().replace(/\s+/g, "-"),
          category: product.category || "",
          color: demandEvent.color,
          size: demandEvent.size,
          region: demandEvent.region,
          metadata: { source: "sold_out_demand", action: demandEvent.action, notificationConsent: demandEvent.action==='notify_when_available', notificationMode:'in_app' }
        });
        } catch { console.warn('[WINGA] Optional demand goal creation failed; demand remains recorded.'); }
      }

      await appendAuditLog({
        time: demandEvent.createdAt,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: inserted ? "demand_event_recorded" : "demand_event_deduped",
        username: session?.username || "",
        productId: demandEvent.productId,
        sellerId: demandEvent.sellerId,
        demandAction: demandEvent.action,
        country: demandEvent.country,
        region: demandEvent.region
      });
      intelligencePlatform.ingestClientEvent({
        level: "info",
        event: "demand_requested",
        message: "Buyer recorded demand for a sold out product.",
        context: {
          productId: demandEvent.productId,
          sellerId: demandEvent.sellerId,
          demandAction: demandEvent.action,
          color: demandEvent.color,
          size: demandEvent.size
        }
      }, {
        req,
        session,
        store,
        appVersion: APP_BUILD_VERSION
      }).catch((error) => {
        console.warn("[WINGA] Demand intelligence ingestion failed.", error);
      });
      runCommerceLearningTask("opportunity refresh", () => refreshCommerceOpportunities());
      sendJson(res, inserted ? 201 : 200, {
        ok: true,
        inserted,
        demand: {
          demandId: demandEvent.demandId,
          productId: demandEvent.productId,
          sellerId: demandEvent.sellerId,
          action: demandEvent.action,
          color: demandEvent.color,
          size: demandEvent.size,
          country: demandEvent.country,
          region: demandEvent.region,
          createdAt: demandEvent.createdAt
        },
        summary: demandSummary,
        commerceGoal
      });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/commerce/goals") {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) return;
      if (!postgresStore?.readCommerceGoals) {
        sendJson(res, 503, { error: "Commerce goals hazipatikani kwa sasa." });
        return;
      }
      const requestedLimit = Number.parseInt(url.searchParams.get("limit") || "10", 10);
      const goals = await postgresStore.readCommerceGoals(user.username, Math.max(1, Math.min(20, requestedLimit || 10)));
      sendJson(res, 200, goals, { "Cache-Control": "private, no-store" });
      return;
    }

    if (req.method === "POST" && /^\/api\/commerce\/goals\/[^/]+\/resolve$/.test(url.pathname)) {
      const session = findSession(store, readAuthToken(req));
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) return;
      if (!postgresStore?.resolveCommerceGoal) {
        sendJson(res, 503, { error: "Commerce goal haipatikani kwa sasa." });
        return;
      }
      const goalId = decodeURIComponent(url.pathname.split("/")[4] || "").slice(0, 120);
      const payload = await collectBody(req);
      const resolution = ["found", "stopped", "completed"].includes(String(payload?.resolution || ""))
        ? String(payload.resolution) : "stopped";
      const goal = await postgresStore.resolveCommerceGoal(goalId, user.username, resolution);
      if (!goal) {
        sendJson(res, 404, { error: "Commerce goal haijapatikana." });
        return;
      }
      sendJson(res, 200, { ok: true, goal }, { "Cache-Control": "private, no-store" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/logout") {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const nextSessions = token
        ? (store.sessions || []).filter((item) => item.token !== token)
        : (store.sessions || []);
      if (nextSessions.length !== (store.sessions || []).length) {
        if (postgresStore?.deleteSessionByToken) {
          await postgresStore.deleteSessionByToken(token);
        } else {
          await writeStore({
            ...store,
            sessions: nextSessions
          });
        }
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "logout_success",
        username: session?.username || ""
      });
      sendJson(res, 200, { ok: true }, { "Set-Cookie": buildClearAuthCookieHeader(req) });
      return;
    }

    if (req.method === "GET" && (url.pathname === "/api/auth/session" || url.pathname === "/api/auth/me")) {
      const hasAuthCookie = Boolean(String(parseCookies(req)[AUTH_COOKIE_NAME] || "").trim());
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "session_invalid",
          reason: "missing_or_expired"
        });
        sendJson(res, 401, { error: "Session imeisha au si sahihi." }, { "Set-Cookie": buildClearAuthCookieHeader(req) });
        return;
      }

      const user = (store.users || []).find((item) => item.username === session.username);
      if (!user) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "session_invalid",
          username: session.username,
          reason: "user_not_found"
        });
        sendJson(res, 401, { error: "Session user hakupatikana." }, { "Set-Cookie": buildClearAuthCookieHeader(req) });
        return;
      }

      if (isRestrictedUserStatus(user.status)) {
        recordAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "session_invalid",
          username: session.username,
          reason: user.status
        });
        sendJson(res, 403, { error: getUserRestrictionMessage(user.status) });
        return;
      }

      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        username: user.username,
        role: user.role || "",
        sessionRestored: true
      });
      const securityPayload = buildSessionSecurityPayload(session, req);
      const rotateSession = shouldRotateSession(session);
      const touchSession = rotateSession || shouldTouchSession(session);
      const riskChanged = securityPayload.riskScore > Number(session.riskScore || 0)
        || securityPayload.riskLevel !== (session.riskLevel || "low");
      const refreshedSession = touchSession
        ? refreshSessionRecord(session, req, {
            rotate: rotateSession,
            riskScore: securityPayload.riskScore,
            riskLevel: securityPayload.riskLevel
          })
        : session;
      if (touchSession || riskChanged) {
        const nextSession = touchSession
          ? refreshedSession
          : {
              ...session,
              riskScore: securityPayload.riskScore,
              riskLevel: securityPayload.riskLevel
            };
        const securityNotification = riskChanged && securityPayload.requiresStepUp
          ? buildSessionSecurityNotification({
                userId: user.username,
                title: "Security check needed",
                body: "Tumeona session yako inatumika kwenye mazingira mapya. Thibitisha password kabla ya actions nyeti."
              })
          : null;
        if (postgresStore?.replaceSession) {
          await postgresStore.replaceSession(token, nextSession, {
            notification: securityNotification
          });
        } else {
          const nextNotifications = securityNotification
            ? [securityNotification, ...((store.notifications || []).map(normalizeNotificationRecord))]
            : store.notifications;
          await writeStoreWithOptions({
            ...store,
            sessions: updateSessionInStore(store, token, nextSession),
            notifications: nextNotifications
          }, {
            skipBackup: true
          });
        }
        if (riskChanged && securityPayload.requiresStepUp) {
          await appendAuditLog({
            time: new Date().toISOString(),
            ip: clientIp,
            method: req.method,
            path: url.pathname,
            event: "session_context_step_up_required",
            username: user.username,
            sessionId: nextSession.sessionId,
            riskLevel: securityPayload.riskLevel,
            reasons: securityPayload.reasons
          });
          dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
            event: "session_context_step_up_required",
            userId: user.username,
            session: nextSession,
            req,
            risk: securityPayload,
            metadata: { route: "session_restore" }
          }));
        }
      }
      if (rotateSession) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "session_rotated",
          username: user.username,
          sessionId: refreshedSession.sessionId
        });
      }
      sendJson(
        res,
        200,
        buildSelfSessionPayload(user, { session: refreshedSession, security: securityPayload }),
        (rotateSession || !hasAuthCookie) ? { "Set-Cookie": buildAuthCookieHeader(refreshedSession.token, req) } : {}
      );
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/auth/sessions") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) {
        return;
      }
      const items = (store.sessions || [])
        .filter((item) => Number(item?.expiresAt || 0) >= Date.now())
        .filter((item) => normalizeIdentifier(item.username, 40) === user.username)
        .map((item) => sanitizeSessionForSelf(item, token))
        .sort((first, second) => Number(second.current) - Number(first.current)
          || String(second.lastSeenAt || second.createdAt || "").localeCompare(String(first.lastSeenAt || first.createdAt || "")));
      const auditTrail = await buildSessionAuditTrail(user.username, { limit: 12 });
      sendJson(res, 200, {
        items,
        count: items.length,
        maxActivePerUser: SESSION_MAX_ACTIVE_PER_USER,
        rotationIntervalSeconds: Math.floor(SESSION_ROTATION_INTERVAL_MS / 1000),
        policy: buildSessionPolicyPayload(),
        auditTrail
      }, {
        "Cache-Control": "no-store"
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/auth/step-up") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) {
        return;
      }
      const payload = await collectBody(req);
      if (!payload || !isNonEmptyString(payload.password, 4, 120)) {
        sendJson(res, 400, { error: "Password inahitajika kuthibitisha session.", code: "password_required" });
        return;
      }
      if (!(await verifyPasswordAsync(payload.password, user.password))) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "session_step_up_failed",
          username: user.username,
          sessionId: session.sessionId
        });
        sendJson(res, 401, { error: "Password si sahihi.", code: "step_up_failed" });
        return;
      }
      const steppedSession = refreshSessionRecord(session, req, {
        stepUp: true,
        riskScore: 0,
        riskLevel: "low"
      });
      if (postgresStore?.replaceSession) {
        await postgresStore.replaceSession(token, steppedSession);
      } else {
        await writeStoreWithOptions({
          ...store,
          sessions: updateSessionInStore(store, token, steppedSession)
        }, {
          skipBackup: true
        });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "session_step_up_success",
        username: user.username,
        sessionId: session.sessionId
      });
      dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
        event: "session_step_up_success",
        userId: user.username,
        session: steppedSession,
        req,
        risk: { riskLevel: "low", riskScore: 0, reasons: [] },
        metadata: { route: "step_up" }
      }));
      sendJson(res, 200, {
        ok: true,
        security: buildSessionSecurityPayload(steppedSession, req)
      }, {
        "Set-Cookie": buildAuthCookieHeader(steppedSession.token, req),
        "Cache-Control": "no-store"
      });
      return;
    }

    const selfRevokeSessionMatch = url.pathname.match(/^\/api\/auth\/sessions\/([^/]+)$/);
    if (req.method === "DELETE" && selfRevokeSessionMatch) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) {
        return;
      }
      const targetSessionId = sanitizePlainText(decodeURIComponent(selfRevokeSessionMatch[1] || ""), 80);
      const targetSession = (store.sessions || []).find((item) =>
        item.sessionId === targetSessionId && normalizeIdentifier(item.username, 40) === user.username
      );
      if (!targetSession) {
        sendJson(res, 404, { error: "Session haijapatikana.", code: "session_not_found" });
        return;
      }
      if (targetSession.token === token) {
        sendJson(res, 400, { error: "Tumia Logout kufunga session unayotumia sasa.", code: "cannot_revoke_current_session" });
        return;
      }
      if (postgresStore?.deleteSessionById) {
        await postgresStore.deleteSessionById(targetSessionId, { username: user.username });
      } else {
        await writeStoreWithOptions({
          ...store,
          sessions: (store.sessions || []).filter((item) => item.sessionId !== targetSessionId)
        }, {
          skipBackup: true
        });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "self_session_revoked",
        username: user.username,
        sessionId: targetSessionId
      });
      dispatchSessionSecurityEvent(buildExternalSessionSecurityEvent({
        event: "self_session_revoked",
        userId: user.username,
        session: targetSession,
        req,
        metadata: { route: "self_session_revoke" }
      }));
      sendJson(res, 200, { ok: true, revokedSessionId: targetSessionId }, {
        "Cache-Control": "no-store"
      });
      return;
    }

      if (req.method === "GET" && url.pathname === "/api/conversations/references") {
        const user=ensureMarketplaceUser(store,findSession(store,readAuthToken(req)),res);if(!user)return;
        const read=createConversationReferenceReader({
          readProduct:async(id,owner)=>{
            if(!postgresStore?.readProductsPage)return null;
            const page=await postgresStore.readProductsPage({productId:id,limit:1,viewerUsername:owner,usePrimary:true});
            return page.items?.[0]?sanitizeVisibleProduct(page.items[0],user,store):null;
          },
          readOrder:async(id,owner)=>{
            const order=getOrderById(store,id);if(!order||![order.buyerUsername,order.sellerUsername].includes(owner))return null;
            const s=buildOrdersSummary({...store,orders:[order]},owner);return [...s.purchases,...s.sales].find(o=>o.id===id);
          },
          readCollection:(id,owner)=>postgresStore?.readConversationCollection?.(id,owner)
        });
        try{sendJson(res,200,await read(user.username,url.searchParams.get('kind'),url.searchParams.get('id')),{'Cache-Control':'private, no-store'});}
        catch(error){sendJson(res,error.status||503,{code:error.code||'conversation_reference_unavailable'},{'Cache-Control':'private, no-store'});}
        return;
      }
      if (req.method === "GET" && url.pathname === "/api/orders/mine") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) {
          return;
        }

        sendJson(res, 200, buildOrdersSummary(store, user.username));
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/messages/capabilities") {
        const user = ensureMarketplaceUser(store, findSession(store, readAuthToken(req)), res);
        if (!user) return;
        sendJson(res, 200, { version: 1, durableMessageRetries: Boolean(postgresStore?.createMessageWithNotification), durableMessageReplay: Boolean(postgresStore?.readMessageReplay), messageStateResync: Boolean(postgresStore?.readMessageReplay), conversationSequence: Boolean(postgresStore?.readConversationPage) });
        return;
      }

      if (url.pathname.startsWith("/api/messages/push/")) {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) return;
        const muteRoute=["/api/messages/push/mute","/api/messages/push/mute/state",
          "/api/messages/push/archive","/api/messages/push/archive/state","/api/messages/push/archive/list"].includes(url.pathname);
        if (!postgresStore?.readWebPushConfig || (!muteRoute && process.env.WINGA_WEB_PUSH_ENABLED === "false")) {
          sendJson(res, 503, { code: "push_unavailable" }, { "Cache-Control": "no-store" });
          return;
        }
        const context = { owner: user.username, token, sessionId: session.sessionId };
        try {
          let result;
          if (req.method === "GET" && url.pathname === "/api/messages/push/config") {
            result = await postgresStore.readWebPushConfig();
          } else if (req.method === "POST" && url.pathname === "/api/messages/push/subscription") {
            result = await postgresStore.saveWebPush({ ...context, payload: await collectBody(req) });
          } else if (req.method === "DELETE" && url.pathname === "/api/messages/push/subscription") {
            result = await postgresStore.removeWebPush(context);
          } else if (req.method === "GET" && url.pathname === "/api/messages/push/resolve") {
            result = await postgresStore.resolveWebPush({ ...context, id: url.searchParams.get("id") });
          } else if (req.method === "POST" && url.pathname === "/api/messages/push/mute/state") {
            result = await postgresStore.readConversationMute({ ...context, payload: await collectBody(req) });
          } else if (req.method === "POST" && url.pathname === "/api/messages/push/mute") {
            result = await postgresStore.saveConversationMute({ ...context, payload: await collectBody(req) });
          } else if (req.method === "POST" && url.pathname === "/api/messages/push/archive/state") {
            result = await postgresStore.readConversationArchive({ ...context, payload: await collectBody(req) });
          } else if (req.method === "POST" && url.pathname === "/api/messages/push/archive/list") {
            result = await postgresStore.readConversationArchives({ ...context, payload: await collectBody(req) });
          } else if (req.method === "POST" && url.pathname === "/api/messages/push/archive") {
            result = await postgresStore.saveConversationArchive({ ...context, payload: await collectBody(req) });
          } else {
            sendJson(res, 404, { code: "push_route_not_found" });
            return;
          }
          sendJson(res, 200, result, { "Cache-Control": "private, no-store" });
        } catch (error) {
          if (![400, 401, 403, 404, 409].includes(error.status)) throw error;
          sendJson(res, error.status, { code: "push_request_rejected" }, { "Cache-Control": "no-store" });
        }
        return;
      }

      if (url.pathname === "/api/messages/transport-ticket" && req.method === "POST") {
        if (!conversationTransport.enabled || !postgresStore?.registerConversationDevice) {
          sendJson(res, 404, { code: "transport_unavailable" }); return;
        }
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) return;
        if (!conversationTransport.canIssue(user.username)) {
          sendJson(res, 404, { code: "transport_unavailable" }, { "Cache-Control": "no-store" }); return;
        }
        await postgresStore.registerConversationDevice({ owner: user.username, token, deviceId: session.sessionId });
        sendJson(res, 200, conversationTransport.issue(session), { "Cache-Control": "no-store" });
        return;
      }

      if (url.pathname === "/api/messages/device" && req.method === "GET") {
        const session = findSession(store, readAuthToken(req));
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) return;
        sendJson(res, 200, { supported: Boolean(postgresStore?.acknowledgeMessageDevice), version: 1,
          eventDelivery: Boolean(postgresStore?.pollConversationDeviceEvents),
          pendingDelivery: Boolean(postgresStore?.readPendingMessageDelivery),
          deviceId: session.sessionId, username: user.username }, { "Cache-Control": "no-store" });
        return;
      }

      if (url.pathname === "/api/messages/pending-delivery" && req.method === "GET") {
        const user = ensureMarketplaceUser(store, findSession(store, readAuthToken(req)), res);
        if (!user) return;
        if (!postgresStore?.readPendingMessageDelivery) {
          sendJson(res, 503, { code: "device_receipts_unavailable" }, { "Cache-Control": "no-store" });
          return;
        }
        sendJson(res, 200, await postgresStore.readPendingMessageDelivery(user.username), { "Cache-Control": "private, no-store" });
        return;
      }

      if (url.pathname.startsWith("/api/messages/device-events/") || url.pathname === "/api/messages/events") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) return;
        if (!postgresStore?.pollConversationDeviceEvents) {
          sendJson(res, 503, { code: "conversation_events_unavailable" }, { "Cache-Control": "no-store" });
          return;
        }
        const context = { owner: user.username, token, deviceId: session.sessionId };
        try {
          let result;
          if (req.method === "POST" && url.pathname === "/api/messages/device-events/poll") {
            result = await postgresStore.pollConversationDeviceEvents(context);
          } else if (req.method === "POST" && url.pathname === "/api/messages/device-events/ack") {
            result = await postgresStore.acknowledgeConversationDeviceEvents(context, await collectBody(req));
          } else if (req.method === "GET" && url.pathname === "/api/messages/events") {
            result = await postgresStore.readConversationEvents(context, {
              withUser: url.searchParams.get("withUser"), cursor: url.searchParams.get("cursor") || undefined,
              limit: url.searchParams.get("limit") || undefined
            });
          } else { sendJson(res, 404, { code: "conversation_event_route_not_found" }); return; }
          sendJson(res, 200, result, { "Cache-Control": "private, no-store" });
        } catch (error) {
          if (![400,401,403,404,409].includes(error.status)) throw error;
          sendJson(res, error.status, { code: "conversation_event_request_rejected" }, { "Cache-Control": "no-store" });
        }
        return;
      }

      if (url.pathname === "/api/messages/receipts" && req.method === "POST") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) return;
        if (!postgresStore?.acknowledgeMessageDevice) {
          sendJson(res, 503, { code: "device_receipts_unavailable" }, { "Cache-Control": "no-store" });
          return;
        }
        try {
          const result = await postgresStore.acknowledgeMessageDevice({ owner: user.username, token,
            deviceId: session.sessionId, payload: await collectBody(req) });
          sendJson(res, 200, result, { "Cache-Control": "no-store" });
        } catch (error) {
          if (![400, 401, 403, 404, 409].includes(error.status)) throw error;
          sendJson(res, error.status, { code: "message_receipt_rejected" }, { "Cache-Control": "no-store" });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/messages/replay") {
        const user = ensureMarketplaceUser(store, findSession(store, readAuthToken(req)), res);
        if (!user) return;
        if (!postgresStore?.readMessageReplay) {
          sendJson(res, 503, { code: "message_replay_unavailable", error: "Replay requires PostgreSQL." }, { "Cache-Control": "no-store" });
          return;
        }
        try {
          const page = await postgresStore.readMessageReplay(user.username, {
            cursor: url.searchParams.get("cursor") || "",
            limit: url.searchParams.has("limit") ? url.searchParams.get("limit") : undefined
          });
          sendJson(res, 200, page, { "Cache-Control": "no-store" });
        } catch (error) {
          if (error.status !== 400) throw error;
          sendJson(res, 400, { code: "invalid_message_replay", error: error.message }, { "Cache-Control": "no-store" });
        }
        return;
      }

      if (req.method === "GET" && ["/api/messages/inbox", "/api/messages/history"].includes(url.pathname)) {
        const session = findSession(store, readAuthToken(req));
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) return;
        if (!postgresStore?.readInboxPage || !postgresStore?.readConversationPage) {
          sendJson(res, 503, { code: "message_pagination_unavailable", error: "Paged messaging requires PostgreSQL." });
          return;
        }
        try {
          const options = {
            limit: url.searchParams.has("limit") ? url.searchParams.get("limit") : undefined,
            cursor: url.searchParams.get("cursor") || "",
            order: url.searchParams.get("order") || ""
          };
          const page = url.pathname === "/api/messages/inbox"
            ? await postgresStore.readInboxPage(user.username, options)
            : await postgresStore.readConversationPage(user.username, url.searchParams.get("withUser"), options);
          sendJson(res, 200, page);
        } catch (error) {
          if (error.status !== 400) throw error;
          sendJson(res, 400, { code: "invalid_message_page", error: error.message });
        }
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/messages") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) {
          return;
        }

        const blockedUsernames = postgresStore?.readUserBlockRelationships
          ? new Set(await postgresStore.readUserBlockRelationships(user.username))
          : new Set();
        sendJson(res, 200, buildMessagesSummary(store, user.username, blockedUsernames));
        return;
      }

      if (req.method === "DELETE" && /^\/api\/messages\/[^/]+$/.test(url.pathname)) {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) {
          return;
        }

        const messageId = sanitizePlainText(url.pathname.split("/").pop() || "", 80);
        const existingMessages = (store.messages || []).map(normalizeMessageRecord);
        const targetMessage = existingMessages.find((item) => item.id === messageId);
        if (!targetMessage || targetMessage.senderId !== user.username) {
          sendJson(res, 404, { error: "Ujumbe huo haujapatikana." });
          return;
        }

        if (postgresStore?.deleteMessage) {
          const deleteResult = await postgresStore.deleteMessage(messageId, user.username);
          if (!deleteResult.deleted) {
            sendJson(res, 404, { error: "Ujumbe huo haujapatikana." });
            return;
          }
        } else {
          const messages = existingMessages.filter((item) => item.id !== messageId);
          store = { ...store, messages };
          await writeStore(store);
        }
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "PATCH" && url.pathname === "/api/messages/read") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) {
          return;
        }

        const payload = await collectBody(req);
        const validationError = validateMarkReadPayload(payload);
        if (validationError) {
          sendJson(res, 400, { error: validationError });
          return;
        }

        const targetUser = normalizeIdentifier(payload.withUser, 40);
        const updateResult = postgresStore?.markConversationRead
          ? await postgresStore.markConversationRead(user.username, targetUser)
          : markConversationRead(store, user.username, targetUser);
        if (updateResult.changed || updateResult.didChange) {
          if (!postgresStore?.markConversationRead) {
            store = updateResult.store;
            await writeStore(store);
          }
          emitLiveEvent(user.username, "conversation_read", {
            conversationId: updateResult.conversationId,
            withUser: targetUser,
            readAt: updateResult.readAt
          });
          emitLiveEvent(targetUser, "message_read", {
            conversationId: updateResult.conversationId,
            byUser: user.username,
            readAt: updateResult.readAt
          });
        }

        sendJson(res, 200, { ok: true, readAt: updateResult.readAt });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/notifications") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
        if (!user) {
          return;
        }

        const notifications = postgresStore?.readUserNotifications
          ? await postgresStore.readUserNotifications(user.username, { limit: 100 })
          : buildNotificationsSummary(store, user.username);
        sendJson(res, 200, notifications, { "Cache-Control": "private, no-store" });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/promotions") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res);
        if (!user) {
          return;
        }

        let activeAdPromotions = [];
        if (postgresStore?.readAdCampaigns) {
          try {
            activeAdPromotions = (await postgresStore.readAdCampaigns("", { status: "ACTIVE" }))
              .filter((campaign) => campaign.placementCode === "HOME_FEED_SPONSORED")
              .map((campaign) => ({
                id: campaign.id, productId: campaign.productId, sellerUsername: campaign.ownerUsername,
                type: campaign.durationDays >= 14 ? "premium_14day" : campaign.durationDays >= 7 ? "growth_7day" : campaign.durationDays >= 3 ? "boost_3day" : "starter_day",
                status: "active", amountPaid: campaign.quotedPrice, paymentStatus: "paid",
                startDate: campaign.startsAt, endDate: campaign.endsAt, sponsored: true, campaignId: campaign.id
              }));
          } catch (error) {
            safeConsole("warn", "Ads feed compatibility read failed open", error?.message || error);
          }
        }
        const publicActivePromotions = buildPromotionsSummary(store, { admin: true })
          .filter((promotion) =>
            promotion.status === "active"
            && promotion.paymentStatus === "paid"
          );
        const userScopedPromotions = buildPromotionsSummary(store, { username: user.username });
        const mergedPromotions = [];
        const seenPromotionIds = new Set();

        [...userScopedPromotions, ...publicActivePromotions, ...activeAdPromotions].forEach((promotion) => {
          const promotionId = String(promotion?.id || "").trim();
          if (!promotionId || seenPromotionIds.has(promotionId)) {
            return;
          }
          seenPromotionIds.add(promotionId);
          mergedPromotions.push(promotion);
        });

        sendJson(res, 200, mergedPromotions);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/promotions") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const seller = ensureMarketplaceUser(store, session, res);
        if (!seller) {
          return;
        }

        const payload = await collectBody(req);
        const validationError = validatePromotionPayload(payload);
        if (validationError) {
          sendJson(res, 400, { error: validationError });
          return;
        }

        const product = getProductById(store, sanitizePlainText(payload.productId, 80));
        if (!product) {
          sendJson(res, 404, { error: "Bidhaa ya promotion haijapatikana." });
          return;
        }
        if (product.uploadedBy !== seller.username) {
          sendJson(res, 403, { error: "Unaweza kupromote bidhaa zako tu." });
          return;
        }
        const transactionReference = sanitizePlainText(payload.transactionReference, 80).toUpperCase();
        const duplicateTransaction = (store.payments || []).some((payment) =>
          payment.transactionReference === transactionReference || payment.receiptNumber === transactionReference
        ) || (store.promotions || []).some((promotion) => promotion.transactionReference === transactionReference);
        if (duplicateTransaction) {
          sendJson(res, 409, { error: "Transaction reference hiyo tayari imetumika." });
          return;
        }

        const existingPromotionForType = buildPromotionsSummary(store, { username: seller.username, productId: product.id })
          .some((promotion) =>
            ["pending", "active"].includes(String(promotion.status || "").toLowerCase())
            && promotion.type === payload.type
          );
        if (existingPromotionForType) {
          sendJson(res, 409, { error: "Bidhaa hii tayari ina request au promotion ya type hiyo inayoendelea." });
          return;
        }

        const config = PROMOTION_CONFIG[payload.type] || PROMOTION_CONFIG.starter_day;
        const now = new Date().toISOString();
        const promotion = normalizePromotionRecord({
          productId: product.id,
          sellerUsername: seller.username,
          type: payload.type,
          status: "pending",
          amountPaid: config.amount,
          paymentMethod: "mobile_money",
          transactionReference,
          paymentStatus: "pending",
          startDate: now,
          endDate: new Date(Date.now() + (config.durationDays * 24 * 60 * 60 * 1000)).toISOString(),
          createdAt: now,
          updatedAt: now
        });

        const promotions = [promotion, ...((store.promotions || []).map(normalizePromotionRecord))];
        if (postgresStore?.createPromotion) {
          const promotionResult = await postgresStore.createPromotion(promotion);
          if (!promotionResult.created) {
            const errors = {
              product_not_found: [404, "Bidhaa ya promotion haijapatikana."],
              not_owner: [403, "Unaweza kupromote bidhaa zako tu."],
              active_promotion: [409, "Bidhaa hii tayari ina promotion ya type hiyo inayoendelea."],
              duplicate_transaction: [409, "Transaction reference hiyo tayari imetumika."]
            };
            const [statusCode, message] = errors[promotionResult.code] || [409, "Promotion haikuweza kuhifadhiwa."];
            sendJson(res, statusCode, { error: message, code: promotionResult.code });
            return;
          }
          promotion.rowVersion = promotionResult.rowVersion;
        } else {
          await writeStore({ ...store, promotions });
        }
        await appendAuditLog({
          time: now,
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "promotion_created",
          username: seller.username,
          productId: product.id,
          promotionType: promotion.type
        });
        dispatchBusinessIntelligenceEvent({
          event: "promotion_requested",
          req,
          session,
          product,
          context: { promotionId: promotion.id, promotionType: promotion.type }
        });
        sendJson(res, 200, promotion);
        return;
      }

      if (req.method === "PATCH" && /^\/api\/notifications\/[^/]+\/read$/.test(url.pathname)) {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
        if (!user) {
          return;
        }

        const notificationId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[3] || ""), 80);
        const now = new Date().toISOString();
        let found = false;
        const notifications = (store.notifications || []).map((item) => {
          const normalized = normalizeNotificationRecord(item);
          if (normalized.id !== notificationId || normalized.userId !== user.username) {
            return normalized;
          }
          found = true;
          return normalizeNotificationRecord({
            ...normalized,
            isRead: true,
            readAt: now
          });
        });

        if (!found && !postgresStore?.markNotificationRead) {
          sendJson(res, 404, { error: "Notification haijapatikana." });
          return;
        }

        if (postgresStore?.markNotificationRead) {
          const readResult = await postgresStore.markNotificationRead(notificationId, user.username);
          if (!readResult.updated) {
            sendJson(res, 404, { error: "Notification haijapatikana." });
            return;
          }
          sendJson(res, 200, { ok: true, readAt: readResult.readAt });
        } else {
          store = { ...store, notifications };
          await writeStore(store);
          sendJson(res, 200, { ok: true, readAt: now });
        }
        dispatchBusinessIntelligenceEvent({
          event: "notification_clicked",
          req,
          session,
          context: { notificationId }
        });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/admin/promotions") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        if (!session || !isAdminSession(session)) {
          await denyJson(res, 403, "Hii area ni ya admin tu.", {
            ip: clientIp,
            method: req.method,
            path: url.pathname,
            event: "admin_promotions_denied",
            username: session?.username || "",
            reason: !session ? "missing_or_invalid_session" : "insufficient_role"
          });
          return;
        }

        sendJson(res, 200, buildPromotionsSummary(store, { admin: true }));
        return;
      }

      if (req.method === "PATCH" && /^\/api\/admin\/promotions\/[^/]+\/review$/.test(url.pathname)) {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        if (!session || !isAdminSession(session)) {
          await denyJson(res, 403, "Hii area ni ya admin tu.", {
            ip: clientIp,
            method: req.method,
            path: url.pathname,
            event: "admin_promotion_review_denied",
            username: session?.username || "",
            reason: !session ? "missing_or_invalid_session" : "insufficient_role"
          });
          return;
        }

        const promotionId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[4] || ""), 80);
        const payload = await collectBody(req);
        const validationError = validatePromotionReviewPayload(payload);
        if (validationError) {
          sendJson(res, 400, { error: validationError });
          return;
        }

        const requestedStatus = sanitizePlainText(payload.status, 20).toLowerCase();
        const now = new Date().toISOString();
        let found = false;
        let nextPromotion = null;
        const promotions = (store.promotions || []).map((item) => {
          const normalized = normalizePromotionRecord(item);
          if (normalized.id !== promotionId) {
            return normalized;
          }
          found = true;
          const config = PROMOTION_CONFIG[normalized.type] || PROMOTION_CONFIG.starter_day;
          if (requestedStatus === "active") {
            const product = getProductById(store, normalized.productId);
            nextPromotion = normalizePromotionRecord({
              ...normalized,
              status: "active",
              paymentStatus: "paid",
              amountPaid: Number(normalized.amountPaid || config.amount || 0),
              startDate: now,
              endDate: new Date(Date.now() + (config.durationDays * 24 * 60 * 60 * 1000)).toISOString(),
              approvedAt: now,
              baselineViews: Math.max(0, Number(product?.views || normalized.baselineViews || 0)),
              baselineLikes: Math.max(0, Number(product?.likes || normalized.baselineLikes || 0)),
              disabledAt: "",
              disabledBy: "",
              updatedAt: now
            });
            return nextPromotion;
          }
          nextPromotion = normalizePromotionRecord({
            ...normalized,
            status: "rejected",
            paymentStatus: "failed",
            disabledAt: "",
            disabledBy: "",
            updatedAt: now
          });
          return nextPromotion;
        });

        if (!found) {
          sendJson(res, 404, { error: "Promotion haijapatikana." });
          return;
        }

        if (postgresStore?.updatePromotion) {
          const currentPromotion = (store.promotions || []).map(normalizePromotionRecord).find((item) => item.id === promotionId);
          const promotionResult = await postgresStore.updatePromotion(nextPromotion, currentPromotion?.status || "pending");
          if (!promotionResult.updated) {
            sendJson(res, 409, { error: "Promotion imebadilika. Refresh kisha ujaribu tena.", code: "promotion_state_conflict" });
            return;
          }
          nextPromotion.rowVersion = promotionResult.rowVersion;
        } else {
          await writeStore({ ...store, promotions });
        }
        await appendAuditLog({
          time: now,
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: requestedStatus === "active" ? "promotion_approved" : "promotion_rejected",
          username: session.username,
          promotionId
        });
        if (requestedStatus === "active") {
          dispatchBusinessIntelligenceEvent({
            event: "promotion_started",
            req,
            session,
            productId: nextPromotion?.productId,
            sellerId: nextPromotion?.sellerUsername,
            context: { promotionId, promotionType: nextPromotion?.type }
          });
        }
        sendJson(res, 200, nextPromotion || { ok: true });
        return;
      }

      if (req.method === "PATCH" && /^\/api\/admin\/promotions\/[^/]+\/disable$/.test(url.pathname)) {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        if (!session || !isAdminSession(session)) {
          await denyJson(res, 403, "Hii area ni ya admin tu.", {
            ip: clientIp,
            method: req.method,
            path: url.pathname,
            event: "admin_promotion_disable_denied",
            username: session?.username || "",
            reason: !session ? "missing_or_invalid_session" : "insufficient_role"
          });
          return;
        }

        const promotionId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[4] || ""), 80);
        let found = false;
        const now = new Date().toISOString();
        const promotions = (store.promotions || []).map((item) => {
          const normalized = normalizePromotionRecord(item);
          if (normalized.id !== promotionId) {
            return normalized;
          }
          found = true;
          return normalizePromotionRecord({
            ...normalized,
            status: "disabled",
            disabledAt: now,
            disabledBy: session.username,
            updatedAt: now
          });
        });

        if (!found) {
          sendJson(res, 404, { error: "Promotion haijapatikana." });
          return;
        }

        if (postgresStore?.updatePromotion) {
          const nextPromotion = promotions.find((item) => item.id === promotionId);
          const currentPromotion = (store.promotions || []).map(normalizePromotionRecord).find((item) => item.id === promotionId);
          const promotionResult = await postgresStore.updatePromotion(nextPromotion, currentPromotion?.status || "");
          if (!promotionResult.updated) {
            sendJson(res, 409, { error: "Promotion imebadilika. Refresh kisha ujaribu tena.", code: "promotion_state_conflict" });
            return;
          }
        } else {
          await writeStore({ ...store, promotions });
        }
        await appendAuditLog({
          time: now,
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "promotion_disabled",
          username: session.username,
          promotionId
        });
        const disabledPromotion = promotions.find((item) => item.id === promotionId);
        dispatchBusinessIntelligenceEvent({
          event: "promotion_ended",
          req,
          session,
          productId: disabledPromotion?.productId,
          sellerId: disabledPromotion?.sellerUsername,
          context: { promotionId, reason: "disabled" }
        });
        sendJson(res, 200, { ok: true });
        return;
      }

      if (req.method === "GET" && url.pathname === "/api/reviews") {
        const productId = sanitizePlainText(url.searchParams.get("productId") || "", 80);
        const token = readAuthToken(req);
        const session = token ? findSession(store, token) : null;
        const viewer = session ? getUserByUsername(store, session.username) : null;
        const reviews = postgresStore?.readProductReviews
          ? await postgresStore.readProductReviews(productId, {
            viewerUsername: viewer?.username || "",
            isStaffViewer: Boolean(viewer && isStaffRole(viewer.role))
          })
          : buildReviewSummary(store, productId).reviews;
        sendJson(
          res,
          200,
          buildReviewSummary({ reviews }, productId),
          { "Cache-Control": viewer ? "private, no-store" : "public, max-age=30" }
        );
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/messages") {
        await handleMessageSend(req, res, { store, clientIp, url });
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/reviews") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const reviewer = ensureMarketplaceUser(store, session, res);
        if (!reviewer) {
          return;
        }

        const payload = await collectBody(req);
        const validationError = validateReviewPayload(payload);
        if (validationError) {
          sendJson(res, 400, { error: validationError });
          return;
        }

        const product = getProductById(store, payload.productId);
        if (!product) {
          sendJson(res, 404, { error: "Bidhaa ya review haijapatikana." });
          return;
        }
        if(product.uploadedBy===reviewer.username){sendJson(res,403,{code:'self_review_forbidden',error:'Review inaruhusiwa kwa buyer aliyekamilisha order tu.'});return;}
        const deliveredOrder = (store.orders || []).some((order) =>
          order.productId === product.id
          && order.buyerUsername === reviewer.username
          && order.status === "delivered"
          && order.sellerUsername!==reviewer.username
        );
        if (!deliveredOrder) {
          sendJson(res, 403, { error: "Review inaruhusiwa kwa buyer aliyekamilisha order tu." });
          return;
        }

        const duplicateReview = (store.reviews || []).some((review) =>
          review.productId === product.id && review.userId === reviewer.username
        );
        if (duplicateReview) {
          sendJson(res, 409, { error: "Tayari ume-review bidhaa hii." });
          return;
        }

        const review = normalizeReviewRecord({
          ...payload,
          userId: reviewer.username,
          sellerId: product.uploadedBy,
          verifiedBuyer: true,date:new Date().toISOString()
        });

        const reviews = [review, ...((store.reviews || []).map(normalizeReviewRecord))];
        if (postgresStore?.createReview) {
          const reviewResult = await postgresStore.createReview(review);
          if (!reviewResult.created) {
            sendJson(res, reviewResult.code === "not_delivered" ? 403 : 409, {
              error: reviewResult.code === "not_delivered"
                ? "Review inaruhusiwa kwa buyer aliyekamilisha order tu."
                : "Tayari ume-review bidhaa hii.",
              code: reviewResult.code
            });
            return;
          }
          if(reviewResult.review){review.sellerId=reviewResult.review.sellerId;review.date=reviewResult.review.date;review.verifiedBuyer=true;}
        } else {
          await writeStore({ ...store, reviews });
        }
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "review_created",
          username: reviewer.username,
          productId: product.id,
          sellerId: product.uploadedBy,
          rating: review.rating
        });
        sendJson(res, 200, review);
        return;
      }

      if (req.method === "POST" && url.pathname === "/api/reports") {
        const token = readAuthToken(req);
        const session = findSession(store, token);
        const reporter = ensureMarketplaceUser(store, session, res);
      if (!reporter) {
        return;
      }

      const payload = await collectBody(req);
      const normalizedPayload = normalizeReportRecord({
        ...payload,
        reporterUserId: reporter.username
      });
      const validationError = validateReportPayload(normalizedPayload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }

      if (normalizedPayload.targetUserId && normalizedPayload.targetUserId === reporter.username) {
        sendJson(res, 400, { error: "Huwezi kujiripoti mwenyewe." });
        return;
      }

      if (normalizedPayload.targetType === "product") {
        const targetProduct = getProductById(store, normalizedPayload.targetProductId);
        if (!targetProduct) {
          sendJson(res, 404, { error: "Bidhaa ya kuripoti haijapatikana." });
          return;
        }
        normalizedPayload.targetUserId = targetProduct.uploadedBy;
      } else if (!getUserByUsername(store, normalizedPayload.targetUserId)) {
        sendJson(res, 404, { error: "User ya kuripoti haijapatikana." });
        return;
      }

      const duplicateOpenReport = (store.reports || []).some((report) =>
        report.reporterUserId === reporter.username
        && report.targetType === normalizedPayload.targetType
        && report.targetUserId === normalizedPayload.targetUserId
        && report.targetProductId === normalizedPayload.targetProductId
        && report.status === "open"
      );
      if (duplicateOpenReport) {
        sendJson(res, 409, { error: "Tayari una report ya wazi kwa target hii." });
        return;
      }

      const reports = [normalizedPayload, ...((store.reports || []).map(normalizeReportRecord))];
      if (postgresStore?.createReport) {
        const reportResult = await postgresStore.createReport(normalizedPayload);
        if (!reportResult.created) {
          sendJson(res, 409, { error: "Tayari una report ya wazi kwa target hii.", code: reportResult.code });
          return;
        }
      } else {
        await writeStore({ ...store, reports });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "report_created",
        username: reporter.username,
        targetType: normalizedPayload.targetType,
        targetUserId: normalizedPayload.targetUserId,
        targetProductId: normalizedPayload.targetProductId
      });
      sendJson(res, 200, normalizedPayload);
      return;
    }

    if(req.method==='GET'&&/^\/api\/opportunities\/[^/]+$/.test(url.pathname)){
      res.setHeader('Cache-Control','private, no-store');
      const session=findSession(store,readAuthToken(req)),seller=ensureMarketplaceUser(store,session,res);if(!seller)return;
      if(!canCreateMarketplaceSupply(seller.role)){sendJson(res,403,{code:'opportunity_access_required'});return;}
      let id;try{id=decodeURIComponent(url.pathname.split('/').at(-1));}catch{sendJson(res,404,{code:'opportunity_unavailable'});return;}
      if(!/^[A-Za-z0-9._:-]{1,100}$/.test(id)){sendJson(res,404,{code:'opportunity_unavailable'});return;}
      if(!postgresStore?.readSellerCommerceOpportunities){sendJson(res,503,{code:'opportunity_unavailable'});return;}
      const [item]=await postgresStore.readSellerCommerceOpportunities(seller.username,1,id);
      if(!item){sendJson(res,404,{code:'opportunity_unavailable'});return;}
      sendJson(res,200,{opportunityId:item.opportunityId,type:item.type,source:item.source,queryKey:item.queryKey,productId:item.productId,
        category:item.category,region:item.region,color:item.color,size:item.size,demandScore:item.demandScore,supplyScore:item.supplyScore,
        evidenceCount:item.evidenceCount,status:item.status,expiresAt:item.expiresAt,responseCount:item.responseCount,sellerResponded:item.sellerResponded,
        metadata:{evidenceLevel:item.metadata?.evidenceLevel,evidenceBasis:item.metadata?.evidenceBasis}});return;
    }
    if (req.method === "GET" && url.pathname === "/api/opportunities") {
      const session = findSession(store, readAuthToken(req));
      const seller = ensureMarketplaceUser(store, session, res);
      if (!seller) return;
      if (!canCreateMarketplaceSupply(seller.role)) {
        sendJson(res, 403, { error: "Akaunti hii haiwezi kuona opportunities za supply." });
        return;
      }
      if (!postgresStore?.readSellerCommerceOpportunities) {
        sendJson(res, 200, { items: [], metrics: {}, privacy: "aggregate-only" });
        return;
      }
      try {
        await refreshCommerceOpportunities({ force: true });
        const [items, metrics] = await Promise.all([
          postgresStore.readSellerCommerceOpportunities(seller.username, Number(url.searchParams.get("limit") || 20)),
          postgresStore.readCommerceLoopMetrics?.(seller.username) || Promise.resolve({})
        ]);
        sendJson(res, 200, { items, metrics, privacy: "aggregate-only" });
      } catch (error) {
        console.warn("[WINGA] Seller opportunities failed open.", error?.message || error);
        sendJson(res, 200, { items: [], metrics: {}, privacy: "aggregate-only", unavailable: true });
      }
      return;
    }

    if (req.method === "POST" && getOpportunityDecisionMatch(url.pathname)) {
      const session = findSession(store, readAuthToken(req));
      const seller = ensureMarketplaceUser(store, session, res);
      if (!seller) return;
      if (!canCreateMarketplaceSupply(seller.role)) {
        sendJson(res, 403, { error: "Akaunti hii haiwezi kujibu opportunity ya supply." });
        return;
      }
      if (!postgresStore?.recordSellerOpportunityDecision) {
        sendJson(res, 503, { error: "Opportunity response haipatikani kwa sasa.", code: "opportunity_response_unavailable" });
        return;
      }
      const opportunityId = decodeURIComponent(getOpportunityDecisionMatch(url.pathname)[1] || "").trim().slice(0, 100);
      const payload = await collectBody(req);
      const actionType = String(payload?.actionType || "").trim().toLowerCase();
      if (!opportunityId || !["ignore", "dismiss"].includes(actionType)) {
        sendJson(res, 400, { error: "Opportunity response si sahihi.", code: "invalid_opportunity_response" });
        return;
      }
      const result = await postgresStore.recordSellerOpportunityDecision({
        opportunityId,
        sellerId: seller.username,
        actionType
      });
      if (!result?.recorded) {
        const status = result?.code === "opportunity_not_found" ? 404 : 400;
        sendJson(res, status, { error: "Opportunity haijapatikana au imeisha muda.", code: result?.code || "opportunity_response_failed" });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "seller_opportunity_decision",
        username: seller.username,
        opportunityId,
        actionType
      });
      sendJson(res, 200, result, { "Cache-Control": "private, no-store", "Pragma": "no-cache" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/analytics/summary") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res, { allowStaff: true });
      if (!user) {
        return;
      }

      const analyticsAccessScope = getAnalyticsAccessScope(user, session);
      if (!analyticsAccessScope) {
        await denyJson(res, 403, "Analytics hazipatikani kwa akaunti hii.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "analytics_summary_denied",
          username: user.username,
          reason: user.role !== session.role ? "session_role_mismatch" : "insufficient_role"
        });
        return;
      }

      const requestedScope = String(url.searchParams.get("scope") || "").trim().toLowerCase();
      const requestedSeller = String(
        url.searchParams.get("sellerId")
        || url.searchParams.get("seller")
        || url.searchParams.get("username")
        || ""
      ).trim();
      const invalidScope = analyticsAccessScope === "self"
        ? Boolean((requestedScope && requestedScope !== "self") || (requestedSeller && requestedSeller !== user.username))
        : Boolean((requestedScope && requestedScope !== "platform") || requestedSeller);
      if (invalidScope) {
        await denyJson(res, 403, "Analytics scope uliyoomba hairuhusiwi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "analytics_summary_denied",
          username: user.username,
          targetUserId: requestedSeller,
          reason: "invalid_analytics_scope"
        });
        return;
      }

      const isAdminAnalytics = analyticsAccessScope === "platform";
      const analytics = buildAnalytics(store, user.username, isAdminAnalytics);
      const requestedAnalyticsDays = Number(url.searchParams.get("days") || 30);
      const analyticsWindowDays = [7, 30, 90].includes(requestedAnalyticsDays) ? requestedAnalyticsDays : 30;
      if (!isAdminAnalytics) {
        analytics.timeSeries = {
          schemaVersion: "seller-analytics-time-series-v1",
          privacy: "seller-scoped-aggregate-only",
          windowDays: analyticsWindowDays,
          points: [],
          error: "unavailable"
        };
      }
      if (!isAdminAnalytics && postgresStore?.readSellerAnalyticsTimeSeries) {
        try {
          analytics.timeSeries = await postgresStore.readSellerAnalyticsTimeSeries(user.username, {
            windowDays: analyticsWindowDays
          });
        } catch (error) {
          analytics.timeSeries = {
            schemaVersion: "seller-analytics-time-series-v1",
            privacy: "seller-scoped-aggregate-only",
            windowDays: analyticsWindowDays,
            points: [],
            error: "unavailable"
          };
        }
      }
      if (!isAdminAnalytics && postgresStore?.readSellerDemandSummary) {
        try {
          const demandRows = await postgresStore.readSellerDemandSummary(user.username, 10);
          analytics.demand = {
            totalDemand: demandRows.reduce((sum, item) => sum + Number(item.totalDemand || 0), 0),
            waitingUsers: demandRows.reduce((sum, item) => sum + Number(item.waitingUsers || 0), 0),
            restockInterest: demandRows.reduce((sum, item) => sum + Number(item.restockInterest || 0), 0),
            mostRequestedProducts: demandRows,
            mostRequestedColors: Object.entries(demandRows.reduce((accumulator, summary) => {
              (summary.topColors || []).forEach((item) => {
                const color = String(item.color || "").trim();
                if (color) accumulator[color] = (accumulator[color] || 0) + Number(item.count || 0);
              });
              return accumulator;
            }, {})).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([color, count]) => ({ color, count })),
            mostRequestedSizes: Object.entries(demandRows.reduce((accumulator, summary) => {
              (summary.topSizes || []).forEach((item) => {
                const size = String(item.size || "").trim();
                if (size) accumulator[size] = (accumulator[size] || 0) + Number(item.count || 0);
              });
              return accumulator;
            }, {})).sort((a, b) => b[1] - a[1]).slice(0, 8).map(([size, count]) => ({ size, count }))
          };
        } catch (error) {
          analytics.demand = analytics.demand || { error: "unavailable" };
        }
      }
      if (!isAdminAnalytics && postgresStore?.readCommerceGoals) {
        try {
          analytics.commerceGoals = await postgresStore.readCommerceGoals(user.username, 6);
        } catch (error) {
          analytics.commerceGoals = [];
        }
      }
      if (!isAdminAnalytics && postgresStore?.readIntelligenceRecommendations) {
        try {
          const [personal, seller] = await Promise.all([
            postgresStore.readIntelligenceRecommendations("person", user.username, 4),
            postgresStore.readIntelligenceRecommendations("seller", user.username, 8)
          ]);
          analytics.intelligenceRecommendations = {
            schemaVersion: "intelligence-recommendations-v1",
            privacy: "self-scoped",
            personal,
            seller
          };
        } catch (error) {
          analytics.intelligenceRecommendations = { personal: [], seller: [], error: "unavailable" };
        }
      }
      if (!isAdminAnalytics && postgresStore?.readSellerVideoAnalytics) {
        try {
          analytics.video = await postgresStore.readSellerVideoAnalytics(user.username, {
            windowDays: analyticsWindowDays,
            limit: 5,
            meaningfulWatchMs: VIDEO_MEANINGFUL_WATCH_MS
          });
        } catch (error) {
          analytics.video = {
            ...(analytics.video || buildEmptySellerVideoAnalytics()),
            error: "unavailable"
          };
        }
      }
      if (!isAdminAnalytics && postgresStore?.readSellerCommerceOpportunities) {
        try {
          await refreshCommerceOpportunities({ force: true });
          analytics.commerceLearning = {
            opportunities: await postgresStore.readSellerCommerceOpportunities(user.username, 20),
            metrics: await postgresStore.readCommerceLoopMetrics(user.username),
            experiment: await postgresStore.readCommerceExperimentMetrics?.(user.username),
            outcomes: await postgresStore.readCommerceOutcomeMetrics?.(user.username),
            privacy: "aggregate-only"
          };
        } catch (error) {
          analytics.commerceLearning = { opportunities: [], metrics: {}, privacy: "aggregate-only", error: "unavailable" };
        }
      }
      if (isAdminAnalytics && postgresStore?.readRegionalSupplySnapshots) {
        try {
          analytics.regionalSupply = await postgresStore.readRegionalSupplySnapshots(100);
          analytics.commerceLearning = {
            metrics: await postgresStore.readCommerceLoopMetrics(""),
            experiment: await postgresStore.readCommerceExperimentMetrics?.(""),
            outcomes: await postgresStore.readCommerceOutcomeMetrics?.(""),
            privacy: "aggregate-only"
          };
        } catch (error) {
          analytics.regionalSupply = [];
        }
      }
      if (isAdminAnalytics && postgresStore?.readSocialAnalyticsSummary) {
        try {
          analytics.social = await postgresStore.readSocialAnalyticsSummary({
            windowDays: analyticsWindowDays
          });
        } catch (error) {
          analytics.social = {
            schemaVersion: "social-analytics-v1",
            privacy: "aggregate-only",
            windowDays: analyticsWindowDays,
            events: {},
            error: "unavailable"
          };
        }
      }
      try {
        const searchDemandSummary = postgresStore?.readSearchDemandSummary
          ? await postgresStore.readSearchDemandSummary(10)
          : (store.searchDemandSummary || summarizeSearchDemandEvents(store.searchDemandEvents || [], { limit: 10 }));
        analytics.searchDemand = searchDemandSummary;
        analytics.market = {
          ...(analytics.market || {}),
          searchDemand: searchDemandSummary,
          trendingSearches: searchDemandSummary?.trendingSearches || [],
          zeroResultOpportunities: searchDemandSummary?.zeroResultOpportunities || [],
          lowSupplyOpportunities: searchDemandSummary?.lowSupplyOpportunities || [],
          regionalTrends: searchDemandSummary?.regionalDemand || []
        };
      } catch (error) {
        analytics.searchDemand = { error: "unavailable" };
      }
      sendJson(res, 200, analytics, { "Cache-Control": "private, no-store", "Pragma": "no-cache" });
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/products") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_products_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }

      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_products_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      const statusFilter = url.searchParams.get("status") || "";
      const adminProducts = (store.products || []).filter((product) =>
        !statusFilter || product.status === statusFilter
      );
      sendJson(res, 200, adminProducts);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/orders") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_orders_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }

      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_orders_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      const paymentStatusFilter = url.searchParams.get("paymentStatus") || "";
      const statusFilter = url.searchParams.get("status") || "";
      const adminOrders = (store.orders || []).filter((order) => {
        const paymentMatch = !paymentStatusFilter || order.paymentStatus === paymentStatusFilter;
        const statusMatch = !statusFilter || order.status === statusFilter;
        return paymentMatch && statusMatch;
      });
      sendJson(res, 200, adminOrders);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/payments") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_payments_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }

      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_payments_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      const paymentStatusFilter = url.searchParams.get("paymentStatus") || "";
      const adminPayments = (store.payments || [])
        .map(normalizePaymentRecord)
        .filter((payment) => !paymentStatusFilter || payment.paymentStatus === paymentStatusFilter)
        .map((payment) => {
          const relatedOrder = getOrderById(store, payment.orderId);
          return {
            ...payment,
            orderStatus: relatedOrder?.status || "",
            amountPaid: Number(payment.amountPaid || relatedOrder?.price || 0),
            buyerUsername: payment.buyerUsername || relatedOrder?.buyerUsername || "",
            payerDetails: payment.payerDetails || {}
          };
        });

      sendJson(res, 200, adminPayments);
      return;
    }

    if (req.method === "GET" && url.pathname === "/api/admin/payment-reconciliations") {
      const session = findSession(store, readAuthToken(req));
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "payment_reconciliation_list_denied", reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "payment_reconciliation_list_denied", username: session.username,
          reason: "insufficient_role"
        });
        return;
      }
      if (!postgresStore?.readPaymentReconciliationPage) {
        sendJson(res, 503, { error: "Payment reconciliation store haipatikani.", code: "reconciliation_store_unavailable" });
        return;
      }
      const status = sanitizePlainText(url.searchParams.get("status") || "", 40).toLowerCase();
      const allowedStatuses = ["", "open", "in_review", "refund_pending", "resolved", "rejected"];
      if (!allowedStatuses.includes(status)) {
        sendJson(res, 400, { error: "Reconciliation status si sahihi." });
        return;
      }
      const page = await postgresStore.readPaymentReconciliationPage({
        status,
        cursor: url.searchParams.get("cursor") || "",
        limit: url.searchParams.get("limit") || 25
      });
      sendJson(res, 200, page);
      return;
    }

    if (req.method === "PATCH" && /^\/api\/admin\/payment-reconciliations\/[^/]+$/.test(url.pathname)) {
      const session = findSession(store, readAuthToken(req));
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "payment_reconciliation_update_denied", reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin tu.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "payment_reconciliation_update_denied", username: session.username,
          reason: "insufficient_role"
        });
        return;
      }
      const adminUser = getUserByUsername(store, session.username);
      if (!adminUser || !await requireFreshStepUpForSensitiveAction({
        session,
        user: adminUser,
        req,
        res,
        clientIp,
        action: "admin_payment_reconciliation_update"
      })) {
        return;
      }
      if (!postgresStore?.transitionPaymentReconciliationCase) {
        sendJson(res, 503, { error: "Payment reconciliation store haipatikani.", code: "reconciliation_store_unavailable" });
        return;
      }
      const caseId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[4] || ""), 120);
      const payload = await collectBody(req);
      const action = sanitizePlainText(payload?.action || "", 40).toLowerCase();
      const note = sanitizePlainText(payload?.note || "", 500);
      const outcome = sanitizePlainText(payload?.outcome || "", 60).toLowerCase();
      const expectedVersion = Number.parseInt(payload?.expectedVersion, 10);
      const transitions = {
        start_review: "in_review",
        request_refund: "refund_pending",
        resolve: "resolved",
        reject: "rejected"
      };
      const nextStatus = transitions[action] || "";
      const allowedOutcomes = ["", "refunded", "manual_adjustment", "no_action", "duplicate_callback"];
      if (!caseId || !nextStatus || !note || !Number.isFinite(expectedVersion) || expectedVersion < 1
        || !allowedOutcomes.includes(outcome) || (action === "resolve" && !outcome)
        || (action === "resolve" && outcome === "refunded")) {
        sendJson(res, 400, { error: "Payment reconciliation action si sahihi." });
        return;
      }
      if (action === "request_refund" && (!PAYMENT_REFUND_WEBHOOK_URL || !PAYMENT_REFUND_WEBHOOK_SECRET || !PAYMENT_REFUND_CALLBACK_SECRET)) {
        sendJson(res, 503, { error: "Automated refund provider haijasanidiwa.", code: "refund_provider_unavailable" });
        return;
      }
      const result = await postgresStore.transitionPaymentReconciliationCase(caseId, {
        status: nextStatus,
        actor: session.username,
        expectedVersion,
        resolution: { action, outcome, note }
      });
      if (!result.updated) {
        const conflict = ["reconciliation_version_conflict", "reconciliation_state_conflict", "reconciliation_transition_invalid"].includes(result.code);
        sendJson(res, conflict ? 409 : 404, {
          error: conflict ? "Reconciliation case imebadilika; refresh kabla ya kuendelea." : "Reconciliation case haijapatikana.",
          code: result.code,
          currentVersion: result.currentVersion || 0
        });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: "payment_reconciliation_updated", username: session.username,
        caseId, action, outcome, nextStatus, expectedVersion
      });
      sendJson(res, 200, result.item);
      return;
    }
    if (req.method === "GET" && url.pathname === "/api/admin/media/videos") {
      const session = findSession(store, readAuthToken(req));
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "video_moderation_list_denied", reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "video_moderation_list_denied", username: session.username, reason: "insufficient_role"
        });
        return;
      }
      if (!postgresStore?.listVideoModerationQueue) {
        sendJson(res, 503, { error: "Video moderation store haipatikani.", code: "video_moderation_unavailable" });
        return;
      }
      const status = sanitizePlainText(url.searchParams.get("status") || "pending", 24).toLowerCase();
      if (!["pending", "approved", "rejected"].includes(status)) {
        sendJson(res, 400, { error: "Video moderation status si sahihi." });
        return;
      }
      const items = await postgresStore.listVideoModerationQueue({ status, limit: url.searchParams.get("limit") || 50 });
      sendJson(res, 200, { items, status, limit: Math.min(100, Math.max(1, Number(url.searchParams.get("limit") || 50) || 50)) });
      return;
    }

    if (req.method === "PATCH" && /^\/api\/admin\/media\/videos\/[^/]+$/.test(url.pathname)) {
      const session = findSession(store, readAuthToken(req));
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "video_moderation_denied", reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "video_moderation_denied", username: session.username, reason: "insufficient_role"
        });
        return;
      }
      if (!postgresStore?.moderateProductVideo) {
        sendJson(res, 503, { error: "Video moderation store haipatikani.", code: "video_moderation_unavailable" });
        return;
      }
      const providerId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[5] || ""), 200);
      const payload = await collectBody(req);
      const status = sanitizePlainText(payload?.status || "", 24).toLowerCase();
      const note = sanitizePlainText(payload?.moderationNote || "", 500);
      if (!providerId || !["approved", "rejected"].includes(status) || (status === "rejected" && !note)) {
        sendJson(res, 400, { error: "Video moderation action si sahihi." });
        return;
      }
      const notification = normalizeNotificationRecord({
        id: `notification-${crypto.randomUUID()}`,
        type: "message",
        variant: status === "approved" ? "success" : "warning",
        title: status === "approved" ? "Video imekubaliwa" : "Video imekataliwa",
        body: status === "approved" ? "Video ya bidhaa yako imekubaliwa." : `Video ya bidhaa yako imekataliwa. Sababu: ${note}`,
        isRead: false,
        createdAt: new Date().toISOString()
      });
      const result = await postgresStore.moderateProductVideo(providerId, {
        status, note, moderatedBy: session.username
      }, notification);
      if (!result.updated) {
        sendJson(res, result.code === "invalid_status" ? 400 : 404, { error: "Video haijapatikana kwa moderation.", code: result.code });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: "product_video_moderated", username: session.username,
        providerId, productId: result.productId, status
      });
      emitLiveEvent(result.sellerId, "notification", { notification: { ...notification, userId: result.sellerId } });
      sendJson(res, 200, { ...result, providerId, status, moderationNote: note });
      return;
    }
    if (req.method === "PATCH" && /^\/api\/admin\/reports\/[^/]+$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_report_review_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }
      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_report_review_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      const reportId = sanitizePlainText(decodeURIComponent(url.pathname.split("/")[4] || ""), 80);
      const payload = await collectBody(req);
      const validationError = validateReportReviewPayload(payload);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }

      const report = (store.reports || []).find((item) => item.id === reportId);
      if (!report) {
        sendJson(res, 404, { error: "Report haijapatikana." });
        return;
      }

      const updatedReport = normalizeReportRecord({
        ...report,
        status: payload.status,
        reviewNote: payload.reviewNote || report.reviewNote || "",
        reviewedBy: session.username,
        updatedAt: new Date().toISOString()
      });

      if (postgresStore?.reviewReport) {
        const reportResult = await postgresStore.reviewReport(updatedReport, report.status || "open");
        if (!reportResult.updated) {
          sendJson(res, 409, { error: "Report imebadilika. Refresh kisha ujaribu tena.", code: "report_state_conflict" });
          return;
        }
        updatedReport.rowVersion = reportResult.rowVersion;
      } else {
        await writeStore({
          ...store,
          reports: (store.reports || []).map((item) => item.id === reportId ? updatedReport : item)
        });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "report_reviewed",
        username: session.username,
        reportId,
        status: payload.status
      });
      sendJson(res, 200, updatedReport);
      return;
    }

    if (req.method === "PATCH" && /^\/api\/admin\/products\/[^/]+\/moderate$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        await denyJson(res, 401, "Session imeisha au si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_product_moderation_denied",
          reason: "missing_or_invalid_session"
        });
        return;
      }

      if (!canModerateSession(session)) {
        await denyJson(res, 403, "Hii area ni ya admin au moderator tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_product_moderation_denied",
          username: session.username,
          reason: "insufficient_role"
        });
        return;
      }

      const productId = decodeURIComponent(url.pathname.split("/")[4] || "");
      const payload = await collectBody(req);
      if (!payload || !isValidProductStatus(payload.status)) {
        sendJson(res, 400, { error: "Status ya moderation si sahihi." });
        return;
      }

      const existingProduct = (store.products || []).find((item) => item.id === productId);
      if (!existingProduct) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }

      const moderatedProduct = {
        ...existingProduct,
        status: payload.status,
        moderationNote: sanitizePlainText(payload.moderationNote, 240),
        moderatedAt: new Date().toISOString(),
        moderatedBy: session.username,
        updatedAt: new Date().toISOString()
      };
      const sellerNotification = normalizeNotificationRecord({
        userId: existingProduct.uploadedBy,
        type: "message",
        variant: payload.status === "approved" ? "success" : "warning",
        title: payload.status === "approved" ? "Bidhaa imekubaliwa" : "Bidhaa imekataliwa",
        body: payload.status === "approved"
          ? `Bidhaa yako "${existingProduct.name || existingProduct.id}" imekubaliwa.`
          : `Bidhaa yako "${existingProduct.name || existingProduct.id}" imekataliwa. Sababu: ${moderatedProduct.moderationNote || "Hakuna maelezo."}`,
        conversationId: existingProduct.id,
        isRead: false,
        createdAt: new Date().toISOString()
      });

      if (postgresStore?.moderateProduct) {
        const moderationResult = await postgresStore.moderateProduct(productId, moderatedProduct, sellerNotification);
        if (!moderationResult.updated) {
          sendJson(res, 409, { error: "Bidhaa imebadilika wakati wa moderation. Jaribu tena." });
          return;
        }
        moderatedProduct.rowVersion = moderationResult.rowVersion;
      } else {
        const products = (store.products || []).map((item) =>
          item.id === productId ? moderatedProduct : item
        );
        await writeStore({
          ...store,
          products,
          notifications: [sellerNotification, ...((store.notifications || []).map(normalizeNotificationRecord))]
        });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "product_moderated",
        username: session.username,
        productId,
        status: payload.status
      });
      emitLiveEvent(existingProduct.uploadedBy, "notification", { notification: sellerNotification });
      sendJson(res, 200, moderatedProduct);
      return;
    }

    if (req.method === "PATCH" && url.pathname === "/api/users/primary-category") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) {
        return;
      }

      const payload = await collectBody(req);
      const normalizedUsername = normalizeIdentifier(payload?.username, 40);
      if (!payload || !isSafeIdentifier(normalizedUsername, 3, 40)) {
        sendJson(res, 400, { error: "Taarifa za user si sahihi." });
        return;
      }

      if (user.username !== normalizedUsername) {
        sendJson(res, 403, { error: "Huruhusiwi kubadilisha category ya user mwingine." });
        return;
      }

      const normalizedCategory = normalizeCategoryEntry({
        value: payload.primaryCategory,
        label: payload.primaryCategory
      })?.value || "";
      if (!normalizedCategory && payload.primaryCategory) {
        await appendAuditLog({
          time: new Date().toISOString(),
          level: "warn",
          event: "primary_category_update_ignored",
          actor: normalizedUsername,
          category: "user_profile",
          detail: "Ignored invalid primary category update payload.",
          metadata: {
            requestedCategory: String(payload.primaryCategory || "")
          }
        });
      }

      const users = (store.users || []).map((item) =>
        item.username === normalizedUsername ? { ...item, primaryCategory: normalizedCategory } : item
      );

      const sessions = (store.sessions || []).map((item) =>
        item.username === normalizedUsername ? { ...item, primaryCategory: normalizedCategory } : item
      );
      if (postgresStore?.updateUserRecord) {
        const updatedUser = normalizeUserRecord({ ...user, primaryCategory: normalizedCategory, updatedAt: new Date().toISOString() });
        const userResult = await postgresStore.updateUserRecord(updatedUser, {
          expectedRowVersion: Number(user.rowVersion || 0)
        });
        if (!userResult.updated) {
          sendJson(res, 409, { error: "Profile imebadilika. Refresh kisha ujaribu tena.", code: "user_state_conflict" });
          return;
        }
      } else {
        await writeStore({
          ...store,
          categories: normalizedCategory
            ? mergeCategories(store.categories || [], [{ value: normalizedCategory, label: normalizedCategory }])
            : mergeCategories(store.categories || []),
          users,
          sessions
        });
      }
      sendJson(res, 200, { ok: true });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/users/me/whatsapp/request-change") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) {
        return;
      }
      if (!await requireFreshStepUpForSensitiveAction({
        session, user, req, res, clientIp, action: "whatsapp_change"
      })) {
        return;
      }

      const payload = await collectBody(req);
      const nextWhatsappNumber = String(payload?.whatsappNumber || payload?.phoneNumber || "").replace(/\D/g, "").slice(0, 20);
      if (!isValidWhatsapp(nextWhatsappNumber)) {
        sendJson(res, 400, { error: "Weka namba mpya ya WhatsApp sahihi." });
        return;
      }

      const activeWhatsappNumber = String(user.whatsappNumber || user.phoneNumber || "").replace(/\D/g, "").slice(0, 20);
      if (nextWhatsappNumber === activeWhatsappNumber) {
        sendJson(res, 409, { error: "Namba hiyo tayari ndiyo WhatsApp number ya account yako.", code: "phone_unchanged" });
        return;
      }

      const conflictingUser = (store.users || []).find((item) =>
        item.username !== user.username
        && (
          String(item.phoneNumber || "").replace(/\D/g, "").slice(0, 20) === nextWhatsappNumber
          || String(item.whatsappNumber || "").replace(/\D/g, "").slice(0, 20) === nextWhatsappNumber
          || String(item.pendingWhatsappNumber || "").replace(/\D/g, "").slice(0, 20) === nextWhatsappNumber
        )
      );
      if (conflictingUser) {
        sendJson(res, 409, { error: "Namba hiyo tayari inatumika kwenye account nyingine.", code: "phone_conflict" });
        return;
      }

      if (NODE_ENV === "production" && !isAccountRecoveryReady()) {
        sendJson(res, 503, {
          error: "Huduma ya kuthibitisha namba haipatikani kwa sasa. Namba yako ya sasa haijabadilishwa.",
          code: "phone_verification_unavailable"
        }, { "Cache-Control": "no-store", "Retry-After": "60" });
        return;
      }

      const now = new Date().toISOString();
      const verificationCode = generateVerificationCode();
      const challengeId = `verification-${crypto.randomUUID()}`;
      const expiresAt = new Date(Date.now() + WHATSAPP_VERIFICATION_CODE_TTL_MS).toISOString();
      const codeHash = createWhatsappVerificationCodeHash(user.username, nextWhatsappNumber, verificationCode);
      if (!codeHash) {
        sendJson(res, 503, {
          error: "Huduma ya kuthibitisha namba haipatikani kwa sasa.",
          code: "phone_verification_unavailable"
        }, { "Cache-Control": "no-store", "Retry-After": "60" });
        return;
      }

      const pendingUser = normalizeUserRecord({
        ...user,
        pendingWhatsappNumber: nextWhatsappNumber,
        pendingWhatsappCodeHash: serializePendingWhatsappCodeHash(codeHash, 0),
        pendingWhatsappRequestedAt: now,
        pendingWhatsappExpiresAt: expiresAt,
        updatedAt: now
      });
      const pendingResult = await persistSelfUserRecordChange(store, user, pendingUser);
      if (!pendingResult.updated) {
        sendJson(res, 409, {
          error: pendingResult.conflictField === "phoneNumber"
            ? "Namba hiyo tayari inatumika kwenye account nyingine."
            : "Profile imebadilika. Refresh kisha ujaribu tena.",
          code: "user_state_conflict"
        });
        return;
      }

      const delivery = await dispatchWhatsappVerificationCode({
        challengeId,
        username: user.username,
        destination: nextWhatsappNumber,
        code: verificationCode,
        expiresAt
      });
      if (!delivery.delivered) {
        const rollbackUser = normalizeUserRecord(clearPendingWhatsappState({
          ...pendingResult.user,
          updatedAt: new Date().toISOString()
        }));
        await persistSelfUserRecordChange(store, pendingResult.user, rollbackUser);
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "whatsapp_change_delivery_failed",
          username: user.username,
          reason: delivery.mode
        });
        sendJson(res, 503, {
          error: "Code ya kuthibitisha haikuweza kutumwa. Namba yako ya sasa haijabadilishwa.",
          code: "phone_verification_delivery_failed"
        }, { "Cache-Control": "no-store", "Retry-After": "60" });
        return;
      }

      await appendAuditLog({
        time: now,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "whatsapp_change_requested",
        username: user.username,
        destinationLast4: nextWhatsappNumber.slice(-4),
        deliveryMode: delivery.mode
      });

      sendJson(res, 202, {
        ok: true,
        verificationRequired: true,
        pendingWhatsappNumber: nextWhatsappNumber,
        expiresAt,
        deliveryMode: delivery.mode,
        ...(WHATSAPP_VERIFICATION_PREVIEW_MODE && delivery.mode === "preview" ? { previewCode: verificationCode } : {})
      }, { "Cache-Control": "no-store" });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/users/me/whatsapp/verify-change") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) {
        return;
      }
      if (!await requireFreshStepUpForSensitiveAction({
        session, user, req, res, clientIp, action: "whatsapp_change"
      })) {
        return;
      }

      const payload = await collectBody(req);
      const code = String(payload?.code || "").replace(/\D/g, "").slice(0, 6);
      if (!isValidVerificationCode(code)) {
        sendJson(res, 400, { error: "Weka verification code ya tarakimu 6.", code: "invalid_verification_code" });
        return;
      }
      if (!user.pendingWhatsappNumber || !user.pendingWhatsappCodeHash || !user.pendingWhatsappExpiresAt) {
        sendJson(res, 409, { error: "Hakuna mabadiliko ya WhatsApp yanayosubiri verification.", code: "phone_challenge_missing" });
        return;
      }

      if (new Date(user.pendingWhatsappExpiresAt).getTime() <= Date.now()) {
        const expiredUser = normalizeUserRecord(clearPendingWhatsappState({
          ...user,
          updatedAt: new Date().toISOString()
        }));
        await persistSelfUserRecordChange(store, user, expiredUser);
        sendJson(res, 410, { error: "Verification code imeexpire. Omba code mpya ya WhatsApp.", code: "phone_challenge_expired" });
        return;
      }

      const pendingCode = parsePendingWhatsappCodeHash(user.pendingWhatsappCodeHash);
      if (!pendingCode.codeHash || pendingCode.attempts >= WHATSAPP_VERIFICATION_MAX_ATTEMPTS) {
        const lockedUser = normalizeUserRecord(clearPendingWhatsappState({
          ...user,
          updatedAt: new Date().toISOString()
        }));
        await persistSelfUserRecordChange(store, user, lockedUser);
        sendJson(res, 423, { error: "Verification challenge imefungwa. Omba code mpya.", code: "phone_challenge_locked" });
        return;
      }

      const submittedHash = createWhatsappVerificationCodeHash(user.username, user.pendingWhatsappNumber, code);
      if (!submittedHash || !timingSafeStringEqual(pendingCode.codeHash, submittedHash)) {
        const nextAttempts = pendingCode.attempts + 1;
        const exhausted = nextAttempts >= WHATSAPP_VERIFICATION_MAX_ATTEMPTS;
        const rejectedUser = normalizeUserRecord(exhausted
          ? clearPendingWhatsappState({ ...user, updatedAt: new Date().toISOString() })
          : {
              ...user,
              pendingWhatsappCodeHash: serializePendingWhatsappCodeHash(pendingCode.codeHash, nextAttempts),
              updatedAt: new Date().toISOString()
            });
        const rejectedResult = await persistSelfUserRecordChange(store, user, rejectedUser);
        if (!rejectedResult.updated) {
          sendJson(res, 409, { error: "Profile imebadilika. Refresh kisha ujaribu tena.", code: "user_state_conflict" });
          return;
        }
        sendJson(res, exhausted ? 423 : 401, {
          error: exhausted ? "Verification challenge imefungwa. Omba code mpya." : "Verification code ya WhatsApp si sahihi.",
          code: exhausted ? "phone_challenge_locked" : "invalid_verification_code",
          attemptsRemaining: Math.max(0, WHATSAPP_VERIFICATION_MAX_ATTEMPTS - nextAttempts)
        });
        return;
      }

      const verifiedWhatsappNumber = String(user.pendingWhatsappNumber || "").replace(/\D/g, "").slice(0, 20);
      const conflictingUser = (store.users || []).find((item) =>
        item.username !== user.username
        && (
          String(item.phoneNumber || "").replace(/\D/g, "").slice(0, 20) === verifiedWhatsappNumber
          || String(item.whatsappNumber || "").replace(/\D/g, "").slice(0, 20) === verifiedWhatsappNumber
        )
      );
      if (conflictingUser) {
        sendJson(res, 409, { error: "Namba hiyo tayari inatumika kwenye account nyingine.", code: "phone_conflict" });
        return;
      }

      const now = new Date().toISOString();
      const verifiedUser = normalizeUserRecord(clearPendingWhatsappState({
        ...user,
        phoneNumber: verifiedWhatsappNumber,
        whatsappNumber: verifiedWhatsappNumber,
        whatsappVerificationStatus: "verified",
        whatsappVerifiedAt: now,
        updatedAt: now
      }));
      const verifiedResult = await persistSelfUserRecordChange(store, user, verifiedUser, { syncWhatsapp: true });
      if (!verifiedResult.updated) {
        sendJson(res, 409, {
          error: verifiedResult.conflictField === "phoneNumber"
            ? "Namba hiyo tayari inatumika kwenye account nyingine."
            : "Profile imebadilika. Refresh kisha ujaribu tena.",
          code: "user_state_conflict"
        });
        return;
      }

      await appendAuditLog({
        time: now,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "whatsapp_change_verified",
        username: user.username,
        destinationLast4: verifiedWhatsappNumber.slice(-4)
      });

      sendJson(res, 200, buildSelfSessionPayload(verifiedResult.user, { session }), { "Cache-Control": "no-store" });
      return;
    }
    if (req.method === "PATCH" && url.pathname === "/api/users/me/profile") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) {
        return;
      }

      const payload = await collectBody(req);
      if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
        sendJson(res, 400, { error: "Payload ya profile si sahihi." });
        return;
      }

      const hasProfileImage = Object.prototype.hasOwnProperty.call(payload, "profileImage");
      const hasPhoneUpdate = Object.prototype.hasOwnProperty.call(payload, "phoneNumber")
        || Object.prototype.hasOwnProperty.call(payload, "whatsappNumber");
      const hasPaymentUpdate = Object.prototype.hasOwnProperty.call(payload, "paymentProvider")
        || Object.prototype.hasOwnProperty.call(payload, "paymentNumber")
        || Object.prototype.hasOwnProperty.call(payload, "paymentRecipientName")
        || Object.prototype.hasOwnProperty.call(payload, "paymentInstructions");
      if ((hasPhoneUpdate || hasPaymentUpdate) && !await requireFreshStepUpForSensitiveAction({
        session,
        user,
        req,
        res,
        clientIp,
        action: hasPaymentUpdate ? "payment_destination_change" : "phone_change"
      })) {
        return;
      }
      if (hasPhoneUpdate) {
        sendJson(res, 409, {
          error: "Tumia phone verification flow kuthibitisha namba mpya kabla haijabadilishwa.",
          code: "phone_verification_required"
        });
        return;
      }
      if (!hasProfileImage && !hasPhoneUpdate && !hasPaymentUpdate) {
        sendJson(res, 400, { error: "Hakuna data ya kubadili profile." });
        return;
      }

      if (hasProfileImage && !isValidPrivateImageValue(payload.profileImage || "")) {
        sendJson(res, 400, { error: "Profile photo si sahihi." });
        return;
      }

      const nextPhoneNumber = hasPhoneUpdate
        ? String(payload.phoneNumber || payload.whatsappNumber || "").replace(/\D/g, "").slice(0, 20)
        : "";
      if (hasPhoneUpdate && !/^\d{10,15}$/.test(nextPhoneNumber)) {
        sendJson(res, 400, { error: "Weka namba ya simu sahihi yenye tarakimu 10 hadi 15." });
        return;
      }

      if (hasPhoneUpdate) {
        const duplicatePhone = (store.users || []).find((item) =>
          item.username !== user.username
          && (
            String(item.phoneNumber || "").replace(/\D/g, "").slice(0, 20) === nextPhoneNumber
            || String(item.whatsappNumber || "").replace(/\D/g, "").slice(0, 20) === nextPhoneNumber
          )
        );
        if (duplicatePhone) {
          sendJson(res, 409, { error: "Namba hiyo ya simu tayari imesajiliwa." });
          return;
        }
      }

      const nextPaymentNumber = hasPaymentUpdate
        ? String(payload.paymentNumber || "").replace(/\D/g, "").slice(0, 20)
        : String(user.paymentNumber || "").replace(/\D/g, "").slice(0, 20);
      const nextPaymentProvider = hasPaymentUpdate
        ? sanitizePlainText(payload.paymentProvider || "", 40).toLowerCase()
        : sanitizePlainText(user.paymentProvider || "", 40).toLowerCase();
      const nextPaymentRecipientName = hasPaymentUpdate
        ? sanitizePlainText(payload.paymentRecipientName || user.fullName || user.username, 120)
        : sanitizePlainText(user.paymentRecipientName || user.fullName || user.username, 120);
      const nextPaymentInstructions = hasPaymentUpdate
        ? sanitizePlainText(payload.paymentInstructions || "", 240)
        : sanitizePlainText(user.paymentInstructions || "", 240);
      if (hasPaymentUpdate && nextPaymentNumber && !/^\d{8,20}$/.test(nextPaymentNumber)) {
        sendJson(res, 400, { error: "Weka Lipa namba sahihi yenye tarakimu 8 hadi 20." });
        return;
      }
      if (hasPaymentUpdate && nextPaymentNumber && !nextPaymentRecipientName) {
        sendJson(res, 400, { error: "Weka jina la anayepokea malipo." });
        return;
      }

      const nextProfileImage = hasProfileImage ? payload.profileImage : user.profileImage || "";
      const nextWhatsappNumber = hasPhoneUpdate ? nextPhoneNumber : String(user.whatsappNumber || user.phoneNumber || "").replace(/\D/g, "").slice(0, 20);

      const now = new Date().toISOString();
      const updatedUsers = (store.users || []).map((item) =>
        item.username === user.username
          ? normalizeUserRecord({
              ...item,
              ...(hasProfileImage ? { profileImage: nextProfileImage } : {}),
              ...(hasPhoneUpdate
                ? {
                    phoneNumber: nextPhoneNumber,
                    whatsappNumber: nextPhoneNumber,
                    whatsappVerificationStatus: "verified",
                    whatsappVerifiedAt: now
                  }
                : {}),
              ...(hasPaymentUpdate
                ? {
                    paymentProvider: nextPaymentProvider,
                    paymentNumber: nextPaymentNumber,
                    paymentRecipientName: nextPaymentRecipientName,
                    paymentInstructions: nextPaymentInstructions
                  }
                : {}),
              updatedAt: now
            })
          : item
      );

      const updatedUser = updatedUsers.find((item) => item.username === user.username);
      if (!updatedUser) {
        await appendAuditLog({
          time: now,
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "profile_update_rejected",
          username: user.username,
          reason: "user_record_missing"
        });
        sendJson(res, 404, { error: "Akaunti yako haikupatikana tena. Ingia upya kabla ya kujaribu tena." });
        return;
      }

      const sessions = (store.sessions || []).map((item) =>
        item.username === user.username
          ? {
              ...item,
              fullName: updatedUser?.fullName || item.fullName || item.username,
              role: updatedUser?.role || item.role || "seller",
              status: updatedUser?.status || item.status || "active",
              profileImage: updatedUser?.profileImage || "",
              verificationStatus: updatedUser?.verificationStatus || item.verificationStatus || "",
              whatsappNumber: updatedUser?.whatsappNumber || item.whatsappNumber || "",
              whatsappVerificationStatus: updatedUser?.whatsappVerificationStatus || item.whatsappVerificationStatus || "verified",
              paymentProvider: updatedUser?.paymentProvider || item.paymentProvider || "",
              paymentNumber: updatedUser?.paymentNumber || item.paymentNumber || "",
              paymentRecipientName: updatedUser?.paymentRecipientName || item.paymentRecipientName || updatedUser?.fullName || item.fullName || item.username,
              paymentInstructions: updatedUser?.paymentInstructions || item.paymentInstructions || "",
              primaryCategory: updatedUser?.primaryCategory || item.primaryCategory || ""
            }
          : item
      );

      const products = hasPhoneUpdate
        ? applySellerWhatsappToProducts(store, user.username, nextWhatsappNumber)
        : store.products || [];

      if (postgresStore?.updateUserRecord) {
        const userResult = await postgresStore.updateUserRecord(updatedUser, {
          expectedRowVersion: Number(user.rowVersion || 0),
          syncWhatsapp: hasPhoneUpdate
        });
        if (!userResult.updated) {
          sendJson(res, 409, {
            error: userResult.conflictField === "phoneNumber"
              ? "Namba hiyo ya simu tayari imesajiliwa."
              : "Profile imebadilika kwenye device nyingine. Refresh kisha ujaribu tena.",
            code: "user_state_conflict"
          });
          return;
        }
        updatedUser.rowVersion = userResult.rowVersion;
      } else {
        await writeStore({
          ...store,
          users: updatedUsers,
          sessions,
          ...(hasPhoneUpdate ? { products } : {})
        });
      }

      await appendAuditLog({
        time: now,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: hasPaymentUpdate ? "profile_payment_details_updated" : (hasPhoneUpdate ? "profile_phone_updated" : "profile_photo_updated"),
        username: user.username
      });

      sendJson(res, 200, buildSelfSessionPayload(updatedUser, { session }));
      return;
    }

    if (req.method === "PATCH" && url.pathname === "/api/users/me/upgrade-to-seller") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const user = ensureMarketplaceUser(store, session, res);
      if (!user) {
        return;
      }

      if (isStaffRole(user.role)) {
        sendJson(res, 403, { error: "Admin au moderator hawawezi kutumia selling verification hii." });
        return;
      }

      if (user.role === "seller" && user.verifiedSeller) {
        sendJson(res, 409, { error: "Akaunti hii tayari imeverified." });
        return;
      }

      if (user.role !== "buyer" && user.role !== "seller") {
        sendJson(res, 400, { error: "Selling verification inaruhusiwa kwa Winga accounts tu." });
        return;
      }
      if (!await requireFreshStepUpForSensitiveAction({
        session, user, req, res, clientIp, action: "seller_upgrade"
      })) {
        return;
      }

      const payload = await collectBody(req);
      const validationError = validateSellerUpgradePayload(payload, user);
      if (validationError) {
        sendJson(res, 400, { error: validationError });
        return;
      }

      const now = new Date().toISOString();
      const fullName = sanitizePlainText(payload.fullName || user.fullName || user.username, 120);
      const phoneNumber = String(payload.phoneNumber || user.phoneNumber || user.whatsappNumber || "").replace(/\D/g, "").slice(0, 20);
      const primaryCategory = sanitizePlainText(payload.primaryCategory || user.primaryCategory || "", 60).toLowerCase();
      const verifiedPhoneNumber = String(user.whatsappNumber || user.phoneNumber || "").replace(/\D/g, "").slice(0, 20);
      if (user.whatsappVerificationStatus !== "verified" || phoneNumber !== verifiedPhoneNumber) {
        sendJson(res, 409, {
          error: "Thibitisha namba hii kwenye profile kabla ya kuomba selling verification.",
          code: "phone_verification_required"
        });
        return;
      }
      const duplicatePhoneUser = (store.users || []).find((item) =>
        item.username !== user.username && String(item.phoneNumber || "") === phoneNumber
      );
      if (duplicatePhoneUser) {
        sendJson(res, 409, { error: "Namba hiyo ya simu tayari imesajiliwa." });
        return;
      }
      const updatedUser = normalizeUserRecord({
        ...user,
        fullName,
        primaryCategory,
        phoneNumber,
        whatsappNumber: phoneNumber,
        whatsappVerificationStatus: "verified",
        whatsappVerifiedAt: user.whatsappVerifiedAt || now,
        nationalId: "",
        identityDocumentType: "",
        identityDocumentNumber: "",
        identityDocumentImage: "",
        verifiedSeller: false,
        verificationStatus: "pending",
        verificationSubmittedAt: now,
        updatedAt: now
      });

      const users = (store.users || []).map((item) =>
        item.username === user.username ? updatedUser : item
      );
      const sessions = (store.sessions || []).map((item) =>
        item.username === user.username
          ? {
              ...item,
              fullName: updatedUser.fullName || item.fullName || item.username,
              role: updatedUser.role || item.role || "seller",
              primaryCategory: updatedUser.primaryCategory || item.primaryCategory || "",
              status: updatedUser.status || item.status || "active",
              verificationStatus: updatedUser.verificationStatus || item.verificationStatus || "verified",
              verifiedSeller: false,
              identityDocumentType: "",
              identityDocumentNumber: "",
              nationalId: "",
              profileImage: updatedUser.profileImage || item.profileImage || "",
              phoneNumber: updatedUser.phoneNumber || item.phoneNumber || "",
              whatsappNumber: updatedUser.whatsappNumber || item.whatsappNumber || "",
              whatsappVerificationStatus: updatedUser.whatsappVerificationStatus || item.whatsappVerificationStatus || "verified",
              whatsappVerifiedAt: updatedUser.whatsappVerifiedAt || item.whatsappVerifiedAt || now
            }
          : item
      );

      if (postgresStore?.updateUserRecord) {
        const userResult = await postgresStore.updateUserRecord(updatedUser, {
          expectedRowVersion: Number(user.rowVersion || 0),
          syncWhatsapp: true
        });
        if (!userResult.updated) {
          sendJson(res, 409, {
            error: userResult.conflictField === "phoneNumber"
              ? "Namba hiyo ya simu tayari imesajiliwa."
              : "Profile imebadilika. Refresh kisha ujaribu tena.",
            code: "user_state_conflict"
          });
          return;
        }
        updatedUser.rowVersion = userResult.rowVersion;
      } else {
        await writeStore({
          ...store,
          users,
          sessions
        });
      }

      await appendAuditLog({
        time: now,
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "buyer_upgraded_to_seller",
        username: user.username,
        role: "seller",
        verificationStatus: "verified"
      });

      sendJson(res, 200, buildSelfSessionPayload(updatedUser, { session }));
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/categories") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const seller = ensureMarketplaceUser(store, session, res);
      if (!seller) {
        return;
      }
      if (!canCreateMarketplaceSupply(seller.role)) {
        await denyJson(res, 403, "Akaunti hii haiwezi kuongeza category ya bidhaa.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "category_create_denied",
          username: seller.username,
          reason: "insufficient_role"
        });
        return;
      }

      const payload = await collectBody(req);
      const category = normalizeCategoryEntry(payload);
      if (!category || !isValidCategory(category.value) || !isNonEmptyString(category.label, 2, 40)) {
        sendJson(res, 400, { error: "Category mpya si sahihi." });
        return;
      }

      const categories = mergeCategories(store.categories || [], [category]);
      if (postgresStore?.saveCategory) {
        await postgresStore.saveCategory(category);
      } else {
        await writeStore({ ...store, categories });
      }
      sendJson(res, 200, category);
      return;
    }

    const referenceRoute = url.pathname.match(/^\/api\/orders\/([^/]+)\/payment-reference$/);
    if (req.method === "POST" && referenceRoute) {
      const buyer = ensureMarketplaceUser(store, findSession(store, readAuthToken(req)), res);
      if (!buyer) return;
      if (!postgresStore?.submitReservedOrderReference) {
        sendJson(res, 503, { error: "Checkout is temporarily unavailable.", code: "checkout_unavailable" });
        return;
      }
      const payload = await collectBody(req);
      const result = await postgresStore.submitReservedOrderReference({
        orderId: decodeURIComponent(referenceRoute[1]),
        buyerUsername: buyer.username,
        transactionReference: payload.transactionId
      });
      if (!result.updated) {
        sendJson(res, result.code === "order_not_found" ? 404 : 409, {
          error: "Payment reference could not be submitted. Check the order and reference.",
          code: result.code
        });
        return;
      }
      const fresh = await postgresStore.readStore(["orders", "payments"]);
      store = { ...store, orders: fresh.orders, payments: fresh.payments };
      if (result.notification) emitLiveEvent(result.notification.userId, "notification", { notification: result.notification });
      sendJson(res, 200, normalizeOrderRecord(fresh.orders.find(order => order.id === result.orderId)), {
        "Cache-Control": "private, no-store"
      });
      return;
    }
    if (req.method === "POST" && ["/api/orders", "/api/orders/reservations"].includes(url.pathname)) {
      const reserveBeforePayment = url.pathname === "/api/orders/reservations";
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const buyerUser = ensureMarketplaceUser(store, session, res);
      if (!buyerUser) {
        return;
      }

      const payload = await collectBody(req);
      const productId = typeof payload?.productId === "string" ? payload.productId.trim() : "";
      const transactionId = sanitizePlainText(payload?.transactionId, 80).toUpperCase();
      const acceptedOfferId = sanitizePlainText(payload?.acceptedOfferId, 100);
      if (reserveBeforePayment && !postgresStore?.createCommerceOrder) {
        sendJson(res, 503, { error: "Checkout reservations are temporarily unavailable.", code: "checkout_unavailable" });
        return;
      }
      if (!productId) {
        sendJson(res, 400, { error: "Bidhaa ya kununua haijachaguliwa." });
        return;
      }
      if (!reserveBeforePayment && !isValidTransactionReference(transactionId)) {
        sendJson(res, 400, { error: "Weka transaction reference sahihi baada ya kulipa." });
        return;
      }

      const product = (store.products || []).find((item) => item.id === productId);
      if (!product) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }

      if (product.status !== "approved") {
        sendJson(res, 400, { error: "Bidhaa hii bado haijaruhusiwa kuuzwa." });
        return;
      }

      if (!reserveBeforePayment && product.availability === "sold_out") {
        sendJson(res, 400, { error: "Bidhaa hii imeisha, ni sold out." });
        return;
      }
      if (!reserveBeforePayment && product.availability === "reserved") {
        sendJson(res, 409, { error: "Bidhaa hii imeshahifadhiwa kwa order nyingine. Tuma ujumbe kwa muuzaji kwanza." });
        return;
      }

      if (product.uploadedBy === session.username) {
        sendJson(res, 400, { error: "Huwezi kununua bidhaa yako mwenyewe." });
        return;
      }

      const hasActiveOrder = (store.orders || []).some((order) =>
        order.productId === product.id
        && order.buyerUsername === session.username
        && ["placed", "paid", "confirmed", "processing", "shipped", "disputed"].includes(order.status)
      );
      if (!reserveBeforePayment && hasActiveOrder) {
        sendJson(res, 409, { error: "Tayari una order inayoendelea kwa bidhaa hii." });
        return;
      }

      const now = new Date().toISOString();
      const duplicateTransaction = (store.payments || []).some((payment) =>
        payment.transactionReference === transactionId || payment.receiptNumber === transactionId
      );
      if (!reserveBeforePayment && duplicateTransaction) {
        sendJson(res, 409, { error: "Receipt au transaction reference hiyo tayari imetumika." });
        return;
      }

      const productPrice = normalizeOptionalPrice(product.price);
      if (productPrice === null && !acceptedOfferId) {
        sendJson(res, 409, { error: "Bidhaa hii haina bei ya wazi. Ongea na muuzaji kwanza mkubaliane bei kabla ya kuweka order." });
        return;
      }
      if (acceptedOfferId && !postgresStore?.createCommerceOrder) {
        sendJson(res, 503, { error: "Accepted offer checkout is temporarily unavailable.", code: "offer_checkout_unavailable" });
        return;
      }

      const sellerUser = (store.users || []).map(normalizeUserRecord).find((item) => item.username === product.uploadedBy) || null;
      const paymentNumber = String(sellerUser?.paymentNumber || product.whatsapp || "").replace(/\D/g, "").slice(0, 20);
      const paymentProvider = sanitizePlainText(sellerUser?.paymentProvider || "", 40).toLowerCase();
      const paymentRecipientName = sanitizePlainText(
        sellerUser?.paymentRecipientName || sellerUser?.fullName || product.shop || product.uploadedBy || "",
        120
      );
      const paymentInstructions = sanitizePlainText(sellerUser?.paymentInstructions || "", 240);
      if (!paymentNumber) {
        sendJson(res, 409, { error: "Muuzaji bado hajaweka Lipa namba ya kupokea malipo. Tuma ujumbe kwanza." });
        return;
      }

      const order = normalizeOrderRecord({
        id: `order-${Date.now()}-${crypto.randomBytes(4).toString("hex")}`,
        productId: product.id,
        productName: product.name,
        productImage: product.image || "",
        price: productPrice || 0,
        currency: "TZS",
        buyerUsername: session.username,
        sellerUsername: product.uploadedBy,
        shop: product.shop || "",
        status: "placed",
        paymentStatus: "pending",
        paymentMethod: "mobile_money",
        paymentPhoneNumber: paymentNumber,
        paymentProvider,
        paymentRecipientName,
        paymentInstructions,
        transactionId,
        paymentSubmittedAt: now,
        paymentConfirmedAt: "",
        paymentConfirmedBy: "",
        paymentIntentStatus: "submitted",
        reserveExpiresAt: new Date(new Date(now).getTime() + (24 * 60 * 60 * 1000)).toISOString(),
        createdAt: now
      });

      const payment = normalizePaymentRecord({
        id: `payment-${order.id}`,
        orderId: order.id,
        buyerUsername: session.username,
        amountPaid: productPrice || 0,
        currency: "TZS",
        paymentMethod: "mobile_money",
        paymentProvider,
        paymentNumber,
        paymentRecipientName,
        paymentInstructions,
        transactionReference: transactionId,
        receiptNumber: transactionId,
        paymentStatus: "pending",
        payerDetails: {
          name: session.username,
          phoneNumber: buyerUser.phoneNumber || ""
        },
        rawGatewayResponse: {
          provider: "manual_mobile_money",
          paymentProvider,
          paymentNumber,
          transactionReference: transactionId,
          status: "submitted_for_verification"
        },
        createdAt: now,
        updatedAt: now
      });

      const orders = [order, ...(store.orders || [])];
      const payments = [payment, ...((store.payments || []).map(normalizePaymentRecord))];
      const sellerNotification = buildOrderNotification({
        recipientId: product.uploadedBy,
        actorUsername: session.username,
        order,
        stage: "created"
      });
      const notifications = [sellerNotification, ...((store.notifications || []).map(normalizeNotificationRecord))];
      const products = (store.products || []).map((item) =>
        item.id === product.id
          ? { ...item, availability: "reserved", updatedAt: now }
          : item
      );
      const nextStore = { ...store, orders, payments, products, notifications };
      if (postgresStore?.createCommerceOrder) {
        const commerceResult = await postgresStore.createCommerceOrder(order, payment, sellerNotification, {
          audienceKey: getCommerceAudience(session).audienceKey,
          acceptedOfferId,
          reserveBeforePayment,
          idempotencyKey: payload.idempotencyKey
        });
        if (!commerceResult.created) {
          const errors = {
            product_not_found: [404, "Bidhaa haijapatikana."],
            product_not_approved: [409, "Bidhaa hii bado haijaruhusiwa kuuzwa."],
            product_unavailable: [409, "Bidhaa hii imeshahifadhiwa au imeisha."],
            self_purchase: [400, "Huwezi kununua bidhaa yako mwenyewe."],
            price_changed: [409, "Bei ya bidhaa imebadilika. Refresh kabla ya kuendelea."],
            offer_not_found: [404, "Ofa iliyokubaliwa haijapatikana."],
            offer_not_convertible: [409, "Ofa hii haiwezi tena kutumika kuweka order."],
            offer_mismatch: [403, "Ofa hii si ya buyer, seller, au bidhaa hii."],
            offer_currency_mismatch: [409, "Currency ya ofa hii haitumiki kwenye checkout hii."],
            active_order: [409, "Tayari una order inayoendelea kwa bidhaa hii."],
            duplicate_transaction: [409, "Receipt au transaction reference hiyo tayari imetumika."]
          };
          const [statusCode, message] = errors[commerceResult.code] || [409, "Order haikuweza kuhifadhiwa. Jaribu tena."];
          sendJson(res, statusCode, { error: message, code: commerceResult.code || "order_conflict" });
          return;
        }
        if (Number.isFinite(Number(commerceResult.price)) && Number(commerceResult.price) > 0) {
          order.price = Number(commerceResult.price);
          payment.amountPaid = Number(commerceResult.price);
        }
        if (reserveBeforePayment) {
          const fresh = await postgresStore.readStore(["orders", "payments", "products"]);
          store = { ...store, orders: fresh.orders, payments: fresh.payments, products: fresh.products };
          const reservedOrder = fresh.orders.find(item => item.id === commerceResult.orderId && item.buyerUsername === session.username);
          sendJson(res, 200, normalizeOrderRecord(reservedOrder), { "Cache-Control": "private, no-store" });
          return;
        }
      } else {
        await writeStore(nextStore);
      }
      store = nextStore;
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "order_created",
        username: session.username,
        productId: product.id,
        sellerUsername: product.uploadedBy,
        orderId: order.id,
        paymentId: payment.id,
        paymentStatus: payment.paymentStatus,
        acceptedOfferId
      });
      dispatchBusinessIntelligenceEvent({
        event: "order_created",
        req,
        session,
        product,
        context: { orderId: order.id, paymentStatus: payment.paymentStatus }
      });
      scheduleCommerceOutcomeAttribution({
        session,
        productId: product.id,
        outcomeType: "ordered",
        orderId: order.id,
        metadata: { source: acceptedOfferId ? "accepted_offer" : "order_create", paymentStatus: payment.paymentStatus }
      });
      emitLiveEvent(product.uploadedBy, "notification", { notification: sellerNotification });
      sendJson(res, 200, {
        ...order,
        paymentId: payment.id,
        paymentDate: payment.createdAt,
        payerDetails: payment.payerDetails
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/media/videos/direct-upload") {
      const session = findSession(store, readAuthToken(req));
      const seller = ensureMarketplaceUser(store, session, res);
      if (!seller) return;
      if (!canCreateMarketplaceSupply(seller.role)) {
        sendJson(res, 403, { error: "Akaunti hii haiwezi kupakia video.", code: "video_upload_forbidden" });
        return;
      }
      if (!postgresStore?.createVideoUploadIntent || !postgresStore?.readVideoUploadIntentByUploadId || !CLOUDFLARE_STREAM_CLIENT.isConfigured()) {
        sendJson(res, 503, { error: "Video upload bado haijasanidiwa.", code: "video_upload_unavailable" });
        return;
      }
      const payload = await collectBody(req);
      const fileName = sanitizePlainText(payload?.fileName, 180);
      const contentType = sanitizePlainText(payload?.contentType, 120).toLowerCase();
      const fileSize = Number(payload?.fileSize || 0);
      const durationSeconds = Number(payload?.durationSeconds || 0);
      const extension = String(fileName.split(".").pop() || "").toLowerCase();
      const allowedExtensions = new Set(["mp4", "m4v", "mkv", "mov", "avi", "flv", "ts", "mts", "m2ts", "m2p", "m2v", "mxf", "lxf", "gxf", "3gp", "3g2", "webm", "mpg", "mpeg"]);
      const allowedContentTypes = new Set(["video/mp4", "video/x-m4v", "video/quicktime", "video/webm", "video/x-matroska", "video/x-msvideo", "video/x-flv", "video/mp2t", "video/mpeg", "video/3gpp", "video/3gpp2", "application/mxf", "application/octet-stream"]);
      const minimumVideoBytes = 1;
      const maximumVideoBytes = 5 * 1024 * 1024 * 1024;
      if (!fileName || !allowedExtensions.has(extension) || (Boolean(contentType) && !contentType.startsWith("video/") && !allowedContentTypes.has(contentType))) {
        sendJson(res, 400, { error: "Aina ya video si sahihi.", code: "invalid_video_upload" });
        return;
      }
      if (!Number.isSafeInteger(fileSize) || fileSize < minimumVideoBytes || fileSize > maximumVideoBytes) {
        sendJson(res, 413, { error: "Video lazima isiwe tupu wala kuzidi GB 5.", code: "invalid_video_size" });
        return;
      }
      const headerIdempotencyKey = String(req.headers["idempotency-key"] || "").trim();
      const bodyIdempotencyKey = String(payload?.idempotencyKey || "").trim();
      if (headerIdempotencyKey && bodyIdempotencyKey && headerIdempotencyKey !== bodyIdempotencyKey) {
        sendJson(res, 400, { error: "Video upload request key si sahihi.", code: "video_upload_idempotency_mismatch" });
        return;
      }
      const suppliedIdempotencyKey = headerIdempotencyKey || bodyIdempotencyKey;
      const idempotencyKey = suppliedIdempotencyKey
        ? normalizeVideoUploadIdempotencyKey(suppliedIdempotencyKey)
        : crypto.randomUUID();
      if (!idempotencyKey) {
        sendJson(res, 400, { error: "Video upload request key si sahihi.", code: "invalid_video_upload_idempotency_key" });
        return;
      }
      const uploadId = buildVideoUploadOperationId(seller.username, idempotencyKey);
      const requestFingerprint = buildVideoUploadRequestFingerprint({ fileName, contentType, fileSize });
      const sendIntent = (intent, statusCode, duplicate) => {
        const intentStatus = String(intent?.status || "uploading").toLowerCase();
        sendJson(res, statusCode, {
          uploadId: intent.uploadId || uploadId,
          providerId: intent.providerId,
          uploadUrl: intentStatus === "uploading" ? String(intent.uploadUrl || "") : "",
          expiresAt: intent.uploadExpiresAt || intent.expiresAt,
          maxDurationSeconds: Math.max(0, Number(intent.maxDurationSeconds || 0) || 0),
          uploadProtocol: String(intent.uploadProtocol || ""),
          status: intentStatus,
          duplicate: Boolean(duplicate)
        }, { "Cache-Control": "private, no-store" });
      };
      const validateReplay = (intent) => {
        if (!intent) return "missing";
        if (intent.requestFingerprint && intent.requestFingerprint !== requestFingerprint) return "conflict";
        const intentStatus = String(intent.status || "").toLowerCase();
        const expiresAt = Date.parse(intent.uploadExpiresAt || "");
        if (intentStatus === "uploading" && (!intent.uploadUrl || (Number.isFinite(expiresAt) && expiresAt <= Date.now()))) return "expired";
        if (!["uploading", "processing", "ready", "failed"].includes(intentStatus)) return "expired";
        return "valid";
      };
      const existingIntent = await postgresStore.readVideoUploadIntentByUploadId(uploadId, seller.username);
      const existingState = validateReplay(existingIntent);
      if (existingState === "conflict") {
        sendJson(res, 409, { error: "Request key hii tayari imetumika kwa video nyingine.", code: "video_upload_idempotency_conflict" });
        return;
      }
      if (existingState === "expired") {
        sendJson(res, 409, { error: "Video upload hii imeisha muda. Anza upload mpya.", code: "video_upload_intent_expired" });
        return;
      }
      if (existingState === "valid") {
        await appendAuditLog({
          time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
          event: "video_upload_replayed", username: seller.username,
          uploadId, providerId: existingIntent.providerId
        });
        sendIntent(existingIntent, 200, true);
        return;
      }
      let directUpload = null;
      try {
        try {
          directUpload = await CLOUDFLARE_STREAM_CLIENT.createResumableUpload({
            creator: seller.username, uploadId, fileName, contentType, fileSize, durationSeconds
          });
        } catch (tusError) {
          if (fileSize > 200 * 1024 * 1024) throw tusError;
          directUpload = await CLOUDFLARE_STREAM_CLIENT.createDirectUpload({
            creator: seller.username, uploadId, fileName, contentType, durationSeconds
          });
          directUpload.uploadProtocol = "basic";
          await appendAuditLog({
            time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
            event: "video_upload_tus_fallback", username: seller.username,
            uploadId, providerId: directUpload.providerId,
            reason: sanitizePlainText(tusError?.code || `http_${tusError?.status || 0}`, 80)
          });
        }
        const intent = await postgresStore.createVideoUploadIntent({
          providerId: directUpload.providerId, sellerId: seller.username,
          uploadId, uploadExpiresAt: directUpload.expiresAt,
          mimeType: contentType, sourceSizeBytes: fileSize,
          uploadUrl: directUpload.uploadUrl, uploadProtocol: directUpload.uploadProtocol,
          maxDurationSeconds: directUpload.maxDurationSeconds,
          requestFingerprint
        });
        if (!intent) {
          await CLOUDFLARE_STREAM_CLIENT.deleteVideo(directUpload.providerId).catch(() => {});
          directUpload = null;
          const winner = await postgresStore.readVideoUploadIntentByUploadId(uploadId, seller.username);
          const winnerState = validateReplay(winner);
          if (winnerState === "valid") {
            sendIntent(winner, 200, true);
            return;
          }
          sendJson(res, 409, { error: "Video upload conflict. Jaribu tena.", code: winnerState === "expired" ? "video_upload_intent_expired" : "video_upload_conflict" });
          return;
        }
        await appendAuditLog({
          time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
          event: "video_upload_created", username: seller.username, uploadId, providerId: directUpload.providerId
        });
        sendIntent(intent, 201, false);
      } catch (error) {
        if (directUpload?.providerId) await CLOUDFLARE_STREAM_CLIENT.deleteVideo(directUpload.providerId).catch(() => {});
        await appendAuditLog({
          time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
          event: "video_upload_provider_failed", username: seller.username, uploadId,
          reason: sanitizePlainText(error?.code || "video_provider_failed", 80),
          providerStatus: Number(error?.status || 0),
          providerCode: sanitizePlainText(error?.providerCode || "", 80)
        });
        sendJson(res, 502, { error: "Video provider haikupatikana. Jaribu tena.", code: error?.code || "video_provider_failed" });
      }
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/media/videos/webhook") {
      if (!postgresStore?.applyVideoUploadWebhook || !CLOUDFLARE_STREAM_CONFIG.webhookSecret) {
        sendJson(res, 503, { error: "Video webhook haijasanidiwa.", code: "video_webhook_unavailable" });
        return;
      }
      const envelope = await collectBody(req, { includeRaw: true });
      const verification = verifyCloudflareStreamWebhook(
        envelope.raw, req.headers["webhook-signature"], CLOUDFLARE_STREAM_CONFIG.webhookSecret
      );
      if (!verification.ok) {
        await denyJson(res, 401, "Video webhook signature si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "video_webhook_denied", reason: verification.reason
        });
        return;
      }
      const video = normalizeStreamVideo(envelope.payload);
      if (!video.providerId) {
        sendJson(res, 400, { error: "Video webhook payload si sahihi.", code: "invalid_video_webhook" });
        return;
      }
      const updated = await postgresStore.applyVideoUploadWebhook({
        ...video,
        providerPayload: { readyToStream: video.readyToStream, status: video.status }
      });
      if (updated && video.status === "ready" && VIDEO_SAFETY_ENABLED && postgresStore.enqueueVideoSafetyJob) {
        await postgresStore.enqueueVideoSafetyJob(video.providerId, { maxAttempts: VIDEO_SAFETY_CONFIG.maxAttempts });
      }
      sendJson(res, updated ? 200 : 202, {
        ok: true,
        matched: Boolean(updated),
        status: updated?.status || video.status,
        applied: Boolean(updated?.applied),
        duplicate: Boolean(updated?.duplicate),
        stale: Boolean(updated?.stale)
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/media/videos/safety-results") {
      const envelope = await collectBody(req, { includeRaw: true });
      const verification = verifyVideoSafetyResult(
        envelope.raw,
        req.headers,
        VIDEO_SAFETY_CONFIG.callbackSecret,
        { maxAgeSeconds: VIDEO_SAFETY_CONFIG.maxAgeSeconds }
      );
      if (!verification.ok) {
        await denyJson(res, 401, "Video safety signature si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "video_safety_result_denied", reason: verification.reason
        });
        return;
      }
      if (!VIDEO_SAFETY_ENABLED || !postgresStore?.applyVideoSafetyResult) {
        sendJson(res, 503, { ok: false, code: "video_safety_unavailable" });
        return;
      }
      const result = normalizeVideoSafetyResult(envelope.payload);
      if (!result.providerId || !result.resultId) {
        sendJson(res, 400, { ok: false, code: "invalid_video_safety_result" });
        return;
      }
      const applied = await postgresStore.applyVideoSafetyResult(result);
      if (applied.duplicate) {
        sendJson(res, 200, { ok: true, matched: true, status: result.verdict, duplicate: true });
        return;
      }
      if (!applied.updated) {
        sendJson(res, applied.code === "invalid_result" ? 400 : 409, { ok: false, code: applied.code || "video_safety_result_conflict" });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: "video_safety_result_applied", targetProductId: applied.productId || "",
        reason: result.verdict
      }).catch(() => {});
      sendJson(res, 200, { ok: true, matched: true, status: result.verdict });
      return;
    }

    const videoStatusMatch = url.pathname.match(/^\/api\/media\/videos\/([a-zA-Z0-9_-]{8,64})$/);
    if (req.method === "GET" && videoStatusMatch) {
      const session = findSession(store, readAuthToken(req));
      const seller = ensureMarketplaceUser(store, session, res);
      if (!seller) return;
      let intent = await postgresStore?.readVideoUploadIntent?.(videoStatusMatch[1], seller.username);
      if (!intent) {
        sendJson(res, 404, { error: "Video upload haijapatikana.", code: "video_upload_not_found" });
        return;
      }
      intent = await reconcilePendingVideoUploadIntent(intent, seller.username);
      sendJson(res, 200, intent, { "Cache-Control": "private, no-store" });
      return;
    }

    const videoCaptionListMatch = url.pathname.match(/^\/api\/media\/videos\/([a-zA-Z0-9_-]{8,64})\/captions$/);
    if (req.method === "GET" && videoCaptionListMatch) {
      const session = findSession(store, readAuthToken(req));
      const intent = await postgresStore?.readPlayableVideo?.(videoCaptionListMatch[1], {
        viewerUsername: session?.username || ""
      });
      const access = getPlayableVideoAccess(intent, session);
      if (!intent || !access.allowed) {
        sendJson(res, 404, { error: "Video haijapatikana.", code: "video_playback_not_found" }, { "Cache-Control": "private, no-store" });
        return;
      }
      try {
        const captions = await CLOUDFLARE_STREAM_CLIENT.listCaptions(intent.providerId);
        const items = captions.map((caption) => ({
          ...caption,
          src: `/api/media/videos/${encodeURIComponent(intent.providerId)}/captions/${encodeURIComponent(caption.language)}.vtt`
        }));
        sendJson(res, 200, { items }, { "Cache-Control": "private, max-age=300" });
      } catch (error) {
        sendJson(res, 502, { error: "Captions hazikupatikana.", code: error?.code || "video_captions_failed" });
      }
      return;
    }

    const videoCaptionVttMatch = url.pathname.match(/^\/api\/media\/videos\/([a-zA-Z0-9_-]{8,64})\/captions\/([A-Za-z]{2,8}(?:-[A-Za-z0-9]{1,8}){0,8})[.]vtt$/);
    if (req.method === "GET" && videoCaptionVttMatch) {
      const session = findSession(store, readAuthToken(req));
      const intent = await postgresStore?.readPlayableVideo?.(videoCaptionVttMatch[1], {
        viewerUsername: session?.username || ""
      });
      const access = getPlayableVideoAccess(intent, session);
      if (!intent || !access.allowed) {
        sendJson(res, 404, { error: "Video haijapatikana.", code: "video_playback_not_found" }, { "Cache-Control": "private, no-store" });
        return;
      }
      try {
        const body = await CLOUDFLARE_STREAM_CLIENT.readCaptionVtt(intent.providerId, videoCaptionVttMatch[2]);
        sendWebVtt(res, 200, body, req);
      } catch (error) {
        sendJson(res, error?.code === "stream_caption_not_found" ? 404 : 502, {
          error: "Caption haijapatikana.",
          code: error?.code || "video_caption_failed"
        });
      }
      return;
    }

    const videoPlaybackMatch = url.pathname.match(/^\/api\/media\/videos\/([a-zA-Z0-9_-]{8,64})\/playback-token$/);
    if (req.method === "POST" && videoPlaybackMatch) {
      const session = findSession(store, readAuthToken(req));
      const intent = await postgresStore?.readPlayableVideo?.(videoPlaybackMatch[1], {
        viewerUsername: session?.username || ""
      });
      const { isOwner, isStaffPreview, isPublicProductVideo, allowed } = getPlayableVideoAccess(intent, session);
      if (!intent || !allowed) {
        sendJson(res, 404, {
          error: "Video haijapatikana.",
          code: "video_playback_not_found"
        }, { "Cache-Control": "private, no-store" });
        return;
      }
      try {
        const playback = await CLOUDFLARE_STREAM_CLIENT.createPlaybackToken(intent.providerId, {
          posterUrl: intent.posterUrl,
          hlsUrl: intent.hlsUrl,
          dashUrl: intent.dashUrl
        });
        if (isStaffPreview && !isOwner && !isPublicProductVideo) {
          await appendAuditLog({
            time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
            event: "product_video_review_opened", username: session.username,
            providerId: intent.providerId, productId: intent.productId,
            moderationStatus: intent.moderationStatus || "approved"
          });
        }
        sendJson(res, 200, playback, { "Cache-Control": "private, no-store" });
      } catch (error) {
        sendJson(res, 502, { error: "Playback token haikupatikana.", code: error?.code || "video_playback_failed" });
      }
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/payments/refunds/webhook") {
      if (!postgresStore?.applyPaymentRefundResult || !PAYMENT_REFUND_CALLBACK_SECRET) {
        sendJson(res, 503, { error: "Refund callback haijasanidiwa.", code: "refund_callback_unavailable" });
        return;
      }
      const payload = await collectBody(req);
      const idempotencyKey = sanitizePlainText(payload?.idempotencyKey, 160);
      const status = sanitizePlainText(payload?.status, 30).toLowerCase();
      const providerRefundId = sanitizePlainText(payload?.providerRefundId, 160);
      if (!idempotencyKey || !["confirmed", "failed"].includes(status) || !isValidPaymentRefundCallback(req, payload)) {
        await denyJson(res, 401, "Refund callback signature si sahihi.", {
          ip: clientIp, method: req.method, path: url.pathname,
          event: "payment_refund_callback_denied", reason: "invalid_signature_or_payload"
        });
        return;
      }
      const result = await postgresStore.applyPaymentRefundResult(idempotencyKey, {
        status,
        providerRefundId,
        error: sanitizePlainText(payload?.error, 500),
        providerResponse: {
          status,
          providerRefundId,
          providerReference: sanitizePlainText(payload?.providerReference, 160),
          receivedAt: new Date().toISOString()
        }
      });
      if (!result.updated) {
        sendJson(res, 404, { error: "Refund request haijapatikana.", code: result.code });
        return;
      }
      await appendAuditLog({
        time: new Date().toISOString(), ip: clientIp, method: req.method, path: url.pathname,
        event: status === "confirmed" ? "payment_refund_confirmed" : "payment_refund_failed",
        idempotencyKey, providerRefundId, duplicate: Boolean(result.duplicate)
      });
      sendJson(res, 200, { ok: true, duplicate: Boolean(result.duplicate), confirmed: Boolean(result.confirmed) });
      return;
    }
    if (req.method === "POST" && url.pathname === "/api/payments/webhook") {
      const envelope = await collectBody(req, { includeRaw: true });
      const payload = envelope.payload;
      if (!verifyPaymentWebhookRequest(req, envelope.raw)) {
        await denyJson(res, 401, "Webhook signature si sahihi.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "payment_webhook_denied",
          reason: "invalid_signature"
        });
        return;
      }
      const orderId = sanitizePlainText(payload?.orderId, 80);
      const transactionReference = sanitizePlainText(payload?.transactionReference, 80).toUpperCase();
      const paymentStatus = typeof payload?.paymentStatus === "string" ? payload.paymentStatus.trim() : "";
      const payloadEventId = sanitizePlainText(payload?.eventId, 160);
      const headerEventId = sanitizePlainText(req.headers["x-winga-payment-event-id"], 160);
      if (payloadEventId && headerEventId && payloadEventId !== headerEventId) {
        sendJson(res, 400, { error: "Webhook event ID hailingani.", code: "payment_event_id_mismatch" });
        return;
      }
      const suppliedEventId = payloadEventId || headerEventId;
      const eventId = suppliedEventId || `legacy:${crypto.createHash("sha256").update(envelope.raw).digest("hex")}`;
      const eventAmount = Number(payload?.amount);
      const eventCurrency = sanitizePlainText(payload?.currency, 3).toUpperCase();
      if (NODE_ENV === "production" && (!suppliedEventId || !Number.isFinite(eventAmount) || eventAmount <= 0 || !eventCurrency)) {
        sendJson(res, 400, { error: "Webhook eventId, amount na currency zinahitajika production.", code: "payment_event_contract_invalid" });
        return;
      }

      let matchedOrderId = orderId;
      if (!matchedOrderId && transactionReference) {
        const relatedPayment = (store.payments || []).find((payment) => payment.transactionReference === transactionReference || payment.receiptNumber === transactionReference);
        matchedOrderId = relatedPayment?.orderId || "";
      }

      if (!matchedOrderId || !isValidPaymentStatus(paymentStatus)) {
        sendJson(res, 400, { error: "Webhook payment payload si sahihi." });
        return;
      }

      const existingPayment = getPaymentByOrderId(store, matchedOrderId);
      if (!existingPayment) {
        sendJson(res, 404, { error: "Payment haijapatikana." });
        return;
      }

      if (transactionReference && transactionReference !== existingPayment.transactionReference && transactionReference !== existingPayment.receiptNumber) {
        sendJson(res, 409, { error: "Transaction reference hailingani na payment.", code: "payment_reference_mismatch" });
        return;
      }
      if (Number.isFinite(eventAmount) && eventAmount > 0 && Number(existingPayment.amountPaid || 0) !== eventAmount) {
        sendJson(res, 409, { error: "Payment amount hailingani na order.", code: "payment_amount_mismatch" });
        return;
      }
      if (eventCurrency && eventCurrency !== String(existingPayment.currency || "TZS").toUpperCase()) {
        sendJson(res, 409, { error: "Payment currency hailingani na order.", code: "payment_currency_mismatch" });
        return;
      }

      const rawGatewayResponse = payload?.rawGatewayResponse && typeof payload.rawGatewayResponse === "object"
        ? payload.rawGatewayResponse
        : null;
      const paymentEventContext = {
        eventId,
        amount: Number.isFinite(eventAmount) && eventAmount > 0 ? eventAmount : null,
        currency: eventCurrency || "",
        payloadHash: crypto.createHash("sha256").update(envelope.raw).digest("hex")
      };
      let duplicatePaymentEvent = false;
      if (postgresStore?.applyPaymentResult) {
        const paymentResult = await postgresStore.applyPaymentResult(
          matchedOrderId,
          transactionReference,
          paymentStatus,
          rawGatewayResponse,
          paymentEventContext
        );
        if (paymentResult.reconciliationRequired) {
          await appendAuditLog({
            time: new Date().toISOString(),
            ip: clientIp,
            method: req.method,
            path: url.pathname,
            event: "late_payment_reconciliation_required",
            orderId: paymentResult.orderId,
            paymentStatus
          });
          sendJson(res, 202, {
            ok: true,
            orderId: paymentResult.orderId,
            paymentStatus,
            reconciliationRequired: true,
            code: paymentResult.code
          });
          return;
        }
        if (!paymentResult.updated) {
          const isStateConflict = ["payment_state_conflict", "payment_reference_mismatch", "payment_amount_mismatch", "payment_currency_mismatch", "payment_event_conflict"].includes(paymentResult.code);
          sendJson(res, isStateConflict ? 409 : 404, {
            error: isStateConflict
              ? "Payment iliyothibitishwa haiwezi kushushwa na callback ya zamani."
              : "Payment au order haijapatikana.",
            code: paymentResult.code
          });
          return;
        }
        matchedOrderId = paymentResult.orderId;
        duplicatePaymentEvent = Boolean(paymentResult.duplicate);
      } else {
        const nextStore = updateOrderAndPaymentFromPaymentResult(store, matchedOrderId, paymentStatus, {
          rawGatewayResponse
        });
        await writeStore(nextStore);
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "payment_webhook_processed",
        orderId: matchedOrderId,
        paymentStatus,
        eventId,
        duplicate: duplicatePaymentEvent
      });
      sendJson(res, 202, { ok: true, orderId: matchedOrderId, paymentStatus, eventId, duplicate: duplicatePaymentEvent });
      if (paymentStatus === "paid" && !duplicatePaymentEvent) {
        const paidOrder = getOrderById(store, matchedOrderId);
        const paidProduct = paidOrder ? getProductById(store, paidOrder.productId) : null;
        scheduleVideoPurchaseConversionAttribution({
          req,
          session: { username: paidOrder?.buyerUsername || "" },
          product: paidProduct,
          orderId: matchedOrderId
        });
      }
      return;
    }

    if (req.method === "PATCH" && /^\/api\/products\/[^/]+\/availability$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const sellerUser = ensureMarketplaceUser(store, session, res);
      if (!sellerUser) {
        return;
      }

      const productId = decodeURIComponent(url.pathname.split("/")[3] || "");
      const payload = await collectBody(req);
      const nextAvailability = typeof payload?.availability === "string" ? payload.availability.trim() : "";
      if (!["sold_out", "available"].includes(nextAvailability)) {
        sendJson(res, 400, { error: "Availability si sahihi." });
        return;
      }

      const product = getProductById(store, productId);
      if (!product) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }

      if (product.uploadedBy !== sellerUser.username) {
        sendJson(res, 403, { error: "Muuzaji pekee ndiye anaweza kubadilisha availability ya bidhaa yake." });
        return;
      }

      if (nextAvailability === "available" && product.availability !== "sold_out") {
        sendJson(res, 409, { error: "Restock inaruhusiwa kwa bidhaa iliyo sold out." });
        return;
      }

      const soldOutAt = new Date().toISOString();
      let soldOutProduct = { ...product, availability: nextAvailability, updatedAt: soldOutAt };
      let products = (store.products || []).map((item) =>
        item.id === productId ? soldOutProduct : item
      );
      if (postgresStore?.setProductAvailability) {
        const availabilityResult = await postgresStore.setProductAvailability(
          productId,
          sellerUser.username,
          nextAvailability
        );
        if (!availabilityResult.updated) {
          sendJson(res, 409, { error: "Bidhaa imebadilika. Refresh kisha ujaribu tena." });
          return;
        }
        soldOutProduct = {
          ...soldOutProduct,
          updatedAt: availabilityResult.updatedAt || soldOutAt,
          rowVersion: availabilityResult.rowVersion
        };
        products = products.map((item) => item.id === productId ? soldOutProduct : item);
      } else {
        await writeStore({ ...store, products });
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: nextAvailability === "available" ? "product_restocked" : "product_marked_sold_out",
        username: sellerUser.username,
        productId
      });
      intelligencePlatform.ingestClientEvent({
        level: "info",
        event: nextAvailability === "available" ? "product_restocked" : "product_marked_sold_out",
        message: nextAvailability === "available" ? "Seller restocked a product." : "Seller marked product as sold out.",
        context: {
          productId,
          sellerId: sellerUser.username
        }
      }, {
        req,
        session,
        store: { ...store, products },
        appVersion: APP_BUILD_VERSION
      }).catch((error) => {
        console.warn("[WINGA] Sold out intelligence ingestion failed.", error);
      });
      if (nextAvailability === "available" && postgresStore?.recordSupplyResponse) {
        try {
          await refreshCommerceOpportunities();
          const attribution = await postgresStore.recordSupplyResponse({
            opportunityId: payload?.opportunityId,
            sellerId: sellerUser.username,
            actionType: "restock_product",
            productId,
            region: payload?.region,
            metadata: { source: "availability_transition" }
          });
          if (attribution?.linked) {
            soldOutProduct.opportunityId = attribution.opportunityId;
            soldOutProduct.supplyResponseId = attribution.responseId;
          }
        } catch (error) {
          console.warn("[WINGA] Restock attribution failed open.", error?.message || error);
        }
      }
      sendJson(res, 200, soldOutProduct);
      return;
    }

    if (req.method === "PATCH" && /^\/api\/orders\/[^/]+\/status$/.test(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!ensureMarketplaceUser(store, session, res)) {
        return;
      }

      const orderId = decodeURIComponent(url.pathname.split("/")[3] || "");
      const payload = await collectBody(req);
      const nextStatus = typeof payload?.status === "string" ? payload.status.trim() : "";
      if (!isValidOrderStatus(nextStatus)) {
        sendJson(res, 400, { error: "Status ya order si sahihi." });
        return;
      }

      const existingOrder = getOrderById(store, orderId);
      if (!existingOrder) {
        sendJson(res, 404, { error: "Order haijapatikana." });
        return;
      }

      if (!canUpdateOrderStatus(existingOrder, session, nextStatus)) {
        sendJson(res, 403, { error: "Huruhusiwi kufanya mabadiliko hayo ya order." });
        return;
      }

      const sellerRejectingPendingPayment = nextStatus === "cancelled"
        && session.username === existingOrder.sellerUsername
        && existingOrder.status === "placed"
        && existingOrder.paymentStatus === "pending";
      const paymentStatus = nextStatus === "paid"
        ? "paid"
        : sellerRejectingPendingPayment
          ? "failed"
          : existingOrder.paymentStatus;
      const paymentIntentStatus = nextStatus === "paid"
        ? "verified"
        : sellerRejectingPendingPayment
          ? "cancelled"
          : existingOrder.paymentIntentStatus;
      const paymentConfirmedAt = nextStatus === "paid" ? new Date().toISOString() : existingOrder.paymentConfirmedAt;
      const paymentConfirmedBy = nextStatus === "paid" ? session.username : existingOrder.paymentConfirmedBy;
      const transitionTime = new Date().toISOString();

      if (nextStatus === "disputed" && sanitizePlainText(payload?.reason || "", 500).length < 10) {
        sendJson(res, 400, { error: "Eleza tatizo la order kwa herufi angalau 10.", code: "dispute_reason_required" });
        return;
      }

      const updatedOrder = normalizeOrderRecord({
        ...existingOrder,
        status: nextStatus,
        paymentStatus,
        paymentIntentStatus,
        paymentConfirmedAt,
        paymentConfirmedBy,
        reserveExpiresAt: nextStatus === "placed" ? existingOrder.reserveExpiresAt : "",
        confirmedAt: nextStatus === "confirmed" ? transitionTime : existingOrder.confirmedAt,
        processingAt: nextStatus === "processing" ? transitionTime : existingOrder.processingAt,
        shippedAt: nextStatus === "shipped" ? transitionTime : existingOrder.shippedAt,
        deliveryConfirmBy: nextStatus === "shipped"
          ? new Date(Date.now() + DELIVERY_CONFIRM_WINDOW_MS).toISOString()
          : (nextStatus === "delivered" ? "" : existingOrder.deliveryConfirmBy),
        disputeWindowEndsAt: nextStatus === "delivered"
          ? new Date(Date.now() + DELIVERY_DISPUTE_WINDOW_MS).toISOString()
          : existingOrder.disputeWindowEndsAt,
        disputedAt: nextStatus === "disputed" ? transitionTime : existingOrder.disputedAt,
        disputeReason: nextStatus === "disputed" ? sanitizePlainText(payload?.reason || "", 500) : existingOrder.disputeReason,
        deliveredAt: nextStatus === "delivered" ? transitionTime : existingOrder.deliveredAt,
        cancelledAt: nextStatus === "cancelled" ? transitionTime : existingOrder.cancelledAt,
        cancellationReason: nextStatus === "cancelled"
          ? sanitizePlainText(payload?.reason || (sellerRejectingPendingPayment ? "payment_rejected" : "buyer_cancelled"), 240)
          : existingOrder.cancellationReason
      });

      const orders = (store.orders || []).map((order) =>
        order.id === orderId ? updatedOrder : order
      );
      const payments = (store.payments || []).map((payment) =>
        payment.orderId === orderId
          ? normalizePaymentRecord({
            ...payment,
            paymentStatus,
            updatedAt: new Date().toISOString()
          })
          : normalizePaymentRecord(payment)
      );
      const nextAvailability = deriveProductAvailabilityFromOrders(orders, existingOrder.productId);

      const notificationRecipient = session.username === existingOrder.sellerUsername
        ? existingOrder.buyerUsername
        : existingOrder.sellerUsername;
      const notificationStage = sellerRejectingPendingPayment ? "payment_rejected" : nextStatus;
      const orderNotification = buildOrderNotification({
        recipientId: notificationRecipient,
        actorUsername: session.username,
        order: updatedOrder,
        stage: notificationStage
      });
      const notifications = [orderNotification, ...((store.notifications || []).map(normalizeNotificationRecord))];
      const products = (store.products || []).map((item) =>
        item.id === existingOrder.productId
          ? { ...item, availability: nextAvailability, updatedAt: new Date().toISOString() }
          : item
      );
      const nextStore = { ...store, orders, payments, products, notifications };
      if (postgresStore?.transitionCommerceOrder) {
        const transitionResult = await postgresStore.transitionCommerceOrder(
          existingOrder,
          updatedOrder,
          { paymentStatus },
          nextAvailability,
          orderNotification,
          {
            actorUsername: session.username,
            actorRole: session.role || "",
            reason: updatedOrder.disputeReason || updatedOrder.cancellationReason || "",
            idempotencyKey: sanitizePlainText(payload?.idempotencyKey || `${orderId}:${existingOrder.rowVersion}:${nextStatus}`, 180),
            expectedVersion: Number(payload?.expectedVersion || existingOrder.rowVersion || 1)
          }
        );
        if (!transitionResult.updated) {
          sendJson(res, 409, {
            error: "Order imebadilika kwenye device nyingine. Refresh kabla ya kuendelea.",
            code: "order_state_conflict"
          });
          return;
        }
        updatedOrder.rowVersion = transitionResult.rowVersion;
      } else {
        await writeStore(nextStore);
      }
      if (nextStatus === "delivered" && postgresStore?.completeCommerceGoalsForOrder) {
        try {
          await postgresStore.completeCommerceGoalsForOrder(existingOrder.buyerUsername, existingOrder.productId, orderId);
        } catch (error) {
          console.warn("[WINGA] Commerce goal completion failed open.", error?.message || error);
        }
      }
      store = nextStore;
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "order_status_updated",
        username: session.username,
        orderId,
        status: nextStatus,
        paymentStatus
      });
      dispatchBusinessIntelligenceEvent({
        event: nextStatus === "delivered" ? "product_purchased" : "order_status_changed",
        req,
        session: { ...session, username: existingOrder.buyerUsername || session.username },
        product: getProductById(store, existingOrder.productId),
        sellerId: existingOrder.sellerUsername,
        context: { orderId, orderStatus: nextStatus, paymentStatus }
      });
      emitLiveEvent(notificationRecipient, "notification", { notification: orderNotification });
      sendJson(res, 200, updatedOrder);
      if (nextStatus === "paid") {
        scheduleVideoPurchaseConversionAttribution({
          req,
          session: { username: existingOrder.buyerUsername || "" },
          product: getProductById(store, existingOrder.productId),
          orderId
        });
      }
      return;
    }

    if (req.method === "PUT" && url.pathname === "/api/products") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      if (!session) {
        sendJson(res, 401, { error: "Session imeisha au si sahihi." });
        return;
      }

      if (!isAdminSession(session)) {
        await denyJson(res, 403, "Bulk product save ni ya admin tu.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "admin_products_bulk_save_denied",
          username: session?.username || ""
        });
        return;
      }

      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "admin_products_bulk_save_retired",
        username: session.username
      });
      sendJson(res, 410, {
        error: "Bulk product replacement imeondolewa. Tumia product create, update, delete au moderation endpoints.",
        code: "bulk_product_replace_retired"
      });
      return;
    }

    if (req.method === "POST" && url.pathname === "/api/products") {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const sellerUser = ensureMarketplaceUser(store, session, res);
      if (!sellerUser) {
        return;
      }
      if (!canCreateMarketplaceSupply(sellerUser.role)) {
        await denyJson(res, 403, "Akaunti hii haiwezi kupost bidhaa.", {
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: "marketplace_content_create_denied",
          username: sellerUser.username,
          reason: "staff_role_not_marketplace_person"
        });
        return;
      }

      logRouteMemoryStage(requestMeta, "before_product_upload_collect_body");
      const payload = await collectBody(req);
      const candidatePayload = {
        ...payload,
        whatsapp: String(sellerUser.whatsappNumber || sellerUser.phoneNumber || "").replace(/\D/g, "").slice(0, 20)
      };
      const productError = validateProductPayload(candidatePayload);
      if (productError) {
        sendJson(res, 400, { error: productError });
        return;
      }

      if (!candidatePayload || candidatePayload.uploadedBy !== sellerUser.username) {
        sendJson(res, 403, { error: "Huruhusiwi kuunda bidhaa kwa user mwingine." });
        return;
      }
      if (candidatePayload.originalProductId || candidatePayload.resoldStatus === "reposted") {
        const sourceProduct = (store.products || []).find((item) => item.id === candidatePayload.originalProductId);
        if (!sourceProduct) {
          sendJson(res, 400, { error: "Bidhaa ya source ya repost haijapatikana." });
          return;
        }
        if (sourceProduct.uploadedBy === sellerUser.username) {
          sendJson(res, 400, { error: "Huwezi kurepost bidhaa yako mwenyewe kama repost mpya." });
          return;
        }
        if (candidatePayload.originalSellerId && sourceProduct.uploadedBy !== candidatePayload.originalSellerId) {
          sendJson(res, 400, { error: "Original seller wa repost si sahihi." });
          return;
        }
      }

      const storedCandidatePayload = await persistIncomingProductImages(candidatePayload);
      const normalizedProduct = normalizeProductRecord(normalizeProductImages({
        ...storedCandidatePayload,
        mediaItems: applyVideoModerationPolicy(storedCandidatePayload.mediaItems),
        shop: typeof candidatePayload.shop === "string" && candidatePayload.shop.trim() ? candidatePayload.shop.trim() : sellerUser.username,
        status: "approved",
        moderationNote: "",
        moderatedAt: "",
        moderatedBy: "",
        originalProductId: candidatePayload.originalProductId || "",
        originalSellerId: candidatePayload.originalSellerId || "",
        resellerId: candidatePayload.resellerId || "",
        resalePrice: candidatePayload.resalePrice ?? candidatePayload.price,
        resoldStatus: candidatePayload.resoldStatus || ""
      }));
      logRouteMemoryStage(requestMeta, "after_product_upload_normalize", {
        imageCount: Array.isArray(normalizedProduct.images) ? normalizedProduct.images.length : 0
      });
      let followerNotifications = [];
      if (postgresStore?.createProduct) {
        try {
          const createResult = await postgresStore.createProduct(normalizedProduct);
          normalizedProduct.rowVersion = createResult.rowVersion;
          followerNotifications = Array.isArray(createResult.followerNotifications)
            ? createResult.followerNotifications.map(normalizeNotificationRecord)
            : [];
        } catch (error) {
          if (error?.code === "VIDEO_CLAIM_REJECTED") {
            sendJson(res, 409, {
              error: "Video haijawa tayari, si yako, au tayari imeunganishwa na bidhaa nyingine.",
              code: "video_claim_rejected"
            });
            return;
          }
          throw error;
        }
      } else {
        const products = [normalizedProduct, ...(store.products || [])];
        await writeStore({
          ...store,
          categories: mergeCategories(store.categories || [], [{ value: normalizedProduct.category, label: normalizedProduct.category }]),
          products
        });
      }
      if (postgresStore?.recordSupplyResponse) {
        try {
          await refreshCommerceOpportunities();
          const attribution = await postgresStore.recordSupplyResponse({
            opportunityId: candidatePayload.opportunityId,
            sellerId: sellerUser.username,
            actionType: "create_product",
            productId: normalizedProduct.id,
            region: candidatePayload.region,
            metadata: { source: "product_create" }
          });
          if (attribution?.linked) {
            normalizedProduct.opportunityId = attribution.opportunityId;
            normalizedProduct.supplyResponseId = attribution.responseId;
          }
        } catch (error) {
          console.warn("[WINGA] Product supply attribution failed open.", error?.message || error);
        }
      }
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "product_created",
        username: sellerUser.username,
        productId: normalizedProduct.id
      });
      dispatchBusinessIntelligenceEvent({
        event: "product_uploaded",
        req,
        session,
        product: normalizedProduct,
        context: { category: normalizedProduct.category, availability: normalizedProduct.availability }
      });
      await emitAuthorizedNotifications(followerNotifications);
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        productId: normalizedProduct.id,
        imageCount: Array.isArray(normalizedProduct.images) ? normalizedProduct.images.length : 0
      });
      sendJson(res, 200, normalizedProduct);
      return;
    }

    if (req.method === "POST" && getProductActionMatch(url.pathname)) {
      const token = readAuthToken(req);
      const session = token ? findSession(store, token) : null;
      const [, rawProductId, action] = getProductActionMatch(url.pathname);
      const actingUser = session ? ensureMarketplaceUser(store, session, res) : null;
      if (session && !actingUser) return;
      if (action === "like" && !actingUser) {
        ensureMarketplaceUser(store, session, res);
        return;
      }
      const productId = decodeURIComponent(rawProductId);
      const existingProduct = (store.products || []).find((item) => item.id === productId);

      if (!existingProduct) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }

      let updatedProduct = {
        ...existingProduct,
        likes: Number(existingProduct.likes || 0),
        views: Number(existingProduct.views || 0),
        viewedBy: Array.isArray(existingProduct.viewedBy) ? existingProduct.viewedBy : []
      };
      const requestedLikeState = url.searchParams.get("liked");
      const desiredLiked = requestedLikeState === null
        ? true
        : !["false", "0", "no"].includes(String(requestedLikeState).trim().toLowerCase());
      let actionChanged = true;
      let resultingLiked = action === "like" ? desiredLiked : undefined;
      const anonymousReference = sanitizePlainText(
        req.headers["x-winga-audience-id"] || req.headers["user-agent"] || "anonymous",
        200
      );

      if (postgresStore?.recordProductAction) {
        const actionResult = action === "view" && !actingUser && postgresStore.recordAnonymousProductView
          ? await postgresStore.recordAnonymousProductView(
              productId,
              getCommerceAudience(null, `${clientIp}:${anonymousReference}`).audienceKey
            )
          : await postgresStore.recordProductAction(productId, actingUser.username, action, {
              liked: desiredLiked
            });
        if (!actionResult) {
          sendJson(res, 404, { error: "Bidhaa haijapatikana." });
          return;
        }
        actionChanged = actionResult.changed !== false;
        resultingLiked = actionResult.liked;
        const { changed: ignoredChanged, liked: ignoredLiked, ...productMetrics } = actionResult;
        updatedProduct = {
          ...updatedProduct,
          ...productMetrics
        };
      } else {
        if (action === "like") {
          const likedBy = Array.isArray(existingProduct.likedBy) ? existingProduct.likedBy : [];
          const alreadyLiked = likedBy.includes(actingUser.username);
          actionChanged = alreadyLiked !== desiredLiked;
          updatedProduct.likes = Math.max(0, updatedProduct.likes + (actionChanged ? (desiredLiked ? 1 : -1) : 0));
          updatedProduct.likedBy = desiredLiked
            ? [...new Set([...likedBy, actingUser.username])]
            : likedBy.filter((username) => username !== actingUser.username);
        }

        const viewAudienceId = actingUser?.username || `anonymous:${hashSessionContextValue(`${clientIp}:${anonymousReference}`)}`;
        if (action === "view" && !updatedProduct.viewedBy.includes(viewAudienceId)) {
          updatedProduct.views += 1;
          updatedProduct.viewedBy = [...updatedProduct.viewedBy, viewAudienceId];
        } else if (action === "view") {
          actionChanged = false;
        }

        const products = (store.products || []).map((item) =>
          item.id === productId ? { ...updatedProduct, updatedAt: new Date().toISOString() } : item
        );
        await writeStore({ ...store, products });
      }
      if (actionChanged) {
        await appendAuditLog({
          time: new Date().toISOString(),
          ip: clientIp,
          method: req.method,
          path: url.pathname,
          event: action === "like"
            ? (resultingLiked ? "product_liked" : "product_unliked")
            : "product_viewed",
          username: actingUser?.username || "",
          productId,
          sellerId: existingProduct.uploadedBy
        });
        if (action !== "like" || resultingLiked) {
          scheduleCommerceOutcomeAttribution({
            session,
            anonymousReference,
            productId,
            outcomeType: action === "like" ? "liked" : "viewed_detail",
            metadata: { source: "product_action" }
          });
        }
        dispatchBusinessIntelligenceEvent({
          event: action === "like" ? (resultingLiked ? "product_liked" : "product_unliked") : "product_viewed",
          req,
          session,
          product: existingProduct,
          context: { action, changed: true }
        });
      }
      sendJson(res, 200, {
        ...updatedProduct,
        ...(action === "like" ? { liked: Boolean(resultingLiked) } : {})
      });
      return;
    }

    if (req.method === "PATCH" && getProductIdFromPath(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const sellerUser = ensureMarketplaceUser(store, session, res);
      if (!sellerUser) {
        return;
      }

      const productId = getProductIdFromPath(url.pathname);
      logRouteMemoryStage(requestMeta, "before_product_update_collect_body");
      const payload = await collectBody(req);
      const existingProduct = (store.products || []).find((item) => item.id === productId);

      if (!existingProduct) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }

      if (existingProduct.uploadedBy !== sellerUser.username) {
        sendJson(res, 403, { error: "Huruhusiwi kuhariri bidhaa ya user mwingine." });
        return;
      }

      const candidateProduct = {
        ...existingProduct,
        ...payload,
        shop: typeof payload.shop === "string" && payload.shop.trim() ? payload.shop.trim() : existingProduct.shop || sellerUser.username,
        whatsapp: String(sellerUser.whatsappNumber || sellerUser.phoneNumber || "").replace(/\D/g, "").slice(0, 20),
        id: existingProduct.id,
        uploadedBy: existingProduct.uploadedBy,
        originalProductId: existingProduct.originalProductId || payload.originalProductId || "",
        originalSellerId: existingProduct.originalSellerId || payload.originalSellerId || "",
        resellerId: existingProduct.resellerId || payload.resellerId || "",
        resalePrice: existingProduct.resalePrice ?? payload.resalePrice ?? payload.price,
        resoldStatus: existingProduct.resoldStatus || payload.resoldStatus || ""
      };
      const productError = validateProductPayload(candidateProduct);
      if (productError) {
        sendJson(res, 400, { error: productError });
        return;
      }

      const storedCandidateProduct = await persistIncomingProductImages(candidateProduct);
      const updatedProduct = normalizeProductRecord(normalizeProductImages({
        ...storedCandidateProduct,
        mediaItems: applyVideoModerationPolicy(storedCandidateProduct.mediaItems, existingProduct.mediaItems),
        status: existingProduct.status === "rejected" ? "pending" : existingProduct.status,
        moderationNote: existingProduct.status === "rejected"
          ? "Re-submitted after seller update."
          : existingProduct.moderationNote || "",
        moderatedAt: existingProduct.status === "rejected" ? "" : (existingProduct.moderatedAt || ""),
        moderatedBy: existingProduct.status === "rejected" ? "" : (existingProduct.moderatedBy || ""),
        createdAt: existingProduct.createdAt || candidateProduct.createdAt
      }));
      logRouteMemoryStage(requestMeta, "after_product_update_normalize", {
        imageCount: Array.isArray(updatedProduct.images) ? updatedProduct.images.length : 0
      });

      let products = (store.products || []).map((item) =>
        item.id === productId ? updatedProduct : item
      );
      if (postgresStore?.updateProduct) {
        let updateResult;
        try {
          updateResult = await postgresStore.updateProduct(
            productId,
            sellerUser.username,
            updatedProduct,
            { expectedRowVersion: Number(existingProduct.rowVersion || 0) }
          );
        } catch (error) {
          if (error?.code === "VIDEO_CLAIM_REJECTED") {
            sendJson(res, 409, {
              error: "Video haijawa tayari, si yako, au tayari imeunganishwa na bidhaa nyingine.",
              code: "video_claim_rejected"
            });
            return;
          }
          throw error;
        }
        if (!updateResult.updated) {
          sendJson(res, 409, {
            error: updateResult.conflict
              ? "Bidhaa imehaririwa sehemu nyingine. Refresh kabla ya kuhifadhi tena."
              : "Bidhaa haijapatikana au ownership imebadilika."
          });
          return;
        }
        updatedProduct.rowVersion = updateResult.rowVersion;
        products = products.map((item) => item.id === productId ? updatedProduct : item);
      } else {
        await writeStore({
          ...store,
          categories: mergeCategories(store.categories || [], [{ value: updatedProduct.category, label: updatedProduct.category }]),
          products
        });
      }
      cleanupUnusedLocalImages(existingProduct, updatedProduct, products);
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "product_updated",
        username: sellerUser.username,
        productId
      });
      dispatchBusinessIntelligenceEvent({
        event: "product_edited",
        req,
        session,
        product: updatedProduct,
        context: { category: updatedProduct.category, availability: updatedProduct.availability }
      });
      requestMeta.statusCode = 200;
      logRouteSummary(requestMeta, {
        productId,
        imageCount: Array.isArray(updatedProduct.images) ? updatedProduct.images.length : 0,
        updated: true
      });
      sendJson(res, 200, updatedProduct);
      return;
    }

    if (req.method === "DELETE" && getProductIdFromPath(url.pathname)) {
      const token = readAuthToken(req);
      const session = findSession(store, token);
      const sellerUser = ensureMarketplaceUser(store, session, res);
      if (!sellerUser) {
        return;
      }

      const productId = getProductIdFromPath(url.pathname);
      const existingProduct = (store.products || []).find((item) => item.id === productId);

      if (!existingProduct) {
        sendJson(res, 404, { error: "Bidhaa haijapatikana." });
        return;
      }

      if (existingProduct.uploadedBy !== sellerUser.username) {
        sendJson(res, 403, { error: "Huruhusiwi kufuta bidhaa ya user mwingine." });
        return;
      }

      const products = (store.products || []).filter((item) => item.id !== productId);
      if (postgresStore?.deleteProduct) {
        const deleteResult = await postgresStore.deleteProduct(productId, sellerUser.username);
        if (!deleteResult.deleted) {
          sendJson(res, 409, { error: "Bidhaa haijapatikana au ownership imebadilika." });
          return;
        }
      } else {
        await writeStore({ ...store, products });
      }
      cleanupUnusedLocalImages(existingProduct, null, products);
      await appendAuditLog({
        time: new Date().toISOString(),
        ip: clientIp,
        method: req.method,
        path: url.pathname,
        event: "product_deleted",
        username: sellerUser.username,
        productId
      });
      dispatchBusinessIntelligenceEvent({
        event: "product_deleted",
        req,
        session,
        product: existingProduct,
        context: { category: existingProduct.category }
      });
      sendJson(res, 200, { ok: true, id: productId });
      return;
    }

    sendJson(res, 404, { error: "Not found" });
  } catch (error) {
    if (error?.message === "PAYLOAD_TOO_LARGE") {
      requestMeta.statusCode = 413;
      logStructuredEvent("warn", "route_error", {
        requestId: requestMeta.requestId,
        route: requestMeta.route,
        method: requestMeta.method,
        durationMs: Date.now() - requestMeta.startedAt,
        cfRay: requestMeta.cfRay || "",
        error: "PAYLOAD_TOO_LARGE",
        memory: getMemoryUsageSnapshot()
      });
      sendJson(res, 413, { error: "Data uliyotuma ni kubwa sana. Punguza picha au ukubwa wa request." });
      return;
    }

    if (error?.code === "INVALID_PRODUCT_IMAGE") {
      requestMeta.statusCode = 400;
      logStructuredEvent("warn", "route_error", {
        requestId: requestMeta.requestId,
        route: requestMeta.route,
        method: requestMeta.method,
        durationMs: Date.now() - requestMeta.startedAt,
        cfRay: requestMeta.cfRay || "",
        error: "INVALID_PRODUCT_IMAGE",
        memory: getMemoryUsageSnapshot()
      });
      sendJson(res, 400, {
        error: "Picha haiwezi kusomwa au kuboreshwa kwa usalama.",
        code: "invalid_product_image"
      });
      return;
    }

    if (error?.code === "UNSUPPORTED_IMAGE_TYPE") {
      requestMeta.statusCode = 400;
      logStructuredEvent("warn", "route_error", {
        requestId: requestMeta.requestId,
        route: requestMeta.route,
        method: requestMeta.method,
        durationMs: Date.now() - requestMeta.startedAt,
        cfRay: requestMeta.cfRay || "",
        error: "UNSUPPORTED_IMAGE_TYPE",
        memory: getMemoryUsageSnapshot()
      });
      sendJson(res, 400, {
        error: "Aina hii ya picha haiungwi mkono. Tumia JPG, PNG, WebP, AVIF au GIF; badilisha HEIC/HEIF kuwa JPG kwanza.",
        code: "unsupported_image_type"
      });
      return;
    }

    if (error?.code === "INVALID_JSON") {
      requestMeta.statusCode = 400;
      logStructuredEvent("warn", "route_error", {
        requestId: requestMeta.requestId,
        route: requestMeta.route,
        method: requestMeta.method,
        durationMs: Date.now() - requestMeta.startedAt,
        cfRay: requestMeta.cfRay || "",
        error: "INVALID_JSON",
        memory: getMemoryUsageSnapshot()
      });
      sendJson(res, 400, {
        error: "JSON body si sahihi.",
        code: "invalid_json"
      });
      return;
    }

    await appendAuditLog({
      time: new Date().toISOString(),
      event: "server_error",
      message: sanitizePlainText(error?.message || "Unknown server error", 300)
    }).catch(() => {});
    requestMeta.statusCode = 500;
    logStructuredEvent("error", "route_error", {
      requestId: requestMeta.requestId,
      route: requestMeta.route,
      method: requestMeta.method,
      durationMs: Date.now() - requestMeta.startedAt,
      cfRay: requestMeta.cfRay || "",
      error: sanitizePlainText(error?.message || "Unknown server error", 300),
      memory: getMemoryUsageSnapshot()
    });
    safeConsole("error", "Unhandled server error", error?.message || error);
    sendJson(res, 500, { error: "Hitilafu ya mfumo imetokea. Jaribu tena." });
  }
});

function waitForServerClose() {
  return new Promise((resolve) => {
    server.close(() => resolve());
  });
}

async function waitForBackgroundWork(deadline) {
  while (Date.now() < deadline
    && (commerceReservationSweepRunning || conversationAckSweepRunning || paymentRefundSweepRunning || adLifecycleRunning || intelligenceQueueWorkerRunning || productImageMetadataBackfillRunning)) {
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

function shutdownServer(signal = "SIGTERM") {
  if (shutdownPromise) return shutdownPromise;
  serverLifecycle.phase = "draining";
  serverLifecycle.drainingAt = new Date().toISOString();
  stopIntelligenceQueueWorker();
  stopCommerceReservationSweeper();
  stopConversationAckSweeper();
  stopPaymentRefundSweeper();
  stopAdLifecycleSweeper();
  const dispatchStopped = messageDispatchWorker?.stop();
  const metricsStopped = conversationMetricsWorker?.stop();
  const pushStopped = webPushWorker?.stop();
  const encryptedMediaStopped=encryptedMediaCleanup?.stop();
  productImageMetadataQueue.length = 0;
  shutdownPromise = (async () => {
    const deadline = Date.now() + SHUTDOWN_GRACE_MS;
    logStructuredEvent("info", "server_shutdown_started", { signal, graceMs: SHUTDOWN_GRACE_MS });
    const closePromise = waitForServerClose();
    await Promise.race([
      Promise.all([closePromise, waitForBackgroundWork(deadline), dispatchStopped, metricsStopped, pushStopped, encryptedMediaStopped]),
      new Promise((resolve) => setTimeout(resolve, SHUTDOWN_GRACE_MS))
    ]);
    server.closeIdleConnections?.();
    if (Date.now() >= deadline) server.closeAllConnections?.();
    await Promise.allSettled([
      Promise.resolve(closeCache?.()),
      Promise.resolve(encryptedMediaStorage?.close?.()),
      Promise.resolve(reportFileStorage?.close?.()),
      Promise.resolve(postgresStore?.close?.())
    ]);
    serverLifecycle.phase = "stopped";
    logStructuredEvent("info", "server_shutdown_completed", { signal });
  })().catch((error) => {
    serverLifecycle.phase = "failed";
    safeConsole("error", "Graceful shutdown failed", error?.message || error);
    process.exitCode = 1;
  });
  return shutdownPromise;
}

process.once("SIGTERM", () => {
  shutdownServer("SIGTERM").finally(() => process.exit(process.exitCode || 0));
});
process.once("SIGINT", () => {
  shutdownServer("SIGINT").finally(() => process.exit(process.exitCode || 0));
});
if (NODE_ENV === "test" && typeof process.send === "function") {
  process.on("message", (message) => {
    if (message === "winga:test:shutdown") {
      shutdownServer("TEST").finally(() => process.exit(process.exitCode || 0));
    }
  });
}

server.listen(PORT, async () => {
  try {
    await initializeStoreAtBoot();
    if (serverLifecycle.phase === "draining") return;
    if (postgresStore?.subscribeToMessageEvents) {
      messageEventSubscription = postgresStore.subscribeToMessageEvents(deliverPostgresMessageEvent, {
        onResubscribe: requestMessageReplayForLiveClients
      });
      messageEventSubscription.ready.catch((error) => {
        safeConsole("warn", "PostgreSQL message listener is reconnecting", error?.message || error);
      });
    }
    startIntelligenceQueueWorker();
    startCommerceReservationSweeper();
    startConversationAckSweeper();
    if(postgresStore?.publishConversationMetrics) {
      conversationMetricsWorker=createMessageDispatchWorker({intervalMs:30000,
        dispatch:()=>postgresStore.publishConversationMetrics(require('./conversation-metrics').conversationMetrics.fleetSnapshot()),
        onError:()=>logStructuredEvent('warn','conversation_metrics_publish_failed',{privacy:'aggregate-only'})});
      conversationMetricsWorker.start();
    }
    if(encryptedMediaEnabled()) {
      encryptedMediaCleanup=createEncryptedMediaCleanup({getPostgresStore:()=>postgresStore,getStorage:getEncryptedMediaStorage,
        onResult:state=>logStructuredEvent('info','encrypted_media_cleanup',{privacy:'aggregate-only',...state})});
      encryptedMediaCleanup.start();
    }
    startPaymentRefundSweeper();
    startAdLifecycleSweeper();
    if (postgresStore?.dispatchMessageBatch && process.env.WINGA_MESSAGE_DISPATCH_ENABLED !== "false") {
      messageDispatchWorker = createMessageDispatchWorker({
        dispatch: () => postgresStore.dispatchMessageBatch(),
        onError: (state) => logStructuredEvent("warn", "message_dispatch_retry", state)
      });
      messageDispatchWorker.start();
    }
    if (postgresStore?.dispatchWebPushBatch && process.env.WINGA_WEB_PUSH_ENABLED !== "false") {
      webPushWorker = createMessageDispatchWorker({
        dispatch: async () => {
          const result = await postgresStore.dispatchWebPushBatch();
          if (result.accepted || result.retrying || result.rejected || result.skipped) {
            logStructuredEvent("info", "web_push_delivery", { privacy: "aggregate-only", ...result });
          }
          return result;
        },
        onError: () => logStructuredEvent("warn", "web_push_retry", { privacy: "aggregate-only" })
      });
      webPushWorker.start();
    }
    serverLifecycle.phase = "ready";
    serverLifecycle.readyAt = new Date().toISOString();
    console.log(`WINGA backend running on http://localhost:${PORT}${postgresStore ? " (PostgreSQL mode)" : " (File mode)"}`);
  } catch (error) {
    serverLifecycle.phase = "failed";
    console.error("[WINGA] failed to initialize backend", {
      message: error?.message || String(error),
      stack: error?.stack || ""
    });
    process.exit(1);
  }
});
