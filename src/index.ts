import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { pathToFileURL } from "node:url";
import { z } from "zod";
import { GolfIntelligenceClient } from "./api.js";
import { SERVER_VERSION, TOOL_METADATA } from "./metadata.js";
import { requireSpendConfirmation } from "./spend.js";
import { holeGeometryToolResult, toolResult } from "./presentation.js";

const api = new GolfIntelligenceClient({
  clientId: process.env.GI_CLIENT_ID?.trim() ?? "",
  activeToken: process.env.GI_ACTIVE_TOKEN?.trim() ?? "",
});

const OAUTH_SECURITY = [{ type: "oauth2" as const, scopes: ["golf:read"] }];
const OAUTH_SECURITY_CONFIG = {
  securitySchemes: OAUTH_SECURITY,
  // Backward-compatible mirror used by existing OpenAI Apps clients.
  _meta: { securitySchemes: OAUTH_SECURITY },
};

export function createServer(client: GolfIntelligenceClient = api): McpServer {
  const server = new McpServer({
    name: "golf",
    version: SERVER_VERSION,
  });

  server.registerTool(
    TOOL_METADATA.search_course_groups.name,
    {
      title: TOOL_METADATA.search_course_groups.title,
      description: TOOL_METADATA.search_course_groups.description,
      inputSchema: {
        keywords: z
          .string()
          .min(1)
          .describe("Course, facility, city, region, or other search keywords"),
        rows: z
          .number()
          .int()
          .positive()
          .optional()
          .describe("Maximum number of results"),
        offset: z
          .number()
          .int()
          .nonnegative()
          .optional()
          .describe("Result offset for pagination"),
      },
      annotations: TOOL_METADATA.search_course_groups.annotations,
      ...OAUTH_SECURITY_CONFIG,
    },
    async ({ keywords, rows, offset }) =>
      toolResult(
        await client.request("POST", "/courses/searchCourseGroups", {
          body: {
            keywords,
            ...(rows === undefined ? {} : { rows }),
            ...(offset === undefined ? {} : { offset }),
          },
        }),
      ),
  );

  server.registerTool(
    TOOL_METADATA.get_course_group_scorecard.name,
    {
      title: TOOL_METADATA.get_course_group_scorecard.title,
      description: TOOL_METADATA.get_course_group_scorecard.description,
      inputSchema: {
        PublicId: z.string().min(1).describe("Course group PublicId from search"),
        confirm_spend: z
          .boolean()
          .describe("Must be true to authorize spending 1 credit"),
      },
      annotations: TOOL_METADATA.get_course_group_scorecard.annotations,
      ...OAUTH_SECURITY_CONFIG,
    },
    async ({ PublicId, confirm_spend }) => {
      requireSpendConfirmation(
        confirm_spend,
        1,
        "get_course_group_scorecard",
      );
      return toolResult(
        await client.request("GET", "/courses/getCourseGroupScorecard", {
          query: { PublicId },
        }),
      );
    },
  );

  server.registerTool(
    TOOL_METADATA.get_course_group_gps.name,
    {
      title: TOOL_METADATA.get_course_group_gps.title,
      description: TOOL_METADATA.get_course_group_gps.description,
      inputSchema: {
        PublicId: z.string().min(1).describe("Course group PublicId from search"),
        confirm_spend: z
          .boolean()
          .describe("Must be true to authorize spending 2 credits"),
      },
      annotations: TOOL_METADATA.get_course_group_gps.annotations,
      ...OAUTH_SECURITY_CONFIG,
    },
    async ({ PublicId, confirm_spend }) => {
      requireSpendConfirmation(confirm_spend, 2, "get_course_group_gps");
      const { data } = await client.getCourseGroupGps(PublicId, {
        useCache: false,
      });
      return toolResult(data);
    },
  );

  server.registerTool(
    TOOL_METADATA.get_hole_geometry.name,
    {
      title: TOOL_METADATA.get_hole_geometry.title,
      description: TOOL_METADATA.get_hole_geometry.description,
      inputSchema: {
        PublicId: z
          .string()
          .min(1)
          .describe("Course group PublicId from search_course_groups"),
        holeNumber: z
          .number()
          .int()
          .positive()
          .max(36)
          .optional()
          .describe(
            "1-based hole number (e.g. 1-18); required unless holeId is provided",
          ),
        holeId: z
          .number()
          .int()
          .positive()
          .optional()
          .describe(
            "Specific Golf Intelligence holeId; required unless holeNumber is provided",
          ),
        gpsTypes: z
          .array(z.string().min(1))
          .optional()
          .describe(
            'Optional case-insensitive filter on gpsType (e.g. ["Green", "Fairway", "Bunker", "Tee", "Water"])',
          ),
        confirm_spend: z
          .boolean()
          .describe(
            "Must be true to authorize spending 2 credits on a cache miss; cached repeat holes for the same course group within 20 minutes incur 0 additional credits",
          ),
      },
      annotations: TOOL_METADATA.get_hole_geometry.annotations,
      ...OAUTH_SECURITY_CONFIG,
    },
    async ({ PublicId, holeNumber, holeId, gpsTypes, confirm_spend }) => {
      requireSpendConfirmation(confirm_spend, 2, "get_hole_geometry");
      if (holeNumber === undefined && holeId === undefined) {
        throw new Error(
          "Provide either holeNumber or holeId to select a hole for get_hole_geometry.",
        );
      }
      const { data, cacheHit } = await client.getCourseGroupGps(PublicId, {
        useCache: true,
      });
      return holeGeometryToolResult(data, {
        publicId: PublicId,
        holeNumber,
        holeId,
        gpsTypes,
        cacheHit,
      });
    },
  );

  server.registerTool(
    TOOL_METADATA.get_course_group_detail.name,
    {
      title: TOOL_METADATA.get_course_group_detail.title,
      description: TOOL_METADATA.get_course_group_detail.description,
      inputSchema: {
        PublicId: z.string().min(1).describe("Course group PublicId from search"),
        confirm_spend: z
          .boolean()
          .describe("Must be true to authorize spending 3 credits"),
      },
      annotations: TOOL_METADATA.get_course_group_detail.annotations,
      ...OAUTH_SECURITY_CONFIG,
    },
    async ({ PublicId, confirm_spend }) => {
      requireSpendConfirmation(confirm_spend, 3, "get_course_group_detail");
      return toolResult(
        await client.request("GET", "/courses/getCourseGroupDetail", {
          query: { PublicId },
        }),
      );
    },
  );

  server.registerTool(
    TOOL_METADATA.get_green_slope_image.name,
    {
      title: TOOL_METADATA.get_green_slope_image.title,
      description: TOOL_METADATA.get_green_slope_image.description,
      inputSchema: {
        holeId: z.number().int().positive().describe("Hole identifier"),
        imageSizeType: z
          .enum(["Portrait", "Square"])
          .describe("Requested image shape"),
        confirm_spend: z
          .boolean()
          .describe("Must be true to authorize spending 5 credits"),
      },
      annotations: TOOL_METADATA.get_green_slope_image.annotations,
      ...OAUTH_SECURITY_CONFIG,
    },
    async ({ holeId, imageSizeType, confirm_spend }) => {
      requireSpendConfirmation(confirm_spend, 5, "get_green_slope_image");
      return toolResult(
        await client.request("GET", "/greens/getSlopeImage", {
          query: { holeId: String(holeId), imageSizeType },
        }),
      );
    },
  );

  return server;
}

async function main(): Promise<void> {
  const server = createServer();
  await server.connect(new StdioServerTransport());
}

if (
  process.argv[1] &&
  import.meta.url === pathToFileURL(process.argv[1]).href
) {
  main().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : "Unknown server error";
    console.error(`Golf MCP server failed: ${message}`);
    process.exit(1);
  });
}
