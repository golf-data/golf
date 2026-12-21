import assert from "node:assert/strict";
import test from "node:test";
import {
  AUTH_URL,
  CourseGpsCache,
  DEFAULT_GPS_CACHE_TTL_MS,
  hashActiveToken,
  GolfIntelligenceClient,
} from "../src/api.js";
import { requireSpendConfirmation } from "../src/spend.js";

function jsonResponse(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), {
    status,
    headers: { "content-type": "application/json" },
  });
}

test("exchanges the Active Token and caches the bearer token", async () => {
  const calls: Array<{ input: string; init?: RequestInit }> = [];
  const fetchMock: typeof fetch = async (input, init) => {
    calls.push({ input: String(input), init });
    if (String(input) === AUTH_URL) {
      return jsonResponse({ access_token: "access-token", expires_in: 3600 });
    }
    return jsonResponse({ courses: [] });
  };
  const client = new GolfIntelligenceClient(
    { clientId: "client-id", activeToken: "active-token" },
    fetchMock,
  );

  await client.request("POST", "/courses/searchCourseGroups", {
    body: { keywords: "St Andrews", rows: 5, offset: 0 },
  });
  await client.request("GET", "/courses/getCourseGroupScorecard", {
    query: { PublicId: "course-id" },
  });

  assert.equal(calls.length, 3);
  const authBody = new URLSearchParams(String(calls[0].init?.body));
  assert.deepEqual(Object.fromEntries(authBody), {
    grant_type: "client_credentials",
    code: "active-token",
    client_id: "client-id",
  });
  assert.equal(
    (calls[1].init?.headers as Record<string, string>).Authorization,
    "Bearer access-token",
  );
  assert.equal(
    (calls[2].init?.headers as Record<string, string>).Authorization,
    "Bearer access-token",
  );
  assert.match(calls[2].input, /PublicId=course-id/);
});

test("refreshes authentication once after a 401", async () => {
  let authCalls = 0;
  let apiCalls = 0;
  const fetchMock: typeof fetch = async (input) => {
    if (String(input) === AUTH_URL) {
      authCalls += 1;
      return jsonResponse({ access_token: `access-${authCalls}` });
    }
    apiCalls += 1;
    return apiCalls === 1
      ? jsonResponse({ error: "expired" }, 401)
      : jsonResponse({ ok: true });
  };
  const client = new GolfIntelligenceClient(
    { clientId: "client-id", activeToken: "active-token" },
    fetchMock,
  );

  assert.deepEqual(
    await client.request("GET", "/courses/getCourseGroupDetail"),
    { ok: true },
  );
  assert.equal(authCalls, 2);
  assert.equal(apiCalls, 2);
});

test("paid calls require explicit spend confirmation", () => {
  assert.throws(
    () => requireSpendConfirmation(false, 3, "get_course_group_detail"),
    /costs 3 credits.*confirm_spend=true/,
  );
  assert.doesNotThrow(() =>
    requireSpendConfirmation(true, 3, "get_course_group_detail"),
  );
  assert.throws(
    () => requireSpendConfirmation(false, 5, "get_green_slope_image"),
    /get_green_slope_image costs 5 credits.*confirm_spend=true/,
  );
  assert.doesNotThrow(() =>
    requireSpendConfirmation(true, 5, "get_green_slope_image"),
  );
});

test("CourseGpsCache isolates per clientId, expires after TTL, and evicts oldest entries", async () => {
  let now = 1_000_000;
  const cache = new CourseGpsCache({
    ttlMs: DEFAULT_GPS_CACHE_TTL_MS,
    maxEntries: 2,
    now: () => now,
  });

  let gpsCalls = 0;
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url === AUTH_URL) {
      return jsonResponse({ access_token: "token", expires_in: 3600 });
    }
    gpsCalls += 1;
    const publicId = new URL(url).searchParams.get("PublicId");
    return jsonResponse({ publicId, callNumber: gpsCalls });
  };

  const clientA = new GolfIntelligenceClient(
    { clientId: "client-a", activeToken: "token-a" },
    fetchMock,
    cache,
  );
  const clientB = new GolfIntelligenceClient(
    { clientId: "client-b", activeToken: "token-b" },
    fetchMock,
    cache,
  );

  // First fetch for (client-a, course-1) hits upstream and caches.
  const first = await clientA.getCourseGroupGps("course-1", { useCache: true });
  assert.equal(first.cacheHit, false);
  assert.equal(gpsCalls, 1);

  // Second fetch for same (client-a, course-1) is a cache hit without calling upstream.
  const second = await clientA.getCourseGroupGps("course-1", { useCache: true });
  assert.equal(second.cacheHit, true);
  assert.deepEqual(second.data, first.data);
  assert.equal(gpsCalls, 1);

  // Different clientId NEVER gets a cache hit from client-a's entry.
  const otherClient = await clientB.getCourseGroupGps("course-1", {
    useCache: true,
  });
  assert.equal(otherClient.cacheHit, false);
  assert.equal(gpsCalls, 2);

  // Bounded maxEntries=2: adding a 3rd distinct key evicts the oldest entry (client-a:course-1).
  await clientA.getCourseGroupGps("course-2", { useCache: true });
  assert.equal(cache.size, 2);
  const afterEviction = await clientA.getCourseGroupGps("course-1", {
    useCache: true,
  });
  assert.equal(afterEviction.cacheHit, false);
  assert.equal(gpsCalls, 4);

  // Advancing clock past 20-minute TTL forces a fresh upstream fetch.
  now += DEFAULT_GPS_CACHE_TTL_MS + 1;
  const afterExpiry = await clientA.getCourseGroupGps("course-1", {
    useCache: true,
  });
  assert.equal(afterExpiry.cacheHit, false);
  assert.equal(gpsCalls, 5);

  // useCache: false fetches fresh and warms the cache for subsequent useCache: true calls.
  const fresh = await clientA.getCourseGroupGps("course-3", { useCache: false });
  assert.equal(fresh.cacheHit, false);
  assert.equal(gpsCalls, 6);
  const warmed = await clientA.getCourseGroupGps("course-3", { useCache: true });
  assert.equal(warmed.cacheHit, true);
  assert.deepEqual(warmed.data, fresh.data);
  assert.equal(gpsCalls, 6);
});

test("invalid credentials and insufficient credits return actionable errors", async () => {
  const authFailClient = new GolfIntelligenceClient(
    { clientId: "bad-id", activeToken: "bad-token" },
    async () => jsonResponse({ error: "unauthorized" }, 401),
  );
  await assert.rejects(
    () => authFailClient.request("POST", "/courses/searchCourseGroups"),
    /https:\/\/console\.golfintelligence\.com.*Active Token, not a login or verification code/i,
  );

  const zeroCreditClient = new GolfIntelligenceClient(
    { clientId: "client-id", activeToken: "active-token" },
    async (input) => {
      if (String(input) === AUTH_URL) {
        return jsonResponse({ access_token: "token", expires_in: 3600 });
      }
      return jsonResponse({ message: "0 credits available" }, 403);
    },
  );
  await assert.rejects(
    () => zeroCreditClient.request("GET", "/courses/getCourseGroupScorecard"),
    /insufficient credits\. Reload credits at https:\/\/console\.golfintelligence\.com/i,
  );
});

test("cached GPS is never served to a fake or revoked token using the victim's Client ID", async () => {
  const cache = new CourseGpsCache();
  const revoked = new Set<string>();
  let gpsCalls = 0;
  let authCalls = 0;
  const fetchMock: typeof fetch = async (input, init) => {
    const url = String(input);
    if (url === AUTH_URL) {
      authCalls += 1;
      const form = new URLSearchParams(String(init?.body));
      const code = form.get("code") ?? "";
      if (code !== "victim-token" || revoked.has(code)) {
        return jsonResponse({ error: "unauthorized" }, 401);
      }
      return jsonResponse({ access_token: "gi-access", expires_in: 3600 });
    }
    gpsCalls += 1;
    return jsonResponse({ publicId: "course-1", secret: "victim-gps" });
  };

  const victim = new GolfIntelligenceClient(
    { clientId: "victim-client", activeToken: "victim-token" },
    fetchMock,
    cache,
  );
  const warm = await victim.getCourseGroupGps("course-1", { useCache: true });
  assert.equal(warm.cacheHit, false);
  assert.equal(gpsCalls, 1);

  // Same credentials: verified cache hit, no extra GPS fetch.
  const again = await victim.getCourseGroupGps("course-1", { useCache: true });
  assert.equal(again.cacheHit, true);
  assert.equal(gpsCalls, 1);

  // Fake token presenting the victim's Client ID must be rejected, not served the cache.
  const attacker = new GolfIntelligenceClient(
    { clientId: "victim-client", activeToken: "fake-token" },
    fetchMock,
    cache,
  );
  await assert.rejects(
    () => attacker.getCourseGroupGps("course-1", { useCache: true }),
    /authentication failed \(401\)/i,
  );
  assert.equal(gpsCalls, 1);

  // Even if a fake token somehow reached the cache lookup, its key differs by token hash.
  const victimKey = cache.key("victim-client", hashActiveToken("victim-token"), "course-1");
  const fakeKey = cache.key("victim-client", hashActiveToken("fake-token"), "course-1");
  assert.notEqual(victimKey, fakeKey);
  assert.ok(!victimKey.includes("victim-token"));

  // Revoked victim token: cache entry exists under its own key, but verification fails.
  revoked.add("victim-token");
  const revokedClient = new GolfIntelligenceClient(
    { clientId: "victim-client", activeToken: "victim-token" },
    fetchMock,
    cache,
  );
  await assert.rejects(
    () => revokedClient.getCourseGroupGps("course-1", { useCache: true }),
    /authentication failed \(401\)/i,
  );
  assert.equal(gpsCalls, 1);
  assert.ok(authCalls >= 3);
});

test("two concurrent cold-cache get_hole_geometry GPS fetches share one upstream call", async () => {
  const cache = new CourseGpsCache();
  let gpsCalls = 0;
  let release!: () => void;
  const gate = new Promise<void>((resolve) => {
    release = resolve;
  });
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url === AUTH_URL) {
      return jsonResponse({ access_token: "gi-access", expires_in: 3600 });
    }
    gpsCalls += 1;
    await gate;
    return jsonResponse({ publicId: "course-1", call: gpsCalls });
  };
  // HTTP creates a new client per request, sharing the process-wide cache.
  const makeClient = () =>
    new GolfIntelligenceClient(
      { clientId: "client-a", activeToken: "token-a" },
      fetchMock,
      cache,
    );

  const p1 = makeClient().getCourseGroupGps("course-1", { useCache: true });
  const p2 = makeClient().getCourseGroupGps("course-1", { useCache: true });
  await new Promise((resolve) => setTimeout(resolve, 20));
  assert.equal(gpsCalls, 1);
  release();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(gpsCalls, 1);
  assert.deepEqual(r1.data, r2.data);
  assert.equal(cache.inFlightSize, 0);

  // Different credentials do not join another token's in-flight fetch.
  const warm = await makeClient().getCourseGroupGps("course-1", { useCache: true });
  assert.equal(warm.cacheHit, true);
  assert.equal(gpsCalls, 1);

  // A failed in-flight fetch is cleaned up so the next call retries upstream.
  let failNext = true;
  const failingMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url === AUTH_URL) {
      return jsonResponse({ access_token: "gi-access", expires_in: 3600 });
    }
    gpsCalls += 1;
    if (failNext) {
      failNext = false;
      return jsonResponse({ error: "boom" }, 500);
    }
    return jsonResponse({ ok: true });
  };
  const c = new GolfIntelligenceClient(
    { clientId: "client-a", activeToken: "token-a" },
    failingMock,
    cache,
  );
  await assert.rejects(() => c.getCourseGroupGps("course-9", { useCache: true }));
  assert.equal(cache.inFlightSize, 0);
  const retry = await c.getCourseGroupGps("course-9", { useCache: true });
  assert.equal(retry.cacheHit, false);
});
