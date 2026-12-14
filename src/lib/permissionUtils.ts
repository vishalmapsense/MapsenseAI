import type { PermissionRequestPayload } from "@/types/mcp.types";

export const ADK_REQUEST_CONFIRMATION_TOOL = "adk_request_confirmation";

export interface GuardedToolConfirmationMeta {
  title: string;
  message: string;
  confirmOption: string;
  declineOption: string;
  options: string[];
}

export const GUARDED_TOOL_CONFIRMATION_META: Record<string, GuardedToolConfirmationMeta> = {
  map_clear_layers: {
    title: "Clear All Map Layers",
    message:
      "This will permanently remove all active data layers from the map and delete them from this chat session.",
    confirmOption: "Yes, clear all layers",
    declineOption: "No, keep layers",
    options: ["Yes, clear all layers", "No, keep layers"],
  },
  map_delete_geometry: {
    title: "Delete Map Geometry",
    message:
      "This will activate geometry deletion mode so you can select and permanently delete shapes from the map.",
    confirmOption: "Yes, enable deletion",
    declineOption: "No, cancel",
    options: ["Yes, enable deletion", "No, cancel"],
  },
};

export function getGuardedToolConfirmationMeta(toolName: string): GuardedToolConfirmationMeta {
  const existing = GUARDED_TOOL_CONFIRMATION_META[toolName];
  if (existing) return existing;
  return {
    title: `Confirm ${toolName}`,
    message: `Please confirm whether you want to proceed with "${toolName}".`,
    confirmOption: "Yes, proceed",
    declineOption: "No, cancel",
    options: ["Yes, proceed", "No, cancel"],
  };
}

const NEGATIVE_OPTION_RE =
  /\b(no|nope|cancel|deny|reject|decline|keep|stop|abort|nahi|mat|dismiss)\b/i;

const POSITIVE_SHORT_REPLY_RE =
  /^(?:yes|yep|yeah|confirm|confirmed|approve|approved|proceed|ok|okay|sure|haan|ha|karo|kardo|kar\s+do|go\s+ahead)(?:[\s,!.]*(?:proceed|confirm|clear(?:\s+all)?(?:\s+layers)?|delete|enable|karo|kardo|kar\s+do|please|plz))*[.! ]*$/i;

const NEGATIVE_SHORT_REPLY_RE =
  /^(?:no|nope|cancel|deny|reject|decline|keep|stop|abort|nahi|nhi|mat)(?:[\s,!.]*(?:cancel|keep(?:\s+(?:all\s+)?layers)?|stop|abort|karo|mat\s+karo|please|plz))*[.! ]*$/i;

/**
 * Deterministically determines whether a user-chosen option declines permission.
 */
export function isNegativePermissionOption(
  option: string,
  request?: { declineOption?: string; confirmOption?: string },
): boolean {
  const trimmed = (option || "").trim();
  if (!trimmed) return true;
  if (request?.declineOption && trimmed.toLowerCase() === request.declineOption.toLowerCase()) {
    return true;
  }
  if (request?.confirmOption && trimmed.toLowerCase() === request.confirmOption.toLowerCase()) {
    return false;
  }
  return NEGATIVE_OPTION_RE.test(trimmed);
}

/**
 * Classifies an explicit short text reply typed directly into chat while a confirmation is pending.
 * Returns `true` / `false` for explicit confirmation replies, or `null` for unrelated prompts.
 */
export function classifyTypedConfirmationReply(
  text: string,
  pendingPayload?: {
    options?: string[];
    confirmOption?: string;
    declineOption?: string;
  },
): boolean | null {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;

  if (pendingPayload) {
    const lower = trimmed.toLowerCase();
    if (pendingPayload.confirmOption && lower === pendingPayload.confirmOption.toLowerCase()) {
      return true;
    }
    if (pendingPayload.declineOption && lower === pendingPayload.declineOption.toLowerCase()) {
      return false;
    }
    if (Array.isArray(pendingPayload.options)) {
      const matchedOpt = pendingPayload.options.find((opt) => opt.toLowerCase() === lower);
      if (matchedOpt) {
        return !isNegativePermissionOption(matchedOpt, pendingPayload);
      }
    }
  }

  if (NEGATIVE_SHORT_REPLY_RE.test(trimmed)) return false;
  if (POSITIVE_SHORT_REPLY_RE.test(trimmed)) return true;
  return null;
}

/**
 * Parses legacy `[PERMISSION_RESPONSE:<tool>] <option>` strings cleanly.
 */
export function parseLegacyPermissionResponseText(text: string): {
  toolName: string;
  option: string;
  confirmed: boolean;
} | null {
  const match = (text || "").trim().match(/^\[PERMISSION_RESPONSE:([\w_]+)\]\s*(.+)$/i);
  if (!match) return null;
  const toolName = match[1];
  const option = match[2].trim();
  const meta = getGuardedToolConfirmationMeta(toolName);
  return {
    toolName,
    option,
    confirmed: !isNegativePermissionOption(option, meta),
  };
}

interface RawFunctionCallLike {
  id?: string;
  name?: string;
  args?: Record<string, unknown>;
}

interface RawFunctionResponseLike {
  id?: string;
  name?: string;
  response?: Record<string, unknown>;
}

interface RawEventPartLike {
  functionCall?: RawFunctionCallLike;
  function_call?: RawFunctionCallLike;
  functionResponse?: RawFunctionResponseLike;
  function_response?: RawFunctionResponseLike;
}

interface RawEventLike {
  author?: string;
  invocationId?: string;
  content?: {
    parts?: RawEventPartLike[];
  };
}

/**
 * Builds a UI-ready PermissionRequestPayload from an ADK `adk_request_confirmation` functionCall.
 */
export function extractPermissionDetailsFromAdkCall(
  functionCall: RawFunctionCallLike,
  invocationId?: string,
): PermissionRequestPayload {
  const args = (functionCall?.args || {}) as Record<string, unknown>;
  const origCall = (args.originalFunctionCall || {}) as RawFunctionCallLike;
  const toolConfirmation = (args.toolConfirmation || {}) as Record<string, unknown>;
  const payload = (toolConfirmation.payload || {}) as Record<string, unknown>;

  const toolName = String(payload.toolName || origCall.name || "unknown_tool");
  const meta = getGuardedToolConfirmationMeta(toolName);
  const options =
    Array.isArray(payload.options) && payload.options.length >= 2
      ? payload.options.map(String)
      : meta.options;

  return {
    confirmationId: functionCall.id || "",
    ...(invocationId ? { invocationId } : {}),
    for_tool: toolName,
    title: String(payload.title || meta.title),
    message: String(payload.message || toolConfirmation.hint || meta.message),
    options,
    confirmOption: String(payload.confirmOption || meta.confirmOption),
    declineOption: String(payload.declineOption || meta.declineOption),
    args:
      (payload.args && typeof payload.args === "object"
        ? (payload.args as Record<string, unknown>)
        : undefined) ||
      (origCall.args && typeof origCall.args === "object"
        ? (origCall.args as Record<string, unknown>)
        : undefined),
  };
}

export interface PendingAdkToolConfirmation {
  confirmationCallId: string;
  invocationId?: string;
  author?: string;
  originalFunctionCall: {
    id?: string;
    name?: string;
    args?: Record<string, unknown>;
  };
  toolConfirmation: {
    hint?: string;
    confirmed?: boolean;
    payload?: Record<string, unknown>;
  };
}

/**
 * Inspects ADK session events for the latest unanswered `adk_request_confirmation` function call.
 */
export function findPendingAdkToolConfirmation(
  events: RawEventLike[],
): PendingAdkToolConfirmation | null {
  if (!Array.isArray(events) || events.length === 0) return null;

  const answeredResponseIds = new Set<string>();
  for (const evt of events) {
    const parts = evt?.content?.parts;
    if (!Array.isArray(parts)) continue;
    for (const part of parts) {
      const fr = part?.functionResponse || part?.function_response;
      if (fr?.id) {
        answeredResponseIds.add(String(fr.id));
      }
    }
  }

  for (let i = events.length - 1; i >= 0; i--) {
    const evt = events[i];
    const parts = evt?.content?.parts;
    if (!Array.isArray(parts)) continue;

    for (const part of parts) {
      const fc = part?.functionCall || part?.function_call;
      if (!fc || fc.name !== ADK_REQUEST_CONFIRMATION_TOOL || !fc.id) continue;
      const confirmationId = String(fc.id);
      if (answeredResponseIds.has(confirmationId)) {
        continue;
      }
      const args = (fc.args || {}) as Record<string, unknown>;
      const origCall = (args.originalFunctionCall || {}) as {
        id?: string;
        name?: string;
        args?: Record<string, unknown>;
      };
      if (origCall.id && answeredResponseIds.has(String(origCall.id))) {
        continue;
      }
      return {
        confirmationCallId: confirmationId,
        invocationId: evt.invocationId,
        author: evt.author,
        originalFunctionCall: origCall,
        toolConfirmation: (args.toolConfirmation || {}) as {
          hint?: string;
          confirmed?: boolean;
          payload?: Record<string, unknown>;
        },
      };
    }
  }

  return null;
}
