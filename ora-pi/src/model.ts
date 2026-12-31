import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stream } from "@earendil-works/pi-ai/api/openai-responses";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Config } from "./config.ts";
import { ModelTransport, type NetworkReport } from "./transport.ts";

export interface Engine {
  transport?: ModelTransport;
  model: Model<"openai-responses">;
  stream: StreamFn;
  ready: boolean;
  redact(text: string): string;
}

export interface ModelResponse {
  network?: NetworkReport;
  purpose: "agent" | "compact";
  response_id: string | null;
  response_model: string | null;
  service_tier: string | null;
  total_tokens: number | null;
  stop_reason: AssistantMessage["stopReason"];
  tool_call_ids: string[];
}

// Pi 会重新计算 totalTokens，且无用量时初始化为 0。只取服务端实际返回的字段，
// 每个流结束时结算一次，既不累加重复分块，也不缓存正文、推理内容或请求头。
export function responseTracker(purpose: ModelResponse["purpose"], transport?: ModelTransport) {
  let id: string | null = null;
  let model: string | null = null;
  let tier: string | null = null;
  let tokens: number | null = null;
  return {
    observe(data: unknown) {
      if (!data || typeof data !== "object") return;
      // Responses 流的创建、完成和中断事件把服务端统计放在 response 内。
      if (!("response" in data) || !data.response) return;
      const chunk = data.response as { id?: unknown; model?: unknown; service_tier?: unknown; usage?: { total_tokens?: unknown } | null };
      if (typeof chunk.id === "string" && chunk.id.trim()) id ??= chunk.id;
      if (typeof chunk.model === "string" && chunk.model.trim()) model ??= chunk.model;
      // Fast 可能由服务端降档。只记响应中的实际等级，缺报时保留 null。
      if (typeof chunk.service_tier === "string" && chunk.service_tier.trim()) tier = chunk.service_tier;
      const total = chunk.usage?.total_tokens;
      if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) tokens = total;
    },
    finish(message: AssistantMessage): ModelResponse {
      const result = {
        ...(transport?.report ? { network: { ...transport.report } } : {}),
        purpose, response_id: id, response_model: model, service_tier: tier,
        total_tokens: tokens, stop_reason: message.stopReason,
        tool_call_ids: message.content.flatMap(part => part.type === "toolCall" ? [part.id] : []),
      };
      // 一个指令可能包含多轮工具请求，下一次断流时不能沿用上一轮的 ID 或用量。
      id = model = tier = tokens = null;
      return result;
    },
  };
}

// 显式环境变量只覆盖本次启动。沿用 ORA 的用户级目录顺序，只读取 OpenAI 条目，
// 不把本地凭据写入进程环境，以免启动仿真窗口时被子进程继承。
export function credential(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.OPENAI_API_KEY?.trim();
  if (override) return override;
  const base = env.ORA_CONFIG_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ora");
  const path = join(base.replace(/^~(?=\/|$)/, () => homedir()), "pi-auth.json");
  try {
    const entry = JSON.parse(readFileSync(path, "utf8"))?.["ora:OPENAI_API_KEY"];
    return entry?.type === "api_key" && typeof entry.key === "string" ? entry.key.trim() : "";
  } catch (error) {
    // 首次安装可无凭据运行本地工具。解析异常可能带有原文片段，禁止把底层错误透传到终端。
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "";
    throw new Error("无法读取 ORA 的 pi-auth.json，请检查文件权限和 JSON 格式，或设置 OPENAI_API_KEY。");
  }
}

export function openAI(config: Config, apiKey = credential(), fetch?: typeof globalThis.fetch): Engine {
  const cfg = config.openai;
  // 离线回放可注入纯本地 fetch。生产会话和历史摘要共用同一条代理连接。
  const transport = fetch ? undefined : new ModelTransport(cfg);
  const model: Engine["model"] = {
    provider: "openai", api: "openai-responses", baseUrl: cfg.base_url,
    id: cfg.model, name: cfg.model, input: ["text", "image"], reasoning: true,
    contextWindow: cfg.context_window, maxTokens: cfg.max_output_tokens,
    // 保留本体原有的 system 角色、工具声明与回执配对。由 Pi 按 OpenAI 协议发送图片和流式用量。
    compat: { supportsDeveloperRole: false, supportsStrictMode: true },
    // 此字段仅为 Pi 模型描述所需，不把本地占位费率用于账单统计。
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return {
    model, transport, ready: Boolean(apiKey),
    redact: text => apiKey ? text.replaceAll(apiKey, "[已隐藏]") : text,
    stream(_, context, options) {
      if (transport) transport.report = undefined;
      if (!apiKey) throw new Error("未设置 OPENAI_API_KEY。请在 ORA 的 pi-auth.json 或环境变量中配置后重新启动。");
      // Responses 在 store=false 下随历史携带推理签名，工具回执配对由 Pi 处理。
      return stream(model, context, {
        apiKey, fetch: fetch ?? transport?.fetch, signal: options?.signal, maxTokens: options?.maxTokens ?? cfg.max_output_tokens,
        onProviderStreamEvent: options?.onProviderStreamEvent,
        timeoutMs: cfg.timeout_ms, maxRetries: 0, reasoningEffort: cfg.reasoning,
        serviceTier: cfg.service_tier,
        // 机器人工具有互斥的可选参数，保留原有 JSON Schema，避免服务端默认强制所有字段必填。
        onPayload(payload) {
          const body = payload as { tools?: { type: string; strict?: boolean }[]; reasoning?: { summary?: string } };
          for (const tool of body.tools ?? []) if (tool.type === "function") tool.strict = false;
          if (body.reasoning) delete body.reasoning.summary;
          return body;
        },
      });
    },
  };
}

// 与正式会话共用网络实现和密钥查找顺序。仅查询模型元数据，不生成内容或初始化机器人。
export async function checkNetwork(config: Config) {
  const key = credential();
  if (!key) throw new Error("联网检查需要 OPENAI_API_KEY 或 pi-auth.json。");
  const cfg = config.openai;
  const transport = new ModelTransport(cfg);
  try {
    const response = await transport.fetch(cfg.base_url + "/models/" + encodeURIComponent(cfg.model), {
      headers: { Authorization: "Bearer " + key },
    });
    if (!response.ok || (await response.json() as { id?: string }).id !== cfg.model) {
      throw new Error();
    }
    return transport.description + " · " + cfg.model + " · HTTP " + response.status
      + " · 首包 " + transport.report?.headers_ms + " ms · 连接 " + transport.report?.attempts + " 次";
  } catch {
    // 错误响应可能包含密钥片段或代理凭据。只保留传输阶段和状态码。
    const report = transport.report;
    const status = report?.status;
    const hint = status === 401 || status === 403 ? "请核对密钥和模型访问权限"
      : status === 404 ? "未找到所配置的模型" : status ? "未取得有效的模型信息" : "请检查代理与网络配置";
    throw new Error(transport.description + " · 联网检查失败，"
      + (report?.failure || (status ? "HTTP " + status + "，" : "") + hint));
  } finally {
    await transport.close();
  }
}
