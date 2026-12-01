import { NextResponse } from "next/server";
import { getClientToolsAsMCP } from "@/config/clientTools";
import { callMCPProcess } from "../mcp/handlers/mapboxHandler";
import { getPlaygTools } from "../mcp/handlers/playgHandler";

export async function GET() {
  try {
    const clientTools = getClientToolsAsMCP();

    const [mapboxSettled, playgSettled] = await Promise.allSettled([
      callMCPProcess("tools/list"),
      getPlaygTools(),
    ]);

    const mcpTools =
      mapboxSettled.status === "fulfilled"
        ? (mapboxSettled.value as any)?.tools || []
        : [];
    const mapboxError =
      mapboxSettled.status === "rejected"
        ? mapboxSettled.reason?.message || String(mapboxSettled.reason)
        : undefined;

    const playgTools =
      playgSettled.status === "fulfilled"
        ? (playgSettled.value as any)?.tools || []
        : [];
    const playgError =
      playgSettled.status === "rejected"
        ? playgSettled.reason?.message || String(playgSettled.reason)
        : (playgSettled.value as any)?.error;

    const errors: Record<string, string> = {};
    if (mapboxError) errors.mapbox = mapboxError;
    if (playgError) errors.playg = playgError;
    const hasErrors = Object.keys(errors).length > 0;

    return NextResponse.json(
      {
        success: !hasErrors,
        totalTools: clientTools.length + mcpTools.length + playgTools.length,
        clientTools,
        mapboxTools: mcpTools,
        playgroundTools: playgTools,
        ...(hasErrors ? { error: mapboxError || playgError, errors } : {}),
      },
      { status: hasErrors ? 500 : 200 }
    );
  } catch (error: any) {
    return NextResponse.json({ 
      success: false, 
      error: error.message,
      clientTools: getClientToolsAsMCP()
    }, { status: 500 });
  }
}
