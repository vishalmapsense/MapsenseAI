import type {
  AgentEventInfo,
  AgentFailureTrace,
  ChatMessage,
  MapActionTrace,
  MCPToolCall,
  PermissionMessageDetails,
  PermissionRequestPayload,
  PermissionResolutionSummary,
  TokenUsage,
  TurnTraceStatus,
  TurnTraceSummary,
} from "@/types/mcp.types";
import { cleanMessageContent, isInternalOrEmptyMessage } from "@/utils/messageCleaner";
import {
  ADK_REQUEST_CONFIRMATION_TOOL,
  extractPermissionDetailsFromAdkCall,
  getGuardedToolConfirmationMeta,
  parseLegacyPermissionResponseText,
} from "@/lib/permissionUtils";

export type TraceEventKind =
  | "agent_trace"
  | "failure_trace"
  | "map_actions"
  | "client_failure_trace";

export interface StoredAgentTracePayload {
  invocationId: string;
  clientRequestId?: string;
  status: TurnTraceStatus;
  modelId?: string;
  durationMs?: number;
  startedAt?: number;
  completedAt?: number;
  userPromptPreview?: string;
  assistantText?: string;
  agentEvents: AgentEventInfo[];
  toolCalls: MCPToolCall[];
  usage?: TokenUsage;
  errors: AgentFailureTrace[];
  permissionRequest?: PermissionRequestPayload;
  permissionResolution?: PermissionResolutionSummary;
}

export interface StoredMapActionsPayload {
  invocationId?: string;
  clientRequestId?: string;
  assistantMessageId?: string;
  status: TurnTraceStatus;
  executionMessages: string[];
  mapActions: MapActionTrace[];
  partialAgentEvents?: AgentEventInfo[];
  errors: AgentFailureTrace[];
  assistantErrorContent?: string;
  modelId?: string;
  durationMs?: number;
}

export interface StoredTraceEventRecord {
  id?: string;
  invocationId?: string;
  timestamp: number;
  source: "trace";
  _traceKind: TraceEventKind;
  trace?: StoredAgentTracePayload;
  mapActionsTrace?: StoredMapActionsPayload;
}

const MAX_STRING_LEN = 600;
const MAX_ARRAY_ITEMS = 12;
const MAX_OBJECT_KEYS = 20;

export function isTraceEvent(raw: unknown): raw is StoredTraceEventRecord {
  return Boolean(
    raw &&
      typeof raw === "object" &&
      typeof (raw as any)._traceKind === "string" &&
      ["agent_trace", "failure_trace", "map_actions", "client_failure_trace"].includes(
        (raw as any)._traceKind,
      ),
  );
}

/**
 * Produces a compact, JSON-safe summary of arbitrary tool arguments/results
 * so multi-megabyte GeoJSON or row payloads never bloat Supabase `events` rows.
 */
export function summarizeTraceValue(val: unknown, depth = 0): unknown {
  if (val === null || val === undefined) return val;
  if (typeof val === "number" || typeof val === "boolean") return val;
  if (typeof val === "string") {
    return val.length > MAX_STRING_LEN
      ? `${val.slice(0, MAX_STRING_LEN)}... (${val.length} chars)`
      : val;
  }
  if (depth >= 3) {
    if (Array.isArray(val)) return `[Array(${val.length})]`;
    if (typeof val === "object") return `[Object(${Object.keys(val as object).length} keys)]`;
    return String(val).slice(0, 120);
  }
  if (Array.isArray(val)) {
    const sliced = val.slice(0, MAX_ARRAY_ITEMS).map((item) => summarizeTraceValue(item, depth + 1));
    if (val.length > MAX_ARRAY_ITEMS) {
      sliced.push(`... +${val.length - MAX_ARRAY_ITEMS} more`);
    }
    return sliced;
  }
  if (typeof val === "object") {
    const obj = val as Record<string, unknown>;
    if (obj.type === "FeatureCollection" && Array.isArray(obj.features)) {
      return {
        type: "FeatureCollection",
        featureCount: obj.features.length,
        ...(obj._layerName ? { _layerName: obj._layerName } : {}),
      };
    }
    if (obj.type === "Feature" && obj.geometry) {
      return {
        type: "Feature",
        geometryType: (obj.geometry as any)?.type,
        properties: summarizeTraceValue(obj.properties, depth + 1),
      };
    }
    const out: Record<string, unknown> = {};
    const keys = Object.keys(obj);
    for (const k of keys.slice(0, MAX_OBJECT_KEYS)) {
      if (k === "coordinates" && Array.isArray(obj[k])) {
        out[k] = `[Coordinates(${(obj[k] as unknown[]).length})]`;
      } else {
        out[k] = summarizeTraceValue(obj[k], depth + 1);
      }
    }
    if (keys.length > MAX_OBJECT_KEYS) {
      out._truncatedKeys = keys.length - MAX_OBJECT_KEYS;
    }
    return out;
  }
  return String(val).slice(0, MAX_STRING_LEN);
}

export function summarizeToolArgs(args: unknown): Record<string, unknown> | undefined {
  if (!args || typeof args !== "object" || Array.isArray(args)) return undefined;
  return summarizeTraceValue(args, 0) as Record<string, unknown>;
}

export function summarizeToolCallsForTrace(toolCalls: MCPToolCall[]): MCPToolCall[] {
  return (toolCalls || []).map((tc) => ({
    toolName: tc.toolName,
    arguments: (summarizeTraceValue(tc.arguments || {}, 0) as Record<string, unknown>) || {},
    ...(tc.result !== undefined && tc.result !== null
      ? { result: summarizeTraceValue(tc.result, 0) }
      : {}),
    ...(tc.resourceUri ? { resourceUri: tc.resourceUri } : {}),
  }));
}

export function summarizeMapCommandPayload(cmd: {
  type: string;
  payload?: any;
}): Record<string, unknown> | undefined {
  const p = cmd?.payload;
  if (!p || typeof p !== "object") return undefined;
  const summary: Record<string, unknown> = {};
  if (typeof p.label === "string") summary.label = p.label;
  if (typeof p.url === "string") summary.url = summarizeTraceValue(p.url);
  if (typeof p.layerIndex === "number") summary.layerIndex = p.layerIndex;
  if (typeof p.pinCode === "string") summary.pinCode = p.pinCode;
  if (typeof p.pinCodeA === "string") summary.pinCodeA = p.pinCodeA;
  if (typeof p.pinCodeB === "string") summary.pinCodeB = p.pinCodeB;
  if (typeof p.sector === "string") summary.sector = p.sector;
  if (typeof p.queryText === "string") summary.queryText = summarizeTraceValue(p.queryText);
  if (typeof p.lat === "number") summary.lat = p.lat;
  if (typeof p.lng === "number") summary.lng = p.lng;
  if (typeof p.zoom === "number") summary.zoom = p.zoom;
  if (typeof p.base === "string") summary.base = p.base;
  if (typeof p.mode === "string") summary.mode = p.mode;
  if (p.geojson?.features && Array.isArray(p.geojson.features)) {
    summary.featureCount = p.geojson.features.length;
  }
  if (Array.isArray(p.precomputedLayers)) {
    summary.precomputedLayerCount = p.precomputedLayers.length;
  }
  if (p.style && typeof p.style === "object") {
    summary.styleType = p.style.type;
    if (p.style.field) summary.styleField = p.style.field;
  }
  if (Object.keys(summary).length === 0) {
    return summarizeTraceValue(p, 0) as Record<string, unknown>;
  }
  return summary;
}

/**
 * Inspects a tool's `functionResponse.response` payload for errors or guardrail blocks
 * so developers get full visibility into failed/blocked tool executions.
 */
export function extractToolErrorInfo(
  toolName: string,
  response: unknown,
): { errorCode: string; errorMessage: string; status: "error" | "blocked" } | null {
  if (!response || typeof response !== "object") return null;
  const res = response as Record<string, any>;

  const textBlocks: string[] = Array.isArray(res.content)
    ? res.content
        .filter((b: any) => b && typeof b.text === "string")
        .map((b: any) => b.text as string)
    : [];
  const joinedText = textBlocks.join("\n").trim();

  if (
    res.status === "blocked" ||
    /EXECUTION BLOCKED/i.test(joinedText) ||
    /PERMISSION_REQUIRED/i.test(String(res.code || ""))
  ) {
    return {
      errorCode: String(res.code || "EXECUTION_BLOCKED"),
      errorMessage:
        (typeof res.error === "string" && res.error) ||
        joinedText.slice(0, 600) ||
        `Tool '${toolName}' was blocked by guardrail`,
      status: "blocked",
    };
  }

  if (res.isError === true || res.status === "error" || typeof res.error === "string") {
    const rawMsg =
      (typeof res.error === "string" && res.error) ||
      (typeof res.message === "string" && res.message) ||
      joinedText ||
      `Tool '${toolName}' returned an error`;

    let errorCode = String(res.errorCode || res.code || "TOOL_ERROR");
    if (/401|unauthorized/i.test(rawMsg)) errorCode = "UNAUTHORIZED_401";
    else if (/timeout|timed out|ETIMEDOUT/i.test(rawMsg)) errorCode = "TOOL_TIMEOUT";
    else if (/ECONNREFUSED|fetch failed/i.test(rawMsg)) errorCode = "CONNECTION_FAILED";

    return {
      errorCode,
      errorMessage: rawMsg.slice(0, 800),
      status: "error",
    };
  }

  if (joinedText.startsWith("❌") || /^(?:Error|Failed):/i.test(joinedText)) {
    return {
      errorCode: "TOOL_EXECUTION_FAILED",
      errorMessage: joinedText.slice(0, 800),
      status: "error",
    };
  }

  return null;
}

export function createAgentTraceEvent(params: {
  id?: string;
  invocationId: string;
  timestamp?: number;
  kind?: "agent_trace" | "failure_trace";
  trace: StoredAgentTracePayload;
}): StoredTraceEventRecord {
  const ts = params.timestamp ?? Date.now();
  const kind =
    params.kind ?? (params.trace.status === "success" ? "agent_trace" : "failure_trace");
  return {
    id: params.id || `trace_${params.invocationId}_${ts}`,
    invocationId: params.invocationId,
    timestamp: ts,
    source: "trace",
    _traceKind: kind,
    trace: params.trace,
  };
}

export function createMapActionsTraceEvent(params: {
  id?: string;
  invocationId?: string;
  timestamp?: number;
  kind?: "map_actions" | "client_failure_trace";
  mapActionsTrace: StoredMapActionsPayload;
}): StoredTraceEventRecord {
  const ts = params.timestamp ?? Date.now();
  const kind =
    params.kind ??
    (params.mapActionsTrace.errors.length > 0 && params.mapActionsTrace.mapActions.length === 0
      ? "client_failure_trace"
      : "map_actions");
  return {
    id: params.id || `map_${params.invocationId || "client"}_${ts}`,
    invocationId: params.invocationId || `client_${ts}`,
    timestamp: ts,
    source: "trace",
    _traceKind: kind,
    mapActionsTrace: params.mapActionsTrace,
  };
}

function formatFailureMarkdown(errors: AgentFailureTrace[]): string {
  if (!errors || errors.length === 0) return "";
  return errors
    .map((e) => `⚠️ **${e.agentName || "AI"}** (\`${e.errorCode || "ERROR"}\`): ${e.message}`)
    .join("\n\n");
}

function getEventTextParts(event: any): string {
  const parts = event?.content?.parts;
  if (!Array.isArray(parts)) return "";
  let text = "";
  for (const part of parts) {
    if (part?.text && !part?.thought) {
      text += part.text;
    }
  }
  return text;
}

interface TurnAccumulator {
  key: string;
  invocationId?: string;
  clientRequestId?: string;
  userMessage?: ChatMessage;
  adkEvents: any[];
  tracePayload?: StoredAgentTracePayload;
  traceTimestamp?: number;
  mapActionsPayloads: StoredMapActionsPayload[];
  confirmationResolution?: PermissionResolutionSummary & {
    dismissed?: boolean;
    decidedAt?: number;
  };
  firstTimestamp: number;
  lastTimestamp: number;
}

export interface ReconstructedSessionHistory {
  messages: ChatMessage[];
  traces: TurnTraceSummary[];
  mapActions: Array<{
    invocationId?: string;
    timestamp: number;
    status: TurnTraceStatus;
    actions: MapActionTrace[];
    executionMessages: string[];
  }>;
  failureTraces: AgentFailureTrace[];
}

/**
 * Reconstructs UI `ChatMessage[]` + developer `traces`, `mapActions`, and `failureTraces`
 * from the single chronological `events` array fetched from Supabase — zero extra DB calls.
 * Supports both newly persisted `_traceKind` records and legacy ADK event streams.
 */
export function reconstructSessionHistory(rawEvents: any[]): ReconstructedSessionHistory {
  const turns: TurnAccumulator[] = [];
  const turnByInvocationId = new Map<string, TurnAccumulator>();
  const turnByClientRequestId = new Map<string, TurnAccumulator>();

  let currentTurn: TurnAccumulator | null = null;
  let syntheticIdx = 0;

  const ensureTurnForKey = (
    invocationId?: string,
    clientRequestId?: string,
    timestamp = Date.now(),
  ): TurnAccumulator => {
    if (invocationId && turnByInvocationId.has(invocationId)) {
      const existing = turnByInvocationId.get(invocationId)!;
      if (clientRequestId && !existing.clientRequestId) {
        existing.clientRequestId = clientRequestId;
        turnByClientRequestId.set(clientRequestId, existing);
      }
      return existing;
    }
    if (clientRequestId && turnByClientRequestId.has(clientRequestId)) {
      const existing = turnByClientRequestId.get(clientRequestId)!;
      if (invocationId && !existing.invocationId) {
        existing.invocationId = invocationId;
        turnByInvocationId.set(invocationId, existing);
      }
      return existing;
    }

    const key = invocationId || clientRequestId || `turn_${++syntheticIdx}`;
    const created: TurnAccumulator = {
      key,
      invocationId,
      clientRequestId,
      adkEvents: [],
      mapActionsPayloads: [],
      firstTimestamp: timestamp,
      lastTimestamp: timestamp,
    };
    turns.push(created);
    if (invocationId) turnByInvocationId.set(invocationId, created);
    if (clientRequestId) turnByClientRequestId.set(clientRequestId, created);
    currentTurn = created;
    return created;
  };

  for (const event of rawEvents || []) {
    if (!event || typeof event !== "object") continue;
    const ts =
      typeof event.timestamp === "number"
        ? event.timestamp
        : event.timestamp
          ? new Date(event.timestamp).getTime()
          : Date.now();
    const invId: string | undefined =
      typeof event.invocationId === "string" && event.invocationId.trim()
        ? event.invocationId.trim()
        : undefined;

    if (isTraceEvent(event)) {
      if (
        (event._traceKind === "agent_trace" || event._traceKind === "failure_trace") &&
        event.trace
      ) {
        const traceInvId = event.trace.invocationId || invId;
        const clientReqId = event.trace.clientRequestId;
        const target =
          (traceInvId && turnByInvocationId.get(traceInvId)) ||
          (clientReqId && turnByClientRequestId.get(clientReqId)) ||
          (currentTurn && !currentTurn.tracePayload ? currentTurn : null) ||
          ensureTurnForKey(traceInvId, clientReqId, ts);

        target.tracePayload = event.trace;
        target.traceTimestamp = ts;
        target.lastTimestamp = Math.max(target.lastTimestamp, ts);
        if (traceInvId && !target.invocationId) {
          target.invocationId = traceInvId;
          turnByInvocationId.set(traceInvId, target);
        }
        if (clientReqId && !target.clientRequestId) {
          target.clientRequestId = clientReqId;
          turnByClientRequestId.set(clientReqId, target);
        }
      } else if (
        (event._traceKind === "map_actions" || event._traceKind === "client_failure_trace") &&
        event.mapActionsTrace
      ) {
        const mapInvId = event.mapActionsTrace.invocationId || invId;
        const clientReqId = event.mapActionsTrace.clientRequestId;
        const target =
          (mapInvId && turnByInvocationId.get(mapInvId)) ||
          (clientReqId && turnByClientRequestId.get(clientReqId)) ||
          currentTurn ||
          ensureTurnForKey(mapInvId, clientReqId, ts);

        target.mapActionsPayloads.push(event.mapActionsTrace);
        target.lastTimestamp = Math.max(target.lastTimestamp, ts);
      }
      continue;
    }

    // Skip compacted context summaries and stateDelta-only system events
    if ((event as any).isCompacted || (event as any).compactedContent) {
      continue;
    }

    const rawText = getEventTextParts(event);
    const hasParts = Array.isArray(event?.content?.parts) && event.content.parts.length > 0;
    const hasError = Boolean(event?.errorMessage);
    if (!hasParts && !hasError) {
      continue;
    }

    if (event.author === "user") {
      const confirmRespPart = Array.isArray(event?.content?.parts)
        ? event.content.parts.find(
            (p: any) =>
              (p?.functionResponse?.name || p?.function_response?.name) ===
              ADK_REQUEST_CONFIRMATION_TOOL,
          )
        : undefined;

      if (confirmRespPart) {
        const fr = confirmRespPart.functionResponse || confirmRespPart.function_response;
        const resp = (fr?.response || {}) as Record<string, any>;
        const payload = (resp.payload || {}) as Record<string, any>;
        const confirmed = Boolean(resp.confirmed);
        const dismissed = Boolean(payload.dismissed);
        const toolName = typeof payload.toolName === "string" ? payload.toolName : undefined;
        const meta = toolName ? getGuardedToolConfirmationMeta(toolName) : undefined;
        const selectedOption = String(
          payload.selectedOption ||
            (dismissed
              ? "Dismissed"
              : confirmed
                ? meta?.confirmOption || "Yes, proceed"
                : meta?.declineOption || "No, cancel"),
        );

        const turnKey = invId || `turn_${++syntheticIdx}`;
        const turn: TurnAccumulator = {
          key: turnKey,
          invocationId: invId,
          adkEvents: [],
          mapActionsPayloads: [],
          confirmationResolution: {
            confirmationId: String(fr?.id || ""),
            ...(toolName ? { toolName } : {}),
            confirmed,
            dismissed,
            selectedOption,
            decidedAt: ts,
          },
          firstTimestamp: ts,
          lastTimestamp: ts,
          ...(!dismissed
            ? {
                userMessage: {
                  id: event.id || `user_${ts}_${syntheticIdx}`,
                  role: "user",
                  content: selectedOption,
                  timestamp: ts,
                  invocationId: invId,
                  isPermissionResponse: true,
                },
              }
            : {}),
        };
        turns.push(turn);
        if (invId) turnByInvocationId.set(invId, turn);
        currentTurn = turn;
        continue;
      }

      const legacyPerm = parseLegacyPermissionResponseText(rawText);
      const cleaned = cleanMessageContent(rawText);
      if (!cleaned || isInternalOrEmptyMessage("user", rawText)) {
        // Internal retry prompts still belong to the active turn for trace correlation
        if (currentTurn && invId) {
          turnByInvocationId.set(invId, currentTurn);
        }
        continue;
      }

      // Check if this user message matches an existing client_failure turn created by clientRequestId
      const existingSameInv = invId ? turnByInvocationId.get(invId) : undefined;
      if (existingSameInv && !existingSameInv.userMessage) {
        existingSameInv.userMessage = {
          id: event.id || `user_${ts}_${syntheticIdx}`,
          role: "user",
          content: cleaned,
          timestamp: ts,
          invocationId: invId,
          ...(legacyPerm ? { isPermissionResponse: true } : {}),
        };
        if (legacyPerm) {
          existingSameInv.confirmationResolution = {
            confirmationId: "",
            toolName: legacyPerm.toolName,
            confirmed: legacyPerm.confirmed,
            selectedOption: legacyPerm.option,
            decidedAt: ts,
          };
        }
        existingSameInv.firstTimestamp = Math.min(existingSameInv.firstTimestamp, ts);
        currentTurn = existingSameInv;
      } else {
        const turnKey = invId || `turn_${++syntheticIdx}`;
        const turn: TurnAccumulator = {
          key: turnKey,
          invocationId: invId,
          adkEvents: [],
          mapActionsPayloads: [],
          ...(legacyPerm
            ? {
                confirmationResolution: {
                  confirmationId: "",
                  toolName: legacyPerm.toolName,
                  confirmed: legacyPerm.confirmed,
                  selectedOption: legacyPerm.option,
                  decidedAt: ts,
                },
              }
            : {}),
          firstTimestamp: ts,
          lastTimestamp: ts,
          userMessage: {
            id: event.id || `user_${ts}_${syntheticIdx}`,
            role: "user",
            content: cleaned,
            timestamp: ts,
            invocationId: invId,
            ...(legacyPerm ? { isPermissionResponse: true } : {}),
          },
        };
        turns.push(turn);
        if (invId) turnByInvocationId.set(invId, turn);
        currentTurn = turn;
      }
      continue;
    }

    // Non-user ADK event (model text, functionCall, functionResponse, errorMessage)
    const target =
      (invId && turnByInvocationId.get(invId)) ||
      currentTurn ||
      ensureTurnForKey(invId, undefined, ts);
    target.adkEvents.push(event);
    target.lastTimestamp = Math.max(target.lastTimestamp, ts);
  }

  const messages: ChatMessage[] = [];
  const traces: TurnTraceSummary[] = [];
  const mapActionsTimeline: ReconstructedSessionHistory["mapActions"] = [];
  const allFailureTraces: AgentFailureTrace[] = [];

  for (const turn of turns) {
    // Apply any confirmation resolution (from user functionResponse, legacy tag, or tracePayload)
    // onto the matching prior assistant message's permissionDetails
    const resolution = turn.confirmationResolution || turn.tracePayload?.permissionResolution;
    if (resolution) {
      for (let mIdx = messages.length - 1; mIdx >= 0; mIdx--) {
        const msg = messages[mIdx];
        if (msg.role !== "assistant" || !msg.permissionDetails) continue;
        const matchesById =
          Boolean(resolution.confirmationId) &&
          msg.permissionDetails.confirmationId === resolution.confirmationId;
        const matchesPending =
          msg.permissionDetails.status === "pending" &&
          (!resolution.toolName || msg.permissionDetails.for_tool === resolution.toolName);
        if (matchesById || matchesPending) {
          msg.permissionDetails = {
            ...msg.permissionDetails,
            status: (resolution as any).dismissed
              ? "dismissed"
              : resolution.confirmed
                ? "approved"
                : "declined",
            selectedOption: resolution.selectedOption,
            decidedAt: (resolution as any).decidedAt || turn.firstTimestamp,
          };
          break;
        }
      }
    }

    if (turn.userMessage) {
      messages.push(turn.userMessage);
    }

    // Build agentEvents, toolCalls, usage, errors, permissionDetails, and assistant text
    let agentEvents: AgentEventInfo[] = [];
    let toolCalls: MCPToolCall[] = [];
    let usage: TokenUsage | undefined;
    let errors: AgentFailureTrace[] = [];
    let assistantText = "";
    let traceStatus: TurnTraceStatus = "success";
    let modelId: string | undefined;
    let durationMs: number | undefined;
    let turnPermissionRequest: PermissionRequestPayload | undefined =
      turn.tracePayload?.permissionRequest;

    if (turn.tracePayload) {
      agentEvents = [...(turn.tracePayload.agentEvents || [])];
      toolCalls = [...(turn.tracePayload.toolCalls || [])].filter(
        (tc) => tc.toolName !== ADK_REQUEST_CONFIRMATION_TOOL,
      );
      usage = turn.tracePayload.usage;
      errors = [...(turn.tracePayload.errors || [])];
      traceStatus = turn.tracePayload.status || (errors.length > 0 ? "error" : "success");
      modelId = turn.tracePayload.modelId;
      durationMs = turn.tracePayload.durationMs;
      assistantText = cleanMessageContent(turn.tracePayload.assistantText || "");

      // Backward compatibility: reconstruct permissionDetails for older sessions that used `request_user_permission`
      if (!turnPermissionRequest) {
        const legacyReqCall = toolCalls.find((tc) => tc.toolName === "request_user_permission");
        if (legacyReqCall?.arguments && typeof legacyReqCall.arguments === "object") {
          const a = legacyReqCall.arguments as Record<string, any>;
          const forTool = String(a.for_tool || "map_action");
          const meta = getGuardedToolConfirmationMeta(forTool);
          turnPermissionRequest = {
            confirmationId: `legacy_${turn.invocationId || turn.key}`,
            ...(turn.invocationId ? { invocationId: turn.invocationId } : {}),
            for_tool: forTool,
            title: String(a.title || meta.title),
            message: String(a.message || meta.message),
            options: Array.isArray(a.options) ? a.options.map(String) : meta.options,
            confirmOption: meta.confirmOption,
            declineOption: meta.declineOption,
          };
          if (assistantText === "Applied 1 map update action on your map.") {
            assistantText = `Confirmation required before executing \`${forTool}\`.`;
          }
        }
      }
    } else if (turn.adkEvents.length > 0) {
      // Legacy reconstruction directly from ADK events
      const textChunks: string[] = [];
      let promptTokens = 0;
      let candidateTokens = 0;
      let totalTokens = 0;
      let hasUsage = false;

      for (const evt of turn.adkEvents) {
        const evtTs =
          typeof evt.timestamp === "number"
            ? evt.timestamp
            : evt.timestamp
              ? new Date(evt.timestamp).getTime()
              : turn.lastTimestamp;
        const agentName = evt.author || "assistant";

        if (Array.isArray(evt.content?.parts)) {
          for (const part of evt.content.parts) {
            if (part?.functionCall) {
              const call = part.functionCall;
              if (call.name === ADK_REQUEST_CONFIRMATION_TOOL) {
                turnPermissionRequest = extractPermissionDetailsFromAdkCall(
                  call,
                  turn.invocationId,
                );
                agentEvents.push({
                  agentName,
                  type: "info",
                  description: `🛡️ Confirmation required for \`${turnPermissionRequest.for_tool}\``,
                  toolName: turnPermissionRequest.for_tool,
                  timestamp: evtTs,
                });
              } else {
                agentEvents.push({
                  agentName,
                  type: "tool_call",
                  description: `🛠️ Called tool \`${call.name}\``,
                  toolName: call.name,
                  timestamp: evtTs,
                  argsSummary: summarizeToolArgs(call.args),
                });
                toolCalls.push({
                  toolName: call.name,
                  arguments: (summarizeTraceValue(call.args || {}, 0) as Record<string, unknown>) || {},
                  result: null,
                });
              }
            }

            if (part?.functionResponse) {
              const res = part.functionResponse;
              let match = toolCalls.find((t) => t.toolName === res.name && t.result === null);
              if (match) {
                match.result = summarizeTraceValue(res.response, 0);
              } else if (res.name && res.name !== ADK_REQUEST_CONFIRMATION_TOOL) {
                match = {
                  toolName: res.name,
                  arguments: (summarizeTraceValue((res.response as any)?.args || {}, 0) as Record<string, unknown>) || {},
                  result: summarizeTraceValue(res.response, 0),
                };
                toolCalls.push(match);
                const isCancelled = (res.response as any)?.status === "CANCELLED_BY_USER";
                agentEvents.push({
                  agentName,
                  type: isCancelled ? "info" : "tool_call",
                  description: isCancelled
                    ? `🚫 Cancelled \`${res.name}\` (declined by user)`
                    : `🛠️ Executed confirmed tool \`${res.name}\``,
                  toolName: res.name,
                  timestamp: evtTs,
                });
              }
              const toolErr = extractToolErrorInfo(res.name, res.response);
              if (toolErr) {
                agentEvents.push({
                  agentName,
                  type: "error",
                  description: `❌ Tool \`${res.name}\` ${toolErr.status === "blocked" ? "blocked" : "failed"}: ${toolErr.errorMessage.slice(0, 120)}`,
                  toolName: res.name,
                  errorCode: toolErr.errorCode,
                  errorMessage: toolErr.errorMessage,
                  status: toolErr.status,
                  timestamp: evtTs,
                });
                errors.push({
                  id: `err_${evt.id || evtTs}_${res.name}`,
                  invocationId: turn.invocationId,
                  agentName,
                  phase: toolErr.status === "blocked" ? "guardrail" : "tool_execution",
                  errorCode: toolErr.errorCode,
                  message: toolErr.errorMessage,
                  toolName: res.name,
                  recoverable: true,
                  timestamp: evtTs,
                });
              }
            }
          }
        }

        if (evt.errorMessage) {
          const code = String(evt.errorCode || "AGENT_ERROR");
          agentEvents.push({
            agentName,
            type: "error",
            description: `❌ Error (${code}): ${String(evt.errorMessage).slice(0, 120)}`,
            errorCode: code,
            errorMessage: String(evt.errorMessage),
            status: "error",
            timestamp: evtTs,
          });
          errors.push({
            id: `err_${evt.id || evtTs}`,
            invocationId: turn.invocationId,
            agentName,
            phase: "model_inference",
            errorCode: code,
            message: String(evt.errorMessage),
            timestamp: evtTs,
          });
        }

        if (evt.usageMetadata) {
          hasUsage = true;
          promptTokens += evt.usageMetadata.promptTokenCount || 0;
          candidateTokens += evt.usageMetadata.candidatesTokenCount || 0;
          totalTokens += evt.usageMetadata.totalTokenCount || 0;
          if (evt.author && evt.author !== "user" && evt.usageMetadata.totalTokenCount) {
            agentEvents.push({
              agentName: evt.author,
              type: "completion",
              description: `✅ Completed task (⚡ ${evt.usageMetadata.totalTokenCount} tokens)`,
              tokens: evt.usageMetadata.totalTokenCount,
              timestamp: evtTs,
            });
          }
        }

        if (evt.content?.role === "model") {
          const rawChunk = getEventTextParts(evt);
          const trimmed = rawChunk.trim();
          if (trimmed && !trimmed.startsWith("INCOMPLETE:")) {
            const cleanedChunk = cleanMessageContent(rawChunk);
            if (cleanedChunk && !isInternalOrEmptyMessage("assistant", rawChunk)) {
              textChunks.push(cleanedChunk);
            }
          }
        }
      }

      if (hasUsage) {
        usage = {
          promptTokenCount: promptTokens,
          candidatesTokenCount: candidateTokens,
          totalTokenCount: totalTokens,
        };
      }
      assistantText = textChunks.join("\n\n");
      if (errors.length > 0) {
        traceStatus = assistantText.trim() ? "partial_failure" : "error";
      }
    }

    // Merge client-side map actions and client-side failure traces
    const executionMessages: string[] = [];
    const mapActions: MapActionTrace[] = [];

    for (const mp of turn.mapActionsPayloads) {
      if (Array.isArray(mp.executionMessages)) {
        executionMessages.push(...mp.executionMessages);
      }
      if (Array.isArray(mp.mapActions)) {
        mapActions.push(...mp.mapActions);
      }
      if (Array.isArray(mp.partialAgentEvents) && agentEvents.length === 0) {
        agentEvents.push(...mp.partialAgentEvents);
      }
      if (Array.isArray(mp.errors) && mp.errors.length > 0) {
        for (const ce of mp.errors) {
          if (!errors.some((existing) => existing.id === ce.id || (existing.message === ce.message && existing.phase === ce.phase))) {
            errors.push(ce);
          }
        }
      }
      if (!assistantText && mp.assistantErrorContent) {
        assistantText = cleanMessageContent(mp.assistantErrorContent);
        if (!turn.tracePayload && mp.status === "error") {
          traceStatus = "error";
        }
      }
      if (!modelId && mp.modelId) modelId = mp.modelId;
      if (durationMs === undefined && mp.durationMs !== undefined) durationMs = mp.durationMs;
    }

    // Add map action failures to agentEvents if not already surfaced, and update traceStatus
    const mapFailureCount = mapActions.filter((a) => !a.success).length;
    const hasFatalClientFailure = turn.mapActionsPayloads.some(
      (mp) => mp.status === "error" && Boolean(mp.assistantErrorContent),
    );
    if (hasFatalClientFailure) {
      traceStatus = "error";
    } else if (mapFailureCount > 0 || errors.length > 0) {
      if (traceStatus === "success") {
        traceStatus = assistantText.trim() ? "partial_failure" : "error";
      }
    }

    if (mapActions.length > 0 || executionMessages.length > 0) {
      mapActionsTimeline.push({
        invocationId: turn.invocationId,
        timestamp: turn.lastTimestamp,
        status: mapFailureCount > 0 ? (mapActions.some((a) => a.success) ? "partial_failure" : "error") : "success",
        actions: mapActions,
        executionMessages,
      });
    }

    if (errors.length > 0) {
      allFailureTraces.push(...errors);
    }

    const permissionDetails: PermissionMessageDetails | undefined = turnPermissionRequest
      ? {
          ...turnPermissionRequest,
          status: "pending",
          requestedAt: turn.traceTimestamp || turn.lastTimestamp,
        }
      : undefined;

    const hasAssistantData = Boolean(
      assistantText.trim() ||
        permissionDetails ||
        agentEvents.length > 0 ||
        toolCalls.length > 0 ||
        executionMessages.length > 0 ||
        errors.length > 0,
    );

    if (hasAssistantData) {
      const displayContent =
        assistantText.trim() ||
        formatFailureMarkdown(errors) ||
        (permissionDetails
          ? `Confirmation required before executing \`${permissionDetails.for_tool}\`.`
          : executionMessages.length > 0
            ? executionMessages.join("\n")
            : "*(Task completed)*");

      const assistantMsgId =
        turn.mapActionsPayloads.find((m) => m.assistantMessageId)?.assistantMessageId ||
        `assistant_${turn.invocationId || turn.key}_${turn.lastTimestamp}`;

      messages.push({
        id: assistantMsgId,
        role: "assistant",
        content: displayContent,
        timestamp: turn.traceTimestamp || turn.lastTimestamp,
        invocationId: turn.invocationId,
        ...(permissionDetails ? { permissionDetails } : {}),
        ...(agentEvents.length > 0 ? { agentEvents } : {}),
        ...(toolCalls.length > 0 ? { toolCalls } : {}),
        ...(usage ? { usage } : {}),
        ...(executionMessages.length > 0 ? { executionMessages } : {}),
        ...(mapActions.length > 0 ? { mapActions } : {}),
        ...(errors.length > 0 ? { errors } : {}),
        ...(hasAssistantData ? { traceStatus } : {}),
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(modelId ? { modelId } : {}),
      });

      traces.push({
        invocationId: turn.invocationId || turn.key,
        clientRequestId: turn.clientRequestId,
        status: traceStatus,
        modelId,
        durationMs,
        startedAt: turn.firstTimestamp,
        completedAt: turn.lastTimestamp,
        userPromptPreview: turn.userMessage?.content?.slice(0, 140),
        agentEvents,
        toolCalls,
        usage,
        errors,
        mapActions,
        executionMessages,
      });
    }
  }

  return {
    messages,
    traces,
    mapActions: mapActionsTimeline,
    failureTraces: allFailureTraces,
  };
}
