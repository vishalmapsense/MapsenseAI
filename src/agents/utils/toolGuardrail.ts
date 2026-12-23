/**
 * Tool Guardrail — beforeToolCallback
 * ─────────────────────────────────────────────────────────────
 * Deterministically gates destructive / heavy / critical tools
 * BEFORE they execute using Google ADK's native Tool Confirmation
 * (`context.toolConfirmation` + `context.requestConfirmation()`).
 *
 * Flow:
 * 1. First call: `context.toolConfirmation` is undefined.
 *    Calls `context.requestConfirmation({ hint, payload })` and
 *    returns `{ status: "AWAITING_CONFIRMATION" }`. ADK yields an
 *    `adk_request_confirmation` event and pauses invocation.
 * 2. Resumption (after user responds via `adk_request_confirmation`):
 *    - `confirmed === true`: returns `undefined`, allowing ADK to execute the tool.
 *    - `confirmed === false`: returns `{ status: "CANCELLED_BY_USER" }`, skipping execution.
 *
 * Used by: adkAgent.ts → beforeToolCallback on all agents
 * ─────────────────────────────────────────────────────────────
 */

import type { BaseTool, Context } from "@google/adk";
import { getGuardedToolConfirmationMeta } from "@/lib/permissionUtils";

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
 * beforeToolCallback — gates guarded tools via Google ADK's native Tool Confirmation.
 *
 * - If `context.toolConfirmation` is absent, invokes `context.requestConfirmation(...)`
 *   so ADK emits `adk_request_confirmation` and pauses the invocation deterministically.
 * - If `context.toolConfirmation.confirmed === false`, cancels execution cleanly.
 * - If `context.toolConfirmation.confirmed === true`, returns `undefined` to execute the tool.
 */
export const toolGuardrailCallback = async (params: {
  tool: BaseTool;
  args: Record<string, unknown>;
  context: Context | Record<string, any>;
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

  const confirmation = (params.context as Context | undefined)?.toolConfirmation;
  const meta = getGuardedToolConfirmationMeta(toolName);

  if (!confirmation) {
    if (typeof (params.context as Context | undefined)?.requestConfirmation === "function") {
      (params.context as Context).requestConfirmation({
        hint: meta.message,
        payload: {
          toolName,
          title: meta.title,
          message: meta.message,
          confirmOption: meta.confirmOption,
          declineOption: meta.declineOption,
          options: meta.options,
          args: params.args || {},
        },
      });
    }
    console.log(
      `🛡️ [Guardrail] Requested ADK native confirmation for "${toolName}" — pausing invocation.`,
    );
    return {
      status: "AWAITING_CONFIRMATION",
      toolName,
      message: meta.message,
    };
  }

  if (!confirmation.confirmed) {
    console.log(
      `🚫 [Guardrail] User DECLINED confirmation for "${toolName}" — skipping execution.`,
    );
    return {
      status: "CANCELLED_BY_USER",
      toolName,
      cancelled: true,
      message:
        `The user declined permission to run "${toolName}". ` +
        `No map layers or geometry were modified. Do NOT retry "${toolName}". ` +
        `Acknowledge the cancellation politely and confirm everything was kept intact.`,
    };
  }

  console.log(
    `✅ [Guardrail] ADK confirmation APPROVED for "${toolName}" — allowing execution.`,
  );
  return undefined;
};
