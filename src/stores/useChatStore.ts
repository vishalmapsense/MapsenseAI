/**
 * Chat Store — Zustand
 * ─────────────────────────────────────────────────────────────
 * Global chat state: messages, loading, errors.
 * MCPClientService se baat karta hai — MCP provider agnostic.
 * ─────────────────────────────────────────────────────────────
 */

import { create } from "zustand";
import { useModelSettingsStore } from "./useModelSettingsStore";
import { useAuthStore } from "./useAuthStore";
import {
  AgentEventInfo,
  AgentFailureTrace,
  ChatMessage,
  MapActionTrace,
  PermissionRequestPayload,
  PermissionResolutionSummary,
  QueryResultData,
  ToolConfirmationResponsePayload,
  TurnTraceStatus,
} from "@/types/mcp.types";
import { isNegativePermissionOption } from "@/lib/permissionUtils";
import { toast } from "sonner";
import { useMapStore } from "./useMapStore";
import { executeClientCommands, type CommandResult } from "@/lib/mapExecutor";
import {
  fetchSessionLayers,
  invalidateSessionLayerCache,
  setSessionLayersCache,
  hydrateStorageLayers,
} from "@/services/layerSyncService";
import {
  queryResultService,
  invalidateQueryResultsCache,
  setQueryResultsCache,
} from "@/services/queryResultService";
import { streamAdkChat, type AdkStreamError } from "@/lib/adkStreamClient";

export interface ChatSession {
  id: string;
  title: string;
  messages: ChatMessage[];
  updatedAt: number;
  hasLoadedHistory?: boolean;
}

let inFlightFetchSessions: Promise<void> | null = null;

function buildMapActionTraces(results: CommandResult[]): MapActionTrace[] {
  const now = Date.now();
  return results.map((r) => ({
    commandType: r.commandType || "UNKNOWN_COMMAND",
    ...(r.label ? { label: r.label } : {}),
    success: r.success,
    code: r.code,
    message: r.message,
    ...(r.error ? { error: r.error } : {}),
    ...(r.durationMs !== undefined ? { durationMs: r.durationMs } : {}),
    ...(r.payloadSummary ? { payloadSummary: r.payloadSummary } : {}),
    timestamp: now,
  }));
}

async function persistTurnClientTrace(
  sessionId: string | null,
  payload: Record<string, any>,
): Promise<void> {
  if (!sessionId || sessionId.startsWith("shared-")) return;
  try {
    await fetch(`/api/adk-chat/sessions/${sessionId}/traces`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
      keepalive: true,
    });
  } catch (err) {
    console.warn("[ChatStore] Failed to persist client trace/map actions (non-fatal):", err);
  }
}

async function executeAndTrackMapCommands(
  commandsToExecute: any[],
  sessionId: string | null,
): Promise<{
  executionMessages: string[];
  mapActions: MapActionTrace[];
  mapErrors: AgentFailureTrace[];
}> {
  let executionMessages: string[] = [];
  let mapActions: MapActionTrace[] = [];
  const mapErrors: AgentFailureTrace[] = [];

  try {
    const results = await executeClientCommands(commandsToExecute, sessionId);
    executionMessages = results.map((r) => (r.success ? `✅ ${r.message}` : `❌ ${r.message}`));
    mapActions = buildMapActionTraces(results);
    for (const r of results) {
      if (!r.success) {
        console.error("❌ [ChatStore] Map command failed:", r.message);
        toast.error("Map Action", { description: r.message });
        mapErrors.push({
          id: `maperr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
          agentName: "map_executor",
          phase: "map_execution",
          errorCode: r.code || "MAP_ACTION_FAILED",
          message: r.error || r.message,
          toolName: r.commandType,
          toolArgsSummary: r.payloadSummary,
          recoverable: false,
          timestamp: Date.now(),
        });
      }
    }
  } catch (execErr: any) {
    const errMsg = execErr?.message || "Failed to execute map command";
    console.error("❌ [ChatStore] executeClientCommands threw:", execErr);
    toast.error("Map Action", { description: errMsg });
    executionMessages = [`❌ ${errMsg}`];
    mapActions = [
      {
        commandType: commandsToExecute[0]?.type || "MAP_COMMAND",
        success: false,
        code: "ERROR",
        message: errMsg,
        error: errMsg,
        timestamp: Date.now(),
      },
    ];
    mapErrors.push({
      id: `maperr_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
      agentName: "map_executor",
      phase: "map_execution",
      errorCode: "MAP_EXECUTOR_EXCEPTION",
      message: errMsg,
      stack: execErr?.stack ? String(execErr.stack).slice(0, 1000) : undefined,
      recoverable: false,
      timestamp: Date.now(),
    });
  }

  return { executionMessages, mapActions, mapErrors };
}

const RECENT_SHARED_KEY = "mapsense_recent_shared_sessions";
const ACTIVE_SESSION_KEY = "mapsense_active_session_id";

function getSavedActiveSessionId(): string | null {
  if (typeof window === "undefined") return null;
  try {
    return localStorage.getItem(ACTIVE_SESSION_KEY);
  } catch {
    return null;
  }
}

function saveActiveSessionId(sessionId: string | null) {
  if (typeof window === "undefined") return;
  try {
    if (sessionId && !sessionId.startsWith("shared-")) {
      localStorage.setItem(ACTIVE_SESSION_KEY, sessionId);
    } else if (!sessionId) {
      localStorage.removeItem(ACTIVE_SESSION_KEY);
    }
  } catch {
    // ignore storage errors
  }
}

export function getRecentSharedSessions(): ChatSession[] {
  if (typeof window === "undefined") return [];
  try {
    return JSON.parse(localStorage.getItem(RECENT_SHARED_KEY) || "[]");
  } catch (e) {
    return [];
  }
}

function saveRecentSharedSession(session: ChatSession) {
  if (typeof window === "undefined") return;
  const existing = getRecentSharedSessions();
  const filtered = existing.filter((s) => s.id !== session.id);
  // Keep basic info (no messages) to save space
  filtered.unshift({ id: session.id, title: session.title, messages: [], updatedAt: session.updatedAt });
  localStorage.setItem(RECENT_SHARED_KEY, JSON.stringify(filtered.slice(0, 10))); // Keep last 10
}

export function clearRecentSharedSessions() {
  if (typeof window !== "undefined") {
    localStorage.removeItem(RECENT_SHARED_KEY);
  }
}

export function removeRecentSharedSession(sessionId: string) {
  if (typeof window !== "undefined") {
    const existing = getRecentSharedSessions();
    const filtered = existing.filter((s) => s.id !== sessionId);
    localStorage.setItem(RECENT_SHARED_KEY, JSON.stringify(filtered));
  }
}

export interface SharedSessionRecord {
  share_token: string;
  user_id: string;
  session_id: string;
  title: string;
  is_public: boolean;
  created_at: string;
}

interface ChatState {
  sessions: ChatSession[];
  activeSessionId: string | null;
  messages: ChatMessage[];
  isLoading: boolean;
  error: string | null;

  isChatOpen: boolean;
  isChatMinimized: boolean;
  isTransparentMode: boolean;
  userLocation: { lat: number; lng: number } | null;
  mySharedSessions: SharedSessionRecord[];
  selectedLayersForChat: any[];
  selectedFilesForChat: string[];

  sendMessage: (text: string) => Promise<void>;
  respondToPermission: (
    option: string,
    targetRequest?: PermissionRequestPayload,
  ) => Promise<void>;
  editAndResendMessage: (messageId: string, newText: string) => Promise<void>;
  clearMessages: () => void;
  clearError: () => void;
  setChatOpen: (open: boolean) => void;
  toggleMinimize: () => void;
  toggleTransparentMode: () => void;
  setActiveSession: (id: string) => void;
  createNewSession: () => void;
  fetchSessions: () => Promise<void>;
  loadSessionHistory: (sessionId: string) => Promise<void>;
  loadSharedSession: (shareId: string) => Promise<void>;
  clearSharedSessionCache: (sessionId?: string) => void;
  deleteSession: (sessionId: string) => Promise<void>;
  deleteAllSessions: () => void;
  renameSession: (sessionId: string, newTitle: string) => void;
  initUserLocation: () => Promise<void>;
  fetchMySharedSessions: () => Promise<void>;
  toggleShareStatus: (shareToken: string, isPublic: boolean) => Promise<void>;
  shareSession: (sessionId: string, title?: string) => Promise<string | null>;
  deleteSharedSession: (shareToken: string) => Promise<void>;
  addSelectedLayer: (layer: any) => void;
  clearSelectedLayers: () => void;
  addSelectedFile: (path: string) => void;
  removeSelectedFile: (path: string) => void;
  clearSelectedFiles: () => void;

  permissionRequest: PermissionRequestPayload | null;
  clearPermissionRequest: () => void;
  reloadWorkspaceForAccountChange: () => Promise<void>;

  // DuckDB Query Results Panel (temporary, client-only — NOT persisted to Supabase)
  queryResultsPanel: QueryResultData[];
  isQueryPanelOpen: boolean;
  addQueryResults: (results: QueryResultData[]) => void;
  clearQueryResults: () => void;
  removeQueryResult: (queryId: string) => Promise<void>;
  fetchQueryResults: (sessionId: string) => Promise<void>;
  toggleQueryPanel: () => void;

  // Map SQL floating chat window
  mapSqlChat: {
    isOpen: boolean;
    messages: ChatMessage[];
    isLoading: boolean;
    clickCoords: { x: number; y: number; lng: number; lat: number } | null;
  };
  openMapSqlChat: (coords: { x: number; y: number; lng: number; lat: number }) => void;
  closeMapSqlChat: () => void;
  sendMapSqlMessage: (text: string, additionalContext?: string) => Promise<void>;
}

function guardReadOnlyImpersonation(): boolean {
  const auth = useAuthStore.getState();
  if (!auth.isImpersonating) return false;
  toast.info("Read-only view mode", {
    description: `Viewing ${auth.actingAs?.fullName || "user"}'s account. Exit view-as mode to make changes.`,
  });
  return true;
}

function generateId(): string {
  return `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
}

export const useChatStore = create<ChatState>((set, get) => {
  const syncSession = (state: ChatState) => {
    if (!state.activeSessionId) return state;
    const sessionIndex = state.sessions.findIndex((s) => s.id === state.activeSessionId);
    if (sessionIndex === -1) return state;
    
    const newSessions = [...state.sessions];
    newSessions[sessionIndex] = {
      ...newSessions[sessionIndex],
      messages: state.messages,
      updatedAt: Date.now(),
      // update title if it's "New Chat" and we just got the first user message
      title: (newSessions[sessionIndex].title === "New Chat" && state.messages.length > 0)
        ? "Generating title..."
        : newSessions[sessionIndex].title,
    };
    return { sessions: newSessions };
  };

  const dispatchChatTurn = async (
    text: string,
    turnOptions?: {
      isPermissionResponse?: boolean;
      toolConfirmationResponse?: ToolConfirmationResponsePayload;
    },
  ) => {
    const auth = useAuthStore.getState();
    if (!auth.user) {
      auth.setAuthModalOpen(true);
      return;
    }
    if (guardReadOnlyImpersonation()) return;

    const currentState = get();
    if (!text.trim() || currentState.isLoading) return;

    if (currentState.activeSessionId?.startsWith("shared-")) {
      toast.error("You are not allowed to do that. Shared sessions are read-only.");
      return;
    }

    const modelSettings = useModelSettingsStore.getState();
    const precheckModel = modelSettings.getSelectedModel();
    if (!precheckModel) {
      toast.error("No model selected");
      return;
    }
    const precheckApiKey = modelSettings.getApiKeyForModel(precheckModel);
    if (precheckModel.requiresApiKey && !precheckApiKey) {
      modelSettings.openApiKeySetup(precheckModel.provider);
      return;
    }

    // Ensure we have location before sending if possible (wait max 3 seconds)
    if (!currentState.userLocation) {
      await get().initUserLocation();
    }

    // If no active session, create one
    if (!get().activeSessionId) {
      get().createNewSession();
    }
    if (!text.trim() || get().isLoading) return;

    // Auto-open chat and un-minimize when sending
    set((state) => syncSession({ ...state, isChatOpen: true, isChatMinimized: false }));

    // Clear any open permission modal if user sends a fresh typed message
    if (!turnOptions?.isPermissionResponse && get().permissionRequest) {
      set({ permissionRequest: null });
    }

    // Add user message immediately
    const userMessage: ChatMessage = {
      id: generateId(),
      role: "user",
      content: text.trim(),
      timestamp: Date.now(),
      ...(turnOptions?.isPermissionResponse ? { isPermissionResponse: true } : {}),
    };

    // Add loading assistant placeholder
    const loadingMessage: ChatMessage = {
      id: generateId(),
      role: "assistant",
      content: "",
      timestamp: Date.now(),
      isLoading: true,
    };

    set((state) => {
      const newState = {
        ...state,
        messages: [...state.messages, userMessage, loadingMessage],
        isLoading: true,
        error: null,
      };
      return { ...newState, ...syncSession(newState) };
    });

    try {
      const { getSelectedModel, getApiKeyForModel, openApiKeySetup } = useModelSettingsStore.getState();
      const model = getSelectedModel();
      if (!model) throw new Error("No model selected");

      const apiKey = getApiKeyForModel(model);
      if (model.requiresApiKey && !apiKey) {
        openApiKeySetup(model.provider);
        set({ isLoading: false });
        return;
      }

      // Extract active layer summaries if map features are present and not already attached
      const mapStoreFeatures = useMapStore.getState().mapFeatures;
      let activeLayerContext = "";
      if (mapStoreFeatures && mapStoreFeatures.length > 0) {
        const summaries = mapStoreFeatures
          .map((featObj: any, idx: number) => {
            if (!featObj) return null;
            const features = Array.isArray(featObj.features)
              ? featObj.features
              : featObj.type === "Feature"
              ? [featObj]
              : [];
            const count = features.length;
            if (count === 0) return null;

            const sampleFeat = features[0];
            const p = sampleFeat?.properties || {};
            const name = p.name || p.title || p.instruction || p.layerId || `Layer ${idx + 1}`;

            // Inspect up to 10 features to discover columns, sample values, and types
            const sampleSlice = features.slice(0, 10);
            const allKeys = new Set<string>();
            sampleSlice.forEach((f: any) => {
              if (f?.properties) {
                Object.keys(f.properties).forEach((k) => {
                  if (!k.startsWith("_")) allKeys.add(k);
                });
              }
            });

            const colSummaries: string[] = [];
            Array.from(allKeys).slice(0, 12).forEach((col) => {
              const vals = sampleSlice
                .map((f: any) => f?.properties?.[col])
                .filter((v: any) => v !== undefined && v !== null);
              if (vals.length === 0) {
                colSummaries.push(col);
                return;
              }
              const isNumeric = vals.every((v: any) => typeof v === "number" || (!isNaN(Number(v)) && typeof v === "string" && v.trim() !== ""));
              if (isNumeric) {
                const nums = vals.map(Number);
                const min = Math.min(...nums);
                const max = Math.max(...nums);
                colSummaries.push(`${col} (num: ${min}..${max})`);
              } else {
                const distinct = Array.from(
                  new Set(
                    vals.map((v: any) => {
                      const str = String(v);
                      return str.length > 40 ? `${str.slice(0, 37)}...` : str;
                    }),
                  ),
                ).slice(0, 3);
                colSummaries.push(`${col} (${distinct.join(", ")})`);
              }
            });

            return `- Layer Index ${idx}: "${name}" | ${count} features | Columns: [${colSummaries.join(", ")}]`;
          })
          .filter(Boolean);

        if (summaries.length > 0) {
          activeLayerContext = `\n\n[ACTIVE_MAP_LAYERS]\nLayers currently displayed on the map:\n${summaries.join("\n")}\nTo style or color any layer, call client tool 'map_style_layer' with layerIndex and style: { type: 'category'|'gradient'|'solid', field: '<col>', valueGroups?: { 'Group': ['Val1', 'Val2'] }, rules?: [...], palette?: 'rainbow'|'traffic'|'ocean'|'heatmap'|'viridis'|'sunset' }.\n[/ACTIVE_MAP_LAYERS]`;
        }
      }

      const rawHistory = get()
        .messages.filter((m) => !m.isLoading);
      const conversationHistory = rawHistory.map((m, idx) => {
        if (
          idx === rawHistory.length - 1 &&
          m.role === "user" &&
          activeLayerContext &&
          !m.content.includes("[ACTIVE_MAP_LAYERS]") &&
          !m.content.includes("[SELECTED_MAP_LAYERS]") &&
          !m.content.includes("[ATTACHED_BOUNDARY_CONTEXT]")
        ) {
          return { role: m.role, content: m.content + activeLayerContext };
        }
        return { role: m.role, content: m.content };
      });

      const finalData = await streamAdkChat({
        payload: {
          messages: conversationHistory,
          sessionId: get().activeSessionId,
          modelId: model.id,
          provider: model.provider,
          apiKey,
          userLocation: get().userLocation,
          mapViewState: useMapStore.getState().mapViewState,
          baseMap: useMapStore.getState().baseMap,
          ...(turnOptions?.toolConfirmationResponse
            ? { toolConfirmationResponse: turnOptions.toolConfirmationResponse }
            : {}),
        },
        defaultHttpError: "Failed to get response from AI",
        onHttpErrorToast: (apiError) => toast.error(`Error: ${apiError}`),
        onStatus: (message) => {
          set((state) => {
            const newState = {
              ...state,
              messages: state.messages.map((m) =>
                m.id === loadingMessage.id
                  ? { ...m, statusMessage: message }
                  : m
              ),
            };
            return { ...newState, ...syncSession(newState) };
          });
        },
        onStream: (chunk) => {
          set((state) => {
            const newState = {
              ...state,
              messages: state.messages.map((m) =>
                m.id === loadingMessage.id
                  ? { ...m, content: m.content + chunk }
                  : m
              ),
            };
            return { ...newState, ...syncSession(newState) };
          });
        },
        onAgentEvent: (evt) => {
          console.log("AGENT EVENT RECEIVED:", evt);
          set((state) => {
            const newState = {
              ...state,
              messages: state.messages.map((m) =>
                m.id === loadingMessage.id
                  ? { ...m, agentEvents: [...(m.agentEvents || []), evt] }
                  : m
              ),
            };
            return { ...newState, ...syncSession(newState) };
          });
        },
      });

      // Show agent-level errors as distinct toast notifications
      if (finalData.errors && Array.isArray(finalData.errors) && finalData.errors.length > 0) {
        for (const err of finalData.errors) {
          toast.error(`Agent Error (${err.agent})`, {
            description: err.message.length > 150 ? err.message.substring(0, 150) + "..." : err.message,
            duration: 8000,
          });
        }
        console.warn("⚠️ [ChatStore] Agent errors received:", finalData.errors);
      } else {
        toast.success("Received response");
      }

      console.log("💬 [ChatStore] Received finalData from server:", finalData);

      let executionMessages: string[] = [];
      let mapActions: MapActionTrace[] = [];
      let mapErrors: AgentFailureTrace[] = [];

      const permissionCmd = Array.isArray(finalData.clientToolCommands)
        ? finalData.clientToolCommands.find((cmd: any) => cmd.type === "REQUEST_PERMISSION")
        : undefined;
      const incomingPermissionRequest: PermissionRequestPayload | undefined =
        finalData.permissionRequest || permissionCmd?.payload;

      // Execute client tool commands directly (zoom, rotate, etc.) and collect validation results
      if (finalData.clientToolCommands && Array.isArray(finalData.clientToolCommands) && finalData.clientToolCommands.length > 0) {
        if (incomingPermissionRequest) {
          set({ permissionRequest: incomingPermissionRequest });
          console.log("🛡️ [ChatStore] ADK confirmation requested — showing modal and recording permission details in chat.");
        } else {
          // No permission pending — execute all commands normally
          const commandsToExecute = finalData.clientToolCommands.filter((cmd: any) => cmd.type !== "REQUEST_PERMISSION");

          if (commandsToExecute.length > 0) {
            console.log("🛠️ [ChatStore] Executing clientToolCommands:", commandsToExecute);
            const execRes = await executeAndTrackMapCommands(
              commandsToExecute,
              get().activeSessionId,
            );
            executionMessages = execRes.executionMessages;
            mapActions = execRes.mapActions;
            mapErrors = execRes.mapErrors;
          }
        }
      } else if (incomingPermissionRequest) {
        set({ permissionRequest: incomingPermissionRequest });
      }

      // If server resolved a pending confirmation (e.g., via typed reply or auto-dismiss), sync prior message's permissionDetails
      const serverResolution = finalData.permissionResolution as
        | PermissionResolutionSummary
        | undefined;
      if (serverResolution) {
        const resolvedAt = Date.now();
        set((state) => ({
          messages: state.messages.map((m) => {
            if (!m.permissionDetails) return m;
            const matchesId =
              Boolean(serverResolution.confirmationId) &&
              m.permissionDetails.confirmationId === serverResolution.confirmationId;
            const matchesPending =
              m.permissionDetails.status === "pending" &&
              (!serverResolution.toolName ||
                m.permissionDetails.for_tool === serverResolution.toolName);
            if (!matchesId && !matchesPending) return m;
            return {
              ...m,
              permissionDetails: {
                ...m.permissionDetails,
                status: serverResolution.confirmed ? "approved" : "declined",
                selectedOption: serverResolution.selectedOption,
                decidedAt: resolvedAt,
              },
            };
          }),
        }));
      }

      // Use finalData text, but fall back to whatever was streamed during processing
      const loadingSnapshot = get().messages.find(m => m.id === loadingMessage.id);
      const streamedContent = loadingSnapshot?.content || "";
      let content = finalData.content?.text || streamedContent || "";

      // Surface agent errors in the chat bubble if AI returned no text
      if (!content.trim() && Array.isArray(finalData.errors) && finalData.errors.length > 0) {
        content = finalData.errors
          .map((err: any) => `⚠️ **${err.agent || "AI"}**: ${err.message || "Error"}`)
          .join("\n\n");
      }

      // If we have map commands but no text, append/use execution summary
      if (!content.trim() && executionMessages.length > 0) {
        content = executionMessages.join("\n");
      }

      const serverFailureTraces: AgentFailureTrace[] = Array.isArray(finalData.failureTraces)
        ? finalData.failureTraces
        : [];
      const combinedErrors: AgentFailureTrace[] = [...serverFailureTraces, ...mapErrors];
      const finalTraceStatus: TurnTraceStatus =
        finalData.traceStatus === "error" || (mapErrors.length > 0 && !mapActions.some((a) => a.success) && !content.trim())
          ? "error"
          : finalData.traceStatus === "partial_failure" || mapErrors.length > 0
            ? "partial_failure"
            : "success";

      const assistantMessage: ChatMessage = {
        id: loadingMessage.id,
        role: "assistant",
        content: content || "*(Task completed)*",
        timestamp: Date.now(),
        invocationId: finalData.invocationId,
        toolCalls: finalData.toolCalls,
        agentEvents: loadingSnapshot?.agentEvents,
        usage: finalData.usage,
        isLoading: false,
        executionMessages: executionMessages.length > 0 ? executionMessages : undefined,
        mapActions: mapActions.length > 0 ? mapActions : undefined,
        errors: combinedErrors.length > 0 ? combinedErrors : undefined,
        traceStatus: finalTraceStatus,
        durationMs: finalData.durationMs,
        modelId: finalData.modelId || model.id,
        queryResults: finalData.queryResults || undefined,
        ...(incomingPermissionRequest
          ? {
              permissionDetails: {
                ...incomingPermissionRequest,
                status: "pending" as const,
                requestedAt: Date.now(),
              },
            }
          : {}),
      };

      // Persist client-executed map actions (single batched call; 0 calls if no map actions ran)
      if (mapActions.length > 0 || executionMessages.length > 0) {
        void persistTurnClientTrace(get().activeSessionId, {
          invocationId: finalData.invocationId,
          clientRequestId: finalData.clientRequestId,
          assistantMessageId: assistantMessage.id,
          mapActions,
          executionMessages,
          modelId: finalData.modelId || model.id,
          durationMs: finalData.durationMs,
        });
      }

      // Push query results to the panel (client-only, NOT persisted)
      if (finalData.queryResults && Array.isArray(finalData.queryResults) && finalData.queryResults.length > 0) {
        console.log(`📊 [ChatStore] Received ${finalData.queryResults.length} DuckDB query result(s). Opening panel.`);
        get().addQueryResults(finalData.queryResults);
      }

      set((state) => {
        const updatedSessions = finalData.title
          ? state.sessions.map((s) =>
              s.id === state.activeSessionId ? { ...s, title: finalData.title } : s
            )
          : state.sessions;

        const newState = {
          ...state,
          sessions: updatedSessions,
          messages: state.messages.map((m) =>
            m.id === loadingMessage.id ? assistantMessage : m
          ),
          isLoading: false,
        };
        return { ...newState, ...syncSession(newState) };
      });
    } catch (error) {
      const streamErr = error as AdkStreamError;
      const message = error instanceof Error ? error.message : "Failed to get response";

      // If it wasn't already caught by the API key check or response.ok check, show generic error toast
      if (!message.includes("API key missing") && !message.startsWith("Error:")) {
         toast.error(message);
      }

      // Format the error nicely as Markdown
      let formattedMarkdown = `### ⚠️ API Error\n\n`;
      const jsonStartIndex = message.indexOf('[{');

      if (jsonStartIndex !== -1) {
        const mainMessage = message.substring(0, jsonStartIndex).trim();
        formattedMarkdown += `**Message:** ${mainMessage}\n\n`;

        try {
          const jsonStr = message.substring(jsonStartIndex);
          const parsedJson = JSON.parse(jsonStr);

          formattedMarkdown += `#### Error Details\n\n`;

          parsedJson.forEach((item: any) => {
            if (item['@type'] === 'type.googleapis.com/google.rpc.QuotaFailure') {
              formattedMarkdown += `**Quota Exceeded**\n`;
              item.violations?.forEach((v: any) => {
                formattedMarkdown += `- **Metric**: \`${v.quotaMetric}\`\n`;
                formattedMarkdown += `- **Limit**: \`${v.quotaValue}\`\n`;
                if (v.quotaDimensions?.model) {
                  formattedMarkdown += `- **Model**: \`${v.quotaDimensions.model}\`\n`;
                }
              });
              formattedMarkdown += `\n`;
            } else if (item['@type'] === 'type.googleapis.com/google.rpc.RetryInfo') {
               formattedMarkdown += `**Action:** Please retry in \`${item.retryDelay}\`.\n\n`;
            } else if (item['@type'] === 'type.googleapis.com/google.rpc.Help') {
               item.links?.forEach((l: any) => {
                 formattedMarkdown += `[${l.description}](${l.url})\n\n`;
               });
            } else {
               // Fallback for unknown details
               formattedMarkdown += `\`\`\`json\n${JSON.stringify(item, null, 2)}\n\`\`\`\n\n`;
            }
          });
        } catch(e) {
          formattedMarkdown += `\`\`\`text\n${message.substring(jsonStartIndex)}\n\`\`\``;
        }
      } else {
        formattedMarkdown += message;
      }

      const loadingSnapshot = get().messages.find((m) => m.id === loadingMessage.id);
      const partialAgentEvents = loadingSnapshot?.agentEvents || [];
      const clientFailure: AgentFailureTrace = {
        id: `cfail_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        invocationId: streamErr?.invocationId,
        agentName: "client",
        phase: streamErr?.httpStatus ? "client_request" : "stream",
        errorCode: streamErr?.httpStatus
          ? `HTTP_${streamErr.httpStatus}`
          : message.includes("API key missing")
            ? "MISSING_API_KEY"
            : "CLIENT_STREAM_ERROR",
        message,
        ...(streamErr?.httpStatus ? { httpStatus: streamErr.httpStatus } : {}),
        recoverable: false,
        timestamp: Date.now(),
      };
      const errorAgentEvent: AgentEventInfo = {
        agentName: "client",
        type: "error",
        description: `❌ ${clientFailure.errorCode}: ${message.slice(0, 120)}`,
        errorCode: clientFailure.errorCode,
        errorMessage: message,
        status: "error",
        timestamp: clientFailure.timestamp,
      };

      // Replace loading with error message
      const errorMessage: ChatMessage = {
        id: loadingMessage.id,
        role: "assistant",
        content: formattedMarkdown,
        timestamp: Date.now(),
        invocationId: streamErr?.invocationId,
        agentEvents: [...partialAgentEvents, errorAgentEvent],
        errors: [clientFailure],
        traceStatus: "error",
        isLoading: false,
      };

      // Persist client failure trace only if server did not already save one
      if (!streamErr?.traceSavedOnServer) {
        void persistTurnClientTrace(get().activeSessionId, {
          invocationId: streamErr?.invocationId,
          clientRequestId: streamErr?.clientRequestId,
          assistantMessageId: loadingMessage.id,
          userMessage: { content: userMessage.content, timestamp: userMessage.timestamp },
          assistantErrorContent: formattedMarkdown,
          partialAgentEvents: [...partialAgentEvents, errorAgentEvent],
          clientFailureTrace: clientFailure,
        });
      }

      set((state) => {
        const newState = {
          ...state,
          messages: state.messages.map((m) =>
            m.id === loadingMessage.id ? errorMessage : m
          ),
          isLoading: false,
          error: message,
        };
        return { ...newState, ...syncSession(newState) };
      });
    }
  };

  return {
  sessions: [],
  activeSessionId: null,
  messages: [],
  isLoading: false,
  error: null,
  isChatOpen: false,
  isChatMinimized: false,
  isTransparentMode: false,
  userLocation: null,
  mySharedSessions: [],
  selectedLayersForChat: [],
  selectedFilesForChat: [],
  permissionRequest: null,
  queryResultsPanel: [],
  isQueryPanelOpen: false,
  mapSqlChat: {
    isOpen: false,
    messages: [],
    isLoading: false,
    clickCoords: null,
  },

  clearPermissionRequest: () => set({ permissionRequest: null }),

  addSelectedFile: (path: string) => {
    try {
      const { useDataReferenceStore } = require("@/stores/useDataReferenceStore");
      useDataReferenceStore.getState().syncFromAttachedFiles([path]);
    } catch {}
    set((state) => {
      if (state.selectedFilesForChat.includes(path)) return state;
      return { selectedFilesForChat: [...state.selectedFilesForChat, path] };
    });
  },

  removeSelectedFile: (path: string) => {
    set((state) => ({
      selectedFilesForChat: state.selectedFilesForChat.filter((p) => p !== path)
    }));
  },

  clearSelectedFiles: () => set({ selectedFilesForChat: [] }),

  addQueryResults: (results: QueryResultData[]) => {
    set((state) => ({
      queryResultsPanel: [...results, ...state.queryResultsPanel],
      isQueryPanelOpen: true,
    }));
    
    // Save to Supabase in background (only if <= 10MB; if > 10MB, queryResultService prompts user via toast)
    const { activeSessionId } = get();
    const { user, isImpersonating } = useAuthStore.getState();
    if (user && !isImpersonating && activeSessionId && !activeSessionId.startsWith("shared-")) {
      const dbUserId = user.id;
      for (const result of results) {
        queryResultService
          .saveResult(dbUserId, activeSessionId, result, false)
          .catch((e) => {
            console.error("Background save failed for query result:", e);
          });
      }
    }
  },

  clearQueryResults: () => {
    set({ queryResultsPanel: [], isQueryPanelOpen: false });
    // Remove all duckdb layers from map and clear hover
    const mapStore = useMapStore.getState();
    const filteredFeatures = mapStore.mapFeatures.filter(f => !f.properties?.layerId?.startsWith('duckdb_'));
    mapStore.setMapFeatures(filteredFeatures);
    mapStore.clearVisualizationLayers();
    mapStore.setHoverInfo(null);
    mapStore.setLockedHoverInfo(null);
  },

  removeQueryResult: async (queryId: string) => {
    if (guardReadOnlyImpersonation()) return;
    const auth = useAuthStore.getState();
    const { activeSessionId } = get();
    
    // Optimistic UI update
    set((state) => ({
      queryResultsPanel: state.queryResultsPanel.filter(q => q.queryId !== queryId),
      isQueryPanelOpen: state.queryResultsPanel.length > 1 ? state.isQueryPanelOpen : false
    }));

    // Remove layer from map and clear hover
    const mapStore = useMapStore.getState();
    const layerId = `duckdb_${queryId}`;
    const filteredFeatures = mapStore.mapFeatures.filter(f => f.properties?.layerId !== layerId);
    if (filteredFeatures.length !== mapStore.mapFeatures.length) {
      mapStore.setMapFeatures(filteredFeatures);
    }
    // Also remove visualization layer
    mapStore.removeVisualizationLayer(queryId);
    mapStore.setHoverInfo(null);
    mapStore.setLockedHoverInfo(null);

    if (auth.user && activeSessionId && !activeSessionId.startsWith("shared-")) {
      const dbUserId = auth.user.id;
      try {
        await queryResultService.deleteResult(dbUserId, queryId);
      } catch (error) {
        console.error("Failed to delete query result from Supabase:", error);
      }
    }
  },

  fetchQueryResults: async (sessionId: string) => {
    const auth = useAuthStore.getState();
    if (!auth.user || sessionId.startsWith("shared-")) return;
    
    const dbUserId = auth.user.id;
    try {
      const queryResults = await queryResultService.fetchResultsBySession(dbUserId, sessionId);
      set({ 
        queryResultsPanel: queryResults,
        isQueryPanelOpen: queryResults.length > 0
      });
    } catch (error) {
      console.error("Failed to fetch query results:", error);
    }
  },

  toggleQueryPanel: () => set((state) => ({ isQueryPanelOpen: !state.isQueryPanelOpen })),

  sendMessage: async (text: string) => {
    await dispatchChatTurn(text);
  },

  respondToPermission: async (
    option: string,
    targetRequest?: PermissionRequestPayload,
  ) => {
    const state = get();
    const req = targetRequest || state.permissionRequest;
    if (!req || !option.trim() || state.isLoading) return;

    const confirmed = !isNegativePermissionOption(option, req);
    const decidedAt = Date.now();

    set((s) => {
      const updatedMessages = s.messages.map((m) => {
        if (!m.permissionDetails) return m;
        const matchesId =
          Boolean(req.confirmationId) &&
          m.permissionDetails.confirmationId === req.confirmationId;
        const matchesPending =
          !req.confirmationId &&
          m.permissionDetails.status === "pending" &&
          m.permissionDetails.for_tool === req.for_tool;
        if (!matchesId && !matchesPending) return m;
        return {
          ...m,
          permissionDetails: {
            ...m.permissionDetails,
            status: confirmed ? ("approved" as const) : ("declined" as const),
            selectedOption: option,
            decidedAt,
          },
        };
      });
      const nextState = {
        ...s,
        permissionRequest: null,
        messages: updatedMessages,
      };
      return { ...nextState, ...syncSession(nextState) };
    });

    await dispatchChatTurn(option, {
      isPermissionResponse: true,
      toolConfirmationResponse: {
        confirmationId: req.confirmationId,
        invocationId: req.invocationId,
        toolName: req.for_tool,
        confirmed,
        selectedOption: option,
        ...(req.args ? { payload: { args: req.args } } : {}),
      },
    });
  },

  editAndResendMessage: async (messageId: string, newText: string) => {
    if (guardReadOnlyImpersonation()) return;
    const state = get();
    if (state.isLoading || !newText.trim()) return;

    const messageIndex = state.messages.findIndex(m => m.id === messageId);
    if (messageIndex === -1) return;

    // Truncate messages to remove this message and everything after it
    set((s) => {
      const newState = {
        ...s,
        messages: s.messages.slice(0, messageIndex),
        error: null,
      };
      return { ...newState, ...syncSession(newState) };
    });

    // Call normal sendMessage with the new text
    await get().sendMessage(newText);
  },

  clearMessages: () => set((state) => {
    const newSessionId = generateId();
    const newState = { ...state, activeSessionId: newSessionId, messages: [], error: null, permissionRequest: null };
    return { ...newState, ...syncSession(newState) };
  }),
  clearError: () => set({ error: null }),
  setChatOpen: (open: boolean) => set({ isChatOpen: open, isChatMinimized: false }),
  toggleMinimize: () => set((state) => ({ isChatMinimized: !state.isChatMinimized })),
  toggleTransparentMode: () => set((state) => ({ isTransparentMode: !state.isTransparentMode })),
  
  setActiveSession: (id: string) => {
    const state = get();
    const session = state.sessions.find(s => s.id === id);
    if (!session) return;
    saveActiveSessionId(id);
    set({ activeSessionId: id, messages: session.messages, error: null, permissionRequest: null, isChatOpen: true, isChatMinimized: false });
    // Load layers for this session and render on map
    fetchSessionLayers(id).then((layers) => {
      if (get().activeSessionId !== id) return;
      if (layers.length > 0) {
        useMapStore.getState().setMapFeatures(layers);
        useMapStore.getState().triggerZoomToFit();
        console.log(`[ChatStore] Loaded ${layers.length} persisted layers for session ${id}`);
      } else {
        useMapStore.getState().setMapFeatures([]);
      }
    });
  },
  
  createNewSession: () => {
    const auth = useAuthStore.getState();
    if (!auth.user) {
      auth.setAuthModalOpen(true);
      return;
    }
    if (guardReadOnlyImpersonation()) return;

    set((state) => {
      const newSession: ChatSession = {
        id: generateId(),
        title: "New Chat",
        messages: [],
        updatedAt: Date.now(),
        hasLoadedHistory: true,
      };
      saveActiveSessionId(newSession.id);
      // Clear map when creating a new session
      useMapStore.getState().setMapFeatures([]);
      return {
        sessions: [newSession, ...state.sessions],
        activeSessionId: newSession.id,
        messages: [],
        error: null,
        permissionRequest: null,
        isChatOpen: true,
        isChatMinimized: false,
        queryResultsPanel: [],
        isQueryPanelOpen: false,
      };
    });
  },

  reloadWorkspaceForAccountChange: async () => {
    inFlightFetchSessions = null;
    invalidateSessionLayerCache();
    invalidateQueryResultsCache();
    saveActiveSessionId(null);

    const mapStore = useMapStore.getState();
    mapStore.clearFeatures();
    mapStore.setHoverInfo(null);

    set({
      sessions: [],
      activeSessionId: null,
      messages: [],
      isLoading: false,
      error: null,
      mySharedSessions: [],
      selectedLayersForChat: [],
      selectedFilesForChat: [],
      permissionRequest: null,
      queryResultsPanel: [],
      isQueryPanelOpen: false,
      mapSqlChat: {
        isOpen: false,
        messages: [],
        isLoading: false,
        clickCoords: null,
      },
    });

    await Promise.all([
      get().fetchSessions(),
      get().fetchMySharedSessions(),
    ]);
  },

  fetchSessions: async () => {
    const auth = useAuthStore.getState();
    if (!auth.user) return;
    if (inFlightFetchSessions) return inFlightFetchSessions;

    inFlightFetchSessions = (async () => {
      try {
        const res = await fetch("/api/adk-chat/sessions", { cache: "no-store" });
        if (!res.ok) throw new Error("Failed to fetch sessions");
        const data = await res.json();

        if (data.sessions && Array.isArray(data.sessions)) {
          const isImpersonating = Boolean(
            data.isImpersonating || useAuthStore.getState().isImpersonating,
          );
          set((state) => {
            const mergedSessions: ChatSession[] = data.sessions.map((s: any) => {
              const existing = state.sessions.find((es) => es.id === s.id);
              return {
                id: s.id,
                title: s.title || `Chat ${s.id.slice(-6)}`,
                messages: existing ? existing.messages : [],
                updatedAt: s.updatedAt || Date.now(),
                hasLoadedHistory: existing ? existing.hasLoadedHistory : false,
              };
            });

            // Merge in recently viewed shared sessions from local storage only for own account
            if (isImpersonating) {
              return { sessions: mergedSessions };
            }
            const recentShared = getRecentSharedSessions();
            // Filter out any shared sessions already in the list (just in case)
            const newShared = recentShared.filter((rs) => !mergedSessions.find((ms) => ms.id === rs.id));

            return { sessions: [...mergedSessions, ...newShared] };
          });

          // Auto-load saved active session (or latest session) on browser refresh unless viewing a share link
          const hasShareParam =
            typeof window !== "undefined" &&
            Boolean(new URLSearchParams(window.location.search).get("shareId"));
          const { activeSessionId, loadSessionHistory } = get();
          if (!hasShareParam && !activeSessionId && data.sessions.length > 0) {
            const savedId = getSavedActiveSessionId();
            const targetSession =
              (savedId && data.sessions.find((s: any) => s.id === savedId)) ||
              data.sessions[0];
            await loadSessionHistory(targetSession.id);
          }
        }
      } catch (e) {
        console.error("Failed to fetch ADK sessions:", e);
        toast.error("Failed to fetch chat history");
      } finally {
        inFlightFetchSessions = null;
      }
    })();

    return inFlightFetchSessions;
  },

  loadSessionHistory: async (sessionId: string) => {
    const state = get();
    
    // Redirect to shared session loading if this is a shared session ID
    if (sessionId.startsWith("shared-")) {
      const shareId = sessionId.replace("shared-", "");
      return get().loadSharedSession(shareId);
    }

    saveActiveSessionId(sessionId);
    const existingSession = state.sessions.find(s => s.id === sessionId);
    
    // Serve messages from cache if already loaded, while ensuring layers + query results sync cleanly from cache
    if (
      existingSession &&
      (existingSession.hasLoadedHistory || (existingSession.messages && existingSession.messages.length > 0))
    ) {
      console.log(`[ChatStore] ⚡ Serving chat, traces & map actions from cache for session ${sessionId}`);
      set({ 
        isLoading: true, 
        activeSessionId: sessionId,
        messages: existingSession.messages,
        permissionRequest: null,
        isChatOpen: true,
        isChatMinimized: false
      });
      
      const [layers] = await Promise.all([
        fetchSessionLayers(sessionId),
        get().fetchQueryResults(sessionId),
      ]);
      if (get().activeSessionId !== sessionId) return;

      useMapStore.getState().setMapFeatures(layers.length > 0 ? layers : []);
      if (layers.length > 0) useMapStore.getState().triggerZoomToFit();
      
      set({ 
        activeSessionId: sessionId,
        messages: existingSession.messages,
        isChatOpen: true,
        isChatMinimized: false,
        isLoading: false,
      });
      return;
    }

    const toastId = toast.loading("Loading session...");
    set({ isLoading: true, activeSessionId: sessionId, permissionRequest: null });
    try {
      const auth = useAuthStore.getState();
      const dbUserId = auth.actingAs?.id || auth.user?.id || "";

      const [sessionData, layers, queryResults] = await Promise.all([
        fetch(`/api/adk-chat/sessions/${sessionId}`)
          .then(async (r) => (r.ok ? r.json() : null))
          .catch(() => null),
        fetchSessionLayers(sessionId),
        dbUserId
          ? queryResultService.fetchResultsBySession(dbUserId, sessionId).catch((err) => {
              console.warn("[ChatStore] Failed to fetch query results (non-fatal):", err);
              return [];
            })
          : Promise.resolve([]),
      ]);

      // Ignore stale responses if the user switched sessions while loading
      if (get().activeSessionId !== sessionId) {
        toast.dismiss(toastId);
        return;
      }

      const loadedMessages = Array.isArray(sessionData?.messages) ? sessionData.messages : [];
      const hasSessionOrLayers = Boolean(sessionData?.messages) || layers.length > 0;

      if (hasSessionOrLayers) {
        set((state) => {
          const updatedSessions = state.sessions.map((s) =>
            s.id === sessionId ? { ...s, messages: loadedMessages, hasLoadedHistory: true } : s
          );
          return {
            activeSessionId: sessionId,
            messages: loadedMessages,
            sessions: updatedSessions,
            isLoading: false,
            isChatOpen: true,
            isChatMinimized: false,
            queryResultsPanel: queryResults,
            isQueryPanelOpen: queryResults.length > 0
          };
        });

        // Always render persisted layers for this session (even if chat messages are empty)
        if (layers.length > 0) {
          useMapStore.getState().setMapFeatures(layers);
          useMapStore.getState().triggerZoomToFit();
          console.log(`[ChatStore] Loaded ${layers.length} persisted layers for session ${sessionId}`);
        } else {
          useMapStore.getState().setMapFeatures([]);
        }
        toast.success("Session loaded successfully", { id: toastId });
      } else {
        set({ isLoading: false });
        useMapStore.getState().setMapFeatures([]);
        toast.error("Failed to load session data", { id: toastId });
      }
    } catch (e) {
      console.error("Failed to load ADK session history:", e);
      if (get().activeSessionId === sessionId) {
        set({ isLoading: false });
      }
      toast.error("Error loading session", { id: toastId });
    }
  },

  loadSharedSession: async (shareId: string) => {
    const sessionId = `shared-${shareId}`;
    const state = get();
    const existingSession = state.sessions.find(s => s.id === sessionId);

    if (existingSession && existingSession.messages && existingSession.messages.length > 0) {
      console.log(`[ChatStore] ⚡ Serving shared chat from cache for session ${sessionId}`);
      const cachedQueryResults = await queryResultService
        .fetchResultsBySession("", sessionId)
        .catch(() => []);
      const layers = await fetchSessionLayers(sessionId);
      useMapStore.getState().setMapFeatures(layers.length > 0 ? layers : []);
      if (layers.length > 0) useMapStore.getState().triggerZoomToFit();

      set({
        isLoading: false,
        activeSessionId: sessionId,
        messages: existingSession.messages,
        isChatOpen: true,
        isChatMinimized: false,
        queryResultsPanel: cachedQueryResults,
        isQueryPanelOpen: cachedQueryResults.length > 0,
      });
      return;
    }

    const toastId = toast.loading("Loading shared session...");
    set({ isLoading: true });
    try {
      const res = await fetch(`/api/adk-chat/share/${shareId}`);
      const data = await res.json();
      if (data.messages) {
        const sessionId = `shared-${shareId}`;
        setQueryResultsCache(sessionId, data.queryResults || []);

        const sessionToSave = {
          id: sessionId,
          title: data.title || "Shared Chat",
          messages: [],
          updatedAt: data.updatedAt || Date.now(),
        };
        saveRecentSharedSession(sessionToSave);

        set((state) => {
          const existingSession = state.sessions.find(s => s.id === sessionId);
          
          let updatedSessions = state.sessions;
          if (!existingSession) {
            updatedSessions = [
              {
                id: sessionId,
                title: data.title || "Shared Chat",
                messages: data.messages,
                updatedAt: data.updatedAt || Date.now(),
              },
              ...state.sessions
            ];
          } else {
            updatedSessions = state.sessions.map((s) =>
              s.id === sessionId ? { ...s, messages: data.messages } : s
            );
          }

          return {
            activeSessionId: sessionId,
            messages: data.messages,
            sessions: updatedSessions,
            isLoading: false,
            isChatOpen: true,
            isChatMinimized: false,
            queryResultsPanel: data.queryResults || [],
            isQueryPanelOpen: data.queryResults && data.queryResults.length > 0
          };
        });

        // Load shared session layers if available (hydrating any storage-backed layers directly)
        if (data.layers && Array.isArray(data.layers) && data.layers.length > 0) {
          const { layers: hydratedLayers } = await hydrateStorageLayers(data.layers);
          setSessionLayersCache(sessionId, hydratedLayers);
          useMapStore.getState().setMapFeatures(hydratedLayers);
          if (hydratedLayers.length > 0) {
            useMapStore.getState().triggerZoomToFit();
          }
          console.log(`[ChatStore] Loaded ${hydratedLayers.length} layers for shared session ${shareId}`);
        } else {
          setSessionLayersCache(sessionId, []);
          useMapStore.getState().setMapFeatures([]);
        }
        toast.success("Shared session loaded", { id: toastId });
      } else {
        set({ isLoading: false });
        toast.error("Failed to load shared session data", { id: toastId });
      }
    } catch (e) {
      console.error("Failed to load shared session:", e);
      set({ isLoading: false });
      toast.error("Error loading shared session", { id: toastId });
    }
  },

  clearSharedSessionCache: (sessionId?: string) => {
    if (sessionId) {
      removeRecentSharedSession(sessionId);
      set((state) => ({
        sessions: state.sessions.filter((s) => s.id !== sessionId)
      }));
      toast.success("Shared session cleared from cache");
    } else {
      clearRecentSharedSessions();
      set((state) => ({
        sessions: state.sessions.filter((s) => !s.id.startsWith("shared-"))
      }));
      toast.success("All shared sessions cleared from cache");
    }
  },

  deleteSession: async (sessionId: string) => {
    const auth = useAuthStore.getState();
    if (!auth.user) {
      auth.setAuthModalOpen(true);
      return;
    }
    if (guardReadOnlyImpersonation()) return;

    if (sessionId.startsWith("shared-")) {
      toast.error("Shared sessions cannot be deleted.");
      return;
    }

    try {
      const deletePromise = (async () => {
        invalidateSessionLayerCache(sessionId);
        invalidateQueryResultsCache(sessionId);
        const res = await fetch(`/api/adk-chat/sessions/${sessionId}`, { method: 'DELETE' });
        if (!res.ok) throw new Error("Failed to delete session");
      })();

      toast.promise(deletePromise, {
        loading: "Deleting session...",
        success: "Session deleted successfully",
        error: "Failed to delete session",
      });

      await deletePromise;
      
      set((state) => {
        const filtered = state.sessions.filter(s => s.id !== sessionId);
        const activeSessionId = state.activeSessionId === sessionId 
          ? (filtered.length > 0 ? filtered[0].id : null)
          : state.activeSessionId;
          
        return {
          sessions: filtered,
          activeSessionId,
          messages: activeSessionId === state.activeSessionId ? state.messages : [],
        };
      });
      
      // Auto load the new active session if it changed
      const currentActiveId = get().activeSessionId;
      saveActiveSessionId(currentActiveId);
      if (currentActiveId && currentActiveId !== sessionId) {
        get().loadSessionHistory(currentActiveId);
      } else if (!currentActiveId) {
        get().createNewSession();
      }
    } catch (err: any) {
      console.error("Delete session error:", err);
    }
  },

  deleteAllSessions: async () => {
    const auth = useAuthStore.getState();
    if (!auth.user) {
      auth.setAuthModalOpen(true);
      return;
    }
    if (guardReadOnlyImpersonation()) return;

    try {
      // Delete layers for owned sessions first
      const sharedSessions = get().sessions.filter(s => s.id.startsWith("shared-"));
      const ownedSessions = get().sessions.filter(s => !s.id.startsWith("shared-"));

      const deletePromise = (async () => {
        for (const s of ownedSessions) {
          invalidateSessionLayerCache(s.id);
          invalidateQueryResultsCache(s.id);
        }
        const res = await fetch(`/api/adk-chat/sessions/all`, { method: 'DELETE' });
        if (!res.ok) throw new Error("Failed to delete all sessions");
      })();

      toast.promise(deletePromise, {
        loading: "Clearing all chats...",
        success: "All your chats have been cleared",
        error: "Failed to clear chats",
      });

      await deletePromise;
      
      useMapStore.getState().setMapFeatures([]);
      set({ sessions: sharedSessions, activeSessionId: null, messages: [] });
      get().createNewSession();
    } catch (err: any) {
      console.error("Delete all sessions error:", err);
    }
  },

  renameSession: async (sessionId: string, newTitle: string) => {
    if (guardReadOnlyImpersonation()) return;
    if (sessionId.startsWith("shared-")) {
      toast.error("Shared sessions cannot be renamed.");
      return;
    }

    // 1. Optimistic UI update
    set((state) => ({
      sessions: state.sessions.map((s) =>
        s.id === sessionId ? { ...s, title: newTitle } : s
      ),
      mySharedSessions: state.mySharedSessions.map((s) =>
        s.session_id === sessionId ? { ...s, title: newTitle } : s
      ),
    }));

    // 2. Persist in database
    try {
      const renamePromise = fetch(`/api/adk-chat/sessions/${sessionId}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: newTitle }),
      }).then(res => {
        if (!res.ok) throw new Error("Failed to rename");
      });

      toast.promise(renamePromise, {
        loading: "Renaming chat...",
        success: "Chat renamed successfully",
        error: "Failed to rename chat",
      });

      await renamePromise;
    } catch (err) {
      console.error("Failed to persist session rename:", err);
    }
  },

  initUserLocation: async () => {
    if (get().userLocation) return;
    
    if (typeof navigator !== "undefined" && navigator.geolocation) {
      try {
        const position = await new Promise<GeolocationPosition>((resolve, reject) => {
          navigator.geolocation.getCurrentPosition(resolve, reject, { 
            enableHighAccuracy: true, 
            timeout: 3000, 
            maximumAge: 60000 
          });
        });
        
        set({
          userLocation: {
            lat: position.coords.latitude,
            lng: position.coords.longitude,
          }
        });
      } catch (error) {
        console.warn("Geolocation error:", error);
      }
    }
  },

  fetchMySharedSessions: async () => {
    try {
      const res = await fetch("/api/adk-chat/share");
      if (res.ok) {
        const data = await res.json();
        if (data.success) {
          set({ mySharedSessions: data.sharedSessions });
        }
      }
    } catch (err) {
      console.error("Failed to fetch shared sessions:", err);
    }
  },

  toggleShareStatus: async (shareToken: string, isPublic: boolean) => {
    if (guardReadOnlyImpersonation()) return;
    try {
      const res = await fetch(`/api/adk-chat/share/${shareToken}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ is_public: isPublic }),
      });
      if (res.ok) {
        set((state) => ({
          mySharedSessions: state.mySharedSessions.map((s) =>
            s.share_token === shareToken ? { ...s, is_public: isPublic } : s
          ),
        }));
      }
    } catch (err) {
      console.error("Failed to toggle share status:", err);
    }
  },

  shareSession: async (sessionId: string, title?: string) => {
    if (guardReadOnlyImpersonation()) return null;
    try {
      const res = await fetch("/api/adk-chat/share", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ sessionId, title }),
      });
      const data = await res.json();
      if (data.success && data.shareToken) {
        get().fetchMySharedSessions();
        return data.shareToken;
      }
      return null;
    } catch (err) {
      console.error("Failed to share session:", err);
      return null;
    }
  },

  deleteSharedSession: async (shareToken: string) => {
    if (guardReadOnlyImpersonation()) return;
    try {
      const res = await fetch(`/api/adk-chat/share/${shareToken}`, {
        method: "DELETE",
      });
      if (res.ok) {
        set((state) => ({
          mySharedSessions: state.mySharedSessions.filter(
            (s) => s.share_token !== shareToken
          ),
        }));
      }
    } catch (err) {
      console.error("Failed to delete shared session:", err);
    }
  },
  addSelectedLayer: (layer: any) => {
    set((state) => {
      // Toggle: if already selected (by reference match on first feature), remove it
      const firstFeatId = JSON.stringify(layer?.features?.[0]?.geometry);
      const alreadyIdx = state.selectedLayersForChat.findIndex(
        (l) => JSON.stringify(l?.features?.[0]?.geometry) === firstFeatId
      );
      if (alreadyIdx !== -1) {
        return { selectedLayersForChat: state.selectedLayersForChat.filter((_, i) => i !== alreadyIdx) };
      }
      return { selectedLayersForChat: [...state.selectedLayersForChat, layer] };
    });
  },

  clearSelectedLayers: () => set({ selectedLayersForChat: [] }),

  // ─── Map SQL Floating Chat ────────────────────────────────────
  openMapSqlChat: (coords) => set({
    isChatMinimized: true,
    mapSqlChat: {
      isOpen: true,
      messages: [],
      isLoading: false,
      clickCoords: coords,
    },
  }),

  closeMapSqlChat: () => {
    const { mapSqlChat, messages, activeSessionId } = get();
    if (mapSqlChat.messages.length > 0) {
      const completedMessages = mapSqlChat.messages.filter((m) => !m.isLoading);
      const mergedMessages = [...messages, ...completedMessages];

      set((state) => {
        const newState = {
          ...state,
          messages: mergedMessages,
          isChatMinimized: false,
          isChatOpen: true,
          mapSqlChat: { isOpen: false, messages: [], isLoading: false, clickCoords: null },
        };
        return { ...newState, ...syncSession(newState) };
      });
    } else {
      set({ mapSqlChat: { isOpen: false, messages: [], isLoading: false, clickCoords: null } });
    }
  },

  sendMapSqlMessage: async (text: string, additionalContext?: string) => {
    const auth = useAuthStore.getState();
    if (!auth.user) {
      auth.setAuthModalOpen(true);
      return;
    }
    if (guardReadOnlyImpersonation()) return;

    const currentState = get();
    if (!text.trim() || currentState.mapSqlChat.isLoading) return;

    const sqlModelSettings = useModelSettingsStore.getState();
    const sqlModel = sqlModelSettings.getSelectedModel();
    if (!sqlModel) {
      toast.error("No model selected");
      return;
    }
    const sqlApiKey = sqlModelSettings.getApiKeyForModel(sqlModel);
    if (sqlModel.requiresApiKey && !sqlApiKey) {
      sqlModelSettings.openApiKeySetup(sqlModel.provider);
      return;
    }

    // Ensure location
    if (!currentState.userLocation) {
      await get().initUserLocation();
    }

    // Ensure active session
    if (!get().activeSessionId) {
      get().createNewSession();
    }

    const userMessage: ChatMessage = {
      id: generateId(),
      role: "user",
      content: text.trim(),
      timestamp: Date.now(),
    };

    const loadingMessage: ChatMessage = {
      id: generateId(),
      role: "assistant",
      content: "",
      timestamp: Date.now(),
      isLoading: true,
    };

    set((state) => ({
      mapSqlChat: {
        ...state.mapSqlChat,
        messages: [...state.mapSqlChat.messages, userMessage, loadingMessage],
        isLoading: true,
      },
    }));

    try {
      const { getSelectedModel, getApiKeyForModel, openApiKeySetup } = useModelSettingsStore.getState();
      const model = getSelectedModel();
      if (!model) throw new Error("No model selected");

      const apiKey = getApiKeyForModel(model);
      if (model.requiresApiKey && !apiKey) {
        openApiKeySetup(model.provider);
        return;
      }

      const clickCoords = get().mapSqlChat.clickCoords;
      let combinedContext = clickCoords
        ? `\n\n[MAP_SQL_CONTEXT]\nUser right-clicked on map at coordinates: lat=${clickCoords.lat.toFixed(6)}, lng=${clickCoords.lng.toFixed(6)}\nThis is a quick SQL/analysis query from the map context menu. Keep responses concise and focused.\n[/MAP_SQL_CONTEXT]`
        : "";

      if (additionalContext) {
        combinedContext += `\n\n${additionalContext}`;
      }

      const rawHistory = get()
        .mapSqlChat.messages.filter((m) => !m.isLoading);
      const conversationHistory = rawHistory.map((m, idx) => {
        if (idx === rawHistory.length - 1 && m.role === "user") {
          return { role: m.role, content: m.content + combinedContext };
        }
        return { role: m.role, content: m.content };
      });

      const finalData = await streamAdkChat({
        payload: {
          messages: conversationHistory,
          sessionId: get().activeSessionId,
          modelId: model.id,
          provider: model.provider,
          apiKey,
          userLocation: get().userLocation,
          mapViewState: useMapStore.getState().mapViewState,
          baseMap: useMapStore.getState().baseMap,
        },
        defaultHttpError: "Failed to get response",
        onStatus: (message) => {
          set((state) => ({
            mapSqlChat: {
              ...state.mapSqlChat,
              messages: state.mapSqlChat.messages.map((m) =>
                m.id === loadingMessage.id ? { ...m, statusMessage: message } : m
              ),
            },
          }));
        },
        onStream: (chunk) => {
          set((state) => ({
            mapSqlChat: {
              ...state.mapSqlChat,
              messages: state.mapSqlChat.messages.map((m) =>
                m.id === loadingMessage.id ? { ...m, content: m.content + chunk } : m
              ),
            },
          }));
        },
        onAgentEvent: (evt) => {
          set((state) => ({
            mapSqlChat: {
              ...state.mapSqlChat,
              messages: state.mapSqlChat.messages.map((m) =>
                m.id === loadingMessage.id
                  ? { ...m, agentEvents: [...(m.agentEvents || []), evt] }
                  : m
              ),
            },
          }));
        },
      });

      // Execute client commands if any
      let sqlExecutionMessages: string[] = [];
      let sqlMapActions: MapActionTrace[] = [];
      let sqlMapErrors: AgentFailureTrace[] = [];
      if (finalData.clientToolCommands?.length > 0) {
        const cmds = finalData.clientToolCommands.filter((c: any) => c.type !== "REQUEST_PERMISSION");
        if (cmds.length > 0) {
          const execRes = await executeAndTrackMapCommands(cmds, get().activeSessionId);
          sqlExecutionMessages = execRes.executionMessages;
          sqlMapActions = execRes.mapActions;
          sqlMapErrors = execRes.mapErrors;
        }
      }

      // Push query results to panel
      if (finalData.queryResults?.length > 0) {
        get().addQueryResults(finalData.queryResults);
      }

      const loadingSnapshot = get().mapSqlChat.messages.find(m => m.id === loadingMessage.id);
      const streamedContent = loadingSnapshot?.content || "";
      let content = finalData.content?.text || streamedContent || "";
      if (!content.trim() && Array.isArray(finalData.errors) && finalData.errors.length > 0) {
        content = finalData.errors.map((e: any) => `⚠️ **${e.agent || "AI"}**: ${e.message || "Error"}`).join("\n");
      }
      if (!content.trim() && sqlExecutionMessages.length > 0) {
        content = sqlExecutionMessages.join("\n");
      }
      if (!content.trim()) {
        content = "*(Task completed)*";
      }

      const serverFailureTraces: AgentFailureTrace[] = Array.isArray(finalData.failureTraces)
        ? finalData.failureTraces
        : [];
      const combinedSqlErrors: AgentFailureTrace[] = [...serverFailureTraces, ...sqlMapErrors];
      const sqlTraceStatus: TurnTraceStatus =
        finalData.traceStatus === "error" || (sqlMapErrors.length > 0 && !sqlMapActions.some((a) => a.success) && !content.trim())
          ? "error"
          : finalData.traceStatus === "partial_failure" || sqlMapErrors.length > 0
            ? "partial_failure"
            : "success";

      const assistantMessage: ChatMessage = {
        id: loadingMessage.id,
        role: "assistant",
        content,
        timestamp: Date.now(),
        invocationId: finalData.invocationId,
        toolCalls: finalData.toolCalls,
        agentEvents: loadingSnapshot?.agentEvents,
        usage: finalData.usage,
        isLoading: false,
        executionMessages: sqlExecutionMessages.length > 0 ? sqlExecutionMessages : undefined,
        mapActions: sqlMapActions.length > 0 ? sqlMapActions : undefined,
        errors: combinedSqlErrors.length > 0 ? combinedSqlErrors : undefined,
        traceStatus: sqlTraceStatus,
        durationMs: finalData.durationMs,
        modelId: finalData.modelId || model.id,
        queryResults: finalData.queryResults || undefined,
      };

      if (sqlMapActions.length > 0 || sqlExecutionMessages.length > 0) {
        void persistTurnClientTrace(get().activeSessionId, {
          invocationId: finalData.invocationId,
          clientRequestId: finalData.clientRequestId,
          assistantMessageId: assistantMessage.id,
          mapActions: sqlMapActions,
          executionMessages: sqlExecutionMessages,
          modelId: finalData.modelId || model.id,
          durationMs: finalData.durationMs,
        });
      }

      set((state) => ({
        mapSqlChat: {
          ...state.mapSqlChat,
          messages: state.mapSqlChat.messages.map((m) =>
            m.id === loadingMessage.id ? assistantMessage : m
          ),
          isLoading: false,
        },
      }));
    } catch (error) {
      const streamErr = error as AdkStreamError;
      const message = error instanceof Error ? error.message : "Failed to get response";
      toast.error(message);

      const loadingSnapshot = get().mapSqlChat.messages.find((m) => m.id === loadingMessage.id);
      const partialAgentEvents = loadingSnapshot?.agentEvents || [];
      const clientFailure: AgentFailureTrace = {
        id: `cfail_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
        invocationId: streamErr?.invocationId,
        agentName: "client",
        phase: streamErr?.httpStatus ? "client_request" : "stream",
        errorCode: streamErr?.httpStatus ? `HTTP_${streamErr.httpStatus}` : "CLIENT_SQL_ERROR",
        message,
        ...(streamErr?.httpStatus ? { httpStatus: streamErr.httpStatus } : {}),
        recoverable: false,
        timestamp: Date.now(),
      };
      const errorAgentEvent: AgentEventInfo = {
        agentName: "client",
        type: "error",
        description: `❌ ${clientFailure.errorCode}: ${message.slice(0, 120)}`,
        errorCode: clientFailure.errorCode,
        errorMessage: message,
        status: "error",
        timestamp: clientFailure.timestamp,
      };
      const errMarkdown = `### ⚠️ Error\n\n${message}`;

      if (!streamErr?.traceSavedOnServer) {
        void persistTurnClientTrace(get().activeSessionId, {
          invocationId: streamErr?.invocationId,
          clientRequestId: streamErr?.clientRequestId,
          assistantMessageId: loadingMessage.id,
          userMessage: { content: userMessage.content, timestamp: userMessage.timestamp },
          assistantErrorContent: errMarkdown,
          partialAgentEvents: [...partialAgentEvents, errorAgentEvent],
          clientFailureTrace: clientFailure,
        });
      }

      const errorMessage: ChatMessage = {
        id: loadingMessage.id,
        role: "assistant",
        content: errMarkdown,
        timestamp: Date.now(),
        invocationId: streamErr?.invocationId,
        agentEvents: [...partialAgentEvents, errorAgentEvent],
        errors: [clientFailure],
        traceStatus: "error",
        isLoading: false,
      };

      set((state) => ({
        mapSqlChat: {
          ...state.mapSqlChat,
          messages: state.mapSqlChat.messages.map((m) =>
            m.id === loadingMessage.id ? errorMessage : m
          ),
          isLoading: false,
        },
      }));
    }
  },
  };
});
