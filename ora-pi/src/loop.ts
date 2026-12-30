import { runAgentLoop, type AgentTool } from "@earendil-works/pi-agent-core";
import { toToolDeclaration, type Message, type SystemMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { Config } from "./config.ts";
import type { Profile } from "./profile.ts";
import { responseTracker, type Engine, type ModelResponse } from "./model.ts";
import { buildTools, instruction, normalizeReceipt, publicState, Snapshots, type Receipt } from "./tools.ts";
import { compact, estimate, recentImages } from "./context.ts";

export type Output =
  | { kind: "info" | "delta" | "answer"; text: string }
  | { kind: "tool"; name: string; args: unknown }
  | { kind: "model_response"; value: ModelResponse }
  | { kind: "receipt"; value: Receipt };

export class Session {
  readonly profile: Profile;
  readonly config: Config;
  readonly engine: Engine;
  readonly tools: AgentTool<any, Receipt>[];
  readonly frames: Snapshots;
  readonly system: SystemMessage;
  readonly emit: (event: Output) => void;
  history: Message[] = [];
  calls = 0;
  errors = 0;
  cancelled = 0;
  readonly failures = new Map<string, number>();
  summaries = 0;
  readonly usage = { requests: 0, total: 0, missing: 0, last: null as ModelResponse | null };

  // 请求数与工具回执数分别统计。/clear 只清对话，本次启动的用量仍与整份日志对应。
  private recordResponse = (value: ModelResponse) => {
    this.usage.requests++;
    if (value.total_tokens === null) this.usage.missing++;
    else this.usage.total += value.total_tokens;
    this.usage.last = value;
    this.emit({ kind: "model_response", value });
  };

  constructor(profile: Profile, config: Config, engine: Engine, emit: (event: Output) => void) {
    this.profile = profile;
    this.config = config;
    this.engine = engine;
    this.emit = emit;
    this.frames = new Snapshots(profile.set, config.context.snapshots);
    this.tools = buildTools(profile, this.frames);
    this.system = { role: "system", content: profile.system, toolsAdded: this.tools.map(toToolDeclaration), timestamp: 0 };
  }

  get size() {
    return estimate(recentImages(this.history, this.config.context.image_batches), this.config.context.image_tokens);
  }

  clear() {
    this.history = [];
    this.frames.clear();
  }

  async compress(signal: AbortSignal) {
    if (!this.history.length) return "尚无对话记录可压缩。";
    this.requireModel();
    this.history = await compact(this.history, this.config.context, this.engine, signal, true, this.recordResponse);
    this.summaries++;
    return "已压缩对话，Robot Card 与工具定义完整保留。";
  }

  private requireModel() {
    if (!this.engine.ready) throw new Error("尚未设置 DEEPSEEK_LOW_API_KEY。请配置环境变量并重启。/help 中的本地命令仍可使用。");
  }

  async prompt(text: string, signal: AbortSignal) {
    this.requireModel();
    const frame = await this.frames.capture(signal);
    this.emit({ kind: "info", text: "观测 " + frame.id + " · " + publicState(frame).image_names.length + " 张图像" });
    const record = (message: ToolResultMessage) => {
      const value = normalizeReceipt(message, this.frames.latestId, signal.aborted);
      this.calls++;
      // 只统计实际回执，不介入工具选择和执行。主动取消单列，避免把用户按 Esc 算成模型选错了工具。
      if (value.error === "aborted" && signal.aborted) this.cancelled++;
      else if (!value.success) {
        this.errors++;
        const key = value.tool + " · " + value.error;
        this.failures.set(key, (this.failures.get(key) ?? 0) + 1);
      }
      this.emit({ kind: "receipt", value });
    };
    let problem: string | undefined;
    let deferSummary = false;
    const tracker = responseTracker("agent");
    // 直接进入 Pi 循环。无 Coding Session、通用资源加载器、动作审批器或自动纠错脚本。
    await runAgentLoop([instruction(text, frame)], { messages: [this.system, ...this.history], tools: this.tools }, {
      model: this.engine.model, reasoning: this.config.deepseek.reasoning,
      onProviderStreamEvent: tracker.observe,
      toolExecution: "sequential", convertToLlm: messages => recentImages(messages, this.config.context.image_batches),
      prepareRequest: async ({ context }) => {
        signal.throwIfAborted();
        const conversation = context.messages.slice(1);
        let next = conversation;
        if (!deferSummary) {
          try {
            next = await compact(conversation, this.config.context, this.engine, signal, false, this.recordResponse);
          } catch (error) {
            // 摘要失败不能直接截断工具循环。上下文仍有余量时保留原始历史，下一条用户指令再试。
            signal.throwIfAborted();
            const visible = recentImages(context.messages, this.config.context.image_batches);
            const count = estimate(visible, this.config.context.image_tokens);
            if (count + this.config.deepseek.max_output_tokens >= this.config.deepseek.context_window) throw error;
            deferSummary = true;
            this.emit({ kind: "info", text: "自动摘要未完成，本轮保留原对话继续。" });
          }
        }
        if (next !== conversation) {
          this.summaries++;
          this.emit({ kind: "info", text: "已自动压缩历史，保留当前指令与本体上下文。" });
        }
        return { context: { ...context, messages: [this.system, ...next] } };
      },
      finishTurn: ({ context, message, toolResults }) => {
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          problem = message.errorMessage || "本次模型请求未完成";
          return;
        }
        // 在每次工具批次完成时提交历史。下一次 API 请求失败不能抹掉已经产生的动作回执。
        this.history = context.messages.slice(1);
        if (signal.aborted) {
          // 取消时 Pi 会中断剩余工具。为未发出的调用补齐失败回执，保持后续 API 对话配对。
          for (const call of message.content) {
            if (call.type !== "toolCall" || toolResults.some(r => r.toolCallId === call.id)) continue;
            const missing: ToolResultMessage = { role: "toolResult", toolName: call.name, toolCallId: call.id,
              isError: true, content: [{ type: "text", text: "用户已取消，未执行" }], timestamp: Date.now() };
            record(missing);
            this.history.push(missing);
          }
          return { action: "end" };
        }
        if (message.stopReason === "length") {
          this.emit({ kind: "info", text: "本次模型输出达到长度上限。" });
        }
      },
    }, event => {
      if (event.type === "message_update" && event.assistantMessageEvent.type === "text_delta") {
        this.emit({ kind: "delta", text: event.assistantMessageEvent.delta });
      }
      if (event.type === "tool_execution_start") this.emit({ kind: "tool", name: event.toolName, args: event.args });
      if (event.type !== "message_end") return;
      if (event.message.role === "toolResult") record(event.message);
      if (event.message.role === "assistant") {
        // 此时已收到流最后一块，且尚未执行该响应中的任何工具。没有正文的工具轮也会到这里。
        this.recordResponse(tracker.finish(event.message));
        const text = event.message.content.map(p => p.type === "text" ? p.text : "").join("");
        if (text) this.emit({ kind: "answer", text });
      }
    }, signal, this.engine.stream);
    signal.throwIfAborted();
    if (problem) throw new Error(problem);
  }
}
