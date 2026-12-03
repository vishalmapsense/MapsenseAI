import { NextRequest, NextResponse } from "next/server";
import { globalSessionService } from "../route";
import { createClient } from "@/utils/supabase/server";
import { cookies } from "next/headers";

export async function GET(req: NextRequest) {
  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const { data: { user } } = await supabase.auth.getUser();
    
    if (!user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }
    
    const userIds = [user.email, user.id].filter(Boolean) as string[];

    const [response, layerResult] = await Promise.all([
      globalSessionService.listSessions({
        appName: "MapsenseADK",
        userId: userIds.join(","),
        order: "desc",
      }),
      Promise.resolve(
        supabase
          .from("session_layers")
          .select("session_id, layer_name, created_at")
          .in("user_id", userIds)
          .order("created_at", { ascending: false }),
      ).catch((layerListErr) => {
        console.warn("[ADK Sessions List] session_layers fallback failed:", layerListErr);
        return { data: null };
      }),
    ]);

    const sessionsMap = new Map<
      string,
      { id: string; title: string; updatedAt: number }
    >();

    for (const s of response.sessions || []) {
      const rawTitle = (s as any).state?.title;
      sessionsMap.set(s.id, {
        id: s.id,
        title: typeof rawTitle === "string" && rawTitle.trim() ? rawTitle : `Chat ${s.id.slice(-6)}`,
        updatedAt: s.lastUpdateTime || Date.now(),
      });
    }

    // Also include sessions that saved layers in session_layers even before an ADK chat row exists
    for (const row of layerResult?.data || []) {
      if (!row?.session_id || sessionsMap.has(row.session_id)) continue;
      sessionsMap.set(row.session_id, {
        id: row.session_id,
        title: row.layer_name || `Session ${row.session_id.slice(-6)}`,
        updatedAt: row.created_at ? new Date(row.created_at).getTime() : Date.now(),
      });
    }

    const sessions = Array.from(sessionsMap.values()).sort(
      (a, b) => b.updatedAt - a.updatedAt
    );

    return NextResponse.json({ success: true, sessions });
  } catch (error: any) {
    console.error("[ADK Sessions List Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to list sessions" },
      { status: 500 }
    );
  }
}
