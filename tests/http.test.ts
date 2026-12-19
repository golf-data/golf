import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtempSync, rmSync } from "node:fs";
import { readFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  AUTH_URL,
  CourseGpsCache,
  GolfIntelligenceClient,
  type Credentials,
} from "../src/api.js";
import {
  ACTIVE_TOKEN_HEADER,
  CLIENT_ID_HEADER,
  createHttpApp,
  credentialsFromHeaders,
} from "../src/http.js";

const OAUTH_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64");

test("credential headers must be complete and take request credentials", () => {
  assert.equal(credentialsFromHeaders({}), undefined);
  assert.deepEqual(
    credentialsFromHeaders({
      [CLIENT_ID_HEADER]: " request-client ",
      [ACTIVE_TOKEN_HEADER]: " request-token ",
    }),
    { clientId: "request-client", activeToken: "request-token" },
  );
  assert.throws(
    () => credentialsFromHeaders({ [CLIENT_ID_HEADER]: "request-client" }),
    /must be provided together/,
  );
});

test("Streamable HTTP exposes health, tools, annotations, and header auth", async () => {
  const credentialsSeen: Array<{ clientId: string; activeToken: string }> = [];
  const fetchMock: typeof fetch = async (input, init) => {
    if (String(input) === AUTH_URL) {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("client_id"), "review-client");
      assert.equal(form.get("code"), "review-token");
      return Response.json({ access_token: "api-access-token" });
    }
    assert.equal(
      (init?.headers as Record<string, string>).Authorization,
      "Bearer api-access-token",
    );
    return Response.json({ courses: [] });
  };
  const app = createHttpApp({
    env: { OAUTH_ENCRYPTION_KEY },
    clientFactory: (credentials) => {
      credentialsSeen.push(credentials);
      return new GolfIntelligenceClient(credentials, fetchMock);
    },
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const health = await fetch(`${baseUrl}/health`);
  assert.equal(health.status, 200);
  assert.deepEqual(await health.json(), { status: "ok" });

  const missingChallenge = await fetch(
    `${baseUrl}/.well-known/openai-apps-challenge`,
  );
  assert.equal(missingChallenge.status, 404);

  const client = new Client({ name: "http-test", version: "1.0.0" });
  const transport = new StreamableHTTPClientTransport(
    new URL(`${baseUrl}/mcp`),
    {
      requestInit: {
        headers: {
          [CLIENT_ID_HEADER]: "review-client",
          [ACTIVE_TOKEN_HEADER]: "review-token",
        },
      },
    },
  );

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.length, 6);
    for (const tool of tools) {
      assert.deepEqual(tool.annotations, {
        readOnlyHint: true,
        openWorldHint: false,
        destructiveHint: false,
        idempotentHint: tool.name === "search_course_groups",
      });
      assert.deepEqual(
        (tool as { _meta?: { securitySchemes?: unknown } })._meta
          ?.securitySchemes,
        [{ type: "oauth2", scopes: ["golf:read"] }],
      );
    }

    const result = await client.callTool({
      name: "search_course_groups",
      arguments: { keywords: "St Andrews" },
    });
    assert.equal(result.isError, undefined);
    const content = (
      result as { content: Array<{ type: string; text: string }> }
    ).content[0];
    assert.equal(content.type, "text");
    assert.deepEqual(JSON.parse(content.text), { courses: [] });
    assert.ok(
      credentialsSeen.some(
        ({ clientId, activeToken }) =>
          clientId === "review-client" && activeToken === "review-token",
      ),
    );
  } finally {
    await client.close();
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("OpenAI Apps domain challenge is served as text/plain from env", async () => {
  async function listen(env: NodeJS.ProcessEnv) {
    const app = createHttpApp({ env });
    const httpServer = await new Promise<ReturnType<typeof app.listen>>(
      (resolve) => {
        const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
      },
    );
    const { port } = httpServer.address() as AddressInfo;
    return { httpServer, baseUrl: `http://127.0.0.1:${port}` };
  }

  async function close(
    httpServer: Awaited<ReturnType<typeof listen>>["httpServer"],
  ) {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }

  const preferred = await listen({
    OPENAI_APPS_CHALLENGE_TOKEN: " preferred-token ",
    OPENAI_APPS_CHALLENGE: "fallback-token",
    OAUTH_ENCRYPTION_KEY,
  });
  try {
    const response = await fetch(
      `${preferred.baseUrl}/.well-known/openai-apps-challenge`,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /text\/plain/);
    assert.equal(await response.text(), "preferred-token");
  } finally {
    await close(preferred.httpServer);
  }

  const fallback = await listen({
    OPENAI_APPS_CHALLENGE: " fallback-token ",
    OAUTH_ENCRYPTION_KEY,
  });
  try {
    const response = await fetch(
      `${fallback.baseUrl}/.well-known/openai-apps-challenge`,
    );
    assert.equal(response.status, 200);
    assert.equal(await response.text(), "fallback-token");
  } finally {
    await close(fallback.httpServer);
  }
});

test("OAuth discovery, PKCE, refresh, and account-bound tool calls work", async () => {
  const apiPaths: string[] = [];
  const credentialsSeen: Credentials[] = [];
  const fetchMock: typeof fetch = async (input, init) => {
    if (String(input) === AUTH_URL) {
      const form = new URLSearchParams(String(init?.body));
      assert.equal(form.get("client_id"), "user-client");
      assert.equal(form.get("code"), "user-active-token");
      return Response.json({ access_token: "gi-api-token", expires_in: 3600 });
    }
    const url = new URL(String(input));
    apiPaths.push(url.pathname);
    assert.equal(
      (init?.headers as Record<string, string>).Authorization,
      "Bearer gi-api-token",
    );
    return Response.json({ path: url.pathname });
  };
  const redirectUri = "https://chatgpt.com/connector/oauth/test-callback";
  const stateDirectory = mkdtempSync(join(tmpdir(), "golf-oauth-"));
  const oauthEnv = {
    OAUTH_ENCRYPTION_KEY,
    OAUTH_CLIENT_ID: "chatgpt-client",
    OAUTH_REDIRECT_URIS: redirectUri,
    OAUTH_STATE_FILE: join(stateDirectory, "state.json"),
    GI_CLIENT_ID: "must-not-be-used",
    GI_ACTIVE_TOKEN: "must-not-be-used",
  };
  const app = createHttpApp({
    env: oauthEnv,
    clientFactory: (credentials) => {
      credentialsSeen.push(credentials);
      return new GolfIntelligenceClient(credentials, fetchMock);
    },
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const verifier = "pkce-verifier-abcdefghijklmnopqrstuvwxyz-0123456789-ABCDE";
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  try {
    for (const path of [
      "/.well-known/oauth-protected-resource",
      "/.well-known/oauth-protected-resource/mcp",
    ]) {
      const response = await fetch(`${baseUrl}${path}`);
      assert.equal(response.status, 200);
      const metadata = (await response.json()) as {
        resource: string;
        authorization_servers: string[];
      };
      assert.equal(metadata.resource, "https://mcp.golfintelligence.com/mcp");
      assert.deepEqual(metadata.authorization_servers, [
        "https://mcp.golfintelligence.com",
      ]);
    }
    const serverMetadata = await fetch(
      `${baseUrl}/.well-known/oauth-authorization-server`,
    );
    assert.equal(serverMetadata.status, 200);
    assert.deepEqual(
      (await serverMetadata.json() as { code_challenge_methods_supported: string[] })
        .code_challenge_methods_supported,
      ["S256"],
    );
    const rejectedRegistration = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ redirect_uris: ["http://evil.example/callback"] }),
    });
    assert.equal(rejectedRegistration.status, 400);
    const acceptedRegistration = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: ["https://chatgpt.com/connector/oauth/test-callback"],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(acceptedRegistration.status, 201);
    const oauthClientId = (
      await acceptedRegistration.json() as { client_id: string }
    ).client_id;
    assert.match(oauthClientId, /^gi1\./);

    const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: oauthClientId,
      redirect_uri: redirectUri,
      resource: "https://mcp.golfintelligence.com/mcp",
      scope: "golf:read",
      state: "chatgpt-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const authorizePage = await fetch(authorizeUrl);
    assert.equal(authorizePage.status, 200);
    const authorizeCsp = authorizePage.headers.get("content-security-policy");
    assert.equal(
      authorizeCsp,
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    assert.ok(!authorizeCsp?.includes("form-action"));
    const invalidAuthorizeUrl = new URL(authorizeUrl);
    invalidAuthorizeUrl.searchParams.set("redirect_uri", "https://evil.example/callback");
    const invalidAuthorizePage = await fetch(invalidAuthorizeUrl);
    assert.equal(invalidAuthorizePage.status, 400);
    assert.ok(!invalidAuthorizePage.headers.get("content-security-policy")?.includes("evil.example"));
    const html = await authorizePage.text();
    assert.match(
      html,
      /href="https:\/\/console\.golfintelligence\.com"[^>]*target="_blank"[^>]*rel="noopener noreferrer"/,
    );
    assert.match(
      html,
      /href="https:\/\/golfintelligence\.com\/#pricing"[^>]*target="_blank"[^>]*rel="noopener noreferrer"[^>]*>New to Golf Intelligence\? Start with \$49\/mo Tester \(100 credits\)<\/a>/,
    );
    assert.match(html, /search_course_groups/);
    assert.match(html, /Scorecard \(1 credit\)/);
    assert.match(html, /GPS \(2 credits\)/);
    assert.match(html, /Detail \(3 credits\)/);
    assert.match(html, /Green Slope Image \(5 credits\)/);
    assert.match(html, /not a login or verification code/i);
    assert.match(html, /name="gi_client_id"/);
    assert.match(html, /name="gi_active_token"/);
    const requestToken = /name="authorization_request" value="([^"]+)"/.exec(
      html,
    )?.[1];
    assert.ok(requestToken);

    const consent = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        authorization_request: requestToken,
        gi_client_id: "user-client",
        gi_active_token: "user-active-token",
      }),
      redirect: "manual",
    });
    assert.equal(consent.status, 302);
    const callback = new URL(consent.headers.get("location")!);
    assert.equal(callback.origin + callback.pathname, redirectUri);
    assert.equal(callback.searchParams.get("state"), "chatgpt-state");
    const code = callback.searchParams.get("code");
    assert.ok(code);

    const tokenResponse = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: oauthClientId,
        redirect_uri: redirectUri,
        resource: "https://mcp.golfintelligence.com/mcp",
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenResponse.status, 200);
    const tokens = (await tokenResponse.json()) as {
      access_token: string;
      refresh_token: string;
      expires_in: number;
    };
    assert.equal(tokens.expires_in, 3600);

    const replay = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: oauthClientId,
        redirect_uri: redirectUri,
        resource: "https://mcp.golfintelligence.com/mcp",
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(replay.status, 400);
    assert.equal((await replay.json() as { error: string }).error, "invalid_grant");

    const refreshResponse = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: oauthClientId,
        resource: "https://mcp.golfintelligence.com/mcp",
        refresh_token: tokens.refresh_token,
      }),
    });
    assert.equal(refreshResponse.status, 200);
    const refreshed = (await refreshResponse.json()) as {
      access_token: string;
      refresh_token: string;
    };
    const client = new Client({ name: "oauth-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${refreshed.access_token}` },
        },
      },
    );
    try {
      await client.connect(transport);
      const tools = await client.listTools();
      assert.equal(tools.tools.length, 6);
      await client.callTool({
        name: "search_course_groups",
        arguments: { keywords: "St Andrews" },
      });
      const refused = await client.callTool({
        name: "get_course_group_detail",
        arguments: { PublicId: "course", confirm_spend: false },
      });
      assert.equal(refused.isError, true);
      for (const [name, argumentsValue] of [
        [
          "get_course_group_scorecard",
          { PublicId: "course", confirm_spend: true },
        ],
        ["get_course_group_gps", { PublicId: "course", confirm_spend: true }],
        ["get_course_group_detail", { PublicId: "course", confirm_spend: true }],
        [
          "get_green_slope_image",
          { holeId: 1, imageSizeType: "Portrait", confirm_spend: true },
        ],
      ] as const) {
        const result = await client.callTool({ name, arguments: argumentsValue });
        assert.equal(result.isError, undefined);
      }
    } finally {
      await client.close();
    }

    assert.deepEqual(apiPaths, [
      "/courses/searchCourseGroups",
      "/courses/getCourseGroupScorecard",
      "/courses/getCourseGroupGPS",
      "/courses/getCourseGroupDetail",
      "/greens/getSlopeImage",
    ]);

    const refreshReplay = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: oauthClientId,
        resource: "https://mcp.golfintelligence.com/mcp",
        refresh_token: tokens.refresh_token,
      }),
    });
    assert.equal(refreshReplay.status, 400);
    assert.equal(
      (await refreshReplay.json() as { error: string }).error,
      "invalid_grant",
    );

    const restartedApp = createHttpApp({ env: oauthEnv });
    const restartedServer = await new Promise<
      ReturnType<typeof restartedApp.listen>
    >((resolve) => {
      const listening = restartedApp.listen(0, "127.0.0.1", () =>
        resolve(listening),
      );
    });
    try {
      const restartedPort = (restartedServer.address() as AddressInfo).port;
      const revokedFamily = await fetch(
        `http://127.0.0.1:${restartedPort}/oauth/token`,
        {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: new URLSearchParams({
            grant_type: "refresh_token",
            client_id: oauthClientId,
            resource: "https://mcp.golfintelligence.com/mcp",
            refresh_token: refreshed.refresh_token,
          }),
        },
      );
      assert.equal(revokedFamily.status, 400);
    } finally {
      await new Promise<void>((resolve, reject) => {
        restartedServer.close((error?: Error) =>
          error ? reject(error) : resolve(),
        );
      });
    }

    assert.ok(
      credentialsSeen.length > 0 &&
        credentialsSeen.every(
          (value) =>
            value.clientId === "user-client" &&
            value.activeToken === "user-active-token",
        ),
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
    rmSync(stateDirectory, { recursive: true, force: true });
  }
});

test("missing or invalid OAuth never falls back to global GI environment credentials", async () => {
  const credentialsSeen: Credentials[] = [];
  const app = createHttpApp({
    env: {
      OAUTH_ENCRYPTION_KEY,
      GI_CLIENT_ID: "global-client",
      GI_ACTIVE_TOKEN: "global-token",
      OAUTH_ALLOWED_GI_CLIENT_IDS: "allowed-review-client",
    },
    clientFactory: (credentials) => {
      credentialsSeen.push(credentials);
      return new GolfIntelligenceClient(credentials);
    },
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>((resolve) => {
    const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
  });
  const { port } = httpServer.address() as AddressInfo;
  const request = {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      Accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "tools/call",
      params: {
        name: "get_course_group_detail",
        arguments: { PublicId: "course", confirm_spend: true },
      },
    }),
  };
  try {
    const missing = await fetch(`http://127.0.0.1:${port}/mcp`, request);
    assert.equal(missing.status, 401);
    assert.match(
      missing.headers.get("www-authenticate") ?? "",
      /oauth-protected-resource\/mcp/,
    );

    const invalid = await fetch(`http://127.0.0.1:${port}/mcp`, {
      ...request,
      headers: {
        ...request.headers,
        Authorization: "Bearer not-a-valid-token",
      },
    });
    assert.equal(invalid.status, 401);

    const disallowedHeaders = await fetch(`http://127.0.0.1:${port}/mcp`, {
      ...request,
      headers: {
        ...request.headers,
        [CLIENT_ID_HEADER]: "other-client",
        [ACTIVE_TOKEN_HEADER]: "other-token",
      },
    });
    assert.equal(disallowedHeaders.status, 403);
    assert.equal(credentialsSeen.length, 0);
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("MCP server card is served at /.well-known/mcp/server-card.json with valid metadata", async () => {
  const app = createHttpApp({ env: { OAUTH_ENCRYPTION_KEY } });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>(
    (resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    },
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const preflight = await fetch(
      `${baseUrl}/.well-known/mcp/server-card.json`,
      { method: "OPTIONS" },
    );
    assert.equal(preflight.status, 204);
    assert.equal(preflight.headers.get("access-control-allow-origin"), "*");

    const response = await fetch(
      `${baseUrl}/.well-known/mcp/server-card.json`,
    );
    assert.equal(response.status, 200);
    assert.match(response.headers.get("content-type") ?? "", /application\/json/);
    assert.equal(response.headers.get("access-control-allow-origin"), "*");
    assert.match(response.headers.get("cache-control") ?? "", /public/);

    const card = (await response.json()) as {
      $schema: string;
      name: string;
      title: string;
      version: string;
      description: string;
      remotes: Array<{ type: string; url: string }>;
      authentication: {
        required: boolean;
        schemes: string[];
        oauth2: {
          issuer: string;
          resource: string;
          protected_resource_metadata: string;
          authorization_server_metadata: string;
          authorization_endpoint: string;
          token_endpoint: string;
          registration_endpoint: string;
          scopes_supported: string[];
          code_challenge_methods_supported: string[];
        };
      };
      tools: Array<{ name: string; title: string; description: string }>;
    };

    const serverJson = JSON.parse(await readFile("server.json", "utf8")) as {
      name: string;
      title: string;
      version: string;
      description: string;
    };
    const protectedResource = (await (
      await fetch(`${baseUrl}/.well-known/oauth-protected-resource/mcp`)
    ).json()) as {
      resource: string;
      authorization_servers: string[];
      scopes_supported: string[];
    };
    const authServer = (await (
      await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
    ).json()) as {
      issuer: string;
      authorization_endpoint: string;
      token_endpoint: string;
      registration_endpoint: string;
      scopes_supported: string[];
      code_challenge_methods_supported: string[];
    };

    assert.equal(
      card.$schema,
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    );
    assert.equal(card.name, serverJson.name);
    assert.equal(card.title, serverJson.title);
    assert.equal(card.version, serverJson.version);
    assert.equal(card.description, serverJson.description);
    assert.equal(card.remotes[0].type, "streamable-http");
    assert.equal(card.remotes[0].url, "https://mcp.golfintelligence.com/mcp");

    assert.equal(card.authentication.required, true);
    assert.deepEqual(card.authentication.schemes, ["oauth2", "bearer"]);
    assert.equal(card.authentication.oauth2.issuer, authServer.issuer);
    assert.equal(
      card.authentication.oauth2.resource,
      protectedResource.resource,
    );
    assert.equal(
      card.authentication.oauth2.authorization_endpoint,
      authServer.authorization_endpoint,
    );
    assert.equal(
      card.authentication.oauth2.token_endpoint,
      authServer.token_endpoint,
    );
    assert.equal(
      card.authentication.oauth2.registration_endpoint,
      authServer.registration_endpoint,
    );
    assert.deepEqual(
      card.authentication.oauth2.scopes_supported,
      authServer.scopes_supported,
    );
    assert.deepEqual(authServer.scopes_supported, [
      "golf:read",
      "offline_access",
    ]);
    assert.deepEqual(
      card.authentication.oauth2.code_challenge_methods_supported,
      authServer.code_challenge_methods_supported,
    );

    assert.deepEqual(
      card.tools.map((tool) => tool.name).sort(),
      [
        "get_course_group_detail",
        "get_course_group_gps",
        "get_course_group_scorecard",
        "get_green_slope_image",
        "get_hole_geometry",
        "search_course_groups",
      ],
    );
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("OAuth dynamic registration allows HTTPS and loopback redirects and rejects unsafe URIs", async () => {
  const app = createHttpApp({ env: { OAUTH_ENCRYPTION_KEY } });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>(
    (resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    },
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  try {
    const allowed = [
      "https://app.example.com/oauth/callback",
      "https://cursor.com/api/mcp/callback",
      "https://claude.ai/api/mcp/auth_callback",
      "https://claude.com/api/mcp/auth_callback",
      "http://localhost:8787/callback",
      "http://localhost:8080/callback",
      "http://127.0.0.1:54321/callback",
      "http://[::1]:8787/callback",
      "http://localhost/callback",
      "http://127.0.0.1/cb",
      "http://[::1]/callback",
      "https://chatgpt.com/connector/oauth/abc123",
      "https://chatgpt.com/connector_platform_oauth_redirect",
      "cursor://anysphere.cursor-mcp/oauth/callback",
      "grokbot://oauth/callback",
    ];
    for (const redirectUri of allowed) {
      const response = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      });
      assert.equal(
        response.status,
        201,
        `expected ${redirectUri} to be allowed`,
      );
      const body = (await response.json()) as {
        client_id: string;
        redirect_uris: string[];
      };
      assert.match(body.client_id, /^gi1\./);
      assert.deepEqual(body.redirect_uris, [redirectUri]);
    }

    const rejected = [
      "http://evil.example/callback",
      "http://claude.ai/api/mcp/auth_callback",
      "http://localhost.evil.com/callback",
      "http://localhost.evil.com:8787/callback",
      "http://evil-localhost:8787/callback",
      "http://127.0.0.1.evil.com/callback",
      "https://user:pass@app.example.com/callback",
      "http://user:pass@localhost:8080/callback",
      "http://user:pass@[::1]:8787/callback",
      "javascript:alert(1)",
      "data:text/html,hi",
      "file:///etc/passwd",
      "ftp://example.com/callback",
      "evil://host/callback",
      "cursor://user:pass@host/callback",
      "grokbot://user:pass@oauth/callback",
      "cursor:///callback",
      "not-a-url",
    ];
    for (const redirectUri of rejected) {
      const response = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      });
      assert.equal(
        response.status,
        400,
        `expected ${redirectUri} to be rejected`,
      );
      const body = (await response.json()) as {
        error: string;
        error_description: string;
      };
      assert.equal(body.error, "invalid_redirect_uri");
      assert.match(body.error_description, /https:\/\/.*loopback.*cursor:\/\/.*grokbot:\/\//i);
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("OAuth offline_access scope issues refresh tokens and supports refresh flow for Claude", async () => {
  const fetchMock: typeof fetch = async (input) => {
    if (String(input) === AUTH_URL) {
      return Response.json({ access_token: "gi-api-token", expires_in: 3600 });
    }
    return Response.json({ courses: [] });
  };
  const app = createHttpApp({
    env: { OAUTH_ENCRYPTION_KEY },
    clientFactory: (credentials) =>
      new GolfIntelligenceClient(credentials, fetchMock),
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>(
    (resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    },
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const redirectUri = "https://claude.ai/api/mcp/auth_callback";
  const verifier = "claude-pkce-verifier-abcdefghijklmnopqrstuvwxyz-0123456789";
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  try {
    const authServerMeta = (await (
      await fetch(`${baseUrl}/.well-known/oauth-authorization-server`)
    ).json()) as { scopes_supported: string[] };
    assert.deepEqual(authServerMeta.scopes_supported, [
      "golf:read",
      "offline_access",
    ]);

    const reg = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(reg.status, 201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };

    // Unsupported scopes and offline_access without golf:read are rejected.
    for (const badScope of ["golf:write", "offline_access", "golf:read admin"]) {
      const badUrl = new URL(`${baseUrl}/oauth/authorize`);
      badUrl.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: "https://mcp.golfintelligence.com/mcp",
        scope: badScope,
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      const badResp = await fetch(badUrl);
      assert.equal(badResp.status, 400, `expected scope "${badScope}" to fail`);
    }

    const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: "https://mcp.golfintelligence.com/mcp",
      scope: "golf:read offline_access",
      state: "claude-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const authorizePage = await fetch(authorizeUrl);
    assert.equal(authorizePage.status, 200);
    const authorizeCsp = authorizePage.headers.get("content-security-policy");
    assert.equal(
      authorizeCsp,
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    );
    assert.ok(!authorizeCsp?.includes("form-action"));
    const html = await authorizePage.text();
    const requestToken = /name="authorization_request" value="([^"]+)"/.exec(
      html,
    )?.[1];
    assert.ok(requestToken);

    const consent = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        authorization_request: requestToken,
        gi_client_id: "claude-user",
        gi_active_token: "claude-active-token",
      }),
      redirect: "manual",
    });
    assert.equal(consent.status, 302);
    const callback = new URL(consent.headers.get("location")!);
    assert.equal(callback.origin + callback.pathname, redirectUri);
    const code = callback.searchParams.get("code");
    assert.ok(code);

    const tokenResp = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "authorization_code",
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: "https://mcp.golfintelligence.com/mcp",
        code,
        code_verifier: verifier,
      }),
    });
    assert.equal(tokenResp.status, 200);
    const tokens = (await tokenResp.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    assert.equal(tokens.scope, "golf:read offline_access");
    assert.ok(tokens.refresh_token);

    const refreshResp = await fetch(`${baseUrl}/oauth/token`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        grant_type: "refresh_token",
        client_id: clientId,
        resource: "https://mcp.golfintelligence.com/mcp",
        refresh_token: tokens.refresh_token,
      }),
    });
    assert.equal(refreshResp.status, 200);
    const refreshed = (await refreshResp.json()) as {
      access_token: string;
      refresh_token: string;
      scope: string;
    };
    assert.equal(refreshed.scope, "golf:read offline_access");
    assert.notEqual(refreshed.refresh_token, tokens.refresh_token);

    const client = new Client({ name: "claude-oauth-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/mcp`),
      {
        requestInit: {
          headers: { Authorization: `Bearer ${refreshed.access_token}` },
        },
      },
    );
    try {
      await client.connect(transport);
      const result = await client.callTool({
        name: "search_course_groups",
        arguments: { keywords: "Pebble Beach" },
      });
      assert.equal(result.isError, undefined);
    } finally {
      await client.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("OAuth end-to-end flow works for generic HTTPS and loopback callback URIs", async () => {
  const fetchMock: typeof fetch = async (input) => {
    if (String(input) === AUTH_URL) {
      return Response.json({ access_token: "gi-api-token", expires_in: 3600 });
    }
    return Response.json({ courses: [] });
  };
  const app = createHttpApp({
    env: { OAUTH_ENCRYPTION_KEY },
    clientFactory: (credentials) =>
      new GolfIntelligenceClient(credentials, fetchMock),
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>(
    (resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    },
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const verifier = "loopback-pkce-verifier-abcdefghijklmnopqrstuvwxyz-0123456";
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const cases = [
    "https://app.example.com/oauth/callback",
    "http://localhost:8787/callback",
    "http://[::1]:8787/callback",
    "cursor://anysphere.cursor-mcp/oauth/callback",
    "grokbot://oauth/callback",
  ];

  try {
    for (const redirectUri of cases) {
      const reg = await fetch(`${baseUrl}/oauth/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: [redirectUri],
          token_endpoint_auth_method: "none",
        }),
      });
      assert.equal(reg.status, 201);
      const { client_id: clientId } = (await reg.json()) as {
        client_id: string;
      };

      const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
      authorizeUrl.search = new URLSearchParams({
        response_type: "code",
        client_id: clientId,
        redirect_uri: redirectUri,
        resource: "https://mcp.golfintelligence.com/mcp",
        scope: "golf:read",
        state: "flow-state",
        code_challenge: challenge,
        code_challenge_method: "S256",
      }).toString();
      const authorizePage = await fetch(authorizeUrl);
      assert.equal(authorizePage.status, 200);
      const authorizeCsp = authorizePage.headers.get("content-security-policy");
      assert.equal(
        authorizeCsp,
        "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
      );
      assert.ok(!authorizeCsp?.includes("form-action"));
      const html = await authorizePage.text();
      const requestToken = /name="authorization_request" value="([^"]+)"/.exec(
        html,
      )?.[1];
      assert.ok(requestToken);

      const consent = await fetch(`${baseUrl}/oauth/authorize`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          authorization_request: requestToken,
          gi_client_id: "flow-user",
          gi_active_token: "flow-active-token",
        }),
        redirect: "manual",
      });
      assert.equal(consent.status, 302);
      const callback = new URL(consent.headers.get("location")!);
      assert.equal(
        `${callback.protocol}//${callback.host}${callback.pathname}`,
        redirectUri,
      );
      assert.equal(callback.searchParams.get("state"), "flow-state");
      const code = callback.searchParams.get("code");
      assert.ok(code);

      const tokenResp = await fetch(`${baseUrl}/oauth/token`, {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: new URLSearchParams({
          grant_type: "authorization_code",
          client_id: clientId,
          redirect_uri: redirectUri,
          resource: "https://mcp.golfintelligence.com/mcp",
          code,
          code_verifier: verifier,
        }),
      });
      assert.equal(tokenResp.status, 200);
      const tokens = (await tokenResp.json()) as {
        access_token: string;
        token_type: string;
      };
      assert.equal(tokens.token_type, "Bearer");
      assert.ok(tokens.access_token);
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("OAuth authorize POST and tool calls return actionable credential and credit errors", async () => {
  let mode: "auth_fail" | "credits_402" | "credits_body" = "auth_fail";
  const fetchMock: typeof fetch = async (input) => {
    if (String(input) === AUTH_URL) {
      if (mode === "auth_fail") {
        return new Response(JSON.stringify({ error: "invalid_client" }), {
          status: 401,
          headers: { "content-type": "application/json" },
        });
      }
      return Response.json({ access_token: "gi-api-token", expires_in: 3600 });
    }
    if (mode === "credits_402") {
      return new Response(JSON.stringify({ error: "payment_required" }), {
        status: 402,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response(JSON.stringify({ message: "Insufficient credits remaining" }), {
      status: 403,
      headers: { "content-type": "application/json" },
    });
  };
  const app = createHttpApp({
    env: { OAUTH_ENCRYPTION_KEY },
    clientFactory: (credentials) =>
      new GolfIntelligenceClient(credentials, fetchMock),
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>(
    (resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    },
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;
  const redirectUri = "https://app.example.com/oauth/callback";
  const verifier = "error-test-pkce-verifier-abcdefghijklmnopqrstuvwxyz-01234";
  const challenge = createHash("sha256").update(verifier).digest("base64url");

  try {
    const reg = await fetch(`${baseUrl}/oauth/register`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        redirect_uris: [redirectUri],
        token_endpoint_auth_method: "none",
      }),
    });
    assert.equal(reg.status, 201);
    const { client_id: clientId } = (await reg.json()) as { client_id: string };

    const authorizeUrl = new URL(`${baseUrl}/oauth/authorize`);
    authorizeUrl.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: redirectUri,
      resource: "https://mcp.golfintelligence.com/mcp",
      scope: "golf:read",
      state: "err-state",
      code_challenge: challenge,
      code_challenge_method: "S256",
    }).toString();
    const authorizePage = await fetch(authorizeUrl);
    assert.equal(authorizePage.status, 200);
    const html = await authorizePage.text();
    const requestToken = /name="authorization_request" value="([^"]+)"/.exec(
      html,
    )?.[1];
    assert.ok(requestToken);

    const failedConsent = await fetch(`${baseUrl}/oauth/authorize`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({
        authorization_request: requestToken,
        gi_client_id: "bad-client",
        gi_active_token: "login-code",
      }),
      redirect: "manual",
    });
    assert.equal(failedConsent.status, 302);
    const errCallback = new URL(failedConsent.headers.get("location")!);
    assert.equal(errCallback.searchParams.get("error"), "access_denied");
    const errDescription = errCallback.searchParams.get("error_description") ?? "";
    assert.match(errDescription, /https:\/\/console\.golfintelligence\.com/);
    assert.match(errDescription, /Active Token, not a login or verification code/i);

    const client = new Client({ name: "error-test", version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/mcp`),
      {
        requestInit: {
          headers: {
            [CLIENT_ID_HEADER]: "test-client",
            [ACTIVE_TOKEN_HEADER]: "test-token",
          },
        },
      },
    );
    try {
      await client.connect(transport);
      const authErr = await client.callTool({
        name: "search_course_groups",
        arguments: { keywords: "Pebble Beach" },
      });
      assert.equal(authErr.isError, true);
      assert.match(
        JSON.stringify(authErr.content),
        /https:\/\/console\.golfintelligence\.com/,
      );
      assert.match(
        JSON.stringify(authErr.content),
        /Active Token, not a login or verification code/i,
      );

      mode = "credits_402";
      const credit402 = await client.callTool({
        name: "get_course_group_scorecard",
        arguments: { PublicId: "course", confirm_spend: true },
      });
      assert.equal(credit402.isError, true);
      assert.match(
        JSON.stringify(credit402.content),
        /insufficient credits.*https:\/\/console\.golfintelligence\.com/i,
      );

      mode = "credits_body";
      const creditBody = await client.callTool({
        name: "get_course_group_scorecard",
        arguments: { PublicId: "course", confirm_spend: true },
      });
      assert.equal(creditBody.isError, true);
      assert.match(
        JSON.stringify(creditBody.content),
        /insufficient credits.*https:\/\/console\.golfintelligence\.com/i,
      );
    } finally {
      await client.close();
    }
  } finally {
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});

test("get_hole_geometry caches per client across HTTP requests and returns real coordinates", async () => {
  let gpsFetchCount = 0;
  let now = 5_000_000;
  const gpsCache = new CourseGpsCache({ now: () => now });
  const fetchMock: typeof fetch = async (input) => {
    const url = String(input);
    if (url === AUTH_URL) {
      return Response.json({ access_token: "gi-token", expires_in: 3600 });
    }
    gpsFetchCount += 1;
    const publicId = new URL(url).searchParams.get("PublicId") ?? "course-1";
    return Response.json({
      publicId,
      name: "Augusta Test",
      holes: [
        {
          holeId: 11,
          holeNumber: 1,
          holeName: "Tea Olive",
          greenGPSCoordinate: { latitude: 33.502123456, longitude: -82.020987654 },
        },
        {
          holeId: 12,
          holeNumber: 2,
          holeName: "Pink Dogwood",
        },
      ],
      gpsItems: [
        {
          holeId: 11,
          gpsType: "Green",
          shapes: [[{ latitude: 33.502123456, longitude: -82.020987654 }]],
        },
        {
          holeId: 11,
          gpsType: "Bunker",
          shapes: [[{ latitude: 33.502555555, longitude: -82.021444444 }]],
        },
        {
          holeId: 12,
          gpsType: "Fairway",
          shapes: [[{ latitude: 33.503123456, longitude: -82.022987654 }]],
        },
      ],
    });
  };

  const app = createHttpApp({
    env: { OAUTH_ENCRYPTION_KEY },
    gpsCache,
    clientFactory: (credentials, cache) =>
      new GolfIntelligenceClient(credentials, fetchMock, cache),
  });
  const httpServer = await new Promise<ReturnType<typeof app.listen>>(
    (resolve) => {
      const listening = app.listen(0, "127.0.0.1", () => resolve(listening));
    },
  );
  const { port } = httpServer.address() as AddressInfo;
  const baseUrl = `http://127.0.0.1:${port}`;

  const connectClient = async (clientId: string) => {
    const client = new Client({ name: `test-${clientId}`, version: "1.0.0" });
    const transport = new StreamableHTTPClientTransport(
      new URL(`${baseUrl}/mcp`),
      {
        requestInit: {
          headers: {
            [CLIENT_ID_HEADER]: clientId,
            [ACTIVE_TOKEN_HEADER]: `token-${clientId}`,
          },
        },
      },
    );
    await client.connect(transport);
    return client;
  };

  const clientA = await connectClient("client-a");
  const clientB = await connectClient("client-b");
  try {
    // Missing holeNumber and holeId returns an error without hitting upstream.
    const missingSelector = await clientA.callTool({
      name: "get_hole_geometry",
      arguments: { PublicId: "course-1", confirm_spend: true },
    });
    assert.equal(missingSelector.isError, true);
    assert.equal(gpsFetchCount, 0);

    // get_green_slope_image requires confirm_spend for 5 credits.
    const refusedSlope = await clientA.callTool({
      name: "get_green_slope_image",
      arguments: { holeId: 11, imageSizeType: "Square", confirm_spend: false },
    });
    assert.equal(refusedSlope.isError, true);
    assert.match(JSON.stringify(refusedSlope.content), /costs 5 credits/);

    // First hole for client-a fetches upstream (cacheHit: false).
    const hole1 = await clientA.callTool({
      name: "get_hole_geometry",
      arguments: {
        PublicId: "course-1",
        holeNumber: 1,
        gpsTypes: ["green"],
        confirm_spend: true,
      },
    });
    assert.equal(hole1.isError, undefined);
    assert.equal(hole1._meta, undefined);
    const hole1Data = JSON.parse(
      (hole1 as { content: Array<{ text: string }> }).content[0].text,
    );
    assert.equal(hole1Data.cacheHit, false);
    assert.equal(hole1Data.featureCount, 1);
    assert.deepEqual(hole1Data.features[0].shapes, [
      [{ latitude: 33.502123, longitude: -82.020988 }],
    ]);
    assert.equal(gpsFetchCount, 1);

    // Second hole for same (client-a, course-1) hits cache across separate HTTP request.
    const hole2 = await clientA.callTool({
      name: "get_hole_geometry",
      arguments: { PublicId: "course-1", holeNumber: 2, confirm_spend: true },
    });
    const hole2Data = JSON.parse(
      (hole2 as { content: Array<{ text: string }> }).content[0].text,
    );
    assert.equal(hole2Data.cacheHit, true);
    assert.equal(hole2Data.hole.holeId, 12);
    assert.equal(hole2Data.features[0].gpsType, "Fairway");
    assert.equal(gpsFetchCount, 1);

    // Different clientId never gets a cache hit from client-a.
    const clientBHole1 = await clientB.callTool({
      name: "get_hole_geometry",
      arguments: { PublicId: "course-1", holeId: 11, confirm_spend: true },
    });
    const clientBHole1Data = JSON.parse(
      (clientBHole1 as { content: Array<{ text: string }> }).content[0].text,
    );
    assert.equal(clientBHole1Data.cacheHit, false);
    assert.equal(clientBHole1Data.featureCount, 2);
    assert.equal(gpsFetchCount, 2);

    // Calling get_course_group_gps warms the cache for subsequent get_hole_geometry.
    const gpsSummary = await clientA.callTool({
      name: "get_course_group_gps",
      arguments: { PublicId: "course-2", confirm_spend: true },
    });
    assert.equal(gpsSummary.isError, undefined);
    assert.equal(gpsFetchCount, 3);

    const warmedHole = await clientA.callTool({
      name: "get_hole_geometry",
      arguments: { PublicId: "course-2", holeNumber: 1, confirm_spend: true },
    });
    const warmedHoleData = JSON.parse(
      (warmedHole as { content: Array<{ text: string }> }).content[0].text,
    );
    assert.equal(warmedHoleData.cacheHit, true);
    assert.equal(gpsFetchCount, 3);

    // After 20 minutes, cache expires and refetches.
    now += 20 * 60 * 1_000 + 1;
    const afterTtl = await clientA.callTool({
      name: "get_hole_geometry",
      arguments: { PublicId: "course-1", holeNumber: 1, confirm_spend: true },
    });
    const afterTtlData = JSON.parse(
      (afterTtl as { content: Array<{ text: string }> }).content[0].text,
    );
    assert.equal(afterTtlData.cacheHit, false);
    assert.equal(gpsFetchCount, 4);
  } finally {
    await Promise.all([clientA.close(), clientB.close()]);
    await new Promise<void>((resolve, reject) => {
      httpServer.close((error?: Error) => (error ? reject(error) : resolve()));
    });
  }
});
