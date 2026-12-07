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
  allowedProfiles?: SwitchedAccountSummary[];
  actingAsAllowedProfiles?: SwitchedAccountSummary[];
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
  allowedProfileIds?: string[];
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
  hasPermissionsTable?: boolean;
  setupRequired?: boolean;
  setupMessage?: string;
}

export interface AdminProfilePermissionsResponse {
  success: boolean;
  viewerUserId: string;
  allowedProfileIds: string[];
  allowedProfiles: SwitchedAccountSummary[];
  hasPermissionsTable: boolean;
}

export interface DatabaseTableStat {
  tableName: string;
  totalBytes: number;
  tableBytes: number;
  indexBytes: number;
  rowCount: number;
}

export interface StorageBucketStat {
  bucketId: string;
  fileCount: number;
  bytes: number;
}

export interface AdminDatabaseStatsResponse {
  success: boolean;
  hasServiceRole: boolean;
  hasStatsRpc: boolean;
  isEstimate: boolean;
  totalDatabaseBytes: number | null;
  appTablesBytes: number;
  authBytes: number | null;
  storageMetaBytes: number | null;
  storageBytes: number;
  combinedBytes: number;
  tables: DatabaseTableStat[];
  storageBuckets: StorageBucketStat[];
  measuredAt: string;
  setupMessage?: string;
}
