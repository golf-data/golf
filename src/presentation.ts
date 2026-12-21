import { gunzipSync } from "node:zlib";

export const MAX_HOLE_GEOMETRY_BYTES = 65_536;
const MAX_DECOMPRESSED_GPS_BYTES = 16 * 1024 * 1024;
const HOLE_METADATA_COLUMNS = [
  "holeId",
  "holeNumber",
  "holeName",
  "holeType",
  "teeGPSCoordinate",
  "approachGPSCoordinate",
  "greenGPSCoordinate",
];
const COORDINATE_KEYS = new Set([
  "latitude",
  "longitude",
  "lat",
  "lng",
  "lon",
  "x",
  "y",
  "z",
  "altitude",
  "elevation",
]);

type RecordValue = Record<string, unknown>;
function record(value: unknown): value is RecordValue {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
function pick(value: RecordValue, keys: string[]) {
  return Object.fromEntries(keys.filter(k => value[k] !== undefined).map(k => [k, value[k]]));
}

function decodeGpsItems(value: RecordValue): { items?: unknown[]; failed?: boolean } {
  let geometry: unknown = value.gpsItems;
  if (typeof value.data === "string" && value.data) {
    try {
      const parsed: unknown = JSON.parse(
        gunzipSync(Buffer.from(value.data, "base64"), {
          maxOutputLength: MAX_DECOMPRESSED_GPS_BYTES,
        }).toString("utf8"),
      );
      if (Array.isArray(parsed)) {
        geometry = parsed;
      } else if (record(parsed) && Array.isArray(parsed.gpsItems)) {
        geometry = parsed.gpsItems;
      } else {
        geometry = parsed;
      }
    } catch {
      return { failed: true };
    }
  }
  return Array.isArray(geometry) ? { items: geometry } : {};
}

function roundCoord(value: number): number {
  if (!Number.isFinite(value)) return value;
  return Math.round(value * 1e6) / 1e6;
}

export function roundCoordinates(value: unknown, insideArray = false): unknown {
  if (typeof value === "number") {
    return insideArray ? roundCoord(value) : value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => roundCoordinates(item, true));
  }
  if (record(value)) {
    const out: RecordValue = {};
    for (const [key, entry] of Object.entries(value)) {
      if (typeof entry === "number" && COORDINATE_KEYS.has(key.toLowerCase())) {
        out[key] = roundCoord(entry);
      } else {
        out[key] = roundCoordinates(entry, false);
      }
    }
    return out;
  }
  return value;
}

function matchesNumericId(candidate: unknown, target: number): boolean {
  if (typeof candidate === "number") return candidate === target;
  if (typeof candidate === "string") {
    const trimmed = candidate.trim();
    return trimmed !== "" && Number(trimmed) === target;
  }
  return false;
}

function normalizeIdKey(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) return undefined;
    const asNumber = Number(trimmed);
    return Number.isFinite(asNumber) ? String(asNumber) : trimmed;
  }
  return undefined;
}

function featurePriority(item: RecordValue): number {
  const type = String(item.gpsType ?? "").toLowerCase();
  if (type.includes("green")) return 0;
  if (type.includes("tee")) return 1;
  if (type.includes("fairway")) return 2;
  if (type.includes("bunker") || type.includes("sand")) return 3;
  if (type.includes("water") || type.includes("penalty") || type.includes("hazard")) {
    return 4;
  }
  return 5;
}

function formatHoleMetadata(hole: RecordValue): RecordValue {
  const picked = pick(hole, HOLE_METADATA_COLUMNS);
  return roundCoordinates(picked) as RecordValue;
}

export type HoleGeometryOptions = {
  publicId: string;
  holeNumber?: number;
  holeId?: number;
  gpsTypes?: string[];
  cacheHit: boolean;
  maxBytes?: number;
};

export type HoleGeometryResult = {
  publicId: string;
  courseGroupName?: string;
  hole: RecordValue;
  matchedHoles?: RecordValue[];
  cacheHit: boolean;
  featureCount: number;
  countsByType: Record<string, number>;
  features: RecordValue[];
  truncated?: boolean;
  omittedFeatureCount?: number;
  truncationNote?: string;
};

const HOLE_NAME_KEYS = ["courseName", "layoutName", "nineName"];

/** Best-effort course/nine name for a hole, from the hole record, layouts, or courses. */
function courseNameForHole(
  payload: RecordValue,
  hole: RecordValue | undefined,
  holeIdKey: string | undefined,
): string | undefined {
  if (hole) {
    for (const key of HOLE_NAME_KEYS) {
      const v = hole[key];
      if (typeof v === "string" && v.trim()) return v;
    }
  }
  if (holeIdKey === undefined) return undefined;
  if (Array.isArray(payload.layouts)) {
    for (const layout of payload.layouts.filter(record)) {
      const ids = Array.isArray(layout.holes)
        ? layout.holes.filter(record).map((h) => normalizeIdKey(h.holeId))
        : [];
      if (
        ids.includes(holeIdKey) &&
        typeof layout.layoutName === "string" &&
        layout.layoutName.trim()
      ) {
        return layout.layoutName;
      }
    }
  }
  if (Array.isArray(payload.courses)) {
    for (const course of payload.courses.filter(record)) {
      const tees = Array.isArray(course.tees) ? course.tees.filter(record) : [];
      const hasHole = tees.some(
        (tee) =>
          Array.isArray(tee.holes) &&
          tee.holes
            .filter(record)
            .some((h) => normalizeIdKey(h.holeId) === holeIdKey),
      );
      const courseHoleIds = Array.isArray(course.holes)
        ? course.holes.filter(record).map((h) => normalizeIdKey(h.holeId))
        : [];
      if (
        (hasHole || courseHoleIds.includes(holeIdKey)) &&
        typeof course.name === "string" &&
        course.name.trim()
      ) {
        return course.name;
      }
    }
  }
  return undefined;
}

export type HoleGeometryAmbiguityResult = {
  publicId: string;
  courseGroupName?: string;
  ambiguous: true;
  holeNumber: number;
  cacheHit: boolean;
  message: string;
  matchingHoles: RecordValue[];
};

export function holeGeometryToolResult(
  value: unknown,
  options: HoleGeometryOptions,
) {
  if (options.holeNumber === undefined && options.holeId === undefined) {
    throw new Error(
      "Provide either holeNumber or holeId to select a hole for get_hole_geometry.",
    );
  }

  const payload = record(value) ? value : {};
  const decoded = decodeGpsItems(payload);
  if (decoded.failed) {
    throw new Error(
      "Compressed course GPS geometry could not be decoded for get_hole_geometry.",
    );
  }
  const allItems = (decoded.items ?? []).filter(record);

  const holeRecords = Array.isArray(payload.holes)
    ? payload.holes.filter(record)
    : [];
  const matchedRawHoles =
    options.holeId !== undefined
      ? holeRecords.filter((h) => matchesNumericId(h.holeId, options.holeId!))
      : holeRecords.filter((h) =>
          matchesNumericId(h.holeNumber, options.holeNumber!),
        );

  const courseGroupNameOf = (): string | undefined =>
    typeof payload.name === "string" && payload.name
      ? payload.name
      : typeof payload.courseGroupName === "string" && payload.courseGroupName
        ? payload.courseGroupName
        : undefined;

  // holeNumber lookups on multi-nine / multi-course groups can match several holes.
  // Never merge their features: return the matching holeIds and ask for an exact holeId.
  if (options.holeId === undefined && options.holeNumber !== undefined) {
    type Candidate = { key: string; hole?: RecordValue; holeNumber?: unknown };
    const candidates = new Map<string, Candidate>();
    for (const hole of matchedRawHoles) {
      const key = normalizeIdKey(hole.holeId);
      if (key !== undefined && !candidates.has(key)) {
        candidates.set(key, { key, hole, holeNumber: hole.holeNumber });
      }
    }
    if (matchedRawHoles.length === 0) {
      for (const item of allItems) {
        if (!matchesNumericId(item.holeNumber, options.holeNumber)) continue;
        const key = normalizeIdKey(item.holeId);
        if (key !== undefined && !candidates.has(key)) {
          candidates.set(key, { key, holeNumber: item.holeNumber });
        }
      }
    }
    // Several hole records share this holeNumber but cannot be told apart by holeId:
    // still refuse to merge their features.
    const ambiguousWithoutIds =
      matchedRawHoles.length > 1 && candidates.size <= 1;
    if (candidates.size > 1 || ambiguousWithoutIds) {
      const candidateList: Candidate[] = ambiguousWithoutIds
        ? matchedRawHoles.map((hole, idx) => ({
            key: normalizeIdKey(hole.holeId) ?? `unknown-${idx}`,
            hole,
            holeNumber: hole.holeNumber,
          }))
        : [...candidates.values()];
      const matchingHoles = candidateList.map((c) => {
        const rawId = c.hole?.holeId;
        const entry: RecordValue = {
          holeId:
            typeof rawId === "number" || typeof rawId === "string"
              ? rawId
              : Number.isFinite(Number(c.key))
                ? Number(c.key)
                : c.key,
          holeNumber:
            typeof c.holeNumber === "number" || typeof c.holeNumber === "string"
              ? typeof c.holeNumber === "string" &&
                Number.isFinite(Number(c.holeNumber))
                ? Number(c.holeNumber)
                : c.holeNumber
              : options.holeNumber,
        };
        if (c.hole && typeof c.hole.holeName === "string" && c.hole.holeName) {
          entry.holeName = c.hole.holeName;
        }
        const courseName = courseNameForHole(payload, c.hole, c.key);
        if (courseName) entry.courseName = courseName;
        return entry;
      });
      const courseGroupName = courseGroupNameOf();
      const ambiguity: HoleGeometryAmbiguityResult = {
        publicId:
          typeof payload.publicId === "string" && payload.publicId
            ? payload.publicId
            : options.publicId,
        ...(courseGroupName ? { courseGroupName } : {}),
        ambiguous: true,
        holeNumber: options.holeNumber,
        cacheHit: options.cacheHit,
        message: `holeNumber ${options.holeNumber} matches ${matchingHoles.length} holes in this course group. No geometry is returned to avoid mixing holes. Re-call get_hole_geometry with the exact holeId from matchingHoles.`,
        matchingHoles,
      };
      return {
        content: [
          { type: "text" as const, text: JSON.stringify(ambiguity) },
        ],
      };
    }
  }

  const resolvedHoleIdKeys = new Set<string>();
  for (const hole of matchedRawHoles) {
    const key = normalizeIdKey(hole.holeId);
    if (key !== undefined) resolvedHoleIdKeys.add(key);
  }
  if (options.holeId !== undefined) {
    resolvedHoleIdKeys.add(String(options.holeId));
  }

  let filtered = allItems.filter((item) => {
    if (resolvedHoleIdKeys.size > 0) {
      const itemHoleId = normalizeIdKey(item.holeId);
      return itemHoleId !== undefined && resolvedHoleIdKeys.has(itemHoleId);
    }
    if (options.holeId !== undefined) {
      return matchesNumericId(item.holeId, options.holeId);
    }
    if (options.holeNumber !== undefined) {
      return matchesNumericId(item.holeNumber, options.holeNumber);
    }
    return false;
  });

  if (options.gpsTypes && options.gpsTypes.length > 0) {
    const allowedTypes = new Set(
      options.gpsTypes.map((type) => type.trim().toLowerCase()).filter(Boolean),
    );
    if (allowedTypes.size > 0) {
      filtered = filtered.filter((item) =>
        allowedTypes.has(String(item.gpsType ?? "").toLowerCase()),
      );
    }
  }

  const roundedFeatures = filtered.map(
    (item) => roundCoordinates(item) as RecordValue,
  );

  const countsByType: Record<string, number> = {};
  for (const item of roundedFeatures) {
    const type = String(item.gpsType ?? "Unknown");
    countsByType[type] = (countsByType[type] ?? 0) + 1;
  }

  const formattedHoles = matchedRawHoles.map(formatHoleMetadata);
  const fallbackHole: RecordValue = {
    ...(options.holeId !== undefined ? { holeId: options.holeId } : {}),
    ...(options.holeNumber !== undefined
      ? { holeNumber: options.holeNumber }
      : {}),
  };
  const courseGroupName = courseGroupNameOf();

  const baseResult: HoleGeometryResult = {
    publicId:
      typeof payload.publicId === "string" && payload.publicId
        ? payload.publicId
        : options.publicId,
    ...(courseGroupName ? { courseGroupName } : {}),
    hole: formattedHoles[0] ?? fallbackHole,
    ...(formattedHoles.length > 1 ? { matchedHoles: formattedHoles } : {}),
    cacheHit: options.cacheHit,
    featureCount: roundedFeatures.length,
    countsByType,
    features: roundedFeatures,
  };

  const maxBytes = options.maxBytes ?? MAX_HOLE_GEOMETRY_BYTES;
  let text = JSON.stringify(baseResult);
  if (Buffer.byteLength(text, "utf8") <= maxBytes) {
    return {
      content: [{ type: "text" as const, text }],
    };
  }

  const prioritized = [...roundedFeatures].sort(
    (a, b) => featurePriority(a) - featurePriority(b),
  );
  const truncationNote =
    'Output exceeded the 64 KB size cap; some features were omitted. Narrow the request using the gpsTypes filter (e.g. ["Green", "Fairway", "Bunker"]) to retrieve specific layers.';

  const included: RecordValue[] = [];
  for (let i = 0; i < prioritized.length; i += 1) {
    const candidateFeatures = [...included, prioritized[i]];
    const candidate: HoleGeometryResult = {
      ...baseResult,
      featureCount: candidateFeatures.length,
      features: candidateFeatures,
      truncated: true,
      omittedFeatureCount: prioritized.length - candidateFeatures.length,
      truncationNote,
    };
    const candidateText = JSON.stringify(candidate);
    if (Buffer.byteLength(candidateText, "utf8") <= maxBytes) {
      included.push(prioritized[i]);
      text = candidateText;
    }
  }

  if (included.length === 0) {
    const emptyTruncated: HoleGeometryResult = {
      ...baseResult,
      featureCount: 0,
      features: [],
      truncated: true,
      omittedFeatureCount: prioritized.length,
      truncationNote,
    };
    text = JSON.stringify(emptyTruncated);
  }

  return {
    content: [{ type: "text" as const, text }],
  };
}

/** Keep large source payloads available to clients without flooding model context. */
export function coursePresentation(value: unknown): unknown {
  if (!record(value) || typeof value.publicId !== "string") return value;
  const summary = pick(value, ["publicId", "name", "updatedOn", "courseGroupId", "facility", "courseArchitect", "yearOpened", "guestPolicyTypeId", "courseEnvironmentTypeId", "isElevationData", "tileSets", "courseGroupDataStats", "isActive"]);
  if (Array.isArray(value.holes)) {
    summary.holes = value.holes.filter(record).map(h => pick(h, HOLE_METADATA_COLUMNS));
  }
  if (Array.isArray(value.courses)) {
    summary.courses = value.courses.filter(record).map(course => ({
      ...pick(course, ["courseId", "name", "courseHoleType", "courseStatusType"]),
      tees: Array.isArray(course.tees) ? course.tees.filter(record).map(tee => ({
        ...pick(tee, ["teeId", "teeName", "courseTeeType", "teeType", "isTeeActive", "par", "yardage", "slope", "rating"]),
        holes: Array.isArray(tee.holes) ? tee.holes.filter(record).map(h => pick(h, ["holeId", "holeNumber", "par", "yardage", "allocation"])) : [],
      })) : [],
    }));
  }
  if (Array.isArray(value.layouts)) {
    summary.layouts = value.layouts.filter(record).map(layout => ({
      ...pick(layout, ["layoutId", "layoutName", "layoutType"]),
      holeIds: Array.isArray(layout.holes) ? layout.holes.filter(record).map(h => h.holeId) : [],
    }));
  }
  const decoded = decodeGpsItems(value);
  if (decoded.failed) {
    summary.geometryNote = "Compressed geometry could not be summarized; original payload is retained in result metadata.";
  }
  if (decoded.items) {
    const counts: Record<string, number> = {};
    const holeIds = new Set<unknown>();
    for (const item of decoded.items.filter(record)) {
      const type = String(item.gpsType ?? "Unknown");
      counts[type] = (counts[type] ?? 0) + 1;
      if (item.holeId !== undefined) holeIds.add(item.holeId);
    }
    summary.geometry = { recordCount: decoded.items.length, holeCount: holeIds.size, countsByType: counts, note: "Geometry summary only. Full shapes remain in the original payload in result metadata; do not infer shape coordinates from counts." };
  }
  summary.presentationNote = "Compact course data for model context. All returned tee score rows are included; allocation is the source handicap field. Original API payload, including detailed geometry and auxiliary fields, is retained in _meta.golfRawResult for clients.";
  return summary;
}

export function toolResult(value: unknown) {
  const presented = coursePresentation(value);
  return {
    content: [{ type: "text" as const, text: typeof presented === "string" ? presented : JSON.stringify(presented) }],
    ...(presented === value ? {} : { _meta: { golfRawResult: value } }),
  };
}
