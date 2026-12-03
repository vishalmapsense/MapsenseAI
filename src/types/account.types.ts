export type AccountRole = "admin" | "user";

export interface SwitchedAccountSummary {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  role: AccountRole;
  isBootstrapAdmin: boolean;
  joinedAt: string;
  isSuspended: boolean;
}

export interface AccountMeResponse {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  role: AccountRole;
  isAdmin: boolean;
  isBootstrapAdmin: boolean;
  joinedAt: string;
  isSuspended: boolean;
  isImpersonating?: boolean;
  actingAs?: SwitchedAccountSummary | null;
}

export interface ManagedAccount {
  id: string;
  email: string;
  fullName: string;
  avatarUrl: string | null;
  role: AccountRole;
  isSuspended: boolean;
  bannedUntil: string | null;
  joinedAt: string;
  lastSignInAt: string | null;
  provider?: string;
  isBootstrapAdmin: boolean;
}

export interface AdminAccountsResponse {
  success: boolean;
  accounts: ManagedAccount[];
  total: number;
  page: number;
  perPage: number;
  totalPages: number;
  hasServiceRole: boolean;
  hasProfilesTable: boolean;
  setupRequired?: boolean;
  setupMessage?: string;
}
