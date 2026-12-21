import { NextRequest } from "next/server";
import {
  Runner,
  InMemorySessionService,
  getSessionServiceFromUri,
  DatabaseSessionService,
  InMemoryArtifactService,
  InMemoryMemoryService,
  BaseSessionService,
  stringifyContent,
  isCompactedEvent,
} from "@google/adk";
import { createUserContent, GoogleGenAI } from "@google/genai";
import { cookies } from "next/headers";
import { createClient } from "@/utils/supabase/server";
import { resolveRequestUserContext } from "@/utils/supabase/admin";
import { createADKAgent } from "@/agents/adkAgent";
import {
  extractJsonFromTextBlock,
  type SpatialDataBuffer,
} from "@/agents/utils/spatialDataInterceptor";
import type { TabularDataBuffer } from "@/agents/utils/tabularDataInterceptor";
import type { MapCommand } from "@/stores/useMapStore";
import {
  normalizeToGeoJSON,
  fetchAndNormalizeSpatialUrl,
} from "@/utils/spatialNormalizer";
import { callMCPProcess } from "@/app/api/mcp/handlers/mapboxHandler";
import { resetToolCallCounters } from "@/agents/utils/toolGuardrail";
import {
  ADK_REQUEST_CONFIRMATION_TOOL,
  classifyTypedConfirmationReply,
  extractPermissionDetailsFromAdkCall,
  findPendingAdkToolConfirmation,
  parseLegacyPermissionResponseText,
} from "@/lib/permissionUtils";
import {
  SupabaseSessionService,
  createTurnSessionBuffer,
} from "@/services/supabaseSessionService";
import { ADK_STREAM_EVENT, getAdkStreamChannelName } from "@/lib/adkStreamProtocol";
import { isSimpleLocalFileLoadPrompt } from "@/lib/adkLocalFileFastPath";
import {
  createAgentTraceEvent,
  extractToolErrorInfo,
  summarizeToolArgs,
  summarizeToolCallsForTrace,
} from "@/lib/agentTraceUtils";
import type {
  AgentEventInfo,
  AgentFailureTrace,
  PermissionRequestPayload,
  PermissionResolutionSummary,
  ToolConfirmationResponsePayload,
  TurnTraceStatus,
} from "@/types/mcp.types";

export const dynamic = "force-dynamic";
export const maxDuration = 300;

const PLAYGROUND_TOOL_NAMES = new Set([
  "get_zip_data",
  "get_district_data",
  "get_user_layers",
  "get_osm_query",
  "run_osm_query",
]);

const DUCKDB_TOOL_NAMES = new Set([
  "run_duck_db_queries",
  "run_client_duckdb_query",
  "map_style_layer",
  "map_clear_layer_style",
]);

function buildTurnTitleFromPrompt(lastMessage: string): string {
  let generatedTitle = "Geospatial Analysis";
  try {
    const cleanText = lastMessage
      .replace(/\[ACTIVE_MAP_LAYERS\][\s\S]*?\[\/ACTIVE_MAP_LAYERS\]/g, "")
      .replace(/\[ATTACHED_BOUNDARY_CONTEXT\][\s\S]*?\[\/ATTACHED_BOUNDARY_CONTEXT\]/g, "")
      .replace(/\[ATTACHED_LOCAL_FILES\][\s\S]*?\[\/ATTACHED_LOCAL_FILES\]/g, "")
      .replace(/\[MAP_SQL_CONTEXT\][\s\S]*?\[\/MAP_SQL_CONTEXT\]/g, "")
      .replace(/\[PERMISSION_RESPONSE:[^\]]+\]/g, "")
      .replace(/[#*`_~]/g, "")
      .trim();
    const firstLine = cleanText.split(/[.\n?!]/)[0].trim();
    const words = firstLine.split(/\s+/).filter(Boolean).slice(0, 5);
    if (words.length > 0) {
      generatedTitle = words
        .map((w: string) => w.charAt(0).toUpperCase() + w.slice(1).toLowerCase())
        .join(" ");
    }
    if (generatedTitle.length > 35) {
      generatedTitle = generatedTitle.slice(0, 35) + "...";
    }
  } catch {
    generatedTitle = lastMessage.slice(0, 25);
  }
  return generatedTitle || "Geospatial Analysis";
}

function buildFallbackChatText({
  agentErrors,
  attachedFileLines,
  commandsToSend,
  tabularCount,
  lastSuppressedIncomplete,
}: {
  agentErrors: { agent: string; code: string; message: string }[];
  attachedFileLines: string[];
  commandsToSend: MapCommand[];
  tabularCount: number;
  lastSuppressedIncomplete: string;
}): string {
  if (agentErrors.length > 0 && commandsToSend.length === 0 && tabularCount === 0) {
    const errorBullets = agentErrors
      .map((e) => `- **${e.agent}** (\`${e.code}\`): ${e.message}`)
      .join("\n");
    return `⚠️ **Unable to get AI response:**\n\n${errorBullets}`;
  }

  const lines: string[] = [];
  if (attachedFileLines.length > 0) {
    const names = attachedFileLines
      .map((f) => `\`${f.split("/").pop() || f}\``)
      .join(", ");
    lines.push(`Loaded local file reference ${names} for browser processing.`);
  }
  if (tabularCount > 0 || commandsToSend.some((c) => c.type === "RUN_CLIENT_DUCKDB_QUERY")) {
    lines.push("Executed the DuckDB SQL query in your browser — check the **Query Results Panel** for rows.");
  }
  const mapActions = commandsToSend.filter(
    (c) => c.type !== "RUN_CLIENT_DUCKDB_QUERY" && c.type !== "REQUEST_PERMISSION",
  );
  if (mapActions.length > 0) {
    lines.push(`Applied ${mapActions.length} map update action${mapActions.length > 1 ? "s" : ""} on your map.`);
  }
  if (agentErrors.length > 0) {
    lines.push(
      `\n> ⚠️ **Note:** ${agentErrors.map((e) => `${e.agent}: ${e.message}`).join("; ")}`,
    );
  }

  if (lines.length > 0) {
    return lines.join("\n\n");
  }
  return lastSuppressedIncomplete || "";
}

function extractMissingToolFromError(msg: string): string | null {
  const match = msg.match(/Function\s+([^\s]+)\s+is not found in the toolsDict/i);
  return match?.[1] ?? null;
}

function isDesignatedToolOwner(agentName: string, toolName: string | null): boolean {
  if (!agentName || !toolName) return false;
  if (agentName === "playground_agent") return PLAYGROUND_TOOL_NAMES.has(toolName);
  if (agentName === "duckdb_agent") return DUCKDB_TOOL_NAMES.has(toolName);
  if (agentName === "map_ui_agent") {
    return (
      toolName.startsWith("map_") ||
      toolName === "score_pincode_locus" ||
      toolName === "compare_pincodes_locus_score"
    );
  }
  if (agentName === "mapbox_agent") {
    return (
      !PLAYGROUND_TOOL_NAMES.has(toolName) &&
      !DUCKDB_TOOL_NAMES.has(toolName) &&
      !toolName.startsWith("map_") &&
      toolName !== "score_pincode_locus" &&
      toolName !== "compare_pincodes_locus_score"
    );
  }
  return false;
}

const createMcpResourceResolver = (mcpToolsetRef?: any) => async (uri: string) => {
  try {
    console.log("🔍 [ADK Route] Resolving MCP resource URI:", uri);
    let mcpResult: any;
    
    const clients = mcpToolsetRef?.mcpSessionManager?.getActiveSessions?.() || [];
    const localClient = clients[0];
    
    if (localClient) {
      console.log("⚡ [ADK Route] Using local MCP client from toolset");
      mcpResult = await localClient.readResource({ uri });
    } else {
      console.log("⚡ [ADK Route] Using global MCP client via callMCPProcess");
      mcpResult = await callMCPProcess("resources/read", { uri });
    }

    console.log(
      "🔍 [ADK Route] MCP readResource Result:",
      JSON.stringify(mcpResult, null, 2),
    );
    if (
      mcpResult &&
      Array.isArray(mcpResult.contents) &&
      mcpResult.contents.length > 0
    ) {
      const item = mcpResult.contents[0];
      let rawContent = item.text;
      if (!rawContent && item.blob) {
        rawContent = Buffer.from(item.blob, "base64").toString("utf-8");
      }
      console.log(
        `✅ [ADK Route] Resource content retrieved (length: ${rawContent?.length || 0})`,
      );
      return rawContent;
    } else {
      console.warn("⚠️ [ADK Route] MCP result has empty contents:", mcpResult);
    }
  } catch (e) {
    console.error("❌ [ADK Route] Failed to resolve MCP resource:", uri, e);
  }
  return null;
};

// Server-wide singletons for ADK state persistence across requests & HMR reloads
const globalForADK = globalThis as unknown as {
  adkSessionService?: BaseSessionService;
  adkArtifactService?: InMemoryArtifactService;
  adkMemoryService?: InMemoryMemoryService;
};

const initSessionService = (): BaseSessionService => {
  const supabaseUrl = process.env.NEXT_PUBLIC_SUPABASE_URL;
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;

  if (supabaseUrl && supabaseKey) {
    try {
      console.log("🗄️ [ADK] Initializing SupabaseSessionService (Supabase Cloud DB)...");
      return new SupabaseSessionService();
    } catch (err) {
      console.warn("⚠️ [ADK] Failed to initialize SupabaseSessionService, falling back:", err);
    }
  }

  const dbUri = process.env.ADK_SESSION_DB_URI;

  if (dbUri && (dbUri.startsWith("postgresql://") || dbUri.startsWith("postgres://"))) {
    try {
      console.log(`🗄️ [ADK] Initializing DatabaseSessionService (PostgreSQL)...`);
      // eslint-disable-next-line @typescript-eslint/no-require-imports
      const { PostgreSqlDriver } = require("@mikro-orm/postgresql");
      return new DatabaseSessionService({
        clientUrl: dbUri,
        driver: PostgreSqlDriver,
        pool: {
          min: 0,
          max: 4,
          acquireTimeoutMillis: 15000,
          idleTimeoutMillis: 10000,
        },
      });
    } catch (err) {
      console.warn("⚠️ [ADK] Failed to initialize DatabaseSessionService for Postgres:", err);
      return new InMemorySessionService();
    }
  }

  const isServerlessRuntime = Boolean(
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.AWS_EXECUTION_ENV ||
      process.env.VERCEL,
  );
  if (!dbUri && isServerlessRuntime) {
    console.warn(
      "⚠️ [ADK] Supabase env vars unavailable in serverless runtime; using InMemorySessionService instead of local SQLite.",
    );
    return new InMemorySessionService();
  }

  const fallbackUri = dbUri || "sqlite://mapsense_adk.sqlite";
  try {
    console.log(`🗄️ [ADK] Initializing SessionService (${fallbackUri})...`);
    return getSessionServiceFromUri(fallbackUri);
  } catch (err) {
    console.warn(
      "⚠️ [ADK] Could not initialize DatabaseSessionService, falling back to InMemorySessionService:",
      err,
    );
    return new InMemorySessionService();
  }
};

export const globalSessionService =
  globalForADK.adkSessionService ?? initSessionService();
const globalArtifactService =
  globalForADK.adkArtifactService ?? new InMemoryArtifactService();
const globalMemoryService =
  globalForADK.adkMemoryService ?? new InMemoryMemoryService();

// Persist singletons on globalThis across both dev and production warm lambdas
globalForADK.adkSessionService = globalSessionService;
globalForADK.adkArtifactService = globalArtifactService;
globalForADK.adkMemoryService = globalMemoryService;

// Same map as in the existing chat route
const CLIENT_TOOL_COMMAND_MAP: Record<string, MapCommand["type"]> = {
  map_zoom_in: "ZOOM_IN",
  map_zoom_out: "ZOOM_OUT",
  map_set_zoom: "SET_ZOOM",
  map_rotate: "ROTATE",
  map_reset_rotation: "RESET_ROTATION",
  map_fly_to: "FLY_TO",
  map_fit_bounds: "FIT_BOUNDS",
  map_set_base: "SET_BASE_MAP",
  map_toggle_3d: "TOGGLE_3D",
  map_clear_layers: "CLEAR_MAP",
  map_toggle_layer: "TOGGLE_LAYER",
  map_add_marker: "ADD_MARKER",
  map_remove_marker: "REMOVE_MARKER",
  map_move_marker: "MOVE_MARKER",
  map_draw_point: "DRAW_POINT",
  map_draw_line: "DRAW_LINE",
  map_draw_polygon: "DRAW_POLYGON",
  map_draw_circle: "DRAW_CIRCLE",
  map_draw_rectangle: "DRAW_RECTANGLE",
  map_edit_geometry: "EDIT_GEOMETRY",
  map_delete_geometry: "DELETE_GEOMETRY",
  map_simplify_geometry: "SIMPLIFY_GEOMETRY",
  map_buffer_geometry: "BUFFER_GEOMETRY",
  map_add_geojson: "ADD_GEOJSON",
  map_load_url: "LOAD_URL",
  map_split_polygon: "SPLIT_POLYGON",
  map_merge_polygons: "MERGE_POLYGONS",
  map_select_layer: "SELECT_LAYER",
  request_user_permission: "REQUEST_PERMISSION",
  run_client_duckdb_query: "RUN_CLIENT_DUCKDB_QUERY",
  map_style_layer: "STYLE_LAYER",
  map_clear_layer_style: "CLEAR_LAYER_STYLE",
  compare_pincodes_locus_score: "COMPARE_PINCODES",
  score_pincode_locus: "SCORE_PINCODE",
};

export async function POST(req: NextRequest) {
  const encoder = new TextEncoder();
  let bodyData;
  try {
    bodyData = await req.json();
  } catch (e) {
    return new Response(JSON.stringify({ error: "Invalid JSON body" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (!bodyData || typeof bodyData !== "object" || Array.isArray(bodyData)) {
    return new Response(JSON.stringify({ error: "Request body must be a JSON object" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const {
    messages,
    apiKey,
    modelId,
    provider,
    sessionId: requestedSessionId,
    requestId,
    toolConfirmationResponse,
  } = bodyData as {
    messages: any[];
    apiKey?: string;
    modelId?: string;
    provider?: string;
    sessionId?: string;
    requestId?: string;
    toolConfirmationResponse?: ToolConfirmationResponsePayload;
  };
  if (!messages || !Array.isArray(messages) || messages.length === 0) {
    return new Response(JSON.stringify({ error: "Missing messages" }), {
      status: 400,
      headers: { "Content-Type": "application/json" },
    });
  }

  const effectiveApiKey =
    (apiKey && typeof apiKey === "string" && apiKey.trim()) ||
    process.env.GEMINI_API_KEY ||
    "";

  if (!effectiveApiKey) {
    return new Response(
      JSON.stringify({
        error: "API key is required. Please set your API key in Settings or configure GEMINI_API_KEY in .env.local.",
      }),
      { status: 400, headers: { "Content-Type": "application/json" } }
    );
  }

  const selectedModelId =
    typeof modelId === "string" && modelId.trim()
      ? modelId.trim()
      : "gemini-3.5-flash-lite";

  let supabase: ReturnType<typeof createClient>;
  let user: { id: string; email?: string } | null = null;
  let isImpersonating = false;
  try {
    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);
    if (ctx) {
      supabase = ctx.supabase;
      user = ctx.actor;
      isImpersonating = ctx.isImpersonating;
    } else {
      supabase = createClient(cookieStore);
      user = null;
    }
  } catch (authErr: any) {
    console.error("[ADK Chat Auth Error]", authErr);
    return new Response(
      JSON.stringify({
        error: authErr?.message || "Failed to verify user session",
      }),
      {
        status: 500,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  if (!user) {
    return new Response(JSON.stringify({ error: "Unauthorized" }), {
      status: 401,
      headers: { "Content-Type": "application/json" },
    });
  }

  if (isImpersonating) {
    return new Response(
      JSON.stringify({
        error: "Account switch view is read-only. Exit view-as mode to send messages.",
      }),
      {
        status: 403,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  const userId = user.email || user.id;

  const sessionId = requestedSessionId || "default_adk_session";

  // Get and normalize the latest user message before creating ADK Content
  const rawLastEntry = messages[messages.length - 1];
  const rawLastContent = rawLastEntry?.content;
  const lastMessage =
    typeof rawLastContent === "string"
      ? rawLastContent
      : Array.isArray(rawLastContent)
        ? rawLastContent
            .map((part: any) =>
              typeof part === "string" ? part : part?.text || "",
            )
            .join("")
        : "";

  if (!lastMessage.trim() && !toolConfirmationResponse) {
    return new Response(
      JSON.stringify({ error: "Latest message content is empty or invalid" }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  let userContent: ReturnType<typeof createUserContent>;
  try {
    userContent = createUserContent(
      lastMessage.trim() || toolConfirmationResponse?.selectedOption || "Confirm",
    );
  } catch (contentErr: any) {
    return new Response(
      JSON.stringify({
        error: contentErr?.message || "Invalid user message content",
      }),
      {
        status: 400,
        headers: { "Content-Type": "application/json" },
      },
    );
  }

  let realtimeChannel: ReturnType<typeof supabase.channel> | null = null;
  if (typeof requestId === "string" && requestId.trim()) {
    try {
      realtimeChannel = supabase.channel(
        getAdkStreamChannelName(requestId.trim()),
      );
    } catch (rtErr: any) {
      console.warn(
        "⚠️ [ADK Route] Failed to create Supabase Realtime channel (falling back to HTTP stream only):",
        rtErr?.message || rtErr,
      );
      realtimeChannel = null;
    }
  }

  let isStreamClosed = false;

  const stream = new ReadableStream({
    cancel() {
      isStreamClosed = true;
    },
    async start(controller) {
      let eventSeq = 0;
      let broadcastChain: Promise<unknown> = Promise.resolve();

      const safeCloseStream = () => {
        if (isStreamClosed) return;
        isStreamClosed = true;
        try {
          controller.close();
        } catch {}
      };

      const sendEvent = (data: any) => {
        const payload = { ...data, seq: ++eventSeq };
        if (!isStreamClosed) {
          try {
            controller.enqueue(encoder.encode(JSON.stringify(payload) + "\n"));
          } catch {
            isStreamClosed = true;
          }
        }

        // Mirror live progress events via Supabase Realtime HTTP Broadcast so
        // platforms that buffer SSR HTTP streams (like AWS Amplify Hosting)
        // still push real-time status, agent_event, and stream chunks to the client.
        if (realtimeChannel && data?.type !== "result") {
          const serialized = JSON.stringify(payload);
          if (serialized.length < 200_000) {
            broadcastChain = broadcastChain
              .then(() => realtimeChannel.httpSend(ADK_STREAM_EVENT, payload))
              .catch((broadcastErr: any) => {
                console.warn(
                  "⚠️ [ADK Route] Realtime broadcast failed:",
                  broadcastErr?.message || broadcastErr,
                );
              });
          }
        }
      };

      let mcpToolsetsToClose: Array<{ close?: () => Promise<void> }> = [];
      let mcpToolsetRef: any = null;
      const turnStartTime = Date.now();
      const clientRequestId =
        typeof requestId === "string" && requestId.trim() ? requestId.trim() : undefined;
      const turnSessionService = createTurnSessionBuffer(globalSessionService);
      let activeSession: any = null;
      let activeTitle: string | undefined;
      let turnInvocationId = crypto.randomUUID();
      let hasCapturedAdkInvocationId = false;
      let userEventPersistedInTurn = false;
      const collectedAgentEvents: AgentEventInfo[] = [];
      const collectedFailureTraces: AgentFailureTrace[] = [];

      const recordAgentEvent = (evtInfo: AgentEventInfo) => {
        const enriched: AgentEventInfo = {
          ...evtInfo,
          timestamp: evtInfo.timestamp ?? Date.now(),
        };
        collectedAgentEvents.push(enriched);
        sendEvent({ type: "agent_event", event: enriched });
      };

      const recordFailureTrace = (
        failure: Omit<AgentFailureTrace, "id" | "timestamp"> & { timestamp?: number },
      ) => {
        const entry: AgentFailureTrace = {
          id: `fail_${crypto.randomUUID().slice(0, 8)}`,
          invocationId: turnInvocationId,
          timestamp: failure.timestamp ?? Date.now(),
          ...failure,
        };
        collectedFailureTraces.push(entry);
        return entry;
      };

      try {
        // Fast-path pure browser local-file load requests so deployed serverless environments
        // (AWS Amplify WEB_COMPUTE ~28-30s limit) never stall across 6-7 sequential LLM hops.
        const pureLocalCheck = isSimpleLocalFileLoadPrompt(lastMessage);
        if (pureLocalCheck.isPureLoad) {
          const fileLines = pureLocalCheck.fileLines;
          const labels = fileLines.map(
            (f) => f.split("/").pop()?.replace(/\.[^/.]+$/, "") || "Local Layer",
          );
          sendEvent({
            type: "status",
            message: `Loading ${labels.join(", ")} in browser...`,
          });

          const userIds = [user.email, user.id].filter(Boolean) as string[];
          let session = await turnSessionService.getSession({
            appName: "MapsenseADK",
            userId: userIds.join(","),
            sessionId,
          });

          if (!session || (session.events && session.events.length === 0)) {
            const firstBase =
              fileLines[0]?.split("/").pop()?.slice(0, 28) || "Local File Layer";
            activeTitle = `Load ${firstBase}`.slice(0, 35);
            if (!session) {
              session = await turnSessionService.createSession({
                appName: "MapsenseADK",
                userId,
                sessionId,
                state: { title: activeTitle },
                skipExistenceCheck: true,
              });
            } else if (!session.state?.title) {
              await turnSessionService.appendEvent({
                session,
                event: {
                  id: crypto.randomUUID(),
                  invocationId: turnInvocationId,
                  timestamp: Date.now(),
                  actions: { stateDelta: { title: activeTitle } },
                } as any,
              });
            }
          }
          activeSession = session;

          await turnSessionService.appendEvent({
            session,
            event: {
              id: crypto.randomUUID(),
              invocationId: turnInvocationId,
              timestamp: Date.now(),
              author: "user",
              content: userContent,
              actions: {},
            } as any,
          });
          userEventPersistedInTurn = true;

          const fastCommands: MapCommand[] = fileLines.map((filePath, idx) => ({
            type: "LOAD_URL",
            payload: {
              url: filePath,
              label: labels[idx],
            },
          }));
          fastCommands.push({ type: "FIT_BOUNDS", payload: {} });

          const fastToolCalls = fastCommands
            .filter((c) => c.type === "LOAD_URL")
            .map((c) => ({
              toolName: "map_load_url",
              arguments: c.payload,
              result: { status: "scheduled" },
            }));

          for (const tc of fastToolCalls) {
            recordAgentEvent({
              agentName: "fast_path",
              type: "tool_call",
              description: `🛠️ Loaded local file \`${tc.arguments?.label || tc.arguments?.url || "file"}\``,
              toolName: tc.toolName,
              argsSummary: summarizeToolArgs(tc.arguments),
            });
          }
          recordAgentEvent({
            agentName: "fast_path",
            type: "completion",
            description: "✅ Scheduled local file layer load",
          });

          const fileListMd = fileLines
            .map((f) => `\`${f.split("/").pop() || f}\``)
            .join(", ");
          const responseText = `Loaded ${fileListMd} in your browser and fitted the map view to the dataset.\n\nYou can inspect rows in the **Query Results Panel** (for CSV/Parquet) or ask questions / run DuckDB SQL on this layer.`;

          await turnSessionService.appendEvent({
            session,
            event: {
              id: crypto.randomUUID(),
              invocationId: turnInvocationId,
              timestamp: Date.now(),
              author: "model",
              content: { role: "model", parts: [{ text: responseText }] },
              actions: {},
            } as any,
          });

          const durationMs = Date.now() - turnStartTime;
          turnSessionService.enqueueTraceEvent(
            session,
            createAgentTraceEvent({
              invocationId: turnInvocationId,
              kind: "agent_trace",
              trace: {
                invocationId: turnInvocationId,
                clientRequestId,
                status: "success",
                modelId: "fast_path",
                durationMs,
                startedAt: turnStartTime,
                completedAt: Date.now(),
                userPromptPreview: lastMessage.slice(0, 140),
                assistantText: responseText,
                agentEvents: collectedAgentEvents,
                toolCalls: summarizeToolCallsForTrace(fastToolCalls),
                usage: {
                  promptTokenCount: 0,
                  candidatesTokenCount: 0,
                  totalTokenCount: 0,
                },
                errors: [],
              },
            }),
          );
          await turnSessionService.flush(session);

          sendEvent({ type: "stream", message: responseText });
          sendEvent({ type: "status", message: "Finalizing response..." });
          sendEvent({
            type: "result",
            data: {
              invocationId: turnInvocationId,
              clientRequestId,
              traceStatus: "success",
              durationMs,
              modelId: "fast_path",
              content: { text: responseText, commands: [] },
              toolCalls: fastToolCalls,
              clientToolCommands: fastCommands,
              attachedFiles: fileLines,
              usage: {
                promptTokenCount: 0,
                candidatesTokenCount: 0,
                totalTokenCount: 0,
              },
              title: activeTitle,
            },
          });
          return;
        }

        sendEvent({ type: "status", message: "Initializing ADK Agent..." });

        // Reset per-request tool call counters to prevent stale limits across requests
        resetToolCallCounters();

        // Shared buffer: afterToolCallback in agents writes intercepted spatial data here
        const spatialBuffer: SpatialDataBuffer = [];
        // Shared buffer: tabular DuckDB query results intercepted here
        const tabularBuffer: TabularDataBuffer = [];
        const {
          rootAgent,
          mapboxMcpToolset,
          playgMcpToolset,
          playgroundMcpToolset,
          spatialDataBuffer,
          tabularDataBuffer,
        } =
          await createADKAgent(
            effectiveApiKey,
            lastMessage,
            spatialBuffer,
            tabularBuffer,
            selectedModelId,
          );
        mcpToolsetRef = mapboxMcpToolset;
        mcpToolsetsToClose = [
          mapboxMcpToolset,
          playgMcpToolset,
          playgroundMcpToolset,
        ].filter(Boolean) as Array<{ close?: () => Promise<void> }>;
        
        const resolveMcpResource = createMcpResourceResolver(mcpToolsetRef);

        const runner = new Runner({
          appName: "MapsenseADK",
          agent: rootAgent,
          sessionService: turnSessionService,
          artifactService: globalArtifactService,
          memoryService: globalMemoryService,
        });
        console.log("runner testing-v0001", runner);

        const userIds = [user.email, user.id].filter(Boolean) as string[];
        let session = await turnSessionService.getSession({
          appName: runner.appName,
          userId: userIds.join(","),
          sessionId: sessionId,
        });

        if (!session) {
          activeTitle = buildTurnTitleFromPrompt(lastMessage);
          session = await turnSessionService.createSession({
            appName: runner.appName,
            userId: userId,
            sessionId: sessionId,
            state: { title: activeTitle },
            skipExistenceCheck: true,
          });
        } else if (session.events && session.events.length === 0 && !session.state?.title) {
          activeTitle = buildTurnTitleFromPrompt(lastMessage);
          await turnSessionService.appendEvent({
            session,
            event: {
              id: crypto.randomUUID(),
              invocationId: turnInvocationId,
              timestamp: Date.now(),
              actions: {
                stateDelta: { title: activeTitle },
              },
            } as any,
          });
        }
        activeSession = session;

        const clientToolCommands: MapCommand[] = [];
        const toolCallsMade: any[] = [];
        const agentErrors: { agent: string; code: string; message: string }[] = [];
        let pendingPermissionRequest: PermissionRequestPayload | undefined;
        let resolvedConfirmationInfo: PermissionResolutionSummary | undefined;
        let finalResponseText = "";
        let lastSuppressedIncomplete = "";
        let finalUsage = {
          promptTokenCount: 0,
          candidatesTokenCount: 0,
          totalTokenCount: 0,
        };

        const enqueueClientMapCommand = async (
          toolName: string,
          args: Record<string, any>,
        ) => {
          const commandType = CLIENT_TOOL_COMMAND_MAP[toolName];
          if (
            !commandType ||
            toolName === "request_user_permission" ||
            toolName === ADK_REQUEST_CONFIRMATION_TOOL
          ) {
            return;
          }

          if (toolName === "map_load_url" && typeof args?.url === "string") {
            const urlArg = args.url.trim();
            const labelArg =
              typeof args?.label === "string" && args.label.trim().length > 0
                ? args.label.trim()
                : urlArg.split("/").pop()?.replace(/\.[^/.]+$/, "") || "External Data";

            if (urlArg.startsWith("local-file://")) {
              sendEvent({
                type: "status",
                message: `Loading local file ${labelArg} in browser...`,
              });
              clientToolCommands.push({
                type: "LOAD_URL",
                payload: {
                  url: urlArg,
                  label: labelArg,
                },
              });
            } else {
              try {
                sendEvent({
                  type: "status",
                  message: `Fetching external spatial data...`,
                });

                const finalGeojson = await fetchAndNormalizeSpatialUrl(
                  urlArg,
                  labelArg,
                  { resolveMcpResource },
                );

                if (finalGeojson) {
                  clientToolCommands.push({
                    type: "ADD_GEOJSON",
                    payload: {
                      geojson: finalGeojson,
                      label: labelArg,
                    },
                  });
                }
              } catch (e: any) {
                const msg = e instanceof Error ? e.message : String(e);
                console.error("Failed to fetch URL in backend route:", e);
                agentErrors.push({
                  agent: "route",
                  code: "FETCH_FAILED",
                  message: `Failed to load spatial data from URL: ${msg}`,
                });
                recordAgentEvent({
                  agentName: "route",
                  type: "error",
                  description: `❌ Failed to load URL: ${msg.substring(0, 120)}`,
                  toolName: "map_load_url",
                  errorCode: "FETCH_FAILED",
                  errorMessage: msg,
                  status: "error",
                });
                recordFailureTrace({
                  agentName: "route",
                  phase: "spatial_fetch",
                  errorCode: "FETCH_FAILED",
                  message: `Failed to load spatial data from URL: ${msg}`,
                  toolName: "map_load_url",
                  toolArgsSummary: summarizeToolArgs({ url: urlArg, label: labelArg }),
                  stack: e instanceof Error ? e.stack?.slice(0, 1000) : undefined,
                  recoverable: true,
                });
              }
            }
          } else if (toolName === "map_add_geojson" && args?.geojson) {
            const finalGeojson = normalizeToGeoJSON(
              args.geojson,
              (args.label as string) || "Custom Layer",
            );
            if (finalGeojson) {
              clientToolCommands.push({
                type: "ADD_GEOJSON",
                payload: {
                  geojson: finalGeojson,
                  label: (args.label as string) || "Custom Layer",
                },
              });
            }
          } else if (toolName === "map_style_layer") {
            let layerIndex = args.layerIndex;
            if (typeof layerIndex === "string") {
              const parsed = parseInt(layerIndex.replace(/\D/g, ""), 10);
              layerIndex = isNaN(parsed) ? 0 : parsed;
            } else if (typeof layerIndex !== "number") {
              layerIndex = 0;
            }
            let styleObj = args.style;
            if (typeof styleObj === "string") {
              try {
                styleObj = JSON.parse(styleObj);
              } catch {}
            }
            if (!styleObj || typeof styleObj !== "object") {
              const { layerIndex: _idx, ...rest } = args;
              styleObj = rest;
            }
            clientToolCommands.push({
              type: "STYLE_LAYER",
              payload: {
                layerIndex,
                style: styleObj,
                ...args,
              },
            });
          } else if (toolName === "run_client_duckdb_query") {
            const queryText =
              args.queryText || args.query || args.sql || args.sqlQuery || args.query_text || "";
            clientToolCommands.push({
              type: "RUN_CLIENT_DUCKDB_QUERY",
              payload: {
                ...args,
                queryText,
              },
            });
          } else {
            clientToolCommands.push({
              type: commandType,
              payload: args || {},
            });
          }
        };

        sendEvent({ type: "status", message: "Agent is thinking..." });

        // ─── ADK Native Tool Confirmation Resolution ─────────────────
        // Inspect session events for an unanswered `adk_request_confirmation` call.
        // When present, construct the exact ADK `FunctionResponse` so ADK's
        // `RequestConfirmationLlmRequestProcessor` deterministically resumes or cancels.
        const pendingConfirmation = findPendingAdkToolConfirmation(session.events || []);
        const legacyPerm = parseLegacyPermissionResponseText(lastMessage);
        const typedReplyConfirmation =
          !toolConfirmationResponse && !legacyPerm && pendingConfirmation
            ? classifyTypedConfirmationReply(
                lastMessage,
                pendingConfirmation.toolConfirmation?.payload as
                  | { options?: string[]; confirmOption?: string; declineOption?: string }
                  | undefined,
              )
            : null;

        let currentInput: any | undefined = userContent;
        let skipRunnerDueToStaleConfirmation = false;

        if (pendingConfirmation) {
          const isStructuredResponse = typeof toolConfirmationResponse?.confirmed === "boolean";
          const isLegacyResponse = Boolean(legacyPerm);
          const isExplicitTypedConfirmation = typedReplyConfirmation !== null;

          if (isStructuredResponse || isLegacyResponse || isExplicitTypedConfirmation) {
            const confirmed = isStructuredResponse
              ? Boolean(toolConfirmationResponse!.confirmed)
              : isLegacyResponse
                ? Boolean(legacyPerm!.confirmed)
                : Boolean(typedReplyConfirmation);
            const selectedOption = isStructuredResponse
              ? String(
                  toolConfirmationResponse!.selectedOption ||
                    (confirmed ? "Yes, proceed" : "No, cancel"),
                )
              : isLegacyResponse
                ? legacyPerm!.option
                : lastMessage.trim();

            resolvedConfirmationInfo = {
              confirmationId: pendingConfirmation.confirmationCallId,
              toolName: pendingConfirmation.originalFunctionCall?.name,
              confirmed,
              selectedOption,
            };

            currentInput = {
              role: "user",
              parts: [
                {
                  functionResponse: {
                    id: pendingConfirmation.confirmationCallId,
                    name: ADK_REQUEST_CONFIRMATION_TOOL,
                    response: {
                      confirmed,
                      payload: {
                        ...(pendingConfirmation.toolConfirmation?.payload || {}),
                        ...(toolConfirmationResponse?.payload || {}),
                        selectedOption,
                      },
                    },
                  },
                },
              ],
            };
            console.log(
              `🔑 [ADK Route] Resuming ADK confirmation (${pendingConfirmation.confirmationCallId}) for "${resolvedConfirmationInfo.toolName}" | confirmed=${confirmed}`,
            );
          } else {
            // User dismissed the confirmation modal and moved to a new unrelated request.
            // Cleanly close the dangling originalFunctionCall so Gemini history stays valid.
            const dismissInvocationId = crypto.randomUUID();
            const nowTs = Date.now();
            await turnSessionService.appendEvent({
              session,
              event: {
                id: crypto.randomUUID(),
                invocationId: dismissInvocationId,
                timestamp: nowTs,
                author: "user",
                content: {
                  role: "user",
                  parts: [
                    {
                      functionResponse: {
                        id: pendingConfirmation.confirmationCallId,
                        name: ADK_REQUEST_CONFIRMATION_TOOL,
                        response: {
                          confirmed: false,
                          payload: {
                            ...(pendingConfirmation.toolConfirmation?.payload || {}),
                            selectedOption: "Dismissed",
                            dismissed: true,
                          },
                        },
                      },
                    },
                  ],
                },
                actions: {},
              } as any,
            });
            if (pendingConfirmation.originalFunctionCall?.id) {
              await turnSessionService.appendEvent({
                session,
                event: {
                  id: crypto.randomUUID(),
                  invocationId: dismissInvocationId,
                  timestamp: nowTs + 1,
                  author: pendingConfirmation.author || "map_ui_agent",
                  content: {
                    role: "user",
                    parts: [
                      {
                        functionResponse: {
                          id: pendingConfirmation.originalFunctionCall.id,
                          name:
                            pendingConfirmation.originalFunctionCall.name ||
                            "guarded_tool",
                          response: {
                            status: "CANCELLED_BY_USER",
                            cancelled: true,
                            message:
                              "Previous confirmation was dismissed by the user.",
                          },
                        },
                      },
                    ],
                  },
                  actions: {},
                } as any,
              });
            }
            console.log(
              `ℹ️ [ADK Route] Auto-closed unanswered confirmation (${pendingConfirmation.confirmationCallId}) before handling new user prompt.`,
            );
          }
        } else if (toolConfirmationResponse) {
          // Stale or duplicate confirmation click after already resolved
          skipRunnerDueToStaleConfirmation = true;
          finalResponseText = toolConfirmationResponse.confirmed
            ? "This confirmation request has already been processed."
            : "This confirmation request was already closed. No changes were made.";
          sendEvent({ type: "stream", message: finalResponseText });
        }

        let retryCount = 0;
        const maxRetries = 2;
        let fatalToolUnavailable = false;
        let lastActiveAgent = "unknown_agent";

        while (!skipRunnerDueToStaleConfirmation) {
          let routingErrorDetected = false;
          let emptyOutputErrorDetected = false;
          let failedAgent = "";
          let failedMessage = "";

          try {
            console.log("runner testing-v0001", runner);
          for await (const event of runner.runAsync({
            userId: session.userId,
            sessionId: session.id,
            newMessage: currentInput,
          })) {
          if (!hasCapturedAdkInvocationId && event.invocationId) {
            turnInvocationId = event.invocationId;
            hasCapturedAdkInvocationId = true;
            userEventPersistedInTurn = true;
          }
          // Ignore internal context compaction events generated by TokenBasedContextCompactor
          if (isCompactedEvent(event) || (event as any).isCompacted) {
            console.log(`ℹ️ [ADK Route] Skipping internal context compaction event (${event.id || "compacted"})`);
            continue;
          }

          const agentName = event.author;
          if (agentName && agentName !== "user") {
            lastActiveAgent = agentName;
          }

          console.log(
            `\n======================================================`,
          );
          console.log(`🔄 [ADK Flow] Current Active Agent: ${agentName}`);
          console.log(`======================================================`);

          // Process parts of the event
          if (event.content?.parts) {
            for (const part of event.content.parts) {
              if (part.text) {
                console.log(
                  `💬 [ADK Flow - ${agentName}] generated text:`,
                  part.text.substring(0, 100).replace(/\n/g, " ") +
                    (part.text.length > 100 ? "..." : ""),
                );
              }

              if (part.functionCall) {
                const call = part.functionCall;
                if (call.name === ADK_REQUEST_CONFIRMATION_TOOL) {
                  const permPayload = extractPermissionDetailsFromAdkCall(
                    call,
                    event.invocationId,
                  );
                  pendingPermissionRequest = permPayload;

                  const origCallId = (call.args as any)?.originalFunctionCall?.id;
                  const pausedMatch = toolCallsMade.find(
                    (t) =>
                      (origCallId && t.callId === origCallId) ||
                      (t.toolName === permPayload.for_tool && t.result === null),
                  );
                  if (pausedMatch) {
                    pausedMatch.result = {
                      status: "AWAITING_CONFIRMATION",
                      confirmationId: permPayload.confirmationId,
                    };
                  }

                  console.log(
                    `🛡️ [ADK Flow - ${agentName}] paused for ADK confirmation on "${permPayload.for_tool}" (id: ${permPayload.confirmationId})`,
                  );

                  sendEvent({
                    type: "status",
                    message: `Waiting for confirmation: ${permPayload.title}`,
                  });

                  recordAgentEvent({
                    agentName: agentName || "guardrail",
                    type: "info",
                    description: `🛡️ Confirmation required for \`${permPayload.for_tool}\``,
                    toolName: permPayload.for_tool,
                  });

                  clientToolCommands.push({
                    type: "REQUEST_PERMISSION",
                    payload: permPayload,
                  });
                } else {
                  console.log(
                    `🛠️ [ADK Flow - ${agentName}] called tool: ${call.name}`,
                  );

                  sendEvent({
                    type: "status",
                    message: `Executing tool: ${call.name}`,
                  });

                  if (agentName && agentName !== "user") {
                    recordAgentEvent({
                      agentName,
                      type: "tool_call",
                      description: `🛠️ Called tool \`${call.name}\``,
                      toolName: call.name,
                      argsSummary: summarizeToolArgs(call.args),
                    });
                  }

                  toolCallsMade.push({
                    callId: call.id,
                    toolName: call.name,
                    arguments: call.args,
                    result: null,
                    ...(agentName ? { _agentName: agentName } : {}),
                  });
                }
              }

              if (part.functionResponse) {
                const res = part.functionResponse;
                let match = toolCallsMade.find(
                  (t) =>
                    (res.id && t.callId === res.id) ||
                    (t.toolName === res.name && t.result === null),
                );
                if (match) {
                  match.result = res.response;
                } else if (res.name && res.name !== ADK_REQUEST_CONFIRMATION_TOOL) {
                  const resumedArgs =
                    (res.response as any)?.args ||
                    (pendingConfirmation?.originalFunctionCall?.id === res.id
                      ? pendingConfirmation?.originalFunctionCall?.args
                      : undefined) ||
                    {};
                  match = {
                    callId: res.id,
                    toolName: res.name,
                    arguments: resumedArgs,
                    result: res.response,
                    ...(agentName ? { _agentName: agentName } : {}),
                  };
                  toolCallsMade.push(match);

                  const isCancelled = (res.response as any)?.status === "CANCELLED_BY_USER";
                  recordAgentEvent({
                    agentName: agentName || "guardrail",
                    type: isCancelled ? "info" : "tool_call",
                    description: isCancelled
                      ? `🚫 Cancelled \`${res.name}\` (declined by user)`
                      : `🛠️ Executed confirmed tool \`${res.name}\``,
                    toolName: res.name,
                    argsSummary: summarizeToolArgs(resumedArgs),
                  });
                }

                // Queue client map commands ONLY when tool execution actually succeeded
                const respObj = res.response as Record<string, any> | undefined;
                if (
                  res.name &&
                  CLIENT_TOOL_COMMAND_MAP[res.name] &&
                  respObj?._type === "client_tool_call" &&
                  respObj?.status !== "AWAITING_CONFIRMATION" &&
                  respObj?.status !== "CANCELLED_BY_USER" &&
                  respObj?.status !== "BLOCKED" &&
                  !respObj?.isError
                ) {
                  const effectiveArgs =
                    (respObj.args && typeof respObj.args === "object"
                      ? respObj.args
                      : match?.arguments) || {};
                  await enqueueClientMapCommand(res.name, effectiveArgs);
                }

                const toolErrorInfo = res.name
                  ? extractToolErrorInfo(res.name, res.response)
                  : null;
                if (toolErrorInfo) {
                  const failingAgent =
                    match?._agentName || agentName || lastActiveAgent || "unknown_agent";
                  recordAgentEvent({
                    agentName: failingAgent,
                    type: "error",
                    description: `❌ Tool \`${res.name}\` ${toolErrorInfo.status === "blocked" ? "blocked" : "failed"}: ${toolErrorInfo.errorMessage.slice(0, 120)}`,
                    toolName: res.name,
                    errorCode: toolErrorInfo.errorCode,
                    errorMessage: toolErrorInfo.errorMessage,
                    status: toolErrorInfo.status,
                  });
                  recordFailureTrace({
                    agentName: failingAgent,
                    phase:
                      toolErrorInfo.status === "blocked" ? "guardrail" : "tool_execution",
                    errorCode: toolErrorInfo.errorCode,
                    message: toolErrorInfo.errorMessage,
                    toolName: res.name,
                    toolArgsSummary: summarizeToolArgs(match?.arguments),
                    recoverable: true,
                  });
                }

                // ─── Spatial Data: Check if afterToolCallback already intercepted ───
                // If _spatialDataExtracted flag is present, the data was already captured
                // by the afterToolCallback and stored in spatialBuffer. Skip heavy extraction.
                if (
                  res.response &&
                  (res.response as any)._spatialDataExtracted
                ) {
                  console.log(
                    `⚡ [ADK Route] Spatial data already intercepted for ${res.name} — skipping route-level extraction.`,
                  );
                } else if (res.response) {
                  // Fallback: Legacy extraction for tools without afterToolCallback
                  // Safety: Never run fallback raw extraction on run_osm_query or get_zip_data
                  if (res.name === "run_osm_query" || res.name === "get_zip_data") {
                    console.log(
                      `🛡️ [ADK Route] Skipping fallback extraction for ${res.name} to prevent unclipped external points.`,
                    );
                    continue;
                  }
                  console.log(
                    `📦 [ADK Route] functionResponse for tool: ${res.name} (no interception — fallback extraction)`,
                  );

                  let norm: any = null;

                  // Try structured content
                  if ((res.response as any).structuredContent) {
                    norm = normalizeToGeoJSON(
                      (res.response as any).structuredContent,
                      res.name || "Mapbox Data",
                    );
                  }

                  // Try MCP content blocks
                  if (!norm && Array.isArray((res.response as any).content)) {
                    for (const block of (res.response as any).content) {
                      if (norm) break;
                      if (
                        block.type === "text" &&
                        typeof block.text === "string"
                      ) {
                        const trimmed = block.text.trim();
                        const embeddedJson = extractJsonFromTextBlock(trimmed);
                        if (embeddedJson) {
                          norm = normalizeToGeoJSON(
                            embeddedJson,
                            res.name || "Mapbox Data",
                          );
                        }
                        const mapboxUriMatch = trimmed.match(
                          /mapbox:\/\/temp\/[^\s"']+/,
                        );
                        if (!norm && mapboxUriMatch) {
                          norm = await fetchAndNormalizeSpatialUrl(
                            mapboxUriMatch[0],
                            "Mapbox Layer",
                            { resolveMcpResource },
                          );
                        }
                        const httpUrlMatch = trimmed.match(
                          /https:\/\/api\.mapbox\.com\/[^\s"']+/,
                        );
                        if (!norm && httpUrlMatch) {
                          norm = await fetchAndNormalizeSpatialUrl(
                            httpUrlMatch[0],
                            "Mapbox Layer",
                            { resolveMcpResource },
                          );
                        }
                      }
                      if (block.type === "resource" && block.resource) {
                        if (block.resource.text) {
                          norm = normalizeToGeoJSON(
                            block.resource.text,
                            res.name || "Mapbox Data",
                          );
                        } else if (block.resource.uri) {
                          norm = await fetchAndNormalizeSpatialUrl(
                            block.resource.uri,
                            "Mapbox Layer",
                            { resolveMcpResource },
                          );
                        }
                      }
                    }
                  }

                  // Try direct object
                  if (!norm) {
                    norm = normalizeToGeoJSON(res.response, "Mapbox Data");
                  }

                  if (norm?.features?.length > 0) {
                    console.log(
                      `🎯 [ADK Route] Fallback: Adding ${norm.features.length} features to clientToolCommands.`,
                    );
                    clientToolCommands.push({
                      type: "ADD_GEOJSON",
                      payload: {
                        geojson: norm,
                        label: res.name || "Mapbox Layer",
                      },
                    });
                  }
                }
              }
            }
          }

          // Accumulate or capture the final text (exclude thinking parts)
          if (event.content && event.content.role === "model") {
            let chunkText = "";
            for (const part of event.content.parts || []) {
              if (part.text && !(part as any).thought) chunkText += part.text;
            }
            if (chunkText) {
              console.log(
                `💬 [ADK Route] Model text from '${agentName}': ${chunkText.substring(0, 100)}...`,
              );
              // Internal agent coordination messages (like INCOMPLETE:) should not be shown while more work runs
              if (chunkText.trim().startsWith("INCOMPLETE:")) {
                lastSuppressedIncomplete = chunkText.trim().replace(/^INCOMPLETE:\s*/i, "");
                console.log(`⚠️ [ADK Route] Intercepted internal coordination signal from '${agentName}': ${chunkText}`);
              } else {
                const prefix =
                  finalResponseText.length > 0 &&
                  !finalResponseText.endsWith("\n")
                    ? "\n\n"
                    : "";
                finalResponseText += prefix + chunkText;
                sendEvent({ type: "stream", message: prefix + chunkText });
              }
            }
          }

          // Capture and stream agent-level errors (e.g., 429 Quota Exceeded, wrong-agent tool calls)
          const evt = event as any;
          if (evt.errorMessage) {
            let errorCode = evt.errorCode || "UNKNOWN_ERROR";
            console.error(
              `⚠️ [ADK Route] Agent Error from '${agentName}' (${errorCode}): ${evt.errorMessage}`,
            );

            if (evt.errorMessage.includes("is not found in the toolsDict")) {
              const missingTool = extractMissingToolFromError(evt.errorMessage);
              if (agentName && isDesignatedToolOwner(agentName, missingTool)) {
                // Specialist already owns this tool, so MCP failed to load it — do NOT re-route/retry
                fatalToolUnavailable = true;
                errorCode = "TOOL_UNAVAILABLE";
              } else {
                routingErrorDetected = true;
                failedAgent = agentName || "unknown_agent";
                failedMessage = evt.errorMessage;
              }
            }

            // Track error separately — don't pollute the success response text
            agentErrors.push({
              agent: agentName || "unknown_agent",
              code: errorCode,
              message: evt.errorMessage,
            });

            recordFailureTrace({
              agentName: agentName || "unknown_agent",
              phase: routingErrorDetected ? "routing" : "model_inference",
              errorCode,
              message: evt.errorMessage,
              recoverable: routingErrorDetected && !fatalToolUnavailable,
            });

            // Send a distinct agent_event for the error (not mixed into chat stream)
            recordAgentEvent({
              agentName: agentName || "unknown_agent",
              type: "error",
              description: `❌ Error: ${evt.errorMessage.substring(0, 120)}`,
              errorCode,
              errorMessage: evt.errorMessage,
              status: "error",
            });

            if (fatalToolUnavailable) {
              break;
            }
          }

          if (event.usageMetadata && agentName && agentName !== "user") {
            const tokens = event.usageMetadata.totalTokenCount;
            recordAgentEvent({
              agentName,
              type: "completion",
              description: `✅ Completed task (⚡ ${tokens} tokens)`,
              tokens,
            });
          }

          if (event.usageMetadata) {
            finalUsage.promptTokenCount +=
              event.usageMetadata.promptTokenCount || 0;
            finalUsage.candidatesTokenCount +=
              event.usageMetadata.candidatesTokenCount || 0;
            finalUsage.totalTokenCount +=
              event.usageMetadata.totalTokenCount || 0;
          }
        }
          } catch (adkError: any) {
            if (!hasCapturedAdkInvocationId && Array.isArray(session.events) && session.events.length > 0) {
              const lastEvt = session.events[session.events.length - 1];
              if (lastEvt?.invocationId) {
                turnInvocationId = lastEvt.invocationId;
                hasCapturedAdkInvocationId = true;
                userEventPersistedInTurn = true;
              }
            }
            const errMsg = adkError?.message || String(adkError);
            const errStack = adkError?.stack ? String(adkError.stack).slice(0, 1200) : undefined;
            console.error(`❌ [ADK Route] Runner error: ${errMsg}`);

            // Detect the specific "model output must contain either output text or tool calls" error
            if (errMsg.includes("model output") || errMsg.includes("both be empty") || errMsg.includes("cannot both be empty")) {
              emptyOutputErrorDetected = true;
              console.warn(`⚠️ [ADK Route] Empty model output detected — will retry if retries remain.`);
              recordFailureTrace({
                agentName: lastActiveAgent || "model",
                phase: "model_inference",
                errorCode: "EMPTY_OUTPUT_RETRY",
                message: errMsg,
                stack: errStack,
                recoverable: retryCount < maxRetries,
              });
            } else if (errMsg.includes("is not found in the toolsDict")) {
              const missingTool = extractMissingToolFromError(errMsg);
              const errCode = isDesignatedToolOwner(lastActiveAgent, missingTool)
                ? "TOOL_UNAVAILABLE"
                : "RUNNER_ERROR";
              if (errCode === "TOOL_UNAVAILABLE") {
                fatalToolUnavailable = true;
              } else {
                routingErrorDetected = true;
                failedAgent = lastActiveAgent;
                failedMessage = errMsg;
              }
              agentErrors.push({
                agent: lastActiveAgent,
                code: errCode,
                message: errMsg.substring(0, 300),
              });
              recordFailureTrace({
                agentName: lastActiveAgent,
                phase: errCode === "TOOL_UNAVAILABLE" ? "tool_execution" : "routing",
                errorCode: errCode,
                message: errMsg,
                toolName: missingTool || undefined,
                stack: errStack,
                recoverable: !fatalToolUnavailable && retryCount < maxRetries,
              });
              recordAgentEvent({
                agentName: lastActiveAgent,
                type: "error",
                description: `❌ Error: ${errMsg.substring(0, 120)}`,
                errorCode: errCode,
                errorMessage: errMsg,
                status: "error",
              });
            } else {
              // For other thrown errors, track and break
              agentErrors.push({
                agent: lastActiveAgent || "adk_runner",
                code: "RUNNER_ERROR",
                message: errMsg.substring(0, 300),
              });
              recordFailureTrace({
                agentName: lastActiveAgent || "adk_runner",
                phase: "model_inference",
                errorCode: "RUNNER_ERROR",
                message: errMsg,
                stack: errStack,
                recoverable: false,
              });
              recordAgentEvent({
                agentName: lastActiveAgent || "adk_runner",
                type: "error",
                description: `❌ Runner Error: ${errMsg.substring(0, 120)}`,
                errorCode: "RUNNER_ERROR",
                errorMessage: errMsg,
                status: "error",
              });
            }
          }

        if (fatalToolUnavailable) {
          break;
        }

        if ((routingErrorDetected || emptyOutputErrorDetected) && retryCount < maxRetries) {
          retryCount++;
          if (emptyOutputErrorDetected) {
            console.log(`⚠️ [ADK Route] Empty model output — retrying with nudge (Retry ${retryCount})`);
            currentInput = {
              parts: [{ text: `The previous model response was empty (no text and no tool calls). Please re-read the user's request and respond with either a text answer or the appropriate tool call. Do not return an empty response.` }]
            };
            sendEvent({ type: "stream", message: `\n\n> 🔄 *Model returned empty response, retrying...*\n\n` });
          } else {
            console.log(`⚠️ [ADK Route] Routing error detected, injecting correction message (Retry ${retryCount})`);
            currentInput = {
              parts: [{ text: `SYSTEM ERROR: The previous action failed because agent "${failedAgent}" tried to call a tool it doesn't have (${failedMessage}). Planner: Please immediately route this task to the CORRECT agent.` }]
            };
            sendEvent({ type: "stream", message: `\n\n> 🔄 *System correcting routing error...*\n\n` });
          }
          continue;
        } else {
          // If emptyOutputErrorDetected and no retries left, add a user-facing error
          if (emptyOutputErrorDetected && retryCount >= maxRetries) {
            agentErrors.push({
              agent: "model",
              code: "EMPTY_OUTPUT",
              message: "The AI model returned an empty response after retries. This can happen due to context overload or API issues. Please try again with a simpler prompt.",
            });
            recordFailureTrace({
              agentName: "model",
              phase: "model_inference",
              errorCode: "EMPTY_OUTPUT",
              message: "The AI model returned an empty response after retries.",
              recoverable: false,
            });
            if (!finalResponseText.trim()) {
              finalResponseText = "⚠️ The AI model returned an empty response. This can happen when the context is too large or the API is under load. Please try your request again.";
            }
          }
          break;
        }
      } // end while

      // ─── Deterministic Zero-Hallucination Guard ───────────────────────────
      // If a required specialist tool failed (e.g. missing in toolsDict or 401)
      // and NO spatial/tabular/data tool succeeded, discard any LLM-hallucinated
      // coordinates or fake "route displayed" claims.
      const CAMERA_UI_TOOLS = new Set([
        "transfer_to_agent",
        "map_fly_to",
        "map_fit_bounds",
        "map_zoom_in",
        "map_zoom_out",
        "map_set_zoom",
        "map_rotate",
        "map_reset_rotation",
      ]);
      const hasSuccessfulDataTool = toolCallsMade.some(
        (t) =>
          t.result != null &&
          !(t.result as any)?.isError &&
          !CAMERA_UI_TOOLS.has(String(t.toolName || "")),
      );
      const hasBlockingToolError =
        fatalToolUnavailable ||
        agentErrors.some(
          (e) =>
            e.code === "TOOL_UNAVAILABLE" ||
            e.message.includes("is not found in the toolsDict") ||
            e.message.includes("Unauthorized") ||
            e.message.includes("401"),
        );

      if (
        hasBlockingToolError &&
        !hasSuccessfulDataTool &&
        spatialDataBuffer.length === 0 &&
        tabularDataBuffer.length === 0
      ) {
        const loadDetail = (mcpToolsetRef as any)?.lastLoadError
          ? `\n\n**Diagnostic:** ${(mcpToolsetRef as any).lastLoadError}`
          : "";
        const errorLines = agentErrors
          .map((e) => `- **${e.agent}**: ${e.message}`)
          .join("\n");
        finalResponseText =
          `⚠️ **Unable to complete your request — required spatial/data tool could not be executed.**\n\n` +
          `${errorLines}${loadDetail}\n\n` +
          `No location, route, or map layer was fetched or rendered.`;
        clientToolCommands.length = 0;
        recordFailureTrace({
          agentName: "route",
          phase: "guardrail",
          errorCode: "ZERO_HALLUCINATION_GUARD",
          message: "Blocked response and cleared map commands because required spatial/data tool failed.",
          diagnostic: (mcpToolsetRef as any)?.lastLoadError || undefined,
          recoverable: false,
        });
      }

      // ─── Process Spatial Data Buffer (from afterToolCallback interception) ───
        // This data was extracted at the agent level and never went through the LLM.
        if (spatialDataBuffer.length > 0) {
          console.log(
            `\n🚀 [ADK Route] Processing ${spatialDataBuffer.length} intercepted spatial data items from buffer...`,
          );

          // If COMPARE_PINCODES or SCORE_PINCODE command is already queued, attach precomputed layers to it
          // and avoid emitting redundant ADD_GEOJSON commands which cause 8 layers (double layers) on the map!
          const compareCmd = clientToolCommands.find((c) => c.type === "COMPARE_PINCODES");
          if (compareCmd) {
            const compareItems = spatialDataBuffer.filter((i) => i.toolName === "compare_pincodes_locus_score" && i.geojson);
            if (compareItems.length > 0) {
              compareCmd.payload = {
                ...compareCmd.payload,
                precomputedLayers: compareItems.map((i) => i.geojson),
              };
              console.log(`  🎯 [ADK Route] Attached ${compareItems.length} precomputed layers to COMPARE_PINCODES command.`);
            }
          }

          const scoreCmd = clientToolCommands.find((c) => c.type === "SCORE_PINCODE");
          if (scoreCmd) {
            const scoreItems = spatialDataBuffer.filter((i) => i.toolName === "score_pincode_locus" && i.geojson);
            if (scoreItems.length > 0) {
              scoreCmd.payload = {
                ...scoreCmd.payload,
                precomputedLayers: scoreItems.map((i) => i.geojson),
              };
              console.log(`  🎯 [ADK Route] Attached ${scoreItems.length} precomputed layers to SCORE_PINCODE command.`);
            }
          }

          let addedSpatialLayer = false;

          for (const item of spatialDataBuffer) {
            // Deduplication: Skip emitting ADD_GEOJSON for tools that have dedicated command handling
            if (item.toolName === "compare_pincodes_locus_score" && compareCmd) {
              console.log(`  ⏭️ [ADK Route] Skipping duplicate ADD_GEOJSON for ${item.label} (handled by COMPARE_PINCODES).`);
              continue;
            }
            if (item.toolName === "score_pincode_locus" && scoreCmd) {
              console.log(`  ⏭️ [ADK Route] Skipping duplicate ADD_GEOJSON for ${item.label} (handled by SCORE_PINCODE).`);
              continue;
            }

            // Handle unresolved mapbox:// URIs (need route-level MCP resolver)
            if (
              !item.geojson &&
              item.metadata.summary?.startsWith("mapbox_uri:")
            ) {
              const uri = item.metadata.summary.replace("mapbox_uri:", "");
              console.log(`  🔗 Resolving mapbox URI: ${uri}`);
              try {
                const resolved = await fetchAndNormalizeSpatialUrl(
                  uri,
                  item.label,
                  { resolveMcpResource },
                );
                if (resolved?.features?.length > 0) {
                  clientToolCommands.push({
                    type: "ADD_GEOJSON",
                    payload: { geojson: resolved, label: item.label },
                  });
                  addedSpatialLayer = true;
                  console.log(
                    `  ✅ Resolved and added ${resolved.features.length} features from ${uri}`,
                  );
                }
              } catch (e) {
                console.error(`  ❌ Failed to resolve mapbox URI: ${uri}`, e);
              }
            } else if (item.geojson?.features?.length > 0) {
              // Already normalized GeoJSON — add or merge directly
              const existingCmd = clientToolCommands.find(
                (cmd) =>
                  cmd.type === "ADD_GEOJSON" &&
                  cmd.payload?.label === item.label,
              );
              if (existingCmd && existingCmd.payload?.geojson?.features) {
                const existingFeatures = existingCmd.payload.geojson.features;
                const seen = new Set(
                  existingFeatures.map(
                    (f: any) =>
                      `${f.properties?.name || ""}_${f.geometry?.coordinates?.join(",")}`,
                  ),
                );
                const newToAdd = item.geojson.features.filter((f: any) => {
                  const key = `${f.properties?.name || ""}_${f.geometry?.coordinates?.join(",")}`;
                  return !seen.has(key);
                });
                existingCmd.payload.geojson.features.push(...newToAdd);
                addedSpatialLayer = true;
                console.log(
                  `  ✅ Merged ${newToAdd.length} features into existing command "${item.label}" (Total: ${existingCmd.payload.geojson.features.length})`,
                );
              } else {
                clientToolCommands.push({
                  type: "ADD_GEOJSON",
                  payload: { geojson: item.geojson, label: item.label },
                });
                addedSpatialLayer = true;
                console.log(
                  `  ✅ Added ${item.geojson.features.length} features from ${item.toolName} (buffer)`,
                );
              }
            }
          }

          if (
            addedSpatialLayer &&
            !clientToolCommands.some((c) =>
              ["FIT_BOUNDS", "FLY_TO", "SET_ZOOM", "ZOOM_IN", "ZOOM_OUT"].includes(c.type),
            )
          ) {
            clientToolCommands.push({ type: "FIT_BOUNDS", payload: {} });
          }
        }

        // Fallback: If no map command was emitted but user prompt contains a URL, try fetching & normalizing it directly
        // Skip .parquet and .csv files which cannot be parsed as GeoJSON
        const promptUrlMatch = lastMessage.match(/https?:\/\/[^\s"']+/i);
        const isIgnoredUrl = promptUrlMatch && (
          promptUrlMatch[0].toLowerCase().endsWith('.parquet') ||
          promptUrlMatch[0].toLowerCase().endsWith('.csv')
        );

        if (
          promptUrlMatch &&
          !isIgnoredUrl &&
          !clientToolCommands.some(
            (c) => c.type === "ADD_GEOJSON" || c.type === "LOAD_URL",
          )
        ) {
          try {
            sendEvent({
              type: "status",
              message: "Fetching URL provided in message...",
            });
            const norm = await fetchAndNormalizeSpatialUrl(
              promptUrlMatch[0],
              "User URL Layer",
              { resolveMcpResource },
            );
            if (norm && norm.features && norm.features.length > 0) {
              clientToolCommands.push({
                type: "ADD_GEOJSON",
                payload: { geojson: norm, label: "User URL Layer" },
              });
            }
          } catch (e: any) {
            const msg = e instanceof Error ? e.message : String(e);
            console.error("Failed to auto-fetch prompt URL:", e);
            agentErrors.push({
              agent: "route",
              code: "FETCH_FAILED",
              message: `Failed to auto-load URL from your message: ${msg}`,
            });
            recordFailureTrace({
              agentName: "route",
              phase: "spatial_fetch",
              errorCode: "FETCH_FAILED",
              message: `Failed to auto-load URL from your message: ${msg}`,
              toolArgsSummary: summarizeToolArgs({ url: promptUrlMatch[0] }),
              stack: e instanceof Error ? e.stack?.slice(0, 1000) : undefined,
              recoverable: true,
            });
          }
        }

        // ── Fallback: Ensure all files attached via [ATTACHED_LOCAL_FILES] are loaded & rendered ──
        const attachedFilesMatch = lastMessage.match(/\[ATTACHED_LOCAL_FILES\]([\s\S]*?)\[\/ATTACHED_LOCAL_FILES\]/i);
        let attachedFileLines: string[] = [];
        if (attachedFilesMatch && attachedFilesMatch[1]) {
          const fileLines = attachedFilesMatch[1]
            .split("\n")
            .map((l: string) => l.replace(/^[-*•\s]+/, "").trim())
            .filter((l: string) => l.length > 0);
          attachedFileLines = fileLines;

          // Ensure any client DuckDB query command knows about the attached files
          let hasClientDuckDbCommand = false;
          for (const cmd of clientToolCommands) {
            if (cmd.type === "RUN_CLIENT_DUCKDB_QUERY") {
              hasClientDuckDbCommand = true;
              cmd.payload = cmd.payload || {};
              if (!cmd.payload.attachedFiles || cmd.payload.attachedFiles.length === 0) {
                cmd.payload.attachedFiles = fileLines;
              }
            }
          }

          if (!hasClientDuckDbCommand) {
            for (const filePath of fileLines) {
              const lower = filePath.toLowerCase();
              const isJsonSpatial =
                lower.endsWith(".geojson") ||
                lower.endsWith(".json") ||
                lower.endsWith(".kml") ||
                lower.endsWith(".topojson");
              const isTabularSpatial =
                lower.endsWith(".parquet") ||
                lower.endsWith(".csv");

              if (!isJsonSpatial && !isTabularSpatial) continue;

              const baseName = filePath.split("/").pop()?.replace(/\.[^/.]+$/, "") || "Attached Layer";
              const isBrowserLocal = filePath.startsWith("local-file://");

              // Check if this file was already added to clientToolCommands
              const alreadyAdded = clientToolCommands.some(
                (c) =>
                  (c.type === "ADD_GEOJSON" &&
                    (c.payload?.label === baseName ||
                      c.payload?.label === filePath ||
                      c.payload?.geojson?._sourcePath === filePath)) ||
                  (c.type === "LOAD_URL" &&
                    (c.payload?.url === filePath || c.payload?.label === baseName)),
              );

              if (!alreadyAdded) {
                if (isTabularSpatial || isBrowserLocal) {
                  console.log(`🚀 [ADK Route] Auto-loading attached local file via client LOAD_URL: ${filePath}`);
                  sendEvent({
                    type: "status",
                    message: `Loading ${baseName} in browser...`,
                  });
                  clientToolCommands.push({
                    type: "LOAD_URL",
                    payload: {
                      url: filePath,
                      label: baseName,
                    },
                  });
                  if (!clientToolCommands.some((c) => c.type === "FIT_BOUNDS" || c.type === "FLY_TO")) {
                    clientToolCommands.push({ type: "FIT_BOUNDS", payload: {} });
                  }
                } else {
                  try {
                    console.log(`🚀 [ADK Route] Auto-loading attached spatial file: ${filePath}`);
                    sendEvent({
                      type: "status",
                      message: `Loading ${baseName} on map...`,
                    });
                    const norm = await fetchAndNormalizeSpatialUrl(filePath, baseName, { resolveMcpResource });
                    if (norm && norm.features && norm.features.length > 0) {
                      clientToolCommands.push({
                        type: "ADD_GEOJSON",
                        payload: {
                          geojson: norm,
                          label: baseName,
                        },
                      });
                      console.log(`  ✅ Added ${norm.features.length} features from attached file '${baseName}'`);
                    }
                  } catch (e: any) {
                    console.error(`Failed to auto-load attached file '${filePath}':`, e);
                  }
                }
              }
            }
          }
        }

        sendEvent({ type: "status", message: "Finalizing response..." });

        console.log(
          "📝 [ADK Route] finalResponseText length:",
          finalResponseText.length,
          "| Preview:",
          finalResponseText.substring(0, 150),
        );
        console.log(
          "🚀 [ADK Route] clientToolCommands count:",
          clientToolCommands.length,
        );
        if (agentErrors.length > 0) {
          console.warn(
            `⚠️ [ADK Route] ${agentErrors.length} agent error(s) detected:`,
            agentErrors.map((e) => `${e.agent}:${e.code}`).join(", "),
          );
        }

        // ─── Hold back non-permission commands when permission is pending ───
        const hasPermissionCmd = clientToolCommands.some((c) => c.type === "REQUEST_PERMISSION");
        const commandsToSend = hasPermissionCmd
          ? clientToolCommands.filter((c) => c.type === "REQUEST_PERMISSION")
          : clientToolCommands;

        if (hasPermissionCmd) {
          console.log(`🛡️ [ADK Route] Permission pending — holding back ${clientToolCommands.length - commandsToSend.length} non-permission commands.`);
        }

        if (!finalResponseText.trim()) {
          if (pendingPermissionRequest) {
            finalResponseText = `Confirmation required before executing \`${pendingPermissionRequest.for_tool}\`.`;
            sendEvent({ type: "stream", message: finalResponseText });
          } else {
            const fallbackText = buildFallbackChatText({
              agentErrors,
              attachedFileLines,
              commandsToSend,
              tabularCount: tabularDataBuffer.length,
              lastSuppressedIncomplete,
            });
            if (fallbackText) {
              finalResponseText = fallbackText;
              sendEvent({ type: "stream", message: fallbackText });
            }
          }
        }

        const sanitizedToolCalls = toolCallsMade.map((tc) => {
          const copy = { ...tc };
          delete copy._agentName;
          delete copy.callId;
          return copy;
        });
        const durationMs = Date.now() - turnStartTime;
        const hasBlockingFailure =
          hasBlockingToolError ||
          (!finalResponseText.trim() && commandsToSend.length === 0 && collectedFailureTraces.length > 0) ||
          agentErrors.some((e) => e.code !== "TOOL_ERROR");
        const traceStatus: TurnTraceStatus = hasBlockingFailure
          ? "error"
          : collectedFailureTraces.length > 0
            ? "partial_failure"
            : "success";

        // Ensure user prompt is recorded even if runner failed before appending user event
        if (!userEventPersistedInTurn && !skipRunnerDueToStaleConfirmation) {
          await turnSessionService.appendEvent({
            session,
            event: {
              id: crypto.randomUUID(),
              invocationId: turnInvocationId,
              timestamp: turnStartTime,
              author: "user",
              content: currentInput || userContent,
              actions: {},
            } as any,
          });
          userEventPersistedInTurn = true;
        }

        if (!skipRunnerDueToStaleConfirmation) {
          turnSessionService.enqueueTraceEvent(
            session,
            createAgentTraceEvent({
              invocationId: turnInvocationId,
              kind: traceStatus === "success" ? "agent_trace" : "failure_trace",
              trace: {
                invocationId: turnInvocationId,
                clientRequestId,
                status: traceStatus,
                modelId: selectedModelId,
                durationMs,
                startedAt: turnStartTime,
                completedAt: Date.now(),
                userPromptPreview: resolvedConfirmationInfo
                  ? resolvedConfirmationInfo.selectedOption
                  : lastMessage.slice(0, 140),
                assistantText: finalResponseText,
                agentEvents: collectedAgentEvents,
                toolCalls: summarizeToolCallsForTrace(sanitizedToolCalls),
                usage: finalUsage,
                errors: collectedFailureTraces,
                ...(pendingPermissionRequest ? { permissionRequest: pendingPermissionRequest } : {}),
                ...(resolvedConfirmationInfo ? { permissionResolution: resolvedConfirmationInfo } : {}),
              },
            }),
          );
        }

        await turnSessionService.flush(session);

        sendEvent({
          type: "result",
          data: {
            invocationId: turnInvocationId,
            clientRequestId,
            traceStatus,
            durationMs,
            modelId: selectedModelId,
            content: { text: finalResponseText, commands: [] },
            toolCalls: sanitizedToolCalls,
            clientToolCommands: commandsToSend,
            ...(pendingPermissionRequest ? { permissionRequest: pendingPermissionRequest } : {}),
            ...(resolvedConfirmationInfo ? { permissionResolution: resolvedConfirmationInfo } : {}),
            attachedFiles: attachedFileLines.length > 0 ? attachedFileLines : undefined,
            // Only send the final (last) query result to avoid cluttering the UI with intermediate retries
            queryResults: tabularDataBuffer.length > 0 ? [tabularDataBuffer[tabularDataBuffer.length - 1]] : undefined,
            usage: finalUsage,
            title: activeTitle,
            errors: agentErrors.length > 0 ? agentErrors : undefined,
            failureTraces: collectedFailureTraces.length > 0 ? collectedFailureTraces : undefined,
          },
        });
      } catch (err: any) {
        console.error("[ADK Chat Error]", err);
        const errMessage = err?.message || "Internal Server Error";
        const errStack = err?.stack ? String(err.stack).slice(0, 1200) : undefined;
        let traceSaved = false;

        try {
          const userIds = [user.email, user.id].filter(Boolean) as string[];
          if (!activeSession) {
            activeSession = await turnSessionService.getSession({
              appName: "MapsenseADK",
              userId: userIds.join(","),
              sessionId,
            });
            if (!activeSession) {
              activeTitle = buildTurnTitleFromPrompt(lastMessage);
              activeSession = await turnSessionService.createSession({
                appName: "MapsenseADK",
                userId,
                sessionId,
                state: { title: activeTitle },
                skipExistenceCheck: true,
              });
            }
          }

          if (!userEventPersistedInTurn) {
            await turnSessionService.appendEvent({
              session: activeSession,
              event: {
                id: crypto.randomUUID(),
                invocationId: turnInvocationId,
                timestamp: turnStartTime,
                author: "user",
                content: userContent,
                actions: {},
              } as any,
            });
            userEventPersistedInTurn = true;
          }

          const initFailure = recordFailureTrace({
            agentName: "adk_route",
            phase: "agent_init",
            errorCode: err?.code ? String(err.code) : "ROUTE_EXCEPTION",
            message: errMessage,
            stack: errStack,
            recoverable: false,
          });
          recordAgentEvent({
            agentName: "adk_route",
            type: "error",
            description: `❌ Fatal Error: ${errMessage.slice(0, 120)}`,
            errorCode: initFailure.errorCode,
            errorMessage: errMessage,
            status: "error",
          });

          const durationMs = Date.now() - turnStartTime;
          turnSessionService.enqueueTraceEvent(
            activeSession,
            createAgentTraceEvent({
              invocationId: turnInvocationId,
              kind: "failure_trace",
              trace: {
                invocationId: turnInvocationId,
                clientRequestId,
                status: "error",
                modelId: selectedModelId,
                durationMs,
                startedAt: turnStartTime,
                completedAt: Date.now(),
                userPromptPreview: lastMessage.slice(0, 140),
                assistantText: `### ⚠️ API Error\n\n${errMessage}`,
                agentEvents: collectedAgentEvents,
                toolCalls: [],
                errors: collectedFailureTraces,
              },
            }),
          );
          await turnSessionService.flush(activeSession);
          traceSaved = true;
        } catch (persistErr) {
          console.error("[ADK Chat Error] Failed to persist failure trace:", persistErr);
        }

        sendEvent({
          type: "error",
          message: errMessage,
          traceSaved,
          invocationId: turnInvocationId,
          clientRequestId,
        });
      } finally {
        await turnSessionService.flush().catch((flushErr) => {
          console.warn("[ADK Route] Final flush warning:", flushErr);
        });
        if (realtimeChannel) {
          try {
            await Promise.race([
              broadcastChain,
              new Promise((resolve) => setTimeout(resolve, 1500)),
            ]);
            await supabase.removeChannel(realtimeChannel);
          } catch {}
        }
        if (mcpToolsetsToClose.length > 0) {
          await Promise.allSettled(
            mcpToolsetsToClose.map(async (toolset) => {
              if (toolset && typeof toolset.close === "function") {
                try {
                  await toolset.close();
                } catch (e) {
                  console.error("Failed to close MCP Toolset", e);
                }
              }
            }),
          );
        }
        safeCloseStream();
      }
    },
  });

  return new Response(stream, {
    headers: {
      "Content-Type": "application/x-ndjson; charset=utf-8",
      "Cache-Control": "no-cache, no-transform",
      "X-Accel-Buffering": "no",
    },
  });
}
