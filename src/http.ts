import type { IncomingHttpHeaders, Server as HttpServer } from "node:http";
import { pathToFileURL } from "node:url";
import { resolve } from "node:path";
import { createMcpExpressApp } from "@modelcontextprotocol/sdk/server/express.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import express from "express";
import type { Request, Response } from "express";
import {
  CourseGpsCache,
  GolfIntelligenceClient,
  type Credentials,
} from "./api.js";
import { createServer } from "./index.js";
import {
  REGISTRY_SERVER_NAME,
  SERVER_CARD_TOOLS,
  SERVER_DESCRIPTION,
  SERVER_ICONS,
  SERVER_REPOSITORY,
  SERVER_TITLE,
  SERVER_VERSION,
  SERVER_WEBSITE_URL,
} from "./metadata.js";
import { OAuthError, OAuthService } from "./oauth.js";

export const CLIENT_ID_HEADER = "x-gi-client-id";
export const ACTIVE_TOKEN_HEADER = "x-gi-active-token";

type HttpAppOptions = {
  env?: NodeJS.ProcessEnv;
  clientFactory?: (
    credentials: Credentials,
    gpsCache: CourseGpsCache,
  ) => GolfIntelligenceClient;
  oauthService?: OAuthService;
  gpsCache?: CourseGpsCache;
};

class CredentialHeaderError extends Error {}

function headerValue(
  headers: IncomingHttpHeaders,
  name: string,
): string | undefined {
  const value = headers[name];
  if (Array.isArray(value)) {
    throw new CredentialHeaderError(`${name} must be sent exactly once.`);
  }
  return value?.trim();
}

export function credentialsFromHeaders(
  headers: IncomingHttpHeaders,
): Credentials | undefined {
  const hasClientId = Object.hasOwn(headers, CLIENT_ID_HEADER);
  const hasActiveToken = Object.hasOwn(headers, ACTIVE_TOKEN_HEADER);
  if (!hasClientId && !hasActiveToken) {
    return undefined;
  }

  const clientId = headerValue(headers, CLIENT_ID_HEADER);
  const activeToken = headerValue(headers, ACTIVE_TOKEN_HEADER);
  if (!clientId || !activeToken) {
    throw new CredentialHeaderError(
      `${CLIENT_ID_HEADER} and ${ACTIVE_TOKEN_HEADER} must be provided together.`,
    );
  }
  return { clientId, activeToken };
}

export function createHttpApp(options: HttpAppOptions = {}) {
  const env = options.env ?? process.env;
  const gpsCache = options.gpsCache ?? new CourseGpsCache();
  const clientFactory =
    options.clientFactory ??
    ((credentials: Credentials, cache: CourseGpsCache) =>
      new GolfIntelligenceClient(credentials, globalThis.fetch, cache));
  const oauth = options.oauthService ?? new OAuthService(env);
  const app = createMcpExpressApp({ host: "0.0.0.0" });
  app.use(express.urlencoded({ extended: false, limit: "32kb" }));
  // Public, credential-free submission recording; never serve the OAuth data volume.
  app.use("/demo", express.static(resolve("public/demo"), {
    dotfiles: "deny", index: "index.html", fallthrough: false,
    setHeaders: res => { res.setHeader("X-Content-Type-Options", "nosniff"); },
  }));

  app.get("/health", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok" });
  });

  const metadata = (_req: Request, res: Response) => {
    res
      .status(200)
      .set("Cache-Control", "public, max-age=300")
      .json(oauth.protectedResourceMetadata());
  };
  app.get("/.well-known/oauth-protected-resource", metadata);
  app.get("/.well-known/oauth-protected-resource/mcp", metadata);

  const authorizationMetadata = (_req: Request, res: Response) => {
    res
      .status(200)
      .set("Cache-Control", "public, max-age=300")
      .json(oauth.authorizationServerMetadata());
  };
  app.get("/.well-known/oauth-authorization-server", authorizationMetadata);
  app.get("/.well-known/oauth-authorization-server/mcp", authorizationMetadata);

  const serverCardCors = (res: Response) => {
    res
      .set("Access-Control-Allow-Origin", "*")
      .set("Access-Control-Allow-Methods", "GET, OPTIONS")
      .set("Access-Control-Allow-Headers", "Content-Type");
  };
  app.options("/.well-known/mcp/server-card.json", (_req: Request, res: Response) => {
    serverCardCors(res);
    res.status(204).end();
  });
  app.get("/.well-known/mcp/server-card.json", (_req: Request, res: Response) => {
    serverCardCors(res);
    res
      .status(200)
      .set("Cache-Control", "public, max-age=3600")
      .json(buildServerCard(oauth));
  });

  app.post("/oauth/register", (req: Request, res: Response) => {
    try {
      res
        .status(201)
        .set("Cache-Control", "no-store")
        .json(oauth.registerClient(req.body));
    } catch (error) {
      sendOAuthError(res, error);
    }
  });

  app.get("/oauth/authorize", (req: Request, res: Response) => {
    try {
      const { requestToken, request } = oauth.createAuthorizationRequest(
        req.query as Record<string, unknown>,
      );
      console.info(
        `[oauth/authorize] GET status=200 outcome=render redirect=${summarizeRedirectTarget(request.redirectUri)}`,
      );
      res
        .status(200)
        .set("Cache-Control", "no-store")
        .set("Pragma", "no-cache")
        .set(
          "Content-Security-Policy",
          "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
        )
        .type("html")
        .send(authorizationPage(requestToken));
    } catch (error) {
      const status = error instanceof OAuthError ? error.status : 500;
      const outcome = error instanceof OAuthError ? error.error : "server_error";
      console.info(
        `[oauth/authorize] GET status=${status} outcome=${outcome} redirect=${summarizeRedirectTarget(req.query.redirect_uri)}`,
      );
      sendAuthorizationError(res, error);
    }
  });

  app.post("/oauth/authorize", async (req: Request, res: Response) => {
    const requestToken = bodyString(req.body, "authorization_request");
    try {
      const clientId = bodyString(req.body, "gi_client_id");
      const activeToken = bodyString(req.body, "gi_active_token");
      if (!requestToken || !clientId || !activeToken) {
        throw new OAuthError(
          "invalid_request",
          "Client ID and Active Token are required.",
        );
      }
      const credentials = { clientId, activeToken };
      try {
        await clientFactory(credentials, gpsCache).authenticate();
      } catch {
        throw new OAuthError(
          "access_denied",
          "The Client ID or Active Token was not accepted. Verify your Client ID and Active Token at https://console.golfintelligence.com (make sure you pasted your Active Token, not a login or verification code).",
          401,
        );
      }
      const result = oauth.completeAuthorization(requestToken, credentials);
      const redirect = new URL(result.redirectUri);
      redirect.searchParams.set("code", result.code);
      if (result.state) redirect.searchParams.set("state", result.state);
      redirect.searchParams.set("iss", oauth.config.issuer);
      console.info(
        `[oauth/authorize] POST status=302 outcome=redirect_code redirect=${summarizeRedirectTarget(result.redirectUri)}`,
      );
      res
        .status(302)
        .set("Cache-Control", "no-store")
        .redirect(redirect.toString());
    } catch (error) {
      if (requestToken && error instanceof OAuthError) {
        try {
          const errorRedirect = oauth.authorizationErrorRedirect(
            requestToken,
            error,
          );
          console.info(
            `[oauth/authorize] POST status=302 outcome=redirect_error redirect=${summarizeRedirectTarget(errorRedirect)}`,
          );
          res
            .status(302)
            .set("Cache-Control", "no-store")
            .redirect(errorRedirect);
          return;
        } catch {
          // An invalid request envelope has no trusted redirect target.
        }
      }
      const status = error instanceof OAuthError ? error.status : 500;
      const outcome = error instanceof OAuthError ? error.error : "server_error";
      console.info(
        `[oauth/authorize] POST status=${status} outcome=${outcome} redirect=none`,
      );
      sendAuthorizationError(res, error);
    }
  });

  app.post("/oauth/token", (req: Request, res: Response) => {
    try {
      res
        .status(200)
        .set("Cache-Control", "no-store")
        .set("Pragma", "no-cache")
        .json(oauth.exchangeToken(bodyRecord(req.body), req));
    } catch (error) {
      sendOAuthError(res, error);
    }
  });

  app.get(
    "/.well-known/openai-apps-challenge",
    (_req: Request, res: Response) => {
      const token =
        env.OPENAI_APPS_CHALLENGE_TOKEN?.trim() ||
        env.OPENAI_APPS_CHALLENGE?.trim();
      if (!token) {
        res.status(404).end();
        return;
      }
      res.status(200).type("text/plain").send(token);
    },
  );

  app.post("/mcp", async (req: Request, res: Response) => {
    let server: ReturnType<typeof createServer> | undefined;
    let transport: StreamableHTTPServerTransport | undefined;
    let cleanedUp = false;
    const cleanup = async () => {
      if (cleanedUp) return;
      cleanedUp = true;
      await Promise.allSettled([transport?.close(), server?.close()]);
    };

    try {
      const requestCredentials = credentialsFromHeaders(req.headers);
      const bearerToken = bearerTokenFromHeaders(req.headers);
      if (requestCredentials && bearerToken) {
        throw new CredentialHeaderError(
          "Use either OAuth bearer authentication or GI credential headers, not both.",
        );
      }
      let credentials = requestCredentials;
      if (bearerToken) {
        credentials = oauth.verifyAccessToken(bearerToken).credentials;
      }
      if (!credentials) {
        sendMcpUnauthorized(res, oauth);
        return;
      }
      oauth.assertCredentialsAllowed(credentials);
      const client = clientFactory(credentials, gpsCache);
      server = createServer(client);
      transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: undefined,
      });
      res.once("close", () => void cleanup());
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      await cleanup();
      if (!res.headersSent) {
        const badCredentials = error instanceof CredentialHeaderError;
        if (error instanceof OAuthError && error.status === 401) {
          sendMcpUnauthorized(res, oauth, error.message, true);
          return;
        }
        if (error instanceof OAuthError) {
          res.status(error.status).json({
            jsonrpc: "2.0",
            error: { code: -32003, message: error.message },
            id: null,
          });
          return;
        }
        res.status(badCredentials ? 400 : 500).json({
          jsonrpc: "2.0",
          error: {
            code: badCredentials ? -32600 : -32603,
            message: badCredentials
              ? error.message
              : "Internal server error",
          },
          id: null,
        });
      }
    }
  });

  const methodNotAllowed = (_req: unknown, res: {
    status: (code: number) => { json: (body: unknown) => void };
  }) => {
    res.status(405).json({
      jsonrpc: "2.0",
      error: { code: -32000, message: "Method not allowed." },
      id: null,
    });
  };
  app.get("/mcp", methodNotAllowed);
  app.delete("/mcp", methodNotAllowed);

  return app;
}

function buildServerCard(oauth: OAuthService) {
  const protectedResource = oauth.protectedResourceMetadata();
  const authServer = oauth.authorizationServerMetadata();
  return {
    $schema:
      "https://static.modelcontextprotocol.io/schemas/v1/server-card.schema.json",
    name: REGISTRY_SERVER_NAME,
    title: SERVER_TITLE,
    version: SERVER_VERSION,
    description: SERVER_DESCRIPTION,
    websiteUrl: SERVER_WEBSITE_URL,
    repository: SERVER_REPOSITORY,
    icons: SERVER_ICONS,
    remotes: [
      {
        type: "streamable-http",
        url: protectedResource.resource,
        supportedProtocolVersions: ["2025-06-18", "2025-03-26"],
        headers: [
          {
            name: "X-GI-Client-ID",
            description:
              "Client ID from API Account at https://console.golfintelligence.com (optional when using OAuth bearer authentication).",
            isRequired: false,
            isSecret: false,
          },
          {
            name: "X-GI-Active-Token",
            description:
              "Active Token from API Account at https://console.golfintelligence.com (optional when using OAuth bearer authentication).",
            isRequired: false,
            isSecret: true,
          },
        ],
      },
    ],
    authentication: {
      required: true,
      schemes: ["oauth2", "bearer"],
      oauth2: {
        issuer: authServer.issuer,
        resource: protectedResource.resource,
        protected_resource_metadata: `${authServer.issuer}/.well-known/oauth-protected-resource/mcp`,
        authorization_server_metadata: `${authServer.issuer}/.well-known/oauth-authorization-server`,
        authorization_endpoint: authServer.authorization_endpoint,
        token_endpoint: authServer.token_endpoint,
        registration_endpoint: authServer.registration_endpoint,
        scopes_supported: authServer.scopes_supported,
        code_challenge_methods_supported:
          authServer.code_challenge_methods_supported,
      },
    },
    tools: SERVER_CARD_TOOLS,
  };
}

function bearerTokenFromHeaders(
  headers: IncomingHttpHeaders,
): string | undefined {
  const value = headerValue(headers, "authorization");
  if (!value) return undefined;
  const match = /^Bearer ([^\s]+)$/i.exec(value);
  if (!match) {
    throw new CredentialHeaderError(
      "Authorization must contain exactly one Bearer token.",
    );
  }
  return match[1];
}

function bodyRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function bodyString(value: unknown, name: string): string {
  const field = bodyRecord(value)[name];
  return typeof field === "string" ? field.trim() : "";
}

function summarizeRedirectTarget(redirectUri: unknown): string {
  if (typeof redirectUri !== "string" || !redirectUri.trim()) {
    return "none";
  }
  try {
    const parsed = new URL(redirectUri.trim());
    const host = parsed.host || parsed.hostname;
    return host ? `${parsed.protocol}//${host}` : "none";
  } catch {
    return "none";
  }
}

function sendMcpUnauthorized(
  res: Response,
  oauth: OAuthService,
  detail = "OAuth authentication is required.",
  invalidToken = false,
): void {
  const metadataUrl = `${oauth.config.issuer}/.well-known/oauth-protected-resource/mcp`;
  const challenge =
    `Bearer resource_metadata="${metadataUrl}", ` +
    `scope="golf:read"` +
    (invalidToken
      ? `, error="invalid_token", error_description="${detail.replaceAll('"', "'")}"`
      : "");
  res
    .status(401)
    .set("WWW-Authenticate", challenge)
    .json({
      jsonrpc: "2.0",
      error: { code: -32001, message: detail },
      id: null,
    });
}

function sendOAuthError(res: Response, error: unknown): void {
  const oauthError =
    error instanceof OAuthError
      ? error
      : new OAuthError("server_error", "OAuth request failed.", 500);
  res
    .status(oauthError.status)
    .set("Cache-Control", "no-store")
    .set("Pragma", "no-cache")
    .json({
      error: oauthError.error,
      error_description: oauthError.message,
    });
}

function sendAuthorizationError(res: Response, error: unknown): void {
  const oauthError =
    error instanceof OAuthError
      ? error
      : new OAuthError("server_error", "Authorization failed.", 500);
  res
    .status(oauthError.status)
    .set("Cache-Control", "no-store")
    .set(
      "Content-Security-Policy",
      "default-src 'none'; style-src 'unsafe-inline'; frame-ancestors 'none'; base-uri 'none'",
    )
    .type("html")
    .send(errorPage(oauthError.message));
}

function authorizationPage(requestToken: string): string {
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Connect Golf Intelligence</title>
  <style>
    body{font:16px system-ui,sans-serif;max-width:36rem;margin:3rem auto;padding:0 1rem;color:#17201b}
    label{display:block;font-weight:600;margin-top:1rem}input{box-sizing:border-box;width:100%;padding:.7rem;margin-top:.35rem;border:1px solid #c5d0c8;border-radius:.25rem}
    button{margin-top:1.5rem;padding:.75rem 1rem;background:#176b43;color:white;border:0;border-radius:.25rem;font-weight:600;cursor:pointer}
    p{line-height:1.5}a{color:#176b43;font-weight:600}.note{color:#526057;font-size:.9rem}
    .box{margin-top:1.25rem;padding:.9rem 1rem;background:#f4f8f5;border:1px solid #d5e2d9;border-radius:.35rem;font-size:.93rem}
    .cta{margin-top:1.25rem;padding:.9rem 1rem;background:#eef6f1;border:1px solid #b8d8c5;border-radius:.35rem}
    code{background:#e8f0eb;padding:.1rem .3rem;border-radius:.2rem;font-size:.9em}
  </style>
</head>
<body>
  <main>
    <h1>Connect Golf Intelligence</h1>
    <p>Sign in with your Golf Intelligence API Account to access proprietary StrackaGolf course data. Calls made through this connection use your account and its credits.</p>
    <p class="note">Existing users: open <a href="https://console.golfintelligence.com" target="_blank" rel="noopener noreferrer">console.golfintelligence.com</a>, go to <strong>API Account</strong>, and copy your <strong>Client ID</strong> and <strong>Active Token</strong> (paste your Active Token, not a login or verification code).</p>
    <form method="post" action="/oauth/authorize">
      <input type="hidden" name="authorization_request" value="${escapeHtml(requestToken)}">
      <label for="gi_client_id">Client ID</label>
      <input id="gi_client_id" name="gi_client_id" required autocomplete="username">
      <label for="gi_active_token">Active Token</label>
      <input id="gi_active_token" name="gi_active_token" type="password" required autocomplete="current-password">
      <button type="submit">Authorize</button>
    </form>
    <div class="cta">
      <p style="margin:0"><a href="https://golfintelligence.com/#pricing" target="_blank" rel="noopener noreferrer">New to Golf Intelligence? Start with $49/mo Tester (100 credits)</a></p>
    </div>
    <div class="box">
      <p style="margin:0"><strong>Credit model:</strong> <code>search_course_groups</code> is free. Paid data tools require explicit confirmation: Scorecard (1 credit), GPS (2 credits), Hole Geometry (2 credits; cached repeat holes for 20 min cost 0 extra), Detail (3 credits), and Green Slope Image (5 credits).</p>
    </div>
    <p class="note">Your credentials are validated with Golf Intelligence and bound to encrypted OAuth tokens. They are not logged.</p>
  </main>
</body>
</html>`;
}

function errorPage(message: string): string {
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1">
<title>Golf Intelligence authorization error</title>
<style>body{font:16px system-ui,sans-serif;max-width:34rem;margin:4rem auto;padding:0 1rem;color:#17201b}</style>
</head><body><main><h1>Authorization failed</h1><p>${escapeHtml(message)}</p></main></body></html>`;
}

function escapeHtml(value: string): string {
  return value.replace(
    /[&<>"']/g,
    (character) =>
      ({
        "&": "&amp;",
        "<": "&lt;",
        ">": "&gt;",
        '"': "&quot;",
        "'": "&#39;",
      })[character]!,
  );
}

function configuredPort(): number {
  const value = process.env.PORT?.trim() || "3000";
  const port = Number(value);
  if (!Number.isInteger(port) || port < 1 || port > 65_535) {
    throw new Error(`PORT must be an integer between 1 and 65535; received ${value}.`);
  }
  return port;
}

export async function startHttpServer(
  port = configuredPort(),
  host = "0.0.0.0",
): Promise<HttpServer> {
  const app = createHttpApp();
  return new Promise((resolve, reject) => {
    const httpServer = app.listen(port, host, () => resolve(httpServer));
    httpServer.once("error", reject);
  });
}

async function main(): Promise<void> {
  const port = configuredPort();
  const httpServer = await startHttpServer(port);
  console.log(`Golf MCP Streamable HTTP server listening on 0.0.0.0:${port}`);

  const shutdown = () => {
    httpServer.close((error) => {
      if (error) {
        console.error(`Golf MCP HTTP shutdown failed: ${error.message}`);
        process.exitCode = 1;
      }
    });
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown server error";
    console.error(`Golf MCP HTTP server failed: ${message}`);
    process.exit(1);
  });
}
