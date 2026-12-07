import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient } from "@/utils/supabase/server";
import {
  createAdminClient,
  getAllowedTargetIdsForViewer,
  isUserAdmin,
  isUserSuspended,
  isValidUuid,
  lookupAllowedProfilesForViewer,
  setAllowedTargetIdsForViewer,
} from "@/utils/supabase/admin";
import type { AdminProfilePermissionsResponse } from "@/types/account.types";

export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const { userId: viewerUserId } = await params;
    if (!isValidUuid(viewerUserId)) {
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

    if (!isUserAdmin(user) || isUserSuspended(user)) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403 },
      );
    }

    const adminClient = createAdminClient();
    const [{ targetIds, hasPermissionsTable }, { profiles }] = await Promise.all([
      getAllowedTargetIdsForViewer({
        adminClient,
        supabase,
        viewerId: viewerUserId,
      }),
      lookupAllowedProfilesForViewer({
        adminClient,
        supabase,
        viewerId: viewerUserId,
      }),
    ]);

    const response: AdminProfilePermissionsResponse = {
      success: true,
      viewerUserId,
      allowedProfileIds: targetIds,
      allowedProfiles: profiles,
      hasPermissionsTable,
    };

    return NextResponse.json(response);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to load profile permissions";
    console.error("[Admin Account Permissions GET Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}

export async function PUT(
  req: NextRequest,
  { params }: { params: Promise<{ userId: string }> },
) {
  try {
    const { userId: viewerUserId } = await params;
    if (!isValidUuid(viewerUserId)) {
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

    if (!isUserAdmin(user) || isUserSuspended(user)) {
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
            "SUPABASE_SERVICE_ROLE_KEY is not configured on the server. Add it to .env.local to manage profile permissions.",
        },
        { status: 503 },
      );
    }

    const body = await req.json().catch(() => null);
    if (!body || typeof body !== "object") {
      return NextResponse.json({ error: "Invalid JSON body" }, { status: 400 });
    }

    const result = await setAllowedTargetIdsForViewer({
      adminClient,
      actorAdminId: user.id,
      viewerId: viewerUserId,
      targetUserIds: (body as { allowedProfileIds?: unknown }).allowedProfileIds,
    });

    if (!result.ok) {
      return NextResponse.json({ error: result.error }, { status: result.status });
    }

    const { profiles } = await lookupAllowedProfilesForViewer({
      adminClient,
      supabase,
      viewerId: viewerUserId,
    });

    const response: AdminProfilePermissionsResponse = {
      success: true,
      viewerUserId,
      allowedProfileIds: result.allowedProfileIds,
      allowedProfiles: profiles,
      hasPermissionsTable: result.hasPermissionsTable,
    };

    return NextResponse.json(response);
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to save profile permissions";
    console.error("[Admin Account Permissions PUT Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
