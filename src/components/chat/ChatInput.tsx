"use client";

import React, { useRef, useState, useCallback, useEffect } from "react";
import { ArrowUp, Plus, Mic, ChevronUp, Check, X, Layers, FileCode, Settings, Eye, ArrowLeftRight } from "lucide-react";
import { toast } from "sonner";
import { Textarea } from "@/components/ui/textarea";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { useChatStore } from "@/stores/useChatStore";
import { useMapStore } from "@/stores/useMapStore";
import { useLocalFileStore } from "@/stores/useLocalFileStore";
import { useAuthStore } from "@/stores/useAuthStore";
import { Spinner } from "@/components/ui/spinner";
import { useModelSettingsStore, ALL_MODELS, DEFAULT_MODEL_ID } from "@/stores/useModelSettingsStore";
import { motion, AnimatePresence } from "framer-motion";

const ModelSelector = () => {
  const [isOpen, setIsOpen] = useState(false);
  const [mounted, setMounted] = useState(false);
  const { getSelectedModel, setSelectedModel, getApiKeyForModel, setSettingsOpen } = useModelSettingsStore();
  const selectedModel = getSelectedModel();
  const dropdownRef = useRef<HTMLDivElement>(null);

  // Fix hydration mismatch by tracking mount
  useEffect(() => {
    setMounted(true);
  }, []);

  // Close dropdown when clicking outside
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (dropdownRef.current && !dropdownRef.current.contains(event.target as Node)) {
        setIsOpen(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const defaultModel = ALL_MODELS.find(m => m.id === DEFAULT_MODEL_ID) || ALL_MODELS[0];
  const activeModel = mounted ? (selectedModel || defaultModel) : defaultModel;
  const displayName = activeModel?.name || "Select Model";
  const hasKey = mounted ? (activeModel?.requiresApiKey ? !!getApiKeyForModel(activeModel) : true) : true;

  return (
    <div className="relative" ref={dropdownRef}>
      <button
        type="button"
        onClick={() => setIsOpen(!isOpen)}
        className="flex items-center gap-1.5 px-2 py-1 text-xs font-medium text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-lg transition-colors whitespace-nowrap"
      >
        <span className="truncate max-w-[130px]">{displayName}</span>
        {mounted && !hasKey && (
          <span className="w-1.5 h-1.5 rounded-full bg-amber-500 shrink-0" title="API key required" />
        )}
        <ChevronUp className="w-3 h-3 shrink-0" />
      </button>
      
      <AnimatePresence>
        {isOpen && (
          <motion.div
            initial={{ opacity: 0, y: 10 }}
            animate={{ opacity: 1, y: 0 }}
            exit={{ opacity: 0, y: 10 }}
            transition={{ duration: 0.15 }}
            className="absolute bottom-full left-0 mb-2 w-72 bg-background border border-border shadow-xl rounded-xl p-1 z-50 max-h-[340px] overflow-y-auto flex flex-col gap-0.5"
          >
            <div className="px-2.5 py-1.5 text-[11px] font-semibold text-muted-foreground border-b border-border/50 flex items-center justify-between">
              <span>Select Model</span>
              <button
                type="button"
                onClick={() => {
                  setIsOpen(false);
                  setSettingsOpen(true, "apikeys");
                }}
                className="flex items-center gap-1 text-primary hover:underline text-[10px]"
              >
                <Settings className="w-3 h-3" />
                Configure Keys
              </button>
            </div>

            {ALL_MODELS.filter(m => !m.isDisabled).map(model => {
              const isSelected = activeModel?.id === model.id;
              const modelKeySet = model.requiresApiKey ? !!getApiKeyForModel(model) : true;
              return (
                <button
                  key={model.id}
                  onClick={() => {
                    setSelectedModel(model.id);
                    setIsOpen(false);
                  }}
                  className={`flex items-center justify-between w-full text-left px-2.5 py-2 text-xs rounded-lg transition-colors ${
                    isSelected
                      ? "bg-primary/10 text-primary font-medium"
                      : "hover:bg-muted/50 text-foreground"
                  }`}
                >
                  <div className="flex flex-col gap-0.5 min-w-0 pr-2">
                    <span className="font-medium truncate flex items-center gap-1.5">
                      {model.name}
                      {model.badge && (
                        <span className="px-1 py-0.2 text-[9px] font-normal rounded bg-muted text-muted-foreground">
                          {model.badge}
                        </span>
                      )}
                    </span>
                    <span className="text-[10px] text-muted-foreground truncate">
                      {model.contextWindow}
                    </span>
                  </div>
                  <div className="flex items-center gap-1.5 shrink-0">
                    {!modelKeySet && (
                      <span className="text-[10px] text-amber-500 font-normal px-1 py-0.5 bg-amber-500/10 rounded">
                        No Key
                      </span>
                    )}
                    {isSelected && <Check className="w-3.5 h-3.5 text-primary" />}
                  </div>
                </button>
              );
            })}
          </motion.div>
        )}
      </AnimatePresence>
    </div>
  );
};

export const ChatInput = ({ isSplit = false }: { isSplit?: boolean }) => {
  const [value, setValue] = useState("");
  const [isRecording, setIsRecording] = useState(false);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const recognitionRef = useRef<any>(null);
  const originalValueRef = useRef("");
  
  const { 
    sendMessage, isLoading, selectedLayersForChat, addSelectedLayer, clearSelectedLayers,
    selectedFilesForChat, addSelectedFile, removeSelectedFile, clearSelectedFiles 
  } = useChatStore();
  const { isImpersonating, actingAs, isSwitchingAccount, exitSwitchedAccount } = useAuthStore();
  const { setSettingsOpen } = useModelSettingsStore();
  const [showPlusMenu, setShowPlusMenu] = useState(false);
  const plusMenuRef = useRef<HTMLDivElement>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleBrowserFileSelect = useCallback(
    async (e: React.ChangeEvent<HTMLInputElement>) => {
      const files = Array.from(e.target.files || []);
      e.target.value = "";
      if (files.length === 0) return;

      const validExtensions = [
        ".csv",
        ".parquet",
        ".geojson",
        ".json",
        ".kml",
        ".topojson",
        ".shp",
        ".zip",
        ".db",
        ".sqlite",
      ];

      let addedCount = 0;
      for (const file of files) {
        const lowerName = file.name.toLowerCase();
        const hasValidExtension = validExtensions.some((ext) =>
          lowerName.endsWith(ext)
        );
        if (!hasValidExtension) {
          toast.error(
            `Invalid file format "${file.name}". Supported: ${validExtensions.join(", ")}`
          );
          continue;
        }

        const refPath = useLocalFileStore.getState().registerFile(file);
        try {
          const { clientDuckDB } = await import(
            "@/services/duckdb/clientDuckDB"
          );
          clientDuckDB.invalidateLocalFile(refPath);
        } catch {}
        addSelectedFile(refPath);
        addedCount++;
      }

      if (addedCount > 0) {
        toast.success(
          addedCount === 1
            ? `Added "${files[0].name}" (local reference ready for DuckDB & Map)`
            : `Added ${addedCount} local files ready for DuckDB & Map`
        );
      }
    },
    [addSelectedFile]
  );

  const handleAddLocalFile = useCallback(() => {
    setShowPlusMenu(false);
    // Open native browser file picker directly (works on both deployed HTTPS & localhost)
    if (fileInputRef.current) {
      fileInputRef.current.click();
    } else {
      toast.error("File picker unavailable");
    }
  }, []);

  // Close plus menu on outside click
  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (plusMenuRef.current && !plusMenuRef.current.contains(event.target as Node)) {
        setShowPlusMenu(false);
      }
    };
    document.addEventListener("mousedown", handleClickOutside);
    return () => document.removeEventListener("mousedown", handleClickOutside);
  }, []);

  const handleInput = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setValue(e.target.value);
    // Auto-resize textarea
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
      textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 150)}px`;
    }
  };

  const toggleRecording = useCallback(() => {
    if (isRecording) {
      recognitionRef.current?.stop();
      setIsRecording(false);
      return;
    }

    const SpeechRecognition = (window as any).SpeechRecognition || (window as any).webkitSpeechRecognition;
    if (!SpeechRecognition) {
      alert("Speech recognition is not supported in this browser. Please use Chrome or Edge.");
      return;
    }

    const recognition = new SpeechRecognition();
    recognition.lang = "en-IN";
    recognition.interimResults = true;
    recognition.continuous = true;

    // Store the text that was already in the input before we started speaking
    originalValueRef.current = value ? value.trim() + " " : "";

    recognition.onresult = (event: any) => {
      let interimTranscript = "";
      let finalTranscript = "";

      for (let i = event.resultIndex; i < event.results.length; ++i) {
        if (event.results[i].isFinal) {
          finalTranscript += event.results[i][0].transcript;
        } else {
          interimTranscript += event.results[i][0].transcript;
        }
      }
      
      if (finalTranscript) {
        originalValueRef.current += finalTranscript + " ";
        setValue(originalValueRef.current + interimTranscript);
      } else {
        setValue(originalValueRef.current + interimTranscript);
      }
      
      if (textareaRef.current) {
        textareaRef.current.style.height = "auto";
        textareaRef.current.style.height = `${Math.min(textareaRef.current.scrollHeight, 150)}px`;
      }
    };

    recognition.onerror = (event: any) => {
      if (event.error === 'no-speech') {
        // Ignore "no-speech" errors as they just mean the user was silent
        setIsRecording(false);
        return;
      }
      console.error("Speech recognition error:", event.error);
      setIsRecording(false);
    };

    recognition.onend = () => {
      setIsRecording(false);
    };

    recognitionRef.current = recognition;
    recognition.start();
    setIsRecording(true);
  }, [isRecording, value]);

  // Clean up recognition on unmount
  useEffect(() => {
    return () => {
      if (recognitionRef.current) {
        recognitionRef.current.stop();
      }
    };
  }, []);

  const handleSubmit = useCallback(async () => {
    if (isRecording) {
      recognitionRef.current?.stop();
      setIsRecording(false);
    }

    const trimmed = value.trim();
    if (!trimmed || isLoading) return;

    const authState = useAuthStore.getState();
    if (!authState.user) {
      authState.setAuthModalOpen(true);
      return;
    }
    if (authState.isImpersonating) {
      await sendMessage(trimmed);
      return;
    }

    const modelSettings = useModelSettingsStore.getState();
    const activeModel = modelSettings.getSelectedModel();
    if (activeModel?.requiresApiKey && !modelSettings.getApiKeyForModel(activeModel)) {
      modelSettings.openApiKeySetup(activeModel.provider);
      return;
    }

    setValue("");
    if (textareaRef.current) {
      textareaRef.current.style.height = "auto";
    }

    // Build message with attached boundary context if layers are selected
    let finalMessage = trimmed;
    if (selectedLayersForChat.length > 0) {
      const boundaryParts = selectedLayersForChat.map((layer: any, i: number) => {
        const name = layer?.features?.[0]?.properties?.name || layer?.features?.[0]?.properties?.title || `Layer ${i + 1}`;
        
        // Truncate geometry coordinates to prevent LLM quota exceeded
        const strippedLayer = {
          ...layer,
          features: layer.features?.map((f: any) => ({
            ...f,
            geometry: f.geometry ? { type: f.geometry.type, coordinates: "[TRUNCATED_FOR_LLM_QUOTA]" } : null
          }))
        };
        
        return `Layer: "${name}", Type: ${layer.type}, Features: ${layer.features?.length || 0}\nGeoJSON: ${JSON.stringify(strippedLayer)}`;
      });
      finalMessage += `\n\n[ATTACHED_BOUNDARY_CONTEXT]\n${boundaryParts.join("\n---\n")}\n[/ATTACHED_BOUNDARY_CONTEXT]`;
      clearSelectedLayers();
      // Exit select mode if still active
      const currentMode = useMapStore.getState().interactionMode;
      if (currentMode === "SELECT_LAYER") {
        useMapStore.getState().setInteractionMode(null);
      }
    }

    if (selectedFilesForChat.length > 0) {
      const fileParts = selectedFilesForChat.map((path) => `- ${path}`);
      finalMessage += `\n\n[ATTACHED_LOCAL_FILES]\n${fileParts.join("\n")}\n[/ATTACHED_LOCAL_FILES]`;
      clearSelectedFiles();
    }

    await sendMessage(finalMessage);
  }, [value, isLoading, sendMessage, isRecording, selectedLayersForChat, clearSelectedLayers, selectedFilesForChat, clearSelectedFiles]);

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleSubmit();
    }
  };

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  const canSubmit = value.trim().length > 0 && !isLoading;

  if (isImpersonating && actingAs) {
    const initial = (actingAs.fullName || actingAs.email || "U").trim().charAt(0).toUpperCase();
    return (
      <div className="w-full z-20 pointer-events-none px-2 pb-2">
        <div className="pointer-events-auto flex items-center justify-between gap-3 w-full rounded-2xl bg-background/95 backdrop-blur-md border border-border/80 shadow-md px-3.5 py-2.5">
          <div className="flex items-center gap-2.5 min-w-0">
            <div className="w-6 h-6 rounded-full bg-muted border border-border/80 flex items-center justify-center text-[11px] font-semibold text-foreground shrink-0 overflow-hidden">
              {actingAs.avatarUrl ? (
                <img
                  src={actingAs.avatarUrl}
                  referrerPolicy="no-referrer"
                  alt={actingAs.fullName}
                  className="w-full h-full object-cover"
                />
              ) : (
                initial
              )}
            </div>
            <div className="flex items-center gap-1.5 min-w-0 text-xs">
              <span className="text-muted-foreground shrink-0">Viewing</span>
              <span className="font-semibold text-foreground truncate max-w-[160px]">
                {actingAs.fullName}
              </span>
              {actingAs.email && (
                <span className="hidden sm:inline text-[11px] text-muted-foreground truncate max-w-[190px]">
                  ({actingAs.email})
                </span>
              )}
              <span className="inline-flex items-center gap-1 text-[10px] font-medium px-2 py-0.5 rounded-full bg-amber-500/10 text-amber-600 dark:text-amber-400 border border-amber-500/20 shrink-0">
                <Eye className="w-2.5 h-2.5" />
                Read-only
              </span>
            </div>
          </div>

          <div className="flex items-center gap-1.5 shrink-0">
            <button
              type="button"
              disabled={isSwitchingAccount}
              onClick={() => setSettingsOpen(true, "account")}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg border border-border bg-background hover:bg-muted text-[11px] font-medium text-foreground transition-colors cursor-pointer"
              title="Switch to another user account"
            >
              <ArrowLeftRight className="w-3 h-3" />
              <span className="hidden sm:inline">Switch</span>
            </button>
            <button
              type="button"
              disabled={isSwitchingAccount}
              onClick={() => void exitSwitchedAccount()}
              className="inline-flex items-center gap-1 h-7 px-2.5 rounded-lg bg-foreground text-background hover:opacity-90 text-[11px] font-medium transition-opacity cursor-pointer disabled:opacity-50"
              title="Exit read-only view and return to your account"
            >
              <X className="w-3 h-3" />
              <span>Exit</span>
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="w-full z-20 pointer-events-none px-2 pb-2">
      <div className={`relative flex flex-col w-full rounded-[20px] bg-background border ${isRecording ? 'border-red-500/50 shadow-red-500/10' : 'border-border/50'} shadow-md focus-within:shadow-lg focus-within:border-border pointer-events-auto p-2 transition-all`}>
        
        {/* Selected Layers & Files Chips */}
        {(selectedLayersForChat.length > 0 || selectedFilesForChat.length > 0) && (
          <div className="flex flex-wrap gap-1.5 px-2 pb-1.5">
            {selectedLayersForChat.map((layer: any, i: number) => {
              const name = layer?.features?.[0]?.properties?.name || layer?.features?.[0]?.properties?.title || `Layer ${i + 1}`;
              return (
                <span
                  key={`layer-${i}`}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-green-500/10 text-green-700 dark:text-green-400 border border-green-500/30 rounded-full"
                >
                  <Layers className="w-3 h-3" />
                  {name}
                  <button
                    type="button"
                    onClick={() => addSelectedLayer(layer)}
                    className="hover:text-red-500 transition-colors ml-0.5"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              );
            })}

            {selectedFilesForChat.map((path: string, i: number) => {
              const fileName = path.split('/').pop() || path;
              return (
                <span
                  key={`file-${i}`}
                  className="inline-flex items-center gap-1 px-2 py-0.5 text-[11px] font-medium bg-blue-500/10 text-blue-700 dark:text-blue-400 border border-blue-500/30 rounded-full"
                  title={path}
                >
                  <FileCode className="w-3 h-3" />
                  {fileName}
                  <button
                    type="button"
                    onClick={() => removeSelectedFile(path)}
                    className="hover:text-red-500 transition-colors ml-0.5"
                  >
                    <X className="w-3 h-3" />
                  </button>
                </span>
              );
            })}
          </div>
        )}

        {/* Input */}
        <Textarea
          ref={textareaRef}
          value={value}
          onChange={handleInput}
          onKeyDown={handleKeyDown}
          placeholder={isRecording ? "Listening..." : "Message Mapsense..."}
          className="w-full min-h-[40px] max-h-[150px] border-0 focus-visible:ring-0 shadow-none resize-none py-1.5 px-2 text-[13px] bg-transparent !ring-0 !outline-none break-all [overflow-wrap:anywhere] min-w-0"
          rows={1}
          disabled={isLoading}
          style={{ overflowY: value.split("\n").length > 4 ? "auto" : "hidden" }}
        />

        {/* Bottom Actions Row */}
        <div className="flex items-center justify-between w-full mt-1">
          {/* Left side actions */}
          <div className="flex items-center gap-1">
            <div className="relative" ref={plusMenuRef}>
              <button
                type="button"
                title="Attach"
                onClick={() => setShowPlusMenu(!showPlusMenu)}
                className="p-1.5 text-muted-foreground hover:text-foreground hover:bg-muted/50 rounded-full transition-colors shrink-0"
              >
                <Plus className="w-4 h-4" />
              </button>

              <AnimatePresence>
                {showPlusMenu && (
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 10 }}
                    transition={{ duration: 0.15 }}
                    className="absolute bottom-full left-0 mb-2 w-44 bg-background border border-border shadow-xl rounded-xl p-1 z-50 flex flex-col gap-0.5"
                  >
                    <Tooltip>
                      <TooltipTrigger
                        render={<div className="w-full cursor-not-allowed" />}
                      >
                        <button
                          type="button"
                          disabled
                          aria-disabled="true"
                          className="flex items-center gap-2 w-full text-left px-3 py-2 text-xs rounded-lg text-muted-foreground opacity-50 pointer-events-none"
                        >
                          <Layers className="w-3.5 h-3.5" />
                          Select Layer
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="right" className="text-[11px] font-medium">
                        Upcoming feature, not ready yet
                      </TooltipContent>
                    </Tooltip>

                    <button
                      type="button"
                      onClick={handleAddLocalFile}
                      className="flex items-center gap-2 w-full text-left px-3 py-2 text-xs rounded-lg hover:bg-muted/50 text-foreground transition-colors"
                    >
                      <FileCode className="w-3.5 h-3.5" />
                      Add Local File
                    </button>
                  </motion.div>
                )}
              </AnimatePresence>
            </div>

            <input
              ref={fileInputRef}
              type="file"
              multiple
              accept=".csv,.parquet,.geojson,.json,.kml,.topojson,.shp,.zip,.db,.sqlite"
              className="hidden"
              onChange={handleBrowserFileSelect}
            />

            <ModelSelector />
          </div>

          {/* Right side actions */}
          <div className="flex items-center gap-1">
            <button
              type="button"
              onClick={toggleRecording}
              title={isRecording ? "Stop recording" : "Voice input"}
              className={`p-1.5 rounded-full transition-colors shrink-0 flex items-center justify-center ${
                isRecording 
                  ? "bg-red-500/10 text-red-500 hover:bg-red-500/20 animate-pulse" 
                  : "text-muted-foreground hover:text-foreground hover:bg-muted/50"
              }`}
            >
              <Mic className="w-4 h-4" />
            </button>

            <button
              onClick={handleSubmit}
              disabled={!canSubmit}
              type="button"
              className={`p-1.5 rounded-full transition-colors shrink-0 flex items-center justify-center h-8 w-8 ${
                canSubmit 
                  ? "bg-primary text-primary-foreground hover:bg-primary/90" 
                  : "bg-muted text-muted-foreground"
              }`}
            >
              {isLoading ? (
                <Spinner className="w-4 h-4" />
              ) : (
                <ArrowUp className="w-4 h-4" />
              )}
            </button>
          </div>
        </div>
      </div>

      <div className="text-center mt-1 text-[10px] text-muted-foreground/70 pointer-events-auto">
        Mapsense AI can make mistakes. Verify important geospatial data.
      </div>
    </div>
  );
};
