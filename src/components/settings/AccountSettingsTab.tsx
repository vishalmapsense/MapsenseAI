"use client";

import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  Loader2,
  LogIn,
  LogOut,
  RefreshCw,
  Search,
  Shield,
  ShieldCheck,
  ShieldOff,
  Trash2,
  UserCheck,
  UserCog,
  Users,
  X,
} from "lucide-react";
import { toast } from "sonner";
import { useAuthStore } from "@/stores/useAuthStore";
import type {
  AccountRole,
  AdminAccountsResponse,
  ManagedAccount,
} from "@/types/account.types";

interface AccountSettingsTabProps {
  onCloseModal: () => void;
}

function formatDateLabel(iso?: string | null): string {
  if (!iso) return "Unknown";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "Unknown";
  return d.toLocaleDateString(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

function UserAvatar({
  src,
  name,
  email,
  sizeClass = "w-10 h-10",
}: {
  src?: string | null;
  name?: string | null;
  email?: string | null;
  sizeClass?: string;
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imgFailed = Boolean(src && failedSrc === src);
  const initial = (name || email || "U").trim().charAt(0).toUpperCase() || "U";

  return (
    <div
      className={`${sizeClass} rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center text-blue-600 dark:text-blue-400 font-semibold text-sm shrink-0 overflow-hidden shadow-sm border border-zinc-200/80 dark:border-zinc-700/60`}
    >
      {src && !imgFailed ? (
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

function getPageNumbers(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 7) {
    return Array.from({ length: total }, (_, i) => i + 1);
  }
  const pages: Array<number | "ellipsis"> = [1];
  const left = Math.max(2, current - 1);
  const right = Math.min(total - 1, current + 1);

  if (left > 2) pages.push("ellipsis");
  for (let p = left; p <= right; p++) {
    pages.push(p);
  }
  if (right < total - 1) pages.push("ellipsis");
  pages.push(total);
  return pages;
}

export function AccountSettingsTab({ onCloseModal }: AccountSettingsTabProps) {
  const {
    user,
    accountProfile,
    isImpersonating,
    actingAs,
    isLoadingAccountProfile,
    isSwitchingAccount,
    fetchAccountProfile,
    switchAccount,
    exitSwitchedAccount,
    signInWithGoogle,
    signOut,
  } = useAuthStore();

  const [accounts, setAccounts] = useState<ManagedAccount[]>([]);
  const [page, setPage] = useState(1);
  const [perPage, setPerPage] = useState(8);
  const [total, setTotal] = useState(0);
  const [totalPages, setTotalPages] = useState(1);
  const [searchInput, setSearchInput] = useState("");
  const [debouncedSearch, setDebouncedSearch] = useState("");
  const [roleFilter, setRoleFilter] = useState<"all" | "admin" | "user">("all");
  const [statusFilter, setStatusFilter] = useState<"all" | "active" | "suspended">("all");

  const [isLoadingList, setIsLoadingList] = useState(false);
  const [listError, setListError] = useState<string | null>(null);
  const [hasServiceRole, setHasServiceRole] = useState(true);
  const [hasProfilesTable, setHasProfilesTable] = useState(true);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);

  const [mutatingUserId, setMutatingUserId] = useState<string | null>(null);
  const [confirmDeleteUser, setConfirmDeleteUser] = useState<ManagedAccount | null>(null);

  // Ensure server-verified role & profile are loaded when Account tab opens
  useEffect(() => {
    if (user && (!accountProfile || accountProfile.id !== user.id)) {
      void fetchAccountProfile();
    }
  }, [user, accountProfile, fetchAccountProfile]);

  // Debounce search input so typing doesn't spam API/Supabase calls
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const isAdmin = Boolean(accountProfile?.isAdmin);

  const fetchAccounts = useCallback(
    async (opts?: { sync?: boolean; targetPage?: number }) => {
      if (!user || !isAdmin) return;
      const requestedPage = opts?.targetPage ?? page;
      setIsLoadingList(true);
      setListError(null);

      try {
        const params = new URLSearchParams({
          page: String(requestedPage),
          perPage: String(perPage),
        });
        if (debouncedSearch) params.set("search", debouncedSearch);
        if (roleFilter !== "all") params.set("role", roleFilter);
        if (statusFilter !== "all") params.set("status", statusFilter);
        if (opts?.sync) params.set("sync", "1");

        const res = await fetch(`/api/admin/accounts?${params.toString()}`, {
          cache: "no-store",
        });
        const data = (await res.json()) as AdminAccountsResponse & { error?: string };

        if (!res.ok) {
          throw new Error(data?.error || `Failed to load accounts (HTTP ${res.status})`);
        }

        setAccounts(data.accounts || []);
        setTotal(data.total ?? 0);
        setTotalPages(Math.max(1, data.totalPages ?? 1));
        if (data.page && data.page !== page) {
          setPage(data.page);
        }
        setHasServiceRole(Boolean(data.hasServiceRole));
        setHasProfilesTable(Boolean(data.hasProfilesTable));
        setSetupMessage(data.setupRequired ? data.setupMessage || null : null);
      } catch (err: unknown) {
        const msg = err instanceof Error ? err.message : "Failed to fetch accounts";
        setListError(msg);
      } finally {
        setIsLoadingList(false);
      }
    },
    [user, isAdmin, page, perPage, debouncedSearch, roleFilter, statusFilter],
  );

  useEffect(() => {
    if (!isAdmin) return;
    const id = setTimeout(() => {
      void fetchAccounts();
    }, 0);
    return () => clearTimeout(id);
  }, [isAdmin, fetchAccounts]);

  const handleRoleChange = async (target: ManagedAccount, nextRole: AccountRole) => {
    setMutatingUserId(target.id);
    try {
      const res = await fetch(`/api/admin/accounts/${target.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ role: nextRole }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Failed to update role");
      }
      setAccounts((prev) =>
        prev.map((acc) => (acc.id === target.id ? data.account : acc)),
      );
      toast.success(
        `${target.fullName} is now ${nextRole === "admin" ? "an Admin" : "a standard User"}`,
      );
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to update role");
    } finally {
      setMutatingUserId(null);
    }
  };

  const handleToggleSuspend = async (target: ManagedAccount) => {
    const nextSuspended = !target.isSuspended;
    setMutatingUserId(target.id);
    try {
      const res = await fetch(`/api/admin/accounts/${target.id}`, {
        method: "PATCH",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ suspended: nextSuspended }),
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Failed to update account status");
      }
      setAccounts((prev) =>
        prev.map((acc) => (acc.id === target.id ? data.account : acc)),
      );
      toast.success(
        nextSuspended
          ? `Suspended ${target.fullName}`
          : `Activated ${target.fullName}`,
      );
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to update account status");
    } finally {
      setMutatingUserId(null);
    }
  };

  const handleDeleteAccount = async (target: ManagedAccount) => {
    setMutatingUserId(target.id);
    try {
      const res = await fetch(`/api/admin/accounts/${target.id}`, {
        method: "DELETE",
      });
      const data = await res.json();
      if (!res.ok) {
        throw new Error(data?.error || "Failed to delete account");
      }
      setConfirmDeleteUser(null);
      if (isImpersonating && actingAs?.id === target.id) {
        await exitSwitchedAccount();
      }
      toast.success(`Deleted account ${target.email || target.fullName}`);
      await fetchAccounts();
    } catch (err: unknown) {
      toast.error(err instanceof Error ? err.message : "Failed to delete account");
    } finally {
      setMutatingUserId(null);
    }
  };

  const handleSwitchAccount = async (target: ManagedAccount) => {
    const ok = await switchAccount(target.id);
    if (ok) {
      onCloseModal();
    }
  };

  const pageNumbers = useMemo(() => getPageNumbers(page, totalPages), [page, totalPages]);

  if (!user) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-center gap-4 border border-zinc-200 dark:border-zinc-800 rounded-xl bg-zinc-50/50 dark:bg-zinc-900/30 p-6">
        <div className="w-12 h-12 rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center text-blue-600 dark:text-blue-400">
          <LogIn className="w-5 h-5" />
        </div>
        <div>
          <h4 className="text-base font-semibold text-zinc-900 dark:text-zinc-100">
            Not Signed In
          </h4>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Sign in with Google to view your account details and sync your chats.
          </p>
        </div>
        <button
          onClick={() => void signInWithGoogle()}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-blue-500 hover:bg-blue-600 text-white text-xs font-medium transition-colors cursor-pointer"
        >
          <LogIn className="w-3.5 h-3.5" />
          Sign In with Google
        </button>
      </div>
    );
  }

  const displayName =
    accountProfile?.fullName ||
    user.user_metadata?.full_name ||
    user.email?.split("@")[0] ||
    "User";
  const displayAvatar =
    accountProfile?.avatarUrl ||
    user.user_metadata?.avatar_url ||
    user.user_metadata?.picture ||
    null;
  const joinedDate = formatDateLabel(accountProfile?.joinedAt || user.created_at);

  const rangeStart = total === 0 ? 0 : (page - 1) * perPage + 1;
  const rangeEnd = Math.min(total, page * perPage);

  return (
    <div className="flex flex-col gap-5">
      <div>
        <h3 className="text-xl font-semibold text-zinc-900 dark:text-zinc-100 mb-1">
          Account
        </h3>
        <p className="text-sm text-zinc-500 dark:text-zinc-400">
          {isAdmin
            ? "Manage your profile and administer registered user accounts."
            : "Manage your signed-in account and session."}
        </p>
      </div>

      {/* ── Current Signed-In User Card ── */}
      <div className="bg-zinc-50 dark:bg-zinc-900/50 rounded-xl border border-zinc-200 dark:border-zinc-800 p-4 flex flex-col sm:flex-row sm:items-center justify-between gap-4">
        <div className="flex items-center gap-3 min-w-0">
          <UserAvatar src={displayAvatar} name={displayName} email={user.email} sizeClass="w-11 h-11" />
          <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-2 flex-wrap">
              <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                {displayName}
              </span>
              {isLoadingAccountProfile ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />
              ) : isAdmin ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-2 py-0.5 rounded-full bg-blue-50 text-blue-600 border border-blue-200 dark:bg-blue-500/15 dark:text-blue-400 dark:border-blue-500/30">
                  <ShieldCheck className="w-3 h-3" />
                  Admin
                </span>
              ) : (
                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-zinc-200/70 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                  User
                </span>
              )}
            </div>
            <span className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
              {user.email || "No email available"}
            </span>
            <span className="text-[11px] text-zinc-400 dark:text-zinc-500 mt-0.5">
              Joined {joinedDate}
            </span>
          </div>
        </div>

        <button
          onClick={() => {
            void signOut();
            onCloseModal();
          }}
          className="self-start sm:self-auto flex items-center gap-1.5 px-3 py-1.5 bg-red-50 hover:bg-red-100 dark:bg-red-500/10 dark:hover:bg-red-500/20 text-red-600 dark:text-red-400 text-xs font-medium rounded-md transition-colors border border-red-200 dark:border-red-900/50 shrink-0 cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          Sign Out
        </button>
      </div>

      {/* ── Active Switched Account Banner (Admin View-As Mode) ── */}
      {isAdmin && isImpersonating && actingAs && (
        <div className="rounded-xl border border-indigo-300/80 dark:border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-500/10 p-3.5 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
          <div className="flex items-center gap-3 min-w-0">
            <UserAvatar
              src={actingAs.avatarUrl}
              name={actingAs.fullName}
              email={actingAs.email}
              sizeClass="w-9 h-9"
            />
            <div className="flex flex-col min-w-0">
              <div className="flex items-center gap-1.5 flex-wrap">
                <span className="inline-flex items-center gap-1 text-[10px] font-semibold px-1.5 py-0.5 rounded bg-indigo-600 text-white">
                  <Eye className="w-3 h-3" />
                  Viewing Account
                </span>
                <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                  {actingAs.fullName}
                </span>
                <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-full bg-indigo-100 dark:bg-indigo-500/20 text-indigo-700 dark:text-indigo-300">
                  Read-only
                </span>
              </div>
              <span className="text-[11px] text-zinc-600 dark:text-zinc-300 truncate mt-0.5">
                {actingAs.email} · Joined {formatDateLabel(actingAs.joinedAt)}
              </span>
            </div>
          </div>

          <button
            type="button"
            disabled={isSwitchingAccount}
            onClick={() => void exitSwitchedAccount()}
            className="self-start sm:self-auto inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-medium transition-colors disabled:opacity-50 shrink-0 cursor-pointer"
          >
            {isSwitchingAccount ? (
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
            ) : (
              <X className="w-3.5 h-3.5" />
            )}
            Exit View
          </button>
        </div>
      )}

      {/* ── Admin-Only User Accounts Management Section ── */}
      {isAdmin && (
        <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/40 dark:bg-zinc-900/30 p-4 flex flex-col gap-4">
          {/* Header */}
          <div className="flex flex-wrap items-center justify-between gap-3">
            <div className="flex items-center gap-2.5">
              <div className="w-8 h-8 rounded-lg bg-blue-500/10 border border-blue-500/20 flex items-center justify-center text-blue-600 dark:text-blue-400">
                <Users className="w-4 h-4" />
              </div>
              <div>
                <div className="flex items-center gap-2">
                  <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                    All User Accounts
                  </h4>
                  <span className="text-[10px] font-semibold px-2 py-0.5 rounded-full bg-zinc-200/70 dark:bg-zinc-800 text-zinc-700 dark:text-zinc-300">
                    {total} total
                  </span>
                </div>
                <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
                  Admin directory — view members, change roles, suspend, or remove accounts.
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={isLoadingList}
              onClick={() => void fetchAccounts({ sync: true, targetPage: page })}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors disabled:opacity-50 cursor-pointer"
              title="Refresh and sync users from Supabase Auth"
            >
              <RefreshCw className={`w-3.5 h-3.5 ${isLoadingList ? "animate-spin" : ""}`} />
              Refresh
            </button>
          </div>

          {/* Setup banner when service_role key or profiles table is missing */}
          {setupMessage && (
            <div className="flex items-start gap-2.5 p-3 rounded-lg border border-amber-300/70 dark:border-amber-500/30 bg-amber-50/80 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex flex-col gap-1">
                <span className="font-semibold">Admin Setup Required</span>
                <p className="leading-relaxed opacity-90">{setupMessage}</p>
                <div className="flex flex-wrap gap-2 mt-1 text-[10.5px] font-mono">
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/15">
                    Service Role Key: {hasServiceRole ? "Configured" : "Missing"}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/15">
                    user_profiles table: {hasProfilesTable ? "Ready" : "Run SQL migration"}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Search & Filters */}
          <div className="grid grid-cols-1 sm:grid-cols-12 gap-2">
            <div className="sm:col-span-5 relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-2.5 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search name or email..."
                className="w-full pl-8 pr-3 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700/70 bg-white dark:bg-zinc-900 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-blue-500/60"
              />
            </div>

            <select
              value={roleFilter}
              onChange={(e) => {
                setRoleFilter(e.target.value as "all" | "admin" | "user");
                setPage(1);
              }}
              className="sm:col-span-2 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700/70 bg-white dark:bg-zinc-900 text-xs text-zinc-700 dark:text-zinc-200 focus:outline-none focus:border-blue-500/60"
            >
              <option value="all">All Roles</option>
              <option value="admin">Admins</option>
              <option value="user">Users</option>
            </select>

            <select
              value={statusFilter}
              onChange={(e) => {
                setStatusFilter(e.target.value as "all" | "active" | "suspended");
                setPage(1);
              }}
              className="sm:col-span-3 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700/70 bg-white dark:bg-zinc-900 text-xs text-zinc-700 dark:text-zinc-200 focus:outline-none focus:border-blue-500/60"
            >
              <option value="all">All Status</option>
              <option value="active">Active</option>
              <option value="suspended">Suspended</option>
            </select>

            <select
              value={perPage}
              onChange={(e) => {
                setPerPage(Number(e.target.value));
                setPage(1);
              }}
              className="sm:col-span-2 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700/70 bg-white dark:bg-zinc-900 text-xs text-zinc-700 dark:text-zinc-200 focus:outline-none focus:border-blue-500/60"
              title="Accounts per page"
            >
              <option value={5}>5 / page</option>
              <option value={8}>8 / page</option>
              <option value={15}>15 / page</option>
              <option value={25}>25 / page</option>
            </select>
          </div>

          {/* Error state */}
          {listError && (
            <div className="p-3 rounded-lg border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-500/10 text-xs text-red-600 dark:text-red-400">
              {listError}
            </div>
          )}

          {/* Accounts List */}
          <div className="flex flex-col divide-y divide-zinc-200 dark:divide-zinc-800 rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/60 overflow-hidden">
            {isLoadingList && accounts.length === 0 ? (
              <div className="py-10 flex items-center justify-center gap-2 text-xs text-zinc-500">
                <Loader2 className="w-4 h-4 animate-spin text-blue-500" />
                Loading user accounts...
              </div>
            ) : accounts.length === 0 ? (
              <div className="py-10 text-center text-xs text-zinc-500 dark:text-zinc-400">
                {setupMessage
                  ? "No accounts loaded until server setup is completed."
                  : "No user accounts matched your filters."}
              </div>
            ) : (
              accounts.map((acc) => {
                const isSelf = acc.id === user.id;
                const isProtected = isSelf || acc.isBootstrapAdmin;
                const isBusy = mutatingUserId === acc.id;
                const isCurrentlyViewing = isImpersonating && actingAs?.id === acc.id;
                const nextRole: AccountRole = acc.role === "admin" ? "user" : "admin";

                return (
                  <div
                    key={acc.id}
                    className={`p-3 flex flex-col md:flex-row md:items-center justify-between gap-3 transition-colors ${
                      isCurrentlyViewing
                        ? "bg-indigo-50/60 dark:bg-indigo-500/10"
                        : acc.isSuspended
                          ? "bg-red-50/30 dark:bg-red-950/10"
                          : "hover:bg-zinc-50/80 dark:hover:bg-zinc-900/40"
                    }`}
                  >
                    <div className="flex items-center gap-3 min-w-0 flex-1">
                      <UserAvatar
                        src={acc.avatarUrl}
                        name={acc.fullName}
                        email={acc.email}
                        sizeClass="w-9 h-9"
                      />
                      <div className="flex flex-col min-w-0 flex-1">
                        <div className="flex items-center gap-1.5 flex-wrap">
                          <span className="text-xs font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                            {acc.fullName}
                          </span>
                          {isSelf && (
                            <span className="text-[9.5px] font-medium px-1.5 py-0.2 rounded bg-zinc-200/70 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300">
                              You
                            </span>
                          )}
                          {isCurrentlyViewing && (
                            <span className="inline-flex items-center gap-0.5 text-[9.5px] font-semibold px-1.5 py-0.2 rounded-full bg-indigo-100 text-indigo-700 border border-indigo-200 dark:bg-indigo-500/20 dark:text-indigo-300 dark:border-indigo-500/30">
                              <Eye className="w-2.5 h-2.5" />
                              Viewing
                            </span>
                          )}
                          {acc.role === "admin" ? (
                            <span className="inline-flex items-center gap-0.5 text-[9.5px] font-semibold px-1.5 py-0.2 rounded-full bg-blue-50 text-blue-600 border border-blue-200 dark:bg-blue-500/15 dark:text-blue-400 dark:border-blue-500/30">
                              <Shield className="w-2.5 h-2.5" />
                              Admin
                            </span>
                          ) : (
                            <span className="text-[9.5px] font-medium px-1.5 py-0.2 rounded-full bg-zinc-100 text-zinc-600 border border-zinc-200 dark:bg-zinc-800/80 dark:text-zinc-400 dark:border-zinc-700">
                              User
                            </span>
                          )}
                          {acc.isSuspended ? (
                            <span className="text-[9.5px] font-semibold px-1.5 py-0.2 rounded-full bg-red-50 text-red-600 border border-red-200 dark:bg-red-500/15 dark:text-red-400 dark:border-red-500/30">
                              Suspended
                            </span>
                          ) : (
                            <span className="text-[9.5px] font-medium px-1.5 py-0.2 rounded-full bg-emerald-50 text-emerald-600 border border-emerald-200 dark:bg-emerald-500/10 dark:text-emerald-400 dark:border-emerald-500/20">
                              Active
                            </span>
                          )}
                        </div>
                        <span className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                          {acc.email}
                        </span>
                        <div className="flex items-center gap-3 mt-0.5 text-[10px] text-zinc-400 dark:text-zinc-500">
                          <span title={new Date(acc.joinedAt).toLocaleString()}>
                            Joined {formatDateLabel(acc.joinedAt)}
                          </span>
                          {acc.lastSignInAt && (
                            <span title={new Date(acc.lastSignInAt).toLocaleString()}>
                              Last active {formatDateLabel(acc.lastSignInAt)}
                            </span>
                          )}
                        </div>
                      </div>
                    </div>

                    {/* Account Management Actions */}
                    <div className="flex items-center gap-1.5 shrink-0 flex-wrap">
                      {(!isSelf || isImpersonating) && (
                        <button
                          type="button"
                          disabled={isBusy || isSwitchingAccount}
                          onClick={() => {
                            if (isCurrentlyViewing || isSelf) {
                              void exitSwitchedAccount().then((ok) => {
                                if (ok) onCloseModal();
                              });
                            } else {
                              void handleSwitchAccount(acc);
                            }
                          }}
                          title={
                            isCurrentlyViewing || isSelf
                              ? "Exit view-as mode and return to your own account"
                              : `Switch view to ${acc.fullName}'s chats, layers, traces & workspace`
                          }
                          className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                            isCurrentlyViewing || isSelf
                              ? "border-indigo-300 dark:border-indigo-500/40 bg-indigo-600 text-white hover:bg-indigo-700"
                              : "border-indigo-200 dark:border-indigo-500/30 bg-indigo-50 dark:bg-indigo-500/10 text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/20"
                          }`}
                        >
                          {isSwitchingAccount ? (
                            <Loader2 className="w-3 h-3 animate-spin" />
                          ) : (
                            <ArrowLeftRight className="w-3 h-3" />
                          )}
                          {isCurrentlyViewing || isSelf ? "Switch Back" : "Switch"}
                        </button>
                      )}

                      <button
                        type="button"
                        disabled={!hasServiceRole || isBusy || (acc.role === "admin" && isProtected)}
                        onClick={() => void handleRoleChange(acc, nextRole)}
                        title={
                          !hasServiceRole
                            ? "Requires SUPABASE_SERVICE_ROLE_KEY on server"
                            : acc.role === "admin" && isProtected
                              ? "Protected admin role cannot be removed"
                              : acc.role === "admin"
                                ? "Demote to User"
                                : "Promote to Admin"
                        }
                        className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-700/80 bg-zinc-50 dark:bg-zinc-900 hover:bg-zinc-100 dark:hover:bg-zinc-800 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        {isBusy ? (
                          <Loader2 className="w-3 h-3 animate-spin" />
                        ) : (
                          <UserCog className="w-3 h-3" />
                        )}
                        {acc.role === "admin" ? "Make User" : "Make Admin"}
                      </button>

                      <button
                        type="button"
                        disabled={!hasServiceRole || isBusy || isProtected}
                        onClick={() => void handleToggleSuspend(acc)}
                        title={
                          !hasServiceRole
                            ? "Requires SUPABASE_SERVICE_ROLE_KEY on server"
                            : isProtected
                              ? "This account cannot be suspended"
                              : acc.isSuspended
                                ? "Reactivate account"
                                : "Suspend account"
                        }
                        className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md border text-[11px] font-medium transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer ${
                          acc.isSuspended
                            ? "border-emerald-200 dark:border-emerald-500/30 bg-emerald-50 dark:bg-emerald-500/10 text-emerald-700 dark:text-emerald-400 hover:bg-emerald-100 dark:hover:bg-emerald-500/20"
                            : "border-amber-200 dark:border-amber-500/30 bg-amber-50 dark:bg-amber-500/10 text-amber-700 dark:text-amber-400 hover:bg-amber-100 dark:hover:bg-amber-500/20"
                        }`}
                      >
                        {acc.isSuspended ? (
                          <>
                            <UserCheck className="w-3 h-3" />
                            Activate
                          </>
                        ) : (
                          <>
                            <ShieldOff className="w-3 h-3" />
                            Suspend
                          </>
                        )}
                      </button>

                      <button
                        type="button"
                        disabled={!hasServiceRole || isBusy || isProtected}
                        onClick={() => setConfirmDeleteUser(acc)}
                        title={
                          !hasServiceRole
                            ? "Requires SUPABASE_SERVICE_ROLE_KEY on server"
                            : isProtected
                              ? "This account cannot be deleted"
                              : "Delete user account"
                        }
                        className="p-1.5 rounded-md border border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-500/10 text-red-600 dark:text-red-400 hover:bg-red-100 dark:hover:bg-red-500/20 transition-colors disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
                      >
                        <Trash2 className="w-3.5 h-3.5" />
                      </button>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Delete Confirmation Bar */}
          {confirmDeleteUser && (
            <div className="p-3 rounded-lg border border-red-300 dark:border-red-800 bg-red-50 dark:bg-red-950/30 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-red-700 dark:text-red-300">
                Permanently delete{" "}
                <span className="font-semibold">{confirmDeleteUser.fullName}</span> (
                {confirmDeleteUser.email})? This removes their authentication account.
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={mutatingUserId === confirmDeleteUser.id}
                  onClick={() => setConfirmDeleteUser(null)}
                  className="px-2.5 py-1 rounded-md border border-zinc-300 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 cursor-pointer"
                >
                  Cancel
                </button>
                <button
                  type="button"
                  disabled={mutatingUserId === confirmDeleteUser.id}
                  onClick={() => void handleDeleteAccount(confirmDeleteUser)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-red-600 hover:bg-red-700 text-white text-xs font-medium cursor-pointer disabled:opacity-50"
                >
                  {mutatingUserId === confirmDeleteUser.id && (
                    <Loader2 className="w-3 h-3 animate-spin" />
                  )}
                  Confirm Delete
                </button>
              </div>
            </div>
          )}

          {/* Pagination Controls */}
          <div className="flex flex-col sm:flex-row items-center justify-between gap-3 pt-1">
            <span className="text-[11px] text-zinc-500 dark:text-zinc-400">
              Showing {rangeStart}–{rangeEnd} of {total} accounts (Page {page} of {totalPages})
            </span>

            <div className="flex items-center gap-1">
              <button
                type="button"
                disabled={page <= 1 || isLoadingList}
                onClick={() => setPage((p) => Math.max(1, p - 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                <ChevronLeft className="w-3.5 h-3.5" />
                Prev
              </button>

              {pageNumbers.map((p, idx) =>
                p === "ellipsis" ? (
                  <span key={`el-${idx}`} className="px-1.5 text-xs text-zinc-400">
                    …
                  </span>
                ) : (
                  <button
                    key={p}
                    type="button"
                    disabled={isLoadingList}
                    onClick={() => setPage(p)}
                    className={`min-w-[28px] h-7 px-2 rounded-md text-xs font-medium transition-colors cursor-pointer ${
                      p === page
                        ? "bg-blue-500 text-white shadow-sm"
                        : "border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                    }`}
                  >
                    {p}
                  </button>
                ),
              )}

              <button
                type="button"
                disabled={page >= totalPages || isLoadingList}
                onClick={() => setPage((p) => Math.min(totalPages, p + 1))}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-40 disabled:cursor-not-allowed cursor-pointer"
              >
                Next
                <ChevronRight className="w-3.5 h-3.5" />
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
