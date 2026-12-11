/**
 * Prompt & Token Optimization Utilities for Mapsense ADK Agents
 * ─────────────────────────────────────────────────────────────
 * Provides:
 * 1. Deterministic 0-token routing (`classifyDeterministicRoute`)
 * 2. Intent capability detection for dynamic InstructionProviders & tool pruning
 * 3. Safe per-model `thinkingConfig` builder
 * 4. Historical `[ACTIVE_MAP_LAYERS]` / foreign-event trimmer + Gemini part sanitizer
 * 5. `SmartContextCompactor` fixing `@google/adk@1.3.0`'s promptTokenCount summation
 * ─────────────────────────────────────────────────────────────
 */

import {
  type BaseContextCompactor,
  type BaseLlm,
  type BaseSummarizer,
  type CompactedEvent,
  type Event,
  type InvocationContext,
  type LlmRequest,
  LlmSummarizer,
  TokenBasedContextCompactor,
  isCompactedEvent,
  stringifyContent,
} from "@google/adk";
import { ThinkingLevel, type Part, type ThinkingConfig } from "@google/genai";

export interface MutableContentPart extends Part {
  function_call?: Part["functionCall"];
  function_response?: Part["functionResponse"];
  inline_data?: Part["inlineData"];
  file_data?: Part["fileData"];
}

export interface ContentLike {
  role?: string;
  parts?: MutableContentPart[];
}

export interface ContextLike {
  userContent?: ContentLike;
  invocationContext?: {
    session?: {
      events?: Array<{
        author?: string;
        content?: ContentLike;
      }>;
    };
  };
  session?: {
    events?: Array<{
      author?: string;
      content?: ContentLike;
    }>;
  };
}

export type DeterministicTargetAgent = "duckdb_agent" | "map_ui_agent";
export type MapUiToolMode = "locus" | "style" | "nav_layers" | "all";
export type AgentThinkingRole = "router" | "ui" | "specialist" | "verifier";

export interface PromptCapabilities {
  cleanText: string;
  hasSelectedLayers: boolean;
  hasMapSqlContext: boolean;
  hasActiveMapLayers: boolean;
  hasAttachedLocalFiles: boolean;
  hasAttachedBoundary: boolean;
  hasRemoteUrl: boolean;
  isLocusScore: boolean;
  isStyling: boolean;
  isSql: boolean;
  isDrawingOrGeoOps: boolean;
  isNavOrLoad: boolean;
  permissionToolName: string | null;
}

const INJECTED_BLOCKS_REGEX =
  /\[ACTIVE_MAP_LAYERS\][\s\S]*?\[\/ACTIVE_MAP_LAYERS\]|\[SELECTED_MAP_LAYERS\][\s\S]*?\[\/SELECTED_MAP_LAYERS\]|\[MAP_SQL_CONTEXT\][\s\S]*?\[\/MAP_SQL_CONTEXT\]|\[ATTACHED_LOCAL_FILES\][\s\S]*?\[\/ATTACHED_LOCAL_FILES\]|\[ATTACHED_BOUNDARY_CONTEXT\][\s\S]*?\[\/ATTACHED_BOUNDARY_CONTEXT\]|\[PERMISSION_RESPONSE:[^\]]+\]/gi;

export function stripInjectedContextBlocks(text: string): string {
  return (text || "").replace(INJECTED_BLOCKS_REGEX, " ").replace(/\s+/g, " ").trim();
}

export function extractLatestUserTextFromContents(contents?: ContentLike[]): string {
  if (!Array.isArray(contents)) return "";
  for (let i = contents.length - 1; i >= 0; i--) {
    const content = contents[i];
    if (!content || content.role !== "user" || !Array.isArray(content.parts)) continue;
    const isForeignContextWrapper =
      typeof content.parts[0]?.text === "string" &&
      content.parts[0].text === "For context:";
    const hasFunctionResponse = content.parts.some((p) => Boolean(p?.functionResponse));
    if (isForeignContextWrapper || hasFunctionResponse) continue;

    const text = content.parts
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
    if (text.trim()) return text;
  }
  return "";
}

export function extractLatestUserTextFromContext(context?: ContextLike): string {
  const parts = context?.userContent?.parts;
  if (Array.isArray(parts)) {
    const joined = parts
      .map((p) => (typeof p?.text === "string" ? p.text : ""))
      .filter(Boolean)
      .join("\n");
    if (joined.trim()) return joined;
  }
  const events = context?.invocationContext?.session?.events ?? context?.session?.events;
  if (Array.isArray(events)) {
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i];
      if (evt?.author === "user" && Array.isArray(evt?.content?.parts)) {
        const joined = evt.content.parts
          .map((p) => (typeof p?.text === "string" ? p.text : ""))
          .filter(Boolean)
          .join("\n");
        if (joined.trim()) return joined;
      }
    }
  }
  return "";
}

export function detectPromptCapabilities(rawPrompt: string): PromptCapabilities {
  const prompt = rawPrompt || "";
  const cleanText = stripInjectedContextBlocks(prompt);
  const permMatch = prompt.match(/^\[PERMISSION_RESPONSE:([\w_]+)\]/i);

  const hasSelectedLayers = /\[SELECTED_MAP_LAYERS\]/i.test(prompt);
  const hasMapSqlContext = /\[MAP_SQL_CONTEXT\]/i.test(prompt);
  const hasActiveMapLayers = /\[ACTIVE_MAP_LAYERS\]/i.test(prompt);
  const hasAttachedLocalFiles = /\[ATTACHED_LOCAL_FILES\][\s\S]*local-file:\/\//i.test(prompt);
  const hasAttachedBoundary = /\[ATTACHED_BOUNDARY_CONTEXT\]/i.test(prompt);
  const hasRemoteUrl = /https?:\/\//i.test(cleanText);

  const pins = cleanText.match(/\b[1-9][0-9]{5}\b/g) || [];
  const hasLocusKeywords =
    /\b(locus|locusscore|location\s+score|livability|pincode\s+score|pin\s*code\s+score|dark\s*store)\b/i.test(
      cleanText,
    );
  const isComparePins =
    pins.length >= 2 && /\b(compare|vs|versus|comparison|better|score)\b/i.test(cleanText);
  const isSinglePinScore =
    pins.length === 1 &&
    /\b(score|evaluate|ka\s+score|rating|real\s*estate|fmcg|quick[\s-]*commerce)\b/i.test(
      cleanText,
    ) &&
    !/\b(find|hospital|school|atm|restaurant|cafe|park|route|directions|distance|boundary|zip\s*data|osm)\b/i.test(
      cleanText,
    );

  const isLocusScore = hasLocusKeywords || isComparePins || isSinglePinScore;

  const isStyling =
    /\b(colou?r|rang|style|styling|3d|extrude|extrusion|heatmap|hexagon|grid\s*layer|scatterplot|outline|highlight|gradient|palette|categorize|classify|value\s*groups?|reset\s*style|clear\s*style|styling\s*hata)\b/i.test(
      cleanText,
    );

  const isSql =
    /\b(sql|select|from|where|count|sum|avg|average|min|max|top|bottom|order|group|join|table|rows?|columns?|describe|schema|area|centroid|perimeter|filter|query|analy[sz]e|stats?|kitn[aei]|nikalo)\b/i.test(
      cleanText,
    ) || /[><=?;]/.test(cleanText);

  const isDrawingOrGeoOps =
    /\b(draw|marker|pin|point|line|polygon|circle|rectangle|edit|delete|remove\s+marker|move\s+marker|simplify|buffer|split|merge|select\s+layer|geojson)\b/i.test(
      cleanText,
    );

  const isNavOrLoad =
    /\b(zoom|rotate|rotation|north|fly|fit|base\s*map|satellite|dark|light|osm|clear\s*(map|layers?)|remove\s+all\s+layers|toggle|3d|2d|load|open|display|plot|local-file:\/\/)\b/i.test(
      cleanText,
    ) || hasAttachedLocalFiles;

  return {
    cleanText,
    hasSelectedLayers,
    hasMapSqlContext,
    hasActiveMapLayers,
    hasAttachedLocalFiles,
    hasAttachedBoundary,
    hasRemoteUrl,
    isLocusScore,
    isStyling,
    isSql,
    isDrawingOrGeoOps,
    isNavOrLoad,
    permissionToolName: permMatch?.[1] ?? null,
  };
}

/**
 * Deterministically routes unambiguous single-specialist requests with 0 LLM tokens.
 * Returns null whenever there is any multi-step, geographic search, OSM, or ambiguity.
 */
export function classifyDeterministicRoute(rawPrompt: string): DeterministicTargetAgent | null {
  if (!rawPrompt || !rawPrompt.trim()) return null;

  const caps = detectPromptCapabilities(rawPrompt);
  const { cleanText } = caps;

  if (caps.permissionToolName) {
    if (
      caps.permissionToolName.startsWith("map_") ||
      caps.permissionToolName === "score_pincode_locus" ||
      caps.permissionToolName === "compare_pincodes_locus_score"
    ) {
      return "map_ui_agent";
    }
    return null;
  }

  // Remote URLs, attached boundaries, or multi-step connectors go to planner LLM
  if (caps.hasRemoteUrl || caps.hasAttachedBoundary) return null;
  if (/\b(and\s+also|then|after\s+that|aur\s+phir|uske\s+baad|ke\s+baad)\b/i.test(cleanText)) {
    return null;
  }

  // Never hijack geographic routing, place search, or OSM boundary queries
  const hasRouteOrBoundaryConflict =
    /\b(route|directions|drive|driving|walk|walking|cycl|travel\s*time|eta|isochrone|geocode|reverse\s*geocode|distance\s+between|matrix|optimize|osm|district|zip\s*data|user\s*layers?|meri\s*layers|boundary)\b/i.test(
      cleanText,
    );
  const hasGeoOrPlatformIntent =
    hasRouteOrBoundaryConflict ||
    /\b(nearest|nearby|restaurant|cafe|hospital|school|college|atm|bank|park|hotel|pharmacy|supermarket)\b/i.test(
      cleanText,
    );

  // 1. LocusScore / PIN comparison (allows amenity filter words like schools/hospitals, but not route/boundary conflicts)
  if (caps.isLocusScore && !caps.isSql && !caps.isDrawingOrGeoOps && !hasRouteOrBoundaryConflict) {
    return "map_ui_agent";
  }

  // 2. [SELECTED_MAP_LAYERS] or [MAP_SQL_CONTEXT]
  if (caps.hasSelectedLayers || caps.hasMapSqlContext) {
    if (caps.isSql && !caps.isStyling && !hasGeoOrPlatformIntent) {
      return "duckdb_agent";
    }
    if (caps.isStyling && !caps.isSql && !hasGeoOrPlatformIntent) {
      return "map_ui_agent";
    }
    return null;
  }

  // 3. [ATTACHED_LOCAL_FILES] (local-file://)
  if (caps.hasAttachedLocalFiles && !hasGeoOrPlatformIntent) {
    if (caps.isSql && !caps.isStyling) return "duckdb_agent";
    if (!caps.isSql && !caps.isStyling && /\b(load|show|open|display|plot|draw|render|dikhao)\b/i.test(cleanText)) {
      return "map_ui_agent";
    }
    return null;
  }

  if (hasGeoOrPlatformIntent) return null;

  // 4. Short, pure Map UI camera / base map / clear / style-reset commands
  if (
    cleanText.length <= 80 &&
    !caps.isSql &&
    !/\b([1-9][0-9]{5}|parquet|csv|geojson|data)\b/i.test(cleanText) &&
    /^(please\s+|plz\s+|ab\s+|isko\s+|map\s+|ko\s+)*(zoom\s*(in|out)|set\s+zoom\s+(to\s+)?\d+|rotate(\s+by)?\s*-?\d+|reset\s+rotation|face\s+north|fit\s*(bounds|all)|clear\s*(the\s*)?(map|all\s*layers|layers)|remove\s+all\s+layers|switch\s+to\s+(satellite|osm|carto[- ]?(light|dark)|dark|light)(\s+map)?|set\s+base(\s*map)?\s+(to\s+)?(satellite|osm|carto[- ]?(light|dark)|dark|light)|toggle\s*(3d|2d)|3d\s*view|2d\s*view|(reset|clear|remove)\s*(layer\s*)?(style|styling|colors?)|styling\s*hata\s*do)(\s+(karo|kardo|krdo|please|plz))*[.!?]*$/i.test(
      cleanText,
    )
  ) {
    return "map_ui_agent";
  }

  // 5. Pure visual styling on active layers (no SQL, no drawing/buffer)
  if (caps.hasActiveMapLayers && caps.isStyling && !caps.isSql && !caps.isDrawingOrGeoOps) {
    return "map_ui_agent";
  }

  return null;
}

/**
 * Determines the minimal tool subset mode for `map_ui_agent` so all 34 client tools
 * are not serialized into every single request.
 */
export function detectMapUiToolMode(rawPrompt: string): MapUiToolMode {
  const caps = detectPromptCapabilities(rawPrompt);
  if (caps.permissionToolName || caps.isDrawingOrGeoOps) return "all";
  if (caps.isLocusScore && !caps.isStyling && !caps.isSql) return "locus";
  if (caps.isStyling && !caps.isLocusScore) return "style";
  if (caps.isNavOrLoad && !caps.isStyling && !caps.isLocusScore && !caps.isSql) {
    return "nav_layers";
  }
  return "all";
}

const LOCUS_TOOLS = new Set([
  "compare_pincodes_locus_score",
  "score_pincode_locus",
  "map_fit_bounds",
  "map_fly_to",
  "map_clear_layers",
  "request_user_permission",
  "transfer_to_agent",
]);

const STYLE_TOOLS = new Set([
  "map_style_layer",
  "map_clear_layer_style",
  "map_toggle_layer",
  "map_toggle_3d",
  "map_fit_bounds",
  "run_client_duckdb_query",
  "request_user_permission",
  "transfer_to_agent",
]);

const NAV_LAYER_TOOLS = new Set([
  "map_toggle_3d",
  "map_zoom_in",
  "map_zoom_out",
  "map_set_zoom",
  "map_rotate",
  "map_reset_rotation",
  "map_fly_to",
  "map_fit_bounds",
  "map_clear_layers",
  "map_toggle_layer",
  "map_set_base",
  "map_load_url",
  "map_add_marker",
  "map_remove_marker",
  "map_move_marker",
  "map_add_geojson",
  "request_user_permission",
  "transfer_to_agent",
]);

/**
 * Prunes `request.config.tools[0].functionDeclarations` in-place for `map_ui_agent`.
 * Leaves `toolsDict` intact so execution never breaks.
 */
export function pruneMapUiToolDeclarations(
  request: Pick<LlmRequest, "config"> | { config?: { tools?: unknown[] } } | undefined,
  userPrompt: string,
): void {
  const tools = request?.config?.tools;
  if (!Array.isArray(tools) || tools.length === 0) return;

  const mode = detectMapUiToolMode(userPrompt);
  if (mode === "all") return;

  const allowSet =
    mode === "locus" ? LOCUS_TOOLS : mode === "style" ? STYLE_TOOLS : NAV_LAYER_TOOLS;

  for (const toolGroup of tools) {
    if (!toolGroup || typeof toolGroup !== "object" || !("functionDeclarations" in toolGroup)) {
      continue;
    }
    const typedGroup = toolGroup as { functionDeclarations?: Array<{ name?: string }> };
    if (!Array.isArray(typedGroup.functionDeclarations)) continue;
    const filtered = typedGroup.functionDeclarations.filter(
      (decl) => Boolean(decl?.name && allowSet.has(decl.name)),
    );
    // Only apply pruning if at least one tool remains
    if (filtered.length > 0) {
      typedGroup.functionDeclarations = filtered;
    }
  }
}

/**
 * Returns a model-compatible ThinkingConfig to prevent hidden reasoning token bloat
 * on routing, UI, and simple verification calls without risking 400 errors on Pro/legacy models.
 */
export function buildThinkingConfig(
  modelId: string,
  role: AgentThinkingRole,
): ThinkingConfig | undefined {
  const m = (modelId || "").toLowerCase();
  if (!m || m.includes("pro")) return undefined;

  if (m.includes("2.5-flash")) {
    return {
      thinkingBudget: role === "specialist" ? 256 : 0,
    };
  }

  if (/^gemini-3/i.test(m)) {
    return {
      thinkingLevel:
        role === "specialist" ? ThinkingLevel.LOW : ThinkingLevel.MINIMAL,
    };
  }

  return undefined;
}

const ACTIVE_MAP_LAYERS_BLOCK_RE =
  /\n*\[ACTIVE_MAP_LAYERS\][\s\S]*?\[\/ACTIVE_MAP_LAYERS\]/gi;
const ACTIVE_MAP_LAYERS_FOOTER_RE =
  /\nTo style or color any layer, call client tool 'map_style_layer'[^\n]*/gi;
const MAP_SQL_CONTEXT_BLOCK_RE =
  /\n*\[MAP_SQL_CONTEXT\][\s\S]*?\[\/MAP_SQL_CONTEXT\]/gi;

const LAYER_AWARE_AGENTS = new Set([
  "planner_agent",
  "duckdb_agent",
  "map_ui_agent",
]);

/**
 * Sanitizes Gemini content parts (oneof validation) AND strips stale historical
 * `[ACTIVE_MAP_LAYERS]` / `[MAP_SQL_CONTEXT]` / verbose foreign-agent blocks from
 * earlier turns so prompt size stays flat across multi-turn conversations.
 */
export function sanitizeAndOptimizeContents(
  request: { contents?: ContentLike[] } | undefined,
  agentName?: string,
): void {
  if (!request || !Array.isArray(request.contents)) return;

  // Locate the latest real user message (not a foreign-agent wrapper or functionResponse)
  let lastRealUserIdx = -1;
  for (let i = request.contents.length - 1; i >= 0; i--) {
    const c = request.contents[i];
    if (!c || c.role !== "user" || !Array.isArray(c.parts)) continue;
    const isForeignWrapper =
      typeof c.parts[0]?.text === "string" && c.parts[0].text === "For context:";
    const hasFnResp = c.parts.some((p) => Boolean(p?.functionResponse));
    if (!isForeignWrapper && !hasFnResp) {
      lastRealUserIdx = i;
      break;
    }
  }

  const keepCurrentLayerContext = !agentName || LAYER_AWARE_AGENTS.has(agentName);

  for (let cIdx = request.contents.length - 1; cIdx >= 0; cIdx--) {
    const content = request.contents[cIdx];
    if (!content || !Array.isArray(content.parts)) continue;

    const isHistoricalTurn = lastRealUserIdx !== -1 && cIdx < lastRealUserIdx;
    const isForeignWrapper =
      content.role === "user" &&
      typeof content.parts[0]?.text === "string" &&
      content.parts[0].text === "For context:";

    const cleanedParts: MutableContentPart[] = [];
    for (const rawPart of content.parts) {
      if (!rawPart || typeof rawPart !== "object") continue;
      const part = { ...rawPart };

      // 1. Convert legacy snake_case tool calls/responses to camelCase for Gemini SDK
      if (part.function_call && !part.functionCall) {
        part.functionCall = part.function_call;
        delete part.function_call;
      }
      if (part.function_response && !part.functionResponse) {
        part.functionResponse = part.function_response;
        delete part.function_response;
      }
      if (part.inline_data && !part.inlineData) {
        part.inlineData = part.inline_data;
        delete part.inline_data;
      }
      if (part.file_data && !part.fileData) {
        part.fileData = part.file_data;
        delete part.file_data;
      }

      // 2. Trim stale injected blocks & oversized foreign dumps on text parts
      if (typeof part.text === "string" && part.text.length > 0) {
        let txt = part.text;

        if (isHistoricalTurn) {
          txt = txt
            .replace(ACTIVE_MAP_LAYERS_BLOCK_RE, "")
            .replace(MAP_SQL_CONTEXT_BLOCK_RE, "");

          if (isForeignWrapper && txt !== "For context:" && txt.length > 450) {
            txt = `${txt.slice(0, 450)}... [trimmed]`;
          }
        } else if (!keepCurrentLayerContext) {
          txt = txt.replace(ACTIVE_MAP_LAYERS_BLOCK_RE, "");
        } else {
          txt = txt.replace(ACTIVE_MAP_LAYERS_FOOTER_RE, "");
        }

        part.text = txt.trim();
      }

      // 3. Validate oneof data fields
      const hasText = typeof part.text === "string" && part.text.length > 0;
      const hasFnCall =
        part.functionCall &&
        typeof part.functionCall === "object" &&
        typeof part.functionCall.name === "string";
      const hasFnResp =
        part.functionResponse &&
        typeof part.functionResponse === "object" &&
        typeof part.functionResponse.name === "string";
      const hasInline = Boolean(part.inlineData);
      const hasFile = Boolean(part.fileData);

      if (hasText || hasFnCall || hasFnResp || hasInline || hasFile) {
        cleanedParts.push(part);
      }
    }

    if (cleanedParts.length === 0) {
      content.parts = [{ text: "..." }];
    } else {
      content.parts = cleanedParts;
    }
  }
}

/**
 * Summarizer wrapper that strips repeated `[ACTIVE_MAP_LAYERS]` blocks before
 * passing events to ADK's `LlmSummarizer` so compaction itself stays low-token.
 */
class CompactEventSummarizer implements BaseSummarizer {
  private readonly inner: LlmSummarizer;

  constructor(llm: BaseLlm) {
    this.inner = new LlmSummarizer({
      llm,
      prompt:
        "Summarize the conversation concisely: user goals, locations/PINs, layers/tables used, tool outcomes, and any open questions. Omit raw coordinates/schemas.",
    });
  }

  async summarize(events: Event[]): Promise<CompactedEvent> {
    const cleaned = events.map((evt) => {
      if (!evt?.content?.parts) return evt;
      const cleanedParts = evt.content.parts.map((part: Part) => {
        if (typeof part?.text !== "string") return part;
        const stripped = part.text
          .replace(ACTIVE_MAP_LAYERS_BLOCK_RE, "")
          .replace(MAP_SQL_CONTEXT_BLOCK_RE, "")
          .trim();
        return {
          ...part,
          text: stripped.length > 800 ? `${stripped.slice(0, 800)}...` : stripped,
        };
      });
      return {
        ...evt,
        content: {
          ...evt.content,
          parts: cleanedParts,
        },
      };
    });
    return this.inner.summarize(cleaned);
  }
}

export interface SmartContextCompactorOptions {
  tokenThreshold: number;
  eventRetentionSize: number;
  maxRawEvents?: number;
  llm: BaseLlm;
}

/**
 * Fixes `@google/adk@1.3.0`'s `TokenBasedContextCompactor` double-counting bug.
 * ADK's default implementation sums `usageMetadata.promptTokenCount` across every
 * event (even though each model call's `promptTokenCount` already includes all
 * prior events + system prompt), causing premature compaction after 1 turn.
 *
 * This compactor checks the latest known prompt token count plus newer event
 * deltas (or raw event count cap) and delegates compaction to ADK's native
 * `TokenBasedContextCompactor`.
 */
export class SmartContextCompactor implements BaseContextCompactor {
  private readonly tokenThreshold: number;
  private readonly eventRetentionSize: number;
  private readonly maxRawEvents: number;
  private readonly delegate: TokenBasedContextCompactor;

  constructor(options: SmartContextCompactorOptions) {
    this.tokenThreshold = options.tokenThreshold;
    this.eventRetentionSize = options.eventRetentionSize;
    this.maxRawEvents = options.maxRawEvents ?? 28;
    this.delegate = new TokenBasedContextCompactor({
      tokenThreshold: 0, // threshold check is handled accurately in shouldCompact()
      eventRetentionSize: options.eventRetentionSize,
      summarizer: new CompactEventSummarizer(options.llm),
    });
  }

  private getActiveEvents(events: Event[]): Event[] {
    let latestCompacted: CompactedEvent | undefined;
    for (let i = events.length - 1; i >= 0; i--) {
      const evt = events[i];
      if (isCompactedEvent(evt)) {
        if (!latestCompacted || evt.endTime > latestCompacted.endTime) {
          latestCompacted = evt;
        }
      }
    }
    if (!latestCompacted) return events;
    const cutoff = latestCompacted.endTime;
    return [
      latestCompacted,
      ...events.filter((e) => !isCompactedEvent(e) && (e.timestamp ?? 0) > cutoff),
    ];
  }

  shouldCompact(invocationContext: InvocationContext): boolean {
    const activeEvents = this.getActiveEvents(invocationContext.session.events);
    const rawEvents = activeEvents.filter((e) => !isCompactedEvent(e));
    if (rawEvents.length <= this.eventRetentionSize) {
      return false;
    }

    if (rawEvents.length > this.maxRawEvents) {
      return true;
    }

    // Use the latest event's promptTokenCount as baseline (not the sum of all events),
    // then add char-based estimates for events appended after it.
    let latestUsageIdx = -1;
    let latestPromptTokens = 0;
    for (let i = activeEvents.length - 1; i >= 0; i--) {
      const count = activeEvents[i]?.usageMetadata?.promptTokenCount;
      if (typeof count === "number" && count > 0) {
        latestUsageIdx = i;
        latestPromptTokens = count;
        break;
      }
    }

    let deltaChars = 0;
    for (let i = latestUsageIdx + 1; i < activeEvents.length; i++) {
      const evt = activeEvents[i];
      deltaChars += stringifyContent(evt).length;
      const parts = evt?.content?.parts;
      if (Array.isArray(parts)) {
        for (const p of parts) {
          if (p.functionCall) deltaChars += JSON.stringify(p.functionCall).length;
          if (p.functionResponse) deltaChars += JSON.stringify(p.functionResponse).length;
        }
      }
    }

    const estimatedTokens = latestPromptTokens + Math.ceil(deltaChars / 4);
    return estimatedTokens > this.tokenThreshold;
  }

  async compact(invocationContext: InvocationContext): Promise<void> {
    try {
      await this.delegate.compact(invocationContext);
    } catch (err) {
      console.warn(
        "[SmartContextCompactor] Summarizer failed, falling back to safe retention trim:",
        err,
      );
      const events = invocationContext.session.events;
      if (events.length > this.eventRetentionSize) {
        let retainStart = Math.max(0, events.length - this.eventRetentionSize);
        while (retainStart > 0) {
          const currParts = events[retainStart]?.content?.parts;
          const prevParts = events[retainStart - 1]?.content?.parts;
          const hasFnResp = Array.isArray(currParts) && currParts.some((p) => p?.functionResponse !== undefined);
          const hasFnCall = Array.isArray(prevParts) && prevParts.some((p) => p?.functionCall !== undefined);
          if (hasFnResp && hasFnCall) {
            retainStart--;
          } else {
            break;
          }
        }
        if (retainStart > 0) {
          events.splice(0, retainStart);
        }
      }
    }
  }
}
