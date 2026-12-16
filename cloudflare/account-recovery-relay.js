const MAX_REQUEST_BYTES = 8 * 1024;
const MAX_DELIVERY_ATTEMPTS_PER_DESTINATION = 8;
const RATE_LIMIT_WINDOW_SECONDS = 60 * 60;
const DELIVERY_DEDUPE_TTL_SECONDS = 24 * 60 * 60;
const PROVIDER_TIMEOUT_MS = 10_000;

export default {
  async fetch(request, env) {
    return handleRequest(request, env);
  },

  async queue(batch, env) {
    await processQueueBatch(batch, env);
  }
};

// One Durable Object instance represents one purpose + destination + fixed window.
// Its storage transaction serializes concurrent increments, unlike KV read-then-write.
export class AccountRecoveryDestinationRateLimiter {
  constructor(ctx) {
    this.ctx = ctx;
  }

  async fetch(request) {
    if (request.method !== "POST" || new URL(request.url).pathname !== "/consume") {
      return json({ ok: false, error: "not_found" }, 404);
    }

    let input;
    try {
      input = await request.json();
    } catch {
      return json({ ok: false, error: "invalid_json" }, 400);
    }
    const limit = input?.limit;
    const expiresAt = input?.expiresAt;
    if (!Number.isSafeInteger(limit) || limit < 1 || limit > 100
      || !Number.isSafeInteger(expiresAt) || expiresAt <= Date.now()
      || expiresAt > Date.now() + 3 * RATE_LIMIT_WINDOW_SECONDS * 1000) {
      return json({ ok: false, error: "invalid_rate_limit_request" }, 400);
    }

    const result = await this.ctx.storage.transaction(async (txn) => {
      const now = Date.now();
      const prior = await txn.get("destination-rate-limit");
      const current = prior && prior.expiresAt > now ? prior.count : 0;
      if (!Number.isSafeInteger(current) || current < 0) {
        throw new Error("RATE_LIMIT_STATE_INVALID");
      }
      if (current >= limit) return { allowed: false, count: current, first: false };
      const count = current + 1;
      await txn.put("destination-rate-limit", { count, expiresAt });
      return { allowed: true, count, expiresAt, first: current === 0 };
    });

    if (result.first) await this.ctx.storage.setAlarm(result.expiresAt);
    return json({ ok: true, allowed: result.allowed, count: result.count }, result.allowed ? 200 : 429);
  }

  async alarm() {
    await this.ctx.storage.deleteAll();
  }
}

async function handleRequest(request, env) {
  const url = new URL(request.url);
  if (request.method === "GET" && url.pathname === "/health") {
    const status = getReadiness(env);
    return json({
      ok: status.ready,
      readiness: status.ready ? "ready" : "not_ready",
      worker: "winga-account-recovery-relay",
      queueEnabled: status.queueEnabled,
      dedupeEnabled: status.dedupeEnabled,
      rateLimiterEnabled: status.rateLimiterEnabled,
      providerEnabled: status.providerEnabled
    }, status.ready ? 200 : 503);
  }

  const isDeliveryRoute = request.method === "POST"
    && (url.pathname === "/v1/recovery/deliver" || url.pathname === "/v1/verification/deliver");
  if (!isDeliveryRoute) {
    return json({ ok: false, error: "not_found" }, 404);
  }
  if (!isJsonRequest(request)) {
    return json({ ok: false, error: "unsupported_media_type" }, 415);
  }
  if (!getReadiness(env).ready) {
    return json({ ok: false, error: "relay_not_ready" }, 503);
  }
  if (!await isAuthorized(request, env)) {
    return json({ ok: false, error: "unauthorized" }, 401);
  }

  const contentLength = Number(request.headers.get("content-length") || 0);
  if (contentLength > MAX_REQUEST_BYTES) {
    return json({ ok: false, error: "payload_too_large" }, 413);
  }

  let event;
  try {
    event = normalizeRecoveryEvent(await request.json());
  } catch (_error) {
    return json({ ok: false, error: "invalid_json" }, 400);
  }
  const validationError = validateRecoveryEvent(event);
  if (validationError) {
    return json({ ok: false, error: validationError }, 400);
  }

  const ingressKey = `verification-ingress:${event.purpose}:${event.challengeId}`;
  if (await hasDedupeKey(env, ingressKey)) {
    return json({ ok: true, accepted: false, deduped: true }, 202);
  }
  if (!event.suppress && !await consumeDestinationRateLimit(event, env)) {
    return json({ ok: false, error: "rate_limited" }, 429, { "Retry-After": String(RATE_LIMIT_WINDOW_SECONDS) });
  }

  await env.ACCOUNT_RECOVERY_QUEUE.send(event, {
    contentType: "json"
  });
  await writeDedupeKey(env, ingressKey, DELIVERY_DEDUPE_TTL_SECONDS);
  logEvent("recovery_event_queued", event, { suppress: event.suppress });
  return json({ ok: true, accepted: true, queued: true }, 202);
}

async function processQueueBatch(batch, env) {
  const messages = Array.isArray(batch?.messages) ? batch.messages : [];
  for (const message of messages) {
    const event = normalizeRecoveryEvent(message.body || {});
    try {
      const validationError = validateRecoveryEvent(event);
      if (validationError) {
        logEvent("recovery_event_rejected", event, { reason: validationError });
        message.ack();
        continue;
      }
      if (event.suppress || Date.parse(event.expiresAt) <= Date.now()) {
        logEvent("recovery_event_suppressed", event, {
          reason: event.suppress ? "privacy_envelope" : "expired"
        });
        message.ack();
        continue;
      }

      const deliveryKey = `verification-delivered:${event.purpose}:${event.challengeId}`;
      if (await hasDedupeKey(env, deliveryKey)) {
        logEvent("recovery_event_deduped", event);
        message.ack();
        continue;
      }

      await sendSmsProviderEvent(event, env);
      await writeDedupeKey(env, deliveryKey, DELIVERY_DEDUPE_TTL_SECONDS);
      logEvent("recovery_event_delivered", event);
      message.ack();
    } catch (error) {
      logEvent("recovery_event_delivery_failed", event, {
        error: sanitize(error?.message || "delivery_failed", 160)
      });
      message.retry({ delaySeconds: 30 });
    }
  }
}

async function sendSmsProviderEvent(event, env) {
  const controller = new AbortController();
  const timeoutId = setTimeout(() => controller.abort(), PROVIDER_TIMEOUT_MS);
  try {
    const response = await fetch(env.SMS_PROVIDER_URL, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: `Bearer ${env.SMS_PROVIDER_TOKEN}`,
        "Idempotency-Key": event.challengeId,
        "User-Agent": "winga-account-recovery-relay"
      },
      body: JSON.stringify({
        version: "winga-sms-v1",
        idempotencyKey: event.challengeId,
        to: event.destination,
        message: event.purpose === "phone_change"
          ? `${env.APP_NAME || "Winga"}: code ya kuthibitisha namba yako ni ${event.code}. Itaisha baada ya dakika 10. Usimpe mtu mwingine code hii.`
          : `${env.APP_NAME || "Winga"}: recovery code yako ni ${event.code}. Itaisha baada ya dakika 10. Usimpe mtu mwingine code hii.`,
        expiresAt: event.expiresAt,
        metadata: {
          purpose: event.purpose,
          challengeId: event.challengeId
        }
      }),
      signal: controller.signal
    });
    if (!response.ok) {
      throw new Error(`SMS provider returned HTTP ${response.status}`);
    }
  } finally {
    clearTimeout(timeoutId);
  }
}

async function isAuthorized(request, env) {
  const provided = String(request.headers.get("x-winga-recovery-secret") || "");
  const expected = String(env.ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET || "");
  if (!provided || !expected) {
    return false;
  }
  const encoder = new TextEncoder();
  const [providedHash, expectedHash] = await Promise.all([
    crypto.subtle.digest("SHA-256", encoder.encode(provided)),
    crypto.subtle.digest("SHA-256", encoder.encode(expected))
  ]);
  return crypto.subtle.timingSafeEqual(providedHash, expectedHash);
}

function normalizeRecoveryEvent(input) {
  const source = input && typeof input === "object" && !Array.isArray(input) ? input : {};
  const version = sanitize(source.version || "", 40);
  return {
    version,
    purpose: version === "account-verification-code-v1"
      ? "phone_change"
      : "account_recovery",
    challengeId: sanitize(source.challengeId || "", 120),
    userId: sanitize(source.userId || "", 80),
    destination: String(source.destination || "").replace(/\D/g, "").slice(0, 20),
    code: String(source.code || "").replace(/\D/g, "").slice(0, 6),
    expiresAt: sanitize(source.expiresAt || "", 40),
    suppress: source.suppress === true
  };
}

function validateRecoveryEvent(event) {
  const isRecovery = event.version === "account-recovery-code-v1";
  const isPhoneVerification = event.version === "account-verification-code-v1";
  if (!isRecovery && !isPhoneVerification) return "unsupported_version";
  if (isRecovery && !/^recovery-[0-9a-f-]{36}$/i.test(event.challengeId)) return "invalid_challenge";
  if (isPhoneVerification && !/^verification-[0-9a-f-]{36}$/i.test(event.challengeId)) return "invalid_challenge";
  if (!event.userId) return "invalid_user";
  if (!event.suppress && !/^\d{8,20}$/.test(event.destination)) return "invalid_destination";
  if (!/^\d{6}$/.test(event.code)) return "invalid_code";
  const expiry = Date.parse(event.expiresAt);
  if (!Number.isFinite(expiry) || expiry <= Date.now() || expiry > Date.now() + 15 * 60 * 1000) return "invalid_expiry";
  return "";
}

async function consumeDestinationRateLimit(event, env) {
  if (!env.ACCOUNT_RECOVERY_RATE_LIMITER?.idFromName || !env.ACCOUNT_RECOVERY_RATE_LIMITER?.get) {
    throw new Error("ACCOUNT_RECOVERY_RATE_LIMITER_UNAVAILABLE");
  }
  const destinationHash = await sha256Hex(event.destination);
  const bucket = Math.floor(Date.now() / (RATE_LIMIT_WINDOW_SECONDS * 1000));
  const expiresAt = (bucket + 2) * RATE_LIMIT_WINDOW_SECONDS * 1000;
  const id = env.ACCOUNT_RECOVERY_RATE_LIMITER.idFromName(`${event.purpose}:${destinationHash}:${bucket}`);
  const stub = env.ACCOUNT_RECOVERY_RATE_LIMITER.get(id);
  const response = await stub.fetch("https://account-recovery-rate-limit.internal/consume", {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ limit: MAX_DELIVERY_ATTEMPTS_PER_DESTINATION, expiresAt })
  });
  if (response.status === 429) return false;
  if (!response.ok) throw new Error("ACCOUNT_RECOVERY_RATE_LIMITER_FAILED");
  const result = await response.json();
  return result?.ok === true && result.allowed === true;
}

async function hasDedupeKey(env, key) {
  return Boolean(await env.ACCOUNT_RECOVERY_DEDUPE.get(key));
}

async function writeDedupeKey(env, key, expirationTtl) {
  await env.ACCOUNT_RECOVERY_DEDUPE.put(key, "1", { expirationTtl });
}

async function sha256Hex(value) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value || "")));
  return Array.from(new Uint8Array(digest), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

function getReadiness(env) {
  const queueEnabled = Boolean(env.ACCOUNT_RECOVERY_QUEUE?.send);
  const dedupeEnabled = Boolean(env.ACCOUNT_RECOVERY_DEDUPE?.get && env.ACCOUNT_RECOVERY_DEDUPE?.put);
  const rateLimiterEnabled = Boolean(env.ACCOUNT_RECOVERY_RATE_LIMITER?.idFromName && env.ACCOUNT_RECOVERY_RATE_LIMITER?.get);
  const providerEnabled = Boolean(env.SMS_PROVIDER_URL && env.SMS_PROVIDER_TOKEN);
  const secretEnabled = String(env.ACCOUNT_RECOVERY_DELIVERY_WEBHOOK_SECRET || "").length >= 32;
  return {
    ready: queueEnabled && dedupeEnabled && rateLimiterEnabled && providerEnabled && secretEnabled,
    queueEnabled,
    dedupeEnabled,
    rateLimiterEnabled,
    providerEnabled,
    secretEnabled
  };
}

function isJsonRequest(request) {
  return String(request.headers.get("content-type") || "").toLowerCase().startsWith("application/json");
}

function sanitize(value, maxLength = 120) {
  return String(value || "").replace(/[\r\n\t]+/g, " ").replace(/[<>]/g, "").trim().slice(0, maxLength);
}

function logEvent(eventName, event, metadata = {}) {
  console.log(JSON.stringify({
    level: eventName.endsWith("failed") ? "error" : "info",
    event: eventName,
    challengeId: event.challengeId || "",
    time: new Date().toISOString(),
    ...metadata
  }));
}

function json(payload, status = 200, headers = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      "X-Content-Type-Options": "nosniff",
      "Referrer-Policy": "no-referrer",
      ...headers
    }
  });
}
