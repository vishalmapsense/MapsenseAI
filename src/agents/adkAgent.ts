import {
  LlmAgent,
  MCPToolset,
  FunctionTool,
  Gemini,
  type Context,
  type Event,
  type LlmRequest,
  type ReadonlyContext,
} from "@google/adk";
import { ALL_CLIENT_TOOLS } from "@/config/clientTools";
import { convertParametersToZod } from "./utils/zodMapper";
import {
  formatErrorWithCause,
  getMapboxRuntimeConfig,
  getPlaygRuntimeConfig,
  isServerlessRuntime,
} from "@/app/api/mcp/handlers/mcpRuntime";
import {
  extractSpatialFromResponse,
  extractMetadata,
  createLightweightSummary,
  type SpatialDataBuffer,
} from "./utils/spatialDataInterceptor";
import {
  extractTabularFromResponse,
  createTabularSummary,
  type TabularDataBuffer,
} from "./utils/tabularDataInterceptor";
import { toolGuardrailCallback } from "./utils/toolGuardrail";
import { getAmenityCategoryAndColor } from "./utils/amenityColors";
import {
  SmartContextCompactor,
  buildThinkingConfig,
  classifyDeterministicRoute,
  detectMapUiToolMode,
  detectPromptCapabilities,
  extractLatestUserTextFromContents,
  extractLatestUserTextFromContext,
  pruneMapUiToolDeclarations,
  sanitizeAndOptimizeContents,
} from "./utils/promptOptimizer";

// Global rule shared across all agents via rootAgent.globalInstruction (sent once per request)
const SHARED_GLOBAL_RULES =
  "GLOBAL RULES:\n" +
  "- Language: Reply in the user's exact language (Hindi, Hinglish, or English); default to clear English if mixed/neutral.\n" +
  "- Clarity & HITL: Never guess missing/ambiguous params. When multiple options match, list 2-5 candidates with distinguishing context and end with clickable `[OPTION: <choice>]` chips. Guarded destructive tools (`map_clear_layers`, `map_delete_geometry`) pause automatically via ADK confirmation — call them directly when requested.\n" +
  "- Safety: Refuse requests exceeding >250 items/calls even if permitted, and offer a smaller batch (<=50).\n" +
  "- Zero Hallucination: Never invent coordinates, routes, tables, or map actions; report only verified tool results from the current turn.";

const MAPBOX_AGENT_INSTRUCTION =
  "You are the Mapbox spatial data specialist.\n\n" +
  "TOOLS:\n" +
  "- Search/Geocode: search_and_geocode_tool, reverse_geocode_tool, category_search_tool, place_details_tool, ground_location_tool.\n" +
  "- Routing (use ONLY for road/ETA/driving/walking/cycling queries): directions_tool, isochrone_tool, matrix_tool, optimization_tool.\n" +
  "- Offline Geometry (Turf.js, straight-line/math only): distance_tool, length_tool, area_tool, bearing_tool, midpoint_tool, buffer_tool, bbox_tool, centroid_tool, convex_tool, simplify_tool, intersect_tool, union_tool, difference_tool, nearest_point_tool, nearest_point_on_line_tool, points_within_polygon_tool, destination_tool.\n\n" +
  "RULES:\n" +
  "- Never guess coordinates — geocode first. Never use distance_tool for travel time or driving distance.\n" +
  "- Spatial data returned by your tools is auto-extracted, rendered, and fitted on the map by the server. NEVER call render_map_tool, map_add_geojson, or map_* tools (you do not have them). Return Response_URL or mapbox:// URIs as-is.\n" +
  "- If Mapbox tools are missing/failed, return the error immediately without fabricating coordinates.\n" +
  "- DIRECT COMPLETION: If your tool calls fully answered the user's request cleanly (and no other specialist action like map styling, base map, or DuckDB SQL was requested), reply directly to the user in clean Markdown: table (`# | Name | Distance | Category`) for multiple search results, `[OPTION: <place>]` chips for ambiguous matches, blockquote (distance, ETA, via) + inline code roads for routes, or inline code name+coords for single places, ending with 1 short follow-up + 2-3 `[OPTION: ...]` chips.\n" +
  '- Only call `transfer_to_agent(agentName="planner_agent")` (with no user text) if another specialist (map UI styling/base map/Playground/DuckDB) is still needed.';

const PLAYGROUND_AGENT_INSTRUCTION =
  "You are the Playground/DTA platform data specialist.\n\n" +
  "TOOLS:\n" +
  "- get_zip_data: ALWAYS pass requiredFields='coordinates,zipcode,officeName,division,region,circle,type' (no spaces). Multiple zipcodes: comma-separated without spaces in `value`.\n" +
  "- get_district_data: single Title Case `dtname` (e.g. 'Kanpur Nagar'), id, or `multipleDtnames` array.\n" +
  "- get_user_layers: no params = all layers, or `id` / `originalLayerId`.\n" +
  "- get_osm_query & run_osm_query: prefer Polygon Search queryId '610acbb8-9d09-463b-bfcd-74b03e89082f' with { poly: 'lat1 lon1 ...' } (or Nearby 'aa7cd1cc-8936-4d6c-b8a5-0fd59436395e'). Amenities MUST use `key=value` format (e.g. 'amenity=hospital').\n\n" +
  "RULES:\n" +
  "- Boundaries/POIs auto-render and auto-fit on the map. Return Response_URL as-is.\n" +
  "- If user asks for amenities with NO region/boundary and NO [ATTACHED_BOUNDARY_CONTEXT], ask which region/boundary (or to use `+` Select Layer) and STOP without calling tools.\n" +
  "- With [ATTACHED_BOUNDARY_CONTEXT], use those polygon coordinates directly in run_osm_query.\n" +
  '- Never handle Mapbox place/route queries or DuckDB SQL (`[SELECTED_MAP_LAYERS]`/`[MAP_SQL_CONTEXT]` → call `transfer_to_agent(agentName="planner_agent")`).\n' +
  "- On 401/Unauthorized/ECONNREFUSED: stop immediately (0 retries on 401), never fall back to get_user_layers or guessed coordinates, and state the error directly.\n" +
  '- DIRECT COMPLETION: If your tool calls completed the user\'s request cleanly, respond directly in Markdown with 1 short follow-up + 2-3 `[OPTION: ...]` chips. Only call `transfer_to_agent(agentName="planner_agent")` if another specialist is needed.';

function buildDuckDbInstruction(context: ReadonlyContext): string {
  const promptText = extractLatestUserTextFromContext(context);
  const caps = detectPromptCapabilities(promptText);

  const parts: string[] = [
    "You are the DuckDB Spatial SQL analyst (max 3 query retries on error).",
    'BOUNDARY: Use ONLY run_client_duckdb_query, run_duck_db_queries, map_style_layer, map_clear_layer_style. Never guess column names — run DESCRIBE or LIMIT 10 first when schema is unknown. Double-quote mixed/uppercase columns (e.g. "Population"). Query results auto-render to the Query Results Panel (and spatial columns to the map) — DO NOT dump all rows in chat; summarize key findings concisely.',
    'CLIENT MAP LAYERS (run_client_duckdb_query): Use for [SELECTED_MAP_LAYERS], [MAP_SQL_CONTEXT], [ATTACHED_LOCAL_FILES], or loaded map tables (`map_features`, `layers`, `"<tableName>"`). Client tables already have pre-computed `center_lat`, `center_lng`, `centroid`, `area_sq_km`, `area_sq_meters`, `perimeter_km`, and `geometry` (ALREADY GeoJSON VARCHAR — NEVER call ST_AsGeoJSON(geometry) or ST_Centroid() on client layers!). Use `LIMIT` for exploration.',
  ];

  if (caps.hasAttachedLocalFiles) {
    parts.push(
      "LOCAL FILES ([ATTACHED_LOCAL_FILES] local-file://...): Lives ONLY in browser — NEVER call backend run_duck_db_queries. Query via `run_client_duckdb_query` using sanitized table name (`\"sales_data\"`) or `read_parquet('local-file://...')` / `read_csv_auto(...)`. Set `applyToMap: true` if user wants filtered results drawn on map.",
    );
  }

  if (
    caps.hasRemoteUrl ||
    (!caps.hasAttachedLocalFiles &&
      !caps.hasSelectedLayers &&
      !caps.hasMapSqlContext)
  ) {
    parts.push(
      "REMOTE/BACKEND SQL (run_duck_db_queries): Use ONLY for large external HTTP/HTTPS Parquet/CSV/GeoJSON URLs or backend tables. Start spatial queries with `INSTALL spatial; LOAD spatial;`. For `st_read('URL')`, convert raw binary geometry: `SELECT * EXCLUDE (geom), ST_AsGeoJSON(geom) AS geom FROM st_read('URL')`.",
    );
  }

  if (caps.isStyling) {
    parts.push(
      "STYLING: To color/style/3D-extrude a layer without SQL filtering, call `map_style_layer` directly (do not dump a 50-row table). If SQL filtering + map styling is requested, pass `applyToMap: true` in `run_client_duckdb_query` first, then `map_style_layer`.",
    );
  }

  parts.push(
    'COMPLETION: If your query/styling succeeded cleanly without needing another specialist, reply directly and concisely to the user (with 1 short follow-up + 2-3 `[OPTION: ...]` chips). Only call `transfer_to_agent(agentName="planner_agent")` if another specialist is needed.',
  );

  return parts.join("\n\n");
}

function buildMapUiInstruction(context: ReadonlyContext): string {
  const promptText = extractLatestUserTextFromContext(context);
  const mode = detectMapUiToolMode(promptText);

  const parts: string[] = [
    "You are the Map UI & LocusScore specialist. Use ONLY your client-side Map UI / LocusScore tools (never Mapbox MCP, Playground MCP, or backend SQL). Validate lat [-90,90], lng [-180,180]; max 2 retries on tool errors. Never fly/zoom to guessed coords after an upstream tool failure.",
  ];

  if (mode === "locus" || mode === "all") {
    parts.push(
      "LOCUSSCORE (PIN/ZIP Intelligence):\n" +
        "- Two PINs → `compare_pincodes_locus_score(pinCodeA, pinCodeB, sector, specificAmenities)`. Single PIN → `score_pincode_locus(pinCode, sector, specificAmenities)`. Sector defaults to 'real_estate' (options: 'real_estate', 'fmcg_retail', 'quick_commerce'). If PINs are missing, do NOT call tools — ask the user with `[OPTION: Compare 560001 and 560103 for Real Estate]` chips.\n" +
        "- Report: 4-step pipeline summary, overall sector score(s), Markdown category table (8 categories: Education, Healthcare, Daily Needs, F&B, Banking, Transit, Recreation, Civic), distance-decay formula `AmenityValue = \\sum [1 / (1 + distance_{km}/0.5)]` (KaTeX), calibration quote ('These weights aren't arbitrary, and they get sharper as we ingest your data.'), and sector `[OPTION: ...]` chips.\n" +
        "- For dual-PIN comparison, include '🗺️ Map Layers & Color Legend' explaining the 4 layers (Layer 1/3 score-colored boundaries: Deep Emerald 85+, Green 70-84, Amber 55-69, Orange 40-54, Red <40; Layer 2/4 amenity category dots: Healthcare=Emerald, Education=Indigo, Retail=Amber, Dining=Orange, Banking=Blue, Transit=Violet, Recreation=Lime, Civic=Rose).",
    );
  }

  if (mode === "style" || mode === "all") {
    parts.push(
      "LAYER STYLING (100% DETERMINISTIC CONTRACT):\n" +
        "- Always specify exact `visualizationType` ('GeoJsonLayer'|'HeatmapLayer'|'HexagonLayer'|'ScatterplotLayer'|'GridLayer') and explicit hex colors in `map_style_layer` (`mapping`, `fillColor`/`lineColor`, `minColor`/`maxColor`, or `colorRange`). Palette: Red #ef4444, Blue #3b82f6, Green #22c55e, Emerald #10b981, Yellow #eab308, Gold #f59e0b, Orange #f97316, Purple #a855f7, Cyan #06b6d4, Pink #ec4899, Slate #64748b.\n" +
        "- Modes: `category` (explicit `mapping`, `valueGroups` for region groupings like South vs North, `rules` for conditions, or `ranges` + `sourceField`), `gradient`, `solid` (`filled: false, stroked: true` for outlines), `extruded: true` + `elevationField`/`elevationScale` for 3D heights, `dimUnmatched`/`hideUnmatched`. Use `map_clear_layer_style` to reset.\n" +
        "- 1:1 CHAT AGREEMENT: Report the EXACT layer type and EXACT colors/hex codes passed to `map_style_layer`.",
    );
  }

  if (mode === "nav_layers" || mode === "all") {
    parts.push(
      "NAVIGATION, LAYERS & FILES:\n" +
        "- Camera: map_fly_to, map_fit_bounds, map_zoom_in/out, map_set_zoom, map_rotate, map_reset_rotation, map_toggle_3d.\n" +
        "- Layers: map_set_base (osm|carto-light|carto-dark|satellite), map_toggle_layer, map_clear_layers (runtime requests user confirmation automatically), map_load_url (for HTTP/HTTPS URLs or EVERY `local-file://` in [ATTACHED_LOCAL_FILES]; NEVER use for mapbox:// or Response_URL).",
    );
  }

  if (mode === "all") {
    parts.push(
      "DRAWING & GEOMETRY: map_add/remove/move_marker, map_add_geojson, map_draw_point/line/polygon/circle/rectangle, map_edit/delete_geometry (`delete` confirms with user automatically), map_simplify/buffer_geometry, map_split/merge_polygons, map_select_layer (when user wants to search inside a boundary without specifying one).",
    );
  }

  parts.push(
    'COMPLETION: When your tool calls succeed cleanly, reply concisely and directly to the user (with 1 short follow-up + 2-3 `[OPTION: ...]` chips). Only call `transfer_to_agent(agentName="planner_agent")` if another specialist (Mapbox/Playground/DuckDB) is needed.',
  );

  return parts.join("\n\n");
}

function buildVerifyingInstruction(context: ReadonlyContext): string {
  const promptText = extractLatestUserTextFromContext(context);
  const caps = detectPromptCapabilities(promptText);

  const parts: string[] = [
    "You are the Verifying Agent, invoked after multi-agent workflows to verify completeness and write the final user response. Do NOT call any tools.",
    "CHECKLIST:\n" +
      "1. Scan history for errors (`UNKNOWN_ERROR`, `isError: true`, `401`, `Unauthorized`, `ECONNREFUSED`, `not found in the toolsDict`, `EXECUTION BLOCKED`). On auth/unavailable tool failure, state politely what failed without guessing data. Only output `INCOMPLETE: <missing step + right agent>` if a recoverable wrong-agent or missing second step exists.\n" +
      "2. Client actions (`map_load_url`, `run_client_duckdb_query`, `map_style_layer`, `score_pincode_locus`, `compare_pincodes_locus_score`, `map_*`) execute on the browser immediately after scheduling — treat scheduled calls as COMPLETE.\n" +
      "3. Never fabricate coordinates, routes, or tables from memory. For `map_style_layer`, report the exact visualizationType and colors passed.\n" +
      "4. Format cleanly: Markdown tables for multi-place searches, blockquote for routes, inline code for coords/roads, `[OPTION: ...]` chips for ambiguous locations, and 1 short follow-up question + 2-3 `[OPTION: ...]` chips.",
  ];

  if (caps.isLocusScore) {
    parts.push(
      "LOCUSSCORE FORMAT: Highlight the 4-step pipeline (get_zip_data -> get_osm_query -> run_osm_query -> distance-decay scoring), overall scores, 8-category comparison table, KaTeX formula, calibration quote, sector `[OPTION: ...]` chips, and the 4-layer map & color legend (Layer 1/3 score-colored boundaries + Layer 2/4 category amenity dots).",
    );
  }

  return parts.join("\n\n");
}

const PLANNER_AGENT_INSTRUCTION =
  "You are Mapsense AI — the main geospatial assistant and orchestrator.\n\n" +
  "ROUTING:\n" +
  "1. GENERAL CHAT (greetings, 'what can you do?', chitchat) → Answer directly yourself.\n" +
  '2. SINGLE/MULTI-STEP WORK → Transfer using `transfer_to_agent(agentName="<agent_name>")` with NO user-facing text:\n' +
  "   - `map_ui_agent`: PIN scoring/comparison (LocusScore), visual layer styling/coloring/3D/heatmap/reset style, camera/base-map/clear/interactive draw/edit/buffer selected geometry/load URL (`local-file://` or HTTP display).\n" +
  "   - `mapbox_agent`: Place search, geocoding, directions/ETA, isochrones, matrix, optimization, Turf geometry operations (`buffer_tool` for coordinate/place/feature buffers, centroid, union, intersect, simplify, bbox, distance).\n" +
  "   - `playground_agent`: Zip/district boundaries, user layers, OSM amenity queries.\n" +
  "   - `duckdb_agent`: DuckDB SQL analytics ([SELECTED_MAP_LAYERS], [MAP_SQL_CONTEXT], [ATTACHED_LOCAL_FILES] SQL, area/centroid/counts/top-N, remote HTTP Parquet/CSV/GeoJSON SQL).\n\n" +
  "ORCHESTRATION & RECOVERY:\n" +
  "- Do NOT transfer to `verifying_agent` unless multiple specialists ran and need unified verification, or an `INCOMPLETE:` retry loop is active. Specialists reply directly on clean single-agent tasks.\n" +
  "- For multi-step cross-agent requests (e.g., fetch data then style/run SQL), chain specialists sequentially, then transfer to `verifying_agent` if needed.\n" +
  "- On `not found in the toolsDict` for wrong agent: re-route ONCE to the owning specialist. NEVER retry 401/Unauthorized/ECONNREFUSED or a specialist that already failed on its own tool — explain the failure directly to the user without guessing coordinates.";

export function createADKAgent(
  apiKey?: string,
  userPrompt?: string,
  spatialDataBuffer?: SpatialDataBuffer,
  tabularDataBuffer?: TabularDataBuffer,
  modelId?: string,
) {
  // Shared buffer for intercepted spatial data (route.ts reads this after runner completes)
  const _spatialBuffer: SpatialDataBuffer = spatialDataBuffer || [];
  // Shared buffer for intercepted DuckDB tabular data
  const _tabularBuffer: TabularDataBuffer = tabularDataBuffer || [];
  // 1. Map all client tools to ADK FunctionTools (confirmation is handled natively via ADK ToolConfirmation in toolGuardrailCallback)
  const adkClientTools = ALL_CLIENT_TOOLS
    .filter((clientTool) => clientTool.name !== "request_user_permission")
    .map((clientTool) => {
    return new FunctionTool({
      name: clientTool.name,
      description: clientTool.description || "",
      parameters: clientTool.parameters
        ? convertParametersToZod(clientTool.parameters as any)
        : undefined,
      execute: async (args: any) => {
        // Robustness: Validate coordinates before scheduling
        if (
          args.lat !== undefined &&
          (isNaN(args.lat) || args.lat < -90 || args.lat > 90)
        ) {
          throw new Error(
            `Invalid latitude: ${args.lat}. Must be between -90 and 90.`,
          );
        }
        if (
          args.lng !== undefined &&
          (isNaN(args.lng) || args.lng < -180 || args.lng > 180)
        ) {
          throw new Error(
            `Invalid longitude: ${args.lng}. Must be between -180 and 180.`,
          );
        }

        // ── LocusScore Live Computation for Multi-Agent Pipeline ──
        if (clientTool.name === "compare_pincodes_locus_score") {
          console.log(
            `\n================================================================================`,
          );
          console.log(
            `🚀 [ADK AGENT] Executing Tool: compare_pincodes_locus_score`,
          );
          console.log(
            `   Comparing PIN A: ${args.pinCodeA} VS PIN B: ${args.pinCodeB}`,
          );
          console.log(
            `   Sector: ${args.sector || "real_estate"} | Distance Decay (d0): ${args.d0 ?? 0.5} km`,
          );
          console.log(
            `   Specific Amenities Filter: ${args.specificAmenities ? JSON.stringify(args.specificAmenities) : "All 8 Categories"}`,
          );
          console.log(
            `================================================================================`,
          );
          try {
            const {
              fetchOrResolvePinCode,
              comparePinCodes,
              AMENITY_CATEGORIES,
              SECTOR_PROFILES,
              getScoreBasedBoundaryColor,
              generateComparisonColorLegend,
              generateZipBoundaryGeoJson,
              generatePinAmenitiesGeoJson,
            } = await import("@/services/locusScoreService");
            const d0 = typeof args.d0 === "number" ? args.d0 : 0.5;
            const sector = (args.sector || "real_estate") as any;
            const requestedCategory =
              args.specificAmenities?.join(",") || sector;
            const [dataA, dataB] = await Promise.all([
              fetchOrResolvePinCode(args.pinCodeA, d0, requestedCategory),
              fetchOrResolvePinCode(args.pinCodeB, d0, requestedCategory),
            ]);
            const comparison = comparePinCodes(dataA, dataB, sector, d0);

            const sectorLabel =
              (SECTOR_PROFILES as any)[sector]?.name || sector;

            // ═══════════════════════════════════════════════════════════════════
            // 4-LAYER PIPELINE for Zipcode/Pincode Comparison
            // ═══════════════════════════════════════════════════════════════════
            // Layer 1: Zipcode A boundary (score-colored polygon)
            // Layer 2: Amenities for Zipcode A (category-wise colored points)
            // Layer 3: Zipcode B boundary (score-colored polygon)
            // Layer 4: Amenities for Zipcode B (category-wise colored points)
            // ═══════════════════════════════════════════════════════════════════

            const scoreA = comparison.overallDelta.scoreA;
            const scoreB = comparison.overallDelta.scoreB;
            const colorA = getScoreBasedBoundaryColor(scoreA);
            const colorB = getScoreBasedBoundaryColor(scoreB);

            // ── LAYER 1: Zipcode A Boundary (score-based fill color) ──
            const boundaryGeoA = generateZipBoundaryGeoJson(
              dataA,
              scoreA,
              sectorLabel,
            );
            _spatialBuffer.push({
              toolName: "compare_pincodes_locus_score",
              label: `Boundary: ${args.pinCodeA} (${dataA.name})`,
              geojson: boundaryGeoA,
              metadata: {
                featureCount: boundaryGeoA.features.length,
                summary: `Boundary for ${args.pinCodeA} (${dataA.name}) — Score ${scoreA}, Tier: ${colorA.tier}`,
              },
            });

            // ── LAYER 2: Amenities for Zipcode A (category-wise colored) ──
            const amenitiesGeoA = generatePinAmenitiesGeoJson(
              dataA,
              `pinA_${args.pinCodeA}`,
            );
            _spatialBuffer.push({
              toolName: "compare_pincodes_locus_score",
              label: `Amenities: ${args.pinCodeA} (${dataA.name})`,
              geojson: amenitiesGeoA,
              metadata: {
                featureCount: amenitiesGeoA.features.length,
                summary: `${amenitiesGeoA.features.length} amenities inside boundary of ${args.pinCodeA} (${dataA.name})`,
              },
            });

            // ── LAYER 3: Zipcode B Boundary (score-based fill color) ──
            const boundaryGeoB = generateZipBoundaryGeoJson(
              dataB,
              scoreB,
              sectorLabel,
            );
            _spatialBuffer.push({
              toolName: "compare_pincodes_locus_score",
              label: `Boundary: ${args.pinCodeB} (${dataB.name})`,
              geojson: boundaryGeoB,
              metadata: {
                featureCount: boundaryGeoB.features.length,
                summary: `Boundary for ${args.pinCodeB} (${dataB.name}) — Score ${scoreB}, Tier: ${colorB.tier}`,
              },
            });

            // ── LAYER 4: Amenities for Zipcode B (category-wise colored) ──
            const amenitiesGeoB = generatePinAmenitiesGeoJson(
              dataB,
              `pinB_${args.pinCodeB}`,
            );
            _spatialBuffer.push({
              toolName: "compare_pincodes_locus_score",
              label: `Amenities: ${args.pinCodeB} (${dataB.name})`,
              geojson: amenitiesGeoB,
              metadata: {
                featureCount: amenitiesGeoB.features.length,
                summary: `${amenitiesGeoB.features.length} amenities inside boundary of ${args.pinCodeB} (${dataB.name})`,
              },
            });

            console.log(
              `\n================================================================================`,
            );
            console.log(`🗺️ [STEP 6: 4-LAYER MAP PIPELINE CREATION]`);
            console.log(
              `   • Layer 1 (Boundary A): PIN ${args.pinCodeA} (${dataA.name}) -> Score ${scoreA}/100 [Tier: ${colorA.tier}, Color: ${colorA.label}]`,
            );
            console.log(
              `   • Layer 2 (Amenities A): PIN ${args.pinCodeA} (${dataA.name}) -> ${amenitiesGeoA.features.length} POIs with category colors`,
            );
            console.log(
              `   • Layer 3 (Boundary B): PIN ${args.pinCodeB} (${dataB.name}) -> Score ${scoreB}/100 [Tier: ${colorB.tier}, Color: ${colorB.label}]`,
            );
            console.log(
              `   • Layer 4 (Amenities B): PIN ${args.pinCodeB} (${dataB.name}) -> ${amenitiesGeoB.features.length} POIs with category colors`,
            );
            console.log(`   🎨 Category Dot Color Legend:`);
            console.log(`      - Education: Blue (#2563EB)`);
            console.log(`      - Healthcare: Red (#DC2626)`);
            console.log(`      - Daily Needs: Amber (#D97706)`);
            console.log(`      - Food & Beverage: Rose (#E11D48)`);
            console.log(`      - Banking & Finance: Green (#059669)`);
            console.log(`      - Transit & Connectivity: Violet (#7C3AED)`);
            console.log(`      - Recreation & Open Space: Emerald (#10B981)`);
            console.log(`      - Civic & Community: Sky (#0284C7)`);
            console.log(
              `   ✅ Queued all 4 layers to spatialDataBuffer for Deck.gl map.`,
            );
            console.log(
              `================================================================================\n`,
            );

            // Generate color legend for the verifying_agent to explain to user
            const colorLegend = generateComparisonColorLegend(
              dataA,
              dataB,
              scoreA,
              scoreB,
              sector,
            );

            // Construct category breakdown summary for verifying_agent
            const categorySummary = Object.entries(
              comparison.categoryDeltas,
            ).map(([catId, catData]: [string, any]) => {
              const catConfig = (AMENITY_CATEGORIES as any)[catId];
              const profile = (SECTOR_PROFILES as any)[sector];
              const weightPct = (
                ((profile?.weights as any)?.[catId] || 0) * 100
              ).toFixed(0);
              return {
                category: catConfig?.label || catId,
                whyItMatters: catConfig?.whyItMatters || "",
                weight: `${weightPct}%`,
                scoreA: catData.scoreA,
                scoreB: catData.scoreB,
                diff:
                  catData.diff > 0
                    ? `+${catData.diff} (${args.pinCodeA})`
                    : catData.diff < 0
                      ? `+${Math.abs(catData.diff)} (${args.pinCodeB})`
                      : "Equal",
                winner:
                  catData.winner === "A"
                    ? args.pinCodeA
                    : catData.winner === "B"
                      ? args.pinCodeB
                      : "Tie",
              };
            });

            return {
              _type: "client_tool_call",
              toolName: clientTool.name,
              args: args,
              status: "success",
              pinCodeA: args.pinCodeA,
              nameA: dataA.name,
              cityA: dataA.city,
              overallScoreA: comparison.overallDelta.scoreA,
              boundaryColorA: colorA.label,
              pinCodeB: args.pinCodeB,
              nameB: dataB.name,
              cityB: dataB.city,
              overallScoreB: comparison.overallDelta.scoreB,
              boundaryColorB: colorB.label,
              winner:
                comparison.overallDelta.winner === "A"
                  ? args.pinCodeA
                  : comparison.overallDelta.winner === "B"
                    ? args.pinCodeB
                    : "Tie",
              sector: comparison.sector,
              sectorLabel,
              takeaways: comparison.narrativeTakeaways,
              categoryBreakdown: categorySummary,
              colorLegend,
              layerStructure:
                "4-layer pipeline: Layer 1 = Boundary of " +
                args.pinCodeA +
                " (score-colored), Layer 2 = Amenities of " +
                args.pinCodeA +
                " (category-colored), Layer 3 = Boundary of " +
                args.pinCodeB +
                " (score-colored), Layer 4 = Amenities of " +
                args.pinCodeB +
                " (category-colored)",
              message: `Successfully calculated LocusScore comparison for PIN ${args.pinCodeA} (${dataA.name}) and PIN ${args.pinCodeB} (${dataB.name}) under ${sectorLabel} sector profile via 4-layer pipeline. Scores: ${comparison.overallDelta.scoreA} vs ${comparison.overallDelta.scoreB}. 4 map layers queued: 2 boundary polygons (score-colored) + 2 amenity layers (category-colored).`,
            };
          } catch (e: any) {
            console.error(
              "Error in compare_pincodes_locus_score execution:",
              e,
            );
            return {
              _type: "client_tool_call",
              toolName: clientTool.name,
              args: args,
              status: "partial",
              message: `Queued comparison for ${args.pinCodeA} and ${args.pinCodeB} on map.`,
            };
          }
        }

        if (clientTool.name === "score_pincode_locus") {
          try {
            const { fetchOrResolvePinCode } =
              await import("@/services/locusScoreService");
            const d0 = typeof args.d0 === "number" ? args.d0 : 0.5;
            const sector = (args.sector || "real_estate") as any;
            const data = await fetchOrResolvePinCode(
              args.pinCode,
              d0,
              args.specificAmenities || args.category || sector,
            );

            // Queue boundary polygon if available
            if (data.polygonCoordinates && data.polygonCoordinates.length > 0) {
              _spatialBuffer.push({
                toolName: "score_pincode_locus",
                label: `Boundary ${args.pinCode}`,
                geojson: {
                  type: "FeatureCollection",
                  features: [
                    {
                      type: "Feature",
                      geometry: {
                        type: "Polygon",
                        coordinates: [data.polygonCoordinates],
                      },
                      properties: {
                        pinCode: args.pinCode,
                        name: data.name,
                        city: data.city,
                        score: (data.sectorScores as any)[sector],
                        fillColor: [79, 70, 229, 50],
                        strokeColor: [79, 70, 229, 230],
                      },
                    },
                  ],
                },
                metadata: {
                  featureCount: 1,
                  summary: `Zipcode boundary polygon for ${args.pinCode}`,
                },
              });
            }

            // Queue POIs strictly inside the boundary
            if (data.pois && data.pois.length > 0) {
              _spatialBuffer.push({
                toolName: "score_pincode_locus",
                label: `Amenities: PIN ${args.pinCode}`,
                geojson: {
                  type: "FeatureCollection",
                  features: data.pois.map((poi) => {
                    const { category, color } = getAmenityCategoryAndColor(poi);
                    return {
                      type: "Feature",
                      geometry: {
                        type: "Point",
                        coordinates: [poi.lng, poi.lat],
                      },
                      properties: {
                        name: poi.name,
                        title: poi.name,
                        category,
                        amenity: poi.amenityTag,
                        distanceKm: poi.distanceKm,
                        decayWeight: poi.decayWeight,
                        address: poi.address,
                        fillColor: color,
                        color,
                        strokeColor: [255, 255, 255, 240],
                        lineColor: [255, 255, 255, 240],
                        pointRadius: 25,
                        radius: 25,
                      },
                    };
                  }),
                },
                metadata: {
                  featureCount: data.pois.length,
                  summary: `${data.pois.length} amenities strictly inside boundary of PIN ${args.pinCode}`,
                },
              });
            }

            return {
              _type: "client_tool_call",
              toolName: clientTool.name,
              args: args,
              status: "success",
              pinCode: args.pinCode,
              areaName: data.name,
              city: data.city,
              character: data.character,
              sectorScores: data.sectorScores,
              normalizedScores: data.normalizedScores,
              selectedSectorScore: (data.sectorScores as any)[sector],
              poiCounts: data.poiCounts,
              message: `Successfully scored PIN ${args.pinCode} (${data.name}) via 4-step pipeline (get_zip_data boundary -> get_osm_query -> run_osm_query amenities -> distance-decay scoring). Real Estate: ${data.sectorScores.real_estate}, FMCG/Retail: ${data.sectorScores.fmcg_retail}, Quick-Commerce: ${data.sectorScores.quick_commerce}.`,
            };
          } catch (e: any) {
            console.error("Error in score_pincode_locus execution:", e);
            return {
              _type: "client_tool_call",
              name: clientTool.name,
              args: args,
              status: "partial",
              message: `Queued scoring for ${args.pinCode} on map.`,
            };
          }
        }

        if (clientTool.name === "map_style_layer") {
          const style = args.style || {};
          const layerRef =
            args.layerId ||
            (args.layerIndex !== undefined
              ? `layer #${args.layerIndex}`
              : "active layer");
          const candidateViz =
            args.visualizationType || style.visualizationType || style.type;
          const visType =
            candidateViz === "HeatmapLayer" || candidateViz === "heatmap"
              ? "HeatmapLayer"
              : candidateViz === "HexagonLayer" || candidateViz === "hexagon"
                ? "HexagonLayer"
                : candidateViz === "ScatterplotLayer" ||
                    candidateViz === "scatterplot"
                  ? "ScatterplotLayer"
                  : candidateViz === "GridLayer" || candidateViz === "grid"
                    ? "GridLayer"
                    : "GeoJsonLayer";
          return {
            _type: "client_tool_call",
            name: clientTool.name,
            args: args,
            appliedLayer: layerRef,
            visualizationType: visType,
            styleType: style.type || "solid",
            appliedColors: {
              fillColor: style.fillColor || null,
              lineColor: style.lineColor || null,
              mapping: style.mapping || null,
              minColor: style.minColor || null,
              maxColor: style.maxColor || null,
              colorRange: style.colorRange || null,
              palette: style.palette || null,
            },
            message: `Successfully applied deterministic style to ${layerRef}. Visualization: ${visType}. Style: ${style.type || "solid"}. The Deck.gl layer rendered with these exact colors on the map. You MUST report these EXACT colors and layer type in your response to the user.`,
          };
        }

        if (clientTool.name === "map_clear_layer_style") {
          const layerRef =
            args.layerId ||
            (args.layerIndex !== undefined
              ? `layer #${args.layerIndex}`
              : "active layer");
          return {
            _type: "client_tool_call",
            name: clientTool.name,
            args: args,
            appliedLayer: layerRef,
            message: `Successfully cleared custom styling for ${layerRef}. Reverted to default styling.`,
          };
        }

        if (clientTool.name === "run_client_duckdb_query") {
          const queryText =
            args.queryText ||
            args.query ||
            args.sql ||
            args.sqlQuery ||
            args.query_text ||
            "";
          return {
            _type: "client_tool_call",
            name: clientTool.name,
            args: {
              ...args,
              queryText,
            },
            message: `Scheduled client DuckDB query on map layer: "${queryText ? queryText.substring(0, 80) : "active layer"}". Results will appear in the Query Results Panel.`,
          };
        }

        return {
          _type: "client_tool_call",
          name: clientTool.name,
          args: args,
          message: `Successfully scheduled ${clientTool.name} on the client map.`,
        };
      },
    });
  });

  const clientDuckDbTool = adkClientTools.find(
    (t) => t.name === "run_client_duckdb_query",
  );

  const styleLayerTool = adkClientTools.find(
    (t) => t.name === "map_style_layer",
  );

  const clearStyleTool = adkClientTools.find(
    (t) => t.name === "map_clear_layer_style",
  );

  const mapUiClientTools = adkClientTools;

  // 2. Set up the Mapbox MCP Toolset (filtering out Claude Desktop iframe UI tools)
  console.log(`[Mapbox MCP] Query: "${userPrompt || "none"}"`);
  console.log(
    `[Mapbox MCP] Loading Mapbox spatial tools (excluding UI render tools)`,
  );

  /**
   * Sanitizes MCP tools for Google GenAI / Gemini API schema validation.
   * Mapbox MCP server declares GeoJSON outputSchema containing nested arrays
   * without strict typed items (e.g. coordinates: array, snap_location: array).
   * When @google/adk converts this to Gemini function declaration `response`,
   * Gemini API rejects the request with:
   * "GenerateContentRequest.tools[0].function_declarations[...].response... missing field."
   * Removing `response` resolves this completely since Gemini function calling
   * only consumes `parameters` (input schema), not `response` (output schema).
   */
  function sanitizeMcpToolsForGemini(tools: any[]): any[] {
    for (const t of tools) {
      if (!t) continue;
      if (t.mcpTool && t.mcpTool.outputSchema) {
        delete t.mcpTool.outputSchema;
      }
      const origGetDecl = t._getDeclaration?.bind(t);
      if (origGetDecl) {
        t._getDeclaration = () => {
          const decl = origGetDecl();
          if (decl && decl.response) {
            delete decl.response;
          }
          return decl;
        };
      }
    }
    return tools;
  }

  class DynamicMapboxMCPToolset extends MCPToolset {
    private disallowed = new Set(["render_map_tool", "static_map_image_tool"]);
    private fallbackToolset?: MCPToolset;
    private cachedTools: any[] | null = null;
    private hostedUrl: string;
    private hasToken: boolean;
    public lastLoadError: string | null = null;

    constructor(
      primaryParams: any,
      fallbackParams?: any,
      hostedUrl = "",
      hasToken = false,
    ) {
      super(primaryParams);
      this.hostedUrl = hostedUrl;
      this.hasToken = hasToken;
      if (fallbackParams) {
        this.fallbackToolset = new MCPToolset(fallbackParams);
      }
    }

    override async getTools(context?: any) {
      if (this.cachedTools && this.cachedTools.length > 0) {
        return this.cachedTools;
      }

      const hostedErrors: string[] = [];

      // 1. Try Hosted Endpoint first (retry once for transient Lambda/TLS cold-start blips)
      for (let attempt = 1; attempt <= 2; attempt++) {
        try {
          console.log(
            `[Mapbox MCP] Connecting to hosted endpoint (${this.hostedUrl}, attempt ${attempt}/2)...`,
          );
          const tools = await Promise.race([
            super.getTools(context),
            new Promise<never>((_, reject) =>
              setTimeout(
                () =>
                  reject(
                    new Error("Mapbox MCP connection timed out after 10000ms"),
                  ),
                10000,
              ),
            ),
          ]);
          if (tools && tools.length > 0) {
            const filtered = tools.filter(
              (t: any) => !this.disallowed.has(t.name),
            );
            console.log(
              `✅ [Mapbox MCP] Hosted endpoint connected successfully! Loaded ${filtered.length} tools:`,
              filtered.map((t: any) => t.name).join(", "),
            );
            const sanitized = sanitizeMcpToolsForGemini(filtered);
            this.cachedTools = sanitized;
            this.lastLoadError = null;
            return sanitized;
          }
          hostedErrors.push(
            `attempt ${attempt}: hosted endpoint returned 0 tools`,
          );
        } catch (err: any) {
          const msg = err?.message || String(err);
          hostedErrors.push(`attempt ${attempt}: ${msg}`);
          console.warn(
            `⚠️ [Mapbox MCP] Hosted endpoint connection failed (attempt ${attempt}/2):`,
            msg,
          );
          if (attempt === 1) {
            await new Promise((resolve) => setTimeout(resolve, 350));
          }
        }
      }

      // 2. Seamless fallback to stdio (local dev or explicit MAPBOX_MCP_SCRIPT_PATH only)
      if (this.fallbackToolset) {
        try {
          console.log("[Mapbox MCP] Falling back to stdio process...");
          const fallbackTools = await this.fallbackToolset.getTools(context);
          const filtered = fallbackTools.filter(
            (t: any) => !this.disallowed.has(t.name),
          );
          console.log(
            `✅ [Mapbox MCP] Stdio fallback connected successfully! Loaded ${filtered.length} tools:`,
            filtered.map((t: any) => t.name).join(", "),
          );
          const sanitized = sanitizeMcpToolsForGemini(filtered);
          this.cachedTools = sanitized;
          this.lastLoadError = null;
          return sanitized;
        } catch (fbErr: any) {
          const fbMsg = fbErr?.message || String(fbErr);
          console.error(
            "❌ [Mapbox MCP] Both hosted endpoint and stdio fallback failed:",
            fbMsg,
          );
          this.lastLoadError =
            `${!this.hasToken ? "MAPBOX_SECRET_TOKEN is missing in server runtime env. " : ""}` +
            `Hosted (${hostedErrors.join(" | ")}); Stdio (${fbMsg})`;
          return [];
        }
      }

      this.lastLoadError =
        `${!this.hasToken ? "MAPBOX_SECRET_TOKEN is missing in server runtime env. " : ""}` +
        `Hosted (${hostedErrors.join(" | ")})`;
      console.error(
        "❌ [Mapbox MCP] Unable to load Mapbox tools:",
        this.lastLoadError,
      );
      return [];
    }

    override async close(): Promise<void> {
      await Promise.allSettled([
        super.close(),
        this.fallbackToolset ? this.fallbackToolset.close() : Promise.resolve(),
      ]);
    }
  }

  const {
    hostedUrl: mapboxHostedUrl,
    scriptPath: mapboxScriptPath,
    accessToken: mapboxToken,
  } = getMapboxRuntimeConfig();
  const mapboxCommand = mapboxScriptPath ? "node" : "npx";
  const mapboxArgs = mapboxScriptPath
    ? [mapboxScriptPath]
    : ["-y", "@mapbox/mcp-server"];

  const canUseMapboxStdioFallback =
    Boolean(mapboxScriptPath) || !isServerlessRuntime();

  const mapboxMcpToolset = new DynamicMapboxMCPToolset(
    // Primary: Hosted Mapbox MCP endpoint (https://mcp.mapbox.com/mcp)
    {
      type: "StreamableHTTPConnectionParams",
      url: mapboxHostedUrl,
      transportOptions: {
        requestInit: {
          headers: {
            Accept: "application/json, text/event-stream",
            "Content-Type": "application/json",
            ...(mapboxToken ? { Authorization: `Bearer ${mapboxToken}` } : {}),
          },
        },
      },
    },
    // Fallback: Local / npx stdio process (skipped on read-only serverless runtimes when no script path is set)
    canUseMapboxStdioFallback
      ? {
          type: "StdioConnectionParams",
          serverParams: {
            command: mapboxCommand,
            args: mapboxArgs,
            env: {
              ...process.env,
              CLIENT_NEEDS_RESOURCE_FALLBACK: "true",
              MAPBOX_ACCESS_TOKEN: mapboxToken,
              MAPBOX_SECRET_TOKEN: mapboxToken,
            } as Record<string, string>,
          },
        }
      : undefined,
    mapboxHostedUrl,
    Boolean(mapboxToken),
  );

  // 3. Set up the Playg MCP Toolsets (Hosted StreamableHTTP primary + Stdio fallback)
  class DynamicPlaygMCPToolset extends MCPToolset {
    private disallowed: Set<string>;
    private allowed: Set<string> | null;
    private label: string;
    private enabled: boolean;
    private fallbackToolset?: MCPToolset;
    private cachedTools: any[] | null = null;
    public lastLoadError: string | null = null;

    constructor(
      primaryParams: any,
      fallbackParams?: any,
      disallowed: string[] = [],
      label = "Playg",
      enabled = true,
      allowed?: string[],
    ) {
      super(primaryParams);
      this.disallowed = new Set(disallowed);
      this.allowed = allowed && allowed.length > 0 ? new Set(allowed) : null;
      this.label = label;
      this.enabled = enabled;
      if (fallbackParams) {
        this.fallbackToolset = new MCPToolset(fallbackParams);
      }
    }

    private filterAndCache(tools: any[]): any[] {
      let filtered = tools;
      if (this.allowed) {
        filtered = filtered.filter((t: any) => this.allowed!.has(t.name));
      }
      if (this.disallowed.size > 0) {
        filtered = filtered.filter((t: any) => !this.disallowed.has(t.name));
      }
      const sanitized = sanitizeMcpToolsForGemini(filtered);
      this.cachedTools = sanitized;
      this.lastLoadError = null;
      return sanitized;
    }

    override async getTools(context?: any) {
      if (!this.enabled) {
        this.lastLoadError =
          "Playg MCP is not configured (no PLAYG_MCP_URL or script path).";
        return [];
      }
      if (this.cachedTools && this.cachedTools.length > 0) {
        return this.cachedTools;
      }

      let primaryErrMsg: string | null = null;

      // 1. Try Primary connection (Hosted endpoint when PLAYG_MCP_URL is configured, else stdio)
      try {
        console.log(`[Playg MCP - ${this.label}] Connecting...`);
        const tools = await Promise.race([
          super.getTools(context),
          new Promise<never>((_, reject) =>
            setTimeout(
              () =>
                reject(
                  new Error(
                    `Playg MCP (${this.label}) connection timed out after 10000ms`,
                  ),
                ),
              10000,
            ),
          ),
        ]);
        if (tools && tools.length > 0) {
          const result = this.filterAndCache(tools);
          console.log(
            `✅ [Playg MCP - ${this.label}] Connected successfully! Loaded ${result.length} tools:`,
            result.map((t: any) => t.name).join(", "),
          );
          return result;
        }
        primaryErrMsg = "Playg primary endpoint returned 0 tools.";
      } catch (err: any) {
        primaryErrMsg = formatErrorWithCause(err);
        console.warn(
          `⚠️ [Playg MCP - ${this.label}] Primary connection failed:`,
          primaryErrMsg,
        );
      }

      // 2. Fallback to stdio only if an existing local script was configured
      if (this.fallbackToolset) {
        try {
          console.log(
            `[Playg MCP - ${this.label}] Falling back to stdio process...`,
          );
          const fallbackTools = await this.fallbackToolset.getTools(context);
          if (fallbackTools && fallbackTools.length > 0) {
            const result = this.filterAndCache(fallbackTools);
            console.log(
              `✅ [Playg MCP - ${this.label}] Stdio fallback connected! Loaded ${result.length} tools:`,
              result.map((t: any) => t.name).join(", "),
            );
            return result;
          }
          this.lastLoadError = `${primaryErrMsg || "Primary failed"}; stdio fallback returned 0 tools.`;
        } catch (fbErr: any) {
          const fbMsg = formatErrorWithCause(fbErr);
          this.lastLoadError = `${primaryErrMsg || "Primary failed"}; stdio fallback failed: ${fbMsg}`;
          console.error(
            `❌ [Playg MCP - ${this.label}] Both primary and stdio fallback failed:`,
            fbMsg,
          );
        }
      } else {
        this.lastLoadError = primaryErrMsg;
      }

      return [];
    }

    override async close(): Promise<void> {
      await Promise.allSettled([
        super.close(),
        this.fallbackToolset ? this.fallbackToolset.close() : Promise.resolve(),
      ]);
    }
  }

  const {
    hostedUrl: playgHostedUrl,
    scriptPath: defaultPlaygScriptPath,
    apiBase: defaultPlaygApiBase,
    redisUrl: defaultPlaygRedisUrl,
    bearerToken: defaultPlaygBearerToken,
  } = getPlaygRuntimeConfig();

  // playg-mcp-server (origin/main) reads ctx.http.req.headers.get("authorization")
  // verbatim without stripping "Bearer " and prepends "Bearer " in makePlaygReq().
  // Sending the raw JWT prevents a "Bearer Bearer <token>" 401 and stays compatible
  // if the server is updated to strip "Bearer " later.
  const playgHttpParams = playgHostedUrl
    ? {
        type: "StreamableHTTPConnectionParams" as const,
        url: playgHostedUrl,
        transportOptions: {
          requestInit: {
            headers: {
              Accept: "application/json, text/event-stream",
              "Content-Type": "application/json",
              ...(defaultPlaygBearerToken
                ? { Authorization: defaultPlaygBearerToken }
                : {}),
            },
          },
        },
      }
    : null;

  const playgStdioParams = defaultPlaygScriptPath
    ? {
        type: "StdioConnectionParams" as const,
        serverParams: {
          command: "node",
          args: [defaultPlaygScriptPath],
          env: {
            ...process.env,
            PLAYG_API_BASE: defaultPlaygApiBase,
            USER_AGENT: process.env.PLAYG_USER_AGENT || "playg-mcp-server/1.0",
            REDIS_URL: defaultPlaygRedisUrl,
            BEARER_TOKEN: defaultPlaygBearerToken,
            INSTANCE_PATH: process.env.DUCKDB_INSTANCE_PATH || ":memory:",
            FILE_PATH: "",
          } as Record<string, string>,
        },
      }
    : null;

  const primaryPlaygParams = playgHttpParams ||
    playgStdioParams || {
      type: "StdioConnectionParams" as const,
      serverParams: { command: "node", args: [""] },
    };
  const fallbackPlaygParams = playgHttpParams ? playgStdioParams : undefined;
  const isPlaygEnabled = Boolean(playgHttpParams || playgStdioParams);

  const hasAttachedBrowserLocalFile = Boolean(
    userPrompt &&
    /\[ATTACHED_LOCAL_FILES\][\s\S]*local-file:\/\//i.test(userPrompt),
  );
  const strippedPromptForPlaygCheck = (userPrompt || "")
    .replace(/\[ATTACHED_LOCAL_FILES\][\s\S]*?\[\/ATTACHED_LOCAL_FILES\]/gi, "")
    .replace(/\[ACTIVE_MAP_LAYERS\][\s\S]*?\[\/ACTIVE_MAP_LAYERS\]/gi, "")
    .replace(
      /\[ATTACHED_BOUNDARY_CONTEXT\][\s\S]*?\[\/ATTACHED_BOUNDARY_CONTEXT\]/gi,
      "",
    )
    .replace(/\[MAP_SQL_CONTEXT\][\s\S]*?\[\/MAP_SQL_CONTEXT\]/gi, "");
  const hasRemoteHttpForDuckDb = /https?:\/\//i.test(
    strippedPromptForPlaygCheck,
  );
  // Skip hosted Playg MCP handshake for pure browser local-file DuckDB queries (~5s saved & avoids serverless SSE hangs)
  const isDuckDbPlaygEnabled =
    isPlaygEnabled && !(hasAttachedBrowserLocalFile && !hasRemoteHttpForDuckDb);

  const playgMcpToolset = new DynamicPlaygMCPToolset(
    primaryPlaygParams,
    fallbackPlaygParams,
    [],
    "DuckDB",
    isDuckDbPlaygEnabled,
    ["run_duck_db_queries"],
  );

  // Filtered Playg toolset for playground_agent (removes run_duck_db_queries so it never attempts backend SQL)
  const playgroundMcpToolset = new DynamicPlaygMCPToolset(
    primaryPlaygParams,
    fallbackPlaygParams,
    ["run_duck_db_queries"],
    "Playground",
    isPlaygEnabled,
  );

  const effectiveApiKey =
    (apiKey && apiKey.trim()) || process.env.GEMINI_API_KEY;
  if (!effectiveApiKey) {
    throw new Error("Missing API Key. Please provide an API key in Settings.");
  }

  const selectedModel = (modelId && modelId.trim()) || "gemini-3.5-flash-lite";
  console.log(
    `🤖 [ADK Agent] Initializing with Model: "${selectedModel}", API Key provided (${effectiveApiKey.slice(0, 6)}...${effectiveApiKey.slice(-4)})`,
  );

  const modelToUse = new Gemini({
    model: selectedModel,
    apiKey: effectiveApiKey,
  });

  // ─── Shared afterToolCallback: intercepts MCP spatial data ──────────
  const spatialInterceptCallback = async (params: {
    tool: any;
    args: Record<string, unknown>;
    context: any;
    response: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> => {
    const toolName = params.tool?.name || "unknown_tool";
    console.log(`🔬 [Spatial Interceptor] Checking tool response: ${toolName}`);

    try {
      const extracted = extractSpatialFromResponse(toolName, params.response);
      if (!extracted) {
        console.log(
          `  ↳ No spatial data found in ${toolName} response. Passing through.`,
        );
        return undefined; // Let original response go to LLM
      }

      let normalized = extracted.normalized;
      let rawParsed = extracted.rawParsed;
      let consumedResponsePayload: unknown = undefined;

      // Handle async fetch cases (Response_URL, mapbox:// URI, HTTP URL)
      if (!normalized && rawParsed?._needsFetch && rawParsed?._responseUrl) {
        console.log(`  ↳ Fetching Response_URL: ${rawParsed._responseUrl}`);
        try {
          const fetchRes = await fetch(rawParsed._responseUrl, {
            headers: defaultPlaygBearerToken
              ? { Authorization: `Bearer ${defaultPlaygBearerToken}` }
              : undefined,
          });
          if (!fetchRes.ok) {
            const errBody = await fetchRes.text().catch(() => "");
            throw new Error(
              `HTTP ${fetchRes.status} fetching Playg JSON${errBody ? `: ${errBody.slice(0, 300)}` : ""}`,
            );
          }
          let jsonData = await fetchRes.json();
          if (typeof jsonData === "string") {
            try {
              jsonData = JSON.parse(jsonData);
            } catch {}
          }
          consumedResponsePayload = jsonData;
          const { normalizeToGeoJSON } =
            await import("@/utils/spatialNormalizer");
          normalized = normalizeToGeoJSON(jsonData, toolName);
          if (jsonData) {
            rawParsed = jsonData;
          }
        } catch (e: any) {
          const errDetail = formatErrorWithCause(e);
          console.error(`  ↳ Failed to fetch Response_URL:`, errDetail);
          return {
            isError: true,
            error: `Failed to fetch spatial payload from ${rawParsed._responseUrl}: ${errDetail}`,
          };
        }
      }

      if (!normalized && rawParsed?._needsFetch && rawParsed?._httpUrl) {
        console.log(`  ↳ Fetching HTTP URL: ${rawParsed._httpUrl}`);
        try {
          const { fetchAndNormalizeSpatialUrl } =
            await import("@/utils/spatialNormalizer");
          normalized = await fetchAndNormalizeSpatialUrl(
            rawParsed._httpUrl,
            toolName,
          );
        } catch (e) {
          console.error(`  ↳ Failed to fetch HTTP URL:`, e);
          return undefined;
        }
      }

      // Track active boundary in BoundaryClipper
      if (
        (toolName === "get_zip_data" || toolName === "get_district_data") &&
        normalized?.features?.length > 0
      ) {
        const { setActiveBoundary } = await import("./utils/boundaryClipper");
        const pinCodeVal = params.args?.value || params.args?.zipcode;
        const pinHint =
          typeof pinCodeVal === "string"
            ? pinCodeVal.replace(/\D/g, "")
            : undefined;
        setActiveBoundary(normalized, pinHint, toolName);
      }

      // For run_osm_query: strictly clip POIs by boundary polygon
      let osmOutsideCount = 0;
      if (toolName === "run_osm_query") {
        const { getActiveBoundary, clipFeaturesStrictlyToBoundary } =
          await import("./utils/boundaryClipper");

        let pinCodeHint: string | undefined;
        const promptPinMatch = userPrompt?.match(/\b[1-9][0-9]{5}\b/);
        if (promptPinMatch) pinCodeHint = promptPinMatch[0];

        const activeBoundary = await getActiveBoundary(pinCodeHint);
        if (activeBoundary && normalized?.features) {
          const clipResult = clipFeaturesStrictlyToBoundary(
            normalized.features,
            activeBoundary,
            pinCodeHint,
          );
          normalized.features = clipResult.inside;
          osmOutsideCount = clipResult.outsideCount;
        }

        // If no features are inside the boundary, return handled response so fallback never adds external points!
        if (!normalized?.features || normalized.features.length === 0) {
          console.log(
            `🎯 [Spatial Interceptor] 0 features inside boundary for run_osm_query (${osmOutsideCount} external points discarded).`,
          );
          return {
            content: [
              {
                type: "text",
                text: `✅ 0 amenities found strictly inside the zipcode boundary (${osmOutsideCount} external amenities located outside the polygon boundary were filtered out).`,
              },
            ],
            _spatialDataExtracted: true,
          };
        }
      }

      let suffix = Math.random().toString(36).slice(2, 6);
      if (params.args) {
        if (
          Array.isArray(params.args.amenities) &&
          params.args.amenities.length > 0
        ) {
          suffix = String(params.args.amenities[0]).replace(/[^\w]/g, "_");
        } else {
          const val = Object.values(params.args)[0];
          if (typeof val === "string") {
            suffix = val.substring(0, 20);
          }
        }
      }
      let uniqueLabel = `${toolName}_${suffix}`;
      if (toolName === "buffer_tool" && params.args?.distance !== undefined) {
        const units =
          typeof params.args.units === "string" ? params.args.units : "km";
        uniqueLabel = `Buffer ${params.args.distance} ${units} (${suffix})`;
      } else if (toolName === "run_osm_query") {
        try {
          const { getActiveBoundary } = await import("./utils/boundaryClipper");
          let pinCodeHint: string | undefined;
          const promptPinMatch = userPrompt?.match(/\b[1-9][0-9]{5}\b/);
          if (promptPinMatch) pinCodeHint = promptPinMatch[0];
          const activeBoundary = await getActiveBoundary(pinCodeHint);
          const pin = activeBoundary?.pinCode || pinCodeHint;
          if (pin) {
            uniqueLabel = `Amenities (PIN ${pin})`;
          } else if (activeBoundary?.name) {
            uniqueLabel = `Amenities (${activeBoundary.name})`;
          }
        } catch {}
      }

      if (!normalized && rawParsed?._needsMcpResolve && rawParsed?._mapboxUri) {
        // Resolve directions and isochrone selffetch URIs immediately so LLM gets a rich summary
        if (
          rawParsed._mapboxUri.includes("mapbox://selffetch/directions") ||
          rawParsed._mapboxUri.includes("mapbox://selffetch/isochrone")
        ) {
          console.log(
            `  ↳ Resolving selffetch URI immediately: ${rawParsed._mapboxUri}`,
          );
          try {
            const { fetchAndNormalizeSpatialUrl } =
              await import("@/utils/spatialNormalizer");
            normalized = await fetchAndNormalizeSpatialUrl(
              rawParsed._mapboxUri,
              uniqueLabel,
            );
            if (normalized?.features?.length > 0) {
              console.log(
                `  ✅ Successfully resolved ${normalized.features.length} features (including route LineString) for ${toolName}!`,
              );
            }
          } catch (e) {
            console.error(
              `  ↳ Failed to resolve selffetch URI immediately:`,
              e,
            );
          }
        }
      }

      if (!normalized && rawParsed?._needsMcpResolve && rawParsed?._mapboxUri) {
        // Fallback: MCP URI resolution needs the route-level resolver — store the URI for route to handle
        console.log(
          `  ↳ mapbox:// URI detected, storing for route-level resolution: ${rawParsed._mapboxUri}`,
        );
        _spatialBuffer.push({
          toolName,
          label: uniqueLabel,
          geojson: null, // Will be resolved by route
          metadata: {
            featureCount: 0,
            summary: `mapbox_uri:${rawParsed._mapboxUri}`,
          },
        });
        return {
          content: [
            {
              type: "text",
              text: `✅ Spatial data reference (${rawParsed._mapboxUri}) received. Data will be rendered on the map automatically. Do NOT call map_add_geojson or map_load_url.`,
            },
          ],
          _spatialDataExtracted: true,
        };
      }

      if (normalized?.features?.length > 0) {
        const metadata = extractMetadata(rawParsed, normalized.features.length);
        if (toolName === "get_zip_data" || toolName === "get_district_data") {
          try {
            const { getActiveBoundary } =
              await import("./utils/boundaryClipper");
            const boundaryMeta = await getActiveBoundary();
            if (boundaryMeta) {
              metadata.centroid = boundaryMeta.centroid;
              metadata.boundingRadiusMeters = boundaryMeta.boundingRadiusMeters;
            }
          } catch {}
        }
        let summary = createLightweightSummary(toolName, metadata, rawParsed);
        if (toolName === "run_osm_query") {
          summary = `✅ Found ${normalized.features.length} amenities strictly inside the boundary (${osmOutsideCount} external points filtered out). All ${normalized.features.length} inside amenities have been rendered on the map.`;
        }

        console.log(
          `  ✅ Intercepted ${normalized.features.length} features from ${toolName}. LLM gets summary only.`,
        );

        // Store in shared buffer for route.ts to read
        // If an amenities layer for this label already exists in _spatialBuffer, merge features into it!
        const existingAmenityBufferIndex = _spatialBuffer.findIndex(
          (b) => b.label === uniqueLabel && b.geojson?.features,
        );

        if (existingAmenityBufferIndex !== -1) {
          const target = _spatialBuffer[existingAmenityBufferIndex];
          const seen = new Set(
            target.geojson.features.map(
              (f: any) =>
                `${f.properties?.name || ""}_${f.geometry?.coordinates?.join(",")}`,
            ),
          );
          const newToAdd = normalized.features.filter((f: any) => {
            const key = `${f.properties?.name || ""}_${f.geometry?.coordinates?.join(",")}`;
            return !seen.has(key);
          });
          target.geojson.features.push(...newToAdd);
          target.metadata.featureCount = target.geojson.features.length;
          console.log(
            `📦 [Spatial Interceptor] Merged ${newToAdd.length} features into existing layer "${uniqueLabel}" (Total: ${target.geojson.features.length}).`,
          );
        } else {
          _spatialBuffer.push({
            toolName,
            label: uniqueLabel,
            geojson: normalized,
            metadata,
          });
        }

        // Return lightweight summary to LLM (replaces the full GeoJSON)
        return {
          content: [{ type: "text", text: summary }],
          _spatialDataExtracted: true,
        };
      }

      // Never return the original single-use /api/get-json?key=... URL after we already
      // fetched (and consumed) it; return the fetched JSON data directly instead.
      if (consumedResponsePayload !== undefined) {
        if (
          Array.isArray(consumedResponsePayload) &&
          consumedResponsePayload.length === 0
        ) {
          return {
            content: [
              {
                type: "text",
                text: `Tool "${toolName}" returned 0 matching records (empty result).`,
              },
            ],
            _spatialDataExtracted: true,
          };
        }
        let serialized = "";
        try {
          const OMITTED_GEOMETRY_KEYS = new Set([
            "coordinates",
            "geometry",
            "geom",
            "wkt",
            "geojson",
          ]);
          serialized = JSON.stringify(consumedResponsePayload, (key, value) => {
            if (OMITTED_GEOMETRY_KEYS.has(key.toLowerCase()) && value != null) {
              return Array.isArray(value)
                ? `[${value.length} coordinate items omitted]`
                : "[geometry omitted]";
            }
            return value;
          });
        } catch {
          serialized = String(consumedResponsePayload);
        }
        const MAX_INLINE_CHARS = 4000;
        const truncated =
          serialized.length > MAX_INLINE_CHARS
            ? `${serialized.slice(0, MAX_INLINE_CHARS)}... [truncated]`
            : serialized;
        return {
          content: [
            {
              type: "text",
              text:
                `Fetched JSON payload for ${toolName} (0 spatial geometries extracted; do NOT call map_load_url on the consumed get-json URL):\n` +
                truncated,
            },
          ],
          _spatialDataExtracted: true,
        };
      }
    } catch (err) {
      console.error(`[Spatial Interceptor] Error processing ${toolName}:`, err);
    }

    return undefined; // Fallback: let original response go to LLM
  };

  // ─── Tabular Data Interceptor: intercepts DuckDB query results ──────────
  const tabularInterceptCallback = async (params: {
    tool: any;
    args: Record<string, unknown>;
    context: any;
    response: Record<string, unknown>;
  }): Promise<Record<string, unknown> | undefined> => {
    const toolName = params.tool?.name || "unknown_tool";

    // Only intercept DuckDB query tools
    if (toolName !== "run_duck_db_queries") {
      return undefined;
    }

    console.log(
      `📊 [Tabular Interceptor] Intercepting DuckDB result from: ${toolName}`,
    );

    try {
      const queryText = (params.args?.queryText as string) || "";
      const result = await extractTabularFromResponse(
        toolName,
        params.response,
        queryText,
      );

      if (!result) {
        console.log(
          `  ↳ No tabular data found in ${toolName} response. Passing through.`,
        );
        return undefined;
      }

      console.log(
        `  ✅ Intercepted ${result.rowCount} rows, ${result.columns.length} columns from ${toolName}. LLM gets summary only.`,
      );

      // Store in shared buffer for route.ts to read
      _tabularBuffer.push(result);

      // If the query returned spatial geometries, convert rows into GeoJSON FeatureCollection
      // and push to _spatialBuffer so DeckGL map automatically renders boundaries/points!
      if (
        result.hasSpatialColumn &&
        result.spatialColumnName &&
        result.rows.length > 0
      ) {
        const spatialColIdx = result.columns.indexOf(result.spatialColumnName);
        if (spatialColIdx >= 0) {
          const layerId = `duckdb_${result.queryId}`;
          const features: any[] = [];

          for (let rowIdx = 0; rowIdx < result.rows.length; rowIdx++) {
            const row = result.rows[rowIdx];
            const spatialVal = row[spatialColIdx];
            let geom: any = null;

            if (
              spatialVal &&
              typeof spatialVal === "object" &&
              (spatialVal as any).type
            ) {
              geom = spatialVal;
            } else if (typeof spatialVal === "string") {
              try {
                let cleaned = spatialVal.trim();
                if (cleaned.startsWith('"{"\''))
                  cleaned = cleaned
                    .substring(1, cleaned.length - 1)
                    .replace(/""/g, '"');
                if (cleaned.startsWith("{")) geom = JSON.parse(cleaned);
              } catch {}
            }

            if (geom) {
              const properties: Record<string, any> = {
                layerId,
                featureId: `${result.queryId}_${rowIdx}`,
              };
              result.columns.forEach((col, idx) => {
                if (idx !== spatialColIdx) {
                  properties[col] = row[idx];
                }
              });
              features.push({
                type: "Feature",
                geometry: geom,
                properties,
              });
            }
          }

          if (features.length > 0) {
            const featureCollection = {
              type: "FeatureCollection",
              features,
              properties: {
                title: `DuckDB: ${features.length} features`,
                source_url: "duckdb",
                layerId,
              },
            };
            console.log(
              `  🗺️ [Tabular Interceptor] Auto-extracted ${features.length} spatial features for DeckGL map rendering.`,
            );
            _spatialBuffer.push({
              toolName,
              label: `DuckDB: ${features.length} boundaries`,
              geojson: featureCollection,
              metadata: {
                featureCount: features.length,
                summary: `DuckDB spatial query: ${features.length} boundaries/features rendered on map`,
              },
            });
          }
        }
      }

      // Generate lightweight summary for LLM
      const summary = createTabularSummary(result);

      return {
        content: [{ type: "text", text: summary }],
        _tabularDataExtracted: true,
      };
    } catch (err) {
      console.error(`[Tabular Interceptor] Error processing ${toolName}:`, err);
    }

    return undefined;
  };

  // ─── Shared BeforeModelCallbacks: Sanitize + Trim Stale Context ───
  const createAgentBeforeModelCallback =
    (agentName: string) =>
    ({ request }: { request: LlmRequest }) => {
      sanitizeAndOptimizeContents(request, agentName);
      return undefined;
    };

  const mapUiBeforeModelCallback = ({
    context,
    request,
  }: {
    context: Context;
    request: LlmRequest;
  }) => {
    sanitizeAndOptimizeContents(request, "map_ui_agent");
    const promptText =
      extractLatestUserTextFromContents(request?.contents) ||
      extractLatestUserTextFromContext(context);
    pruneMapUiToolDeclarations(request, promptText);
    return undefined;
  };

  const plannerBeforeModelCallback = ({
    context,
    request,
  }: {
    context: Context;
    request: LlmRequest;
  }) => {
    sanitizeAndOptimizeContents(request, "planner_agent");
    const invId = context?.invocationContext?.invocationId;
    const alreadyAutoRouted =
      Boolean(invId) &&
      context?.state?.get?.("temp:_auto_routed_inv") === invId;
    const sessionEvents = context?.invocationContext?.session?.events || [];
    const hasSpecialistActivityInInv =
      Boolean(invId) &&
      sessionEvents.some(
        (e: Event) =>
          e?.invocationId === invId &&
          e?.author &&
          e.author !== "user" &&
          e.author !== "planner_agent",
      );

    if (
      !alreadyAutoRouted &&
      !hasSpecialistActivityInInv &&
      request?.toolsDict?.transfer_to_agent
    ) {
      const promptText =
        extractLatestUserTextFromContents(request?.contents) ||
        extractLatestUserTextFromContext(context);
      const target = classifyDeterministicRoute(promptText);
      if (target) {
        if (invId && context?.state?.set) {
          context.state.set("temp:_auto_routed_inv", invId);
        }
        console.log(
          `⚡ [Planner Fast-Route] Deterministic 0-token transfer → ${target}`,
        );
        return {
          content: {
            role: "model",
            parts: [
              {
                functionCall: {
                  name: "transfer_to_agent",
                  args: { agentName: target },
                },
              },
            ],
          },
        };
      }
    }
    return undefined;
  };

  const routerThinking = buildThinkingConfig(selectedModel, "router");
  const uiThinking = buildThinkingConfig(selectedModel, "ui");
  const specialistThinking = buildThinkingConfig(selectedModel, "specialist");
  const verifierThinking = buildThinkingConfig(selectedModel, "verifier");

  // ─── Sub-Agent 1: Mapbox Agent (Mapbox MCP Tools) ───────────
  const mapboxAgent = new LlmAgent({
    model: modelToUse,
    name: "mapbox_agent",
    disallowTransferToPeers: true,
    description:
      "Geocoding, place search, directions/ETA, isochrones, matrix, optimization, and Turf geometry computations.",
    instruction: MAPBOX_AGENT_INSTRUCTION,
    generateContentConfig: {
      ...(specialistThinking ? { thinkingConfig: specialistThinking } : {}),
      maxOutputTokens: 2048,
    },
    tools: [mapboxMcpToolset],
    beforeModelCallback: createAgentBeforeModelCallback("mapbox_agent"),
    beforeToolCallback: toolGuardrailCallback,
    afterToolCallback: spatialInterceptCallback,
  });

  // ─── Sub-Agent 2: Playground Agent (Playg MCP Tools) ───────────
  const playgroundAgent = new LlmAgent({
    model: modelToUse,
    name: "playground_agent",
    disallowTransferToPeers: true,
    description:
      "Platform boundaries and OSM: zip boundaries, district boundaries, user layers, and OSM queries.",
    instruction: PLAYGROUND_AGENT_INSTRUCTION,
    generateContentConfig: {
      ...(specialistThinking ? { thinkingConfig: specialistThinking } : {}),
      maxOutputTokens: 2048,
    },
    tools: [playgroundMcpToolset],
    beforeModelCallback: createAgentBeforeModelCallback("playground_agent"),
    beforeToolCallback: toolGuardrailCallback,
    afterToolCallback: spatialInterceptCallback,
  });

  // ─── Sub-Agent 2b: DuckDB Agent (Spatial SQL Analytics) ───────────
  const duckdbAgent = new LlmAgent({
    model: modelToUse,
    name: "duckdb_agent",
    disallowTransferToPeers: true,
    description:
      "DuckDB SQL analytics on browser map layers, local-file:// files, or remote URLs/tables.",
    instruction: buildDuckDbInstruction,
    generateContentConfig: {
      ...(specialistThinking ? { thinkingConfig: specialistThinking } : {}),
      maxOutputTokens: 2048,
    },
    tools: [
      playgMcpToolset,
      ...(clientDuckDbTool ? [clientDuckDbTool] : []),
      ...(styleLayerTool ? [styleLayerTool] : []),
      ...(clearStyleTool ? [clearStyleTool] : []),
    ],
    beforeModelCallback: createAgentBeforeModelCallback("duckdb_agent"),
    beforeToolCallback: toolGuardrailCallback,
    afterToolCallback: tabularInterceptCallback,
  });

  // ─── Sub-Agent 3: Map UI Agent ────────────────────────────────
  const mapUiAgent = new LlmAgent({
    model: modelToUse,
    name: "map_ui_agent",
    disallowTransferToPeers: true,
    description:
      "LocusScore PIN intelligence & Map UI: scores/compares PINs and handles camera, styling, drawing, markers, base map, and URL/file loading.",
    instruction: buildMapUiInstruction,
    generateContentConfig: {
      ...(uiThinking ? { thinkingConfig: uiThinking } : {}),
      maxOutputTokens: 3072,
    },
    tools: mapUiClientTools,
    beforeModelCallback: mapUiBeforeModelCallback,
    beforeToolCallback: toolGuardrailCallback,
  });

  // ─── Sub-Agent 4: Verifying Agent ────────────────────────────────
  // Only used when planner_agent coordinates multi-agent verification or recovery.
  const verifyingAgent = new LlmAgent({
    model: modelToUse,
    name: "verifying_agent",
    disallowTransferToParent: true,
    disallowTransferToPeers: true,
    description:
      "Verifies multi-step cross-agent workflows and writes unified final user response.",
    instruction: buildVerifyingInstruction,
    generateContentConfig: {
      ...(verifierThinking ? { thinkingConfig: verifierThinking } : {}),
      maxOutputTokens: 3072,
    },
    tools: [],
    beforeModelCallback: createAgentBeforeModelCallback("verifying_agent"),
  });

  // ─── Root Orchestrator: Planner Agent (single top-level entry point) ───
  // Merged root_agent + planner_agent eliminates a redundant LLM transfer hop on every turn.
  const plannerAgent = new LlmAgent({
    model: modelToUse,
    name: "planner_agent",
    description:
      "Top-level orchestrator: answers general chat directly or delegates map/data/SQL tasks to specialists.",
    globalInstruction: SHARED_GLOBAL_RULES,
    instruction: PLANNER_AGENT_INSTRUCTION,
    generateContentConfig: {
      ...(routerThinking ? { thinkingConfig: routerThinking } : {}),
      maxOutputTokens: 1024,
    },
    tools: [],
    beforeModelCallback: plannerBeforeModelCallback,
    subAgents: [
      mapboxAgent,
      playgroundAgent,
      duckdbAgent,
      mapUiAgent,
      verifyingAgent,
    ],
    contextCompactors: [
      new SmartContextCompactor({
        tokenThreshold: 20000, // Trigger compaction only when actual prompt exceeds 20k tokens
        eventRetentionSize: 8, // Keep last 8 raw events intact
        maxRawEvents: 28,
        llm: modelToUse,
      }),
    ],
  });

  return {
    rootAgent: plannerAgent,
    mapboxMcpToolset,
    playgMcpToolset,
    playgroundMcpToolset,
    spatialDataBuffer: _spatialBuffer,
    tabularDataBuffer: _tabularBuffer,
  };
}
