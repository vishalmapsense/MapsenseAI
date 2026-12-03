import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import {
  ADMIN_SWITCH_COOKIE_NAME,
  createAdminClient,
  ensureBootstrapAdminMetadata,
  extractAvatarFromAuthUser,
  extractFullNameFromAuthUser,
  getUserRole,
  isBootstrapAdminEmail,
  isUserAdmin,
  isUserSuspended,
  resolveRequestUserContext,
  syncAuthUserToProfile,
} from "@/utils/supabase/admin";
import type { AccountMeResponse } from "@/types/account.types";

export async function GET() {
  try {
    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore, {
      includeActingAsProfile: true,
    });

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let effectiveActor = ctx.actor;
    const adminClient = createAdminClient();

    if (adminClient) {
      try {
        effectiveActor = await ensureBootstrapAdminMetadata(adminClient, ctx.actor);
        await syncAuthUserToProfile(adminClient, effectiveActor);
      } catch (syncErr) {
        console.warn("[Account Me] Non-fatal profile sync error:", syncErr);
      }
    }

    const role = getUserRole(effectiveActor);
    const response: AccountMeResponse = {
      id: effectiveActor.id,
      email: effectiveActor.email || "",
      fullName: extractFullNameFromAuthUser(effectiveActor),
      avatarUrl: extractAvatarFromAuthUser(effectiveActor),
      role,
      isAdmin: isUserAdmin(effectiveActor),
      isBootstrapAdmin: isBootstrapAdminEmail(effectiveActor.email),
      joinedAt: effectiveActor.created_at || new Date().toISOString(),
      isSuspended: isUserSuspended(effectiveActor),
      isImpersonating: ctx.isImpersonating,
      actingAs: ctx.actingAs,
    };

    const res = NextResponse.json(response);
    if (ctx.clearStaleSwitchCookie) {
      res.cookies.delete(ADMIN_SWITCH_COOKIE_NAME);
    }
    return res;
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to load account";
    console.error("[Account Me Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
