import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient } from "@/utils/supabase/server";
import {
  createAdminClient,
  ensureBootstrapAdminMetadata,
  extractAvatarFromAuthUser,
  extractFullNameFromAuthUser,
  getUserRole,
  isBootstrapAdminEmail,
  isUserAdmin,
  isUserSuspended,
  syncAuthUserToProfile,
} from "@/utils/supabase/admin";
import type { AccountMeResponse } from "@/types/account.types";

export async function GET() {
  try {
    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    let effectiveUser = user;
    const adminClient = createAdminClient();

    if (adminClient) {
      try {
        effectiveUser = await ensureBootstrapAdminMetadata(adminClient, user);
        await syncAuthUserToProfile(adminClient, effectiveUser);
      } catch (syncErr) {
        console.warn("[Account Me] Non-fatal profile sync error:", syncErr);
      }
    }

    const role = getUserRole(effectiveUser);
    const response: AccountMeResponse = {
      id: effectiveUser.id,
      email: effectiveUser.email || "",
      fullName: extractFullNameFromAuthUser(effectiveUser),
      avatarUrl: extractAvatarFromAuthUser(effectiveUser),
      role,
      isAdmin: isUserAdmin(effectiveUser),
      isBootstrapAdmin: isBootstrapAdminEmail(effectiveUser.email),
      joinedAt: effectiveUser.created_at || new Date().toISOString(),
      isSuspended: isUserSuspended(effectiveUser),
    };

    return NextResponse.json(response);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to load account";
    console.error("[Account Me Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
