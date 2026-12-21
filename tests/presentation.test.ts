import assert from "node:assert/strict";
import test from "node:test";
import { gzipSync } from "node:zlib";
import {
  MAX_HOLE_GEOMETRY_BYTES,
  holeGeometryToolResult,
  toolResult,
} from "../src/presentation.js";

test("complete scorecard survives model presentation without duplicating auxiliary data", () => {
  const holes = Array.from({ length: 18 }, (_, i) => ({ holeId: i + 101, holeNumber: i + 1, par: 4, yardage: 400 + i, allocation: 18 - i, holeDataStats: { extra: "x".repeat(10000) } }));
  const original = { publicId: "sample", courses: [{ tees: [{ teeName: "Black", holes: holes.slice(0, 9) }, { teeName: "Black", holes: holes.slice(9) }] }] };
  const result = toolResult(original);
  const presented = JSON.parse(result.content[0].text);
  assert.equal(presented.courses[0].tees.flatMap((t: { holes: unknown[] }) => t.holes).length, 18);
  assert.deepEqual(presented.courses[0].tees[1].holes[8], {holeId:118, holeNumber:18, par:4, yardage:417, allocation:1});
  assert.ok(result.content[0].text.length < 3000);
  assert.strictEqual(result._meta?.golfRawResult, original);
});

test("compressed geometry is summarized honestly, preserving original data", () => {
  const shapes = [{ holeId: 1, gpsType: "GreenTrace", shapes: [[{ latitude: 1, longitude: 2 }]] }, { holeId: 2, gpsType: "GreenTrace", shapes: [] }, { holeId: 2, gpsType: "WaterTrace", shapes: [] }];
  const original = { publicId: "sample", data: gzipSync(JSON.stringify(shapes)).toString("base64") };
  const result = toolResult(original);
  const summary = JSON.parse(result.content[0].text);
  assert.equal(summary.geometry.recordCount, 3);
  assert.equal(summary.geometry.holeCount, 2);
  assert.deepEqual(summary.geometry.countsByType, { GreenTrace: 2, WaterTrace: 1 });
  assert.match(summary.geometry.note, /summary only/);
  assert.strictEqual(result._meta?.golfRawResult, original);
});

test("malformed compressed data does not hide remaining course fields", () => {
  const result = JSON.parse(toolResult({ publicId: "sample", name: "Course", data: "broken" }).content[0].text);
  assert.equal(result.name, "Course");
  assert.match(result.geometryNote, /could not be summarized/);
});

test("non-course responses retain their original content", () => {
  const original = { results: [{ publicId: "sample" }], count: 1 };
  assert.deepEqual(JSON.parse(toolResult(original).content[0].text), original);
  assert.equal(toolResult(original)._meta, undefined);
});

test("holeGeometryToolResult resolves raw gpsItems by holeNumber and holeId with 6-decimal rounding", () => {
  const payload = {
    publicId: "pebble-pub",
    name: "Pebble Beach Golf Links",
    holes: [
      {
        holeId: 1001,
        holeNumber: 1,
        holeName: "Hole 1",
        holeType: "Par4",
        teeGPSCoordinate: { latitude: 36.567891234, longitude: -121.950123456 },
        approachGPSCoordinate: { latitude: 36.568123987, longitude: -121.949876543 },
        greenGPSCoordinate: { latitude: 36.568999999, longitude: -121.948111111 },
      },
      {
        holeId: 1002,
        holeNumber: "2",
        holeName: "Hole 2",
        holeType: "Par5",
      },
    ],
    gpsItems: [
      {
        holeId: 1001,
        gpsType: "Green",
        shapes: [[{ latitude: 36.568999999, longitude: -121.948111111 }]],
      },
      {
        holeId: 1001,
        gpsType: "Bunker",
        coordinates: [[[-121.948555555, 36.568444444]]],
      },
      {
        holeId: 1002,
        gpsType: "Fairway",
        shapes: [[{ latitude: 36.570123456, longitude: -121.947654321 }]],
      },
    ],
  };

  const byNumber = holeGeometryToolResult(payload, {
    publicId: "pebble-pub",
    holeNumber: 1,
    cacheHit: false,
  });
  const parsed1 = JSON.parse(byNumber.content[0].text);
  assert.equal(parsed1.publicId, "pebble-pub");
  assert.equal(parsed1.courseGroupName, "Pebble Beach Golf Links");
  assert.equal(parsed1.cacheHit, false);
  assert.equal(parsed1.featureCount, 2);
  assert.deepEqual(parsed1.countsByType, { Green: 1, Bunker: 1 });
  assert.deepEqual(parsed1.hole.teeGPSCoordinate, {
    latitude: 36.567891,
    longitude: -121.950123,
  });
  assert.deepEqual(parsed1.features[0].shapes, [
    [{ latitude: 36.569, longitude: -121.948111 }],
  ]);
  assert.deepEqual(parsed1.features[1].coordinates, [
    [[-121.948556, 36.568444]],
  ]);

  const byStringHoleNumber = holeGeometryToolResult(payload, {
    publicId: "pebble-pub",
    holeNumber: 2,
    cacheHit: true,
  });
  const parsed2 = JSON.parse(byStringHoleNumber.content[0].text);
  assert.equal(parsed2.cacheHit, true);
  assert.equal(parsed2.hole.holeId, 1002);
  assert.equal(parsed2.featureCount, 1);
  assert.equal(parsed2.features[0].gpsType, "Fairway");

  const byId = holeGeometryToolResult(payload, {
    publicId: "pebble-pub",
    holeId: 1001,
    gpsTypes: ["bunker"],
    cacheHit: true,
  });
  const parsedById = JSON.parse(byId.content[0].text);
  assert.equal(parsedById.featureCount, 1);
  assert.deepEqual(parsedById.countsByType, { Bunker: 1 });
  assert.equal(parsedById.features[0].gpsType, "Bunker");
});

test("holeGeometryToolResult decodes base64-gzipped data, filters gpsTypes case-insensitively, and handles multi-course holes", () => {
  const gpsItems = [
    { holeId: 201, gpsType: "Green", shapes: [[{ lat: 33.501234567, lng: -82.021234567 }]] },
    { holeId: 201, gpsType: "Water", shapes: [[{ lat: 33.502234567, lng: -82.022234567 }]] },
    { holeId: 301, gpsType: "Green", shapes: [[{ lat: 33.503234567, lng: -82.023234567 }]] },
  ];
  const payload = {
    publicId: "multi-course",
    holes: [
      { holeId: 201, holeNumber: 1, holeName: "North 1" },
      { holeId: 301, holeNumber: 1, holeName: "South 1" },
    ],
    data: gzipSync(JSON.stringify(gpsItems)).toString("base64"),
  };

  const result = holeGeometryToolResult(payload, {
    publicId: "multi-course",
    holeNumber: 1,
    gpsTypes: ["GREEN"],
    cacheHit: false,
  });
  const parsed = JSON.parse(result.content[0].text);
  // Ambiguous holeNumber on a multi-course group: list matches, never mix polygons.
  assert.equal(parsed.ambiguous, true);
  assert.equal(parsed.features, undefined);
  assert.deepEqual(
    parsed.matchingHoles.map((h: { holeId: number }) => h.holeId),
    [201, 301],
  );
  assert.match(parsed.message, /holeId/);

  // Exact holeId still returns only that hole's features.
  const byId = holeGeometryToolResult(payload, {
    publicId: "multi-course",
    holeId: 301,
    gpsTypes: ["GREEN"],
    cacheHit: false,
  });
  const parsedById = JSON.parse(byId.content[0].text);
  assert.equal(parsedById.featureCount, 1);
  assert.deepEqual(parsedById.countsByType, { Green: 1 });
  assert.deepEqual(parsedById.features[0].shapes, [[{ lat: 33.503235, lng: -82.023235 }]]);

  assert.throws(
    () =>
      holeGeometryToolResult(payload, {
        publicId: "multi-course",
        cacheHit: false,
      }),
    /Provide either holeNumber or holeId/,
  );
});

test("holeGeometryToolResult falls back to item.holeNumber when value.holes is absent", () => {
  const payload = {
    publicId: "no-holes-meta",
    gpsItems: [
      { holeNumber: 7, gpsType: "Tee", shapes: [[{ latitude: 36.5, longitude: -121.9 }]] },
      { holeNumber: 8, gpsType: "Tee", shapes: [[{ latitude: 36.6, longitude: -121.8 }]] },
    ],
  };
  const result = holeGeometryToolResult(payload, {
    publicId: "no-holes-meta",
    holeNumber: 7,
    cacheHit: false,
  });
  const parsed = JSON.parse(result.content[0].text);
  assert.equal(parsed.featureCount, 1);
  assert.equal(parsed.features[0].holeNumber, 7);
});

test("holeGeometryToolResult enforces 64 KB cap and prioritizes core golf layers", () => {
  const largePoints = (count: number, offset: number) =>
    Array.from({ length: count }, (_, idx) => ({
      latitude: 36.56 + offset * 0.001 + idx * 0.00001,
      longitude: -121.95 - idx * 0.00001,
    }));

  // Create ~120 KB of geometry across low-priority and high-priority layers.
  const gpsItems = [
    ...Array.from({ length: 10 }, (_, i) => ({
      holeId: 501,
      gpsType: "CartPath",
      name: `cart-${i}`,
      shapes: [largePoints(180, i)],
    })),
    {
      holeId: 501,
      gpsType: "Water",
      shapes: [largePoints(120, 20)],
    },
    {
      holeId: 501,
      gpsType: "Bunker",
      shapes: [largePoints(120, 21)],
    },
    {
      holeId: 501,
      gpsType: "Fairway",
      shapes: [largePoints(120, 22)],
    },
    {
      holeId: 501,
      gpsType: "Tee",
      shapes: [largePoints(120, 23)],
    },
    {
      holeId: 501,
      gpsType: "Green",
      shapes: [largePoints(120, 24)],
    },
  ];
  const payload = {
    publicId: "big-hole",
    holes: [{ holeId: 501, holeNumber: 18 }],
    gpsItems,
  };

  const result = holeGeometryToolResult(payload, {
    publicId: "big-hole",
    holeNumber: 18,
    cacheHit: false,
  });
  const text = result.content[0].text;
  assert.ok(
    Buffer.byteLength(text, "utf8") <= MAX_HOLE_GEOMETRY_BYTES,
    `expected <= ${MAX_HOLE_GEOMETRY_BYTES} bytes, got ${Buffer.byteLength(text, "utf8")}`,
  );
  const parsed = JSON.parse(text);
  assert.equal(parsed.truncated, true);
  assert.ok(parsed.omittedFeatureCount > 0);
  assert.equal(parsed.featureCount + parsed.omittedFeatureCount, gpsItems.length);
  assert.match(parsed.truncationNote, /gpsTypes/);
  // Highest-priority layers must appear first in the truncated output.
  assert.deepEqual(
    parsed.features.slice(0, 5).map((f: { gpsType: string }) => f.gpsType),
    ["Green", "Tee", "Fairway", "Bunker", "Water"],
  );
});

test("get_hole_geometry holeNumber: 1 on a multi-nine group returns disambiguation list without mixing polygons", () => {
  const payload = {
    publicId: "three-nines",
    name: "Three Nines Club",
    holes: [
      { holeId: 901, holeNumber: 1, holeName: "Lake 1" },
      { holeId: 911, holeNumber: 1, holeName: "Pines 1" },
      { holeId: 921, holeNumber: 1, holeName: "Oaks 1" },
      { holeId: 902, holeNumber: 2, holeName: "Lake 2" },
    ],
    layouts: [
      { layoutId: 1, layoutName: "Lake", holes: [{ holeId: 901 }, { holeId: 902 }] },
      { layoutId: 2, layoutName: "Pines", holes: [{ holeId: 911 }] },
      { layoutId: 3, layoutName: "Oaks", holes: [{ holeId: 921 }] },
    ],
    gpsItems: [
      { holeId: 901, gpsType: "Green", shapes: [[{ latitude: 1.1, longitude: 2.1 }]] },
      { holeId: 911, gpsType: "Green", shapes: [[{ latitude: 1.2, longitude: 2.2 }]] },
      { holeId: 921, gpsType: "Green", shapes: [[{ latitude: 1.3, longitude: 2.3 }]] },
      { holeId: 902, gpsType: "Green", shapes: [[{ latitude: 1.4, longitude: 2.4 }]] },
    ],
  };

  const ambiguous = JSON.parse(
    holeGeometryToolResult(payload, {
      publicId: "three-nines",
      holeNumber: 1,
      cacheHit: false,
    }).content[0].text,
  );
  assert.equal(ambiguous.ambiguous, true);
  assert.equal(ambiguous.holeNumber, 1);
  assert.equal(ambiguous.features, undefined);
  assert.equal(ambiguous.featureCount, undefined);
  assert.deepEqual(ambiguous.matchingHoles, [
    { holeId: 901, holeNumber: 1, holeName: "Lake 1", courseName: "Lake" },
    { holeId: 911, holeNumber: 1, holeName: "Pines 1", courseName: "Pines" },
    { holeId: 921, holeNumber: 1, holeName: "Oaks 1", courseName: "Oaks" },
  ]);
  assert.match(ambiguous.message, /Re-call get_hole_geometry with the exact holeId/);
  assert.doesNotMatch(JSON.stringify(ambiguous), /shapes/);

  // Single-match holeNumber still works.
  const single = JSON.parse(
    holeGeometryToolResult(payload, {
      publicId: "three-nines",
      holeNumber: 2,
      cacheHit: true,
    }).content[0].text,
  );
  assert.equal(single.ambiguous, undefined);
  assert.equal(single.hole.holeId, 902);
  assert.equal(single.featureCount, 1);

  // Exact holeId picks exactly one of the ambiguous holes.
  const exact = JSON.parse(
    holeGeometryToolResult(payload, {
      publicId: "three-nines",
      holeId: 911,
      cacheHit: true,
    }).content[0].text,
  );
  assert.equal(exact.featureCount, 1);
  assert.deepEqual(exact.features[0].shapes, [[{ latitude: 1.2, longitude: 2.2 }]]);

  // Without a holes metadata array, distinct item holeIds for the same holeNumber are still disambiguated.
  const noMeta = JSON.parse(
    holeGeometryToolResult(
      { publicId: "nm", gpsItems: payload.gpsItems.map((i, idx) => ({ ...i, holeNumber: idx < 3 ? 1 : 2 })) },
      { publicId: "nm", holeNumber: 1, cacheHit: false },
    ).content[0].text,
  );
  assert.equal(noMeta.ambiguous, true);
  assert.deepEqual(noMeta.matchingHoles.map((h: { holeId: number }) => h.holeId), [901, 911, 921]);
});
