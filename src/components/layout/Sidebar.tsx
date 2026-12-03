"use client";

import React, { useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import { MessageSquarePlus, Settings, HelpCircle, PanelLeftClose, PanelLeft, MessageSquare, X, LogIn, LogOut, User, Trash2, Eye, ArrowLeftRight } from "lucide-react";
import { useSidebarStore } from "@/stores/useSidebarStore";
import { useAuthStore } from "@/stores/useAuthStore";
import { SidebarItem } from "./SidebarItem";
import { ScrollArea } from "@/components/ui/scroll-area";
import { cn } from "@/lib/utils";
import { SettingsModal } from "@/components/settings/SettingsModal";
import { useChatStore } from "@/stores/useChatStore";
import { useModelSettingsStore } from "@/stores/useModelSettingsStore";
import { toast } from "sonner";
export const Sidebar = () => {
  const { isCollapsed, toggleCollapse, isMobileOpen, setMobileOpen } = useSidebarStore();
  const { setChatOpen, sessions, activeSessionId, setActiveSession, createNewSession, fetchSessions, loadSessionHistory, deleteSession, deleteAllSessions, renameSession, shareSession, mySharedSessions, fetchMySharedSessions } = useChatStore();
  const { user, isImpersonating, actingAs, isSwitchingAccount, exitSwitchedAccount, signInWithGoogle, signOut, isLoading: authLoading } = useAuthStore();
  const { isSettingsOpen: settingsOpen, setSettingsOpen } = useModelSettingsStore();
  const [isDeleteAllModalOpen, setIsDeleteAllModalOpen] = useState(false);

  // Prevent hydration mismatch on initial render with persistent state
  const [mounted, setMounted] = useState(false);
  const userId = user?.id;
  useEffect(() => {
    setMounted(true);
    if (userId) {
      fetchSessions();
      fetchMySharedSessions();
    }
  }, [fetchSessions, fetchMySharedSessions, userId]);

  if (!mounted) return null;

  // Sidebar content (shared between desktop and mobile)
  const sidebarContent = (
    <>
      {/* Upper Fixed Section */}
      <div className="flex items-start flex-col gap-1 p-3 pb-4">
        {/* Mobile Header with Close Button */}
        <div className="flex items-center justify-between md:hidden mb-4 px-2">
          <span className="font-semibold">Menu</span>
          <button onClick={() => setMobileOpen(false)} className="p-1 rounded-md hover:bg-sidebar-accent">
            <X className="w-5 h-5" />
          </button>
        </div>

        <SidebarItem
          icon={PanelLeft}
          label={isCollapsed ? "Expand" : "Collapse"}
          onClick={toggleCollapse}
          className="hidden md:flex text-muted-foreground hover:text-foreground"
        />

        <SidebarItem
          icon={MessageSquarePlus}
          label="New Chat"
          className={cn("mt-3", isImpersonating && "opacity-50")}
          onClick={() => {
            if (isImpersonating) {
              toast.info("Read-only view mode", {
                description: `Viewing ${actingAs?.fullName || "user"}'s account. Exit view-as mode to start a new chat.`,
              });
              return;
            }
            createNewSession();
            setMobileOpen(false);
          }}
        />
        <SidebarItem icon={Settings} label="Settings" onClick={() => setSettingsOpen(true, "models")} />
        <SidebarItem icon={HelpCircle} label="Help & Feedback" />

        <AnimatePresence initial={false}>
          {isCollapsed && (
            <motion.div
              key="recent-icon"
              initial={{ opacity: 0, height: 0 }}
              animate={{ opacity: 1, height: "auto" }}
              exit={{ opacity: 0, height: 0 }}
              transition={{ duration: 0.25, ease: [0.25, 0.1, 0.25, 1] }}
              className="w-full overflow-hidden"
            >
              <div className="pt-1 mt-1 border-t border-sidebar-border/50">
                <SidebarItem
                  icon={MessageSquare}
                  label="Recent Chats"
                  tooltipContent={
                    <div className="flex flex-col gap-1 min-w-[180px] py-1 pointer-events-auto">
                      <div className="text-[9px] text-muted-foreground uppercase tracking-wider mb-1 font-semibold px-2 shrink-0">
                        Recent Conversations
                      </div>
                      <div className="flex flex-col gap-1 max-h-[60vh] overflow-y-auto overflow-x-hidden [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
                        {sessions.length === 0 && (
                          <div className="text-[10px] text-muted-foreground/70 px-2 italic">No chats yet</div>
                        )}
                        {sessions.map((item) => {
                          const isSharedByMe = mySharedSessions.some((s) => s.session_id === item.id);
                          const isViewedShared = item.id.startsWith("shared-");
                          const showSharedBadge = isSharedByMe || isViewedShared;
                          return (
                            <div
                              key={item.id}
                              onClick={() => loadSessionHistory(item.id)}
                              className={cn(
                                "text-xs px-2 py-1 hover:bg-sidebar-accent/50 hover:text-foreground rounded-md cursor-pointer truncate transition-colors shrink-0 flex items-center justify-between gap-2",
                                item.id === activeSessionId && "bg-sidebar-accent/50 text-foreground font-medium"
                              )}
                            >
                              <span className="truncate">{item.title}</span>
                              {showSharedBadge && (
                                <span className="text-[7px] bg-blue-500/10 text-blue-500 dark:bg-blue-500/20 dark:text-blue-400 px-1 py-[2px] rounded uppercase tracking-wider shrink-0 font-bold leading-none">SHARED</span>
                              )}
                            </div>
                          );
                        })}
                      </div>
                    </div>
                  }
                />
              </div>
            </motion.div>
          )}
        </AnimatePresence>
      </div>

      {/* Scrollable History Section */}
      <AnimatePresence initial={false}>
        {!isCollapsed && (
          <motion.div
            key="history-area"
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.1, ease: [0.25, 0.1, 0.25, 1] }}
            className="flex-1 overflow-hidden flex flex-col min-h-0 w-full"
          >
            <div className="flex-1 overflow-y-auto overflow-x-hidden px-3 [&::-webkit-scrollbar]:hidden [-ms-overflow-style:none] [scrollbar-width:none]">
              <div className="px-2 mb-2 mt-2 text-[10px] font-medium text-muted-foreground uppercase tracking-wider">
                Recent Conversations
              </div>

              <div className="flex flex-col gap-0.5 pb-4 w-full min-w-0">
                {sessions.length === 0 && (
                  <div className="text-xs text-muted-foreground/70 px-4 py-2 italic">No chats yet</div>
                )}
                {sessions.map((item) => {
                  const isSharedByMe = mySharedSessions.some((s) => s.session_id === item.id);
                  const isViewedShared = item.id.startsWith("shared-");
                  const showSharedBadge = isSharedByMe || isViewedShared;
                  return (
                    <SidebarItem
                      key={item.id}
                      icon={MessageSquare}
                      rawTitle={item.title}
                      label={
                        <div className="flex items-center gap-2 overflow-hidden w-full">
                          <span className="truncate">{item.title}</span>
                          {showSharedBadge && (
                            <span className="text-[7px] bg-blue-500/10 text-blue-500 dark:bg-blue-500/20 dark:text-blue-400 px-1 py-[2px] rounded uppercase tracking-wider font-bold shrink-0 leading-none">SHARED</span>
                          )}
                        </div>
                      }
                      isActive={item.id === activeSessionId}
                    onDelete={isViewedShared || isImpersonating ? undefined : () => deleteSession(item.id)}
                    onRename={isViewedShared || isImpersonating ? undefined : (newTitle) => renameSession(item.id, newTitle)}
                    onShare={() => {
                      if (isViewedShared) {
                        const shareId = item.id.replace("shared-", "");
                        const shareUrl = `${window.location.origin}/?shareId=${shareId}`;
                        navigator.clipboard.writeText(shareUrl);
                        toast.success("Link copied to clipboard!");
                        return;
                      }
                      if (isImpersonating) {
                        if (isSharedByMe) {
                          const existingShare = mySharedSessions.find((s) => s.session_id === item.id);
                          if (existingShare) {
                            const shareUrl = `${window.location.origin}/?shareId=${existingShare.share_token}`;
                            navigator.clipboard.writeText(shareUrl);
                            toast.success("Existing share link copied to clipboard!");
                            return;
                          }
                        }
                        toast.info("Read-only view mode: exit view-as mode to create share links.");
                        return;
                      }

                      if (user) {
                        toast.promise(
                          shareSession(item.id, item.title).then((shareToken) => {
                            if (!shareToken) throw new Error("Failed");
                            const shareUrl = `${window.location.origin}/?shareId=${shareToken}`;
                            navigator.clipboard.writeText(shareUrl);
                            return shareUrl;
                          }),
                          {
                            loading: "Generating share link...",
                            success: "Public share link copied to clipboard!",
                            error: "Failed to generate share link",
                          }
                        );
                      } else {
                        useAuthStore.getState().setAuthModalOpen(true);
                      }
                    }}
                    onClick={() => {
                      loadSessionHistory(item.id);
                      setChatOpen(true);
                      setMobileOpen(false);
                    }}
                  />
                );
              })}
                
              {!isImpersonating && sessions.some(s => !s.id.startsWith("shared-")) && (
                  <div className="px-3 pt-4 pb-2 w-full">
                    <button 
                      onClick={() => {
                        if (!user) {
                          useAuthStore.getState().setAuthModalOpen(true);
                        } else {
                          setIsDeleteAllModalOpen(true);
                        }
                      }}
                      className="w-full text-xs flex items-center justify-center gap-2 py-1.5 text-destructive/80 hover:text-destructive hover:bg-destructive/10 rounded-md transition-colors"
                    >
                      <Trash2 className="w-3.5 h-3.5" />
                      Clear All Chats
                    </button>
                  </div>
                )}
              </div>
            </div>
          </motion.div>
        )}
      </AnimatePresence>

      <div className="mt-auto border-t border-sidebar-border/50 p-3 flex flex-col gap-1">
        {authLoading ? (
          <div className="text-xs text-muted-foreground italic px-2">Loading auth...</div>
        ) : user ? (
          isImpersonating && actingAs ? (
            <div className="rounded-lg border border-indigo-300/70 dark:border-indigo-500/40 bg-indigo-50/70 dark:bg-indigo-500/10 p-2 flex flex-col gap-2">
              <div
                onClick={() => setSettingsOpen(true, "account")}
                className="flex items-center gap-2 overflow-hidden cursor-pointer hover:opacity-90 transition-opacity"
                title={`Viewing ${actingAs.fullName} (${actingAs.email}) — Click to switch account`}
              >
                <div className="w-8 h-8 rounded-full bg-indigo-100 dark:bg-indigo-900/40 flex items-center justify-center text-indigo-600 dark:text-indigo-300 font-semibold text-sm shrink-0 overflow-hidden shadow-sm border border-indigo-300/60 dark:border-indigo-500/40">
                  {actingAs.avatarUrl ? (
                    <img src={actingAs.avatarUrl} referrerPolicy="no-referrer" alt={actingAs.fullName} className="w-full h-full object-cover" />
                  ) : (
                    (actingAs.fullName || actingAs.email || 'U').charAt(0).toUpperCase()
                  )}
                </div>
                {!isCollapsed && (
                  <div className="flex flex-col min-w-0 flex-1">
                    <span className="inline-flex items-center gap-1 text-[9px] font-bold uppercase tracking-wider text-indigo-600 dark:text-indigo-400">
                      <Eye className="w-2.5 h-2.5" />
                      Viewing · Read-only
                    </span>
                    <span className="text-xs font-semibold text-sidebar-foreground truncate">
                      {actingAs.fullName}
                    </span>
                    <span className="text-[10px] text-muted-foreground truncate">
                      {actingAs.email}
                    </span>
                  </div>
                )}
              </div>

              {!isCollapsed ? (
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={isSwitchingAccount}
                    onClick={() => setSettingsOpen(true, "account")}
                    className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md border border-indigo-200 dark:border-indigo-500/30 bg-white/80 dark:bg-zinc-900/70 text-[10px] font-medium text-indigo-700 dark:text-indigo-300 hover:bg-indigo-100 dark:hover:bg-indigo-500/20 transition-colors cursor-pointer"
                  >
                    <ArrowLeftRight className="w-3 h-3" />
                    Switch
                  </button>
                  <button
                    type="button"
                    disabled={isSwitchingAccount}
                    onClick={() => void exitSwitchedAccount()}
                    className="flex-1 inline-flex items-center justify-center gap-1 px-2 py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] font-medium transition-colors cursor-pointer disabled:opacity-50"
                  >
                    <X className="w-3 h-3" />
                    Exit
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  disabled={isSwitchingAccount}
                  onClick={() => void exitSwitchedAccount()}
                  title="Exit switched account view"
                  className="w-full flex items-center justify-center py-1 rounded-md bg-indigo-600 hover:bg-indigo-700 text-white text-[10px] cursor-pointer"
                >
                  <X className="w-3.5 h-3.5" />
                </button>
              )}
            </div>
          ) : (
          <>
            <div 
              onClick={() => setSettingsOpen(true, "account")}
              className="px-2 py-2 flex items-center gap-2 overflow-hidden hover:bg-sidebar-accent/50 rounded-md cursor-pointer transition-colors"
            >
              <div className="w-8 h-8 rounded-full bg-blue-100 dark:bg-blue-900/30 flex items-center justify-center text-blue-600 dark:text-blue-400 font-semibold text-sm shrink-0 overflow-hidden shadow-sm">
                {(user.user_metadata?.avatar_url || user.user_metadata?.picture) ? (
                  <img src={user.user_metadata.avatar_url || user.user_metadata.picture} referrerPolicy="no-referrer" alt="Profile" className="w-full h-full object-cover" />
                ) : (
                  (user.user_metadata?.full_name || user.email || 'U').charAt(0).toUpperCase()
                )}
              </div>
              {!isCollapsed && (
                <div className="flex flex-col truncate flex-1">
                  <span className="text-sm font-medium text-sidebar-foreground truncate">
                    {user.user_metadata?.full_name || 'User'}
                  </span>
                </div>
              )}
            </div>
          </>
          )
        ) : (
          <SidebarItem icon={LogIn} label="Sign In with Google" onClick={signInWithGoogle} />
        )}
      </div>
    </>
  );

  return (
    <>
      {/* Mobile Backdrop */}
      <AnimatePresence>
        {isMobileOpen && (
          <motion.div
            initial={{ opacity: 0 }}
            animate={{ opacity: 1 }}
            exit={{ opacity: 0 }}
            transition={{ duration: 0.2 }}
            onClick={() => setMobileOpen(false)}
            className="fixed inset-0 z-40 bg-black/40 md:hidden backdrop-blur-sm"
          />
        )}
      </AnimatePresence>

      {/* Desktop & Mobile Sidebar Container */}
      <motion.aside
        initial={false}
        animate={{
          width: isMobileOpen ? 260 : (isCollapsed ? 64 : 260),
          x: isMobileOpen ? 0 : (typeof window !== 'undefined' && window.innerWidth < 768 ? -260 : 0),
        }}
        transition={{ duration: 0.25, ease: [0.25, 0.1, 0.25, 1] }}
        className={`fixed md:relative z-50 flex flex-col h-full bg-sidebar border-r border-sidebar-border overflow-hidden
          ${!isMobileOpen && 'max-md:hidden'} md:flex`}
      >
        {sidebarContent}
      </motion.aside>

      {/* Settings Modal */}
      <SettingsModal open={settingsOpen} onClose={() => setSettingsOpen(false)} />

      {/* Delete All Chats Confirmation Modal */}
      {isDeleteAllModalOpen && typeof document !== "undefined" && createPortal(
        <div 
          className="fixed inset-0 z-[99999] flex items-center justify-center bg-black/40 backdrop-blur-[2px] p-4 animate-in fade-in-50"
          onClick={() => setIsDeleteAllModalOpen(false)}
        >
          <div 
            className="bg-popover border border-border/80 rounded-xl shadow-2xl w-full max-w-sm p-5 flex flex-col gap-4 text-popover-foreground"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="flex items-center justify-between border-b border-border/50 pb-2">
              <h3 className="text-sm font-semibold text-destructive flex items-center gap-2">
                <Trash2 className="w-4 h-4" />
                Clear All Chats
              </h3>
              <button 
                onClick={() => setIsDeleteAllModalOpen(false)} 
                className="text-muted-foreground hover:text-foreground p-1 rounded hover:bg-accent"
              >
                <X className="w-4 h-4" />
              </button>
            </div>
            
            <p className="text-xs text-muted-foreground leading-relaxed">
              Are you sure you want to delete all your chat conversations? This action cannot be undone and will permanently erase your chat history and layers.
            </p>
            <div className="text-[11px] text-blue-600 dark:text-blue-400 bg-blue-500/10 border border-blue-500/20 p-2 rounded-md">
              <span className="font-semibold">Note:</span> Only your own chats and layers will be deleted. Any shared sessions by other users will remain untouched.
            </div>

            <div className="flex items-center justify-end gap-2 pt-2">
              <button
                onClick={() => setIsDeleteAllModalOpen(false)}
                className="px-3.5 py-1.5 text-xs text-muted-foreground hover:bg-accent rounded-md transition-colors font-medium"
              >
                Cancel
              </button>
              <button
                onClick={() => {
                  setIsDeleteAllModalOpen(false);
                  deleteAllSessions();
                }}
                className="px-3.5 py-1.5 text-xs font-medium bg-destructive text-destructive-foreground hover:bg-destructive/90 rounded-md transition-colors shadow-sm"
              >
                Delete All
              </button>
            </div>
          </div>
        </div>,
        document.body
      )}
    </>
  );
};
