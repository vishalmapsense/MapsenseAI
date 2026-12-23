/**
 * Client Tools — DuckDB (In-Browser DuckDB-Wasm)
 * ─────────────────────────────────────────────────────────────
 * Client-side DuckDB SQL execution for fast, low-latency queries on
 * loaded map layers, visible features, counts, filters, top-N, and aggregations.
 * ─────────────────────────────────────────────────────────────
 */
import type { ClientToolDefinition } from "@/config/clientTools/types";

export const DUCKDB_CLIENT_TOOLS: ClientToolDefinition[] = [
  {
    type: "function",
    name: "run_client_duckdb_query",
    description:
      "Execute a DuckDB SQL query in the browser (DuckDB-Wasm) on loaded map layers, local-file:// attachments, or 'map_features' / 'layers' tables. " +
      "'map_features' has 'id', 'lng', 'lat', 'geometry' (GeoJSON VARCHAR), '__layer_name', plus pre-computed properties. " +
      "Use for browser layers and local files; use backend run_duck_db_queries only for large remote HTTP/HTTPS datasets.",
    parameters: {
      type: "object",
      properties: {
        queryText: {
          type: "string",
          description:
            "The SQL query to execute in client DuckDB-Wasm. Example: 'SELECT COUNT(*) FROM map_features;' or 'SELECT name, rating FROM map_features ORDER BY rating DESC LIMIT 5;'",
        },
        query: {
          type: "string",
          description: "Alias for queryText. The SQL query to execute in client DuckDB-Wasm.",
        },
        sql: {
          type: "string",
          description: "Alias for queryText. The SQL query to execute in client DuckDB-Wasm.",
        },
        description: {
          type: "string",
          description: "Brief explanation of what this query does for the user.",
        },
        applyToMap: {
          type: "boolean",
          description:
            "Set to true if this query filters, creates, or classifies map features and you want the result to be directly updated or displayed as an active layer on the map (e.g. 'filter karke map par dikhao').",
        },
        layerTitle: {
          type: "string",
          description:
            "Optional title/label for the map layer when applyToMap is true (e.g. 'South States', 'High Rating Restaurants').",
        },
      },
      additionalProperties: false,
    },
    strict: false,
  },
];
