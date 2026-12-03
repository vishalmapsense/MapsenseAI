import { NextRequest, NextResponse } from "next/server";
import { cookies } from "next/headers";
import { resolveRequestUserContext } from "@/utils/supabase/admin";

/**
 * DELETE — Delete a specific layer by index for a session
 */
export async function DELETE(
  req: NextRequest,
  { params }: { params: Promise<{ sessionId: string; layerIndex: string }> }
) {
  try {
    const { sessionId, layerIndex } = await params;
    const layerIdx = parseInt(layerIndex, 10);

    if (isNaN(layerIdx)) {
      return NextResponse.json({ error: "Invalid layer index" }, { status: 400 });
    }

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

    const userIds = Array.from(
      new Set([user.email, user.id].filter((v): v is string => typeof v === "string" && v.trim().length > 0))
    );

    // Check and clean up storage file if layer was stored in Supabase Storage
    try {
      const { data: targetLayers } = await supabase
        .from("session_layers")
        .select("geojson")
        .in("user_id", userIds)
        .eq("session_id", sessionId)
        .eq("layer_index", layerIdx);

      const pathsToRemove = (targetLayers || [])
        .filter((l: any) => l?.geojson?._is_storage && l?.geojson?._storage_path)
        .map((l: any) => l.geojson._storage_path);
      if (pathsToRemove.length > 0) {
        await supabase.storage.from("session-layers").remove(pathsToRemove);
      }
    } catch (e) {
      console.warn("[Layer DELETE] Failed to remove storage file:", e);
    }

    // Delete the specific layer
    const { error: deleteError } = await supabase
      .from("session_layers")
      .delete()
      .in("user_id", userIds)
      .eq("session_id", sessionId)
      .eq("layer_index", layerIdx);

    if (deleteError) throw deleteError;

    // Re-index remaining layers to keep indices contiguous
    // Fetch remaining layers ordered by index
    const { data: remaining, error: fetchError } = await supabase
      .from("session_layers")
      .select("id, layer_index")
      .in("user_id", userIds)
      .eq("session_id", sessionId)
      .order("layer_index", { ascending: true });

    if (fetchError) throw fetchError;

    // Update indices to be 0, 1, 2, ... (contiguous)
    if (remaining && remaining.length > 0) {
      for (let i = 0; i < remaining.length; i++) {
        if (remaining[i].layer_index !== i) {
          await supabase
            .from("session_layers")
            .update({ layer_index: i })
            .eq("id", remaining[i].id);
        }
      }
    }

    return NextResponse.json({ success: true, message: `Layer ${layerIdx} deleted` });
  } catch (error: any) {
    console.error("[Layer DELETE Error]", error);
    return NextResponse.json(
      { error: error.message || "Failed to delete layer" },
      { status: 500 }
    );
  }
}
