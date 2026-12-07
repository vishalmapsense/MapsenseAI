import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { createClient } from "@/utils/supabase/server";
import type { User } from "@supabase/supabase-js";
import {
  createAdminClient,
  getAllowedTargetIdsMapForViewers,
  isMissingProfilesTableError,
  isUserAdmin,
  mapAuthUserToManagedAccount,
  mapProfileRowToManagedAccount,
  syncAllAuthUsersToProfiles,
  type ProfileTableRow,
} from "@/utils/supabase/admin";
import type { AdminAccountsResponse, ManagedAccount } from "@/types/account.types";

async function attachAllowedProfileIds({
  accounts,
  adminClient,
  supabase,
  authUsersById,
}: {
  accounts: ManagedAccount[];
  adminClient: ReturnType<typeof createAdminClient>;
  supabase: ReturnType<typeof createClient>;
  authUsersById?: Map<string, User>;
}): Promise<{ accounts: ManagedAccount[]; hasPermissionsTable: boolean }> {
  if (accounts.length === 0) {
    return { accounts, hasPermissionsTable: true };
  }
  const { map, hasPermissionsTable } = await getAllowedTargetIdsMapForViewers({
    adminClient,
    supabase,
    viewerIds: accounts.map((a) => a.id),
    authUsersById,
  });
  return {
    accounts: accounts.map((acc) => ({
      ...acc,
      allowedProfileIds: map.get(acc.id.toLowerCase()) || [],
    })),
    hasPermissionsTable,
  };
}

function sanitizeSearchTerm(raw: string): string {
  // Strip PostgREST filter punctuation to prevent filter syntax injection in `.or()`
  return raw.replace(/[,()%*\\]/g, " ").trim().slice(0, 100);
}

function filterAndPaginateInMemory(
  accounts: ManagedAccount[],
  {
    search,
    roleFilter,
    statusFilter,
    page,
    perPage,
  }: {
    search: string;
    roleFilter: string;
    statusFilter: string;
    page: number;
    perPage: number;
  },
) {
  const q = search.toLowerCase();
  const filtered = accounts
    .filter((acc) => {
      if (roleFilter === "admin" && acc.role !== "admin") return false;
      if (roleFilter === "user" && acc.role !== "user") return false;
      if (statusFilter === "active" && acc.isSuspended) return false;
      if (statusFilter === "suspended" && !acc.isSuspended) return false;
      if (q) {
        const nameMatch = acc.fullName.toLowerCase().includes(q);
        const emailMatch = acc.email.toLowerCase().includes(q);
        if (!nameMatch && !emailMatch) return false;
      }
      return true;
    })
    .sort((a, b) => new Date(b.joinedAt).getTime() - new Date(a.joinedAt).getTime());

  const total = filtered.length;
  const totalPages = Math.max(1, Math.ceil(total / perPage));
  const safePage = Math.min(page, totalPages);
  const start = (safePage - 1) * perPage;

  return {
    accounts: filtered.slice(start, start + perPage),
    total,
    page: safePage,
    totalPages,
  };
}

export async function GET(req: NextRequest) {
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

    if (!isUserAdmin(user)) {
      return NextResponse.json(
        { error: "Forbidden: Admin access required" },
        { status: 403 },
      );
    }

    const searchParams = req.nextUrl.searchParams;
    const rawPage = Number.parseInt(searchParams.get("page") || "1", 10);
    const rawPerPage = Number.parseInt(searchParams.get("perPage") || "8", 10);
    const page = Number.isFinite(rawPage) && rawPage >= 1 ? rawPage : 1;
    const perPage =
      Number.isFinite(rawPerPage) && rawPerPage >= 1 && rawPerPage <= 100 ? rawPerPage : 8;

    const search = sanitizeSearchTerm(searchParams.get("search") || "");
    const roleFilter = searchParams.get("role") || "all";
    const statusFilter = searchParams.get("status") || "all";
    const forceSync = searchParams.get("sync") === "1";

    const adminClient = createAdminClient();
    const hasServiceRole = Boolean(adminClient);

    // Path 1: Service role configured -> prefer SQL-paginated `user_profiles`, fallback to `auth.admin.listUsers`
    if (adminClient) {
      let tableMissing = false;
      if (forceSync) {
        const syncRes = await syncAllAuthUsersToProfiles(adminClient);
        tableMissing = syncRes.tableMissing;
      }

      if (!tableMissing) {
        const runProfileQuery = async (targetPage: number) => {
          const from = (targetPage - 1) * perPage;
          const to = from + perPage - 1;
          let query = adminClient
            .from("user_profiles")
            .select("*", { count: "exact" })
            .order("joined_at", { ascending: false });

          if (roleFilter === "admin" || roleFilter === "user") {
            query = query.eq("role", roleFilter);
          }
          if (statusFilter === "active") {
            query = query.eq("is_suspended", false);
          } else if (statusFilter === "suspended") {
            query = query.eq("is_suspended", true);
          }
          if (search) {
            query = query.or(`full_name.ilike.%${search}%,email.ilike.%${search}%`);
          }

          return query.range(from, to);
        };

        let { data, count, error } = await runProfileQuery(page);

        if (!error && !forceSync && (count ?? 0) === 0 && !search && roleFilter === "all" && statusFilter === "all" && page === 1) {
          // Initial backfill if table exists but hasn't been synced yet
          const syncRes = await syncAllAuthUsersToProfiles(adminClient);
          if (!syncRes.tableMissing && syncRes.synced > 0) {
            const retried = await runProfileQuery(page);
            data = retried.data;
            count = retried.count;
            error = retried.error;
          }
        }

        if (!error) {
          const total = count ?? (data ? data.length : 0);
          const totalPages = Math.max(1, Math.ceil(total / perPage));
          const safePage = Math.min(page, totalPages);

          // If page exceeded totalPages after filtering/deleting, fetch the clamped last page
          if (safePage !== page && total > 0) {
            const clamped = await runProfileQuery(safePage);
            data = clamped.data;
          }

          const baseAccounts = ((data || []) as ProfileTableRow[]).map(
            mapProfileRowToManagedAccount,
          );
          const { accounts, hasPermissionsTable } = await attachAllowedProfileIds({
            accounts: baseAccounts,
            adminClient,
            supabase,
          });
          const payload: AdminAccountsResponse = {
            success: true,
            accounts,
            total,
            page: safePage,
            perPage,
            totalPages,
            hasServiceRole: true,
            hasProfilesTable: true,
            hasPermissionsTable,
          };
          return NextResponse.json(payload);
        }

        if (isMissingProfilesTableError(error)) {
          tableMissing = true;
        } else {
          console.warn("[Admin Accounts] user_profiles query error, falling back to Auth Admin API:", error);
        }
      }

      // Fallback when `user_profiles` table doesn't exist yet: read directly from Supabase Auth Admin API
      const hasClientFilters = Boolean(search || roleFilter !== "all" || statusFilter !== "all");
      if (!hasClientFilters) {
        const { data: listData, error: listErr } = await adminClient.auth.admin.listUsers({
          page,
          perPage,
        });
        if (listErr) {
          return NextResponse.json(
            { error: listErr.message || "Failed to list auth users" },
            { status: 500 },
          );
        }
        const total = (listData as { total?: number }).total ?? listData.users.length;
        const totalPages = Math.max(1, Math.ceil(total / perPage));
        const authUsersById = new Map<string, User>(
          listData.users.map((u) => [u.id.toLowerCase(), u]),
        );
        const baseAccounts = listData.users
          .map(mapAuthUserToManagedAccount)
          .sort((a, b) => new Date(b.joinedAt).getTime() - new Date(a.joinedAt).getTime());
        const { accounts, hasPermissionsTable } = await attachAllowedProfileIds({
          accounts: baseAccounts,
          adminClient,
          supabase,
          authUsersById,
        });

        const payload: AdminAccountsResponse = {
          success: true,
          accounts,
          total,
          page: Math.min(page, totalPages),
          perPage,
          totalPages,
          hasServiceRole: true,
          hasProfilesTable: !tableMissing ? true : false,
          hasPermissionsTable,
        };
        return NextResponse.json(payload);
      }

      // Filtered search across Auth Admin API pages (capped to prevent runaway scans)
      const collected: ManagedAccount[] = [];
      const authUsersById = new Map<string, User>();
      let scanPage = 1;
      const scanPerPage = 200;
      while (scanPage <= 10) {
        const { data: scanData, error: scanErr } = await adminClient.auth.admin.listUsers({
          page: scanPage,
          perPage: scanPerPage,
        });
        if (scanErr) {
          return NextResponse.json(
            { error: scanErr.message || "Failed to search auth users" },
            { status: 500 },
          );
        }
        const batch = scanData.users || [];
        for (const u of batch) {
          authUsersById.set(u.id.toLowerCase(), u);
        }
        collected.push(...batch.map(mapAuthUserToManagedAccount));
        if (batch.length < scanPerPage) break;
        scanPage++;
      }

      const paged = filterAndPaginateInMemory(collected, {
        search,
        roleFilter,
        statusFilter,
        page,
        perPage,
      });
      const { accounts, hasPermissionsTable } = await attachAllowedProfileIds({
        accounts: paged.accounts,
        adminClient,
        supabase,
        authUsersById,
      });

      const payload: AdminAccountsResponse = {
        success: true,
        accounts,
        total: paged.total,
        page: paged.page,
        perPage,
        totalPages: paged.totalPages,
        hasServiceRole: true,
        hasProfilesTable: false,
        hasPermissionsTable,
      };
      return NextResponse.json(payload);
    }

    // Path 2: No SUPABASE_SERVICE_ROLE_KEY yet — try reading `public.user_profiles` via RLS (if table & admin JWT claim exist)
    const from = (page - 1) * perPage;
    const to = from + perPage - 1;
    let rlsQuery = supabase
      .from("user_profiles")
      .select("*", { count: "exact" })
      .order("joined_at", { ascending: false });

    if (roleFilter === "admin" || roleFilter === "user") {
      rlsQuery = rlsQuery.eq("role", roleFilter);
    }
    if (statusFilter === "active") {
      rlsQuery = rlsQuery.eq("is_suspended", false);
    } else if (statusFilter === "suspended") {
      rlsQuery = rlsQuery.eq("is_suspended", true);
    }
    if (search) {
      rlsQuery = rlsQuery.or(`full_name.ilike.%${search}%,email.ilike.%${search}%`);
    }

    const { data: rlsRows, count: rlsCount, error: rlsErr } = await rlsQuery.range(from, to);

    if (!rlsErr && rlsRows) {
      const total = rlsCount ?? rlsRows.length;
      const totalPages = Math.max(1, Math.ceil(total / perPage));
      const baseAccounts = (rlsRows as ProfileTableRow[]).map(mapProfileRowToManagedAccount);
      const { accounts, hasPermissionsTable } = await attachAllowedProfileIds({
        accounts: baseAccounts,
        adminClient: null,
        supabase,
      });
      const payload: AdminAccountsResponse = {
        success: true,
        accounts,
        total,
        page: Math.min(page, totalPages),
        perPage,
        totalPages,
        hasServiceRole,
        hasProfilesTable: true,
        hasPermissionsTable,
        setupRequired: true,
        setupMessage:
          "Read-only view: add SUPABASE_SERVICE_ROLE_KEY in .env.local to sync Auth users and enable role/suspend/delete management.",
      };
      return NextResponse.json(payload);
    }

    const missingTable = isMissingProfilesTableError(rlsErr);
    const payload: AdminAccountsResponse = {
      success: true,
      accounts: [],
      total: 0,
      page: 1,
      perPage,
      totalPages: 1,
      hasServiceRole: false,
      hasProfilesTable: !missingTable,
      setupRequired: true,
      setupMessage:
        "Add SUPABASE_SERVICE_ROLE_KEY (server-only) in .env.local and run supabase/migrations/20261204_user_profiles.sql in Supabase SQL Editor to list and manage all user accounts.",
    };
    return NextResponse.json(payload);
  } catch (error: unknown) {
    const message = error instanceof Error ? error.message : "Failed to fetch accounts";
    console.error("[Admin Accounts GET Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
