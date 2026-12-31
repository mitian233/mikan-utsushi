import { findGroupTarget, managementRequest, managementResponse } from "./management";
import { parseQueryResponse, queryPath, readBoundedJson } from "./query";
import type { QQAccessTokenResponse, QQBotClientOptions, QQGroupAdminRequest, QQMessageTarget, QQQueryRequest, QQSendResult } from "./types";

const DEFAULT_API_BASE = "https://api.bot.qq.com";
const DEFAULT_TOKEN_URL = "https://bots.qq.com/app/getAppAccessToken";
const DEFAULT_REQUEST_TIMEOUT_MS = 10_000;

interface CachedToken {
  value: string;
  expiresAt: number;
}

class QQTokenError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
  }
}

export class QQBotClient {
  private readonly fetchFn: typeof fetch;
  private readonly apiBase: string;
  private readonly tokenUrl: string;
  private readonly requestTimeoutMs: number;
  private cachedToken: CachedToken | undefined;

  constructor(private readonly options: QQBotClientOptions) {
    this.fetchFn = options.fetchFn ?? globalThis.fetch.bind(globalThis);
    this.apiBase = (options.apiBase ?? DEFAULT_API_BASE).replace(/\/$/, "");
    this.tokenUrl = options.tokenUrl ?? DEFAULT_TOKEN_URL;
    this.requestTimeoutMs = options.requestTimeoutMs ?? DEFAULT_REQUEST_TIMEOUT_MS;
  }

  async query(request: QQQueryRequest, signal?: AbortSignal): Promise<Record<string, unknown>> {
    if (signal?.aborted) return { error: "qq_aborted" };
    try {
      const path = queryPath(request);
      if (!path) return { error: "qq_invalid_request" };
      const token = await this.getAccessToken(signal);
      signal?.throwIfAborted();
      return await this.fetchWithTimeout(this.apiBase + path, {
        method: "GET",
        redirect: "manual",
        headers: { Authorization: `QQBot ${token}` },
      }, signal, response => parseQueryResponse(request.action, response));
    } catch (error) {
      if (signal?.aborted) return { error: "qq_aborted" };
      if (error instanceof QQTokenError) return { error: "qq_auth_failed" };
      if (error instanceof URIError) return { error: "qq_invalid_request" };
      return { error: isTimeoutError(error) ? "qq_timeout" : "qq_query_failed" };
    }
  }

  async resolveGroupTarget(targetId: string, kind: "join" | "blacklist", username: string, signal?: AbortSignal) {
    if (signal?.aborted) return { error: "qq_aborted" };
    try {
      return await findGroupTarget(targetId, kind, username, async path => {
        signal?.throwIfAborted();
        const token = await this.getAccessToken(signal);
        signal?.throwIfAborted();
        return this.fetchWithTimeout(this.apiBase + path, {
          method: "GET", redirect: "manual", headers: { Authorization: `QQBot ${token}` },
        }, signal, async response => ({
          status: response.status, data: await readBoundedJson(response).catch(() => null),
        }));
      });
    } catch (error) {
      if (signal?.aborted) return { error: "qq_aborted" };
      if (error instanceof QQTokenError) return { error: "qq_auth_failed" };
      return { error: isTimeoutError(error) ? "qq_timeout" : "qq_incomplete_list" };
    }
  }

  async manage(request: QQGroupAdminRequest, signal?: AbortSignal, beforeDispatch?: () => boolean): Promise<Record<string, unknown>> {
    if (signal?.aborted) return { error: "qq_aborted" };
    let dispatched = false;
    try {
      const action = request.action;
      const operation = managementRequest(request);
      if (!operation) return { error: "qq_invalid_request" };
      const token = await this.getAccessToken(signal);
      signal?.throwIfAborted();
      if (beforeDispatch && beforeDispatch() !== true) return { error: "qq_dispatch_blocked" };
      signal?.throwIfAborted();
      dispatched = true;
      return await this.fetchWithTimeout(this.apiBase + operation.path, {
        method: operation.method, redirect: "manual", body: operation.body,
        headers: { Authorization: `QQBot ${token}`, "Content-Type": "application/json" },
      }, signal, response => managementResponse(action, response));
    } catch (error) {
      if (dispatched) return { error: "qq_outcome_unknown" };
      if (signal?.aborted) return { error: "qq_aborted" };
      if (error instanceof QQTokenError) return { error: "qq_auth_failed" };
      if (error instanceof URIError) return { error: "qq_invalid_request" };
      return { error: isTimeoutError(error) ? "qq_timeout" : "qq_dispatch_blocked" };
    }
  }

  async sendText(target: QQMessageTarget, content: string, signal?: AbortSignal, beforeDispatch?: () => boolean): Promise<QQSendResult> {
    if (target.sequence !== undefined && (!Number.isSafeInteger(target.sequence) || target.sequence < 1)) throw new Error("Invalid QQ message sequence");
    if (target.scope === "group" && !beforeDispatch && /<\s*qqbot-at-everyone\b|@everyone|<\s*@all\s*>/i.test(content)) return { outcome: "failed", status: 0 };
    if (signal?.aborted) return { outcome: "failed", status: 0 };
    let token: string;
    try {
      token = await this.getAccessToken(signal);
    } catch (error) {
      if (error instanceof QQTokenError) return { outcome: "failed", status: error.status };
      // Token acquisition happens before the QQ message request is dispatched.
      // Never turn this into an unknown delivery barrier.
      return { outcome: "failed", status: 0 };
    }
    const path = target.scope === "group"
      ? `/v2/groups/${encodeURIComponent(target.targetId)}/messages`
      : `/v2/users/${encodeURIComponent(target.targetId)}/messages`;

    const body: Record<string, unknown> = {
      content,
      msg_type: 0,
    };
    if (target.replyTo) body.msg_id = target.replyTo;
    if (target.sequence !== undefined) body.msg_seq = target.sequence;
    if (target.quoteTo) body.message_reference = { message_id: target.quoteTo };

    try {
      signal?.throwIfAborted();
      if (beforeDispatch && beforeDispatch() !== true) return { outcome: "failed", status: 0 };
      signal?.throwIfAborted();
    } catch {
      return { outcome: "failed", status: 0 };
    }
    try {
      const { response, payload } = await this.fetchWithTimeout(`${this.apiBase}${path}`, {
        method: "POST",
        redirect: "manual",
        headers: {
          Authorization: `QQBot ${token}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }, signal, async (response) => ({
        response,
        payload: response.ok ? await readBoundedJson(response) as { id?: unknown; ext_info?: { ref_idx?: unknown } } : undefined,
      }));

      if (!response.ok) return { outcome: "failed", status: response.status };
      const refIdx = payload?.ext_info?.ref_idx;
      return {
        outcome: "sent",
        ...(typeof payload?.id === "string" && payload.id.length > 0 ? { messageId: payload.id } : {}),
        ...(typeof refIdx === "string" && refIdx.length >= 1 && refIdx.length <= 256 ? { refIdx } : {}),
      };
    } catch (error) {
      return { outcome: "unknown", reason: isTimeoutError(error) ? "timeout" : "transport" };
    }
  }

  private async getAccessToken(signal?: AbortSignal): Promise<string> {
    if (this.cachedToken && this.cachedToken.expiresAt > Date.now()) {
      return this.cachedToken.value;
    }

    let response: Response;
    let payload: QQAccessTokenResponse | undefined;
    try {
      const result = await this.fetchWithTimeout(this.tokenUrl, {
        method: "POST",
        redirect: "manual",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          appId: this.options.appId,
          clientSecret: this.options.appSecret,
        }),
      }, signal, async (response) => ({
        response,
        payload: response.ok ? await readBoundedJson(response, 16 * 1024) as QQAccessTokenResponse : undefined,
      }));
      response = result.response;
      payload = result.payload;
    } catch (error) {
      if (isTimeoutError(error)) throw error;
      throw new QQTokenError(0, "QQ token request failed");
    }

    if (!response.ok) {
      throw new QQTokenError(response.status, `QQ token API failed with status ${response.status}`);
    }

    if (!payload?.access_token || !payload.expires_in) {
      throw new QQTokenError(0, "QQ token API returned an invalid response");
    }

    this.cachedToken = {
      value: payload.access_token,
      expiresAt: Date.now() + Math.max(payload.expires_in - 60, 1) * 1000,
    };
    return this.cachedToken.value;
  }

  private async fetchWithTimeout<T = Response>(
    input: RequestInfo | URL,
    init: RequestInit,
    signal: AbortSignal | undefined,
    parse: (response: Response) => Promise<T> = async (response) => response as T,
  ): Promise<T> {
    const controller = new AbortController();
    const timeoutError = new DOMException("QQ request timed out", "TimeoutError");
    let rejectDeadline: (reason: unknown) => void = () => undefined;
    const abortFromCaller = () => {
      const reason = signal?.reason ?? new DOMException("QQ request aborted", "AbortError");
      controller.abort(reason);
      rejectDeadline(reason);
    };
    const deadline = new Promise<never>((_, reject) => { rejectDeadline = reject; });
    if (signal?.aborted) abortFromCaller();
    else signal?.addEventListener("abort", abortFromCaller, { once: true });
    const timeout = setTimeout(() => {
      controller.abort(timeoutError);
      rejectDeadline(timeoutError);
    }, this.requestTimeoutMs);
    try {
      const response = await Promise.race([
        this.fetchFn(input, { ...init, signal: controller.signal }),
        deadline,
      ]);
      return await Promise.race([parse(response), deadline]);
    } finally {
      clearTimeout(timeout);
      signal?.removeEventListener("abort", abortFromCaller);
    }
  }
}

function isTimeoutError(error: unknown): boolean {
  return error instanceof DOMException && (error.name === "TimeoutError" || error.name === "AbortError");
}
