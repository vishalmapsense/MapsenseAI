"use client";

import React, { useCallback, useEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Database,
  HardDrive,
  Loader2,
  RefreshCw,
  Table2,
  X,
} from "lucide-react";
import type { AdminDatabaseStatsResponse } from "@/types/account.types";

const BYTES_PER_MB = 1024 * 1024;
const SUPABASE_FREE_DB_LIMIT_MB = 500;

function formatCompactMb(bytes: number): string {
  const mb = Math.max(0, bytes) / BYTES_PER_MB;
  if (mb === 0) return "0 MB";
  if (mb < 0.01) return "<0.01 MB";
  if (mb < 1) return `${mb.toFixed(2)} MB`;
  if (mb < 100) return `${mb.toFixed(1)} MB`;
  return `${Math.round(mb).toLocaleString()} MB`;
}

function formatDetailedMb(bytes: number): string {
  const mb = Math.max(0, bytes) / BYTES_PER_MB;
  if (mb === 0) return "0.00 MB";
  if (mb < 0.01) return "<0.01 MB";
  return `${mb.toFixed(2)} MB`;
}

function formatTimeLabel(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
  return d.toLocaleTimeString(undefined, {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
}

export function AdminDatabaseStatsBadge() {
  const [stats, setStats] = useState<AdminDatabaseStatsResponse | null>(null);
  const [isLoading, setIsLoading] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [isOpen, setIsOpen] = useState(false);
  const [coords, setCoords] = useState<{ top: number; left: number }>({ top: 0, left: 0 });

  const triggerRef = useRef<HTMLButtonElement>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const fetchStats = useCallback(async () => {
    setIsLoading(true);
    setError(null);
    try {
      const res = await fetch("/api/admin/database-stats", { cache: "no-store" });
      const data = (await res.json()) as AdminDatabaseStatsResponse & { error?: string };
      if (!res.ok) {
        throw new Error(data?.error || `Failed to load DB size (HTTP ${res.status})`);
      }
      setStats(data);
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to load database size");
    } finally {
      setIsLoading(false);
    }
  }, []);

  useEffect(() => {
    const id = setTimeout(() => {
      void fetchStats();
    }, 0);
    return () => clearTimeout(id);
  }, [fetchStats]);

  const updatePosition = useCallback(() => {
    const btn = triggerRef.current;
    if (!btn) return;
    const rect = btn.getBoundingClientRect();
    const popoverWidth = 316;
    const left = Math.max(
      12,
      Math.min(rect.right - popoverWidth, window.innerWidth - popoverWidth - 12),
    );
    const top = Math.min(rect.bottom + 6, window.innerHeight - 360);
    setCoords({ top: Math.max(12, top), left });
  }, []);

  useEffect(() => {
    if (!isOpen) return;
    updatePosition();

    const handleOutside = (e: MouseEvent) => {
      const target = e.target as Node;
      if (popoverRef.current?.contains(target) || triggerRef.current?.contains(target)) {
        return;
      }
      setIsOpen(false);
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setIsOpen(false);
    };
    const handleReposition = (e: Event) => {
      if (e.target instanceof Node && popoverRef.current?.contains(e.target)) {
        return;
      }
      updatePosition();
    };

    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [isOpen, updatePosition]);

  const handleToggle = () => {
    if (!isOpen && !isLoading) {
      void fetchStats();
    }
    setIsOpen((prev) => !prev);
  };

  const pillLabel = (() => {
    if (isLoading && !stats) return "…";
    if (error && !stats) return "DB —";
    if (!stats) return "— MB";
    if (!stats.hasServiceRole) return "DB N/A";
    const formatted = formatCompactMb(stats.combinedBytes);
    return stats.isEstimate ? `~${formatted}` : formatted;
  })();

  const dbBytes = stats?.totalDatabaseBytes ?? stats?.appTablesBytes ?? 0;
  const dbMb = dbBytes / BYTES_PER_MB;
  const dbUsagePct = Math.min(100, (dbMb / SUPABASE_FREE_DB_LIMIT_MB) * 100);
  const systemAndAuthBytes =
    stats?.totalDatabaseBytes != null
      ? Math.max(0, stats.totalDatabaseBytes - stats.appTablesBytes)
      : null;

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        onClick={handleToggle}
        aria-expanded={isOpen}
        title="Click to inspect database & storage usage in MB"
        className={`inline-flex items-center gap-1.5 h-6 px-2 rounded-full border text-[11px] font-medium tabular-nums transition-colors shrink-0 cursor-pointer ${
          isOpen
            ? "border-blue-400/70 bg-blue-50 text-blue-700 dark:border-blue-500/40 dark:bg-blue-500/15 dark:text-blue-300"
            : "border-zinc-200 dark:border-zinc-800 bg-zinc-50/90 dark:bg-zinc-900/70 text-zinc-600 dark:text-zinc-300 hover:border-zinc-300 dark:hover:border-zinc-700 hover:text-zinc-900 dark:hover:text-zinc-100"
        }`}
      >
        {isLoading && !stats ? (
          <Loader2 className="w-3 h-3 animate-spin text-zinc-400" />
        ) : (
          <Database className="w-3 h-3 text-blue-500 dark:text-blue-400 shrink-0" />
        )}
        <span>{pillLabel}</span>
      </button>

      {isOpen &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={popoverRef}
            style={{ position: "fixed", top: coords.top, left: coords.left }}
            onClick={(e) => e.stopPropagation()}
            className="z-[200] w-[316px] rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xl p-3 text-xs text-zinc-700 dark:text-zinc-200"
          >
            {/* Header */}
            <div className="flex items-center justify-between gap-2 pb-2 border-b border-zinc-100 dark:border-zinc-800">
              <div className="flex items-center gap-1.5 min-w-0">
                <Database className="w-3.5 h-3.5 text-blue-500 dark:text-blue-400 shrink-0" />
                <span className="font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                  Database Size
                </span>
                {stats && (
                  <span
                    className={`text-[9.5px] font-semibold px-1.5 py-0.5 rounded-full ${
                      stats.isEstimate
                        ? "bg-amber-500/15 text-amber-600 dark:text-amber-400"
                        : "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400"
                    }`}
                  >
                    {stats.isEstimate ? "Est." : "Exact"}
                  </span>
                )}
              </div>

              <div className="flex items-center gap-1 shrink-0">
                <button
                  type="button"
                  disabled={isLoading}
                  onClick={() => void fetchStats()}
                  title="Refresh database usage"
                  className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors disabled:opacity-50 cursor-pointer"
                >
                  <RefreshCw className={`w-3 h-3 ${isLoading ? "animate-spin" : ""}`} />
                </button>
                <button
                  type="button"
                  onClick={() => setIsOpen(false)}
                  aria-label="Close database size details"
                  className="p-1 rounded-md text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  <X className="w-3 h-3" />
                </button>
              </div>
            </div>

            {/* Body */}
            <div className="mt-2.5 flex flex-col gap-2.5">
              {error ? (
                <div className="p-2 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-500/10 text-[11px] text-red-600 dark:text-red-400">
                  {error}
                </div>
              ) : !stats ? (
                <div className="py-5 flex items-center justify-center gap-2 text-[11px] text-zinc-500">
                  <Loader2 className="w-3.5 h-3.5 animate-spin" />
                  Measuring database usage...
                </div>
              ) : (
                <>
                  {/* Postgres Summary */}
                  <div className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/50 p-2.5 flex flex-col gap-1.5">
                    <div className="flex items-center justify-between gap-2">
                      <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
                        {stats.totalDatabaseBytes != null
                          ? "Postgres DB (Total)"
                          : "App Tables (Est.)"}
                      </span>
                      <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums">
                        {formatDetailedMb(dbBytes)}
                      </span>
                    </div>

                    {stats.totalDatabaseBytes != null && (
                      <>
                        <div className="h-1.5 w-full rounded-full bg-zinc-200 dark:bg-zinc-800 overflow-hidden">
                          <div
                            className={`h-full rounded-full transition-all ${
                              dbUsagePct >= 85
                                ? "bg-red-500"
                                : dbUsagePct >= 65
                                  ? "bg-amber-500"
                                  : "bg-blue-500"
                            }`}
                            style={{ width: `${Math.max(dbUsagePct, dbBytes > 0 ? 2 : 0)}%` }}
                          />
                        </div>
                        <div className="flex items-center justify-between text-[10px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                          <span>
                            App {formatDetailedMb(stats.appTablesBytes)}
                            {systemAndAuthBytes !== null
                              ? ` · Sys/Auth ${formatDetailedMb(systemAndAuthBytes)}`
                              : ""}
                          </span>
                          <span>/ {SUPABASE_FREE_DB_LIMIT_MB} MB</span>
                        </div>
                      </>
                    )}
                  </div>

                  {/* Storage Buckets Summary */}
                  <div className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-950/50 px-2.5 py-2 flex items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5 text-[11px] text-zinc-500 dark:text-zinc-400 min-w-0">
                      <HardDrive className="w-3 h-3 shrink-0 text-zinc-400" />
                      <span className="truncate">
                        Storage (
                        {stats.storageBuckets.length > 0
                          ? stats.storageBuckets
                              .map((b) => `${b.bucketId}: ${b.fileCount}`)
                              .join(", ")
                          : "0 files"}
                        )
                      </span>
                    </div>
                    <span className="text-[11px] font-semibold text-zinc-900 dark:text-zinc-100 tabular-nums shrink-0">
                      {formatDetailedMb(stats.storageBytes)}
                    </span>
                  </div>

                  {/* Per-table breakdown */}
                  {stats.tables.length > 0 && (
                    <div className="flex flex-col gap-1">
                      <div className="flex items-center justify-between text-[10px] font-medium uppercase tracking-wider text-zinc-400 dark:text-zinc-500 px-0.5">
                        <span className="inline-flex items-center gap-1">
                          <Table2 className="w-3 h-3" />
                          Tables
                        </span>
                        <span>Rows · Size</span>
                      </div>
                      <div className="max-h-36 overflow-y-auto divide-y divide-zinc-100 dark:divide-zinc-800/70 rounded-lg border border-zinc-200/70 dark:border-zinc-800">
                        {stats.tables.map((t) => (
                          <div
                            key={t.tableName}
                            className="px-2.5 py-1.5 flex items-center justify-between gap-2 text-[11px]"
                          >
                            <span className="font-mono text-zinc-700 dark:text-zinc-300 truncate">
                              {t.tableName}
                            </span>
                            <span className="text-zinc-500 dark:text-zinc-400 tabular-nums shrink-0">
                              {t.rowCount.toLocaleString()} ·{" "}
                              <strong className="font-medium text-zinc-900 dark:text-zinc-100">
                                {formatDetailedMb(t.totalBytes)}
                              </strong>
                            </span>
                          </div>
                        ))}
                      </div>
                    </div>
                  )}

                  {/* Setup hint when fallback/missing key */}
                  {stats.setupMessage && (
                    <div className="flex items-start gap-1.5 p-2 rounded-lg border border-amber-300/60 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 text-[10.5px] leading-snug text-amber-800 dark:text-amber-300">
                      <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
                      <span>{stats.setupMessage}</span>
                    </div>
                  )}

                  {/* Footer */}
                  <div className="pt-1 border-t border-zinc-100 dark:border-zinc-800 flex items-center justify-between text-[10px] text-zinc-400 dark:text-zinc-500 tabular-nums">
                    <span>Updated {formatTimeLabel(stats.measuredAt)}</span>
                    <span>
                      Combined {formatDetailedMb(stats.combinedBytes)}
                    </span>
                  </div>
                </>
              )}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
