"use client";

import React, { useCallback, useEffect, useState } from "react";
import { createPortal } from "react-dom";
import { motion, AnimatePresence } from "framer-motion";
import {
  ArrowLeft,
  ArrowRight,
  Check,
  CheckCircle2,
  ExternalLink,
  KeyRound,
  X,
} from "lucide-react";
import {
  PROVIDER_API_KEY_URLS,
  useModelSettingsStore,
  type ModelProvider,
} from "@/stores/useModelSettingsStore";

interface RectBox {
  top: number;
  left: number;
  width: number;
  height: number;
}

interface TourStepConfig {
  id: string;
  selector: string;
  title: string;
  padding: number;
}

const TOUR_STEPS: TourStepConfig[] = [
  {
    id: "open-portal",
    selector: '[data-tour="api-key-get-link"]',
    title: "Open Provider Key Portal",
    padding: 6,
  },
  {
    id: "create-key",
    selector: '[data-tour="api-key-provider-card"]',
    title: "Generate & Copy Your Key",
    padding: 8,
  },
  {
    id: "paste-key",
    selector: '[data-tour="api-key-input"]',
    title: "Paste & Save Key",
    padding: 6,
  },
];

function getProviderDisplayName(provider: ModelProvider): string {
  if (provider === "google") return "Google AI Studio";
  if (provider === "openai") return "OpenAI";
  if (provider === "anthropic") return "Anthropic";
  return provider.charAt(0).toUpperCase() + provider.slice(1);
}

interface ApiKeyGuideTourProps {
  open: boolean;
  provider: ModelProvider;
  stepIndex: number;
  onStepChange: (nextStep: number) => void;
  onSkip: () => void;
  onFinishWithKey: () => void;
}

export function ApiKeyGuideTour({
  open,
  provider,
  stepIndex,
  onStepChange,
  onSkip,
  onFinishWithKey,
}: ApiKeyGuideTourProps) {
  const { apiKeys } = useModelSettingsStore();
  const currentKey = (apiKeys[provider] ?? "").trim();
  const hasApiKey = currentKey.length > 0;
  const providerName = getProviderDisplayName(provider);
  const providerDocUrl = PROVIDER_API_KEY_URLS[provider];

  const [ready, setReady] = useState(false);
  const [targetRect, setTargetRect] = useState<RectBox | null>(null);
  const [viewport, setViewport] = useState({ width: 1200, height: 800 });

  const clampedStep = Math.max(0, Math.min(stepIndex, TOUR_STEPS.length - 1));
  const step = TOUR_STEPS[clampedStep];

  const measureTarget = useCallback(() => {
    if (typeof window === "undefined") return;
    setViewport({ width: window.innerWidth, height: window.innerHeight });

    const el = document.querySelector(step.selector) as HTMLElement | null;
    if (!el) {
      setTargetRect(null);
      return;
    }

    const r = el.getBoundingClientRect();
    if (r.width === 0 && r.height === 0) {
      setTargetRect(null);
      return;
    }

    const pad = step.padding;
    const top = Math.max(4, r.top - pad);
    const left = Math.max(4, r.left - pad);
    const bottom = Math.min(window.innerHeight - 4, r.bottom + pad);
    const right = Math.min(window.innerWidth - 4, r.right + pad);

    setTargetRect({
      top,
      left,
      width: Math.max(0, right - left),
      height: Math.max(0, bottom - top),
    });
  }, [step.padding, step.selector]);

  // Wait briefly for modal & tab Framer Motion entrance transitions to finish before measuring
  useEffect(() => {
    if (!open) {
      const resetId = window.setTimeout(() => {
        setReady(false);
        setTargetRect(null);
      }, 0);
      return () => window.clearTimeout(resetId);
    }

    const timer = window.setTimeout(() => {
      setReady(true);
    }, 240);

    return () => window.clearTimeout(timer);
  }, [open]);

  // Scroll target into view and track position across scroll / resize / step transitions
  useEffect(() => {
    if (!open || !ready) return;

    const el = document.querySelector(step.selector) as HTMLElement | null;
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      if (step.id === "paste-key") {
        const inputEl = el.querySelector("input") || (el.tagName === "INPUT" ? (el as HTMLInputElement) : null);
        if (inputEl) {
          window.setTimeout(() => inputEl.focus(), 140);
        }
      }
    }

    const rafId = window.requestAnimationFrame(measureTarget);
    const settleTimer = window.setTimeout(measureTarget, 180);

    const handleReposition = () => measureTarget();
    window.addEventListener("resize", handleReposition);
    window.addEventListener("scroll", handleReposition, true);

    return () => {
      window.cancelAnimationFrame(rafId);
      window.clearTimeout(settleTimer);
      window.removeEventListener("resize", handleReposition);
      window.removeEventListener("scroll", handleReposition, true);
    };
  }, [open, ready, step.id, step.selector, measureTarget]);

  // Escape closes tour cleanly
  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.stopPropagation();
        onSkip();
      }
    };
    window.addEventListener("keydown", onKeyDown, true);
    return () => window.removeEventListener("keydown", onKeyDown, true);
  }, [open, onSkip]);

  if (!open || !ready || !targetRect || typeof document === "undefined") {
    return null;
  }

  const cardWidth = Math.min(340, viewport.width - 24);
  const estimatedCardHeight = 205;
  const targetRight = targetRect.left + targetRect.width;
  const targetBottom = targetRect.top + targetRect.height;

  const canPlaceBelow = viewport.height - targetBottom >= estimatedCardHeight + 16;
  const placeAbove = !canPlaceBelow && targetRect.top >= estimatedCardHeight + 16;

  const cardTop = placeAbove
    ? Math.max(12, targetRect.top - estimatedCardHeight - 12)
    : canPlaceBelow
      ? Math.min(viewport.height - estimatedCardHeight - 12, targetBottom + 12)
      : Math.max(12, Math.min(viewport.height - estimatedCardHeight - 12, targetBottom + 10));

  const preferredLeft =
    step.id === "open-portal"
      ? targetRight - cardWidth
      : targetRect.left + targetRect.width / 2 - cardWidth / 2;

  const cardLeft = Math.max(
    12,
    Math.min(preferredLeft, viewport.width - cardWidth - 12),
  );

  const arrowLeft = Math.max(
    18,
    Math.min(
      targetRect.left + targetRect.width / 2 - cardLeft - 6,
      cardWidth - 26,
    ),
  );

  return createPortal(
    <AnimatePresence>
      <div className="fixed inset-0 z-[240] pointer-events-none">
        {/* Four cutout edge strips keep the highlighted element interactive while dimming surroundings */}
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onSkip}
          style={{ top: 0, left: 0, right: 0, height: targetRect.top }}
          className="fixed bg-zinc-950/55 backdrop-blur-[1px] pointer-events-auto"
        />
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onSkip}
          style={{
            top: targetRect.top,
            left: 0,
            width: targetRect.left,
            height: targetRect.height,
          }}
          className="fixed bg-zinc-950/55 backdrop-blur-[1px] pointer-events-auto"
        />
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onSkip}
          style={{
            top: targetRect.top,
            left: targetRight,
            right: 0,
            height: targetRect.height,
          }}
          className="fixed bg-zinc-950/55 backdrop-blur-[1px] pointer-events-auto"
        />
        <motion.div
          initial={{ opacity: 0 }}
          animate={{ opacity: 1 }}
          exit={{ opacity: 0 }}
          transition={{ duration: 0.18 }}
          onClick={onSkip}
          style={{
            top: targetBottom,
            left: 0,
            right: 0,
            bottom: 0,
          }}
          className="fixed bg-zinc-950/55 backdrop-blur-[1px] pointer-events-auto"
        />

        {/* Animated Intro.js-style Highlight Spotlight Frame */}
        <motion.div
          initial={false}
          animate={{
            top: targetRect.top,
            left: targetRect.left,
            width: targetRect.width,
            height: targetRect.height,
          }}
          transition={{ type: "spring", stiffness: 360, damping: 32 }}
          className="fixed rounded-xl pointer-events-none ring-2 ring-blue-500 dark:ring-blue-400 shadow-[0_0_0_4px_rgba(59,130,246,0.22),0_0_24px_rgba(59,130,246,0.35)]"
        >
          <span className="absolute inset-0 rounded-xl ring-2 ring-blue-400/60 animate-ping [animation-duration:2s]" />
        </motion.div>

        {/* Animated Instruction Callout Card */}
        <motion.div
          key={step.id}
          initial={{ opacity: 0, y: placeAbove ? -6 : 6, scale: 0.97 }}
          animate={{ opacity: 1, y: 0, scale: 1 }}
          exit={{ opacity: 0, scale: 0.97 }}
          transition={{ duration: 0.2, ease: [0.22, 1, 0.36, 1] }}
          style={{ top: cardTop, left: cardLeft, width: cardWidth }}
          className="fixed pointer-events-auto rounded-xl border border-zinc-200 dark:border-zinc-700/80 bg-white dark:bg-zinc-900 shadow-2xl p-4 text-zinc-900 dark:text-zinc-100"
          onClick={(e) => e.stopPropagation()}
        >
          {/* Directional Pointer Arrow */}
          <div
            style={{ left: arrowLeft }}
            className={`absolute w-3 h-3 rotate-45 bg-white dark:bg-zinc-900 border-zinc-200 dark:border-zinc-700/80 ${
              placeAbove
                ? "-bottom-[7px] border-r border-b"
                : "-top-[7px] border-l border-t"
            }`}
          />

          {/* Top Bar */}
          <div className="flex items-center justify-between gap-2 mb-2">
            <div className="flex items-center gap-1.5">
              <span className="inline-flex items-center justify-center w-5 h-5 rounded-md bg-blue-500/10 text-blue-600 dark:text-blue-400">
                <KeyRound className="w-3 h-3" />
              </span>
              <span className="text-[11px] font-semibold text-blue-600 dark:text-blue-400 uppercase tracking-wide">
                Step {clampedStep + 1} of {TOUR_STEPS.length}
              </span>
            </div>
            <button
              type="button"
              onClick={onSkip}
              className="p-1 rounded-md text-zinc-400 hover:text-zinc-600 dark:hover:text-zinc-200 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
              title="Close guide"
            >
              <X className="w-3.5 h-3.5" />
            </button>
          </div>

          {/* Step Content */}
          <h4 className="text-sm font-semibold text-zinc-900 dark:text-zinc-100 mb-1.5">
            {step.title}
          </h4>

          {step.id === "open-portal" && (
            <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
              Click <span className="font-semibold text-blue-600 dark:text-blue-400">Get API Key</span> above to open {providerName} in a new tab.
            </p>
          )}

          {step.id === "create-key" && (
            <div className="space-y-2">
              <ol className="text-xs text-zinc-600 dark:text-zinc-300 space-y-1 list-decimal list-inside leading-relaxed">
                <li>Sign in with your Google account.</li>
                <li>
                  Click <span className="font-semibold text-zinc-900 dark:text-zinc-100">Create API key</span> and select a project.
                </li>
                <li>
                  Click <span className="font-semibold text-zinc-900 dark:text-zinc-100">Copy</span> to copy your new key.
                </li>
              </ol>
              {providerDocUrl && (
                <a
                  href={providerDocUrl}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex items-center gap-1 text-[11px] font-medium text-blue-600 dark:text-blue-400 hover:underline"
                >
                  Open {providerName} <ExternalLink className="w-3 h-3" />
                </a>
              )}
            </div>
          )}

          {step.id === "paste-key" && (
            <div className="space-y-2">
              <p className="text-xs text-zinc-600 dark:text-zinc-300 leading-relaxed">
                Paste your copied key into the highlighted field above. It saves automatically in your browser.
              </p>
              {hasApiKey && (
                <div className="inline-flex items-center gap-1.5 px-2 py-1 rounded-md bg-emerald-500/10 text-emerald-600 dark:text-emerald-400 text-[11px] font-medium">
                  <CheckCircle2 className="w-3.5 h-3.5" />
                  API key saved — ready to chat!
                </div>
              )}
            </div>
          )}

          {/* Progress & Navigation Footer */}
          <div className="flex items-center justify-between gap-2 mt-4 pt-3 border-t border-zinc-100 dark:border-zinc-800">
            <div className="flex items-center gap-1.5">
              {TOUR_STEPS.map((s, idx) => (
                <button
                  key={s.id}
                  type="button"
                  onClick={() => onStepChange(idx)}
                  aria-label={`Go to step ${idx + 1}`}
                  className={`h-1.5 rounded-full transition-all cursor-pointer ${
                    idx === clampedStep
                      ? "w-4 bg-blue-500"
                      : "w-1.5 bg-zinc-300 dark:bg-zinc-700 hover:bg-zinc-400"
                  }`}
                />
              ))}
            </div>

            <div className="flex items-center gap-1.5">
              {clampedStep > 0 ? (
                <button
                  type="button"
                  onClick={() => onStepChange(clampedStep - 1)}
                  className="inline-flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-medium text-zinc-600 dark:text-zinc-300 hover:bg-zinc-100 dark:hover:bg-zinc-800 transition-colors cursor-pointer"
                >
                  <ArrowLeft className="w-3 h-3" />
                  Back
                </button>
              ) : (
                <button
                  type="button"
                  onClick={onSkip}
                  className="px-2 py-1 rounded-md text-[11px] font-medium text-zinc-500 hover:text-zinc-700 dark:text-zinc-400 dark:hover:text-zinc-200 transition-colors cursor-pointer"
                >
                  Skip
                </button>
              )}

              {clampedStep < TOUR_STEPS.length - 1 ? (
                <button
                  type="button"
                  onClick={() => onStepChange(clampedStep + 1)}
                  className="inline-flex items-center gap-1 px-2.5 py-1 rounded-md bg-blue-600 hover:bg-blue-700 text-white text-[11px] font-medium transition-colors cursor-pointer"
                >
                  Next
                  <ArrowRight className="w-3 h-3" />
                </button>
              ) : (
                <button
                  type="button"
                  onClick={hasApiKey ? onFinishWithKey : onSkip}
                  className={`inline-flex items-center gap-1 px-2.5 py-1 rounded-md text-white text-[11px] font-medium transition-colors cursor-pointer ${
                    hasApiKey
                      ? "bg-emerald-600 hover:bg-emerald-700"
                      : "bg-zinc-900 hover:bg-zinc-800 dark:bg-zinc-100 dark:text-zinc-900 dark:hover:bg-zinc-200"
                  }`}
                >
                  <Check className="w-3 h-3" />
                  {hasApiKey ? "Done" : "Close"}
                </button>
              )}
            </div>
          </div>
        </motion.div>
      </div>
    </AnimatePresence>,
    document.body,
  );
}
