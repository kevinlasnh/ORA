import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { stream } from "@earendil-works/pi-ai/api/openai-completions";
import type { Model } from "@earendil-works/pi-ai";
import type { StreamFn } from "@earendil-works/pi-agent-core";
import type { Config } from "./config.ts";

export interface Engine {
  model: Model<"openai-completions">;
  stream: StreamFn;
  ready: boolean;
  redact(text: string): string;
}

// 只读原 ORA 的 Low 档凭据。显式环境变量优先，其次使用原用户级 pi-auth.json 中同名的项。
// 不加载编程 Agent、不收集其他账号，也不改写用户已有的登录信息。
export function credential(env: NodeJS.ProcessEnv = process.env): string {
  if (env.DEEPSEEK_LOW_API_KEY?.trim()) return env.DEEPSEEK_LOW_API_KEY.trim();
  const base = env.ORA_CONFIG_HOME || join(env.XDG_CONFIG_HOME || join(homedir(), ".config"), "ora");
  const path = join(base.replace(/^~(?=\/|$)/, homedir()), "pi-auth.json");
  if (!existsSync(path)) return "";
  try {
    const item = JSON.parse(readFileSync(path, "utf8"))?.["ora:DEEPSEEK_LOW_API_KEY"];
    return item?.type === "api_key" && typeof item.key === "string" ? item.key.trim() : "";
  } catch {
    // JSON 解析器可能在错误中回显损坏的原文，不能直接打到终端。
    throw new Error("无法读取 ORA 的 pi-auth.json，请检查格式或通过 DEEPSEEK_LOW_API_KEY 提供凭据。");
  }
}

export function deepSeek(config: Config, apiKey = credential(), fetch?: typeof globalThis.fetch): Engine {
  const cfg = config.deepseek;
  // DeepSeek 使用兼容的 Chat Completions 协议。Pi 在工具轮次回传推理字段，
  // 用户界面与日志只消费最终正文和工具事件，模型内部信息不进入摘要。
  const model: Engine["model"] = {
    provider: "deepseek", api: "openai-completions", baseUrl: cfg.base_url,
    id: cfg.model, name: cfg.model, input: ["text", "image"], reasoning: true,
    contextWindow: cfg.context_window, maxTokens: cfg.max_output_tokens,
    compat: {
      thinkingFormat: "deepseek", requiresReasoningContentOnAssistantMessages: true,
      maxTokensField: "max_tokens", supportsStore: false, supportsDeveloperRole: false, supportsStrictMode: false,
    },
    // 此字段仅为 Pi 模型描述所需，不把本地占位费率用于账单统计。
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
  return {
    model, ready: Boolean(apiKey),
    redact: text => apiKey ? text.replaceAll(apiKey, "[已隐藏]") : text,
    stream(_, context, options) {
      if (!apiKey) throw new Error("未设置 DEEPSEEK_LOW_API_KEY。请在启动进程的环境中配置后重新打开 ORA。");
      return stream(model, context, {
        apiKey, fetch, signal: options?.signal, maxTokens: options?.maxTokens ?? cfg.max_output_tokens,
        timeoutMs: cfg.timeout_ms, maxRetries: 0, reasoningEffort: cfg.reasoning,
      });
    },
  };
}
