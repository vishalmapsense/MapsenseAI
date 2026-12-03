import crypto from "node:crypto";
import { createClient, type SupabaseClient, type User } from "@supabase/supabase-js";
import type { cookies } from "next/headers";
import { createClient as createServerCookieClient } from "@/utils/supabase/server";
import type {
  AccountRole,
  ManagedAccount,
  SwitchedAccountSummary,
} from "@/types/account.types";

const DEFAULT_ADMIN_EMAILS = ["vishal@mapsense.in"];
export const ADMIN_SWITCH_COOKIE_NAME = "mapsense_admin_act_as";
export const ADMIN_SWITCH_MAX_AGE_SECONDS = 60 * 60 * 12; // 12 hours
const UUID_REGEX =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

let cachedAdminClient: SupabaseClient | null = null;
let cachedAdminKey = "";

export function getAdminEmailSet(): Set<string> {
  const raw = process.env.ADMIN_EMAILS;
  const list =
    raw && raw.trim().length > 0
      ? raw
          .split(",")
          .map((e) => e.trim().toLowerCase())
          .filter(Boolean)
      : DEFAULT_ADMIN_EMAILS;
  return new Set(list);
}

export function isBootstrapAdminEmail(email?: string | null): boolean {
  if (!email) return false;
  return getAdminEmailSet().has(email.trim().toLowerCase());
}

/**
 * Checks admin authorization strictly via server-verified `app_metadata.role`
 * or server env `ADMIN_EMAILS` — never `user_metadata` (which is user-editable).
 */
export function isUserAdmin(user?: Partial<User> | null): boolean {
  if (!user) return false;
  if (user.app_metadata?.role === "admin") return true;
  return isBootstrapAdminEmail(user.email);
}

export function getUserRole(user?: Partial<User> | null): AccountRole {
  return isUserAdmin(user) ? "admin" : "user";
}

export function isUserSuspended(user?: Partial<User> | null): boolean {
  if (!user) return false;
  if (user.app_metadata?.suspended === true) return true;
  const bannedUntil = (user as { banned_until?: string | null }).banned_until;
  if (bannedUntil) {
    const ms = new Date(bannedUntil).getTime();
    if (!Number.isNaN(ms) && ms > Date.now()) return true;
  }
  return false;
}

export function getServiceRoleKey(): string {
  return (
    process.env.SUPABASE_SERVICE_ROLE_KEY?.trim() ||
    process.env.SUPABASE_SECRET_KEY?.trim() ||
    ""
  );
}

export function createAdminClient(): SupabaseClient | null {
  const url = process.env.NEXT_PUBLIC_SUPABASE_URL?.trim() || "";
  const serviceKey = getServiceRoleKey();
  if (!url || !serviceKey || url.includes("placeholder-url")) {
    return null;
  }
  if (cachedAdminClient && cachedAdminKey === serviceKey) {
    return cachedAdminClient;
  }
  cachedAdminClient = createClient(url, serviceKey, {
    auth: {
      autoRefreshToken: false,
      persistSession: false,
    },
  });
  cachedAdminKey = serviceKey;
  return cachedAdminClient;
}

export function isMissingProfilesTableError(error: { code?: string; message?: string } | null | undefined): boolean {
  if (!error) return false;
  if (error.code === "42P01" || error.code === "PGRST205") return true;
  const msg = error.message || "";
  return /user_profiles/i.test(msg) && /does not exist|could not find the table/i.test(msg);
}

export function extractFullNameFromAuthUser(user: Partial<User>): string {
  const meta = user.user_metadata || {};
  const candidate = meta.full_name || meta.name || meta.preferred_username;
  if (typeof candidate === "string" && candidate.trim()) {
    return candidate.trim();
  }
  return user.email?.split("@")[0] || "User";
}

export function extractAvatarFromAuthUser(user: Partial<User>): string | null {
  const meta = user.user_metadata || {};
  const url = meta.avatar_url || meta.picture;
  return typeof url === "string" && url.trim() ? url.trim() : null;
}

export function mapAuthUserToManagedAccount(user: User): ManagedAccount {
  const email = user.email || "";
  return {
    id: user.id,
    email,
    fullName: extractFullNameFromAuthUser(user),
    avatarUrl: extractAvatarFromAuthUser(user),
    role: getUserRole(user),
    isSuspended: isUserSuspended(user),
    bannedUntil: (user as { banned_until?: string | null }).banned_until || null,
    joinedAt: user.created_at || new Date().toISOString(),
    lastSignInAt: user.last_sign_in_at || null,
    provider: (user.app_metadata?.provider as string | undefined) || "google",
    isBootstrapAdmin: isBootstrapAdminEmail(email),
  };
}

export interface ProfileTableRow {
  id: string;
  email: string;
  full_name: string | null;
  avatar_url: string | null;
  role: string;
  is_suspended: boolean;
  banned_until: string | null;
  joined_at: string;
  last_sign_in_at: string | null;
}

export function mapProfileRowToManagedAccount(row: ProfileTableRow): ManagedAccount {
  const email = row.email || "";
  const isBoot = isBootstrapAdminEmail(email);
  const role: AccountRole = row.role === "admin" || isBoot ? "admin" : "user";
  const bannedActive = Boolean(
    row.banned_until && new Date(row.banned_until).getTime() > Date.now(),
  );
  return {
    id: row.id,
    email,
    fullName: row.full_name?.trim() || email.split("@")[0] || "User",
    avatarUrl: row.avatar_url || null,
    role,
    isSuspended: Boolean(row.is_suspended || bannedActive),
    bannedUntil: row.banned_until || null,
    joinedAt: row.joined_at,
    lastSignInAt: row.last_sign_in_at || null,
    isBootstrapAdmin: isBoot,
  };
}

function toProfileRow(user: User) {
  return {
    id: user.id,
    email: user.email || "",
    full_name: extractFullNameFromAuthUser(user),
    avatar_url: extractAvatarFromAuthUser(user),
    role: getUserRole(user),
    is_suspended: isUserSuspended(user),
    banned_until: (user as { banned_until?: string | null }).banned_until || null,
    joined_at: user.created_at || new Date().toISOString(),
    last_sign_in_at: user.last_sign_in_at || null,
    updated_at: new Date().toISOString(),
  };
}

export async function ensureBootstrapAdminMetadata(
  adminClient: SupabaseClient,
  user: User,
): Promise<User> {
  if (isBootstrapAdminEmail(user.email) && user.app_metadata?.role !== "admin") {
    const { data, error } = await adminClient.auth.admin.updateUserById(user.id, {
      app_metadata: {
        ...(user.app_metadata || {}),
        role: "admin",
      },
    });
    if (!error && data?.user) {
      return data.user;
    }
  }
  return user;
}

export async function syncAuthUserToProfile(
  adminClient: SupabaseClient,
  user: User,
): Promise<{ ok: boolean; tableMissing: boolean }> {
  const row = toProfileRow(user);
  const { error } = await adminClient
    .from("user_profiles")
    .upsert(row, { onConflict: "id" });

  if (error) {
    if (isMissingProfilesTableError(error)) {
      return { ok: false, tableMissing: true };
    }
    console.warn("[AdminSync] Failed to upsert user_profiles:", error.message);
    return { ok: false, tableMissing: false };
  }
  return { ok: true, tableMissing: false };
}

export async function syncAllAuthUsersToProfiles(
  adminClient: SupabaseClient,
): Promise<{ synced: number; tableMissing: boolean }> {
  let page = 1;
  const perPage = 200;
  let synced = 0;

  while (true) {
    const { data, error } = await adminClient.auth.admin.listUsers({ page, perPage });
    if (error) {
      console.warn("[AdminSync] listUsers failed during sync:", error.message);
      break;
    }
    const users = data?.users || [];
    if (users.length === 0) break;

    const normalizedUsers = await Promise.all(
      users.map((u) => ensureBootstrapAdminMetadata(adminClient, u)),
    );
    const rows = normalizedUsers.map(toProfileRow);

    const { error: upsertErr } = await adminClient
      .from("user_profiles")
      .upsert(rows, { onConflict: "id" });

    if (upsertErr) {
      if (isMissingProfilesTableError(upsertErr)) {
        return { synced, tableMissing: true };
      }
      console.warn("[AdminSync] Batch upsert to user_profiles failed:", upsertErr.message);
      break;
    }

    synced += rows.length;
    if (users.length < perPage) break;
    page++;
  }

  return { synced, tableMissing: false };
}

export function isValidUuid(id: string | undefined | null): id is string {
  return typeof id === "string" && UUID_REGEX.test(id.trim());
}

export function mapAuthUserToSwitchedSummary(user: User): SwitchedAccountSummary {
  const email = user.email || "";
  return {
    id: user.id,
    email,
    fullName: extractFullNameFromAuthUser(user),
    avatarUrl: extractAvatarFromAuthUser(user),
    role: getUserRole(user),
    isBootstrapAdmin: isBootstrapAdminEmail(email),
    joinedAt: user.created_at || new Date().toISOString(),
    isSuspended: isUserSuspended(user),
  };
}

export function mapProfileRowToSwitchedSummary(row: ProfileTableRow): SwitchedAccountSummary {
  const mapped = mapProfileRowToManagedAccount(row);
  return {
    id: mapped.id,
    email: mapped.email,
    fullName: mapped.fullName,
    avatarUrl: mapped.avatarUrl,
    role: mapped.role,
    isBootstrapAdmin: mapped.isBootstrapAdmin,
    joinedAt: mapped.joinedAt,
    isSuspended: mapped.isSuspended,
  };
}

interface SwitchTokenPayload {
  a: string; // real admin actor UUID
  t: string; // target user UUID
  te: string; // target user email (if any)
  e: number; // expiration epoch ms
}

function getSwitchSigningSecret(): string {
  const explicit = process.env.ADMIN_IMPERSONATION_SECRET?.trim();
  if (explicit) return explicit;
  const serviceRole = getServiceRoleKey();
  if (serviceRole) return serviceRole;
  // Dev fallback when service role key isn't present; admin JWT still verified on every request
  return crypto
    .createHash("sha256")
    .update(
      `mapsense-switch:${process.env.ADMIN_EMAILS || "vishal@mapsense.in"}:${process.env.NEXT_PUBLIC_SUPABASE_URL || ""}`,
    )
    .digest("hex");
}

function signSwitchPayload(encodedPayload: string): string {
  return crypto
    .createHmac("sha256", getSwitchSigningSecret())
    .update(encodedPayload)
    .digest("base64url");
}

export function createAccountSwitchToken({
  actorId,
  targetUserId,
  targetEmail,
  ttlSeconds = ADMIN_SWITCH_MAX_AGE_SECONDS,
}: {
  actorId: string;
  targetUserId: string;
  targetEmail?: string | null;
  ttlSeconds?: number;
}): string {
  const payload: SwitchTokenPayload = {
    a: actorId,
    t: targetUserId,
    te: (targetEmail || "").trim(),
    e: Date.now() + ttlSeconds * 1000,
  };
  const encoded = Buffer.from(JSON.stringify(payload), "utf-8").toString("base64url");
  const sig = signSwitchPayload(encoded);
  return `${encoded}.${sig}`;
}

export function verifyAccountSwitchToken(
  token: string | undefined | null,
): { actorId: string; targetUserId: string; targetEmail: string; exp: number } | null {
  if (!token || typeof token !== "string") return null;
  const dotIdx = token.indexOf(".");
  if (dotIdx <= 0 || dotIdx === token.length - 1) return null;

  const encoded = token.slice(0, dotIdx);
  const sig = token.slice(dotIdx + 1);
  if (!encoded || !sig) return null;

  const expectedSig = signSwitchPayload(encoded);
  const sigBuf = Buffer.from(sig, "utf-8");
  const expectedBuf = Buffer.from(expectedSig, "utf-8");
  if (
    sigBuf.length !== expectedBuf.length ||
    !crypto.timingSafeEqual(sigBuf, expectedBuf)
  ) {
    return null;
  }

  try {
    const parsed = JSON.parse(
      Buffer.from(encoded, "base64url").toString("utf-8"),
    ) as Partial<SwitchTokenPayload>;
    if (
      !isValidUuid(parsed.a) ||
      !isValidUuid(parsed.t) ||
      typeof parsed.e !== "number" ||
      parsed.e <= Date.now()
    ) {
      return null;
    }
    return {
      actorId: parsed.a.trim(),
      targetUserId: parsed.t.trim(),
      targetEmail: typeof parsed.te === "string" ? parsed.te.trim() : "",
      exp: parsed.e,
    };
  } catch {
    return null;
  }
}

export function getAccountSwitchCookieOptions(maxAge = ADMIN_SWITCH_MAX_AGE_SECONDS) {
  return {
    httpOnly: true,
    sameSite: "lax" as const,
    path: "/",
    secure: process.env.NODE_ENV === "production",
    maxAge,
  };
}

export async function lookupSwitchedAccountSummary({
  adminClient,
  supabase,
  targetUserId,
}: {
  adminClient: SupabaseClient | null;
  supabase: ReturnType<typeof createServerCookieClient>;
  targetUserId: string;
}): Promise<SwitchedAccountSummary | null> {
  if (!isValidUuid(targetUserId)) return null;

  if (adminClient) {
    const { data, error } = await adminClient.auth.admin.getUserById(targetUserId);
    if (!error && data?.user) {
      return mapAuthUserToSwitchedSummary(data.user);
    }
  }

  // Fallback to user_profiles (admin RLS allows admin SELECT when table exists)
  const reader = adminClient || supabase;
  const { data: profileRow, error: profileErr } = await reader
    .from("user_profiles")
    .select("*")
    .eq("id", targetUserId)
    .maybeSingle();

  if (!profileErr && profileRow) {
    return mapProfileRowToSwitchedSummary(profileRow as ProfileTableRow);
  }

  return null;
}

export interface RequestUserContext {
  supabase: ReturnType<typeof createServerCookieClient>;
  /** Admin client when impersonating (bypasses RLS to inspect target user's data); otherwise actor's cookie client */
  dbClient: SupabaseClient;
  /** Admin client strictly when impersonation is active and service key is configured */
  adminClientIfImpersonating: SupabaseClient | null;
  actor: User;
  isActorAdmin: boolean;
  isImpersonating: boolean;
  actingAs: SwitchedAccountSummary | null;
  effectiveUserIds: string[];
  effectivePrimaryUserId: string;
  clearStaleSwitchCookie: boolean;
}

export async function resolveRequestUserContext(
  cookieStore: Awaited<ReturnType<typeof cookies>>,
  options?: { includeActingAsProfile?: boolean },
): Promise<RequestUserContext | null> {
  const supabase = createServerCookieClient(cookieStore);
  const {
    data: { user: actor },
    error: authError,
  } = await supabase.auth.getUser();

  if (authError || !actor) {
    return null;
  }

  const isActorAdmin = isUserAdmin(actor) && !isUserSuspended(actor);
  const rawSwitchCookie = cookieStore.get(ADMIN_SWITCH_COOKIE_NAME)?.value;
  let clearStaleSwitchCookie = false;

  if (rawSwitchCookie) {
    const verified = verifyAccountSwitchToken(rawSwitchCookie);
    if (
      verified &&
      isActorAdmin &&
      verified.actorId === actor.id &&
      verified.targetUserId !== actor.id
    ) {
      const adminClient = createAdminClient();
      let actingAs: SwitchedAccountSummary | null = null;

      if (options?.includeActingAsProfile) {
        actingAs = await lookupSwitchedAccountSummary({
          adminClient,
          supabase,
          targetUserId: verified.targetUserId,
        });
        if (!actingAs) {
          clearStaleSwitchCookie = true;
        }
      }

      if (!clearStaleSwitchCookie) {
        const effectiveEmail = actingAs?.email || verified.targetEmail;
        const effectiveId = actingAs?.id || verified.targetUserId;
        const effectiveUserIds = Array.from(
          new Set(
            [effectiveEmail, effectiveId].filter(
              (v): v is string => typeof v === "string" && v.trim().length > 0,
            ),
          ),
        );
        return {
          supabase,
          dbClient: adminClient || supabase,
          adminClientIfImpersonating: adminClient,
          actor,
          isActorAdmin: true,
          isImpersonating: true,
          actingAs,
          effectiveUserIds,
          effectivePrimaryUserId: effectiveEmail || effectiveId,
          clearStaleSwitchCookie: false,
        };
      }
    } else {
      clearStaleSwitchCookie = true;
    }
  }

  const actorIds = Array.from(
    new Set(
      [actor.email, actor.id].filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0,
      ),
    ),
  );

  return {
    supabase,
    dbClient: supabase,
    adminClientIfImpersonating: null,
    actor,
    isActorAdmin,
    isImpersonating: false,
    actingAs: null,
    effectiveUserIds: actorIds,
    effectivePrimaryUserId: actor.email || actor.id,
    clearStaleSwitchCookie,
  };
}
