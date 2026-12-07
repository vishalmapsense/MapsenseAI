"use client";

import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertTriangle,
  ArrowLeftRight,
  ChevronLeft,
  ChevronRight,
  Eye,
  Loader2,
  LogIn,
  LogOut,
  MoreHorizontal,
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
import { AdminDatabaseStatsBadge } from "./AdminDatabaseStatsBadge";
import { AllowedProfilesModal } from "./AllowedProfilesModal";
import type {
  AccountRole,
  AdminAccountsResponse,
  ManagedAccount,
  SwitchedAccountSummary,
} from "@/types/account.types";

interface AccountSettingsTabProps {
  onCloseModal: () => void;
}

interface RowMenuState {
  account: ManagedAccount;
  top: number;
  left: number;
  openUp: boolean;
}

function formatDateLabel(iso?: string | null): string {
  if (!iso) return "—";
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return "—";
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
  sizeClass = "w-9 h-9",
  statusDot,
}: {
  src?: string | null;
  name?: string | null;
  email?: string | null;
  sizeClass?: string;
  statusDot?: "active" | "suspended";
}) {
  const [failedSrc, setFailedSrc] = useState<string | null>(null);
  const imgFailed = Boolean(src && failedSrc === src);
  const initial = (name || email || "U").trim().charAt(0).toUpperCase() || "U";

  return (
    <div className="relative shrink-0">
      <div
        className={`${sizeClass} rounded-full bg-zinc-100 dark:bg-zinc-800 flex items-center justify-center text-zinc-700 dark:text-zinc-200 font-semibold text-xs overflow-hidden border border-zinc-200/80 dark:border-zinc-700/70`}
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
      {statusDot && (
        <span
          title={statusDot === "suspended" ? "Suspended" : "Active"}
          className={`absolute -bottom-0.5 -right-0.5 w-2.5 h-2.5 rounded-full ring-2 ring-white dark:ring-zinc-950 ${
            statusDot === "suspended" ? "bg-red-500" : "bg-emerald-500"
          }`}
        />
      )}
    </div>
  );
}

function AllowedProfileRow({
  profile,
  isCurrentlyViewing,
  isSwitchingAccount,
  onSwitch,
  onExit,
  compact = false,
}: {
  profile: SwitchedAccountSummary;
  isCurrentlyViewing?: boolean;
  isSwitchingAccount: boolean;
  onSwitch: (profile: SwitchedAccountSummary) => void;
  onExit?: () => void;
  compact?: boolean;
}) {
  return (
    <div
      className={`${compact ? "px-3 py-2" : "px-4 py-3"} flex items-center justify-between gap-3 transition-colors ${
        isCurrentlyViewing
          ? "bg-blue-50/50 dark:bg-blue-500/8"
          : "hover:bg-zinc-50/80 dark:hover:bg-zinc-900/40"
      }`}
    >
      <div className="flex items-center gap-2.5 min-w-0">
        <UserAvatar
          src={profile.avatarUrl}
          name={profile.fullName}
          email={profile.email}
          sizeClass={compact ? "w-7 h-7" : "w-8 h-8"}
          statusDot={profile.isSuspended ? "suspended" : "active"}
        />
        <div className="flex flex-col min-w-0">
          <div className="flex items-center gap-1.5 min-w-0 flex-wrap">
            <span
              className={`${compact ? "text-xs" : "text-[13px]"} font-medium text-zinc-900 dark:text-zinc-100 truncate`}
            >
              {profile.fullName}
            </span>
            {isCurrentlyViewing && (
              <span className="text-[9.5px] font-semibold px-1.5 py-0.2 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 shrink-0">
                Viewing
              </span>
            )}
            <span className="inline-flex items-center gap-1 text-[9.5px] font-medium px-1.5 py-0.2 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-500 dark:text-zinc-400 shrink-0">
              <Eye className="w-2.5 h-2.5" />
              Read-only
            </span>
          </div>
          <span
            className={`${compact ? "text-[10.5px]" : "text-[11px]"} text-zinc-500 dark:text-zinc-400 truncate`}
          >
            {profile.email}
          </span>
        </div>
      </div>

      <button
        type="button"
        disabled={isSwitchingAccount}
        onClick={() => {
          if (isCurrentlyViewing && onExit) {
            onExit();
          } else {
            onSwitch(profile);
          }
        }}
        className={`inline-flex items-center gap-1.5 h-7 px-3 rounded-md text-[11px] font-medium transition-colors disabled:opacity-40 cursor-pointer shrink-0 ${
          isCurrentlyViewing
            ? "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
            : "border border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
        }`}
      >
        {isSwitchingAccount && isCurrentlyViewing ? (
          <Loader2 className="w-3 h-3 animate-spin" />
        ) : (
          <ArrowLeftRight className="w-3 h-3" />
        )}
        {isCurrentlyViewing ? "Exit" : "Switch"}
      </button>
    </div>
  );
}

function getPageNumbers(current: number, total: number): Array<number | "ellipsis"> {
  if (total <= 5) {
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
    allowedProfiles,
    actingAsAllowedProfiles,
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
  const [hasPermissionsTable, setHasPermissionsTable] = useState(true);
  const [setupMessage, setSetupMessage] = useState<string | null>(null);

  const [mutatingUserId, setMutatingUserId] = useState<string | null>(null);
  const [confirmDeleteUser, setConfirmDeleteUser] = useState<ManagedAccount | null>(null);
  const [editingPermissionsFor, setEditingPermissionsFor] = useState<ManagedAccount | null>(null);
  const [allowedSearch, setAllowedSearch] = useState("");
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  const menuRef = useRef<HTMLDivElement>(null);

  // Refresh server-verified role & allowed profiles whenever Account tab opens or window regains focus
  const signedInUserId = user?.id;
  useEffect(() => {
    if (!signedInUserId) return;
    void fetchAccountProfile(true);
    const handleFocus = () => {
      void fetchAccountProfile(true);
    };
    window.addEventListener("focus", handleFocus);
    return () => {
      window.removeEventListener("focus", handleFocus);
    };
  }, [signedInUserId, fetchAccountProfile]);

  // Debounce search input so typing doesn't spam API/Supabase calls
  useEffect(() => {
    const timer = setTimeout(() => {
      setDebouncedSearch(searchInput.trim());
      setPage(1);
    }, 300);
    return () => clearTimeout(timer);
  }, [searchInput]);

  // Close overflow row menu on outside click, Escape, or scroll
  useEffect(() => {
    if (!rowMenu) return;
    const handleOutside = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) {
        setRowMenu(null);
      }
    };
    const handleKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") setRowMenu(null);
    };
    const handleScroll = () => setRowMenu(null);

    document.addEventListener("mousedown", handleOutside);
    document.addEventListener("keydown", handleKey);
    window.addEventListener("scroll", handleScroll, true);
    return () => {
      document.removeEventListener("mousedown", handleOutside);
      document.removeEventListener("keydown", handleKey);
      window.removeEventListener("scroll", handleScroll, true);
    };
  }, [rowMenu]);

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
        if (data.hasPermissionsTable !== undefined) {
          setHasPermissionsTable(Boolean(data.hasPermissionsTable));
        }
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
    setRowMenu(null);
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
    setRowMenu(null);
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

  const handleSwitchAccount = async (target: { id: string }) => {
    setRowMenu(null);
    const ok = await switchAccount(target.id);
    if (ok) {
      onCloseModal();
    }
  };

  const handlePermissionsSaved = (
    viewerUserId: string,
    allowedProfileIds: string[],
    permissionsTableReady: boolean,
  ) => {
    setHasPermissionsTable(permissionsTableReady);
    setAccounts((prev) =>
      prev.map((acc) =>
        acc.id.toLowerCase() === viewerUserId.toLowerCase()
          ? { ...acc, allowedProfileIds }
          : acc,
      ),
    );
    if (
      (user && viewerUserId.toLowerCase() === user.id.toLowerCase()) ||
      (actingAs && viewerUserId.toLowerCase() === actingAs.id.toLowerCase())
    ) {
      void fetchAccountProfile(true);
    }
  };

  const handleExitSwitched = async () => {
    setRowMenu(null);
    const ok = await exitSwitchedAccount();
    if (ok) {
      onCloseModal();
    }
  };

  const openRowMenu = (e: React.MouseEvent<HTMLButtonElement>, acc: ManagedAccount) => {
    e.stopPropagation();
    if (rowMenu?.account.id === acc.id) {
      setRowMenu(null);
      return;
    }
    const rect = e.currentTarget.getBoundingClientRect();
    const menuWidth = 204;
    const spaceBelow = window.innerHeight - rect.bottom;
    const openUp = spaceBelow < 230;
    const left = Math.max(12, Math.min(rect.right - menuWidth, window.innerWidth - menuWidth - 12));
    const top = openUp ? rect.top - 6 : rect.bottom + 6;
    setRowMenu({ account: acc, top, left, openUp });
  };

  const pageNumbers = useMemo(() => getPageNumbers(page, totalPages), [page, totalPages]);

  const filteredAllowedProfiles = useMemo(() => {
    const q = allowedSearch.trim().toLowerCase();
    if (!q) return allowedProfiles;
    return allowedProfiles.filter(
      (p: SwitchedAccountSummary) =>
        p.fullName.toLowerCase().includes(q) || p.email.toLowerCase().includes(q),
    );
  }, [allowedProfiles, allowedSearch]);

  if (!user) {
    return (
      <div className="flex flex-col items-center justify-center py-12 text-center gap-4 border border-zinc-200 dark:border-zinc-800 rounded-xl bg-zinc-50/50 dark:bg-zinc-900/30 p-6">
        <div className="w-11 h-11 rounded-full bg-blue-500/10 flex items-center justify-center text-blue-600 dark:text-blue-400">
          <LogIn className="w-5 h-5" />
        </div>
        <div>
          <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
            Not Signed In
          </h4>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-1">
            Sign in with Google to view your account and sync chats.
          </p>
        </div>
        <button
          onClick={() => void signInWithGoogle()}
          className="inline-flex items-center gap-2 px-4 py-2 rounded-lg bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:hover:bg-zinc-200 text-white dark:text-zinc-900 text-xs font-medium transition-colors cursor-pointer"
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
      {/* Page Header */}
      <div className="flex items-start justify-between gap-3">
        <div className="min-w-0">
          <h3 className="text-lg font-semibold text-zinc-900 dark:text-zinc-100">
            Account
          </h3>
          <p className="text-xs text-zinc-500 dark:text-zinc-400 mt-0.5">
            {isAdmin
              ? "Profile details and workspace user directory."
              : "Your signed-in account and allowed profiles in reading mode."}
          </p>
        </div>

        {isAdmin && <AdminDatabaseStatsBadge />}
      </div>

      {/* Signed-in Profile Strip */}
      <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-zinc-50/60 dark:bg-zinc-900/40 px-4 py-3 flex items-center justify-between gap-3">
        <div className="flex items-center gap-3 min-w-0">
          <UserAvatar src={displayAvatar} name={displayName} email={user.email} sizeClass="w-10 h-10" />
          <div className="flex flex-col min-w-0">
            <div className="flex items-center gap-2">
              <span className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 truncate">
                {displayName}
              </span>
              {isLoadingAccountProfile ? (
                <Loader2 className="w-3.5 h-3.5 animate-spin text-zinc-400" />
              ) : isAdmin ? (
                <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400">
                  <ShieldCheck className="w-3 h-3" />
                  Admin
                </span>
              ) : (
                <span className="text-[10px] font-medium px-2 py-0.5 rounded-full bg-zinc-200/70 text-zinc-600 dark:bg-zinc-800 dark:text-zinc-400">
                  Member
                </span>
              )}
            </div>
            <span className="text-xs text-zinc-500 dark:text-zinc-400 truncate">
              {user.email || "No email"} · Joined {joinedDate}
            </span>
          </div>
        </div>

        <button
          onClick={() => {
            void signOut();
            onCloseModal();
          }}
          className="inline-flex items-center gap-1.5 px-2.5 py-1.5 rounded-lg border border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900 hover:bg-red-50 hover:border-red-200 hover:text-red-600 dark:hover:bg-red-500/10 dark:hover:border-red-900/60 dark:hover:text-red-400 text-xs font-medium text-zinc-600 dark:text-zinc-300 transition-colors shrink-0 cursor-pointer"
        >
          <LogOut className="w-3.5 h-3.5" />
          Sign Out
        </button>
      </div>

      {/* ── Admin Preview: Allowed Profiles of the Currently Viewed User ── */}
      {isAdmin && isImpersonating && actingAs && (
        <div className="flex flex-col gap-2.5 rounded-xl border border-blue-200/80 dark:border-blue-500/25 bg-blue-50/40 dark:bg-blue-500/8 p-3.5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="text-xs font-semibold text-zinc-900 dark:text-zinc-100">
                Allowed Profiles for {actingAs.fullName}
              </h4>
              <span className="text-[10.5px] font-medium px-2 py-0.5 rounded-full bg-white dark:bg-zinc-900 border border-zinc-200 dark:border-zinc-800 text-zinc-600 dark:text-zinc-300 tabular-nums">
                {actingAsAllowedProfiles.length}
              </span>
              <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                <Eye className="w-2.5 h-2.5" />
                Reading mode
              </span>
            </div>

            <div className="flex items-center gap-1.5">
              {hasServiceRole && (
                <button
                  type="button"
                  onClick={() => {
                    const matched = accounts.find(
                      (a) => a.id.toLowerCase() === actingAs.id.toLowerCase(),
                    );
                    setEditingPermissionsFor(
                      matched || {
                        id: actingAs.id,
                        email: actingAs.email,
                        fullName: actingAs.fullName,
                        avatarUrl: actingAs.avatarUrl,
                        role: actingAs.role,
                        isSuspended: actingAs.isSuspended,
                        bannedUntil: null,
                        joinedAt: actingAs.joinedAt,
                        lastSignInAt: null,
                        isBootstrapAdmin: actingAs.isBootstrapAdmin,
                        allowedProfileIds: actingAsAllowedProfiles.map((p) => p.id),
                      },
                    );
                  }}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-[11px] font-medium text-zinc-700 dark:text-zinc-200 hover:bg-zinc-50 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  <Users className="w-3 h-3" />
                  Manage
                </button>
              )}
              <button
                type="button"
                disabled={isSwitchingAccount}
                onClick={() => void handleExitSwitched()}
                className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200 text-[11px] font-medium transition-colors cursor-pointer disabled:opacity-40"
              >
                <X className="w-3 h-3" />
                Exit View
              </button>
            </div>
          </div>

          {isLoadingAccountProfile && actingAsAllowedProfiles.length === 0 ? (
            <div className="py-3 flex items-center gap-2 text-[11px] text-zinc-500">
              <Loader2 className="w-3.5 h-3.5 animate-spin" />
              Loading allowed profiles...
            </div>
          ) : actingAsAllowedProfiles.length === 0 ? (
            <p className="text-[11px] text-zinc-500 dark:text-zinc-400">
              No profiles are currently allowed for {actingAs.fullName}. Click Manage to allow profiles.
            </p>
          ) : (
            <div className="rounded-lg border border-zinc-200/80 dark:border-zinc-800 bg-white dark:bg-zinc-950/70 divide-y divide-zinc-100 dark:divide-zinc-800/70 overflow-hidden">
              {actingAsAllowedProfiles.map((profile) => (
                <AllowedProfileRow
                  key={profile.id}
                  profile={profile}
                  compact
                  isSwitchingAccount={isSwitchingAccount}
                  onSwitch={(p) => void handleSwitchAccount(p)}
                />
              ))}
            </div>
          )}
        </div>
      )}

      {/* ── Admin Directory ── */}
      {isAdmin && (
        <div className="flex flex-col gap-3">
          {/* Directory Title & Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Users
              </h4>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 tabular-nums">
                {total}
              </span>
              {isImpersonating && actingAs && (
                <button
                  type="button"
                  disabled={isSwitchingAccount}
                  onClick={() => void handleExitSwitched()}
                  className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 hover:bg-blue-500/20 transition-colors cursor-pointer"
                  title={`Currently viewing ${actingAs.fullName} — click to return`}
                >
                  Viewing {actingAs.fullName}
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              disabled={isLoadingList}
              onClick={() => void fetchAccounts({ sync: true, targetPage: page })}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800/80 transition-colors disabled:opacity-50 cursor-pointer"
              title="Sync users from Supabase Auth"
            >
              <RefreshCw className={`w-3 h-3 ${isLoadingList ? "animate-spin" : ""}`} />
              Sync
            </button>
          </div>

          {/* Setup banner when service_role key or profiles table is missing */}
          {setupMessage && (
            <div className="flex items-start gap-2.5 p-3 rounded-xl border border-amber-300/70 dark:border-amber-500/30 bg-amber-50/70 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 text-xs">
              <AlertTriangle className="w-4 h-4 shrink-0 mt-0.5" />
              <div className="flex flex-col gap-1">
                <span className="font-semibold">Admin Setup Required</span>
                <p className="leading-relaxed opacity-90">{setupMessage}</p>
                <div className="flex flex-wrap gap-2 mt-0.5 text-[10.5px] font-mono">
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/15">
                    Service Role Key: {hasServiceRole ? "Configured" : "Missing"}
                  </span>
                  <span className="px-1.5 py-0.5 rounded bg-amber-500/15">
                    user_profiles: {hasProfilesTable ? "Ready" : "Run migration"}
                  </span>
                </div>
              </div>
            </div>
          )}

          {/* Clean Single-Row Search & Filter Bar */}
          <div className="flex flex-col sm:flex-row items-stretch sm:items-center gap-2">
            <div className="relative flex-1 min-w-0">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={searchInput}
                onChange={(e) => setSearchInput(e.target.value)}
                placeholder="Search by name or email..."
                className="w-full h-8 pl-8 pr-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/80 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600 transition-colors"
              />
            </div>

            <div className="flex items-center gap-2 shrink-0">
              <select
                value={roleFilter}
                onChange={(e) => {
                  setRoleFilter(e.target.value as "all" | "admin" | "user");
                  setPage(1);
                }}
                className="h-8 px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/80 text-xs text-zinc-700 dark:text-zinc-300 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
              >
                <option value="all">All roles</option>
                <option value="admin">Admins</option>
                <option value="user">Users</option>
              </select>

              <select
                value={statusFilter}
                onChange={(e) => {
                  setStatusFilter(e.target.value as "all" | "active" | "suspended");
                  setPage(1);
                }}
                className="h-8 px-2.5 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/80 text-xs text-zinc-700 dark:text-zinc-300 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600"
              >
                <option value="all">All status</option>
                <option value="active">Active</option>
                <option value="suspended">Suspended</option>
              </select>
            </div>
          </div>

          {/* Error state */}
          {listError && (
            <div className="p-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50 dark:bg-red-500/10 text-xs text-red-600 dark:text-red-400">
              {listError}
            </div>
          )}

          {/* Structured Directory Table */}
          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/60 overflow-hidden">
            {/* Table Column Header */}
            <div className="hidden sm:grid sm:grid-cols-12 items-center gap-3 px-4 py-2 border-b border-zinc-200/80 dark:border-zinc-800/80 bg-zinc-50/80 dark:bg-zinc-900/40 text-[10.5px] font-medium uppercase tracking-wider text-zinc-400 dark:text-zinc-500">
              <div className="col-span-4">User</div>
              <div className="col-span-3">Role &amp; Access</div>
              <div className="col-span-2">Joined</div>
              <div className="col-span-3 text-right">Actions</div>
            </div>

            {/* Rows */}
            <div className="divide-y divide-zinc-100 dark:divide-zinc-800/70">
              {isLoadingList && accounts.length === 0 ? (
                <div className="py-12 flex items-center justify-center gap-2 text-xs text-zinc-500">
                  <Loader2 className="w-4 h-4 animate-spin text-zinc-400" />
                  Loading users...
                </div>
              ) : accounts.length === 0 ? (
                <div className="py-12 text-center text-xs text-zinc-500 dark:text-zinc-400">
                  {setupMessage
                    ? "Complete server setup to view registered users."
                    : "No users matched your filters."}
                </div>
              ) : (
                accounts.map((acc) => {
                  const isSelf = acc.id === user.id;
                  const isBusy = mutatingUserId === acc.id;
                  const isCurrentlyViewing = isImpersonating && actingAs?.id === acc.id;
                  const allowedCount = acc.allowedProfileIds?.length || 0;

                  return (
                    <div
                      key={acc.id}
                      className={`px-4 py-2.5 grid grid-cols-1 sm:grid-cols-12 items-center gap-2.5 sm:gap-3 transition-colors ${
                        isCurrentlyViewing
                          ? "bg-blue-50/50 dark:bg-blue-500/8"
                          : acc.isSuspended
                            ? "bg-red-50/20 dark:bg-red-950/10"
                            : "hover:bg-zinc-50/80 dark:hover:bg-zinc-900/40"
                      }`}
                    >
                      {/* User Info */}
                      <div className="sm:col-span-4 flex items-center gap-2.5 min-w-0">
                        <UserAvatar
                          src={acc.avatarUrl}
                          name={acc.fullName}
                          email={acc.email}
                          sizeClass="w-8 h-8"
                          statusDot={acc.isSuspended ? "suspended" : "active"}
                        />
                        <div className="flex flex-col min-w-0">
                          <div className="flex items-center gap-1.5 min-w-0">
                            <span className="text-[13px] font-medium text-zinc-900 dark:text-zinc-100 truncate">
                              {acc.fullName}
                            </span>
                            {isSelf && (
                              <span className="text-[10px] font-medium text-zinc-400 dark:text-zinc-500 shrink-0">
                                (You)
                              </span>
                            )}
                            {isCurrentlyViewing && (
                              <span className="text-[9.5px] font-semibold px-1.5 py-0.2 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 shrink-0">
                                Viewing
                              </span>
                            )}
                          </div>
                          <span className="text-[11px] text-zinc-500 dark:text-zinc-400 truncate">
                            {acc.email}
                          </span>
                        </div>
                      </div>

                      {/* Role, Suspension & Profile Access */}
                      <div className="sm:col-span-3 flex items-center gap-1.5 flex-wrap">
                        {acc.role === "admin" ? (
                          <span className="inline-flex items-center gap-1 text-[10.5px] font-medium px-2 py-0.5 rounded-md bg-blue-50 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
                            <Shield className="w-2.5 h-2.5" />
                            Admin
                          </span>
                        ) : (
                          <span className="text-[10.5px] font-medium px-2 py-0.5 rounded-md bg-zinc-100 text-zinc-600 dark:bg-zinc-800/80 dark:text-zinc-400">
                            User
                          </span>
                        )}
                        {acc.role === "user" && (
                          <button
                            type="button"
                            disabled={!hasServiceRole}
                            onClick={() => setEditingPermissionsFor(acc)}
                            title={
                              allowedCount > 0
                                ? `Manage ${allowedCount} allowed profile${allowedCount === 1 ? "" : "s"} for ${acc.fullName}`
                                : `Allow profiles for ${acc.fullName} to view in reading mode`
                            }
                            className={`inline-flex items-center gap-1 text-[10.5px] font-medium px-2 py-0.5 rounded-md border transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed ${
                              allowedCount > 0
                                ? "border-indigo-200 dark:border-indigo-500/30 bg-indigo-50/80 dark:bg-indigo-500/15 text-indigo-600 dark:text-indigo-300 hover:bg-indigo-100/80 dark:hover:bg-indigo-500/25"
                                : "border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900 text-zinc-500 dark:text-zinc-400 hover:text-zinc-900 dark:hover:text-zinc-200 hover:border-zinc-300 dark:hover:border-zinc-600"
                            }`}
                          >
                            <Users className="w-2.5 h-2.5" />
                            <span>{allowedCount > 0 ? `${allowedCount} allowed` : "Allow"}</span>
                          </button>
                        )}
                        {acc.isSuspended && (
                          <span className="text-[10px] font-medium px-1.5 py-0.5 rounded-md bg-red-50 text-red-600 dark:bg-red-500/15 dark:text-red-400">
                            Suspended
                          </span>
                        )}
                      </div>

                      {/* Joined Date */}
                      <div
                        className="sm:col-span-2 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums"
                        title={`Joined ${new Date(acc.joinedAt).toLocaleString()}${
                          acc.lastSignInAt
                            ? `\nLast active ${new Date(acc.lastSignInAt).toLocaleString()}`
                            : ""
                        }`}
                      >
                        {formatDateLabel(acc.joinedAt)}
                      </div>

                      {/* Actions: 1 concise primary button + clean overflow menu */}
                      <div className="sm:col-span-3 flex items-center justify-end gap-1.5">
                        {(!isSelf || isImpersonating) && (
                          <button
                            type="button"
                            disabled={isBusy || isSwitchingAccount}
                            onClick={() => {
                              if (isCurrentlyViewing || isSelf) {
                                void handleExitSwitched();
                              } else {
                                void handleSwitchAccount(acc);
                              }
                            }}
                            title={
                              isCurrentlyViewing || isSelf
                                ? "Return to your account"
                                : `Switch to ${acc.fullName}'s account`
                            }
                            className={`inline-flex items-center gap-1 h-7 px-2.5 rounded-md text-[11px] font-medium transition-colors disabled:opacity-40 cursor-pointer ${
                              isCurrentlyViewing || isSelf
                                ? "bg-zinc-900 text-white hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                                : "border border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900 text-zinc-700 dark:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800"
                            }`}
                          >
                            {isSwitchingAccount && isCurrentlyViewing ? (
                              <Loader2 className="w-3 h-3 animate-spin" />
                            ) : (
                              <ArrowLeftRight className="w-3 h-3" />
                            )}
                            {isCurrentlyViewing || isSelf ? "Exit" : "Switch"}
                          </button>
                        )}

                        <button
                          type="button"
                          disabled={isBusy}
                          onClick={(e) => openRowMenu(e, acc)}
                          aria-label={`Manage ${acc.fullName}`}
                          className={`h-7 w-7 inline-flex items-center justify-center rounded-md border transition-colors cursor-pointer disabled:opacity-40 ${
                            rowMenu?.account.id === acc.id
                              ? "border-zinc-300 dark:border-zinc-600 bg-zinc-100 dark:bg-zinc-800 text-zinc-900 dark:text-zinc-100"
                              : "border-transparent hover:border-zinc-200 dark:hover:border-zinc-700 text-zinc-500 hover:text-zinc-900 dark:text-zinc-400 dark:hover:text-zinc-100 hover:bg-zinc-100 dark:hover:bg-zinc-800/70"
                          }`}
                        >
                          {isBusy ? (
                            <Loader2 className="w-3.5 h-3.5 animate-spin" />
                          ) : (
                            <MoreHorizontal className="w-4 h-4" />
                          )}
                        </button>
                      </div>
                    </div>
                  );
                })
              )}
            </div>

            {/* Integrated Pagination Footer */}
            <div className="px-4 py-2.5 border-t border-zinc-200/80 dark:border-zinc-800/80 bg-zinc-50/60 dark:bg-zinc-900/30 flex flex-col sm:flex-row items-center justify-between gap-2.5">
              <div className="flex items-center gap-2 text-[11px] text-zinc-500 dark:text-zinc-400 tabular-nums">
                <span>
                  {rangeStart}–{rangeEnd} of {total}
                </span>
                <span className="text-zinc-300 dark:text-zinc-700">·</span>
                <select
                  value={perPage}
                  onChange={(e) => {
                    setPerPage(Number(e.target.value));
                    setPage(1);
                  }}
                  className="bg-transparent text-[11px] text-zinc-600 dark:text-zinc-300 font-medium focus:outline-none cursor-pointer"
                  title="Rows per page"
                >
                  <option value={5}>5 / page</option>
                  <option value={8}>8 / page</option>
                  <option value={15}>15 / page</option>
                  <option value={25}>25 / page</option>
                </select>
              </div>

              <div className="flex items-center gap-1">
                <button
                  type="button"
                  disabled={page <= 1 || isLoadingList}
                  onClick={() => setPage((p) => Math.max(1, p - 1))}
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  aria-label="Previous page"
                >
                  <ChevronLeft className="w-3.5 h-3.5" />
                </button>

                {pageNumbers.map((p, idx) =>
                  p === "ellipsis" ? (
                    <span key={`el-${idx}`} className="px-1 text-xs text-zinc-400">
                      …
                    </span>
                  ) : (
                    <button
                      key={p}
                      type="button"
                      disabled={isLoadingList}
                      onClick={() => setPage(p)}
                      className={`min-w-[28px] h-7 px-2 rounded-md text-xs font-medium tabular-nums transition-colors cursor-pointer ${
                        p === page
                          ? "bg-zinc-900 text-white dark:bg-zinc-100 dark:text-zinc-900"
                          : "text-zinc-600 dark:text-zinc-400 hover:bg-zinc-200/60 dark:hover:bg-zinc-800"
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
                  className="h-7 w-7 inline-flex items-center justify-center rounded-md border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 disabled:opacity-35 disabled:cursor-not-allowed cursor-pointer"
                  aria-label="Next page"
                >
                  <ChevronRight className="w-3.5 h-3.5" />
                </button>
              </div>
            </div>
          </div>

          {/* Optional hint if SQL migration for permissions table hasn't run yet */}
          {!hasPermissionsTable && hasServiceRole && !setupMessage && (
            <div className="flex items-start gap-2.5 p-2.5 rounded-xl border border-amber-300/60 dark:border-amber-500/25 bg-amber-50/60 dark:bg-amber-500/10 text-amber-800 dark:text-amber-300 text-[11px]">
              <AlertTriangle className="w-3.5 h-3.5 shrink-0 mt-0.5" />
              <span>
                Allowed-profile assignments are currently using fallback metadata storage. Run{" "}
                <code className="font-mono">supabase/migrations/20261207_account_view_permissions.sql</code>{" "}
                in Supabase SQL Editor for scalable relational storage.
              </span>
            </div>
          )}

          {/* Delete Confirmation Bar */}
          {confirmDeleteUser && (
            <div className="p-3 rounded-xl border border-red-200 dark:border-red-900/50 bg-red-50/70 dark:bg-red-950/25 flex flex-col sm:flex-row sm:items-center justify-between gap-3">
              <div className="text-xs text-red-700 dark:text-red-300">
                Permanently delete{" "}
                <span className="font-semibold">{confirmDeleteUser.fullName}</span> (
                {confirmDeleteUser.email})?
              </div>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={mutatingUserId === confirmDeleteUser.id}
                  onClick={() => setConfirmDeleteUser(null)}
                  className="px-2.5 py-1 rounded-md border border-zinc-200 dark:border-zinc-700 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-700 dark:text-zinc-200 cursor-pointer"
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
                  Delete
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* ── Allowed Profiles (Reading Mode) ── */}
      {(!isAdmin || allowedProfiles.length > 0) && (
        <div className="flex flex-col gap-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2 flex-wrap">
              <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100">
                Allowed Profiles
              </h4>
              <span className="text-[11px] font-medium px-2 py-0.5 rounded-full bg-zinc-100 dark:bg-zinc-800 text-zinc-600 dark:text-zinc-300 tabular-nums">
                {allowedProfiles.length}
              </span>
              <span className="inline-flex items-center gap-1 text-[10.5px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20">
                <Eye className="w-3 h-3" />
                Reading mode
              </span>
              {!isAdmin && isImpersonating && actingAs && (
                <button
                  type="button"
                  disabled={isSwitchingAccount}
                  onClick={() => void handleExitSwitched()}
                  className="inline-flex items-center gap-1 text-[11px] font-medium px-2 py-0.5 rounded-full bg-blue-500/10 text-blue-600 dark:text-blue-400 hover:bg-blue-500/20 transition-colors cursor-pointer"
                  title={`Currently viewing ${actingAs.fullName} — click to return`}
                >
                  Viewing {actingAs.fullName}
                  <X className="w-3 h-3" />
                </button>
              )}
            </div>

            <button
              type="button"
              disabled={isLoadingAccountProfile}
              onClick={() => void fetchAccountProfile(true)}
              className="inline-flex items-center gap-1.5 px-2.5 py-1 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 text-xs font-medium text-zinc-600 dark:text-zinc-300 hover:text-zinc-900 dark:hover:text-zinc-100 hover:bg-zinc-50 dark:hover:bg-zinc-800/80 transition-colors disabled:opacity-50 cursor-pointer"
              title="Refresh allowed profiles"
            >
              <RefreshCw
                className={`w-3 h-3 ${isLoadingAccountProfile ? "animate-spin" : ""}`}
              />
              Refresh
            </button>
          </div>

          <p className="text-xs text-zinc-500 dark:text-zinc-400 -mt-1">
            Profiles enabled for your account by an administrator. Switch to inspect their chats and map layers in read-only mode.
          </p>

          {allowedProfiles.length > 5 && (
            <div className="relative">
              <Search className="w-3.5 h-3.5 text-zinc-400 absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none" />
              <input
                type="text"
                value={allowedSearch}
                onChange={(e) => setAllowedSearch(e.target.value)}
                placeholder="Search allowed profiles..."
                className="w-full h-8 pl-8 pr-3 rounded-lg border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900/80 text-xs text-zinc-900 dark:text-zinc-100 placeholder:text-zinc-400 focus:outline-none focus:border-zinc-400 dark:focus:border-zinc-600 transition-colors"
              />
            </div>
          )}

          <div className="rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-950/60 overflow-hidden divide-y divide-zinc-100 dark:divide-zinc-800/70">
            {isLoadingAccountProfile && allowedProfiles.length === 0 ? (
              <div className="py-8 flex items-center justify-center gap-2 text-xs text-zinc-500">
                <Loader2 className="w-4 h-4 animate-spin text-zinc-400" />
                Loading allowed profiles...
              </div>
            ) : filteredAllowedProfiles.length === 0 ? (
              <div className="py-8 px-4 text-center text-xs text-zinc-500 dark:text-zinc-400">
                {allowedProfiles.length === 0
                  ? "No profiles are currently allowed for your account."
                  : "No allowed profiles matched your search."}
              </div>
            ) : (
              filteredAllowedProfiles.map((profile) => (
                <AllowedProfileRow
                  key={profile.id}
                  profile={profile}
                  isCurrentlyViewing={isImpersonating && actingAs?.id === profile.id}
                  isSwitchingAccount={isSwitchingAccount}
                  onSwitch={(p) => void handleSwitchAccount(p)}
                  onExit={() => void handleExitSwitched()}
                />
              ))
            )}
          </div>
        </div>
      )}

      {/* Portal Overflow Actions Menu (avoids container clipping on bottom rows) */}
      {rowMenu &&
        typeof document !== "undefined" &&
        createPortal(
          (() => {
            const target = rowMenu.account;
            const isSelf = target.id === user.id;
            const isProtected = isSelf || target.isBootstrapAdmin;
            const isCurrentlyViewing = isImpersonating && actingAs?.id === target.id;
            const nextRole: AccountRole = target.role === "admin" ? "user" : "admin";

            return (
              <div
                ref={menuRef}
                style={{
                  position: "fixed",
                  top: rowMenu.top,
                  left: rowMenu.left,
                  transform: rowMenu.openUp ? "translateY(-100%)" : undefined,
                }}
                className="z-[200] w-[204px] rounded-xl border border-zinc-200 dark:border-zinc-800 bg-white dark:bg-zinc-900 shadow-xl py-1 text-xs text-zinc-700 dark:text-zinc-200"
              >
                {(!isSelf || isImpersonating) && (
                  <button
                    type="button"
                    disabled={isSwitchingAccount}
                    onClick={() => {
                      if (isCurrentlyViewing || isSelf) {
                        void handleExitSwitched();
                      } else {
                        void handleSwitchAccount(target);
                      }
                    }}
                    className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-40"
                  >
                    <ArrowLeftRight className="w-3.5 h-3.5 text-zinc-400" />
                    <span>{isCurrentlyViewing || isSelf ? "Exit Account View" : "Switch Account"}</span>
                  </button>
                )}

                <button
                  type="button"
                  disabled={!hasServiceRole}
                  onClick={() => {
                    setRowMenu(null);
                    setEditingPermissionsFor(target);
                  }}
                  className="w-full flex items-center justify-between gap-2 px-3 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <span className="flex items-center gap-2">
                    <Users className="w-3.5 h-3.5 text-zinc-400" />
                    <span>Allowed Profiles</span>
                  </span>
                  {(target.allowedProfileIds?.length || 0) > 0 && (
                    <span className="text-[10px] font-semibold px-1.5 py-0.2 rounded-full bg-blue-500/15 text-blue-600 dark:text-blue-400 tabular-nums">
                      {target.allowedProfileIds?.length}
                    </span>
                  )}
                </button>

                <button
                  type="button"
                  disabled={!hasServiceRole || (target.role === "admin" && isProtected)}
                  onClick={() => void handleRoleChange(target, nextRole)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <UserCog className="w-3.5 h-3.5 text-zinc-400" />
                  <span>{target.role === "admin" ? "Demote to User" : "Make Admin"}</span>
                </button>

                <button
                  type="button"
                  disabled={!hasServiceRole || isProtected}
                  onClick={() => void handleToggleSuspend(target)}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-left hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  {target.isSuspended ? (
                    <>
                      <UserCheck className="w-3.5 h-3.5 text-emerald-500" />
                      <span>Reactivate</span>
                    </>
                  ) : (
                    <>
                      <ShieldOff className="w-3.5 h-3.5 text-amber-500" />
                      <span>Suspend Account</span>
                    </>
                  )}
                </button>

                <div className="my-1 border-t border-zinc-100 dark:border-zinc-800" />

                <button
                  type="button"
                  disabled={!hasServiceRole || isProtected}
                  onClick={() => {
                    setRowMenu(null);
                    setConfirmDeleteUser(target);
                  }}
                  className="w-full flex items-center gap-2 px-3 py-1.5 text-left text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-500/10 transition-colors cursor-pointer disabled:opacity-40 disabled:cursor-not-allowed"
                >
                  <Trash2 className="w-3.5 h-3.5" />
                  <span>Delete Account</span>
                </button>
              </div>
            );
          })(),
          document.body,
        )}

      {/* Admin: Manage Allowed Profiles Modal */}
      <AllowedProfilesModal
        viewer={editingPermissionsFor}
        onClose={() => setEditingPermissionsFor(null)}
        onSaved={handlePermissionsSaved}
      />
    </div>
  );
}
