import { NextRequest, NextResponse } from "next/server";
import { globalSessionService } from "../../route";
import { cookies } from "next/headers";
import { reconstructSessionHistory } from "@/lib/agentTraceUtils";
import { ADMIN_SWITCH_COOKIE_NAME, resolveRequestUserContext } from "@/utils/supabase/admin";
import { resolveEffectiveSessionService } from "@/services/supabaseSessionService";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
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
      // Return empty messages instead of hard 404 to gracefully support new/unsaved sessions
      const emptyRes = NextResponse.json({
        success: true,
        sessionId,
        messages: [],
        traces: [],
        mapActions: [],
        failureTraces: [],
      });
      if (ctx.clearStaleSwitchCookie) {
        emptyRes.cookies.delete(ADMIN_SWITCH_COOKIE_NAME);
      }
      return emptyRes;
    }

    const { messages, traces, mapActions, failureTraces } = reconstructSessionHistory(
      loaded.rawEvents,
    );

    const res = NextResponse.json({
      success: true,
      sessionId,
      messages,
      traces,
      mapActions,
      failureTraces,
    });
    if (ctx.clearStaleSwitchCookie) {
      res.cookies.delete(ADMIN_SWITCH_COOKIE_NAME);
    }
    return res;
  } catch (error: any) {
    console.error("[ADK Session History Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to fetch session history" },
      { status: 500 }
    );
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { sessionId } = await params;

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (ctx.isImpersonating) {
      return NextResponse.json(
        { error: "Account switch view is read-only. Exit view-as mode to delete chats." },
        { status: 403 }
      );
    }

    const supabase = ctx.supabase;
    const userId = ctx.effectivePrimaryUserId;
    const userIds = ctx.effectiveUserIds;

    // Clean up any files stored in Supabase Storage
    try {
      let query = supabase.from("session_layers").select("geojson").in("user_id", userIds);
      if (sessionId !== "all") {
        query = query.eq("session_id", sessionId);
      }
      const { data: layers } = await query;
      const storagePaths = (layers || [])
        .filter((l: any) => l.geojson?._is_storage && l.geojson?._storage_path)
        .map((l: any) => l.geojson._storage_path);

      if (storagePaths.length > 0) {
        console.log(`[Session DELETE] 🗑️ Removing ${storagePaths.length} file(s) from Supabase Storage`);
        await supabase.storage.from("session-layers").remove(storagePaths);
      }
    } catch (cleanErr) {
      console.warn("[Session DELETE] Storage cleanup error:", cleanErr);
    }

    if (sessionId === "all") {
      const svc = globalSessionService as any;
      const deleteLayersPromise = supabase
        .from("session_layers")
        .delete()
        .in("user_id", userIds);
      const deleteQueryResultsPromise = supabase
        .from("query_results")
        .delete()
        .in("user_id", userIds);

      if (typeof svc.deleteAllSessionsForUser === "function") {
        await Promise.all([
          deleteLayersPromise,
          deleteQueryResultsPromise,
          svc.deleteAllSessionsForUser(userIds, true),
        ]);
      } else {
        await Promise.all([deleteLayersPromise, deleteQueryResultsPromise]);
        const response = await globalSessionService.listSessions({
          appName: "MapsenseADK",
          userId: userIds.join(","),
        });
        const sessions = response.sessions || [];
        await Promise.all(
          sessions.map((s) =>
            globalSessionService.deleteSession({
              appName: "MapsenseADK",
              userId,
              sessionId: s.id,
            }),
          ),
        );
      }
      return NextResponse.json({ success: true, message: "All sessions deleted" });
    } else {
      const svc = globalSessionService as any;
      const [layerRes] = await Promise.all([
        supabase
          .from("session_layers")
          .delete()
          .in("user_id", userIds)
          .eq("session_id", sessionId),
        supabase
          .from("query_results")
          .delete()
          .in("user_id", userIds)
          .eq("session_id", sessionId),
        svc.deleteSession({
          appName: "MapsenseADK",
          userId,
          sessionId,
          skipLayers: true,
        }),
      ]);
      if (layerRes?.error) {
        console.error("Failed to delete session layers:", layerRes.error);
      }
      return NextResponse.json({ success: true, message: "Session deleted" });
    }
  } catch (error: any) {
    console.error(`[ADK Session Delete Error]`, error);
    return NextResponse.json(
      { error: error.message || "Failed to delete session" },
      { status: 500 }
    );
  }
}

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { sessionId } = await params;
    const { title } = await req.json();

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (ctx.isImpersonating) {
      return NextResponse.json(
        { error: "Account switch view is read-only. Exit view-as mode to rename chats." },
        { status: 403 }
      );
    }

    const supabase = ctx.supabase;
    const userIds = ctx.effectiveUserIds;

    const session = await globalSessionService.getSession({
      appName: "MapsenseADK",
      userId: userIds.join(","),
      sessionId,
    });

    if (!session) {
      // Return empty messages instead of hard 404 to gracefully support new/unsaved sessions
      return NextResponse.json({ success: true, messages: [] });
    }

    await globalSessionService.appendEvent({
      session,
      event: {
        id: crypto.randomUUID(),
        invocationId: crypto.randomUUID(),
        timestamp: Date.now(),
        source: "system",
        actions: {
          stateDelta: { title }
        }
      } as any
    });

    // Also update the title in the shared_sessions table if this session was shared
    const { error: sharedError } = await supabase
      .from("shared_sessions")
      .update({ title })
      .eq("session_id", sessionId);

    if (sharedError) {
      console.warn("Failed to update shared session title:", sharedError);
    }

    return NextResponse.json({ success: true, title });
  } catch (error: any) {
    console.error(`[ADK Session Rename Error]`, error);
    return NextResponse.json(
      { error: error.message || "Failed to rename session" },
      { status: 500 }
    );
  }
}
