/**
 * SupabaseSessionService
 * ─────────────────────────────────────────────────────────────
 * Custom ADK BaseSessionService implementation backed by Supabase.
 * Replaces MikroORM / SQLite with HTTPS Supabase REST API calls.
 *
 * Optimizations:
 * - Reuses a module-level Supabase client instance
 * - Fetches session + events in parallel (1 RTT instead of 2)
 * - Separates ADK conversational events from _traceKind trace/map-action rows
 * - Supports batched event writes (`appendEventsBatch`) and per-turn
 *   request buffering (`TurnBufferedSessionService`) so a full multi-agent
 *   turn persists in 1 batch insert + 1 session update instead of 15-30 calls.
 * ─────────────────────────────────────────────────────────────
 */

import {
  BaseSessionService,
  createSession,
  type Session,
  type Event,
  type CreateSessionRequest,
  type GetSessionRequest,
  type ListSessionsRequest,
  type ListSessionsResponse,
  type DeleteSessionRequest,
  type AppendEventRequest,
} from "@google/adk";
import { createClient, SupabaseClient } from "@supabase/supabase-js";
import { isTraceEvent, type StoredTraceEventRecord } from "@/lib/agentTraceUtils";

let sharedSupabaseClient: SupabaseClient | null = null;

function getSupabaseClient(): SupabaseClient {
  if (sharedSupabaseClient) return sharedSupabaseClient;
  const url =
    process.env.NEXT_PUBLIC_SUPABASE_URL ||
    "https://socopvqqhgehxflnyezr.supabase.co";
  const key =
    process.env.NEXT_PUBLIC_SUPABASE_PUBLISHABLE_KEY ||
    process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY ||
    "";
  sharedSupabaseClient = createClient(url, key);
  return sharedSupabaseClient;
}

/**
 * Normalizes event data retrieved from or saved to Supabase:
 * - Converts legacy snake_case (function_call, function_response) to camelCase (functionCall, functionResponse)
 *   so the Google GenAI SDK can serialize oneof data fields properly.
 * - Filters out empty parts or parts missing required oneof fields to prevent
 *   "GenerateContentRequest.contents[...].parts[...].data: required oneof field 'data' must have one initialized field"
 */
export function normalizeEventForADK(raw: any): any {
  if (!raw || typeof raw !== "object") return raw;
  const evt = JSON.parse(JSON.stringify(raw));

  if (evt.content && Array.isArray(evt.content.parts)) {
    const validParts: any[] = [];
    for (const p of evt.content.parts) {
      if (!p || typeof p !== "object") continue;
      const part = { ...p };

      // 1. Convert snake_case tool calls & responses to camelCase
      if (part.function_call && !part.functionCall) {
        part.functionCall = part.function_call;
        delete part.function_call;
      }
      if (part.function_response && !part.functionResponse) {
        part.functionResponse = part.function_response;
        delete part.function_response;
      }
      if (part.inline_data && !part.inlineData) {
        part.inlineData = part.inline_data;
        delete part.inline_data;
      }
      if (part.file_data && !part.fileData) {
        part.fileData = part.file_data;
        delete part.file_data;
      }

      // 2. Validate oneof data fields
      const hasText = typeof part.text === "string" && part.text.length > 0;
      const hasFnCall =
        part.functionCall &&
        typeof part.functionCall === "object" &&
        typeof part.functionCall.name === "string";
      const hasFnResp =
        part.functionResponse &&
        typeof part.functionResponse === "object" &&
        typeof part.functionResponse.name === "string";
      const hasInline = !!part.inlineData;
      const hasFile = !!part.fileData;

      if (hasText || hasFnCall || hasFnResp || hasInline || hasFile) {
        validParts.push(part);
      } else {
        // Drop empty parts without oneof data
        console.warn(
          "[normalizeEventForADK] Dropped part lacking oneof data field:",
          JSON.stringify(p).substring(0, 100),
        );
      }
    }

    if (validParts.length > 0) {
      evt.content.parts = validParts;
    } else {
      // Fallback: Ensure at least one part exists to avoid empty contents error
      evt.content.parts = [{ text: "..." }];
    }
  }

  // Convert snake_case action deltas
  if (evt.actions) {
    if (evt.actions.state_delta && !evt.actions.stateDelta) {
      evt.actions.stateDelta = evt.actions.state_delta;
      delete evt.actions.state_delta;
    }
    if (evt.actions.artifact_delta && !evt.actions.artifactDelta) {
      evt.actions.artifactDelta = evt.actions.artifact_delta;
      delete evt.actions.artifact_delta;
    }
  }

  return evt;
}

export interface ExtendedCreateSessionRequest extends CreateSessionRequest {
  skipExistenceCheck?: boolean;
}

export interface ExtendedDeleteSessionRequest extends DeleteSessionRequest {
  skipLayers?: boolean;
}

export interface SessionWithRawEvents {
  session: Session;
  rawEvents: any[];
}

export class SupabaseSessionService extends BaseSessionService {
  private supabase: SupabaseClient;
  private knownSessionIds = new Set<string>();

  constructor(customClient?: SupabaseClient) {
    super();
    this.supabase = customClient || getSupabaseClient();
  }

  markSessionKnown(sessionId: string) {
    if (sessionId) this.knownSessionIds.add(sessionId);
  }

  async createSession({
    appName,
    userId,
    state,
    sessionId,
    skipExistenceCheck = false,
  }: ExtendedCreateSessionRequest): Promise<Session> {
    const id = sessionId || crypto.randomUUID();
    const now = new Date();

    if (!skipExistenceCheck) {
      const { data: existing } = await this.supabase
        .from("sessions")
        .select("id")
        .eq("id", id)
        .maybeSingle();

      if (existing) {
        this.knownSessionIds.add(id);
        return this.getSession({ appName, userId, sessionId: id }) as Promise<Session>;
      }
    }

    const sessionState = state || {};

    const { error } = await this.supabase.from("sessions").insert({
      id,
      app_name: appName,
      user_id: userId,
      state: sessionState,
      create_time: now.toISOString(),
      update_time: now.toISOString(),
    });

    if (error) {
      if (error.code === "23505") {
        // Race condition: session was created concurrently
        this.knownSessionIds.add(id);
        const existingSession = await this.getSession({ appName, userId, sessionId: id });
        if (existingSession) return existingSession;
      }
      console.error("[SupabaseSessionService] Error creating session in Supabase:", error);
    } else {
      this.knownSessionIds.add(id);
    }

    return createSession({
      id,
      appName,
      userId,
      state: sessionState,
      events: [],
      lastUpdateTime: now.getTime(),
    });
  }

  async getSessionWithRawEvents({
    appName,
    userId,
    sessionId,
    config,
  }: GetSessionRequest): Promise<SessionWithRawEvents | undefined> {
    try {
      let eventsQuery = this.supabase
        .from("events")
        .select("id, app_name, user_id, session_id, invocation_id, timestamp, event_data")
        .eq("session_id", sessionId)
        .order("timestamp", { ascending: true });

      if (config?.afterTimestamp) {
        eventsQuery = eventsQuery.gt("timestamp", new Date(config.afterTimestamp).toISOString());
      }
      if (config?.numRecentEvents) {
        eventsQuery = eventsQuery.limit(config.numRecentEvents);
      }

      // Fetch session metadata and events in parallel (1 RTT instead of 2)
      const [{ data: sessionData, error: sErr }, { data: eventRows, error: eErr }] =
        await Promise.all([
          this.supabase.from("sessions").select("*").eq("id", sessionId).maybeSingle(),
          eventsQuery,
        ]);

      if (sErr || !sessionData) {
        return undefined;
      }

      // Verify ownership before returning any events
      if (userId) {
        const allowedIds = userId
          .split(",")
          .map((u) => u.trim().toLowerCase())
          .filter(Boolean);
        const recordUserId = (sessionData.user_id || "").toLowerCase();
        if (allowedIds.length > 0 && !allowedIds.includes(recordUserId)) {
          return undefined;
        }
      }

      this.knownSessionIds.add(sessionData.id);

      if (eErr) {
        console.error("[SupabaseSessionService] Error fetching events:", eErr);
      }

      const adkEvents: Event[] = [];
      const rawEvents: any[] = [];

      for (const row of eventRows || []) {
        const raw = row.event_data || {};
        const tsMs = row.timestamp ? new Date(row.timestamp).getTime() : Date.now();
        const invId = row.invocation_id || raw.invocationId;

        if (isTraceEvent(raw)) {
          rawEvents.push({
            ...raw,
            id: row.id || raw.id,
            invocationId: invId,
            timestamp: typeof raw.timestamp === "number" ? raw.timestamp : tsMs,
          });
          continue;
        }

        const evt = normalizeEventForADK(raw);
        const hydratedEvent: Event = {
          id: row.id || evt.id,
          invocationId: invId,
          timestamp: tsMs,
          ...evt,
        };
        adkEvents.push(hydratedEvent);
        rawEvents.push(hydratedEvent);
      }

      const updateTimeMs = sessionData.update_time
        ? new Date(sessionData.update_time).getTime()
        : Date.now();

      const session = createSession({
        id: sessionData.id,
        appName: sessionData.app_name || appName || "MapsenseADK",
        userId: sessionData.user_id || userId || "",
        state: sessionData.state || {},
        events: adkEvents,
        lastUpdateTime: updateTimeMs,
      });

      return { session, rawEvents };
    } catch (err) {
      console.error("[SupabaseSessionService] getSessionWithRawEvents exception:", err);
      return undefined;
    }
  }

  async getSession(request: GetSessionRequest): Promise<Session | undefined> {
    const res = await this.getSessionWithRawEvents(request);
    return res?.session;
  }

  async listSessions({
    appName,
    userId,
    limit,
    offset,
    page,
    order = "desc",
  }: ListSessionsRequest): Promise<ListSessionsResponse> {
    try {
      const useExactCount = limit !== undefined;
      let query = this.supabase
        .from("sessions")
        .select(
          "id, app_name, user_id, state, update_time",
          useExactCount ? { count: "exact" } : undefined,
        );

      if (appName) {
        query = query.eq("app_name", appName);
      }

      if (userId) {
        const ids = userId
          .split(",")
          .map((u) => u.trim())
          .filter(Boolean);
        if (ids.length > 1) {
          query = query.in("user_id", ids);
        } else if (ids.length === 1) {
          query = query.eq("user_id", ids[0]);
        }
      }

      query = query.order("update_time", { ascending: order === "asc" });

      if (limit !== undefined) {
        const from = offset || 0;
        query = query.range(from, from + limit - 1);
      }

      const { data, count, error } = await query;

      const totalItems = count ?? (data ? data.length : 0);
      const effectiveLimit = limit !== undefined ? limit : totalItems;
      const totalPages = effectiveLimit === 0 ? 0 : Math.ceil(totalItems / effectiveLimit);
      const effectivePage = page !== undefined ? page : 1;

      if (error) {
        console.error("[SupabaseSessionService] Error listing sessions:", error);
        return {
          sessions: [],
          page: effectivePage,
          limit: effectiveLimit,
          totalItems: 0,
          totalPages: 0,
        };
      }

      const sessions: Session[] = (data || []).map((s: any) =>
        createSession({
          id: s.id,
          appName: s.app_name,
          userId: s.user_id,
          state: s.state || {},
          events: [],
          lastUpdateTime: s.update_time ? new Date(s.update_time).getTime() : Date.now(),
        }),
      );

      return {
        sessions,
        page: effectivePage,
        limit: effectiveLimit,
        totalItems,
        totalPages,
      };
    } catch (err) {
      console.error("[SupabaseSessionService] listSessions exception:", err);
      return {
        sessions: [],
        page: 1,
        limit: 0,
        totalItems: 0,
        totalPages: 0,
      };
    }
  }

  async deleteSession({
    sessionId,
    skipLayers = false,
  }: ExtendedDeleteSessionRequest): Promise<void> {
    this.knownSessionIds.delete(sessionId);
    try {
      const ops: PromiseLike<any>[] = [
        this.supabase.from("events").delete().eq("session_id", sessionId),
        this.supabase.from("sessions").delete().eq("id", sessionId),
      ];
      if (!skipLayers) {
        ops.push(this.supabase.from("session_layers").delete().eq("session_id", sessionId));
      }
      await Promise.all(ops);
    } catch (err) {
      console.error("[SupabaseSessionService] deleteSession exception:", err);
    }
  }

  async deleteAllSessionsForUser(userIds: string[], skipLayers = false): Promise<void> {
    const cleanIds = userIds.map((id) => id.trim()).filter(Boolean);
    if (cleanIds.length === 0) return;
    this.knownSessionIds.clear();
    try {
      const ops: PromiseLike<any>[] = [
        this.supabase.from("events").delete().in("user_id", cleanIds),
        this.supabase.from("sessions").delete().in("user_id", cleanIds),
      ];
      if (!skipLayers) {
        ops.push(this.supabase.from("session_layers").delete().in("user_id", cleanIds));
      }
      await Promise.all(ops);
    } catch (err) {
      console.error("[SupabaseSessionService] deleteAllSessionsForUser exception:", err);
    }
  }

  private async ensureSessionRecord(session: Session, fallbackTimestamp: string): Promise<void> {
    if (this.knownSessionIds.has(session.id)) return;

    const { data: existingSession } = await this.supabase
      .from("sessions")
      .select("id")
      .eq("id", session.id)
      .maybeSingle();

    if (!existingSession) {
      const { error } = await this.supabase.from("sessions").insert({
        id: session.id,
        app_name: session.appName || "MapsenseADK",
        user_id: session.userId,
        state: session.state || {},
        create_time: fallbackTimestamp,
        update_time: fallbackTimestamp,
      });
      if (error && error.code !== "23505") {
        console.error("[SupabaseSessionService] Error ensuring session in Supabase:", error);
      }
    }
    this.knownSessionIds.add(session.id);
  }

  private buildEventRow(session: Session, event: Event | StoredTraceEventRecord) {
    const eventId = event.id || crypto.randomUUID().slice(0, 12);
    const invocationId = (event as any).invocationId || crypto.randomUUID();
    const eventTimestamp = event.timestamp
      ? new Date(event.timestamp).toISOString()
      : new Date().toISOString();

    const normalizedEvent = isTraceEvent(event) ? event : normalizeEventForADK(event);

    return {
      id: eventId,
      app_name: session.appName || "MapsenseADK",
      user_id: session.userId,
      session_id: session.id,
      invocation_id: invocationId,
      timestamp: eventTimestamp,
      event_data: normalizedEvent,
    };
  }

  /**
   * Persists multiple ADK and/or trace events for a session in a single batch HTTP call,
   * coalescing the `sessions.update_time` / `state` update into at most one call.
   */
  async appendEventsBatch({
    session,
    events,
    updateSession = true,
    updateState = true,
  }: {
    session: Session;
    events: Array<Event | StoredTraceEventRecord>;
    updateSession?: boolean;
    updateState?: boolean;
  }): Promise<void> {
    if (!events || events.length === 0) return;

    try {
      const rows = events.map((evt) => this.buildEventRow(session, evt));
      const latestTimestamp = rows[rows.length - 1].timestamp;

      await this.ensureSessionRecord(session, rows[0].timestamp);

      const sessionPatch: Record<string, any> = { update_time: latestTimestamp };
      if (updateState) {
        sessionPatch.state = session.state || {};
      }

      const [insertRes, sessionUpdateRes] = await Promise.all([
        this.supabase.from("events").insert(rows),
        updateSession
          ? this.supabase.from("sessions").update(sessionPatch).eq("id", session.id)
          : Promise.resolve({ error: null }),
      ]);

      let evtErr = insertRes.error;
      if (evtErr && evtErr.code === "23503") {
        // Session was externally deleted; recreate once and retry batch insert
        this.knownSessionIds.delete(session.id);
        await this.supabase.from("sessions").insert({
          id: session.id,
          app_name: session.appName || "MapsenseADK",
          user_id: session.userId,
          state: session.state || {},
          create_time: rows[0].timestamp,
          update_time: latestTimestamp,
        });
        this.knownSessionIds.add(session.id);
        const retryRes = await this.supabase.from("events").insert(rows);
        evtErr = retryRes.error;
      }

      if (evtErr && evtErr.code === "23505" && rows.length > 1) {
        // Fallback: insert rows individually so one duplicate id does not drop the batch
        for (const row of rows) {
          const singleRes = await this.supabase.from("events").insert(row);
          if (singleRes.error && singleRes.error.code !== "23505") {
            console.error("[SupabaseSessionService] Fallback single insert failed:", singleRes.error);
          }
        }
        evtErr = null;
      }

      if (evtErr) {
        console.error("[SupabaseSessionService] Error batch-persisting events:", evtErr);
      }
      if (sessionUpdateRes?.error) {
        console.error(
          "[SupabaseSessionService] Error updating session state in batch:",
          sessionUpdateRes.error,
        );
      }
    } catch (err) {
      console.error("[SupabaseSessionService] appendEventsBatch exception:", err);
    }
  }

  async appendEvent({ session, event }: AppendEventRequest): Promise<Event> {
    // Maintain ADK in-memory state on the session object
    await super.appendEvent({ session, event });
    await this.appendEventsBatch({ session, events: [event] });
    return event;
  }

  /**
   * Lightweight ownership check + single-batch insert for client-side
   * map actions and client-side failure traces (avoids loading full session history).
   */
  async persistClientTraceBatch({
    sessionId,
    appName = "MapsenseADK",
    userId,
    allowedUserIds,
    events,
    fallbackTitle,
    checkExistingInvocationUserEvent = false,
  }: {
    sessionId: string;
    appName?: string;
    userId: string;
    allowedUserIds: string[];
    events: Array<Event | StoredTraceEventRecord>;
    fallbackTitle?: string;
    checkExistingInvocationUserEvent?: boolean;
  }): Promise<{ ok: boolean; status: number; error?: string }> {
    if (!events || events.length === 0) {
      return { ok: true, status: 200 };
    }

    const { data: sessionRow, error: sErr } = await this.supabase
      .from("sessions")
      .select("id, user_id, state")
      .eq("id", sessionId)
      .maybeSingle();

    if (sErr) {
      console.error("[SupabaseSessionService] Session lookup failed in persistClientTraceBatch:", sErr);
    }

    let ownerUserId = userId;
    let sessionState = sessionRow?.state || {};

    if (sessionRow) {
      const normalizedAllowed = allowedUserIds.map((u) => u.trim().toLowerCase()).filter(Boolean);
      const recordOwner = (sessionRow.user_id || "").trim().toLowerCase();
      if (normalizedAllowed.length > 0 && recordOwner && !normalizedAllowed.includes(recordOwner)) {
        return { ok: false, status: 403, error: "Forbidden" };
      }
      ownerUserId = sessionRow.user_id || userId;
      this.knownSessionIds.add(sessionId);
    } else {
      const nowIso = new Date().toISOString();
      sessionState = fallbackTitle ? { title: fallbackTitle } : {};
      const { error: createErr } = await this.supabase.from("sessions").insert({
        id: sessionId,
        app_name: appName,
        user_id: ownerUserId,
        state: sessionState,
        create_time: nowIso,
        update_time: nowIso,
      });
      if (createErr && createErr.code !== "23505") {
        console.error("[SupabaseSessionService] Failed creating session for client trace:", createErr);
      }
      this.knownSessionIds.add(sessionId);
    }

    let eventsToInsert = events;
    if (checkExistingInvocationUserEvent && sessionRow) {
      const userEvt = events.find((e) => (e as any).author === "user") as Event | undefined;
      if (userEvt?.invocationId) {
        const { data: existingInvRows } = await this.supabase
          .from("events")
          .select("id")
          .eq("session_id", sessionId)
          .eq("invocation_id", userEvt.invocationId)
          .limit(1);

        if (existingInvRows && existingInvRows.length > 0) {
          eventsToInsert = events.filter((e) => e !== userEvt);
        }
      }
    }

    if (eventsToInsert.length === 0) {
      return { ok: true, status: 200 };
    }

    const sessionStub = createSession({
      id: sessionId,
      appName,
      userId: ownerUserId,
      state: sessionState,
      events: [],
      lastUpdateTime: Date.now(),
    });

    await this.appendEventsBatch({
      session: sessionStub,
      events: eventsToInsert,
      updateSession: true,
      updateState: false,
    });

    return { ok: true, status: 200 };
  }
}

/**
 * Per-request buffered wrapper around any ADK BaseSessionService.
 *
 * 1. Caches the loaded/created `Session` in request scope so ADK Runner (and retries)
 *    never re-fetch `sessions` + `events` from Supabase multiple times in the same turn.
 * 2. Queues `appendEvent()` calls and flushes them in a single `appendEventsBatch()`
 *    at turn completion/failure (with an automatic safety flush every 12 events).
 */
export class TurnBufferedSessionService extends BaseSessionService {
  private base: BaseSessionService;
  private cachedSession: Session | undefined;
  private pendingEvents: Array<Event | StoredTraceEventRecord> = [];
  private hasStateDelta = false;
  private flushInFlight: Promise<void> | null = null;
  private readonly maxBufferSize: number;

  constructor(base: BaseSessionService, maxBufferSize = 12) {
    super();
    this.base = base;
    this.maxBufferSize = maxBufferSize;
  }

  async createSession(request: ExtendedCreateSessionRequest): Promise<Session> {
    const baseAny = this.base as any;
    const created =
      typeof baseAny.createSession === "function"
        ? await baseAny.createSession(request)
        : await this.base.createSession(request);
    this.cachedSession = created;
    return created;
  }

  async getSession(request: GetSessionRequest): Promise<Session | undefined> {
    if (this.cachedSession && this.cachedSession.id === request.sessionId) {
      return this.cachedSession;
    }
    const loaded = await this.base.getSession(request);
    if (loaded) {
      this.cachedSession = loaded;
    }
    return loaded;
  }

  async listSessions(request: ListSessionsRequest): Promise<ListSessionsResponse> {
    return this.base.listSessions(request);
  }

  async deleteSession(request: DeleteSessionRequest): Promise<void> {
    if (this.cachedSession?.id === request.sessionId) {
      this.cachedSession = undefined;
      this.pendingEvents = [];
    }
    return this.base.deleteSession(request);
  }

  async appendEvent({ session, event }: AppendEventRequest): Promise<Event> {
    if (event.partial) {
      return event;
    }

    // Update ADK in-memory session state and events array immediately
    await super.appendEvent({ session, event });
    this.cachedSession = session;

    if (event.actions?.stateDelta && Object.keys(event.actions.stateDelta).length > 0) {
      this.hasStateDelta = true;
    }

    this.pendingEvents.push(event);

    if (this.pendingEvents.length >= this.maxBufferSize) {
      await this.flush(session);
    }

    return event;
  }

  /**
   * Queues a trace / failure-trace / map-actions event in the same turn batch
   * WITHOUT adding it to `session.events` (keeps ADK LLM history clean).
   */
  enqueueTraceEvent(session: Session, traceEvent: StoredTraceEventRecord): void {
    this.cachedSession = session;
    this.pendingEvents.push(traceEvent);
  }

  async flush(explicitSession?: Session): Promise<void> {
    if (this.flushInFlight) {
      await this.flushInFlight;
      if (this.pendingEvents.length === 0) return;
    }

    const session = explicitSession || this.cachedSession;
    if (!session || this.pendingEvents.length === 0) return;

    const batch = this.pendingEvents.splice(0, this.pendingEvents.length);
    const shouldUpdateState = this.hasStateDelta;
    this.hasStateDelta = false;

    const runFlush = async () => {
      const baseAny = this.base as any;
      if (typeof baseAny.appendEventsBatch === "function") {
        await baseAny.appendEventsBatch({
          session,
          events: batch,
          updateSession: true,
          updateState: shouldUpdateState,
        });
      } else {
        for (const evt of batch) {
          if (isTraceEvent(evt)) continue;
          await this.base.appendEvent({ session, event: evt as Event });
        }
      }
    };

    this.flushInFlight = runFlush().finally(() => {
      this.flushInFlight = null;
    });

    await this.flushInFlight;
  }
}

export function createTurnSessionBuffer(base: BaseSessionService): TurnBufferedSessionService {
  return new TurnBufferedSessionService(base);
}

let cachedAdminSessionService: SupabaseSessionService | null = null;
let cachedAdminServiceClient: SupabaseClient | null = null;

/**
 * Returns a service-role backed SupabaseSessionService when an admin is
 * inspecting another user's account, so RLS never blocks reading target chats/traces.
 */
export function resolveEffectiveSessionService(
  base: BaseSessionService,
  adminClient: SupabaseClient | null | undefined,
): BaseSessionService {
  if (!adminClient || !(base instanceof SupabaseSessionService)) {
    return base;
  }
  if (!cachedAdminSessionService || cachedAdminServiceClient !== adminClient) {
    cachedAdminSessionService = new SupabaseSessionService(adminClient);
    cachedAdminServiceClient = adminClient;
  }
  return cachedAdminSessionService;
}
