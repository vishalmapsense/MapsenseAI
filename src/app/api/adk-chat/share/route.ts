import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { globalSessionService } from "../route";
import { resolveRequestUserContext } from "@/utils/supabase/admin";

export async function POST(req: NextRequest) {
  try {
    const { sessionId, title } = await req.json();
    
    if (!sessionId) {
      return NextResponse.json({ error: "Session ID is required" }, { status: 400 });
    }

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (ctx.isImpersonating) {
      return NextResponse.json(
        { error: "Account switch view is read-only. Exit view-as mode to create share links." },
        { status: 403 }
      );
    }

    const supabase = ctx.supabase;
    const userIds = ctx.effectiveUserIds;
    const userId = ctx.effectivePrimaryUserId;

    // Verify the session actually belongs to this user
    const session = await globalSessionService.getSession({
      appName: "MapsenseADK",
      userId: userIds.join(","),
      sessionId,
    });

    if (!session) {
      return NextResponse.json({ error: "Session not found" }, { status: 404 });
    }

    // Check if it's already shared
    const { data: existingShare, error: fetchError } = await supabase
      .from('shared_sessions')
      .select('*')
      .eq('user_id', userId)
      .eq('session_id', sessionId)
      .single();

    if (fetchError && fetchError.code !== 'PGRST116') { // PGRST116 means no rows found
      throw fetchError;
    }

    if (existingShare) {
      // If already exists, just return it, ensuring it's public
      if (!existingShare.is_public) {
        await supabase
          .from('shared_sessions')
          .update({ is_public: true })
          .eq('share_token', existingShare.share_token);
      }
      return NextResponse.json({ success: true, shareToken: existingShare.share_token });
    }

    // Insert new share record
    const { data: newShare, error: insertError } = await supabase
      .from('shared_sessions')
      .insert({
        user_id: userId,
        session_id: sessionId,
        title: title || session.state?.title || "Shared Chat",
        is_public: true
      })
      .select()
      .single();

    if (insertError) throw insertError;

    return NextResponse.json({ success: true, shareToken: newShare.share_token });

  } catch (error: any) {
    console.error("❌ Error sharing session:", error);
    return NextResponse.json({ error: error.message || "Failed to share session" }, { status: 500 });
  }
}

export async function GET() {
  try {
    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data: sharedSessions, error } = await ctx.dbClient
      .from('shared_sessions')
      .select('*')
      .in('user_id', ctx.effectiveUserIds)
      .order('created_at', { ascending: false });

    if (error) throw error;

    return NextResponse.json({ success: true, sharedSessions });
  } catch (error: any) {
    console.error("❌ Error fetching shared sessions:", error);
    return NextResponse.json({ error: error.message || "Failed to fetch shared sessions" }, { status: 500 });
  }
}
