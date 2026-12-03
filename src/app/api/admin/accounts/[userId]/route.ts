import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient } from "@/utils/supabase/server";
import {
  createAdminClient,
  isBootstrapAdminEmail,
  isMissingProfilesTableError,
  isUserAdmin,
  mapAuthUserToManagedAccount,
  syncAuthUserToProfile,
} from "@/utils/supabase/admin";
import type { AccountRole } from "@/types/account.types";

const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export async function PATCH(
  req: NextRequest,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const { userId: targetUserId } = await params;
    if (!UUID_REGEX.test(targetUserId)) {
      return NextResponse.json({ error: "Invalid user ID" }, { status: 400 });
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!isUserAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403 },
      );
    }

    const adminClient = createAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          error:
            "SUPABASE_SERVICE_ROLE_KEY is not configured on the server. Add it to .env.local to manage accounts.",
        },
        { status: 503 },
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const { role, suspended } = body as {
      role?: AccountRole;
      suspended?: boolean;
    };

    if (role !== undefined && role !== "admin" && role !== "user") {
      return NextResponse.json({ error: "Invalid role value" }, { status: 400 });
    }
    if (suspended !== undefined && typeof suspended !== "boolean") {
      return NextResponse.json({ error: "Invalid suspended flag" }, { status: 400 });
    }
    if (role === undefined && suspended === undefined) {
      return NextResponse.json(
        { error: "Provide role or suspended field to update" },
        { status: 400 },
      );
    }

    const { data: targetData, error: targetErr } =
      await adminClient.auth.admin.getUserById(targetUserId);
    if (targetErr || !targetData?.user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    const targetUser = targetData.user;
    const targetIsBootstrapAdmin = isBootstrapAdminEmail(targetUser.email);

    if (targetUserId === user.id) {
      if (suspended === true) {
        return NextResponse.json(
          { error: "You cannot suspend your own account" },
          { status: 400 },
        );
      }
      if (role === "user") {
        return NextResponse.json(
          { error: "You cannot remove your own admin access" },
          { status: 400 },
        );
      }
    }

    if (targetIsBootstrapAdmin) {
      if (role === "user") {
        return NextResponse.json(
          { error: "Bootstrap admin role is protected by ADMIN_EMAILS" },
          { status: 400 },
        );
      }
      if (suspended === true) {
        return NextResponse.json(
          { error: "Bootstrap admin cannot be suspended" },
          { status: 400 },
        );
      }
    }

    const nextAppMetadata = {
      ...(targetUser.app_metadata || {}),
      ...(role !== undefined ? { role } : {}),
      ...(suspended !== undefined ? { suspended } : {}),
    };

    const updateAttributes: {
      app_metadata: Record<string, unknown>;
      ban_duration?: string;
    } = {
      app_metadata: nextAppMetadata,
    };

    if (suspended === true) {
      updateAttributes.ban_duration = "876000h";
    } else if (suspended === false) {
      updateAttributes.ban_duration = "none";
    }

    const { data: updatedData, error: updateErr } =
      await adminClient.auth.admin.updateUserById(targetUserId, updateAttributes);

    if (updateErr || !updatedData?.user) {
      return NextResponse.json(
        { error: updateErr?.message || "Failed to update account" },
        { status: 500 },
      );
    }

    await syncAuthUserToProfile(adminClient, updatedData.user);

    return NextResponse.json({
      success: true,
      account: mapAuthUserToManagedAccount(updatedData.user),
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to update account";
    console.error("[Admin Account PATCH Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function DELETE(
  _req: NextRequest,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const { userId: targetUserId } = await params;
    if (!UUID_REGEX.test(targetUserId)) {
      return NextResponse.json({ error: "Invalid user ID" }, { status: 400 });
    }

    const cookieStore = await cookies();
    const supabase = createClient(cookieStore);
    const {
      data: { user },
      error: authError,
    } = await supabase.auth.getUser();

    if (authError || !user) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (!isUserAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403 },
      );
    }

    const adminClient = createAdminClient();
    if (!adminClient) {
      return NextResponse.json(
        {
          error:
            "SUPABASE_SERVICE_ROLE_KEY is not configured on the server. Add it to .env.local to delete accounts.",
        },
        { status: 503 },
      );
    }

    if (targetUserId === user.id) {
      return NextResponse.json(
        { error: "You cannot delete your own account" },
        { status: 400 },
      );
    }

    const { data: targetData, error: targetErr } =
      await adminClient.auth.admin.getUserById(targetUserId);
    if (targetErr || !targetData?.user) {
      return NextResponse.json({ error: "User not found" }, { status: 404 });
    }

    if (isBootstrapAdminEmail(targetData.user.email)) {
      return NextResponse.json(
        { error: "Bootstrap admin account cannot be deleted" },
        { status: 400 },
      );
    }

    const { error: deleteErr } = await adminClient.auth.admin.deleteUser(targetUserId);
    if (deleteErr) {
      return NextResponse.json(
        { error: deleteErr.message || "Failed to delete account" },
        { status: 500 },
      );
    }

    // Ensure profile row is removed even if FK trigger wasn't installed
    const { error: profileDeleteErr } = await adminClient
      .from("user_profiles")
      .delete()
      .eq("id", targetUserId);

    if (profileDeleteErr && !isMissingProfilesTableError(profileDeleteErr)) {
      console.warn("[Admin Account DELETE] user_profiles cleanup warning:", profileDeleteErr.message);
    }

    return NextResponse.json({
      success: true,
      deletedUserId: targetUserId,
    });
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to delete account";
    console.error("[Admin Account DELETE Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
