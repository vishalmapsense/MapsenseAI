"use client";

import React, { useEffect, useMemo, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  Check,
  Eye,
  Loader2,
  Search,
  Shield,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import type {
  AdminAccountsResponse,
  AdminProfilePermissionsResponse,
  ManagedAccount,
  SwitchedAccountSummary,
} from "@/types/account.types";

interface AllowedProfilesModalProps {
  viewer: ManagedAccount | null;
  onClose: () => void;
  onSaved: (
    viewerUserId: string,
    allowedProfileIds: string[],
    hasPermissionsTable: boolean,
  ) => void;
}

function ModalUserAvatar({
  src,
  name,
  email,
}: {
  src?: string | null;
  name?: string | null;
  email?: string | null;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imgFailed = Boolean(src && failedSrc === src);
  const initial = (name || email || "U").trim().charAt(0).toUpperCase() || "U";

  return (
    <div className="w-8 h-8 rounded-full bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center text-zinc-700 dark:text-zinc-200 font-semibold text-xs overflow-hidden border border-zinc-200/80 dark:border-zinc-700/70 shrink-0">
      {src && !imgFailed ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img
          src={src}
          referrerPolicy="no-referrer"
          alt={name || email || "Avatar"}
          onError={() => setFailedSrc(src)}
          className="w-full h-full object-cover"
        />
      ) : (
        <span>{initial}</span>
      )}
    </div>
  );
}

function AllowedProfilesModalContent({
  viewer,
  onClose,
  onSaved,
}: {
  viewer: ManagedAccount;
  onClose: () => void;
  onSaved: (
    viewerUserId: string,
    allowedProfileIds: string[],
    hasPermissionsTable: boolean,
  ) => void;
}) {
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [candidates, setCandidates] = useState<ManagedAccount[]>([]);
  const [page, setPage] = useState(1);
  const [totalPages, setTotalPages] = useState(1);
  const [totalCandidates, setTotalCandidates] = useState(0);

  const [selectedIds, setSelectedIds] = useState<Set<string>>(
    () => new Set((viewer.allowedProfileIds || []).map((id) => id.toLowerCase())),
  );
  const [selectedSummaryMap, setSelectedSummaryMap] = useState<
    Map<string, { id: string; fullName: string; email: string }>
  >(() => new Map());

  const [isLoadingPermissions, setIsLoadingPermissions] = useState(true);
  const [isLoadingCandidates, setIsLoadingCandidates] = useState(true);
  const [isSaving, setIsSaving] = useState(false);
  const [hasPermissionsTable, setHasPermissionsTable] = useState(true);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  // Debounce search
  useEffect(() => {
    const t = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 250);
    return () => clearTimeout(t);
  }, [searchInput]);

  // Escape closes modal unless currently saving
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !isSaving) {
        onClose();
      }
    };
    document.addEventListener("keydown", onKey);
    return () => document.removeEventListener("keydown", onKey);
  }, [isSaving, onClose]);

  // Load current permissions (with full summaries for already-allowed profiles)
  useEffect(() => {
    let cancelled = false;

    const loadPermissions = async () => {
      try {
        const res = await fetch(`/api/admin/accounts/${viewer.id}/permissions`, {
          cache: "no-store",
        });
        const data = (await res.json()) as AdminProfilePermissionsResponse & {
          error?: string;
        };
        if (!res.ok) {
          throw new Error(data?.error || `HTTP ${res.status}`);
        }
        if (cancelled) return;
        const normalizedIds = (data.allowedProfileIds || []).map((id) =>
          id.toLowerCase(),
        );
        setSelectedIds(new Set(normalizedIds));
        setHasPermissionsTable(Boolean(data.hasPermissionsTable));
        setSelectedSummaryMap((prev) => {
          const next = new Map(prev);
          for (const p of (data.allowedProfiles || []) as SwitchedAccountSummary[]) {
            next.set(p.id.toLowerCase(), {
              id: p.id,
              fullName: p.fullName,
              email: p.email,
            });
          }
          return next;
        });
      } catch (err: unknown) {
        if (cancelled) return;
        setErrorMsg(
          err instanceof Error ? err.message : "Failed to load profile permissions",
        );
      } finally {
        if (!cancelled) setIsLoadingPermissions(false);
      }
    };

    void loadPermissions();
    return () => {
      cancelled = true;
    };
  }, [viewer.id]);

  // Load candidate profiles list whenever page or search changes
  useEffect(() => {
    let cancelled = false;
    const timer = setTimeout(() => {
      void (async () => {
        setIsLoadingCandidates(true);
        setErrorMsg(null);
        try {
          const params = new URLSearchParams({
            page: String(page),
            perPage: "50",
          });
          if (debouncedSearch) params.set("search", debouncedSearch);

          const res = await fetch(`/api/admin/accounts?${params.toString()}`, {
            cache: "no-store",
          });
          const data = (await res.json()) as AdminAccountsResponse & {
            error?: string;
          };
          if (!res.ok) {
            throw new Error(
              data?.error || `Failed to load profiles (HTTP ${res.status})`,
            );
          }
          if (cancelled) return;

          const list = (data.accounts || []).filter(
            (acc) => acc.id.toLowerCase() !== viewer.id.toLowerCase(),
          );
          setCandidates(list);
          setTotalPages(Math.max(1, data.totalPages ?? 1));
          setTotalCandidates(data.total ?? list.length);
          if (data.hasPermissionsTable !== undefined) {
            setHasPermissionsTable(Boolean(data.hasPermissionsTable));
          }

          setSelectedSummaryMap((prev) => {
            const next = new Map(prev);
            for (const acc of list) {
              const key = acc.id.toLowerCase();
              if (!next.has(key)) {
                next.set(key, {
                  id: acc.id,
                  fullName: acc.fullName,
                  email: acc.email,
                });
              }
            }
            return next;
          });
        } catch (err: unknown) {
          if (cancelled) return;
          setErrorMsg(
            err instanceof Error ? err.message : "Failed to load user profiles",
          );
        } finally {
          if (!cancelled) setIsLoadingCandidates(false);
        }
      })();
    }, 0);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [viewer.id, page, debouncedSearch]);

  const toggleProfile = (acc: ManagedAccount) => {
    const key = acc.id.toLowerCase();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(key)) {
        next.delete(key);
      } else {
        next.add(key);
      }
      return next;
    });
    setSelectedSummaryMap((prev) => {
      const next = new Map(prev);
      next.set(key, {
        id: acc.id,
        fullName: acc.fullName,
        email: acc.email,
      });
      return next;
    });
  };

  const removeSelectedId = (id: string) => {
    const key = id.toLowerCase();
    setSelectedIds((prev) => {
      const next = new Set(prev);
      next.delete(key);
      return next;
    });
  };

  const selectedChips = useMemo(() => {
    return Array.from(selectedIds).map((id) => {
      const summary = selectedSummaryMap.get(id);
      return {
        id,
        label: summary?.fullName || summary?.email || `${id.slice(0, 8)}…`,
        email: summary?.email || "",
      };
    });
  }, [selectedIds, selectedSummaryMap]);

  const handleSave = async () => {
    if (isSaving) return;
    setIsSaving(true);
    setErrorMsg(null);
    try {
      const res = await fetch(`/api/admin/accounts/${viewer.id}/permissions`, {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          allowedProfileIds: Array.from(selectedIds),
        }),
      });
      const data = (await res.json()) as AdminProfilePermissionsResponse & {
        error?: string;
      };
      if (!res.ok) {
        throw new Error(
          data?.error || `Failed to save permissions (HTTP ${res.status})`,
        );
      }

      const count = data.allowedProfileIds.length;
      toast.success(
        count === 0
          ? `Removed all allowed profiles for ${viewer.fullName}`
          : `Allowed ${count} profile${count === 1 ? "" : "s"} for ${viewer.fullName}`,
      );
      onSaved(viewer.id, data.allowedProfileIds, data.hasPermissionsTable);
      onClose();
    } catch (err: unknown) {
      const msg =
        err instanceof Error ? err.message : "Failed to save profile permissions";
      setErrorMsg(msg);
      toast.error(msg);
    } finally {
      setIsSaving(false);
    }
  };

  return (
    <div
      className="fixed inset-0 z-[250] flex items-center justify-center bg-black/50 backdrop-blur-xs p-4"
      onClick={() => {
        if (!isSaving) onClose();
      }}
    >
      <div
        onClick={(e) => e.stopPropagation()}
        className="w-full max-w-lg rounded-2xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950 shadow-2xl overflow-hidden flex flex-col max-h-[85vh]"
      >
        {/* Header */}
        <div className="px-5 py-4 border-b border-zinc-200/80 dark:border-zinc-800 flex items-start justify-between gap-3 bg-zinc-50/70 dark:bg-zinc-900/40">
          <div className="flex items-center gap-3 min-w-0">
            <ModalUserAvatar
              src={viewer.avatarUrl}
              name={viewer.fullName}
              email={viewer.email}
            />
            <div className="min-w-0">
              <div className="flex items-center gap-2 flex-wrap">
                <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                  Allowed Profiles for {viewer.fullName}
                </h4>
                <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                  <Eye className="w-2.5 h-2.5" />
                  Read-only
                </span>
              </div>
              <p className="text-xs text-zinc-500 dark:text-zinc-400 truncate mt-0.5">
                {viewer.email} · Select profiles this user can switch to and inspect.
              </p>
            </div>
          </div>

          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            aria-label="Close allowed profiles modal"
            className="p-1.5 rounded-lg text-zinc-400 hover:text-zinc-700 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-40"
          >
            <X className="w-4 h-4" />
          </button>
        </div>

        {/* Body */}
        <div className="p-4 flex flex-col gap-3 overflow-hidden flex-1 min-h-0">
          {viewer.role === "admin" && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-lg border border-blue-200/80 dark:border-blue-500/25 bg-blue-50/60 dark:bg-blue-500/10 text-[11px] text-blue-700 dark:text-blue-300">
              <Shield className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                This user is an Admin and already has access to all profiles. Selections here apply if they are switched to a standard User role.
              </span>
            </div>
          )}

          {!hasPermissionsTable && (
            <div className="flex items-start gap-2 px-3 py-2 rounded-lg border border-amber-300/70 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 text-[11px] text-amber-800 dark:text-amber-300">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                Fallback storage active (up to 50 profiles). Run{" "}
                <code className="font-mono">supabase/migrations/20261207_account_view_permissions.sql</code>{" "}
                in Supabase SQL Editor for relational table storage.
              </span>
            </div>
          )}

          {/* Selected summary & Clear button */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-medium text-zinc-700 dark:text-zinc-300">
              <Users className="w-3.5 h-3.5 text-zinc-400" />
              <span>
                {selectedIds.size} profile{selectedIds.size === 1 ? "" : "s"} allowed
              </span>
              {isLoadingPermissions && (
                <Loader2 className="w-3 h-3 animate-spin text-zinc-400" />
              )}
            </div>

            {selectedIds.size > 0 && (
              <button
                type="button"
                disabled={isSaving}
                onClick={() => setSelectedIds(new Set())}
                className="text-[11px] font-medium text-red-600 dark:text-red-400 hover:underline cursor-pointer disabled:opacity-40"
              >
                Clear all
              </button>
            )}
          </div>

          {selectedChips.length > 0 && (
            <div className="flex flex-wrap gap-1.5 max-h-20 overflow-y-auto">
              {selectedChips.map((chip) => (
                <span
                  key={chip.id}
                  title={chip.email || chip.label}
                  className="inline-flex items-center gap-1 pl-2 pr-1 py-0.5 rounded-full bg-blue-500/10 text-blue-700 dark:text-blue-300 border border-blue-500/20 text-[11px] font-medium max-w-[200px]"
                >
                  <span className="truncate">{chip.label}</span>
                  <button
                    type="button"
                    disabled={isSaving}
                    onClick={() => removeSelectedId(chip.id)}
                    className="p-0.5 rounded-full hover:bg-blue-500/20 cursor-pointer"
                    aria-label={`Remove ${chip.label}`}
                  >
                    <X className="w-2.5 h-2.5" />
                  </button>
                </span>
              ))}
            </div>
          )}

          {/* Search box */}
          <div className="relative">
            <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
            <input
              type="text"
              value={searchInput}
              onChange={(e) => setSearchInput(e.target.value)}
              placeholder="Search profiles by name or email..."
              className="w-full h-8 pl-8 pr-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/80 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
            />
          </div>

          {errorMsg && (
            <div className="p-2.5 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-500/10 text-xs text-red-600 dark:text-red-400">
              {errorMsg}
            </div>
          )}

          {/* Candidate Profile Checklist */}
          <div className="flex-1 min-h-[180px] overflow-y-auto rounded-xl border border-zinc-200 dark:border-zinc-800 divide-y divide-zinc-100 dark:divide-zinc-800/70">
            {isLoadingCandidates && candidates.length === 0 ? (
              <div className="py-10 flex items-center justify-center gap-2 text-xs text-zinc-500">
                <Loader2 className="w-4 h-4 animate-spin text-zinc-400" />
                Loading profiles...
              </div>
            ) : candidates.length === 0 ? (
              <div className="py-10 text-center text-xs text-zinc-500 dark:text-zinc-400">
                {debouncedSearch
                  ? "No matching profiles found."
                  : "No other user profiles available."}
              </div>
            ) : (
              candidates.map((acc) => {
                const isSelected = selectedIds.has(acc.id.toLowerCase());
                return (
                  <button
                    key={acc.id}
                    type="button"
                    disabled={isSaving}
                    onClick={() => toggleProfile(acc)}
                    className={`w-full px-3.5 py-2.5 flex items-center justify-between gap-3 text-left transition-colors cursor-pointer ${
                      isSelected
                        ? "bg-blue-50/70 dark:bg-blue-500/10"
                        : "hover:bg-zinc-50 dark:hover:bg-zinc-900/50"
                    }`}
                  >
                    <div className="flex items-center gap-2.5 min-w-0">
                      <ModalUserAvatar
                        src={acc.avatarUrl}
                        name={acc.fullName}
                        email={acc.email}
                      />
                      <div className="flex flex-col min-w-0">
                        <div className="flex items-center gap-1.5 min-w-0">
                          <span className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100 truncate">
                            {acc.fullName}
                          </span>
                          {acc.role === "admin" && (
                            <span className="text-[9.5px] font-medium px-1.5 py-0.2 rounded bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400 shrink-0">
                              Admin
                            </span>
                          )}
                          {acc.isSuspended && (
                            <span className="text-[9.5px] font-medium px-1.5 py-0.2 rounded bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-400 shrink-0">
                              Suspended
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                          {acc.email}
                        </span>
                      </div>
                    </div>

                    <div
                      className={`w-5 h-5 rounded-md border flex items-center justify-center shrink-0 transition-colors ${
                        isSelected
                          ? "bg-blue-600 border-blue-600 text-white"
                          : "border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900"
                      }`}
                    >
                      {isSelected && <Check className="w-3.5 h-3.5" />}
                    </div>
                  </button>
                );
              })
            )}
          </div>

          {totalPages > 1 && (
            <div className="flex items-center justify-between text-[11px] text-zinc-500 dark:text-zinc-400">
              <span>
                Page {page} of {totalPages} ({totalCandidates} total)
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={page <= 1 || isLoadingCandidates}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                >
                  Prev
                </button>
                <button
                  type="button"
                  disabled={page >= totalPages || isLoadingCandidates}
                  onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                  className="px-2 py-1 rounded border border-zinc-200 dark:border-zinc-800 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 cursor-pointer"
                >
                  Next
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Footer */}
        <div className="px-5 py-3 border-t border-zinc-200/80 dark:border-zinc-800 bg-zinc-50/70 dark:bg-zinc-900/40 flex items-center justify-end gap-2">
          <button
            type="button"
            disabled={isSaving}
            onClick={onClose}
            className="px-3.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-40"
          >
            Cancel
          </button>
          <button
            type="button"
            disabled={isSaving || isLoadingPermissions}
            onClick={() => void handleSave()}
            className="inline-flex items-center gap-1.5 px-4 py-1.5 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-medium transition-colors cursor-pointer disabled:opacity-50"
          >
            {isSaving && <Loader2 className="w-3.5 h-3.5 animate-spin" />}
            Save Permissions
          </button>
        </div>
      </div>
    </div>
  );
}

export function AllowedProfilesModal({
  viewer,
  onClose,
  onSaved,
}: AllowedProfilesModalProps) {
  if (!viewer || typeof document === "undefined") {
    return null;
  }

  return createPortal(
    <AllowedProfilesModalContent
      key={viewer.id}
      viewer={viewer}
      onClose={onClose}
      onSaved={onSaved}
    />,
    document.body,
  );
}
