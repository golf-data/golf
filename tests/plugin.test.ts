import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

test("marketplace manifest uses the golf handle and required variables", async () => {
  const manifest = JSON.parse(
    await readFile(".cursor-plugin/plugin.json", "utf8"),
  ) as Record<string, unknown>;
  assert.equal(manifest.name, "golf");
  assert.equal("displayName" in manifest, false);
  assert.equal(
    (manifest.author as { name: string }).name,
    "Golf Course Data by Stracka",
  );
  assert.equal(manifest.logo, "assets/logo.svg");

  const variables = manifest.variables as {
    required: string[];
  };
  assert.deepEqual(variables.required, ["GI_CLIENT_ID", "GI_ACTIVE_TOKEN"]);
});

test("MCP config connects to the hosted endpoint with plugin variables", async () => {
  const config = JSON.parse(await readFile("mcp.json", "utf8"));
  assert.equal(
    config.$schema,
    "https://agent-plugins.org/schemas/1.0.0/mcp.schema.json",
  );
  assert.deepEqual(config.mcpServers.golf, {
    type: "http",
    url: "https://mcp.golfintelligence.com/mcp",
    headers: {
      "X-GI-Client-ID": "${GI_CLIENT_ID}",
      "X-GI-Active-Token": "${GI_ACTIVE_TOKEN}",
    },
  });
});

test("optional stdio config resolves the plugin root Cursor expands", async () => {
  const config = JSON.parse(await readFile("mcp.stdio.json", "utf8"));
  assert.deepEqual(config.mcpServers.golf, {
    type: "stdio",
    command: "node",
    args: ["${CURSOR_PLUGIN_ROOT}/dist/index.js"],
    env: {
      GI_CLIENT_ID: "${GI_CLIENT_ID}",
      GI_ACTIVE_TOKEN: "${GI_ACTIVE_TOKEN}",
    },
  });
});

test("no plugin config leaves an unexpanded ${PLUGIN_ROOT} placeholder", async () => {
  const files = [
    "mcp.json",
    "mcp.stdio.json",
    "manifest.json",
    "plugin.json",
    ".cursor-plugin/plugin.json",
    ".claude-plugin/plugin.json",
  ];
  for (const file of files) {
    const contents = await readFile(file, "utf8");
    assert.equal(
      /\$\{PLUGIN_ROOT\}|\$\{PLUGIN_DATA\}/.test(contents),
      false,
      `${file} must not rely on placeholders Cursor does not expand`,
    );
  }
});

test("public copy stays on the approved data and pricing wording", async () => {
  const banned = [
    /3d\s+greens?/i,
    /laser/i,
    /\blidar\b/i,
    /\bdrones?\b/i,
    /airplane/i,
    /\baerial\b/i,
    /satellite/i,
    /survey\s+equipment/i,
    /government\s+data/i,
    /one[- ]time/i,
    /\b50 (?:test )?credits\b/i,
    /\b200 credits\b/i,
  ];
  const files = [
    "README.md",
    "package.json",
    "skills/golf/SKILL.md",
    "manifest.json",
    "server.json",
    "plugin.json",
    ".cursor-plugin/plugin.json",
    ".claude-plugin/plugin.json",
    "src/api.ts",
    "src/index.ts",
    "src/metadata.ts",
    "src/http.ts",
  ];
  for (const file of files) {
    const contents = await readFile(file, "utf8");
    for (const pattern of banned) {
      assert.equal(
        pattern.test(contents),
        false,
        `${file} must not contain ${pattern}`,
      );
    }
  }
});

test("the stdio bundle installers reference is committed", async () => {
  const bundle = await readFile("dist/index.js", "utf8");
  assert.ok(bundle.length > 0);

  const pkg = JSON.parse(await readFile("package.json", "utf8"));
  assert.ok(pkg.files.includes("dist"));
  assert.ok(pkg.files.includes("mcp.json"));
});

test("registry manifests claim golf without displayName", async () => {
  const agent = JSON.parse(await readFile("plugin.json", "utf8"));
  assert.equal(
    agent.$schema,
    "https://agent-plugins.org/schemas/1.0.0/plugin.schema.json",
  );
  assert.equal(agent.name, "golf");
  assert.equal(agent.author.name, "Golf Course Data by Stracka");
  assert.equal("displayName" in agent, false);

  const claude = JSON.parse(await readFile(".claude-plugin/plugin.json", "utf8"));
  assert.equal(claude.name, "golf");
  assert.equal(claude.author.name, "Golf Course Data by Stracka");
  assert.equal(claude.mcpServers, "./mcp.json");
  assert.equal("displayName" in claude, false);

  const { version } = JSON.parse(await readFile("package.json", "utf8"));
  const cursor = JSON.parse(await readFile(".cursor-plugin/plugin.json", "utf8"));
  const mcpb = JSON.parse(await readFile("manifest.json", "utf8"));
  assert.equal(agent.version, version);
  assert.equal(claude.version, version);
  assert.equal(cursor.version, version);
  assert.equal(mcpb.version, version);

  const server = JSON.parse(await readFile("server.json", "utf8"));
  assert.equal(server.name, "io.github.golf-data/golf");
  assert.equal(server.title, "Golf Course Data by Stracka");
  assert.ok(server.description.length <= 100);
  assert.equal(server.websiteUrl, "https://golfintelligence.com/");
  assert.equal(server.repository.url, "https://github.com/golf-data/golf");
  assert.equal(server.version, version);
  assert.equal(server.packages[0].registryType, "mcpb");
  assert.equal("registryBaseUrl" in server.packages[0], false);
  assert.equal(
    server.packages[0].identifier,
    `https://github.com/golf-data/golf/releases/download/v${version}/golf.mcpb`,
  );
  assert.match(server.packages[0].fileSha256, /^[a-f0-9]{64}$/);
  assert.deepEqual(
    server.packages[0].environmentVariables.map((item: { name: string }) => item.name),
    ["GI_CLIENT_ID", "GI_ACTIVE_TOKEN"],
  );
});

test("MCPB manifest keeps the golf handle and stdio Node entry", async () => {
  const manifest = JSON.parse(await readFile("manifest.json", "utf8"));
  assert.equal(manifest.name, "golf");
  assert.equal(manifest.author.name, "Golf Course Data by Stracka");
  assert.equal(manifest.server.type, "node");
  assert.equal(manifest.server.entry_point, "dist/index.js");
  assert.equal(manifest.server.mcp_config.command, "node");
  assert.deepEqual(manifest.server.mcp_config.args, [
    "${__dirname}/dist/index.js",
  ]);
});

test("committed bundle starts and exposes all Golf Intelligence tools", async () => {
  const client = new Client({ name: "golf-test", version: "1.0.0" });
  const transport = new StdioClientTransport({
    command: "node",
    args: ["dist/index.js"],
  });

  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.deepEqual(
      tools.map((tool) => tool.name).sort(),
      [
        "get_course_group_detail",
        "get_course_group_gps",
        "get_course_group_scorecard",
        "get_green_slope_image",
        "get_hole_geometry",
        "search_course_groups",
      ],
    );
    const refused = await client.callTool({
      name: "get_course_group_detail",
      arguments: { PublicId: "example", confirm_spend: false },
    });
    assert.equal(refused.isError, true);
    assert.match(JSON.stringify(refused.content), /costs 3 credits/);

    const refusedHole = await client.callTool({
      name: "get_hole_geometry",
      arguments: { PublicId: "example", holeNumber: 1, confirm_spend: false },
    });
    assert.equal(refusedHole.isError, true);
    assert.match(JSON.stringify(refusedHole.content), /costs 2 credits/);

    const refusedSlope = await client.callTool({
      name: "get_green_slope_image",
      arguments: { holeId: 1, imageSizeType: "Portrait", confirm_spend: false },
    });
    assert.equal(refusedSlope.isError, true);
    assert.match(JSON.stringify(refusedSlope.content), /costs 5 credits/);
  } finally {
    await client.close();
  }
});
