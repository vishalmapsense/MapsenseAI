/**
 * Spatial Data Interceptor
 * ─────────────────────────────────────────────────────────────
 * Intercepts MCP tool responses at the agent level (via afterToolCallback),
 * extracts large geospatial data (GeoJSON, Response_URLs, mapbox URIs),
 * stores it in a shared buffer, and returns a lightweight text summary
 * to the LLM — so the LLM never sees raw geometry data.
 *
 * Used by: adkAgent.ts → afterToolCallback on mapbox_agent & playground_agent
 * Consumed by: route.ts → reads extractedSpatialData after runner completes
 * ─────────────────────────────────────────────────────────────
 */
import {
  normalizeToGeoJSON,
  fetchAndNormalizeSpatialUrl,
} from "@/utils/spatialNormalizer";
import type { MapCommand } from "@/stores/useMapStore";

/** A single piece of spatial data intercepted from a tool response. */
export interface InterceptedSpatialData {
  toolName: string;
  label: string;
  geojson: any; // normalized GeoJSON FeatureCollection
  metadata: {
    featureCount: number;
    distanceKm?: string;
    durationMin?: string;
    summary?: string;
    centroid?: [number, number];
    boundingRadiusMeters?: number;
  };
}

/**
 * Shared buffer — created per-request by the route, passed into createADKAgent,
 * and populated by afterToolCallback. After runner.runAsync() completes,
 * the route reads this buffer to generate clientToolCommands.
 */
export type SpatialDataBuffer = InterceptedSpatialData[];

/**
 * Generates a short text summary for the LLM from extracted spatial data.
 * This replaces the full GeoJSON payload that would otherwise go to the LLM.
 */
export function createLightweightSummary(
  toolName: string,
  metadata: InterceptedSpatialData["metadata"],
  rawResponse?: any,
): string {
  const fc = metadata.featureCount;

  // Zipcode / District boundary response
  if (toolName === "get_zip_data" || toolName === "get_district_data") {
    const info = Array.isArray(rawResponse) ? rawResponse[0] : rawResponse;
    const name = info?.officeName || info?.dtname || info?.name || "Region Boundary";
    const zip = info?.zipcode || metadata?.summary || "";
    const coordsStr = metadata?.centroid
      ? ` Centroid: latitude ${metadata.centroid[1].toFixed(5)}, longitude ${metadata.centroid[0].toFixed(5)}.`
      : "";
    const radiusStr = metadata?.boundingRadiusMeters
      ? ` Search radius covering polygon: ${metadata.boundingRadiusMeters}m.`
      : "";

    return (
      `✅ Boundary polygon loaded for ${name}${zip ? ` (${zip})` : ""}.${coordsStr}${radiusStr} ` +
      `Boundary is displayed on the map. To query amenities (run_osm_query), use these exact centroid coordinates and radius ` +
      `so all amenities inside this boundary are fetched and automatically clipped.`
    );
  }

  // Directions / route response
  if (rawResponse?.routes && rawResponse.routes.length > 0) {
    const r = rawResponse.routes[0];
    const dist = metadata.distanceKm ? `${metadata.distanceKm} km` : (r.distance ? `${(r.distance / 1000).toFixed(1)} km` : "");
    const dur = metadata.durationMin ? `${metadata.durationMin} min` : (r.duration ? `${Math.round(r.duration / 60)} min` : "");
    const via = r.legs?.[0]?.summary || r.leg_summaries?.[0] || metadata.summary || "";
    return (
      `✅ Route found${dist ? `: ${dist}` : ""}${dur ? `, ~${dur}` : ""}${via ? ` via ${via}` : ""}. ` +
      `${fc} features (including complete route path) extracted and sent directly to the map for rendering. ` +
      `Do NOT call map_add_geojson — the map already has the data.`
    );
  }

  // Geocoding / search places response (CRITICAL for disambiguation & multiple choices)
  const isGeocodeOrSearch =
    toolName.includes("geocode") ||
    toolName.includes("search") ||
    rawResponse?.type === "geocode" ||
    (Array.isArray(rawResponse?.features) &&
      rawResponse.features.some((f: any) => f?.place_name || f?.properties?.place_name));

  if (isGeocodeOrSearch && Array.isArray(rawResponse?.features) && rawResponse.features.length > 0) {
    const places = rawResponse.features.slice(0, 5).map((f: any, idx: number) => {
      const name = f.place_name || f.properties?.place_name || f.properties?.name || f.text || `Location ${idx + 1}`;
      const coords = f.center || f.geometry?.coordinates;
      const coordsStr = Array.isArray(coords) && coords.length >= 2
        ? ` [${Number(coords[0]).toFixed(4)}, ${Number(coords[1]).toFixed(4)}]`
        : "";
      return `${idx + 1}. ${name}${coordsStr}`;
    });

    return (
      `✅ Found ${fc} candidate location(s) from ${toolName}:\n` +
      places.join("\n") + "\n\n" +
      `All ${fc} locations have been sent to the map for rendering. ` +
      `IMPORTANT: If the user request was ambiguous or multiple locations match the name, list these exact candidate places in your response and provide [OPTION: <place_name>] chips for each choice so the user can easily click one.`
    );
  }

  // Isochrone response
  if (rawResponse?.features && rawResponse.type === "FeatureCollection") {
    return (
      `✅ ${fc} spatial features returned and sent directly to the map. ` +
      `Do NOT re-render the data — the map already has it.`
    );
  }

  // Nearby POIs response (ground_location_tool or POI search)
  if (Array.isArray(rawResponse?.nearby_pois) && rawResponse.nearby_pois.length > 0) {
    const place = rawResponse.place || "the specified location";
    return (
      `✅ Found ${rawResponse.nearby_pois.length} places near ${place}. All locations have been extracted and sent directly to the map for rendering. ` +
      `Do NOT call map_add_geojson or render_map_tool — the data is already on the map.`
    );
  }

  // Offline Turf / Mapbox geometry outputs (buffer_tool, simplify_tool, bbox_tool, centroid_tool, union/intersect/etc.)
  if (Array.isArray(rawResponse?.bufferedPolygon) && rawResponse.bufferedPolygon.length > 0) {
    const rings = rawResponse.bufferedPolygon.length;
    const vertices = Array.isArray(rawResponse.bufferedPolygon[0])
      ? rawResponse.bufferedPolygon[0].length
      : 0;
    return (
      `✅ Buffer zone created (${rawResponse.distance} ${rawResponse.units || "kilometers"}, Polygon with ${rings} ring${rings !== 1 ? "s" : ""}, ${vertices} vertices) and sent directly to the map for rendering & auto-fit. ` +
      `Do NOT call map_add_geojson or map_load_url — the buffer is already drawn on the map.`
    );
  }

  if (Array.isArray(rawResponse?.simplified)) {
    return (
      `✅ Simplified geometry (${rawResponse.originalVertexCount} → ${rawResponse.simplifiedVertexCount} vertices, ${rawResponse.reductionPercentage}% reduction) extracted and rendered on the map. ` +
      `Do NOT call map_add_geojson — the data is already on the map.`
    );
  }

  if (Array.isArray(rawResponse?.bbox) && rawResponse.bbox.length === 4) {
    return (
      `✅ Bounding box [${rawResponse.bbox.join(", ")}] converted to Polygon and sent directly to the map for rendering. ` +
      `Do NOT call map_add_geojson — the data is already on the map.`
    );
  }

  for (const [key, label] of [
    ["centroid", "Centroid"],
    ["destination", "Destination point"],
    ["midpoint", "Midpoint"],
    ["nearest", "Nearest point"],
  ] as const) {
    const pt = rawResponse?.[key];
    if (pt && typeof pt.longitude === "number" && typeof pt.latitude === "number") {
      const extra =
        rawResponse.distance !== undefined
          ? ` (distance: ${rawResponse.distance} ${rawResponse.units || ""}${rawResponse.bearing !== undefined ? `, bearing: ${rawResponse.bearing}°` : ""})`
          : "";
      return (
        `✅ ${label} at [${pt.longitude}, ${pt.latitude}]${extra} extracted and rendered on the map. ` +
        `Do NOT call map_add_geojson — the point is already on the map.`
      );
    }
  }

  if (Array.isArray(rawResponse?.points_within)) {
    return (
      `✅ ${rawResponse.count ?? rawResponse.points_within.length} of ${rawResponse.total ?? rawResponse.points_within.length} points within polygon extracted and rendered on the map. ` +
      `Do NOT call map_add_geojson — the points are already on the map.`
    );
  }

  if (rawResponse?.geometry && typeof rawResponse.geometry === "object" && !Array.isArray(rawResponse.coordinates)) {
    const gType = rawResponse.geometry.type || rawResponse.type || "Geometry";
    return (
      `✅ Computed ${gType} geometry (${toolName}) extracted and sent directly to the map for rendering. ` +
      `Do NOT call map_add_geojson — the data is already on the map.`
    );
  }

  // Generic MCP response
  return (
    `✅ ${fc} features extracted from ${toolName} and sent directly to the map for rendering. ` +
    `Do NOT call map_add_geojson or map_load_url — the data is already on the map.`
  );
}

/**
 * Extracts and parses a JSON object/array from an MCP text block, including
 * prose-prefixed blocks (e.g. "Union computed...\n{ \"type\": \"Polygon\"... }").
 */
export function extractJsonFromTextBlock(text: string): unknown | null {
  const trimmed = (text || "").trim();
  if (!trimmed) return null;

  if (trimmed.startsWith("{") || trimmed.startsWith("[")) {
    try {
      return JSON.parse(trimmed);
    } catch {
      /* fall through to embedded extraction */
    }
  }

  const firstBrace = trimmed.indexOf("{");
  const lastBrace = trimmed.lastIndexOf("}");
  if (firstBrace > 0 && lastBrace > firstBrace) {
    try {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    } catch {
      /* ignore non-JSON prose */
    }
  }

  return null;
}

/**
 * Extracts Playg response URLs from both legacy stdio output
 * ("Response_URL: <url>") and hosted HTTP playg-mcp output
 * ("Fetched ... successfully: https://.../api/get-json?key=...").
 */
export function extractPlaygResponseUrl(text: string): string | null {
  const legacyMatch = text.match(/Response_URL:\s*(https?:\/\/[^\s"']+)/i);
  if (legacyMatch?.[1]) return legacyMatch[1];

  const getJsonMatch = text.match(/(https?:\/\/[^\s"']*\/api\/get-json\?[^\s"']+)/i);
  if (getJsonMatch?.[1]) return getJsonMatch[1];

  const msgUrlMatch = text.match(
    /(?:Fetched|Executed|Saved|Query)[^:\n]*:\s*(https?:\/\/[^\s"']+)/i,
  );
  if (msgUrlMatch?.[1] && !msgUrlMatch[1].includes("api.mapbox.com")) {
    return msgUrlMatch[1];
  }

  return null;
}

/**
 * Checks if a raw MCP tool response contains spatial data that should be
 * intercepted, extracted, and bypassed from the LLM.
 *
 * Returns { normalized, rawParsed } if spatial data found, null otherwise.
 */
export function extractSpatialFromResponse(
  toolName: string,
  rawResponse: any,
): { normalized: any; rawParsed: any } | null {
  if (!rawResponse || typeof rawResponse !== "object") return null;

  // Skip MCP error payloads so error JSON isn't parsed as spatial data
  if (rawResponse.isError === true) return null;

  // ── Case 0: structuredContent (MCP structured output) ──
  if (rawResponse.structuredContent) {
    const sc = rawResponse.structuredContent;

    // Check if this is a route response that lacks geometry but has a mapboxRender ref
    const isRouteWithoutGeom =
      Array.isArray(sc.routes) &&
      sc.routes.length > 0 &&
      !sc.routes.some((r: any) => r.geometry) &&
      sc.mapboxRender?.ref;

    if (isRouteWithoutGeom) {
      console.log(
        `🗺️ [extractSpatialFromResponse] Route response without geometry detected, delegating to mapboxRender ref: ${sc.mapboxRender.ref}`,
      );
      return {
        normalized: null,
        rawParsed: {
          _mapboxUri: sc.mapboxRender.ref,
          _needsMcpResolve: true,
          routes: sc.routes,
          waypoints: sc.waypoints,
        },
      };
    }

    const norm = normalizeToGeoJSON(sc, toolName || "Spatial Data");
    if (norm?.features?.length > 0) {
      return { normalized: norm, rawParsed: sc };
    }
  }

  // ── Case 1: MCP content blocks array ──
  if (Array.isArray(rawResponse.content)) {
    for (const block of rawResponse.content) {
      // Text block — inline JSON/GeoJSON
      if (block.type === "text" && typeof block.text === "string") {
        const trimmed = block.text.trim();

        // Check for Response_URL / Playg responseURL pattern (Playground tools)
        const playgResponseUrl = extractPlaygResponseUrl(trimmed);
        if (playgResponseUrl) {
          // We can't do async fetch inside a sync check — return a special marker
          return {
            normalized: null,
            rawParsed: { _responseUrl: playgResponseUrl, _needsFetch: true },
          };
        }

        // Check for inline or embedded JSON (e.g. GeoJSON or geometry text block)
        const parsedJson = extractJsonFromTextBlock(trimmed);
        if (parsedJson) {
          const norm = normalizeToGeoJSON(parsedJson, toolName || "Spatial Data");
          if (norm?.features?.length > 0) {
            return { normalized: norm, rawParsed: parsedJson };
          }
        }

        // Check for mapbox:// URI (temp, selffetch, or inline)
        const mapboxUriMatch = trimmed.match(/mapbox:\/\/(?:temp|selffetch|inline)\/[^\s"']+/);
        if (mapboxUriMatch) {
          return {
            normalized: null,
            rawParsed: {
              _mapboxUri: mapboxUriMatch[0],
              _needsMcpResolve: true,
            },
          };
        }

        // Check for Mapbox API URL
        const httpUrlMatch = trimmed.match(
          /https:\/\/api\.mapbox\.com\/[^\s"']+/,
        );
        if (httpUrlMatch) {
          return {
            normalized: null,
            rawParsed: { _httpUrl: httpUrlMatch[0], _needsFetch: true },
          };
        }
      }

      // Resource block — inline data or URI
      if (block.type === "resource" && block.resource) {
        if (block.resource.text) {
          const norm = normalizeToGeoJSON(
            block.resource.text,
            toolName || "Spatial Data",
          );
          if (norm?.features?.length > 0) {
            return { normalized: norm, rawParsed: block.resource.text };
          }
        } else if (block.resource.blob) {
          try {
            const decoded = Buffer.from(block.resource.blob, "base64").toString(
              "utf-8",
            );
            const norm = normalizeToGeoJSON(
              decoded,
              toolName || "Spatial Data",
            );
            if (norm?.features?.length > 0) {
              return { normalized: norm, rawParsed: decoded };
            }
          } catch {
            /* ignore decode errors */
          }
        } else if (block.resource.uri) {
          return {
            normalized: null,
            rawParsed: {
              _mapboxUri: block.resource.uri,
              _needsMcpResolve: true,
            },
          };
        }
      }
    }
  }

  // ── Case 2: Direct object ──
  const norm = normalizeToGeoJSON(rawResponse, toolName || "Spatial Data");
  if (norm?.features?.length > 0) {
    return { normalized: norm, rawParsed: rawResponse };
  }

  // ── Case 3: URL string field ──
  if (typeof rawResponse.url === "string") {
    return {
      normalized: null,
      rawParsed: { _httpUrl: rawResponse.url, _needsFetch: true },
    };
  }

  return null;
}

/**
 * Extracts route-level metadata from raw Mapbox API responses
 * (distance, duration, etc.) without needing the full GeoJSON.
 */
export function extractMetadata(
  rawParsed: any,
  featureCount: number,
): InterceptedSpatialData["metadata"] {
  const meta: InterceptedSpatialData["metadata"] = { featureCount };

  if (rawParsed?.routes && rawParsed.routes.length > 0) {
    const r = rawParsed.routes[0];
    if (r.distance)
      meta.distanceKm = (r.distance / 1000).toFixed(1);
    if (r.duration)
      meta.durationMin = String(Math.round(r.duration / 60));
    if (r.legs?.[0]?.summary) meta.summary = r.legs[0].summary;
    else if (Array.isArray(r.leg_summaries) && r.leg_summaries[0]) meta.summary = r.leg_summaries[0];
  }

  return meta;
}
