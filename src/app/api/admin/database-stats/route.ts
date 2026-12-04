import { NextResponse } from "next/server";
import { cookies } from "next/headers";
import type { SupabaseClient } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/server";
import {
  createAdminClient,
  isUserAdmin,
  isUserSuspended,
} from "@/utils/supabase/admin";
import type {
  AdminDatabaseStatsResponse,
  DatabaseTableStat,
  StorageBucketStat,
} from "@/types/account.types";

const KNOWN_APP_TABLES = [
  "events",
  "session_layers",
  "query_results",
  "sessions",
  "shared_sessions",
  "user_profiles",
] as const;

const FALLBACK_ROW_SAMPLE_LIMIT = 40;
const FALLBACK_TUPLE_OVERHEAD_BYTES = 160;
const STORAGE_WALK_MAX_FOLDERS = 200;
const STORAGE_LIST_PAGE_SIZE = 200;

function toNonNegativeInt(value: unknown): number {
  const num = Number(value);
  if (!Number.isFinite(num) || num < 0) return 0;
  return Math.round(num);
}

function isMissingTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  return /does not exist|could not find the table/i.test(error.message || "");
}

function isMissingRpcError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42883" || error.code === "PGRST202") return true;
  return /admin_get_database_stats|could not find the function/i.test(error.message || "");
}

async function estimateTableStat(
  adminClient: SupabaseClient,
  tableName: string,
): Promise<DatabaseTableStat | null> {
  const { count, error: countErr } = await adminClient
    .from(tableName)
    .select("*", { count: "exact", head: true });

  if (countErr) {
    if (isMissingTableError(countErr)) return null;
    console.warn(`[Admin DB Stats] Count failed for ${tableName}:`, countErr.message);
    return null;
  }

  const rowCount = toNonNegativeInt(count);
  if (rowCount === 0) {
    return {
      tableName,
      totalBytes: 0,
      tableBytes: 0,
      indexBytes: 0,
      rowCount: 0,
    };
  }

  const { data: sampleRows, error: sampleErr } = await adminClient
    .from(tableName)
    .select("*")
    .limit(FALLBACK_ROW_SAMPLE_LIMIT);

  if (sampleErr || !sampleRows || sampleRows.length === 0) {
    const fallbackBytes = rowCount * FALLBACK_TUPLE_OVERHEAD_BYTES;
    return {
      tableName,
      totalBytes: fallbackBytes,
      tableBytes: fallbackBytes,
      indexBytes: 0,
      rowCount,
    };
  }

  let sampleTotalBytes = 0;
  for (const row of sampleRows) {
    sampleTotalBytes +=
      Buffer.byteLength(JSON.stringify(row), "utf8") + FALLBACK_TUPLE_OVERHEAD_BYTES;
  }

  const avgBytesPerRow = sampleTotalBytes / sampleRows.length;
  const estimatedBytes = Math.round(avgBytesPerRow * rowCount);

  return {
    tableName,
    totalBytes: estimatedBytes,
    tableBytes: estimatedBytes,
    indexBytes: 0,
    rowCount,
  };
}

async function measureBucketUsage(
  adminClient: SupabaseClient,
  bucketId: string,
): Promise<StorageBucketStat> {
  const queue: string[] = [""];
  let visitedFolders = 0;
  let fileCount = 0;
  let bytes = 0;

  while (queue.length > 0 && visitedFolders < STORAGE_WALK_MAX_FOLDERS) {
    const prefix = queue.shift() ?? "";
    visitedFolders += 1;

    let offset = 0;
    while (true) {
      const { data, error } = await adminClient.storage
        .from(bucketId)
        .list(prefix, { limit: STORAGE_LIST_PAGE_SIZE, offset });

      if (error || !data || data.length === 0) break;

      for (const item of data) {
        const itemSize = toNonNegativeInt(
          (item.metadata as { size?: unknown } | null)?.size,
        );
        const isFolder = item.id === null || item.metadata === null;
        if (isFolder) {
          if (item.name) {
            queue.push(prefix ? `${prefix}/${item.name}` : item.name);
          }
        } else {
          fileCount += 1;
          bytes += itemSize;
        }
      }

      if (data.length < STORAGE_LIST_PAGE_SIZE) break;
      offset += STORAGE_LIST_PAGE_SIZE;
    }
  }

  return { bucketId, fileCount, bytes };
}

async function computeFallbackStats(
  adminClient: SupabaseClient,
): Promise<AdminDatabaseStatsResponse> {
  const [tableResults, bucketsRes] = await Promise.all([
    Promise.all(KNOWN_APP_TABLES.map((name) => estimateTableStat(adminClient, name))),
    adminClient.storage.listBuckets(),
  ]);

  const tables = tableResults
    .filter((item): item is DatabaseTableStat => item !== null)
    .sort((a, b) => b.totalBytes - a.totalBytes || a.tableName.localeCompare(b.tableName));

  const bucketIds =
    !bucketsRes.error && bucketsRes.data && bucketsRes.data.length > 0
      ? bucketsRes.data.map((b) => b.id)
      : ["session-layers"];

  const storageBuckets = await Promise.all(
    bucketIds.map((id) => measureBucketUsage(adminClient, id)),
  );
  storageBuckets.sort((a, b) => b.bytes - a.bytes || a.bucketId.localeCompare(b.bucketId));

  const appTablesBytes = tables.reduce((sum, t) => sum + t.totalBytes, 0);
  const storageBytes = storageBuckets.reduce((sum, b) => sum + b.bytes, 0);

  return {
    success: true,
    hasServiceRole: true,
    hasStatsRpc: false,
    isEstimate: true,
    totalDatabaseBytes: null,
    appTablesBytes,
    authBytes: null,
    storageMetaBytes: null,
    storageBytes,
    combinedBytes: appTablesBytes + storageBytes,
    tables,
    storageBuckets,
    measuredAt: new Date().toISOString(),
    setupMessage:
      "Showing app-table estimate + storage bucket bytes. Run supabase/migrations/20261205_admin_db_stats.sql in Supabase SQL Editor for exact Postgres DB & index MB.",
  };
}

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

    if (!isUserAdmin(user) || isUserSuspended(user)) {
      return NextResponse.json(
        { error: "Forbidden: Active admin access required" },
        { status: 403 },
      );
    }

    const adminClient = createAdminClient();
    if (!adminClient) {
      const payload: AdminDatabaseStatsResponse = {
        success: true,
        hasServiceRole: false,
        hasStatsRpc: false,
        isEstimate: true,
        totalDatabaseBytes: null,
        appTablesBytes: 0,
        authBytes: null,
        storageMetaBytes: null,
        storageBytes: 0,
        combinedBytes: 0,
        tables: [],
        storageBuckets: [],
        measuredAt: new Date().toISOString(),
        setupMessage:
          "Add SUPABASE_SERVICE_ROLE_KEY in .env.local to inspect database and storage usage.",
      };
      return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
    }

    const { data: rpcData, error: rpcError } = await adminClient.rpc(
      "admin_get_database_stats",
    );

    if (!rpcError && rpcData && typeof rpcData === "object") {
      const raw = rpcData as Record<string, unknown>;
      const totalDatabaseBytes = toNonNegativeInt(raw.totalDatabaseBytes);
      const appTablesBytes = toNonNegativeInt(raw.appTablesBytes);
      const authBytes = toNonNegativeInt(raw.authBytes);
      const storageMetaBytes = toNonNegativeInt(raw.storageMetaBytes);
      const storageBytes = toNonNegativeInt(raw.storageBytes);

      const rawTables = Array.isArray(raw.tables) ? raw.tables : [];
      const tables: DatabaseTableStat[] = rawTables
        .map((item) => {
          const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
          return {
            tableName: typeof rec.tableName === "string" ? rec.tableName : "unknown",
            totalBytes: toNonNegativeInt(rec.totalBytes),
            tableBytes: toNonNegativeInt(rec.tableBytes),
            indexBytes: toNonNegativeInt(rec.indexBytes),
            rowCount: toNonNegativeInt(rec.rowCount),
          };
        })
        .sort((a, b) => b.totalBytes - a.totalBytes || a.tableName.localeCompare(b.tableName));

      const rawBuckets = Array.isArray(raw.storageBuckets) ? raw.storageBuckets : [];
      const storageBuckets: StorageBucketStat[] = rawBuckets
        .map((item) => {
          const rec = (item && typeof item === "object" ? item : {}) as Record<string, unknown>;
          return {
            bucketId: typeof rec.bucketId === "string" ? rec.bucketId : "unknown",
            fileCount: toNonNegativeInt(rec.fileCount),
            bytes: toNonNegativeInt(rec.bytes),
          };
        })
        .sort((a, b) => b.bytes - a.bytes || a.bucketId.localeCompare(b.bucketId));

      const payload: AdminDatabaseStatsResponse = {
        success: true,
        hasServiceRole: true,
        hasStatsRpc: true,
        isEstimate: false,
        totalDatabaseBytes,
        appTablesBytes,
        authBytes,
        storageMetaBytes,
        storageBytes,
        combinedBytes: totalDatabaseBytes + storageBytes,
        tables,
        storageBuckets,
        measuredAt:
          typeof raw.measuredAt === "string"
            ? raw.measuredAt
            : new Date().toISOString(),
      };

      return NextResponse.json(payload, { headers: { "Cache-Control": "no-store" } });
    }

    if (rpcError && !isMissingRpcError(rpcError)) {
      console.warn(
        "[Admin DB Stats] RPC failed unexpectedly, falling back to table estimates:",
        rpcError.message,
      );
    }

    const fallbackPayload = await computeFallbackStats(adminClient);
    return NextResponse.json(fallbackPayload, {
      headers: { "Cache-Control": "no-store" },
    });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch database stats";
    console.error("[Admin DB Stats GET Error]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
