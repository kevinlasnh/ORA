import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse } from "yaml";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const version: string = JSON.parse(readFileSync(join(root, "ora-pi/package.json"), "utf8")).version;

export interface Config {
  robot: string;
  openai: {
    model: string;
    base_url: string;
    service_tier: "fast" | "default";
    reasoning: "low" | "medium" | "high" | "xhigh" | "max";
    context_window: number;
    max_output_tokens: number;
    timeout_ms: number;
    desktop_timeout_ms: number;
    connect_timeout_ms: number;
    keep_alive_ms: number;
    connect_attempts: number;
    reconnect_delay_ms: number;
  };
  context: {
    compact_after_tokens: number;
    keep_recent_tokens: number;
    image_tokens: number;
    summary_tokens: number;
    snapshots: number;
    image_batches: number;
  };
  terminal: { spinner_ms: number; menu_rows: number; history_lines: number; log_directory: string };
}

export function readConfig(path = join(root, "config.yaml")): Config {
  const cfg = parse(readFileSync(path, "utf8"));
  function requireField(condition: unknown, field: string): asserts condition {
    if (!condition) throw new Error(path + " 中的 " + field + " 缺失或无效");
  }
  requireField(typeof cfg?.robot === "string" && /^[a-z0-9][\w-]*$/.test(cfg.robot), "robot");
  requireField(typeof cfg.openai?.model === "string" && cfg.openai.model.trim(), "openai.model");
  cfg.openai.model = cfg.openai.model.trim();
  requireField(["low", "medium", "high", "xhigh", "max"].includes(cfg.openai.reasoning), "openai.reasoning");
  requireField(["fast", "default"].includes(cfg.openai.service_tier), "openai.service_tier");
  // 单一 OpenAI 入口，禁止旧的模型网关变量改写接收机器人观测或密钥的地址。
  requireField(cfg.openai.base_url === "https://api.openai.com/v1", "openai.base_url");
  for (const [group, keys] of Object.entries({
    openai: ["context_window", "max_output_tokens", "timeout_ms", "desktop_timeout_ms", "connect_timeout_ms",
      "keep_alive_ms", "connect_attempts", "reconnect_delay_ms"],
    context: ["compact_after_tokens", "keep_recent_tokens", "summary_tokens", "snapshots", "image_tokens", "image_batches"],
    terminal: ["spinner_ms", "menu_rows", "history_lines"],
  })) {
    for (const key of keys) {
      const value = cfg[group]?.[key];
      requireField(Number.isSafeInteger(value) && value > 0, group + "." + key);
    }
  }
  requireField(cfg.openai.connect_timeout_ms <= cfg.openai.timeout_ms, "openai.connect_timeout_ms");
  requireField(cfg.context.keep_recent_tokens + cfg.context.summary_tokens < cfg.context.compact_after_tokens,
    "context.keep_recent_tokens + context.summary_tokens 必须小于 context.compact_after_tokens");
  // 到达自动摘要阈值时，仍应有余量完成一次正常输出。摘要使用同一个模型的输出上限。
  requireField(cfg.context.compact_after_tokens + cfg.openai.max_output_tokens <= cfg.openai.context_window,
    "context.compact_after_tokens 与 openai.max_output_tokens 之和不能超过 openai.context_window");
  requireField(cfg.context.summary_tokens <= cfg.openai.max_output_tokens,
    "context.summary_tokens 不能超过 openai.max_output_tokens");
  requireField(typeof cfg.terminal.log_directory === "string" && cfg.terminal.log_directory.trim(),
    "terminal.log_directory");
  return cfg;
}
