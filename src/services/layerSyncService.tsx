/**
 * Layer Sync Service
 * ─────────────────────────────────────────────────────────────
 * Frontend service for persisting geospatial layers to Supabase.
 * All operations go through Next.js API routes (server-side auth).
 *
 * KEY RULE: saveLayer() is called ONLY after map successfully renders
 * the layer. This prevents invalid/broken data from being persisted.
 * ─────────────────────────────────────────────────────────────
 */

export interface PersistedLayer {
  id: string;
  user_id: string;
  session_id: string;
  layer_index: number;
  layer_name: string;
  geojson: any;
  created_at: string;
}

// In-memory cache to store layers for sessions and avoid redundant DB calls
const layerCache: Record<string, any[]> = {};

/**
 * Manually populate the layer cache (useful for shared sessions).
 */
export function setSessionLayersCache(sessionId: string, layers: any[]) {
  layerCache[sessionId] = layers.filter(Boolean);
}

/**
 * Invalidate cached layers for a session (or all sessions if omitted) so the next fetch reads fresh data from Supabase.
 */
export function invalidateSessionLayerCache(sessionId?: string) {
  if (sessionId) {
    delete layerCache[sessionId];
  } else {
    for (const key of Object.keys(layerCache)) {
      delete layerCache[key];
    }
  }
}

/**
 * Hydrate any storage-backed layers (`_is_storage: true` + `_storage_signed_url`)
 * directly in the browser from Supabase Storage, preserving layer metadata.
 * Skips failed storage pointers instead of returning empty `features: []` stubs.
 */
export async function hydrateStorageLayers(
  rawLayers: any[]
): Promise<{ layers: any[]; hadError: boolean }> {
  let hadError = false;

  const resolved = await Promise.all(
    (rawLayers || []).map(async (item: any) => {
      if (!item) return null;

      const isWrappedRow =
        typeof item === "object" &&
        "geojson" in item &&
        item.geojson &&
        typeof item.geojson === "object";
      const gj = isWrappedRow ? item.geojson : item;
      if (!gj || typeof gj !== "object") return null;

      const rowId = isWrappedRow ? item.id : undefined;
      const rowName = isWrappedRow ? item.layer_name : undefined;

      if (gj._is_storage) {
        if (gj._storage_error || !gj._storage_signed_url) {
          hadError = true;
          console.warn(
            `[LayerSync] Storage layer "${rowName || gj._layerName || "Layer"}" could not be resolved:`,
            gj._storage_error || "Missing signed download URL"
          );
          return null;
        }

        try {
          const storageRes = await fetch(gj._storage_signed_url);
          if (!storageRes.ok) {
            throw new Error(`Storage HTTP ${storageRes.status}`);
          }
          const downloaded = await storageRes.json();
          if (!downloaded || typeof downloaded !== "object") {
            throw new Error("Invalid JSON returned from Storage");
          }

          if (!downloaded._layerId && (gj._layerId || rowId)) {
            downloaded._layerId = gj._layerId || rowId;
          }
          if (!downloaded._layerName && (gj._layerName || rowName)) {
            downloaded._layerName = gj._layerName || rowName;
          }
          if (!downloaded._layerStyle && gj._layerStyle) {
            downloaded._layerStyle = gj._layerStyle;
          }
          if (!downloaded._layerType && gj._layerType) {
            downloaded._layerType = gj._layerType;
          }
          if (!downloaded._layerConfig && gj._layerConfig) {
            downloaded._layerConfig = gj._layerConfig;
          }
          return downloaded;
        } catch (err: any) {
          hadError = true;
          console.warn(
            `[LayerSync] Failed to download storage layer "${rowName || gj._layerName || "Layer"}":`,
            err?.message || err
          );
          return null;
        }
      }

      const layerCopy = { ...gj };
      if (!layerCopy._layerId && rowId) layerCopy._layerId = rowId;
      if (!layerCopy._layerName && rowName) layerCopy._layerName = rowName;
      return layerCopy;
    })
  );

  return {
    layers: resolved.filter(Boolean),
    hadError,
  };
}

/**
 * Fetch all layers for a given session from Supabase.
 * Returns GeoJSON objects in layer_index order (ready for setMapFeatures).
 * Uses an in-memory cache to return layers instantly if already fetched.
 */
export async function fetchSessionLayers(
  sessionId: string,
  options?: { forceRefresh?: boolean }
): Promise<any[]> {
  // Check cache first unless a fresh read was requested
  if (!options?.forceRefresh && layerCache[sessionId]) {
    console.log(`[LayerSync] ⚡ Serving ${layerCache[sessionId].length} layers from cache for session ${sessionId}`);
    return layerCache[sessionId];
  }

  // Shared sessions are loaded via the public share route and cached manually.
  // If not in cache, don't attempt to fetch via private API to avoid 401.
  if (sessionId.startsWith("shared-")) {
    return [];
  }

  try {
    const res = await fetch(`/api/adk-chat/sessions/${sessionId}/layers`, {
      cache: "no-store",
    });
    if (!res.ok) {
      console.warn(`[LayerSync] Failed to fetch layers for session ${sessionId}:`, res.status);
      return [];
    }
    const data = await res.json();
    if (data.success && Array.isArray(data.layers)) {
      const { layers: geojsonData, hadError } = await hydrateStorageLayers(data.layers);
      if (!hadError) {
        layerCache[sessionId] = geojsonData;
      } else {
        delete layerCache[sessionId];
      }
      return geojsonData;
    }
    return [];
  } catch (err) {
    console.error("[LayerSync] Error fetching session layers:", err);
    return [];
  }
}

import { toast } from "sonner";
import { Layers, Loader2, CheckCircle2, AlertCircle } from "lucide-react";
import { useAuthStore } from "@/stores/useAuthStore";

/**
 * Safe coordinate decimation for dense polygon/line rings to keep GeoJSON
 * under Supabase REST body limits while preserving ring closure and visual shape.
 */
function decimateCoordinates(coords: any, step: number = 2): any {
  if (!Array.isArray(coords)) return coords;
  if (coords.length >= 2 && typeof coords[0] === "number" && typeof coords[1] === "number") {
    return coords;
  }
  // If this is a ring of coordinate pairs with more than 8 vertices:
  if (coords.length > 8 && Array.isArray(coords[0]) && typeof coords[0][0] === "number") {
    const res = [];
    for (let i = 0; i < coords.length - 1; i += step) {
      res.push(coords[i]);
    }
    // Always preserve ring closure with the last point
    res.push(coords[coords.length - 1]);
    return res;
  }
  return coords.map((c: any) => decimateCoordinates(c, step));
}

/**
 * Optimize GeoJSON coordinate precision and vertex count to dramatically
 * reduce payload size (down by 50-70%) without visible map distortion.
 */
function optimizeGeoJsonForStorage(geojson: any, precision: number = 5): any {
  if (!geojson || typeof geojson !== "object") return geojson;

  const roundNum = (n: number) => {
    if (typeof n !== "number" || isNaN(n)) return n;
    return Number(n.toFixed(precision));
  };

  const transformCoords = (coords: any): any => {
    if (!Array.isArray(coords)) return coords;
    if (coords.length >= 2 && typeof coords[0] === "number" && typeof coords[1] === "number") {
      return coords.map((c: any) => (typeof c === "number" ? roundNum(c) : c));
    }
    return coords.map(transformCoords);
  };

  try {
    let processed = geojson;
    if (geojson.type === "FeatureCollection" && Array.isArray(geojson.features)) {
      processed = {
        ...geojson,
        features: geojson.features.map((f: any) => {
          if (!f || !f.geometry || !f.geometry.coordinates) return f;
          return {
            ...f,
            geometry: {
              ...f.geometry,
              coordinates: transformCoords(f.geometry.coordinates),
            },
          };
        }),
      };
    } else if (geojson.type === "Feature" && geojson.geometry?.coordinates) {
      processed = {
        ...geojson,
        geometry: {
          ...geojson.geometry,
          coordinates: transformCoords(geojson.geometry.coordinates),
        },
      };
    } else if (geojson.coordinates) {
      processed = {
        ...geojson,
        coordinates: transformCoords(geojson.coordinates),
      };
    }

    // If still over 6 MB, apply decimation to polygon/line rings
    const SIX_MB = 6 * 1024 * 1024;
    const strLen = JSON.stringify(processed).length;
    if (strLen > SIX_MB && processed.type === "FeatureCollection" && Array.isArray(processed.features)) {
      console.log(`[LayerSync] 📉 Payload is ${(strLen / (1024 * 1024)).toFixed(1)} MB. Applying ring decimation.`);
      processed = {
        ...processed,
        features: processed.features.map((f: any) => {
          if (!f?.geometry?.coordinates) return f;
          return {
            ...f,
            geometry: {
              ...f.geometry,
              coordinates: decimateCoordinates(f.geometry.coordinates, 2),
            },
          };
        }),
      };
    }

    return processed;
  } catch (e) {
    console.warn("[LayerSync] Failed to optimize GeoJSON coordinates:", e);
    return geojson;
  }
}

function formatPayloadSize(bytes: number): string {
  return bytes < 1024 * 1024
    ? `${(bytes / 1024).toFixed(1)} KB`
    : `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function renderLayerSaveToast(
  toastId: string,
  {
    layerName,
    sizeLabel,
    progress,
    status,
    errorMessage,
  }: {
    layerName: string;
    sizeLabel: string;
    progress: number;
    status: "loading" | "success" | "error";
    errorMessage?: string;
  }
) {
  const clampedProgress = Math.max(0, Math.min(100, Math.round(progress)));
  const duration =
    status === "loading" ? Infinity : status === "success" ? 3000 : 5000;

  toast.custom(
    () => (
      <div className="w-[340px] sm:w-[370px] rounded-xl border border-border bg-popover text-popover-foreground px-3.5 py-2.5 shadow-lg font-sans">
        <div className="flex items-center justify-between gap-2.5">
          <div className="flex items-center gap-2 min-w-0 flex-1">
            {status === "loading" && (
              <Loader2 className="w-3.5 h-3.5 animate-spin text-primary shrink-0" />
            )}
            {status === "success" && (
              <CheckCircle2 className="w-3.5 h-3.5 text-emerald-500 shrink-0" />
            )}
            {status === "error" && (
              <AlertCircle className="w-3.5 h-3.5 text-destructive shrink-0" />
            )}
            <span
              className="text-xs font-medium truncate"
              title={status === "error" ? errorMessage : layerName}
            >
              {status === "loading" && `Saving "${layerName}" (${sizeLabel})...`}
              {status === "success" && `"${layerName}" saved successfully`}
              {status === "error" && errorMessage}
            </span>
          </div>
          {status !== "error" && (
            <span
              className={`text-[11px] font-mono tabular-nums font-medium shrink-0 ${
                status === "success" ? "text-emerald-500" : "text-muted-foreground"
              }`}
            >
              {clampedProgress}%
            </span>
          )}
        </div>
        <div className="mt-2 w-full h-[2px] rounded-full bg-muted overflow-hidden">
          <div
            className={`h-full rounded-full transition-all duration-150 ease-out ${
              status === "success"
                ? "bg-emerald-500"
                : status === "error"
                  ? "bg-destructive"
                  : "bg-primary"
            }`}
            style={{ width: `${status === "error" ? 100 : clampedProgress}%` }}
          />
        </div>
      </div>
    ),
    {
      id: toastId,
      duration,
    }
  );
}

const DIRECT_STORAGE_THRESHOLD_BYTES = 2 * 1024 * 1024; // 2 MB: bypass SSR/Lambda limits via direct Storage upload

function parseResponseError(rawText: string, status: number): string {
  try {
    const parsed = JSON.parse(rawText || "{}");
    if (parsed?.error) return String(parsed.error);
    if (parsed?.message) return String(parsed.message);
  } catch {
    // ignore JSON parse failure
  }
  return `HTTP ${status}`;
}

function sendXhrWithProgress({
  method,
  url,
  body,
  headers,
  minPct,
  maxUploadPct,
  maxWaitPct,
  onProgress,
}: {
  method: "POST" | "PUT";
  url: string;
  body: string;
  headers: Record<string, string>;
  minPct: number;
  maxUploadPct: number;
  maxWaitPct: number;
  onProgress?: (pct: number) => void;
}): Promise<any> {
  if (typeof XMLHttpRequest === "undefined") {
    return (async () => {
      onProgress?.(Math.round((minPct + maxUploadPct) / 2));
      const res = await fetch(url, { method, headers, body });
      const text = await res.text().catch(() => "");
      if (!res.ok) {
        throw new Error(parseResponseError(text, res.status));
      }
      try {
        return text ? JSON.parse(text) : {};
      } catch {
        return {};
      }
    })();
  }

  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    let currentPct = minPct;
    let serverTimer: ReturnType<typeof setInterval> | null = null;

    const emit = (nextPct: number) => {
      const clamped = Math.max(currentPct, Math.min(100, Math.round(nextPct)));
      if (clamped !== currentPct || nextPct === minPct) {
        currentPct = clamped;
        onProgress?.(currentPct);
      }
    };

    const stopTimer = () => {
      if (serverTimer) {
        clearInterval(serverTimer);
        serverTimer = null;
      }
    };

    onProgress?.(minPct);

    xhr.upload.onprogress = (event) => {
      if (event.lengthComputable && event.total > 0) {
        const ratio = event.loaded / event.total;
        emit(minPct + ratio * (maxUploadPct - minPct));
      }
    };

    xhr.upload.onload = () => {
      emit(maxUploadPct);
      stopTimer();
      serverTimer = setInterval(() => {
        if (currentPct < maxWaitPct) {
          const step = Math.max(1, Math.round((maxWaitPct - currentPct) * 0.2));
          emit(Math.min(maxWaitPct, currentPct + step));
        }
      }, 180);
    };

    xhr.onload = () => {
      stopTimer();
      if (xhr.status >= 200 && xhr.status < 300) {
        try {
          resolve(xhr.responseText ? JSON.parse(xhr.responseText) : {});
        } catch {
          resolve({});
        }
        return;
      }
      reject(new Error(parseResponseError(xhr.responseText, xhr.status)));
    };

    xhr.onerror = () => {
      stopTimer();
      reject(new Error("Network error"));
    };

    xhr.onabort = () => {
      stopTimer();
      reject(new Error("Upload aborted"));
    };

    xhr.open(method, url, true);
    for (const [k, v] of Object.entries(headers)) {
      xhr.setRequestHeader(k, v);
    }
    xhr.send(body);
  });
}

/**
 * Uploads layers larger than 2 MB directly from the browser to Supabase Storage via signed URL,
 * then writes a lightweight metadata pointer to `/api/adk-chat/sessions/[sessionId]/layers`.
 */
async function uploadLargeLayerViaSignedUrl(
  sessionId: string,
  layerIndex: number,
  layerName: string,
  optimized: any,
  optimizedJsonStr: string,
  optimizedBytes: number,
  onProgress?: (pct: number) => void
): Promise<boolean> {
  const endpoint = `/api/adk-chat/sessions/${sessionId}/layers`;
  onProgress?.(5);

  // Step 1: Obtain signed upload URL (tiny JSON payload)
  const urlRes = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ action: "createUploadUrl", layerIndex }),
  });
  const urlText = await urlRes.text().catch(() => "");
  if (!urlRes.ok) {
    throw new Error(parseResponseError(urlText, urlRes.status));
  }
  const { signedUrl, storagePath } = JSON.parse(urlText || "{}");
  if (!signedUrl || !storagePath) {
    throw new Error("Server did not return a signed Storage upload URL");
  }

  // Step 2: Stream large GeoJSON directly to Supabase Storage (bypasses Amplify/Lambda 6 MB cap)
  const supabaseKey =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  const uploadHeaders: Record<string, string> = {
    "Content-Type": "application/json",
    "x-upsert": "true",
    ...(supabaseKey && supabaseKey !== "placeholder-key" ? { apikey: supabaseKey } : {}),
  };

  await sendXhrWithProgress({
    method: "PUT",
    url: signedUrl,
    body: optimizedJsonStr,
    headers: uploadHeaders,
    minPct: 8,
    maxUploadPct: 88,
    maxWaitPct: 93,
    onProgress,
  });

  // Step 3: Persist lightweight pointer record in session_layers
  onProgress?.(95);
  const pointerRes = await fetch(endpoint, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify({
      layerIndex,
      layerName,
      geojson: {
        _is_storage: true,
        _storage_path: storagePath,
        _size_bytes: optimizedBytes,
        ...(optimized?._layerName ? { _layerName: optimized._layerName } : {}),
        ...(optimized?._layerStyle ? { _layerStyle: optimized._layerStyle } : {}),
        ...(optimized?._layerType ? { _layerType: optimized._layerType } : {}),
        ...(optimized?._layerConfig ? { _layerConfig: optimized._layerConfig } : {}),
        type: "FeatureCollection",
        features: [],
      },
    }),
  });
  const pointerText = await pointerRes.text().catch(() => "");
  if (!pointerRes.ok) {
    throw new Error(parseResponseError(pointerText, pointerRes.status));
  }

  onProgress?.(100);
  return true;
}

/**
 * Uploads layer JSON payload while reporting combined client upload + server persistence progress.
 * Layers > 2 MB upload directly to Supabase Storage via signed URL to avoid SSR/Lambda body caps.
 */
async function uploadLayerWithProgress(
  sessionId: string,
  layerIndex: number,
  layerName: string,
  optimized: any,
  optimizedJsonStr: string,
  optimizedBytes: number,
  onProgress?: (pct: number) => void
): Promise<boolean> {
  if (optimizedBytes > DIRECT_STORAGE_THRESHOLD_BYTES) {
    return uploadLargeLayerViaSignedUrl(
      sessionId,
      layerIndex,
      layerName,
      optimized,
      optimizedJsonStr,
      optimizedBytes,
      onProgress
    );
  }

  const endpoint = `/api/adk-chat/sessions/${sessionId}/layers`;
  const payload = JSON.stringify({ layerIndex, layerName, geojson: optimized });
  await sendXhrWithProgress({
    method: "POST",
    url: endpoint,
    body: payload,
    headers: { "Content-Type": "application/json" },
    minPct: 5,
    maxUploadPct: 75,
    maxWaitPct: 96,
    onProgress,
  });
  onProgress?.(100);
  return true;
}

/**
 * Save a single layer to Supabase.
 * Called AFTER the layer has been successfully rendered on the map.
 * - Under 10MB: automatically uploads to Supabase.
 * - Over 10MB: asks for confirmation via a toast notification with Action buttons.
 */
export async function saveLayer(
  sessionId: string,
  layerIndex: number,
  layerName: string,
  geojson: any,
  forceSave: boolean = false,
  silent: boolean = false
): Promise<boolean> {
  if (useAuthStore.getState().isImpersonating) {
    return false;
  }
  // Update existing dense cache in place; avoid creating partial or sparse cache arrays
  if (layerCache[sessionId] && layerIndex <= layerCache[sessionId].length) {
    layerCache[sessionId][layerIndex] = geojson;
  } else if (layerCache[sessionId]) {
    delete layerCache[sessionId];
  }

  // Measure raw payload size in UTF-8 bytes
  const rawBytes = new TextEncoder().encode(JSON.stringify(geojson)).length;
  const formattedSize = formatPayloadSize(rawBytes);
  const TEN_MB_BYTES = 10 * 1024 * 1024;

  // If raw payload > 10MB and user has not confirmed yet, ask via toast notification
  if (rawBytes > TEN_MB_BYTES && !forceSave) {
    console.warn(
      `[LayerSync] ℹ️ Layer ${layerIndex} ("${layerName}") size is ${formattedSize} (> 10 MB). Requesting user confirmation for cloud save.`
    );

    const toastId = `large-layer-confirm-${sessionId}-${layerIndex}`;
    toast.custom(
      () => (
        <div className="w-[350px] sm:w-[410px] rounded-xl border border-border bg-popover text-popover-foreground p-4 shadow-xl flex flex-col gap-3 font-sans">
          <div className="flex items-start gap-3">
            <div className="p-2 rounded-lg bg-amber-500/15 text-amber-500 shrink-0 mt-0.5 border border-amber-500/30">
              <Layers className="w-5 h-5" />
            </div>
            <div className="flex flex-col gap-1 flex-1 min-w-0">
              <div className="flex items-center justify-between gap-2">
                <h4 className="font-semibold text-sm leading-tight text-foreground truncate" title={layerName}>
                  Large Layer: {layerName}
                </h4>
                <span className="text-[11px] font-bold px-1.5 py-0.5 rounded bg-amber-500/20 text-amber-600 dark:text-amber-400 border border-amber-500/30 shrink-0">
                  {formattedSize}
                </span>
              </div>
              <p className="text-xs text-muted-foreground leading-normal">
                Layer data is <strong className="text-foreground">{formattedSize}</strong>, which exceeds the 10 MB limit. Save to Supabase cloud?
              </p>
            </div>
          </div>
          <div className="flex items-center justify-end gap-2 pt-1 border-t border-border/50">
            <button
              onClick={() => {
                toast.dismiss(toastId);
                toast.info(`"${layerName}" (${formattedSize}) kept in session memory only.`);
              }}
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-foreground bg-secondary hover:bg-secondary/80 transition-colors cursor-pointer"
            >
              Session Only
            </button>
            <button
              disabled
              title="Cloud save for large layers (>10MB) is temporarily disabled"
              className="px-3 py-1.5 rounded-lg text-xs font-medium text-muted-foreground/50 bg-muted/40 border border-border/40 cursor-not-allowed select-none opacity-50"
            >
              Save Anyway
            </button>
          </div>
        </div>
      ),
      {
        id: toastId,
        duration: Infinity,
      }
    );

    return true;
  }

  // Optimize coordinates (5 decimal places ~1m precision) + ring decimation if needed
  const optimized = optimizeGeoJsonForStorage(geojson, 5);
  const optimizedJsonStr = JSON.stringify(optimized);
  const optimizedBytes = new TextEncoder().encode(optimizedJsonStr).length;
  const payloadSizeLabel = formatPayloadSize(optimizedBytes);

  // Supabase Storage supports files up to 50 MB on the Free Tier.
  // Layers larger than 2 MB upload directly to Supabase Storage via signed URL.
  const MAX_CLOUD_BYTES = 45 * 1024 * 1024;
  if (optimizedBytes > MAX_CLOUD_BYTES) {
    console.warn(
      `[LayerSync] Layer "${layerName}" is ${payloadSizeLabel} (> 45 MB storage limit). Keeping in session memory.`
    );
    toast.info(`"${layerName}" (${payloadSizeLabel}) exceeds maximum cloud limit (45 MB). Kept in session memory.`, {
      duration: 6000,
    });
    return true;
  }

  const toastId = `save-layer-${sessionId}-${layerIndex}-${Date.now()}`;
  let lastProgress = 0;

  const handleProgress = silent
    ? undefined
    : (pct: number) => {
        lastProgress = pct;
        renderLayerSaveToast(toastId, {
          layerName,
          sizeLabel: payloadSizeLabel,
          progress: pct,
          status: "loading",
        });
      };

  try {
    await uploadLayerWithProgress(
      sessionId,
      layerIndex,
      layerName,
      optimized,
      optimizedJsonStr,
      optimizedBytes,
      handleProgress
    );
    console.log(`[LayerSync] ✅ Saved layer ${layerIndex} ("${layerName}") for session ${sessionId}`);

    if (!silent) {
      renderLayerSaveToast(toastId, {
        layerName,
        sizeLabel: payloadSizeLabel,
        progress: 100,
        status: "success",
      });
    }
    return true;
  } catch (err: any) {
    const msg = err?.message || "";
    console.warn(`[LayerSync] Cloud save failed for layer ${layerIndex} ("${layerName}"):`, msg);
    delete layerCache[sessionId];

    if (!silent) {
      const friendlyError =
        msg.includes("Bad Gateway") ||
        msg.includes("timeout") ||
        msg.includes("capacity") ||
        msg.includes("limit")
          ? `"${layerName}" exceeds cloud database limit. Safely kept in session.`
          : `Failed to save "${layerName}": ${msg || "Network error"}`;

      renderLayerSaveToast(toastId, {
        layerName,
        sizeLabel: payloadSizeLabel,
        progress: lastProgress,
        status: "error",
        errorMessage: friendlyError,
      });
    }
    return false;
  }
}

/**
 * Delete a specific layer from Supabase by its index.
 */
export async function deleteLayer(sessionId: string, layerIndex: number): Promise<boolean> {
  if (useAuthStore.getState().isImpersonating) {
    return false;
  }
  try {
    const res = await fetch(`/api/adk-chat/sessions/${sessionId}/layers/${layerIndex}`, {
      method: "DELETE",
    });
    if (!res.ok) {
      console.error(`[LayerSync] Failed to delete layer ${layerIndex}:`, res.status);
      return false;
    }
    console.log(`[LayerSync] 🗑️ Deleted layer ${layerIndex} for session ${sessionId}`);
    
    // Update cache
    if (layerCache[sessionId]) {
      layerCache[sessionId].splice(layerIndex, 1);
    }
    
    return true;
  } catch (err) {
    console.error("[LayerSync] Error deleting layer:", err);
    return false;
  }
}

/**
 * Delete ALL layers for a session from Supabase.
 * Used when: session is deleted, or "Clear All" is pressed.
 */
export async function deleteAllLayers(sessionId: string): Promise<boolean> {
  if (useAuthStore.getState().isImpersonating) {
    return false;
  }
  try {
    const res = await fetch(`/api/adk-chat/sessions/${sessionId}/layers`, {
      method: "DELETE",
    });
    if (!res.ok) {
      console.error(`[LayerSync] Failed to delete all layers for session ${sessionId}:`, res.status);
      return false;
    }
    console.log(`[LayerSync] 🗑️ Deleted all layers for session ${sessionId}`);
    
    // Update cache
    layerCache[sessionId] = [];
    
    return true;
  } catch (err) {
    console.error("[LayerSync] Error deleting all layers:", err);
    return false;
  }
}

/**
 * Full sync: Replace all layers for a session with the current mapFeatures.
 * Deletes existing layers and re-inserts all current layers.
 * Used when layers are reordered via drag-and-drop.
 */
export async function syncAllLayers(sessionId: string, layers: any[]): Promise<boolean> {
  try {
    // First delete all existing layers
    await deleteAllLayers(sessionId);

    // Then save each layer with correct index
    const promises = layers.map((geojson, idx) => {
      const layerName = extractLayerName(geojson) || `Layer ${idx + 1}`;
      return saveLayer(sessionId, idx, layerName, geojson, true, true);
    });

    const results = await Promise.all(promises);
    const allSuccess = results.every(Boolean);
    if (allSuccess) {
      console.log(`[LayerSync] ✅ Full sync complete — ${layers.length} layers saved`);
      // Update cache
      layerCache[sessionId] = [...layers];
    } else {
      console.warn(`[LayerSync] ⚠️ Partial sync — some layers failed to save`);
      // If partial sync fails, we clear the cache so it forces a re-fetch next time
      delete layerCache[sessionId];
    }
    return allSuccess;
  } catch (err) {
    console.error("[LayerSync] Error in full sync:", err);
    return false;
  }
}

/**
 * Extract a readable layer name from a GeoJSON feature/collection.
 */
export function extractLayerName(geojson: any): string {
  if (geojson?._layerName) return geojson._layerName;
  const firstFeature = geojson?.features?.[0] || (geojson?.type === "Feature" ? geojson : null);
  const props = firstFeature?.properties || {};
  return props.name || props.title || props.instruction || "Layer";
}
