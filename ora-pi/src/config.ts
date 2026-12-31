import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { join } from "node:path";
import { parse } from "yaml";

export const root = fileURLToPath(new URL("../../", import.meta.url));
export const version: string = JSON.parse(readFileSync(join(root, "ora-pi/package.json"), "utf8")).version;

export interface Config {
  robot: string;
  deepseek: {
    model: string;
    base_url: string;
    reasoning: "low" | "high" | "max";
    context_window: number;
    max_output_tokens: number;
    timeout_ms: number;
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

export function readConfig(path = join(root, "config.yaml"), env: NodeJS.ProcessEnv = process.env): Config {
  const cfg = parse(readFileSync(path, "utf8"));
  function requireField(condition: unknown, field: string): asserts condition {
    if (!condition) throw new Error(path + " 中的 " + field + " 缺失或无效");
  }
  requireField(typeof cfg?.robot === "string" && /^[a-z0-9][\w-]*$/.test(cfg.robot), "robot");
  requireField(typeof cfg.deepseek?.model === "string" && cfg.deepseek.model.trim(), "deepseek.model");
  requireField(["low", "high", "max"].includes(cfg.deepseek.reasoning), "deepseek.reasoning");
  requireField(typeof cfg.deepseek.base_url === "string" && cfg.deepseek.base_url.trim(), "deepseek.base_url");
  // 继续兼容原来的启动环境。只覆盖当前进程，永远不把外部凭据写回配置。
  cfg.deepseek.model = env.DEEPSEEK_MODEL_ID?.trim() || cfg.deepseek.model.trim();
  cfg.deepseek.base_url = (env.DEEPSEEK_BASE_URL?.trim() || cfg.deepseek.base_url.trim()).replace(/\/+$/, "");
  requireField(URL.canParse(cfg.deepseek.base_url), "deepseek.base_url");
  const endpoint = new URL(cfg.deepseek.base_url);
  requireField(["https:", "http:"].includes(endpoint.protocol) && !endpoint.username && !endpoint.password
    && !endpoint.search && !endpoint.hash, "deepseek.base_url");
  for (const [group, keys] of Object.entries({
    deepseek: ["context_window", "max_output_tokens", "timeout_ms"],
    context: ["compact_after_tokens", "keep_recent_tokens", "summary_tokens", "snapshots", "image_tokens", "image_batches"],
    terminal: ["spinner_ms", "menu_rows", "history_lines"],
  })) {
    for (const key of keys) {
      const value = cfg[group]?.[key];
      requireField(Number.isSafeInteger(value) && value > 0, group + "." + key);
    }
  }
  requireField(cfg.context.keep_recent_tokens + cfg.context.summary_tokens < cfg.context.compact_after_tokens,
    "context.keep_recent_tokens + context.summary_tokens 必须小于 context.compact_after_tokens");
  // 到达自动摘要阈值时，仍应有余量完成一次正常输出。摘要使用同一个模型的输出上限。
  requireField(cfg.context.compact_after_tokens + cfg.deepseek.max_output_tokens <= cfg.deepseek.context_window,
    "context.compact_after_tokens 与 deepseek.max_output_tokens 之和不能超过 deepseek.context_window");
  requireField(cfg.context.summary_tokens <= cfg.deepseek.max_output_tokens,
    "context.summary_tokens 不能超过 deepseek.max_output_tokens");
  requireField(typeof cfg.terminal.log_directory === "string" && cfg.terminal.log_directory.trim(),
    "terminal.log_directory");
  return cfg;
}
