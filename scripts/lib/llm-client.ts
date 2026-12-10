import crypto from "node:crypto";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import type { LlmConfig, LlmUsage } from "./types.ts";
import { getProviderPreset, inferProviderId, isProviderId } from "./providers.ts";

export interface ChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface ChatResult {
  content: string;
  usage: LlmUsage;
  model: string;
  rateLimited: boolean;
}

interface HttpResponseLike {
  ok: boolean;
  status: number;
  retryAfter: string | null;
  text: string;
}

export function loadDotEnv(rootDir = process.cwd()): Record<string, string> {
  const loaded: Record<string, string> = {};
  for (const name of [".env", ".env.local"]) {
    const filePath = path.join(rootDir, name);
    if (!fs.existsSync(filePath)) continue;
    const raw = fs.readFileSync(filePath, "utf8");
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed || trimmed.startsWith("#")) continue;
      const eq = trimmed.indexOf("=");
      if (eq === -1) continue;
      const key = trimmed.slice(0, eq).trim();
      let val = trimmed.slice(eq + 1).trim();
      if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
        val = val.slice(1, -1);
      }
      loaded[key] = val;
    }
  }
  return loaded;
}

/**
 * 取某个供应商的 Key：优先该供应商专属变量，缺失时回退通用 LLM_API_KEY。
 * 用于「检测可用模型」时按界面当前选择试连，不必先保存。
 */
export function resolveProviderApiKey(providerId: string, rootDir = process.cwd()): string {
  return pickProviderApiKey(providerId, loadDotEnv(rootDir));
}

function pickProviderApiKey(providerId: string, fileEnv: Record<string, string>): string {
  const preset = getProviderPreset(providerId);
  return (
    process.env[preset.keyEnv] ||
    fileEnv[preset.keyEnv] ||
    process.env.LLM_API_KEY ||
    fileEnv.LLM_API_KEY ||
    ""
  ).trim();
}

export function resolveLlmConfig(rootDir = process.cwd()): LlmConfig {
  const fileEnv = loadDotEnv(rootDir);
  const pick = (key: string, fallback: string) => process.env[key] || fileEnv[key] || fallback;
  const pickOptional = (key: string): string => process.env[key] ?? fileEnv[key] ?? "";

  // 供应商：显式 LLM_PROVIDER 优先；老配置没有该字段时按 Base URL 推断
  const explicitBase = pickOptional("LLM_BASE_URL").trim();
  const requestedProvider = pickOptional("LLM_PROVIDER").trim();
  const provider = isProviderId(requestedProvider)
    ? requestedProvider
    : inferProviderId(explicitBase);
  const preset = getProviderPreset(provider);

  // Key：先取该供应商专属变量，缺失时回退到通用的 LLM_API_KEY（兼容旧 .env）
  const apiKey = pickProviderApiKey(preset.id, fileEnv);

  const proxyUrl =
    process.env.LLM_PROXY_URL !== undefined
      ? process.env.LLM_PROXY_URL
      : fileEnv.LLM_PROXY_URL ||
        process.env.HTTPS_PROXY ||
        process.env.https_proxy ||
        process.env.HTTP_PROXY ||
        process.env.http_proxy ||
        "";

  return {
    provider: preset.id,
    // 留空则用供应商预设；填了则作为显式覆盖（如本地 Ollama、自建代理）
    baseUrl: (explicitBase || preset.baseUrl).replace(/\/+$/, ""),
    apiKey,
    fastModel: pick("LLM_FAST_MODEL", preset.fastModel),
    strongModel: pick("LLM_STRONG_MODEL", preset.strongModel),
    timeoutMs: parseInt(pick("LLM_TIMEOUT_MS", "120000"), 10),
    proxyUrl: proxyUrl.trim(),
  };
}

function parseRetryAfterMs(headerVal: string | null, attempt: number): number {
  if (headerVal) {
    const sec = Number(headerVal);
    if (!Number.isNaN(sec) && sec >= 0) {
      return Math.min(60000, Math.max(500, Math.round(sec * 1000)));
    }
    const dt = Date.parse(headerVal);
    if (!Number.isNaN(dt)) {
      return Math.min(60000, Math.max(500, dt - Date.now()));
    }
  }
  const base = Math.min(30000, 1000 * 2 ** attempt);
  return base + Math.floor(Math.random() * 400);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function formatFetchError(err: unknown): Error {
  const e = err as Error & { cause?: { code?: string; message?: string } };
  if (e?.cause) {
    const detail = [e.cause.code, e.cause.message].filter(Boolean).join(": ");
    if (detail) return new Error(`${e.message} (${detail})`);
  }
  return e instanceof Error ? e : new Error(String(err));
}

/**
 * 零依赖 HTTP/HTTPS 请求封装：
 * - 未配置代理，或当前 Node 24 进程已启用原生 `NODE_USE_ENV_PROXY=1` 且环境变量与 proxyUrl 一致时：
 *   直接走 Node 24 内置 undici `fetch()`（自带连接池复用、ALPN 与标准 SSE 分块解析，稳定性与速度最高）
 * - 否则回退到原生 HTTP CONNECT 隧道（并保护已收到 `data: [DONE]` 后的连接关闭不被误判为 aborted）
 */
async function sendHttpRequest(
  targetUrl: string,
  options: { method: "GET" | "POST"; headers: Record<string, string>; body?: string; timeoutMs: number },
  proxyUrl?: string
): Promise<HttpResponseLike> {
  const nativeProxyReady =
    Boolean(proxyUrl) &&
    process.env.NODE_USE_ENV_PROXY === "1" &&
    (process.env.HTTPS_PROXY === proxyUrl || process.env.HTTP_PROXY === proxyUrl);

  if (!proxyUrl || nativeProxyReady) {
    try {
      const res = await fetch(targetUrl, {
        method: options.method,
        headers: options.headers,
        body: options.body,
        signal: AbortSignal.timeout(options.timeoutMs),
      });
      const text = await res.text();
      return {
        ok: res.ok,
        status: res.status,
        retryAfter: res.headers.get("retry-after"),
        text,
      };
    } catch (err) {
      throw formatFetchError(err);
    }
  }

  const target = new URL(targetUrl);
  const proxy = new URL(proxyUrl);
  const targetPort = Number(target.port) || (target.protocol === "https:" ? 443 : 80);
  const proxyPort = Number(proxy.port) || (proxy.protocol === "https:" ? 443 : 80);
  const proxyAuth =
    proxy.username || proxy.password
      ? "Basic " +
        Buffer.from(`${decodeURIComponent(proxy.username)}:${decodeURIComponent(proxy.password)}`).toString("base64")
      : "";

  return new Promise<HttpResponseLike>((resolve, reject) => {
    let settled = false;
    let cleanup: (() => void) | null = null;
    const finish = (fn: () => void) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      fn();
    };
    const timer = setTimeout(() => {
      if (cleanup) {
        try {
          cleanup();
        } catch {
          // ignore
        }
      }
      finish(() => reject(new Error(`请求超时（>${options.timeoutMs}ms，经代理 ${proxyUrl}）`)));
    }, options.timeoutMs);

    const handleResponse = (res: http.IncomingMessage) => {
      const chunks: Buffer[] = [];
      const resolveBody = () => {
        const status = res.statusCode ?? 0;
        const ra = res.headers["retry-after"];
        finish(() =>
          resolve({
            ok: status >= 200 && status < 300,
            status,
            retryAfter: Array.isArray(ra) ? ra[0] : ra || null,
            text: Buffer.concat(chunks).toString("utf8"),
          })
        );
      };
      res.on("data", (c: Buffer) => chunks.push(c));
      res.on("end", resolveBody);
      res.on("error", (err) => {
        // 若 SSE 流已完整收到 [DONE] 后上游提前断开连接，视为成功而非 aborted
        const partial = Buffer.concat(chunks).toString("utf8");
        if (partial.includes("data: [DONE]") || (res.statusCode === 200 && partial.trim().endsWith("}"))) {
          resolveBody();
          return;
        }
        finish(() => reject(err));
      });
    };

    const reqHeaders: Record<string, string> = { ...options.headers };
    const bodyBuf = options.body ? Buffer.from(options.body, "utf8") : null;
    if (bodyBuf) {
      reqHeaders["Content-Length"] = String(bodyBuf.length);
    }

    if (target.protocol === "http:") {
      if (proxyAuth) reqHeaders["Proxy-Authorization"] = proxyAuth;
      const req = http.request(
        {
          host: proxy.hostname,
          port: proxyPort,
          method: options.method,
          path: targetUrl,
          headers: { ...reqHeaders, Host: target.host },
        },
        handleResponse
      );
      req.on("error", (err) => finish(() => reject(new Error(`代理连接失败 (${proxyUrl}): ${err.message}`))));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
      return;
    }

    // HTTPS 目标：通过代理建立 CONNECT 隧道后再执行 TLS 握手
    const connectHeaders: Record<string, string> = { Host: `${target.hostname}:${targetPort}` };
    if (proxyAuth) connectHeaders["Proxy-Authorization"] = proxyAuth;

    const connectReq = http.request({
      host: proxy.hostname,
      port: proxyPort,
      method: "CONNECT",
      path: `${target.hostname}:${targetPort}`,
      headers: connectHeaders,
    });
    cleanup = () => connectReq.destroy();

    connectReq.on("connect", (proxyRes, socket) => {
      if (proxyRes.statusCode !== 200) {
        socket.destroy();
        finish(() => reject(new Error(`代理 CONNECT 失败 (${proxyUrl}): HTTP ${proxyRes.statusCode}`)));
        return;
      }

      const req = https.request(
        {
          hostname: target.hostname,
          port: targetPort,
          path: `${target.pathname}${target.search}`,
          method: options.method,
          headers: { Host: target.host, Connection: "close", ...reqHeaders },
          agent: false,
          socket,
          servername: target.hostname,
        } as https.RequestOptions,
        handleResponse
      );
      cleanup = () => {
        req.destroy();
        socket.destroy();
      };
      req.on("error", (err) => finish(() => reject(new Error(`代理 HTTPS 请求失败: ${err.message}`))));
      if (bodyBuf) req.write(bodyBuf);
      req.end();
    });

    connectReq.on("error", (err) => finish(() => reject(new Error(`无法连接本地代理 (${proxyUrl}): ${err.message}`))));
    connectReq.end();
  });
}

function parseSseOrJsonCompletion(rawBody: string, fallbackModel: string): {
  content: string;
  finishReason: string;
  usage: LlmUsage;
  model: string;
} {
  const trimmed = rawBody.trim();
  // 兼容标准 JSON 响应（包括测试 mock 或忽略 stream:true 的端点）
  if (trimmed.startsWith("{")) {
    const parsed = JSON.parse(trimmed) as {
      choices?: Array<{ finish_reason?: string; message?: { content?: string } }>;
      usage?: Partial<LlmUsage>;
      model?: string;
    };
    const choice = parsed.choices?.[0];
    const prompt_tokens = parsed.usage?.prompt_tokens ?? 0;
    const completion_tokens = parsed.usage?.completion_tokens ?? 0;
    return {
      content: typeof choice?.message?.content === "string" ? choice.message.content : "",
      finishReason: choice?.finish_reason || "",
      usage: {
        prompt_tokens,
        completion_tokens,
        total_tokens: parsed.usage?.total_tokens ?? prompt_tokens + completion_tokens,
      },
      model: parsed.model || fallbackModel,
    };
  }

  // 解析 OpenAI SSE 流式分片（data: {...}\n\n）
  let content = "";
  let finishReason = "";
  let model = fallbackModel;
  let usage: LlmUsage = { prompt_tokens: 0, completion_tokens: 0, total_tokens: 0 };

  for (const line of rawBody.split(/\r?\n/)) {
    const s = line.trim();
    if (!s.startsWith("data:")) continue;
    const data = s.slice(5).trim();
    if (!data || data === "[DONE]") continue;
    try {
      const chunk = JSON.parse(data) as {
        model?: string;
        choices?: Array<{ finish_reason?: string | null; delta?: { content?: string | null } }>;
        usage?: Partial<LlmUsage>;
      };
      if (chunk.model) model = chunk.model;
      const c0 = chunk.choices?.[0];
      if (c0?.delta?.content) content += c0.delta.content;
      if (c0?.finish_reason) finishReason = c0.finish_reason;
      if (chunk.usage) {
        const p = chunk.usage.prompt_tokens ?? usage.prompt_tokens;
        const c = chunk.usage.completion_tokens ?? usage.completion_tokens;
        usage = {
          prompt_tokens: p,
          completion_tokens: c,
          total_tokens: chunk.usage.total_tokens ?? p + c,
        };
      }
    } catch {
      // ignore malformed SSE chunk
    }
  }
  return { content, finishReason, usage, model };
}

export class LlmClient {
  private readonly config: LlmConfig;
  private readonly sessionId: string;

  constructor(config: LlmConfig) {
    this.config = config;
    this.sessionId = crypto.randomUUID();
  }

  private buildHeaders(extra: Record<string, string> = {}): Record<string, string> {
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.config.apiKey}`,
      ...extra,
    };
    if (this.config.baseUrl.toLowerCase().includes("opencode.ai")) {
      headers["x-opencode-session"] = this.sessionId;
    }
    return headers;
  }

  private missingKeyMessage(): string {
    const preset = getProviderPreset(this.config.provider);
    return `缺少 ${preset.label} 的 API Key：请在「接口与模型」中填写，或在 .env 中设置 ${preset.keyEnv}（也兼容通用变量 LLM_API_KEY）`;
  }

  async listModels(): Promise<string[]> {
    if (!this.config.apiKey) {
      throw new Error(this.missingKeyMessage());
    }
    const url = `${this.config.baseUrl}/models`;
    let lastErr: unknown;
    for (let attempt = 0; attempt <= 2; attempt += 1) {
      try {
        const res = await sendHttpRequest(
          url,
          {
            method: "GET",
            headers: this.buildHeaders(),
            timeoutMs: Math.min(30000, this.config.timeoutMs),
          },
          this.config.proxyUrl
        );
        if (!res.ok) {
          throw new Error(`GET ${url} failed (${res.status}): ${res.text.slice(0, 300)}`);
        }
        const json = JSON.parse(res.text) as { data?: Array<{ id?: string }> };
        return (json.data || []).map((m) => m.id || "").filter(Boolean);
      } catch (err) {
        lastErr = err;
        const msg = (err as Error).message || String(err);
        if (attempt >= 2 || /failed \(40[0134]\)/.test(msg)) throw err;
        await sleep(800 * (attempt + 1));
      }
    }
    throw lastErr;
  }

  async chatCompletion(
    messages: ChatMessage[],
    options: { model?: string; temperature?: number; maxTokens?: number; maxRetries?: number } = {}
  ): Promise<ChatResult> {
    if (!this.config.apiKey) {
      throw new Error(this.missingKeyMessage());
    }
    const model = options.model || this.config.fastModel;
    const maxRetries = options.maxRetries ?? 5;
    const url = `${this.config.baseUrl}/chat/completions`;
    let rateLimited = false;
    // 少数 OpenAI 兼容端点不认 stream_options，首次 400 时自动去掉该字段重试
    let includeStreamUsage = true;
    // 推理型模型（如 deepseek-v4.1-flash / deepseek-v4-pro / deepseek-reasoner）会先消耗思考链 token，过小的 max_tokens 会导致 content 为空
    let effectiveMaxTokens = Math.max(options.maxTokens ?? 4096, 3072);

    for (let attempt = 0; attempt <= maxRetries; attempt += 1) {
      try {
        const res = await sendHttpRequest(
          url,
          {
            method: "POST",
            headers: this.buildHeaders({ "Content-Type": "application/json" }),
            body: JSON.stringify({
              model,
              messages,
              temperature: options.temperature ?? 0.2,
              max_tokens: effectiveMaxTokens,
              stream: true,
              ...(includeStreamUsage ? { stream_options: { include_usage: true } } : {}),
            }),
            timeoutMs: this.config.timeoutMs,
          },
          this.config.proxyUrl
        );

        const rawBody = res.text;
        if (res.status === 400 && includeStreamUsage && /stream_options/i.test(rawBody)) {
          includeStreamUsage = false;
          process.stderr.write(`[llm-retry] ${model} 端点不接受 stream_options，已去掉该字段重试\n`);
          continue;
        }
        if (res.status === 429 || (res.status >= 500 && res.status <= 504)) {
          if (res.status === 429) rateLimited = true;
          if (attempt < maxRetries) {
            const waitMs = parseRetryAfterMs(res.retryAfter, attempt);
            await sleep(waitMs);
            continue;
          }
          throw new Error(`HTTP ${res.status} after ${maxRetries} retries: ${rawBody.slice(0, 300)}`);
        }

        if (!res.ok) {
          throw new Error(`HTTP ${res.status}: ${rawBody.slice(0, 400)}`);
        }

        const parsed = parseSseOrJsonCompletion(rawBody, model);
        const content = parsed.content;
        if (typeof content !== "string" || !content.trim()) {
          if (parsed.finishReason === "length" && effectiveMaxTokens < 12288) {
            const nextTokens = Math.min(12288, effectiveMaxTokens * 2);
            process.stderr.write(
              `[llm-retry] ${model} 思考链耗尽 max_tokens=${effectiveMaxTokens}，自动扩容至 ${nextTokens} 重试\n`
            );
            effectiveMaxTokens = nextTokens;
          }
          throw new Error("empty completion content from API");
        }
        return { content, usage: parsed.usage, model: parsed.model, rateLimited };
      } catch (err) {
        const isLast = attempt >= maxRetries;
        const msg = (err as Error).message || String(err);
        if (isLast || /^HTTP 40[0134]/.test(msg)) {
          throw err;
        }
        const waitMs = parseRetryAfterMs(null, attempt);
        process.stderr.write(`[llm-retry] ${model} 第 ${attempt + 1}/${maxRetries} 次重试（${waitMs}ms 后）：${msg}\n`);
        await sleep(waitMs);
      }
    }
    throw new Error("unreachable retry exit");
  }
}
