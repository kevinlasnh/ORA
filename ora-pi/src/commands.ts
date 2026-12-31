import type { AutocompleteItem, AutocompleteProvider } from "@earendil-works/pi-tui";
import type { Session } from "./loop.ts";
import { errorText, publicState } from "./tools.ts";

export type Tone = "user" | "info" | "warn" | "plain";
export interface View {
  print(text: string, tone?: Tone): void;
  status(): void;
  clear(): void;
  quit(): void;
}
interface Command {
  name: string;
  help: string;
  argument?: string;
  choices?: AutocompleteItem[];
  idle?: boolean;
  run(arg: string): string | void | Promise<string | void>;
}

export const pretty = (data: unknown) => JSON.stringify(data, null, 2);

export class ConsoleSession {
  readonly session: Session;
  readonly commands: Command[];
  private readonly view: View;
  private controller?: AbortController;
  private readonly pending: string[] = [];
  private closing = false;
  private manual = false;

  constructor(session: Session, view: View) {
    this.view = view;
    this.session = session;
    const { profile, tools, frames } = session;
    const toolEntries = tools.map(t => ({ label: t.name, value: t.name, description: t.description }));
    const skillEntries = [...profile.skills.values()].map(s => ({ label: s.name, value: s.name, description: s.description }));
    const list = (options: AutocompleteItem[]) => options.map(o => o.label + "  " + o.description).join("\n");
    // 菜单、帮助、补全和实际执行全部读取这里。没有后端实现就不登记命令。
    this.commands = [
      { name: "help", help: "查看命令和快捷键", run: () => this.help() },
      { name: "status", help: "模型、响应 ID、服务等级、用量、快照、压缩和工具错误计数", run: () => this.status() },
      { name: "card", help: "查看完整常驻本体资料", run: () => profile.card },
      { name: "tools", argument: "名称", choices: toolEntries, help: "列出工具或查看参数", run: name => {
        if (!name) return list(toolEntries);
        const found = tools.find(t => t.name === name);
        if (!found) throw new Error("工具不存在，可用 /tools 查看。");
        return found.name + " · " + found.description + "\n" + pretty(found.parameters);
      } },
      { name: "skills", argument: "名称", choices: skillEntries, help: "列出技能或预览正文", run: name => {
        if (!name) return list(skillEntries) || "当前本体没有技能。";
        const skill = profile.skills.get(name);
        if (!skill) throw new Error("技能不存在，可用 /skills 查看。");
        return skill.name + "\n" + skill.read();
      } },
      { name: "observe", argument: "编号", help: "采集新快照，或读取指定历史快照", idle: true, run: id => {
        if (this.manual) return "手动控制期间请在窗口观察，输入 /resume 后重新采集。";
        if (id) {
          const frame = frames.read(id);
          if (!frame) throw new Error("快照不存在或已淘汰。");
          return pretty(publicState(frame));
        }
        return this.job(async signal => this.view.print(pretty(publicState(await frames.capture(signal)))));
      } },
      { name: "compact", help: "用当前模型压缩会话历史", idle: true, run: () =>
        this.job(async signal => this.view.print(await session.compress(signal), "info")) },
      { name: "clear", help: "清空屏幕、对话、输入历史和快照，保留本体", idle: true, run: () => {
        session.clear();
        view.clear();
        return "已清空会话上下文。工具内部状态与本次启动的统计保留。";
      } },
      { name: "stop", help: "取消当前请求并清空待发指令", run: () => this.cancel() },
      { name: "quit", help: "结束会话并退出", run: () => this.quit() },
    ];
    if (profile.set.setControl) {
      this.commands.splice(-2, 0,
        { name: "manual", help: "把控制权交给操作员", idle: true, run: () => this.switchControl(false) },
        { name: "resume", help: "重新接管并采集新快照", idle: true, run: () => this.switchControl(true) });
    }
  }

  private async switchControl(active: boolean) {
    if (active !== this.manual) return active ? "当前已由 Agent 控制。" : "当前已经交给操作员。";
    await this.job(async signal => {
      await this.session.profile.set.setControl!(active);
      this.manual = !active;
      this.session.frames.clear();
      this.view.print(active ? "Agent 已接管，重新采集。" : "已交给操作员。调整后输入 /resume。", "info");
      if (active) await this.announceObservation(signal);
    });
  }

  // 启动与接管仅展示一行摘要，避免完整传感器 JSON 把输入提示挤出终端。/observe 仍可查看详情。
  private async announceObservation(signal: AbortSignal) {
    const frame = publicState(await this.session.frames.capture(signal));
    const names = frame.image_names.length ? " · " + frame.image_names.join(" · ") : "";
    this.view.print("本地观测 " + frame.observation_id + names, "info");
  }

  warmup() {
    return this.job(signal => this.announceObservation(signal));
  }

  get manualControl() { return this.manual; }
  get busy() { return !!this.controller; }
  get waiting() { return this.pending.length; }

  help() {
    return this.commands.map(c => "/" + c.name + (c.argument ? " [" + c.argument + "]" : "") + "    " + c.help).join("\n")
      + "\n↑↓ 选择或翻历史 · Tab 补全 · Enter 提交 · Esc 收起菜单或取消请求"
      + "\nCtrl+C 取消请求、清空当前输入或退出 · 空输入 Ctrl+D 退出。"
      + "\n新消息立即中断当前请求。等在途动作返回后，重新观测并处理新消息。已执行的动作不会回滚。";
  }

  status() {
    const s = this.session;
    const completed = s.calls - s.cancelled;
    const used = s.liveSize;
    const state = this.manual ? "人工控制" : !this.busy ? "空闲" : s.thinking ? "思考中" : "执行中";
    const { requests, total, missing, last } = s.usage;
    const ratio = completed ? (s.errors / completed * 100).toFixed(1) + "%" : "暂无样本";
    return [
      "本体 " + s.profile.name + " · " + s.tools.length + " 个工具 · " + s.profile.skills.size + " 个技能",
      "模型 " + s.engine.model.id + " · " + s.config.openai.service_tier + " · " + s.config.openai.reasoning
        + (s.engine.ready ? " · 已配置密钥" : " · 未配置 OPENAI_API_KEY"),
      "模型请求 " + requests + " 次 · 已知用量 " + total + " tokens · 用量缺失 " + missing + " 次",
      ...(last ? ["最近响应 ID " + (last.response_id ?? "未返回") + " · "
        + (last.total_tokens === null ? "用量未返回" : last.total_tokens + " tokens") + " · 服务端等级 " + (last.service_tier ?? "未返回")] : []),
      "当前快照 " + (s.frames.latestId ?? "无") + " · " + state + " · 等待 " + this.waiting,
      "上下文约 " + used + " / " + s.config.openai.context_window + " tokens · 剩余约 "
        + Math.max(0, s.config.openai.context_window - used) + " · "
        + s.config.context.compact_after_tokens + " 自动压缩 · 已压缩 " + s.summaries + " 次 · Robot Card 原文常驻",
      "工具回执 " + s.calls + " 次 · 取消 " + s.cancelled + " 次 · 失败 " + s.errors + " 次 · 失败率（排除取消）" + ratio,
      ...Array.from(s.failures, ([key, count]) => "  " + key + " × " + count),
    ].join("\n");
  }

  // 与 Agent 对话的输入和斜杠命令分流。未知指令不会变成计费请求，也不解释 shell 语法。
  async submit(input: string) {
    const text = input.trim();
    if (!text || this.closing) return;
    try {
      if (text.startsWith("/")) {
        const [verb, ...args] = text.slice(1).split(/\s+/);
        const command = this.commands.find(c => c.name === verb);
        if (!command) throw new Error("未知命令 /" + verb + "，输入 /help 查看。");
        if (args.length > Number(!!command.argument)) throw new Error("命令参数不符，请查看 /help。");
        if (command.idle && this.busy) throw new Error("请求执行中。请稍后再试，或用 /stop 取消。");
        const output = await command.run(args[0] ?? "");
        if (output) this.view.print(output);
      } else if (text.startsWith("!")) {
        this.view.print("此终端不执行 Shell 命令。", "warn");
      } else {
        // 先回显，用户无需等待旧请求退出。Pi 的轮次间插话无法打断正在生成的流或在途工具。
        this.view.print(text, "user");
        if (this.controller) {
          this.pending.push(text);
          if (!this.controller.signal.aborted) {
            this.controller.abort();
            this.view.print("已收到新消息，当前任务停止后将重新观测。", "info");
          }
        } else {
          await this.ask(text);
        }
      }
    } catch (error) {
      this.view.print(errorText(error), "warn");
    } finally {
      this.view.status();
    }
  }

  private ask(text: string) {
    if (this.manual) return this.view.print("当前由操作员控制，请先输入 /resume。", "warn");
    return this.job(signal => this.session.prompt(text, signal));
  }

  private async job(work: (signal: AbortSignal) => Promise<void>) {
    const handle = new AbortController();
    this.controller = handle;
    this.view.status();
    try {
      await work(handle.signal);
    } catch (error) {
      if (!handle.signal.aborted) this.view.print(errorText(error), "warn");
    } finally {
      this.controller = undefined;
      this.view.status();
      if (this.closing) this.view.quit();
      // 老一轮退出后才允许重用 Session。停止期间连发的补充按原顺序一并提交，
      // 避免先执行已经被用户下一句话修正的动作，也避免新旧工具争用控制权。
      else if (this.pending.length) await this.ask(this.pending.splice(0).join("\n\n"));
    }
  }

  cancel() {
    if (!this.busy) return "当前无运行中的请求。";
    this.pending.length = 0;
    this.controller!.abort();
    this.view.status();
    return "已请求取消，待发指令已清空。已执行的工具不会回滚。";
  }

  quit() {
    if (this.closing) return;
    this.closing = true;
    if (this.busy) this.cancel();
    else this.view.quit();
  }

  autocomplete(): AutocompleteProvider {
    return {
      triggerCharacters: ["/"],
      shouldTriggerFileCompletion: () => false,
      getSuggestions: async (lines, row, col) => {
        if (row !== 0 || lines.length !== 1 || col !== lines[0].length) return null;
        const raw = lines[0];
        const match = /^\/([\w-]*)(?:\s+([\w-]*))?$/.exec(raw);
        if (!match) return null;
        const [, verb, argument] = match;
        const choices = this.commands.find(c => c.name === verb)?.choices;
        const items = argument === undefined
          ? this.commands.filter(c => c.name.startsWith(verb)).map(c => ({
              value: "/" + c.name, label: "/" + c.name, description: c.help,
            }))
          : (choices ?? []).filter(c => c.value.startsWith(argument))
            .map(c => ({ ...c, value: "/" + verb + " " + c.value }));
        return items.length ? { items, prefix: raw } : null;
      },
      applyCompletion: (_lines, _row, _col, item) => ({ lines: [item.value], cursorLine: 0, cursorCol: item.value.length }),
    };
  }
}
