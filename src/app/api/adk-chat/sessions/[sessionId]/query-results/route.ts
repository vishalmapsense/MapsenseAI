import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { resolveRequestUserContext } from "@/utils/supabase/admin";
import { enrichQueryResultWithSpatial } from "@/utils/spatialQueryHelper";
import type { QueryResultData } from "@/types/mcp.types";

interface QueryResultRow {
  query_id: string;
  query_text: string;
  columns: string[];
  rows: unknown[][];
  row_count: number;
  total_row_count: number;
  truncated: boolean;
  execution_time_ms?: number | null;
  tool_name?: string | null;
  timestamp: number;
  has_spatial_column?: boolean | null;
  spatial_column_name?: string | null;
}

/**
 * GET — Fetch persisted DuckDB query results for a session.
 * Uses server-side `resolveRequestUserContext` so Admins inspecting a switched
 * user account see that user's query results cleanly regardless of RLS.
 */
export async function GET(
  _req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> },
) {
  try {
    const { sessionId } = await params;

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const { data, error } = await ctx.dbClient
      .from("query_results")
      .select("*")
      .in("user_id", ctx.effectiveUserIds)
      .eq("session_id", sessionId)
      .order("timestamp", { ascending: false });

    if (error) {
      if (error.code === "42P01" || error.code === "PGRST204") {
        return NextResponse.json({ success: true, queryResults: [] });
      }
      console.error("[QueryResults GET Error]", error);
      return NextResponse.json(
        { error: error.message || "Failed to fetch query results" },
        { status: 500 },
      );
    }

    const queryResults: QueryResultData[] = ((data || []) as QueryResultRow[]).map((row) =>
      enrichQueryResultWithSpatial({
        queryId: row.query_id,
        queryText: row.query_text,
        columns: row.columns,
        rows: row.rows,
        rowCount: row.row_count,
        totalRowCount: row.total_row_count,
        truncated: row.truncated,
        executionTimeMs: row.execution_time_ms ?? undefined,
        toolName: row.tool_name || "duckdb",
        timestamp: row.timestamp,
        hasSpatialColumn: Boolean(row.has_spatial_column),
        spatialColumnName: row.spatial_column_name ?? undefined,
      }),
    );

    return NextResponse.json({ success: true, queryResults });
  } catch (error: unknown) {
    const message =
      error instanceof Error ? error.message : "Failed to fetch query results";
    console.error("[QueryResults GET Exception]", error);
    return NextResponse.json({ error: message }, { status: 500 });
  }
}
