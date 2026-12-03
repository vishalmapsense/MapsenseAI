import { create } from "zustand";
import { User } from "@supabase/supabase-js";
import { createClient } from "@/utils/supabase/client";
import type { AccountMeResponse } from "@/types/account.types";

interface AuthState {
  user: User | null;
  accountProfile: AccountMeResponse | null;
  isLoading: boolean;
  isLoadingAccountProfile: boolean;
  isAuthModalOpen: boolean;
  setUser: (user: User | null) => void;
  setLoading: (loading: boolean) => void;
  setAuthModalOpen: (isOpen: boolean) => void;
  fetchAccountProfile: (force?: boolean) => Promise<AccountMeResponse | null>;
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
    isLoading: true,
    isLoadingAccountProfile: false,
    isAuthModalOpen: false,
    setUser: (user) => set({ user }),
    setLoading: (isLoading) => set({ isLoading }),
    setAuthModalOpen: (isAuthModalOpen) => set({ isAuthModalOpen }),

    fetchAccountProfile: async (force = false) => {
      const currentUser = get().user;
      if (!currentUser) {
        set({ accountProfile: null, isLoadingAccountProfile: false });
        loadedProfileUserId = null;
        return null;
      }

      if (!force && loadedProfileUserId === currentUser.id && get().accountProfile) {
        return get().accountProfile;
      }

      if (!force && inFlightProfileFetch) {
        return inFlightProfileFetch;
      }

      set({ isLoadingAccountProfile: true });
      inFlightProfileFetch = (async () => {
        try {
          const res = await fetch("/api/account/me", { cache: "no-store" });
          if (!res.ok) {
            return null;
          }
          const data = (await res.json()) as AccountMeResponse;
          if (data.isSuspended) {
            const { toast } = await import("sonner");
            toast.error("Your account has been suspended by an administrator.");
            await supabase.auth.signOut();
            set({ user: null, accountProfile: null, isLoadingAccountProfile: false });
            loadedProfileUserId = null;
            return null;
          }
          loadedProfileUserId = data.id;
          set({ accountProfile: data, isLoadingAccountProfile: false });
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
      await supabase.auth.signOut();
      loadedProfileUserId = null;
      set({ user: null, accountProfile: null });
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
            set({ accountProfile: null });
          }
        }
      );

      return () => {
        subscription.unsubscribe();
      };
    },
  };
});
