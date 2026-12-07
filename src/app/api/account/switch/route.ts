import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient } from "@/utils/supabase/server";
import {
  ADMIN_SWITCH_COOKIE_NAME,
  canUserViewTargetProfile,
  createAccountSwitchToken,
  createAdminClient,
  getAccountSwitchCookieOptions,
  isUserAdmin,
  isUserSuspended,
  isValidUuid,
  lookupSwitchedAccountSummary,
} from "@/utils/supabase/admin";

export async function POST(req: NextRequest) {
  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const {
      data: { user: actor },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !actor) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (isUserSuspended(actor)) {
      return NextResponse.json(
        { error: "Forbidden: Suspended accounts cannot switch profiles" },
        { status: 403 },
      );
    }

    const body = await req.json().catch(() => null);
    const targetUserId =
      body &&
      typeof body === "object" &&
      typeof (body as { targetUserId?: unknown }).targetUserId === "string"
        ? (body as { targetUserId: string }).targetUserId.trim()
        : "";

    if (!isValidUuid(targetUserId)) {
      return NextResponse.json({ error: "Invalid target user ID" }, { status: 400 });
    }

    // Switching back to self exits read-only profile view cleanly
    if (targetUserId.toLowerCase() === actor.id.toLowerCase()) {
      const res = NextResponse.json({
        success: true,
        isImpersonating: false,
        actingAs: null,
      });
      res.cookies.delete(ADMIN_SWITCH_COOKIE_NAME);
      return res;
    }

    const adminClient = createAdminClient();
    const isAdmin = isUserAdmin(actor);

    if (!isAdmin) {
      const allowed = await canUserViewTargetProfile({
        adminClient,
        supabase,
        actor,
        targetUserId,
      });
      if (!allowed) {
        return NextResponse.json(
          { error: "Forbidden: You do not have permission to view this profile" },
          { status: 403 },
        );
      }
    }

    const targetSummary = await lookupSwitchedAccountSummary({
      adminClient,
      supabase,
      targetUserId,
    });

    if (!targetSummary) {
      return NextResponse.json(
        {
          error: adminClient
            ? "Target user account not found"
            : "Target user not found. Ensure SUPABASE_SERVICE_ROLE_KEY or user_profiles table is configured.",
        },
        { status: 404 },
      );
    }

    const token = createAccountSwitchToken({
      actorId: actor.id,
      targetUserId: targetSummary.id,
      targetEmail: targetSummary.email,
    });

    const res = NextResponse.json({
      success: true,
      isImpersonating: true,
      actingAs: targetSummary,
    });
    res.cookies.set(
      ADMIN_SWITCH_COOKIE_NAME,
      token,
      getAccountSwitchCookieOptions(),
    );
    return res;
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to switch profile";
    console.error("[Account Switch POST Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE() {
  const res = NextResponse.json({
    success: true,
    isImpersonating: false,
    actingAs: null,
  });
  res.cookies.delete(ADMIN_SWITCH_COOKIE_NAME);
  return res;
}
