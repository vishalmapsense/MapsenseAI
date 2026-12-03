import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { resolveRequestUserContext } from "@/utils/supabase/admin";

/**
 * GET — Fetch all layers for a session
 * POST — Save a new layer (after successful map render)
 * DELETE — Delete all layers for a session
 */

const STORAGE_BUCKET = "session-layers";
const STORAGE_THRESHOLD_BYTES = 2 * 1024 * 1024; // 2 MB: layers larger than this go directly to Storage

function getStoragePrefixes(user: { id: string; email?: string | null }): string[] {
  return Array.from(
    new Set(
      [user.id, user.email].filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0
      )
    )
  );
}

function getUserIds(user: { id: string; email?: string | null }): string[] {
  return Array.from(
    new Set(
      [user.email, user.id].filter(
        (v): v is string => typeof v === "string" && v.trim().length > 0
      )
    )
  );
}

function normalizeSignedStorageUrl(signedUrl: string): string {
  if (!signedUrl) return signedUrl;
  if (/^https?:\/\//i.test(signedUrl)) return signedUrl;
  const baseUrl = (process.env.NEXT_PUBLIC_SUPABASE_URL || "").replace(/\/+$/, "");
  if (!baseUrl) return signedUrl;
  return `${baseUrl}${signedUrl.startsWith("/") ? "" : "/storage/v1"}${signedUrl}`;
}

function isOwnedStoragePath(
  storagePath: unknown,
  user: { id: string; email?: string | null }
): storagePath is string {
  if (
    typeof storagePath !== "string" ||
    storagePath.length === 0 ||
    storagePath.includes("..")
  ) {
    return false;
  }
  const prefixes = getStoragePrefixes(user);
  return prefixes.some((prefix) => storagePath.startsWith(`${prefix}/`));
}

export async function GET(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { sessionId } = await params;

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    const dbClient = ctx.dbClient;
    const userIds = ctx.effectiveUserIds;

    const { data: rawLayers, error } = await dbClient
      .from("session_layers")
      .select("*")
      .in("user_id", userIds)
      .eq("session_id", sessionId)
      .order("layer_index", { ascending: true });

    if (error) throw error;

    // Deduplicate by layer_index if legacy rows exist across both user.email and user.id
    const dedupedByIndex = new Map<number, any>();
    for (const row of rawLayers || []) {
      const existing = dedupedByIndex.get(row.layer_index);
      if (!existing || new Date(row.created_at || 0).getTime() >= new Date(existing.created_at || 0).getTime()) {
        dedupedByIndex.set(row.layer_index, row);
      }
    }
    const layers = Array.from(dedupedByIndex.values()).sort(
      (a, b) => a.layer_index - b.layer_index
    );

    // Resolve layers stored in Supabase Storage via short-lived signed download URLs
    // so large layers (> 2 MB) download directly in the browser and never hit Lambda response limits.
    const resolvedLayers = await Promise.all(
      layers.map(async (layer: any) => {
        if (layer.geojson?._is_storage && layer.geojson?._storage_path) {
          const storagePath = layer.geojson._storage_path;
          try {
            const { data: signedData, error: signedError } = await dbClient.storage
              .from(STORAGE_BUCKET)
              .createSignedUrl(storagePath, 300);

            if (!signedError && signedData?.signedUrl) {
              return {
                ...layer,
                geojson: {
                  ...layer.geojson,
                  _is_storage: true,
                  _storage_signed_url: normalizeSignedStorageUrl(signedData.signedUrl),
                },
              };
            }

            console.warn(
              `[Layers GET] createSignedUrl failed for layer ${layer.layer_index} (${storagePath}):`,
              signedError?.message || "Unknown signed URL error"
            );

            // Fallback: server download only when payload is small enough for SSR response
            const sizeBytes = Number(layer.geojson?._size_bytes || 0);
            if (!sizeBytes || sizeBytes <= STORAGE_THRESHOLD_BYTES) {
              const { data: fileData, error: downloadError } = await dbClient.storage
                .from(STORAGE_BUCKET)
                .download(storagePath);

              if (!downloadError && fileData) {
                const text = await fileData.text();
                return { ...layer, geojson: JSON.parse(text) };
              }
              return {
                ...layer,
                geojson: {
                  ...layer.geojson,
                  _storage_error:
                    downloadError?.message ||
                    signedError?.message ||
                    "Failed to download layer from storage",
                },
              };
            }

            return {
              ...layer,
              geojson: {
                ...layer.geojson,
                _storage_error:
                  signedError?.message || "Failed to generate download URL for storage layer",
              },
            };
          } catch (storageErr: any) {
            console.warn(`[Layers GET] Failed to resolve storage layer ${layer.layer_index}:`, storageErr);
            return {
              ...layer,
              geojson: {
                ...layer.geojson,
                _storage_error: storageErr?.message || "Failed to resolve storage layer",
              },
            };
          }
        }
        return layer;
      })
    );

    return NextResponse.json({ success: true, layers: resolvedLayers });
  } catch (error: any) {
    console.error("[Layers GET Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to fetch layers" },
      { status: 500 }
    );
  }
}

export async function POST(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { sessionId } = await params;
    let body: any;
    try {
      body = await req.json();
    } catch (parseErr: any) {
      console.warn("[Layers POST] Failed to parse JSON body:", parseErr.message);
      return NextResponse.json(
        { error: "Layer data exceeds server payload size limit (50MB) or is malformed." },
        { status: 413 }
      );
    }

    const { action, layerIndex, layerName, geojson } = body || {};

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (ctx.isImpersonating) {
      return NextResponse.json(
        { error: "Account switch view is read-only. Exit view-as mode to modify layers." },
        { status: 403 }
      );
    }

    const supabase = ctx.supabase;
    const user = ctx.actor;

    const userId = user.email || user.id;

    // Step 1 (Direct Client Upload): Issue a signed upload URL so large layers bypass SSR/Lambda body limits
    if (action === "createUploadUrl") {
      if (layerIndex === undefined || layerIndex === null || isNaN(Number(layerIndex))) {
        return NextResponse.json(
          { error: "Missing valid layerIndex" },
          { status: 400 }
        );
      }

      const prefixes = getStoragePrefixes(user);
      let lastStorageError = "Unknown storage error";

      for (const prefix of prefixes) {
        const storagePath = `${prefix}/${sessionId}/layer_${layerIndex}_${Date.now()}.json`;
        const { data: signedData, error: signedErr } = await supabase.storage
          .from(STORAGE_BUCKET)
          .createSignedUploadUrl(storagePath, { upsert: true });

        if (!signedErr && signedData?.signedUrl) {
          console.log(
            `[Layers POST] 🔗 Issued signed Storage upload URL for layer ${layerIndex}: ${storagePath}`
          );
          return NextResponse.json({
            success: true,
            signedUrl: signedData.signedUrl,
            token: signedData.token,
            storagePath: signedData.path || storagePath,
          });
        }

        lastStorageError = signedErr?.message || "Failed to create signed upload URL";
        console.warn(
          `[Layers POST] Signed upload URL attempt failed for prefix "${prefix}":`,
          lastStorageError
        );
      }

      return NextResponse.json(
        {
          error: `Supabase Storage upload failed (${STORAGE_BUCKET}): ${lastStorageError}`,
          isStorageError: true,
        },
        { status: 422 }
      );
    }

    if (layerIndex === undefined || !geojson) {
      return NextResponse.json(
        { error: "Missing layerIndex or geojson" },
        { status: 400 }
      );
    }

    let layerDataToSave = geojson;
    let previousStoragePathToDelete: string | null = null;

    if (geojson?._is_storage && geojson?._storage_path) {
      // Client already uploaded large GeoJSON directly to Supabase Storage; validate ownership
      if (!isOwnedStoragePath(geojson._storage_path, user)) {
        return NextResponse.json(
          { error: "Invalid storage path for authenticated user" },
          { status: 403 }
        );
      }

      layerDataToSave = {
        _is_storage: true,
        _storage_path: geojson._storage_path,
        _size_bytes: geojson._size_bytes || 0,
        ...(geojson._layerName ? { _layerName: geojson._layerName } : {}),
        ...(geojson._layerStyle ? { _layerStyle: geojson._layerStyle } : {}),
        ...(geojson._layerType ? { _layerType: geojson._layerType } : {}),
        ...(geojson._layerConfig ? { _layerConfig: geojson._layerConfig } : {}),
        type: "FeatureCollection",
        features: [],
      };
    } else {
      const geojsonStr =
        typeof geojson === "string" ? geojson : JSON.stringify(geojson);

      if (geojsonStr.length > STORAGE_THRESHOLD_BYTES) {
        const prefixes = getStoragePrefixes(user);
        let uploadedPath: string | null = null;
        let lastUploadError = "Unknown storage error";

        for (const prefix of prefixes) {
          const storagePath = `${prefix}/${sessionId}/layer_${layerIndex}_${Date.now()}.json`;
          console.log(
            `[Layers POST] 📦 Storing layer ${layerIndex} (${(geojsonStr.length / 1048576).toFixed(1)} MB) in Supabase Storage: ${storagePath}`
          );

          const { error: uploadError } = await supabase.storage
            .from(STORAGE_BUCKET)
            .upload(storagePath, geojsonStr, {
              contentType: "application/json",
              upsert: true,
            });

          if (!uploadError) {
            uploadedPath = storagePath;
            break;
          }

          lastUploadError = uploadError.message;
          console.warn(
            `[Layers POST] Storage upload attempt failed for prefix "${prefix}":`,
            lastUploadError
          );
        }

        if (!uploadedPath) {
          // Do NOT dump multi-megabyte JSON into Postgres JSONB (causes statement timeout)
          return NextResponse.json(
            {
              error: `Supabase Storage upload failed (${STORAGE_BUCKET}): ${lastUploadError}`,
              isStorageError: true,
            },
            { status: 422 }
          );
        }

        layerDataToSave = {
          _is_storage: true,
          _storage_path: uploadedPath,
          _size_bytes: geojsonStr.length,
          type: "FeatureCollection",
          features: [],
        };
      }
    }

    const userIds = getUserIds(user);
    let targetUserId = userId;

    // Track superseded storage object so old files don't linger after layer updates
    try {
      const { data: existingRows } = await supabase
        .from("session_layers")
        .select("user_id, geojson")
        .in("user_id", userIds)
        .eq("session_id", sessionId)
        .eq("layer_index", layerIndex)
        .limit(1);

      const existingRow = existingRows?.[0];
      if (existingRow?.user_id) {
        targetUserId = existingRow.user_id;
      }
      const oldPath = existingRow?.geojson?._storage_path;
      const newPath = layerDataToSave?._storage_path;
      if (oldPath && oldPath !== newPath) {
        previousStoragePathToDelete = oldPath;
      }
    } catch {
      // non-fatal
    }

    // Upsert lightweight record into session_layers table
    const { error } = await supabase
      .from("session_layers")
      .upsert(
        {
          user_id: targetUserId,
          session_id: sessionId,
          layer_index: layerIndex,
          layer_name: layerName || "Layer",
          geojson: layerDataToSave,
        },
        { onConflict: "user_id,session_id,layer_index" }
      );

    if (error) throw error;

    if (previousStoragePathToDelete) {
      supabase.storage
        .from(STORAGE_BUCKET)
        .remove([previousStoragePathToDelete])
        .catch(() => {});
    }

    return NextResponse.json({ success: true, message: "Layer saved successfully" });
  } catch (error: any) {
    console.error("[Layers POST Error]", error);
    const isCapacityIssue =
      error.message?.includes("Bad Gateway") ||
      error.message?.includes("statement timeout") ||
      error.code === "57014" ||
      error.status === 502 ||
      error.status === 504 ||
      error.details?.includes("statement timeout");

    const message = isCapacityIssue
      ? "Cloud database capacity limit exceeded. Layer is safely stored in your active session."
      : error.message || "Failed to save layer";

    return NextResponse.json(
      { error: message, isCapacityIssue: !!isCapacityIssue },
      { status: isCapacityIssue ? 413 : 500 }
    );
  }
}

export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string }> }
) {
  try {
    const { sessionId } = await params;

    const cookieStore = await cookies();
    const ctx = await resolveRequestUserContext(cookieStore);

    if (!ctx) {
      return NextResponse.json({ error: "Unauthorized" }, { status: 401 });
    }

    if (ctx.isImpersonating) {
      return NextResponse.json(
        { error: "Account switch view is read-only. Exit view-as mode to delete layers." },
        { status: 403 }
      );
    }

    const supabase = ctx.supabase;
    const user = ctx.actor;

    const userIds = getUserIds(user);

    // Clean up any files in Supabase Storage for this session
    try {
      const { data: layers } = await supabase
        .from("session_layers")
        .select("geojson")
        .in("user_id", userIds)
        .eq("session_id", sessionId);

      const storagePaths = (layers || [])
        .filter((l: any) => l.geojson?._is_storage && l.geojson?._storage_path)
        .map((l: any) => l.geojson._storage_path);

      if (storagePaths.length > 0) {
        await supabase.storage.from(STORAGE_BUCKET).remove(storagePaths);
      }
    } catch (cleanErr) {
      console.warn("[Layers DELETE] Storage cleanup error:", cleanErr);
    }

    const { error } = await supabase
      .from("session_layers")
      .delete()
      .in("user_id", userIds)
      .eq("session_id", sessionId);

    if (error) throw error;

    return NextResponse.json({ success: true, message: "All layers deleted" });
  } catch (error: any) {
    console.error("[Layers DELETE Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to delete layers" },
      { status: 500 }
    );
  }
}
