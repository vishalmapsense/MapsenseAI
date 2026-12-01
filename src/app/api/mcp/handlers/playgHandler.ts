import {
  formatErrorWithCause,
  getPlaygRuntimeConfig,
} from "./mcpRuntime";
import { extractPlaygResponseUrl } from "@/agents/utils/spatialDataInterceptor";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

let playgMcpClient: Client | null = (globalThis as any)._playgMcpClient || null;
let cachedPlaygTools: any = (globalThis as any)._playgMcpTools || null;

async function getPlaygMcpClient(): Promise<Client> {
  if (playgMcpClient) {
    try {
      await playgMcpClient.listTools();
      return playgMcpClient;
    } catch (err) {
      console.warn("[Playg MCP] Stale connection detected, reconnecting...");
      playgMcpClient = null;
      (globalThis as any)._playgMcpClient = null;
      (globalThis as any)._playgMcpTools = null;
      cachedPlaygTools = null;
    }
  }

  const {
    hostedUrl,
    scriptPath,
    apiBase,
    redisUrl,
    bearerToken: rawBearerToken,
  } = getPlaygRuntimeConfig();
  let hostedErrorMsg: string | null = null;

  // 1. Try Hosted Endpoint first (https://playg-mcp-server.vercel.app/)
  // Note: Send raw JWT (without "Bearer ") because playg-mcp-server prepends "Bearer " itself.
  if (hostedUrl) {
    let httpClient: Client | null = null;
    try {
      console.log(`[Playg MCP] Attempting connection to hosted endpoint: ${hostedUrl}`);
      const httpTransport = new StreamableHTTPClientTransport(
        new URL(hostedUrl),
        {
          requestInit: {
            headers: {
              Accept: "application/json, text/event-stream",
              "Content-Type": "application/json",
              ...(rawBearerToken ? { Authorization: rawBearerToken } : {}),
            },
          },
        }
      );

      httpClient = new Client(
        { name: "mapsense-playg", version: "1.0.0" },
        { capabilities: {} }
      );

      await httpClient.connect(httpTransport);
      const tools = await httpClient.listTools();
      if (tools?.tools && tools.tools.length > 0) {
        console.log(`✅ [Playg MCP] Connected to hosted endpoint! (${tools.tools.length} tools)`);
        playgMcpClient = httpClient;
        (globalThis as any)._playgMcpClient = playgMcpClient;
        return playgMcpClient;
      }
      hostedErrorMsg = "Playg hosted endpoint returned 0 tools";
      await httpClient.close().catch(() => {});
    } catch (httpErr: any) {
      hostedErrorMsg = formatErrorWithCause(httpErr);
      if (httpClient) {
        await httpClient.close().catch(() => {});
      }
      console.warn(
        `⚠️ [Playg MCP] Hosted endpoint connection failed (${hostedErrorMsg}).`
      );
    }
  }

  // 2. Fallback to local stdio process only when an existing PLAYG_MCP_SCRIPT_PATH is available
  if (!scriptPath) {
    throw new Error(
      (hostedErrorMsg
        ? `Playg hosted MCP (${hostedUrl}) failed (${hostedErrorMsg})`
        : "Playg hosted MCP URL (PLAYG_MCP_URL) is not configured") +
        (!rawBearerToken ? " [PLAYG_BEARER_TOKEN is missing in server runtime env]" : "") +
        ", and no local PLAYG_MCP_SCRIPT_PATH exists on disk."
    );
  }

  const transport = new StdioClientTransport({
    command: "node",
    args: [scriptPath],
    env: {
      ...process.env,
      PLAYG_API_BASE: apiBase,
      USER_AGENT: process.env.PLAYG_USER_AGENT || "playg-mcp-server/1.0",
      REDIS_URL: redisUrl,
      BEARER_TOKEN: rawBearerToken,
      INSTANCE_PATH: process.env.DUCKDB_INSTANCE_PATH || ":memory:",
      FILE_PATH: "",
    },
  });

  const client = new Client(
    { name: "mapsense-playg", version: "1.0.0" },
    { capabilities: {} }
  );

  await client.connect(transport);
  playgMcpClient = client;
  (globalThis as any)._playgMcpClient = playgMcpClient;

  return playgMcpClient;
}

export async function getPlaygTools(): Promise<any> {
  try {
    if (cachedPlaygTools) return cachedPlaygTools;
    const client = await getPlaygMcpClient();
    const result = await client.listTools();
    cachedPlaygTools = result;
    (globalThis as any)._playgMcpTools = cachedPlaygTools;
    return result;
  } catch (error: any) {
    const errorMsg = formatErrorWithCause(error);
    console.error("[Playg MCP] Failed to get tools:", errorMsg);
    return { tools: [], error: errorMsg };
  }
}

export async function callPlaygTool(
  name: string,
  args: Record<string, any> = {}
): Promise<any> {
  const client = await getPlaygMcpClient();
  return client.callTool({ name, arguments: args });
}

export async function fetchPlaygJson(urlOrResponseText: string): Promise<any> {
  const url = extractPlaygResponseUrl(urlOrResponseText) ?? urlOrResponseText.trim();
  const { bearerToken: token } = getPlaygRuntimeConfig();

  let res: Response;
  try {
    res = await fetch(url, {
      headers: token
        ? {
            Authorization: `Bearer ${token}`,
          }
        : undefined,
    });
  } catch (err) {
    throw new Error(`Failed to fetch Playg JSON from ${url}: ${formatErrorWithCause(err)}`);
  }

  if (!res.ok) {
    throw new Error(`Failed to fetch Playg JSON (${res.status}): ${res.statusText}`);
  }

  const raw = await res.json();
  if (typeof raw === "string") {
    try {
      return JSON.parse(raw);
    } catch {
      return raw;
    }
  }
  return raw;
}
