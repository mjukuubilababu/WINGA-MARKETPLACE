import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";

const sourcePath = path.join(import.meta.dirname, "..", "cloudflare", "account-recovery-relay.js");
const moduleUrl = pathToFileURL(sourcePath).href;
const { AccountRecoveryDestinationRateLimiter } = await import(moduleUrl);

function createStorage() {
  const values = new Map();
  let tail = Promise.resolve();
  let alarmAt = null;
  return {
    async transaction(work) {
      const previous = tail;
      let release;
      tail = new Promise(resolve => { release = resolve; });
      await previous;
      try {
        return await work({
          get: async key => values.get(key),
          put: async (key, value) => { values.set(key, structuredClone(value)); }
        });
      } finally {
        release();
      }
    },
    async setAlarm(value) { alarmAt = value; },
    async deleteAll() { values.clear(); alarmAt = null; },
    get alarmAt() { return alarmAt; },
    values
  };
}

function makeRequest(payload) {
  return new Request("https://unit.test/consume", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(payload)
  });
}

test("destination rate limiter atomically caps concurrent requests at the configured limit", async () => {
  const storage = createStorage();
  const limiter = new AccountRecoveryDestinationRateLimiter({ storage });
  const payload = { limit: 8, expiresAt: Date.now() + 60_000 };
  const responses = await Promise.all(Array.from({ length: 40 }, () => limiter.fetch(makeRequest(payload))));
  const statuses = responses.map(response => response.status);
  assert.equal(statuses.filter(status => status === 200).length, 8);
  assert.equal(statuses.filter(status => status === 429).length, 32);
  assert.equal(storage.values.get("destination-rate-limit").count, 8);
  assert.equal(typeof storage.alarmAt, "number");
});

test("destination rate limiter rejects invalid limits, expired buckets, and wrong routes", async () => {
  const limiter = new AccountRecoveryDestinationRateLimiter({ storage: createStorage() });
  const invalid = await limiter.fetch(makeRequest({ limit: 0, expiresAt: Date.now() + 60_000 }));
  assert.equal(invalid.status, 400);
  const expired = await limiter.fetch(makeRequest({ limit: 8, expiresAt: Date.now() - 1 }));
  assert.equal(expired.status, 400);
  const wrongRoute = await limiter.fetch(new Request("https://unit.test/other", { method: "POST" }));
  assert.equal(wrongRoute.status, 404);
});

test("destination rate limiter clears expired state on its alarm", async () => {
  const storage = createStorage();
  const limiter = new AccountRecoveryDestinationRateLimiter({ storage });
  await limiter.fetch(makeRequest({ limit: 2, expiresAt: Date.now() + 60_000 }));
  assert.equal(storage.values.size, 1);
  await limiter.alarm();
  assert.equal(storage.values.size, 0);
  assert.equal(storage.alarmAt, null);
});
