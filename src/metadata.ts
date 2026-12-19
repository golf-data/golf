export const SERVER_VERSION = "1.0.10";
export const REGISTRY_SERVER_NAME = "io.github.golf-data/golf";
export const SERVER_TITLE = "Golf Course Data by Stracka";
export const SERVER_DESCRIPTION =
  "Maintained golf course data for AI agents. 34,000+ courses, updated daily.";
export const SERVER_WEBSITE_URL = "https://golfintelligence.com/";
export const SERVER_REPOSITORY = {
  url: "https://github.com/golf-data/golf",
  source: "github",
} as const;
export const SERVER_ICONS = [
  {
    src: "https://raw.githubusercontent.com/golf-data/golf/main/assets/logo.svg",
    mimeType: "image/svg+xml",
    sizes: ["any"],
  },
] as const;

export const READ_ONLY_LOOKUP_ANNOTATIONS = {
  readOnlyHint: true,
  openWorldHint: false,
  destructiveHint: false,
  idempotentHint: true,
} as const;

export const PAID_READ_ONLY_LOOKUP_ANNOTATIONS = {
  ...READ_ONLY_LOOKUP_ANNOTATIONS,
  // A repeated paid GI API invocation can consume credits again.
  idempotentHint: false,
} as const;

export const TOOL_METADATA = {
  search_course_groups: {
    name: "search_course_groups",
    title: "Search Golf Courses",
    description:
      "Free (0 credits). Search Golf Intelligence course groups before making a paid detail call. Results come from proprietary StrackaGolf mapped course data, maintained daily.",
    annotations: READ_ONLY_LOOKUP_ANNOTATIONS,
  },
  get_course_group_scorecard: {
    name: "get_course_group_scorecard",
    title: "Get Course Group Scorecard",
    description:
      "Paid (1 credit). Get multi-tee scorecard data for a course group. Search first, then explicitly confirm this charge.",
    annotations: PAID_READ_ONLY_LOOKUP_ANNOTATIONS,
  },
  get_course_group_gps: {
    name: "get_course_group_gps",
    title: "Get Course Group Mapping Data",
    description:
      "Paid (2 credits). Get mapped course geometry and GPS layers (tees, fairways, bunkers, penalty areas, hole outlines, and greens) for a course group. Search first, then explicitly confirm this charge.",
    annotations: PAID_READ_ONLY_LOOKUP_ANNOTATIONS,
  },
  get_hole_geometry: {
    name: "get_hole_geometry",
    title: "Get Hole Geometry",
    description:
      "Paid (2 credits on first fetch per course group; 0 additional credits for cached holes within 20 minutes). Get real polygon and point coordinates for a single hole from proprietary StrackaGolf mapped course data (tees, fairways, bunkers, penalty areas, hole outlines, and greens). Search first, then explicitly confirm this charge.",
    annotations: PAID_READ_ONLY_LOOKUP_ANNOTATIONS,
  },
  get_course_group_detail: {
    name: "get_course_group_detail",
    title: "Get Course Group Detail",
    description:
      "Paid (3 credits). Get detailed Golf Intelligence data for a course group. Search first, then explicitly confirm this charge.",
    annotations: PAID_READ_ONLY_LOOKUP_ANNOTATIONS,
  },
  get_green_slope_image: {
    name: "get_green_slope_image",
    title: "Get Green Slope Image",
    description:
      "Paid (5 credits). Get a Portrait or Square green slope image for a hole. Explicitly confirm this charge.",
    annotations: PAID_READ_ONLY_LOOKUP_ANNOTATIONS,
  },
} as const;

export const SERVER_CARD_TOOLS = Object.values(TOOL_METADATA).map((tool) => ({
  name: tool.name,
  title: tool.title,
  description: tool.description,
  annotations: { ...tool.annotations },
}));
