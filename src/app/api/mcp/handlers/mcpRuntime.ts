import fs from "node:fs";
import { MAPBOX_MCP_CONFIG, PLAYG_MCP_CONFIG } from "@/config/mcp.config";

const warnedMissingScriptPaths = new Set<string>();

export function isServerlessRuntime(): boolean {
  return Boolean(
    process.env.AWS_LAMBDA_FUNCTION_NAME ||
      process.env.AWS_EXECUTION_ENV ||
      process.env.VERCEL
  );
}

export function normalizeToken(token?: string | null): string {
  if (!token) return "";
  return token
    .trim()
    .replace(/^(['"])(.*)\1$/, "$2")
    .replace(/^Bearer\s+/i, "")
    .trim();
}

export function resolveExistingScriptPath(rawPath?: string | null): string {
  const trimmed = (rawPath || "").trim();
  if (!trimmed) return "";
  if (fs.existsSync(trimmed)) return trimmed;

  if (!warnedMissingScriptPaths.has(trimmed)) {
    warnedMissingScriptPaths.add(trimmed);
    console.warn(
      `[MCP Config] Ignoring non-existent script path: ${trimmed}`
    );
  }
  return "";
}

export function formatErrorWithCause(err: unknown): string {
  if (!err || typeof err !== "object") return String(err ?? "Unknown error");
  const e = err as { message?: string; cause?: { code?: string; message?: string } };
  const base = e.message || String(err);
  const causeCode = e.cause?.code;
  const causeMsg = e.cause?.message;
  if (causeCode || causeMsg) {
    const detail = [causeCode, causeMsg].filter(Boolean).join(": ");
    if (!base.includes(detail)) {
      return `${base} (${detail})`;
    }
  }
  return base;
}

export function getMapboxRuntimeConfig() {
  const hostedUrl = (
    process.env.MAPBOX_MCP_URL ||
    MAPBOX_MCP_CONFIG.hostedUrl ||
    ""
  ).trim();
  const scriptPath = resolveExistingScriptPath(
    process.env.MAPBOX_MCP_SCRIPT_PATH || MAPBOX_MCP_CONFIG.serverScriptPath
  );
  const accessToken = normalizeToken(
    process.env.MAPBOX_SECRET_TOKEN ||
      process.env.MAPBOX_ACCESS_TOKEN ||
      process.env.NEXT_PUBLIC_MAPBOX_SECRET_TOKEN ||
      MAPBOX_MCP_CONFIG.accessToken
  );

  return { hostedUrl, scriptPath, accessToken };
}

export function getPlaygRuntimeConfig() {
  const hostedUrl = (
    process.env.PLAYG_MCP_URL ||
    PLAYG_MCP_CONFIG.hostedUrl ||
    ""
  ).trim();
  const scriptPath = resolveExistingScriptPath(
    process.env.PLAYG_MCP_SCRIPT_PATH || PLAYG_MCP_CONFIG.serverScriptPath
  );
  const apiBase = (
    process.env.PLAYG_API_BASE ||
    PLAYG_MCP_CONFIG.apiBase ||
    ""
  ).trim();
  const redisUrl = (
    process.env.PLAYG_REDIS_URL ||
    process.env.REDIS_URL ||
    PLAYG_MCP_CONFIG.redisUrl ||
    ""
  ).trim();
  const bearerToken = normalizeToken(
    process.env.PLAYG_BEARER_TOKEN ||
      process.env.BEARER_TOKEN ||
      PLAYG_MCP_CONFIG.bearerToken
  );

  return { hostedUrl, scriptPath, apiBase, redisUrl, bearerToken };
}
