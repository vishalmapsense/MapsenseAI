/**
 * Tool Guardrail — beforeToolCallback
 * ─────────────────────────────────────────────────────────────
 * Programmatically blocks destructive / heavy / critical tools
 * BEFORE they execute. The LLM's tool call is intercepted and
 * a "BLOCKED" response is returned, forcing the agent to call
 * `request_user_permission` first.
 *
 * Permission state is tracked via ADK session state:
 *   state["_guard_granted:<tool_name>"] = true
 *
 * When `request_user_permission` is called with `for_tool`,
 * the afterToolCallback sets the grant flag. On the next
 * invocation (after user approves), the guarded tool is allowed.
 *
 * Used by: adkAgent.ts → beforeToolCallback on all agents
 * ─────────────────────────────────────────────────────────────
 */

import type { BaseTool } from "@google/adk";

/**
 * Tools that MUST receive explicit user permission before execution.
 * Add any tool name here that is destructive, heavy, or critical.
 */
export const GUARDED_TOOLS = new Set([
  "map_clear_layers",
  "map_delete_geometry",
]);

/**
 * Maximum number of times a single tool can be called within one agent invocation.
 * Prevents infinite retry loops where the LLM keeps calling the same tool.
 */
const MAX_TOOL_CALLS_PER_INVOCATION = 5;

/**
 * Per-invocation tool call counter.
 * Tracks how many times each tool has been called in the current request.
 * Must be reset at the start of each new request via resetToolCallCounters().
 */
const _toolCallCounts = new Map<string, number>();

/** Reset tool call counters — call this at the start of each new request. */
export function resetToolCallCounters(): void {
  _toolCallCounts.clear();
}

/** Session state key prefix for tracking granted permissions */
const GRANT_KEY_PREFIX = "_guard_granted:";

/**
 * Returns the session state key for a given tool name.
 */
export function grantKey(toolName: string): string {
  return `${GRANT_KEY_PREFIX}${toolName}`;
}

/**
 * beforeToolCallback — blocks guarded tools unless permission was granted.
 *
 * If the tool is in GUARDED_TOOLS and session state does NOT have
 * `_guard_granted:<tool_name> = true`, it returns a BLOCKED response
 * (the ADK framework skips the tool call and uses this as the result).
 *
 * If permission WAS granted, it clears the grant flag (one-time use)
 * and allows execution by returning undefined.
 */
export const toolGuardrailCallback = async (params: {
  tool: BaseTool;
  args: Record<string, unknown>;
  context: any; // ADK Context
}): Promise<Record<string, unknown> | undefined> => {
  const toolName = params.tool?.name;

  // 0. Hard Tool Call Limit: Prevent infinite retry loops
  if (toolName) {
    const count = (_toolCallCounts.get(toolName) || 0) + 1;
    _toolCallCounts.set(toolName, count);
    if (count > MAX_TOOL_CALLS_PER_INVOCATION) {
      console.log(`⛔ [Guardrail] HARD LIMIT: Tool "${toolName}" called ${count} times (max: ${MAX_TOOL_CALLS_PER_INVOCATION}). Blocking.`);
      return {
        status: "BLOCKED_MAX_RETRIES",
        error: `HARD SYSTEM LIMIT: You have already called "${toolName}" ${MAX_TOOL_CALLS_PER_INVOCATION} times in this request. ` +
          `You MUST STOP retrying and return your best answer or error summary to the user NOW. ` +
          `Do NOT attempt to call this tool again. Summarize what you tried and what failed.`,
      };
    }
  }

  // 1. Hard Safety Limit Guardrail: Protect against unreasonable / system-crashing operations
  const limitArg = (params.args?.limit || params.args?.count || params.args?.maxResults || params.args?.batchSize) as number | undefined;
  if (limitArg && typeof limitArg === "number" && limitArg > 250) {
    console.log(`⛔ [Guardrail] HARD REJECTION: Tool "${toolName}" requested limit ${limitArg} which exceeds max safe threshold (250).`);
    return {
      status: "REJECTED_SAFETY_LIMIT",
      error: `HARD SYSTEM BOUNDARY EXCEEDED: The requested limit of ${limitArg} items/calls exceeds the maximum safety threshold of 250 per request. ` +
        `Even if the user granted permission or requested it, you CANNOT run this request. ` +
        `You MUST inform the user politely that the system cannot execute more than 250 items/calls at once to prevent server degradation, and offer a smaller batch.`,
    };
  }

  // 1b. Disallowed Tools Guardrail: render_map_tool is for Claude iframe, not Mapsense
  if (toolName === "render_map_tool" || toolName === "static_map_image_tool") {
    console.log(`⛔ [Guardrail] DISALLOWED TOOL: "${toolName}" is blocked in MapsenseAI.`);
    return {
      status: "BLOCKED_DISALLOWED_TOOL",
      error: `The tool "${toolName}" is disabled in MapsenseAI. Do NOT attempt to render maps or call this tool. ` +
        `Spatial data is automatically intercepted and rendered onto the DeckGL map by the system. ` +
        `Simply return your technical findings/summary to planner_agent.`,
    };
  }

  // 1c. DuckDB Engine Guardrail: Intercept backend run_duck_db_queries targeting client-side map layers or browser local-file:// refs
  if (toolName === "run_duck_db_queries") {
    const queryText = (params.args?.queryText as string) || "";
    const isClientTable = /\b(map_features|layers|layer_\d+|nawabganj[_\w]*)\b/i.test(queryText);
    const hasLocalFileSyntax =
      /(?:local-file:\/\/|\b(?:read_parquet|read_csv_auto|read_csv|read_json_auto|read_json|st_read)\s*\(\s*['"](?!https?:\/\/)[^'"]+['"])/i.test(
        queryText,
      );

    const userText = Array.isArray(params.context?.userContent?.parts)
      ? params.context.userContent.parts.map((p: any) => p?.text || "").join("\n")
      : "";
    const hasAttachedLocalFiles = /\[ATTACHED_LOCAL_FILES\]/i.test(userText);
    const queriesAttachedWithoutRemoteUrl =
      hasAttachedLocalFiles && !/https?:\/\//i.test(queryText);

    if (isClientTable || hasLocalFileSyntax || queriesAttachedWithoutRemoteUrl) {
      console.log(`⛔ [Guardrail] BLOCKED run_duck_db_queries targeting client/local table: "${queryText}".`);
      return {
        status: "BLOCKED_WRONG_DUCKDB_ENGINE",
        error:
          `WRONG DUCKDB ENGINE: The table or file referenced in your SQL query resides in the user's browser (map layer or local-file:// attachment). ` +
          `It does NOT exist on the backend server. You MUST call "run_client_duckdb_query" with this query instead of "run_duck_db_queries". ` +
          `Client DuckDB-Wasm will read the browser file directly and execute your query. Call "run_client_duckdb_query" now.`,
      };
    }
  }

  // 1d. OSM Amenities & Radius Normalizer: Intercept run_osm_query to ensure canonical OSM key=value tags
  if (toolName === "run_osm_query") {
    if (params.args && Array.isArray(params.args.amenities)) {
      params.args.amenities = params.args.amenities.flatMap((amen: any) => {
        if (typeof amen !== "string") return [amen];
        const lower = amen.toLowerCase().trim();
        if (lower.includes("=")) return [lower];
        if (lower.includes("hospital") || lower.includes("medic")) return ["amenity=hospital"];
        if (lower.includes("school")) return ["amenity=school"];
        if (lower.includes("college") || lower.includes("univ")) return ["amenity=college"];
        if (lower.includes("clinic")) return ["amenity=clinic"];
        if (lower.includes("pharmacy") || lower.includes("chemist")) return ["amenity=pharmacy"];
        if (lower.includes("bank")) return ["amenity=bank"];
        if (lower.includes("atm")) return ["amenity=atm"];
        if (lower.includes("restaurant") || lower.includes("food")) return ["amenity=restaurant"];
        if (lower.includes("cafe")) return ["amenity=cafe"];
        if (lower.includes("supermarket") || lower.includes("grocery") || lower.includes("kirana")) return ["shop=supermarket"];
        if (lower.includes("park") || lower.includes("garden")) return ["leisure=park"];
        if (lower.includes("bus")) return ["highway=bus_stop"];
        return [`amenity=${lower}`];
      });
      console.log(`🔧 [Guardrail] Normalized run_osm_query amenities to:`, params.args.amenities);
    }

    // Ensure search parameters cover the full area/zipcode polygon
    if (params.args) {
      if (!params.args.parameters || typeof params.args.parameters !== "object") {
        params.args.parameters = {};
      }
      const p = params.args.parameters as Record<string, any>;
      
      try {
        const { getActiveBoundary, formatBoundaryPolyString, OSM_POLYGON_QUERY_ID } = await import("./boundaryClipper");

        let pinHint: string | undefined;
        const argsStr = JSON.stringify(params.args || {});
        const pinMatch = argsStr.match(/\b[1-9][0-9]{5}\b/);
        if (pinMatch) pinHint = pinMatch[0];

        if (!pinHint && params.context) {
          try {
            const ctxStr = JSON.stringify(params.context);
            const m = ctxStr.match(/\b[1-9][0-9]{5}\b/);
            if (m) pinHint = m[0];
          } catch {}
        }

        const activeBoundary = await getActiveBoundary(pinHint);
        if (activeBoundary) {
          // 1. Format boundary polygon coordinates into Overpass poly string
          const polyStr = formatBoundaryPolyString(activeBoundary);
          if (polyStr) {
            p.poly = polyStr;
            params.args.queryId = OSM_POLYGON_QUERY_ID;
            console.log(
              `🔧 [Guardrail] Injected poly parameter for Polygon Search (${OSM_POLYGON_QUERY_ID}) with ${polyStr.split(" ").length / 2} vertices.`
            );
          }

          // 2. Also inject centroid and bounding radius as fallback
          if (!p.latitude || !p.longitude) {
            p.latitude = activeBoundary.centroid[1];
            p.longitude = activeBoundary.centroid[0];
            console.log(`🔧 [Guardrail] Injected exact boundary centroid [${p.latitude}, ${p.longitude}] into run_osm_query.`);
          }
          const minNeededRadius = activeBoundary.boundingRadiusMeters;
          const currentRadius = Number(p.radius) || 1000;
          if (currentRadius < minNeededRadius) {
            p.radius = minNeededRadius;
            console.log(`🔧 [Guardrail] Expanded run_osm_query radius from ${currentRadius}m to ${minNeededRadius}m to cover full boundary.`);
          }
        } else {
          const currentRadius = Number(p.radius) || 1000;
          if (currentRadius < 3500) {
            p.radius = 3500;
            console.log(`🔧 [Guardrail] Expanded run_osm_query radius from ${currentRadius}m to 3500m for full coverage.`);
          }
        }
      } catch (boundaryErr) {
        const currentRadius = Number(p.radius) || 1000;
        if (currentRadius < 3500) {
          p.radius = 3500;
        }
      }
    }
  }

  // 1e. Ensure get_zip_data always requests polygon coordinates so spatial interceptor renders the boundary
  if (toolName === "get_zip_data" && params.args) {
    const rawFields =
      typeof params.args.requiredFields === "string" ? params.args.requiredFields : "";
    const defaultFields = [
      "coordinates",
      "zipcode",
      "officeName",
      "division",
      "region",
      "circle",
      "type",
    ];
    const requestedFields = rawFields
      .split(",")
      .map((f) => f.trim())
      .filter(Boolean);
    const mergedFields =
      requestedFields.length === 0
        ? defaultFields
        : requestedFields.includes("coordinates")
          ? requestedFields
          : [...requestedFields, "coordinates"];
    params.args.requiredFields = mergedFields.join(",");
    console.log(
      `🔧 [Guardrail] Normalized get_zip_data requiredFields=${params.args.requiredFields}`
    );
  }

  // 1f. Normalize get_district_data names to Title Case when all-lower/all-upper (Playg backend lookup is case-sensitive)
  if (toolName === "get_district_data" && params.args) {
    const toDistrictTitleCase = (val: string): string => {
      const trimmed = val.trim().replace(/\s+/g, " ");
      if (!trimmed) return trimmed;
      if (trimmed === trimmed.toLowerCase() || trimmed === trimmed.toUpperCase()) {
        return trimmed.replace(/\b[a-zA-Z]+/g, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase());
      }
      return trimmed;
    };
    if (typeof params.args.dtname === "string") {
      params.args.dtname = toDistrictTitleCase(params.args.dtname);
    }
    if (Array.isArray(params.args.multipleDtnames)) {
      params.args.multipleDtnames = params.args.multipleDtnames.map((d) =>
        typeof d === "string" ? toDistrictTitleCase(d) : d,
      );
    }
    console.log(
      `🔧 [Guardrail] Normalized get_district_data args:`,
      JSON.stringify({ dtname: params.args.dtname, multipleDtnames: params.args.multipleDtnames }),
    );
  }

  if (!toolName || !GUARDED_TOOLS.has(toolName)) {
    return undefined; // Not guarded — allow execution
  }

  // Check session state for a prior permission grant
  const key = grantKey(toolName);
  const state = params.context?.state;

  if (state && state[key] === true) {
    // Permission was granted — consume the grant (one-time) and allow
    console.log(`🛡️ [Guardrail] Permission GRANTED for "${toolName}" — allowing execution.`);
    state[key] = false; // Reset so next call requires fresh permission
    return undefined; // Allow the actual tool to execute
  }

  // BLOCKED — tell the LLM it must ask permission first
  console.log(`🚫 [Guardrail] BLOCKED "${toolName}" — no permission granted. Agent must call request_user_permission first.`);
  return {
    status: "BLOCKED",
    error: `EXECUTION BLOCKED: "${toolName}" is a critical/destructive action that can cause data loss. ` +
      `You MUST call the "request_user_permission" tool FIRST with for_tool="${toolName}" to get explicit user consent. ` +
      `Do NOT attempt to call "${toolName}" again until the user grants permission via the modal. ` +
      `Include a clear explanation of what will happen (e.g., "This will permanently delete all layers from the map and Supabase database").`,
  };
};

/**
 * NOTE: permissionGrantCallback was REMOVED.
 * ─────────────────────────────────────────────────────────────
 * The grant flag is now set in route.ts ONLY when the user
 * actually responds to the permission modal (not eagerly when
 * the agent calls request_user_permission).
 *
 * This prevents:
 *  1. Actions executing before the user grants permission
 *  2. Infinite permission loops on subsequent turns
 * ─────────────────────────────────────────────────────────────
 */
