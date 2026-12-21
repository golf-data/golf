import { createHash } from "node:crypto";

export const API_BASE_URL = "https://api.golfintelligence.com";
export const AUTH_URL = `${API_BASE_URL}/auth/authenticateToken`;
export const DEFAULT_GPS_CACHE_TTL_MS = 20 * 60 * 1_000;
export const DEFAULT_GPS_CACHE_MAX_ENTRIES = 100;

export type Fetch = typeof globalThis.fetch;

export type Credentials = {
  clientId: string;
  activeToken: string;
};

/** SHA-256 of the caller's Active Token; raw tokens are never stored in cache keys or logged. */
export function hashActiveToken(activeToken: string): string {
  return createHash("sha256").update(activeToken, "utf8").digest("hex");
}

export type CourseGpsCacheOptions = {
  ttlMs?: number;
  maxEntries?: number;
  now?: () => number;
};

type CourseGpsCacheEntry = {
  value: unknown;
  expiresAt: number;
};

export class CourseGpsCache {
  private readonly entries = new Map<string, CourseGpsCacheEntry>();
  private readonly ttlMs: number;
  private readonly maxEntries: number;
  private readonly now: () => number;

  constructor(options: CourseGpsCacheOptions = {}) {
    this.ttlMs = options.ttlMs ?? DEFAULT_GPS_CACHE_TTL_MS;
    this.maxEntries = options.maxEntries ?? DEFAULT_GPS_CACHE_MAX_ENTRIES;
    this.now = options.now ?? Date.now;
  }

  private readonly inFlight = new Map<string, Promise<unknown>>();

  /** Keyed by clientId + SHA-256(activeToken) + publicId so another token can never read this entry. */
  key(clientId: string, tokenHash: string, publicId: string): string {
    return `${clientId}:${tokenHash}:${publicId}`;
  }

  get(
    clientId: string,
    tokenHash: string,
    publicId: string,
  ): { hit: true; value: unknown } | { hit: false } {
    if (!clientId || !tokenHash || !publicId) return { hit: false };
    const cacheKey = this.key(clientId, tokenHash, publicId);
    const entry = this.entries.get(cacheKey);
    if (!entry) return { hit: false };
    if (this.now() >= entry.expiresAt) {
      this.entries.delete(cacheKey);
      return { hit: false };
    }
    return { hit: true, value: entry.value };
  }

  set(
    clientId: string,
    tokenHash: string,
    publicId: string,
    value: unknown,
  ): void {
    if (
      !clientId ||
      !tokenHash ||
      !publicId ||
      this.maxEntries <= 0 ||
      this.ttlMs <= 0
    ) {
      return;
    }
    const cacheKey = this.key(clientId, tokenHash, publicId);
    if (this.entries.has(cacheKey)) {
      this.entries.delete(cacheKey);
    } else if (this.entries.size >= this.maxEntries) {
      this.pruneExpired();
      while (this.entries.size >= this.maxEntries) {
        const oldestKey = this.entries.keys().next().value;
        if (oldestKey === undefined) break;
        this.entries.delete(oldestKey);
      }
    }
    this.entries.set(cacheKey, {
      value,
      expiresAt: this.now() + this.ttlMs,
    });
  }

  /** Returns the in-flight upstream GPS fetch for this authenticated cache key, if any. */
  getInFlight(cacheKey: string): Promise<unknown> | undefined {
    return this.inFlight.get(cacheKey);
  }

  /**
   * Single-flight: concurrent cold-cache callers for the same authenticated key share one
   * upstream fetch. The entry is removed in .finally() once the fetch settles.
   */
  trackInFlight(cacheKey: string, promise: Promise<unknown>): void {
    this.inFlight.set(cacheKey, promise);
    const cleanup = () => {
      if (this.inFlight.get(cacheKey) === promise) {
        this.inFlight.delete(cacheKey);
      }
    };
    promise.then(cleanup, cleanup);
  }

  get size(): number {
    return this.entries.size;
  }

  get inFlightSize(): number {
    return this.inFlight.size;
  }

  clear(): void {
    this.entries.clear();
    this.inFlight.clear();
  }

  private pruneExpired(): void {
    const current = this.now();
    for (const [cacheKey, entry] of this.entries) {
      if (current >= entry.expiresAt) {
        this.entries.delete(cacheKey);
      }
    }
  }
}

export class GolfIntelligenceClient {
  private accessToken?: string;
  private accessTokenExpiresAt = 0;

  constructor(
    private readonly credentials: Credentials,
    private readonly fetchImpl: Fetch = globalThis.fetch,
    private readonly gpsCache: CourseGpsCache = new CourseGpsCache(),
  ) {}

  async authenticate(): Promise<void> {
    await this.getAccessToken();
  }

  async getCourseGroupGps(
    publicId: string,
    options: { useCache?: boolean } = {},
  ): Promise<{ data: unknown; cacheHit: boolean }> {
    const { clientId, activeToken } = this.credentials;
    if (!clientId || !activeToken) {
      throw new Error(
        "Configure GI_CLIENT_ID and GI_ACTIVE_TOKEN from your API Account at https://console.golfintelligence.com.",
      );
    }

    const tokenHash = hashActiveToken(activeToken);
    const cacheKey = this.gpsCache.key(clientId, tokenHash, publicId);

    if (options.useCache) {
      const cached = this.gpsCache.get(clientId, tokenHash, publicId);
      if (cached.hit) {
        // Never serve cached GPS without proving the caller's credentials are still
        // valid with Golf Intelligence (rejects fake or revoked tokens).
        await this.verifyCredentials();
        return { data: cached.value, cacheHit: true };
      }

      const pending = this.gpsCache.getInFlight(cacheKey);
      if (pending) {
        // Join the in-flight fetch started by the same credentials; it authenticates upstream.
        const data = await pending;
        return { data, cacheHit: false };
      }
    }

    const fetchPromise = (async () => {
      const data = await this.request("GET", "/courses/getCourseGroupGPS", {
        query: { PublicId: publicId },
      });
      this.gpsCache.set(clientId, tokenHash, publicId, data);
      return data;
    })();

    if (options.useCache) {
      this.gpsCache.trackInFlight(cacheKey, fetchPromise);
    }
    const data = await fetchPromise;
    return { data, cacheHit: false };
  }

  /**
   * Forces a fresh Golf Intelligence authenticateToken exchange for this client's credentials.
   * Throws the standard authentication error if the Active Token is invalid or revoked.
   */
  async verifyCredentials(): Promise<void> {
    this.clearAccessToken();
    await this.getAccessToken();
  }

  async request(
    method: "GET" | "POST",
    path: string,
    options: { query?: Record<string, string>; body?: unknown } = {},
  ): Promise<unknown> {
    const url = new URL(path, API_BASE_URL);
    for (const [key, value] of Object.entries(options.query ?? {})) {
      url.searchParams.set(key, value);
    }

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const token = await this.getAccessToken();
      const response = await this.fetchImpl(url, {
        method,
        headers: {
          Accept: "application/json",
          Authorization: `Bearer ${token}`,
          ...(options.body === undefined
            ? {}
            : { "Content-Type": "application/json" }),
        },
        body:
          options.body === undefined ? undefined : JSON.stringify(options.body),
      });

      if (response.status === 401 && attempt === 0) {
        this.clearAccessToken();
        continue;
      }

      return parseResponse(response);
    }

    throw new Error("Golf Intelligence request failed after authentication retry.");
  }

  private async getAccessToken(): Promise<string> {
    if (
      this.accessToken &&
      (this.accessTokenExpiresAt === 0 || Date.now() < this.accessTokenExpiresAt)
    ) {
      return this.accessToken;
    }

    const { clientId, activeToken } = this.credentials;
    if (!clientId || !activeToken) {
      throw new Error(
        "Configure GI_CLIENT_ID and GI_ACTIVE_TOKEN from your API Account at https://console.golfintelligence.com.",
      );
    }

    const form = new URLSearchParams({
      grant_type: "client_credentials",
      code: activeToken,
      client_id: clientId,
    });
    const response = await this.fetchImpl(AUTH_URL, {
      method: "POST",
      headers: {
        Accept: "application/json",
        "Content-Type": "application/x-www-form-urlencoded",
      },
      body: form.toString(),
    });

    if (!response.ok) {
      if (response.status === 401 || response.status === 403) {
        throw new Error(
          `Golf Intelligence authentication failed (${response.status}). Verify your Client ID and Active Token at https://console.golfintelligence.com (make sure you pasted your Active Token, not a login or verification code).`,
        );
      }
      throw new Error(`Golf Intelligence authentication failed (${response.status}).`);
    }

    const payload = (await response.json()) as {
      access_token?: unknown;
      expires_in?: unknown;
    };
    if (typeof payload.access_token !== "string" || !payload.access_token) {
      throw new Error(
        "Golf Intelligence authentication response did not include an access token.",
      );
    }

    this.accessToken = payload.access_token;
    if (
      typeof payload.expires_in === "number" &&
      Number.isFinite(payload.expires_in) &&
      payload.expires_in > 0
    ) {
      // Refresh one minute early, but preserve short-lived test/development tokens.
      const lifetimeMs = payload.expires_in * 1_000;
      this.accessTokenExpiresAt =
        Date.now() + Math.max(1_000, lifetimeMs - 60_000);
    }
    return this.accessToken;
  }

  private clearAccessToken(): void {
    this.accessToken = undefined;
    this.accessTokenExpiresAt = 0;
  }
}

const INSUFFICIENT_CREDITS_PATTERN =
  /(?:insufficient|no|out of|zero|0)\s+credits?|not enough credits?|credit\s*(?:balance|limit|exhausted|depleted)|credits?\s+(?:required|needed|insufficient|exhausted|depleted)/i;

async function parseResponse(response: Response): Promise<unknown> {
  if (!response.ok) {
    const bodyText = await response.text().catch(() => "");
    if (response.status === 402 || INSUFFICIENT_CREDITS_PATTERN.test(bodyText)) {
      throw new Error(
        `Golf Intelligence request failed (${response.status}): insufficient credits. Reload credits at https://console.golfintelligence.com.`,
      );
    }
    if (response.status === 401 || response.status === 403) {
      throw new Error(
        `Golf Intelligence authentication failed (${response.status}). Verify your Client ID and Active Token at https://console.golfintelligence.com (make sure you pasted your Active Token, not a login or verification code).`,
      );
    }
    throw new Error(`Golf Intelligence API request failed (${response.status}).`);
  }

  if (response.status === 204) {
    return null;
  }

  const contentType = response.headers.get("content-type") ?? "";
  if (contentType.includes("application/json")) {
    return response.json();
  }
  return response.text();
}
