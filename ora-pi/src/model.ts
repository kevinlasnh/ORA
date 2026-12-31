import { stream } from "@earendil-works/pi-ai/api/openai-completions";
import type { AssistantMessage, Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Config } from "./config.ts";

export interface Engine {
  model: Model<"openai-completions">;
  stream: StreamFn;
  ready: boolean;
  redact(text: string): string;
}

export interface ModelResponse {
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
export function responseTracker(purpose: ModelResponse["purpose"]) {
  let id: string | null = null;
  let model: string | null = null;
  let tier: string | null = null;
  let tokens: number | null = null;
  return {
    observe(data: unknown) {
      if (!data || typeof data !== "object") return;
      const chunk = data as { id?: unknown; model?: unknown; service_tier?: unknown; usage?: { total_tokens?: unknown } | null };
      if (typeof chunk.id === "string" && chunk.id.trim()) id ??= chunk.id;
      if (typeof chunk.model === "string" && chunk.model.trim()) model ??= chunk.model;
      // Fast 可能由服务端降档。只记响应中的实际等级，缺报时保留 null。
      if (typeof chunk.service_tier === "string" && chunk.service_tier.trim()) tier = chunk.service_tier;
      const total = chunk.usage?.total_tokens;
      if (typeof total === "number" && Number.isSafeInteger(total) && total >= 0) tokens = total;
    },
    finish(message: AssistantMessage): ModelResponse {
      const result = {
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

// 密钥仅由启动进程注入。没有密钥时保留本地工具和配置检查，不读取旧的授权文件。
export function credential(env: NodeJS.ProcessEnv = process.env): string {
  return env.OPENAI_API_KEY?.trim() ?? "";
}

export function openAI(config: Config, apiKey = credential(), fetch?: typeof globalThis.fetch): Engine {
  const cfg = config.openai;
  const model: Engine["model"] = {
    provider: "openai", api: "openai-completions", baseUrl: cfg.base_url,
    id: cfg.model, name: cfg.model, input: ["text", "image"], reasoning: true,
    contextWindow: cfg.context_window, maxTokens: cfg.max_output_tokens,
    // 保留本体原有的 system 角色、工具声明与回执配对。由 Pi 按 OpenAI 协议发送图片和流式用量。
    compat: { supportsDeveloperRole: false, supportsStore: true, supportsUsageInStreaming: true,
      maxTokensField: "max_completion_tokens", supportsStrictMode: false },
    // 此字段仅为 Pi 模型描述所需，不把本地占位费率用于账单统计。
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return {
    model, ready: Boolean(apiKey),
    redact: text => apiKey ? text.replaceAll(apiKey, "[已隐藏]") : text,
    stream(_, context, options) {
      if (!apiKey) throw new Error("未设置 OPENAI_API_KEY。请在启动进程的环境中配置后重新打开 ORA。");
      // Chat Completions 使用正文与调用编号恢复多轮工具记录，不回传内部推理字段。
      const messages = context.messages.map(message => message.role === "assistant"
        ? { ...message, content: message.content.filter(part => part.type !== "thinking") } : message);
      return stream(model, { ...context, messages }, {
        apiKey, fetch, signal: options?.signal, maxTokens: options?.maxTokens ?? cfg.max_output_tokens,
        onProviderStreamEvent: options?.onProviderStreamEvent,
        timeoutMs: cfg.timeout_ms, maxRetries: 0, reasoningEffort: cfg.reasoning,
        // 本版 Pi 的 Chat Completions 适配器没有服务等级选项，在最终请求上只补齐该字段。
        onPayload: payload => ({ ...payload as object, service_tier: cfg.service_tier }),
      });
    },
  };
}
