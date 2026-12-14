import React, { useEffect, useRef, useState } from "react";
import { MarkdownRenderer } from "./MarkdownRenderer";
import { ChatMessage } from "@/types/mcp.types";
import { cn } from "@/lib/utils";
import { User, Map, Bot, Pencil, X, Check, Loader2, CheckCircle2, AlertCircle, ShieldAlert, ShieldCheck, ShieldX, Zap, Sparkles } from "lucide-react";
import { useChatStore } from "@/stores/useChatStore";
import { useAuthStore } from "@/stores/useAuthStore";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import type { AgentEventInfo, AgentFailureTrace, PermissionRequestPayload } from "@/types/mcp.types";
import { cleanMessageContent, isInternalOrEmptyMessage } from "@/utils/messageCleaner";
import { isNegativePermissionOption } from "@/lib/permissionUtils";

interface ChatMessageListProps {
  messages: ChatMessage[];
  aiName: string;
}

const extractOptionButtons = (message: ChatMessage): string[] => {
  const text = message.content || "";
  const options: string[] = [];

  // 0. Explicit suggestions from message object (if any)
  if (Array.isArray(message.suggestions) && message.suggestions.length > 0) {
    return message.suggestions.slice(0, 6);
  }

  // 1. Explicit [OPTION: label], [SUGGESTION: label], [CHOICE: label] patterns
  const optionRegex = /\[(?:OPTION|SUGGESTION|CHOICE):\s*([^\]]+)\]/gi;
  let match;
  while ((match = optionRegex.exec(text)) !== null) {
    const optText = match[1]?.trim();
    if (optText && !options.includes(optText)) {
      options.push(optText);
    }
  }

  if (options.length > 0) {
    return options.slice(0, 6);
  }

  // 2. Fallback: Bulleted / numbered options if text asks a clarifying choice/question
  const isClarificationOrChoice =
    /(choose|select|which|where|confirm|options?|did you mean|clarify|clarification|multiple locations?|suggestions?|chune|chuno|kaunsa|kaunsi|specify|following locations?)/i.test(
      text,
    );

  if (isClarificationOrChoice) {
    const lines = text.split("\n");
    for (const line of lines) {
      const trimmed = line.trim();
      // Match list item: 1. ..., 1) ..., - ..., * ..., • ...
      const bulletMatch = trimmed.match(/^[\s*-·•\d+.)]+\s*(.+)$/);
      if (bulletMatch && bulletMatch[1]) {
        let candidate = bulletMatch[1].trim();

        // Strip markdown bold/italics/quotes
        candidate = candidate
          .replace(/^\*\*|\*\*$/g, "")
          .replace(/^["']|["']$/g, "")
          .replace(/^\*|\*$/g, "")
          .trim();

        // If line has explanation separated by " - " or " -- " or " : ", take primary title
        if (candidate.includes(" - ") || candidate.includes(" – ") || candidate.includes(" — ")) {
          const parts = candidate.split(/\s+[-–—]\s+/);
          if (parts[0] && parts[0].trim().length >= 2) {
            candidate = parts[0].trim();
          }
        } else if (candidate.includes(": ") && !candidate.toLowerCase().startsWith("http")) {
          const parts = candidate.split(/:\s+/);
          if (parts[0] && parts[0].trim().length >= 2 && parts[0].trim().length <= 60) {
            candidate = parts[0].trim();
          }
        }

        candidate = candidate
          .replace(/^\*\*|\*\*$/g, "")
          .replace(/^["']|["']$/g, "")
          .trim();

        if (
          candidate.length >= 2 &&
          candidate.length <= 80 &&
          !candidate.toLowerCase().startsWith("http") &&
          !candidate.endsWith("?") &&
          !options.includes(candidate)
        ) {
          options.push(candidate);
        }
      }
    }
  }

  if (options.length > 0) {
    return options.slice(0, 6);
  }

  // 3. Fallback: Extract from toolCalls if geocoding returned multiple candidates
  if (isClarificationOrChoice && message.toolCalls && message.toolCalls.length > 0) {
    for (const tool of message.toolCalls) {
      if (tool.toolName?.includes("geocode") || tool.toolName?.includes("search")) {
        const res: any = tool.result;
        const features =
          res?.features ||
          res?.structuredContent?.features ||
          (Array.isArray(res?.content)
            ? res.content
                .map((c: any) => {
                  try {
                    return JSON.parse(c.text);
                  } catch {
                    return null;
                  }
                })
                .filter(Boolean)
                .flatMap((p: any) => p.features || [])
            : []);

        if (Array.isArray(features) && features.length > 1) {
          for (const f of features.slice(0, 5)) {
            const name =
              f?.place_name ||
              f?.properties?.place_name ||
              f?.properties?.name ||
              f?.text;
            if (name && typeof name === "string" && !options.includes(name.trim())) {
              options.push(name.trim());
            }
          }
        }
      }
    }
  }

  return options.slice(0, 6);
};

export interface RenderAgentEventsOptions {
  errors?: AgentFailureTrace[];
  durationMs?: number;
  modelId?: string;
  invocationId?: string;
}

export const renderAgentEvents = (
  events: AgentEventInfo[] | undefined,
  isLoading: boolean = false,
  options?: RenderAgentEventsOptions,
) => {
  const failureTraces = options?.errors || [];
  if ((!events || events.length === 0) && failureTraces.length === 0) return null;

  const timelineEvents: any[] = [];
  (events || []).forEach((evt) => {
    if (evt.type === "completion") {
      const lastCall = timelineEvents
        .slice()
        .reverse()
        .find((e) => e.agentName === evt.agentName && e.type !== "error");
      if (lastCall) {
        lastCall.tokens = evt.tokens;
        lastCall.isCompleted = true;
      } else {
        timelineEvents.push({
          ...evt,
          isCompleted: true,
          description: evt.description || "Finished thinking",
        });
      }
    } else {
      timelineEvents.push({ ...evt, isCompleted: evt.type !== "error" ? false : true });
    }
  });

  if (!isLoading) {
    timelineEvents.forEach((e) => {
      e.isCompleted = true;
    });
  }

  const errorEventsCount = timelineEvents.filter(
    (e) => e.type === "error" || e.status === "error" || e.status === "blocked",
  ).length;
  const totalFailureCount = Math.max(errorEventsCount, failureTraces.length);

  const renderTimelineItem = (evt: any, i: number, isLast: boolean, compact: boolean = false) => {
    const isBlocked = evt.status === "blocked";
    const isErr = evt.type === "error" || evt.status === "error" || isBlocked;

    return (
      <div key={i} className="relative flex items-start gap-2 mb-2 last:mb-0">
        {!isLast && (
          <div className="absolute left-[5px] top-4 bottom-[-10px] w-[2px] bg-border/50" />
        )}

        <div className="relative z-10 flex items-center justify-center bg-background rounded-full mt-0.5">
          {!evt.isCompleted && isLoading ? (
            <Loader2 className={cn("text-primary opacity-70 animate-spin", compact ? "w-3 h-3" : "w-3.5 h-3.5")} />
          ) : isBlocked ? (
            <ShieldAlert className={cn("text-amber-500 opacity-90", compact ? "w-3 h-3" : "w-3.5 h-3.5")} />
          ) : isErr ? (
            <AlertCircle className={cn("text-destructive opacity-90", compact ? "w-3 h-3" : "w-3.5 h-3.5")} />
          ) : (
            <CheckCircle2 className={cn("text-green-500 opacity-80", compact ? "w-3 h-3" : "w-3.5 h-3.5")} />
          )}
        </div>

        <div className="flex flex-col flex-1 w-full overflow-hidden">
          <div className="flex items-center gap-1.5 w-full">
            <span className={cn("font-semibold shrink-0", isErr ? "text-destructive" : "text-primary", compact ? "text-[10px]" : "text-[11px]")}>
              {evt.agentName}
            </span>
            <span
              className={cn(
                "opacity-85 truncate",
                isErr ? "text-destructive/90" : "text-foreground/80",
                compact ? "text-[10px]" : "text-[11px]",
              )}
              title={evt.errorMessage || evt.description}
            >
              {evt.description}
            </span>
            {evt.errorCode && (
              <span className={cn("font-mono px-1 py-0.2 rounded bg-destructive/10 text-destructive border border-destructive/20 shrink-0", compact ? "text-[8px]" : "text-[9px]")}>
                {evt.errorCode}
              </span>
            )}
            {evt.tokens && (
              <span className={cn("ml-auto flex items-center gap-0.5 font-medium px-1.5 py-0.5 rounded-full bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20 whitespace-nowrap shrink-0", compact ? "text-[8px]" : "text-[9px]")}>
                <Zap className={compact ? "w-2 h-2" : "w-2.5 h-2.5"} />
                {evt.tokens}
              </span>
            )}
          </div>
          {isErr && evt.errorMessage && evt.errorMessage.length > 60 && (
            <div className="mt-1 text-[9.5px] font-mono bg-destructive/5 border border-destructive/20 rounded px-2 py-1 text-destructive/90 break-words [overflow-wrap:anywhere]">
              {evt.errorMessage}
            </div>
          )}
        </div>
      </div>
    );
  };

  if (isLoading) {
    return (
      <div className="flex flex-col w-full transition-all pl-1 pt-1 mb-2">
        {timelineEvents.map((evt, i) => renderTimelineItem(evt, i, i === timelineEvents.length - 1, false))}
      </div>
    );
  }

  const durationLabel =
    typeof options?.durationMs === "number" && options.durationMs > 0
      ? options.durationMs >= 1000
        ? `${(options.durationMs / 1000).toFixed(1)}s`
        : `${options.durationMs}ms`
      : null;

  return (
    <details
      className={cn(
        "mb-3 text-[10px] text-muted-foreground opacity-90 border rounded-md bg-background/20 group",
        totalFailureCount > 0 ? "border-destructive/40 bg-destructive/5" : "border-border/50",
      )}
    >
      <summary className="font-semibold text-foreground/70 cursor-pointer flex items-center gap-1.5 select-none hover:text-foreground/90 transition-colors list-none p-1.5 [&::-webkit-details-marker]:hidden">
        <span className="text-[7px] transition-transform group-open:rotate-90">▶</span>
        <span>Agent Trace ({timelineEvents.length} events)</span>
        {totalFailureCount > 0 && (
          <span className="px-1.5 py-0.2 rounded-full bg-destructive/15 text-destructive border border-destructive/30 text-[8.5px] font-semibold">
            {totalFailureCount} error{totalFailureCount > 1 ? "s" : ""}
          </span>
        )}
        {(durationLabel || options?.modelId) && (
          <span className="ml-auto text-[8.5px] font-normal text-muted-foreground/75 truncate">
            {[durationLabel, options?.modelId].filter(Boolean).join(" • ")}
          </span>
        )}
      </summary>
      <div className="flex flex-col p-1.5 pt-0 border-t border-border/30 mt-1 pl-2">
        {timelineEvents.map((evt, i) =>
          renderTimelineItem(evt, i, i === timelineEvents.length - 1 && failureTraces.length === 0, true),
        )}
        {failureTraces.length > 0 && (
          <details className="mt-1.5 border border-destructive/30 rounded bg-destructive/5 p-1.5">
            <summary className="cursor-pointer font-semibold text-destructive text-[9.5px] select-none">
              Developer Failure Debug ({failureTraces.length})
            </summary>
            <div className="flex flex-col gap-1.5 mt-1.5">
              {failureTraces.map((f, idx) => (
                <div key={f.id || idx} className="text-[9px] font-mono bg-background/60 border border-destructive/20 rounded p-1.5 flex flex-col gap-0.5">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="font-bold text-destructive">{f.agentName}</span>
                    <span className="px-1 rounded bg-destructive/15 text-destructive">{f.errorCode}</span>
                    <span className="px-1 rounded bg-muted text-muted-foreground">{f.phase}</span>
                    {f.toolName && <span className="text-foreground/80">tool: {f.toolName}</span>}
                    {f.httpStatus && <span className="text-destructive">HTTP {f.httpStatus}</span>}
                    {f.recoverable !== undefined && (
                      <span className="text-muted-foreground">
                        {f.recoverable ? "(recoverable)" : "(fatal)"}
                      </span>
                    )}
                  </div>
                  <div className="text-foreground/90 break-words [overflow-wrap:anywhere]">{f.message}</div>
                  {f.diagnostic && (
                    <div className="text-muted-foreground break-words [overflow-wrap:anywhere]">
                      Diagnostic: {f.diagnostic}
                    </div>
                  )}
                  {f.stack && (
                    <pre className="text-[8px] text-muted-foreground/80 overflow-x-auto whitespace-pre-wrap mt-0.5 max-h-24 overflow-y-auto">
                      {f.stack}
                    </pre>
                  )}
                </div>
              ))}
            </div>
          </details>
        )}
      </div>
    </details>
  );
};

export const renderMapActions = (message: ChatMessage) => {
  const hasActions = Boolean(message.mapActions?.length || message.executionMessages?.length);
  if (!hasActions) return null;

  const actions = message.mapActions || [];
  const execMsgs = message.executionMessages || [];
  const count = actions.length > 0 ? actions.length : execMsgs.length;
  const failedCount =
    actions.length > 0
      ? actions.filter((a) => !a.success).length
      : execMsgs.filter((m) => m.startsWith("❌")).length;

  return (
    <details
      className={cn(
        "mt-2 text-[9px] text-muted-foreground opacity-85 border-t pt-2 group max-w-full",
        failedCount > 0 ? "border-destructive/40" : "border-border/50",
      )}
    >
      <summary className="font-semibold text-foreground/70 cursor-pointer flex items-center gap-1.5 select-none hover:text-foreground/90 transition-colors list-none [&::-webkit-details-marker]:hidden">
        <span className="text-[7px] transition-transform group-open:rotate-90">▶</span>
        <span>Map Actions ({count})</span>
        {failedCount > 0 && (
          <span className="px-1.5 py-0.2 rounded-full bg-destructive/15 text-destructive border border-destructive/30 text-[8px] font-semibold">
            {failedCount} failed
          </span>
        )}
      </summary>
      <div className="flex flex-col gap-1 mt-1.5 pl-3 border-l-2 border-border/30 ml-1 py-0.5 max-w-full min-w-0">
        {actions.length > 0
          ? actions.map((action, i) => (
              <div key={i} className="flex flex-col gap-0.5">
                <div className="flex items-center gap-1.5 flex-wrap">
                  <span>{action.success ? "✅" : "❌"}</span>
                  <span className="font-mono text-[8.5px] px-1 rounded bg-muted text-foreground/80">
                    {action.commandType}
                  </span>
                  <span
                    className={cn(
                      "break-words [overflow-wrap:anywhere]",
                      !action.success && "text-destructive",
                    )}
                  >
                    {action.message}
                  </span>
                  {action.durationMs !== undefined && (
                    <span className="ml-auto text-[8px] text-muted-foreground/70 font-mono">
                      {action.durationMs}ms
                    </span>
                  )}
                </div>
                {!action.success && action.error && action.error !== action.message && (
                  <span className="text-[8.5px] font-mono text-destructive/90 pl-4 break-words [overflow-wrap:anywhere]">
                    {action.error}
                  </span>
                )}
              </div>
            ))
          : execMsgs.map((msg, i) => (
              <span key={i} className="break-all [overflow-wrap:anywhere]">
                {msg}
              </span>
            ))}
      </div>
    </details>
  );
};

export const renderPermissionDetails = (
  message: ChatMessage,
  opts?: {
    canActInline?: boolean;
    isChatLoading?: boolean;
    onRespond?: (option: string, req: PermissionRequestPayload) => void;
  },
) => {
  const perm = message.permissionDetails;
  if (!perm) return null;

  const isApproved = perm.status === "approved";
  const isDeclined = perm.status === "declined";
  const isDismissed = perm.status === "dismissed";
  const isPending = perm.status === "pending";

  const statusBadge = isApproved
    ? {
        label: "Approved",
        classes:
          "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400 border-emerald-500/30",
        Icon: ShieldCheck,
        iconColor: "text-emerald-500",
      }
    : isDeclined
      ? {
          label: "Declined",
          classes: "bg-destructive/15 text-destructive border-destructive/30",
          Icon: ShieldX,
          iconColor: "text-destructive",
        }
      : isDismissed
        ? {
            label: "Dismissed",
            classes: "bg-muted text-muted-foreground border-border/60",
            Icon: ShieldX,
            iconColor: "text-muted-foreground",
          }
        : {
            label: "Awaiting confirmation",
            classes: "bg-amber-500/15 text-amber-600 dark:text-amber-400 border-amber-500/30",
            Icon: ShieldAlert,
            iconColor: "text-amber-500",
          };

  const StatusIcon = statusBadge.Icon;

  return (
    <div
      className={cn(
        "mt-2 rounded-lg border px-3 py-2.5 text-[11.5px] flex flex-col gap-1.5 bg-background/55",
        isApproved
          ? "border-emerald-500/30"
          : isDeclined
            ? "border-destructive/30"
            : isPending
              ? "border-amber-500/35"
              : "border-border/60",
      )}
    >
      <div className="flex items-center gap-1.5 flex-wrap">
        <StatusIcon className={cn("w-3.5 h-3.5 shrink-0", statusBadge.iconColor)} />
        <span className="font-semibold text-foreground/90">{perm.title}</span>
        {perm.for_tool && (
          <code className="text-[10px] font-mono px-1.5 py-0.5 rounded bg-muted/70 text-foreground/75 border border-border/40">
            {perm.for_tool}
          </code>
        )}
        <span
          className={cn(
            "ml-auto text-[10px] font-semibold px-1.5 py-0.5 rounded-full border shrink-0",
            statusBadge.classes,
          )}
        >
          {statusBadge.label}
        </span>
      </div>

      <p className="text-[11.5px] leading-relaxed text-foreground/75 m-0">
        {perm.message}
      </p>

      {perm.selectedOption && (
        <div className="flex items-center gap-1.5 pt-1 border-t border-border/30 text-[11px] text-foreground/80">
          {isApproved ? (
            <CheckCircle2 className="w-3 h-3 text-emerald-500 shrink-0" />
          ) : (
            <AlertCircle className="w-3 h-3 text-muted-foreground shrink-0" />
          )}
          <span className="text-muted-foreground">Response:</span>
          <span className="font-medium text-foreground/90">{perm.selectedOption}</span>
        </div>
      )}

      {isPending && opts?.canActInline && perm.options?.length > 0 && opts.onRespond && (
        <div className="flex flex-wrap items-center gap-1.5 pt-1.5 border-t border-border/30">
          {perm.options.map((option, idx) => {
            const isNegative = isNegativePermissionOption(option, perm);
            return (
              <button
                key={idx}
                disabled={opts.isChatLoading}
                onClick={() => opts.onRespond?.(option, perm)}
                className={cn(
                  "px-2.5 py-1 text-[11px] font-medium rounded-md border transition-colors cursor-pointer",
                  isNegative
                    ? "bg-transparent text-muted-foreground border-border/50 hover:bg-muted/40"
                    : "bg-primary/10 text-primary border-primary/25 hover:bg-primary hover:text-primary-foreground",
                  "disabled:opacity-50 disabled:cursor-not-allowed",
                )}
              >
                {option}
              </button>
            );
          })}
        </div>
      )}
    </div>
  );
};

export const ChatMessageList: React.FC<ChatMessageListProps> = ({ messages, aiName }) => {
  const scrollRef = useRef<HTMLDivElement>(null);
  const {
    editAndResendMessage,
    sendMessage,
    respondToPermission,
    permissionRequest,
    isLoading: isChatLoading,
  } = useChatStore();
  const isImpersonating = useAuthStore((state) => state.isImpersonating);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editValue, setEditValue] = useState("");

  const displayMessages = messages.filter(
    (m) => m.isLoading || !isInternalOrEmptyMessage(m.role, m.content)
  );

  // Auto-scroll to bottom when messages change
  useEffect(() => {
    if (scrollRef.current) {
      scrollRef.current.scrollTop = scrollRef.current.scrollHeight;
    }
  }, [displayMessages]);

  if (displayMessages.length === 0) {
    return (
      <div className="flex flex-col items-center justify-center h-full text-muted-foreground opacity-70">
        <Map className="w-10 h-10 mb-3" />
        <p className="text-sm">Start a conversation with MapsenseAI</p>
      </div>
    );
  }

  return (
    <div ref={scrollRef} className="flex flex-col gap-4 p-4 overflow-y-auto overflow-x-hidden h-full scroll-smooth min-w-0">
      {displayMessages.map((message, msgIndex) => {
        const isUser = message.role === "user";
        const options = !isUser ? extractOptionButtons(message) : [];
        const isLatestMessage = msgIndex === displayMessages.length - 1;

        return (
          <div
            key={message.id}
            className={cn(
              "group flex flex-col w-full max-w-[85%] min-w-0",
              isUser ? "self-end items-end" : "self-start items-start"
            )}
          >
            {/* Sender Name */}
            <div className="flex items-center gap-1.5 mb-1 px-1 opacity-80">
              {isUser ? (
                <>
                  <span className="text-[10px] font-medium">You</span>
                  <User className="w-3 h-3" />
                </>
              ) : (
                <>
                  <Bot className="w-3 h-3" />
                  <span className="text-[10px] font-medium">{aiName}</span>
                </>
              )}
            </div>

            {/* Message Bubble */}
            <div
              className={cn(
                "px-3 py-2 rounded-2xl text-[13px] leading-relaxed shadow-sm min-w-0 max-w-full break-words [overflow-wrap:anywhere]",
                isUser
                  ? "bg-primary text-primary-foreground rounded-br-sm"
                  : "bg-muted/50 dark:bg-muted/30 border border-border/50 text-foreground rounded-bl-sm",
                message.isLoading ? "animate-pulse" : ""
              )}
            >
              {message.isLoading ? (
                <div className="flex flex-col gap-2 w-full min-w-0 max-w-full">
                  {renderAgentEvents(message.agentEvents, true)}
                  {message.content && (
                    <div className="w-full opacity-100 min-w-0 max-w-full break-words [overflow-wrap:anywhere]">
                      <MarkdownRenderer content={cleanMessageContent(message.content)} />
                    </div>
                  )}
                  {message.statusMessage && (
                    <div className="flex items-center gap-3 min-h-5 mt-1 min-w-0">
                      <div className="flex items-center gap-1 shrink-0">
                        <div className="w-1.5 h-1.5 rounded-full bg-current opacity-50 animate-bounce" style={{ animationDelay: "0ms" }} />
                        <div className="w-1.5 h-1.5 rounded-full bg-current opacity-50 animate-bounce" style={{ animationDelay: "150ms" }} />
                        <div className="w-1.5 h-1.5 rounded-full bg-current opacity-50 animate-bounce" style={{ animationDelay: "300ms" }} />
                      </div>
                      <span className="text-[12px] italic opacity-80 break-words [overflow-wrap:anywhere]">{message.statusMessage}</span>
                    </div>
                  )}
                </div>
              ) : isUser ? (
                editingId === message.id ? (
                  <div className="flex flex-col gap-2 min-w-[200px] max-w-full">
                    <textarea
                      value={editValue}
                      onChange={(e) => setEditValue(e.target.value)}
                      className="w-full bg-primary-foreground/10 text-primary-foreground placeholder:text-primary-foreground/50 rounded-md p-2 text-[13px] resize-none focus:outline-none border border-primary-foreground/20 break-all [overflow-wrap:anywhere]"
                      rows={3}
                      autoFocus
                    />
                    <div className="flex items-center justify-end gap-2 mt-1">
                      <button
                        onClick={() => setEditingId(null)}
                        className="flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded bg-primary-foreground/10 hover:bg-primary-foreground/20 transition-colors"
                      >
                        <X className="w-3 h-3" /> Cancel
                      </button>
                      <button
                        onClick={() => {
                          setEditingId(null);
                          editAndResendMessage(message.id, editValue);
                        }}
                        className="flex items-center gap-1 text-[10px] font-medium px-2 py-1 rounded bg-primary-foreground text-primary hover:bg-primary-foreground/90 transition-colors"
                      >
                        <Check className="w-3 h-3" /> Save & Resend
                      </button>
                    </div>
                  </div>
                ) : (
                  <div className="relative flex items-start gap-2 max-w-full min-w-0">
                    <div className="whitespace-pre-wrap break-all [overflow-wrap:anywhere] flex-1 min-w-0">
                      {cleanMessageContent(message.content)}
                    </div>
                    {!isImpersonating && (
                      <button
                        onClick={() => {
                          setEditingId(message.id);
                          setEditValue(cleanMessageContent(message.content));
                        }}
                        className="opacity-0 group-hover:opacity-100 transition-opacity p-1 hover:bg-primary-foreground/20 rounded-md -mr-1 shrink-0"
                        title="Edit and resend"
                      >
                        <Pencil className="w-3.5 h-3.5" />
                      </button>
                    )}
                  </div>
                )
              ) : (
                <>
                  {renderAgentEvents(message.agentEvents, false, {
                    errors: message.errors,
                    durationMs: message.durationMs,
                    modelId: message.modelId,
                    invocationId: message.invocationId,
                  })}
                  <div className="w-full opacity-100 min-w-0 max-w-full break-words [overflow-wrap:anywhere]">
                    <MarkdownRenderer content={cleanMessageContent(message.content) || "*(No text provided)*"} />
                  </div>

                  {renderPermissionDetails(message, {
                    canActInline: !isImpersonating && !permissionRequest && isLatestMessage,
                    isChatLoading,
                    onRespond: (opt, req) => void respondToPermission(opt, req),
                  })}

                  {/* Interactive Option / Confirmation Buttons */}
                  {!isImpersonating && options.length > 0 && (
                    <div className="flex flex-wrap gap-1.5 mt-2.5 pt-2 border-t border-border/40">
                      {options.map((opt, i) => (
                        <button
                          key={i}
                          disabled={isChatLoading}
                          onClick={() => sendMessage(opt)}
                          title={`Click to send: "${opt}"`}
                          className="flex items-center gap-1.5 px-3 py-1.5 text-[12px] font-medium rounded-xl bg-primary/10 text-primary border border-primary/30 hover:bg-primary hover:text-primary-foreground transition-all duration-150 shadow-sm active:scale-95 disabled:opacity-50 disabled:cursor-not-allowed break-words cursor-pointer select-none"
                        >
                          <Sparkles className="w-3.5 h-3.5 opacity-80 shrink-0" />
                          <span className="break-words [overflow-wrap:anywhere]">{opt}</span>
                        </button>
                      ))}
                    </div>
                  )}

                  {renderMapActions(message)}
                </>
              )}
            </div>

            {/* Tool Calls & Token Usage Display */}
            {!isUser && (message.toolCalls?.length || message.usage) && (
              <div className="flex flex-wrap items-center gap-1.5 mt-1.5 pl-1">
                {message.toolCalls?.map((tool, idx) => (
                  <span
                    key={idx}
                    className="text-[9px] font-medium px-1.5 py-0.5 rounded-md bg-secondary text-secondary-foreground opacity-80"
                  >
                    Used {tool.toolName}
                  </span>
                ))}

                {message.usage && (
                  <Tooltip>
                    <TooltipTrigger>
                      <span className="text-[9px] font-medium px-1.5 py-0.5 rounded-md bg-green-500/10 text-green-600 dark:text-green-400 border border-green-500/20 cursor-help">
                        {message.usage.totalTokenCount} Tokens
                      </span>
                    </TooltipTrigger>
                    <TooltipContent side="top" className="text-[11px] font-medium p-2">
                      <div className="flex flex-col gap-1">
                        <div>Prompt: <span className="font-semibold">{message.usage.promptTokenCount}</span></div>
                        <div>Output: <span className="font-semibold">{message.usage.candidatesTokenCount}</span></div>
                      </div>
                    </TooltipContent>
                  </Tooltip>
                )}
              </div>
            )}
          </div>
        );
      })}
    </div>
  );
};
