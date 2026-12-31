import { runAgentLoop, type AgentTool } from "@earendil-works/pi-agent-core";
import { toToolDeclaration, type Message, type SystemMessage, type ToolResultMessage } from "@earendil-works/pi-ai";
import type { Config } from "./config.ts";
import type { Profile } from "./profile.ts";
import { responseTracker, type Engine, type ModelResponse } from "./model.ts";
import { buildTools, instruction, normalizeReceipt, publicState, Snapshots, type Receipt } from "./tools.ts";
import { compact, estimate, imageCount, recentImages } from "./context.ts";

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
  private interrupted = false;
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

  // 只用最近一次成功主请求的服务端总量校准估算，另外计入此后的回执和用户输入。
  // 以对应消息定位，摘要替换历史或清空后失效，避免把整场会话的累计账单当作窗口占用。
  private measured?: { message: Message; tokens: number; images: number };
  private contextSize(messages: Message[]) {
    const rate = this.config.context.image_tokens;
    const local = estimate([this.system, ...messages], rate);
    if (!this.measured) return local;
    const index = messages.lastIndexOf(this.measured.message);
    if (index < 0) return local;
    const expired = this.measured.images - imageCount(messages.slice(0, index));
    return Math.max(local, this.measured.tokens - expired * rate + estimate(messages.slice(index + 1), rate));
  }

  get size() {
    return this.contextSize(this.history);
  }

  // 动画每帧读取一次，不能每次都序列化近 500K 的对话。复用请求准备时的窗口估算，
  // 在途输出沿用 estimate 的 UTF-8 三字节折算口径，逐块只累加长度，绝不另存推理正文。
  private windowTokens?: number;
  private draftBytes = 0;
  private waitingForModel?: AbortSignal;
  get liveSize() {
    this.windowTokens ??= this.size;
    return this.windowTokens + Math.ceil(this.draftBytes / 3);
  }

  // 等待首包和实际推理归为思考，正文、工具与本体采集归为执行。中断无需等旧流退出。
  get thinking() {
    return !!this.waitingForModel && !this.waitingForModel.aborted;
  }

  clear() {
    this.history = [];
    this.measured = undefined;
    this.windowTokens = undefined;
    this.interrupted = false;
    this.frames.clear();
  }

  async compress(signal: AbortSignal) {
    if (!this.history.length) return "尚无对话记录可压缩。";
    this.requireModel();
    // 摘要另发请求，其草稿不计入主窗口，只有成功替换历史后才更新用量。
    this.waitingForModel = signal;
    try {
      this.history = await compact(this.history, this.config.context, this.engine, signal, true, this.recordResponse);
    } finally {
      this.waitingForModel = undefined;
    }
    this.measured = undefined;
    this.windowTokens = undefined;
    this.summaries++;
    return "已压缩对话，Robot Card 与工具定义完整保留。";
  }

  private requireModel() {
    if (!this.engine.ready) throw new Error("尚未设置 OPENAI_API_KEY。请在 ORA 的 pi-auth.json 或环境变量中配置后重启。/help 中的本地命令仍可使用。");
  }

  async prompt(text: string, signal: AbortSignal) {
    this.requireModel();
    // 采集、自动摘要和首段回复都可能被下一条消息打断。保留用户原话作为前文，
    // 将中断状态随下次新观测送达，避免把已中断的任务当成另一条等待执行的指令。
    const prior = this.history;
    try {
      await this.runPrompt(text, signal);
      this.interrupted = false;
    } catch (error) {
      if (signal.aborted) {
        this.interrupted = true;
        if (this.history === prior) this.history = [...prior, { role: "user", timestamp: Date.now(), content: text }];
      }
      throw error;
    } finally {
      // 正常完成、断流和取消都按最终保留下来的历史重新校准，避免上轮增量串入下一轮。
      this.waitingForModel = undefined;
      this.windowTokens = undefined;
      this.draftBytes = 0;
    }
  }

  private async runPrompt(text: string, signal: AbortSignal) {
    const submitted: Message = { role: "user", timestamp: Date.now(), content: text };
    const { context_window, max_output_tokens } = this.config.openai;
    if (estimate([this.system, submitted], this.config.context.image_tokens) + max_output_tokens > context_window) {
      throw new Error("单条指令过长，请缩短后重新提交。此前对话已保留。");
    }
    this.windowTokens = this.liveSize + estimate([submitted], this.config.context.image_tokens);
    const frame = await this.frames.capture(signal);
    this.emit({ kind: "info", text: "观测 " + frame.id + " · " + publicState(frame).image_names.length + " 张图像" });
    const record = (message: ToolResultMessage) => {
      const value = normalizeReceipt(message, this.frames.latestId, signal.aborted);
      this.windowTokens = this.liveSize + estimate([message], this.config.context.image_tokens);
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
    const tracker = responseTracker("agent", this.engine.transport);
    // 直接进入 Pi 循环。无 Coding Session、通用资源加载器、动作审批器或自动纠错脚本。
    await runAgentLoop([instruction(text, frame, this.interrupted)], { messages: [this.system, ...this.history], tools: this.tools }, {
      model: this.engine.model, reasoning: this.config.openai.reasoning,
      onProviderStreamEvent: tracker.observe,
      toolExecution: "sequential", convertToLlm: messages => messages,
      prepareRequest: async ({ context }) => {
        signal.throwIfAborted();
        const limits = this.config.context;
        const conversation = recentImages(context.messages.slice(1), limits.image_batches);
        let count = this.contextSize(conversation);
        this.windowTokens = count;
        this.waitingForModel = signal;
        let next = conversation;
        if (!deferSummary && count >= limits.compact_after_tokens) {
          try {
            next = await compact(conversation, limits, this.engine, signal, false, this.recordResponse, count);
          } catch {
            // 同一条指令内摘要失败只尝试一次。每次追加工具回执后仍要重新检查上限。
            signal.throwIfAborted();
            deferSummary = true;
            if (count + max_output_tokens <= context_window) {
              this.emit({ kind: "info", text: "自动摘要未完成，本轮保留原对话继续。" });
            }
          }
        }
        signal.throwIfAborted();
        if (next !== conversation) {
          this.measured = undefined;
          count = this.contextSize(next);
          this.windowTokens = count;
          this.summaries++;
          this.emit({ kind: "info", text: "已自动压缩历史，保留当前指令与本体上下文。" });
        }
        if (count + max_output_tokens > context_window) {
          throw new Error("上下文已无法预留输出空间，已暂停请求。请用 /compact 整理历史或 /clear 清空会话。");
        }
        // Pi 会向自己的数组追加流式草稿。独立保存已确认的输入，即使随后断流也不丢用户指令或成功的摘要。
        this.history = next;
        return { context: { ...context, messages: [this.system, ...next] } };
      },
      finishTurn: ({ context, message, toolResults, newMessages }) => {
        if (message.stopReason === "error" || message.stopReason === "aborted") {
          problem = this.engine.transport?.report?.failure || message.errorMessage || "本次模型请求未完成";
          return;
        }
        // 在每次工具批次完成时提交历史。下一次 API 请求失败不能抹掉已经产生的动作回执。
        this.history = recentImages(context.messages.slice(1), this.config.context.image_batches);
        // Pi 另外维护本轮事件数组。同步移除已经过期的图像引用，长工具循环无需一直持有全部 RGB-D。
        for (const [index, item] of recentImages(newMessages, this.config.context.image_batches).entries()) {
          newMessages[index] = item;
        }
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
      if (!signal.aborted && event.type === "message_update") {
        const part = event.assistantMessageEvent;
        // 同一响应可以交错返回多个块，按最新增量更新阶段，避免后续正文沿用思考状态。
        if ("delta" in part) {
          this.waitingForModel = part.type === "thinking_delta" ? signal : undefined;
          this.draftBytes += Buffer.byteLength(part.delta);
        }
        if (part.type === "text_delta") this.emit({ kind: "delta", text: part.delta });
      }
      if (event.type === "tool_execution_start") this.emit({ kind: "tool", name: event.toolName, args: event.args });
      if (event.type !== "message_end") return;
      if (event.message.role === "toolResult") record(event.message);
      if (event.message.role === "assistant") {
        // 此时已收到流最后一块，且尚未执行该响应中的任何工具。没有正文的工具轮也会到这里。
        const response = tracker.finish(event.message);
        this.waitingForModel = undefined;
        this.draftBytes = 0;
        const failed = response.stop_reason === "aborted" || response.stop_reason === "error";
        if (!signal.aborted && !failed) {
          this.windowTokens = Math.max(response.total_tokens ?? 0,
            this.liveSize + estimate([event.message], this.config.context.image_tokens));
        }
        this.recordResponse(response);
        if (signal.aborted || failed) return;
        if (response.total_tokens !== null) {
          this.measured = { message: event.message, tokens: response.total_tokens, images: imageCount(this.history) };
        }
        const text = event.message.content.map(p => p.type === "text" ? p.text : "").join("");
        if (text) this.emit({ kind: "answer", text });
      }
    }, signal, this.engine.stream);
    signal.throwIfAborted();
    if (problem) throw new Error(problem);
  }
}
