import { create } from "zustand";
import { User } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/client";
import type {
  AccountMeResponse,
  SwitchedAccountSummary,
} from "@/types/account.types";

interface AuthState {
  user: User | null;
  accountProfile: AccountMeResponse | null;
  allowedProfiles: SwitchedAccountSummary[];
  actingAsAllowedProfiles: SwitchedAccountSummary[];
  isImpersonating: boolean;
  actingAs: SwitchedAccountSummary | null;
  isLoading: boolean;
  isLoadingAccountProfile: boolean;
  isSwitchingAccount: boolean;
  isAuthModalOpen: boolean;
  setUser: (user: User | null) => void;
  setLoading: (loading: boolean) => void;
  setAuthModalOpen: (isOpen: boolean) => void;
  fetchAccountProfile: (force?: boolean) => Promise<AccountMeResponse | null>;
  switchAccount: (targetUserId: string) => Promise<boolean>;
  exitSwitchedAccount: () => Promise<boolean>;
  signInWithGoogle: () => Promise<void>;
  signOut: () => Promise<void>;
  initAuth: () => () => void;
}

let inFlightProfileFetch: Promise<AccountMeResponse | null> | null = null;
let loadedProfileUserId: string | null = null;

export const useAuthStore = create<AuthState>((set, get) => {
  const supabase = createClient();

  return {
    user: null,
    accountProfile: null,
    allowedProfiles: [],
    actingAsAllowedProfiles: [],
    isImpersonating: false,
    actingAs: null,
    isLoading: true,
    isLoadingAccountProfile: false,
    isSwitchingAccount: false,
    isAuthModalOpen: false,
    setUser: (user) => set({ user }),
    setLoading: (isLoading) => set({ isLoading }),
    setAuthModalOpen: (isAuthModalOpen) => set({ isAuthModalOpen }),

    fetchAccountProfile: async (force = false) => {
      const currentUser = get().user;
      if (!currentUser) {
        set({
          accountProfile: null,
          allowedProfiles: [],
          actingAsAllowedProfiles: [],
          isImpersonating: false,
          actingAs: null,
          isLoadingAccountProfile: false,
        });
        loadedProfileUserId = null;
        return null;
      }

      if (!force && loadedProfileUserId === currentUser.id && get().accountProfile) {
        return get().accountProfile;
      }

      if (!force && inFlightProfileFetch) {
        return inFlightProfileFetch;
      }

      const prevImpersonating = get().isImpersonating;
      const prevActingAsId = get().actingAs?.id || null;

      set({ isLoadingAccountProfile: true });
      inFlightProfileFetch = (async () => {
        try {
          const res = await fetch("/api/account/me", { cache: "no-store" });
          if (!res.ok) {
            set({ isLoadingAccountProfile: false });
            return null;
          }
          const data = (await res.json()) as AccountMeResponse;
          if (data.isSuspended) {
            const { toast } = await import("sonner");
            toast.error("Your account has been suspended by an administrator.");
            await supabase.auth.signOut();
            set({
              user: null,
              accountProfile: null,
              allowedProfiles: [],
              actingAsAllowedProfiles: [],
              isImpersonating: false,
              actingAs: null,
              isLoadingAccountProfile: false,
            });
            loadedProfileUserId = null;
            return null;
          }
          loadedProfileUserId = data.id;
          const nextImpersonating = Boolean(data.isImpersonating && data.actingAs);
          const nextActingAs = data.actingAs || null;
          const nextAllowedProfiles = Array.isArray(data.allowedProfiles)
            ? data.allowedProfiles
            : [];
          const nextActingAsAllowedProfiles =
            nextImpersonating && Array.isArray(data.actingAsAllowedProfiles)
              ? data.actingAsAllowedProfiles
              : [];
          set({
            accountProfile: data,
            allowedProfiles: nextAllowedProfiles,
            actingAsAllowedProfiles: nextActingAsAllowedProfiles,
            isImpersonating: nextImpersonating,
            actingAs: nextActingAs,
            isLoadingAccountProfile: false,
          });
          if (prevImpersonating && (!nextImpersonating || nextActingAs?.id !== prevActingAsId)) {
            const { useChatStore } = await import("./useChatStore");
            await useChatStore.getState().reloadWorkspaceForAccountChange();
          }
          return data;
        } catch (err) {
          console.warn("[AuthStore] Failed to fetch account profile:", err);
          set({ isLoadingAccountProfile: false });
          return null;
        } finally {
          inFlightProfileFetch = null;
        }
      })();

      return inFlightProfileFetch;
    },

    switchAccount: async (targetUserId: string) => {
      if (get().isSwitchingAccount) return false;
      set({ isSwitchingAccount: true });
      try {
        const res = await fetch("/api/account/switch", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ targetUserId }),
        });
        const data = (await res.json()) as {
          success?: boolean;
          isImpersonating?: boolean;
          actingAs?: SwitchedAccountSummary | null;
          error?: string;
        };

        if (!res.ok) {
          throw new Error(data?.error || `Failed to switch account (HTTP ${res.status})`);
        }

        const nextImpersonating = Boolean(data.isImpersonating && data.actingAs);
        const nextActingAs = data.actingAs || null;

        set((state) => ({
          isImpersonating: nextImpersonating,
          actingAs: nextActingAs,
          actingAsAllowedProfiles: [],
          accountProfile: state.accountProfile
            ? {
                ...state.accountProfile,
                isImpersonating: nextImpersonating,
                actingAs: nextActingAs,
                actingAsAllowedProfiles: [],
              }
            : state.accountProfile,
        }));

        const [{ useChatStore }, { toast }] = await Promise.all([
          import("./useChatStore"),
          import("sonner"),
        ]);
        await Promise.all([
          useChatStore.getState().reloadWorkspaceForAccountChange(),
          get().fetchAccountProfile(true),
        ]);

        if (nextImpersonating && nextActingAs) {
          toast.success(
            `Switched to ${nextActingAs.fullName} (${nextActingAs.email}) — Reading mode`,
          );
        } else {
          toast.success("Returned to your account");
        }
        return true;
      } catch (err: unknown) {
        const { toast } = await import("sonner");
        toast.error(
          err instanceof Error ? err.message : "Failed to switch account",
        );
        return false;
      } finally {
        set({ isSwitchingAccount: false });
      }
    },

    exitSwitchedAccount: async () => {
      if (get().isSwitchingAccount) return false;
      set({ isSwitchingAccount: true });
      try {
        const res = await fetch("/api/account/switch", {
          method: "DELETE",
        });
        if (!res.ok) {
          throw new Error(`Failed to exit account view (HTTP ${res.status})`);
        }

        set((state) => ({
          isImpersonating: false,
          actingAs: null,
          actingAsAllowedProfiles: [],
          accountProfile: state.accountProfile
            ? {
                ...state.accountProfile,
                isImpersonating: false,
                actingAs: null,
                actingAsAllowedProfiles: [],
              }
            : state.accountProfile,
        }));

        const [{ useChatStore }, { toast }] = await Promise.all([
          import("./useChatStore"),
          import("sonner"),
        ]);
        await useChatStore.getState().reloadWorkspaceForAccountChange();
        toast.success(
          get().accountProfile?.isAdmin
            ? "Returned to your admin account"
            : "Returned to your account",
        );
        return true;
      } catch (err: unknown) {
        const { toast } = await import("sonner");
        toast.error(
          err instanceof Error ? err.message : "Failed to exit switched account",
        );
        return false;
      } finally {
        set({ isSwitchingAccount: false });
      }
    },

    signInWithGoogle: async () => {
      const origin =
        typeof window !== "undefined" && window.location.origin
          ? window.location.origin
          : (process.env.NEXT_PUBLIC_SITE_URL || "https://main.d2df50755xi4a7.amplifyapp.com");

      await supabase.auth.signInWithOAuth({
        provider: "google",
        options: {
          redirectTo: `${origin}/api/auth/callback`,
        },
      });
    },

    signOut: async () => {
      await fetch("/api/account/switch", { method: "DELETE" }).catch(() => {});
      await supabase.auth.signOut();
      loadedProfileUserId = null;
      set({
        user: null,
        accountProfile: null,
        allowedProfiles: [],
        actingAsAllowedProfiles: [],
        isImpersonating: false,
        actingAs: null,
      });
      window.location.reload();
    },

    initAuth: () => {
      if (typeof window !== "undefined") {
        const params = new URLSearchParams(window.location.search);
        if (params.get("error") === "account-suspended") {
          import("sonner").then(({ toast }) => {
            toast.error("Your account has been suspended by an administrator.");
          });
        }
      }
      // Get initial session
      supabase.auth.getSession().then(({ data: { session } }) => {
        const nextUser = session?.user ?? null;
        set({ user: nextUser, isLoading: false });
        if (nextUser) {
          void get().fetchAccountProfile();
        }
      });

      // Listen for auth changes
      const { data: { subscription } } = supabase.auth.onAuthStateChange(
        (_event, session) => {
          const nextUser = session?.user ?? null;
          set({ user: nextUser, isLoading: false });
          if (nextUser) {
            if (loadedProfileUserId !== nextUser.id) {
              void get().fetchAccountProfile();
            }
          } else {
            loadedProfileUserId = null;
            set({
              accountProfile: null,
              allowedProfiles: [],
              actingAsAllowedProfiles: [],
              isImpersonating: false,
              actingAs: null,
            });
          }
        }
      );

      return () => {
        subscription.unsubscribe();
      };
    },
  };
});
