import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { globalSessionService } from "../../../route";
import {
  createMapActionsTraceEvent,
  reconstructSessionHistory,
} from "@/lib/agentTraceUtils";
import { resolveRequestUserContext } from "@/utils/supabase/admin";
import { resolveEffectiveSessionService } from "@/services/supabaseSessionService";
import type {
  AgentEventInfo,
  AgentFailureTrace,
  MapActionTrace,
  TurnTraceStatus,
} from "@/types/mcp.types";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const { sessionId } = await params;

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const userIds = ctx.effectiveUserIds;
    const svc = resolveEffectiveSessionService(
      globalSessionService,
      ctx.adminClientIfImpersonating,
    ) as any;

    const loaded =
      typeof svc.getSessionWithRawEvents === "function"
        ? await svc.getSessionWithRawEvents({
            appName: "MapsenseADK",
            userId: userIds.join(","),
            sessionId,
          })
        : await svc
            .getSession({
              appName: "MapsenseADK",
              userId: userIds.join(","),
              sessionId,
            })
            .then((session: any) =>
              session ? { session, rawEvents: session.events || [] } : undefined,
            );

    if (!loaded) {
      return NextResponse.json({
        success: true,
        sessionId,
        traces: [],
        mapActions: [],
        failureTraces: [],
      });
    }

    const reconstructed = reconstructSessionHistory(loaded.rawEvents);
    return NextResponse.json({
      success: true,
      sessionId,
      traces: reconstructed.traces,
      mapActions: reconstructed.mapActions,
      failureTraces: reconstructed.failureTraces,
    });
  } catch (error: any) {
    console.error("[ADK Session Traces GET Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to fetch session traces" },
      { status: 500 },
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const { sessionId } = await params;
    if (!sessionId || sessionId.startsWith("shared-")) {
      return NextResponse.json(
        { error: "Cannot persist traces on read-only or invalid session" },
        { status: 400 },
      );
    }

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (ctx.isImpersonating) {
      return NextResponse.json(
        { error: "Account switch view is read-only. Exit view-as mode to save traces." },
        { status: 403 },
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const {
      invocationId,
      clientRequestId,
      assistantMessageId,
      userMessage,
      assistantErrorContent,
      mapActions = [],
      executionMessages = [],
      partialAgentEvents = [],
      clientFailureTrace,
      modelId,
      durationMs,
    } = body as {
      invocationId?: string;
      clientRequestId?: string;
      assistantMessageId?: string;
      userMessage?: { content: string; timestamp?: number };
      assistantErrorContent?: string;
      mapActions?: MapActionTrace[];
      executionMessages?: string[];
      partialAgentEvents?: AgentEventInfo[];
      clientFailureTrace?: AgentFailureTrace;
      modelId?: string;
      durationMs?: number;
    };

    const hasMapActions = Array.isArray(mapActions) && mapActions.length > 0;
    const hasExecMessages = Array.isArray(executionMessages) && executionMessages.length > 0;
    const hasFailure = Boolean(clientFailureTrace && clientFailureTrace.message);

    if (!hasMapActions && !hasExecMessages && !hasFailure) {
      return NextResponse.json({ success: true, skipped: true });
    }

    const userIds = ctx.effectiveUserIds;
    const userId = ctx.effectivePrimaryUserId;
    const effectiveInvocationId =
      (typeof invocationId === "string" && invocationId.trim()) ||
      (typeof clientRequestId === "string" && clientRequestId.trim()) ||
      crypto.randomUUID();

    const errors: AgentFailureTrace[] = [];
    if (clientFailureTrace && clientFailureTrace.message) {
      errors.push({
        ...clientFailureTrace,
        id: clientFailureTrace.id || `fail_${crypto.randomUUID().slice(0, 8)}`,
        invocationId: effectiveInvocationId,
        timestamp: clientFailureTrace.timestamp || Date.now(),
      });
    }
    for (const action of mapActions) {
      if (!action.success) {
        errors.push({
          id: `maperr_${crypto.randomUUID().slice(0, 8)}`,
          invocationId: effectiveInvocationId,
          agentName: "map_executor",
          phase: "map_execution",
          errorCode: action.code || "MAP_ACTION_FAILED",
          message: action.error || action.message,
          toolName: action.commandType,
          toolArgsSummary: action.payloadSummary,
          recoverable: false,
          timestamp: action.timestamp || Date.now(),
        });
      }
    }

    const hasAnySuccessAction = mapActions.some((a) => a.success);
    const status: TurnTraceStatus =
      errors.length > 0
        ? hasAnySuccessAction || (!hasFailure && executionMessages.some((m) => m.startsWith("✅")))
          ? "partial_failure"
          : "error"
        : "success";

    const eventsToPersist: any[] = [];
    if (hasFailure && userMessage?.content?.trim()) {
      eventsToPersist.push({
        id: crypto.randomUUID(),
        invocationId: effectiveInvocationId,
        timestamp: userMessage.timestamp || Date.now(),
        author: "user",
        content: {
          role: "user",
          parts: [{ text: userMessage.content.trim() }],
        },
        actions: {},
      });
    }

    eventsToPersist.push(
      createMapActionsTraceEvent({
        invocationId: effectiveInvocationId,
        kind:
          hasFailure && !hasMapActions && !hasExecMessages
            ? "client_failure_trace"
            : "map_actions",
        mapActionsTrace: {
          invocationId: effectiveInvocationId,
          clientRequestId,
          assistantMessageId,
          status,
          executionMessages: Array.isArray(executionMessages) ? executionMessages : [],
          mapActions: Array.isArray(mapActions) ? mapActions : [],
          ...(Array.isArray(partialAgentEvents) && partialAgentEvents.length > 0
            ? { partialAgentEvents }
            : {}),
          errors,
          ...(assistantErrorContent ? { assistantErrorContent } : {}),
          ...(modelId ? { modelId } : {}),
          ...(durationMs !== undefined ? { durationMs } : {}),
        },
      }),
    );

    const svc = globalSessionService as any;
    if (typeof svc.persistClientTraceBatch === "function") {
      const fallbackTitle = userMessage?.content
        ? userMessage.content.trim().slice(0, 35)
        : "Geospatial Session";
      const result = await svc.persistClientTraceBatch({
        sessionId,
        appName: "MapsenseADK",
        userId,
        allowedUserIds: userIds,
        events: eventsToPersist,
        fallbackTitle,
        checkExistingInvocationUserEvent: Boolean(hasFailure && userMessage?.content),
      });
      if (!result.ok) {
        return NextResponse.json({ error: result.error || "Forbidden" }, { status: result.status });
      }
    } else {
      let session = await globalSessionService.getSession({
        appName: "MapsenseADK",
        userId: userIds.join(","),
        sessionId,
      });
      if (!session) {
        session = await globalSessionService.createSession({
          appName: "MapsenseADK",
          userId,
          sessionId,
        });
      }
      for (const evt of eventsToPersist) {
        await globalSessionService.appendEvent({ session, event: evt });
      }
    }

    return NextResponse.json({ success: true, invocationId: effectiveInvocationId });
  } catch (error: any) {
    console.error("[ADK Session Traces POST Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to save traces" },
      { status: 500 },
    );
  }
}
