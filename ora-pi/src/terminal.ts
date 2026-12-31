import { appendFileSync } from "node:fs";
import {
  Container, Editor, Markdown, matchesKey, ProcessTerminal, Spacer, stripTerminalSequences, Text,
  TuiMainScreen, truncateToWidth, visibleWidth, type Component, type MarkdownTheme, type Terminal,
} from "@earendil-works/pi-tui";
import { ConsoleSession, type Tone } from "./commands.ts";
import { version, type Config } from "./config.ts";
import { Session, type Output } from "./loop.ts";
import type { Profile } from "./profile.ts";
import type { Engine, ModelResponse } from "./model.ts";

const paint = (code: string) => (s: string) => process.env.NO_COLOR !== undefined ? s : "\x1b[" + code + "m" + s + "\x1b[0m";
const aqua = paint("36"), title = paint("1;36"), dim = paint("90"), strong = paint("1");
const markdown: MarkdownTheme = {
  heading: title, bold: strong, italic: paint("3"), underline: paint("4"), strikethrough: paint("9"),
  code: aqua, codeBlock: aqua, codeBlockBorder: dim, link: aqua, linkUrl: dim,
  quote: dim, quoteBorder: dim, listBullet: aqua, hr: dim,
};
const highlight = paint("1;38;5;231;48;5;24");
const numberFormat = new Intl.NumberFormat("en-US");
const shortTokens = (n: number, digits = 1) => n < 1000 ? String(n) : Number((n / 1000).toFixed(digits)) + "k";
const spinner = ["·", "✢", "✳", "✶", "✻", "✽", "✻", "✶", "✳", "✢"];

// 在四行内保留机械臂、双色夹爪和字标。窄屏只收起字标，短屏优先保证编辑器可见。
function logo() {
  const teal = paint("38;5;30");
  const claw = process.env.NO_COLOR === undefined
    ? teal("▄") + paint("48;5;30")("▀") + teal("▄") : "▄█▄";
  const arm = ["▄█▀█▄", "▀█▄█▀▀▀█", "  █   " + claw, "▄███▄ " + teal("█ █")];
  const letters = [
    "▄███▄ █▀▀▀▄  ▄█▄",
    "█   █ █▄▄▄▀ █   █",
    "█   █ █ ▀▄  █▀▀▀█",
    "▀███▀ █  ▀▄ █   █",
  ];
  const full = arm.map((row, i) => row + " ".repeat(11 - visibleWidth(row)) + letters[i]);
  const caption = "Open Robot-Use Agents";
  const armWidth = Math.max(...arm.map(visibleWidth));
  const size = Math.max(...full.map(visibleWidth));
  full.push(dim(" ".repeat(Math.floor((size - caption.length) / 2)) + caption));
  return (width: number, rows: number) => {
    if (rows < 14 || width < armWidth) return [];
    const art = width >= size ? full : arm;
    const margin = width > (art === full ? size : armWidth) ? " " : "";
    return ["", ...art.map(row => margin + row)];
  };
}

// 模型输出、工具文本和用户输入可能包含终端控制序列。显示和写 .log 前统一清理。
export function printable(text: string) {
  const key = process.env.OPENAI_API_KEY?.trim();
  const safe = key ? text.replaceAll(key, "[已隐藏]") : text;
  return stripTerminalSequences(safe).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .replace(/\bsk-[\w-]{8,}/g, "[已隐藏]").replace(/((?:OPENAI_API_KEY|DEEPSEEK_LOW_API_KEY)\s*=\s*)\S+/gi, "$1[已隐藏]");
}

type Log = (kind: string, text: string, response?: ModelResponse) => void;

// 每行都是独立的 JSON。保留原有 time/kind/text，响应字段放在顶层，方便按 ID 查找和汇总。
export function sessionLog(filename: string): Log {
  return (kind, text, response) => {
    const line = { time: new Date().toISOString(), kind, text, ...response };
    appendFileSync(filename, JSON.stringify(line) + "\n", { mode: 0o600 });
  };
}

export function launchTerminal(profile: Profile, config: Config, engine: Engine,
  log: Log, terminal: Terminal = new ProcessTerminal()) {
  const ui = new TuiMainScreen(terminal, true);
  const mark = logo();
  const prefix = { warn: paint("33")("! "), info: aqua("· "), plain: "" };
  const feed = new Container();
  const input = new Container();
  let editor: Editor;
  let draft: Markdown | undefined;
  let answer = "";
  let paragraphEnd = false;
  let animation: ReturnType<typeof setInterval> | undefined;
  let frame = 0;
  let closed = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const safeText = (text: string) => printable(engine.redact(text));
  const session = new Session(profile, config, engine, onEvent);
  const commands = new ConsoleSession(session, {
    print, status() {
      // 仅在执行期间刷新输入框。工具回执和状态更新可能多次触发 status，不能叠加计时器。
      if (commands.busy && !closed && !animation) {
        animation = setInterval(() => {
          frame = (frame + 1) % spinner.length;
          ui.requestRender();
        }, config.terminal.spinner_ms);
      }
      // 流中断时可能没有最终正文，丢弃未完成的渲染引用，避免下一轮覆盖前一轮的内容。
      if (!commands.busy) {
        stopAnimation();
        draft = undefined;
        answer = "";
      }
      if (!closed) ui.requestRender();
    }, clear() {
      // 用新的编辑器同时清除撤销、粘贴缓存和输入历史。仅 setText("") 会让旧指令被上箭头召回。
      feed.clear();
      paragraphEnd = false;
      mountEditor();
      ui.requestRender(true);
    },
    quit() {
      if (closed) return;
      closed = true;
      stopAnimation();
      ui.stop();
      finish();
    },
  });

  function stopAnimation() {
    clearInterval(animation);
    animation = undefined;
    frame = 0;
  }

  // 用户和模型正文各自成段，相邻两段共用一行空白。工具和回执连续排列。
  // 将前导空行与正文一起淘汰，避免留白占用历史条数或在滚屏后单独残留。
  function append(component: Component, paragraph = false) {
    const entry = new Container();
    if (paragraph || paragraphEnd) entry.addChild(new Spacer(1));
    entry.addChild(component);
    feed.addChild(entry);
    paragraphEnd = paragraph;
    while (feed.children.length > config.terminal.history_lines) feed.removeChild(feed.children[0]);
    ui.requestRender();
  }
  function print(text: string, tone: Tone = "plain") {
    const safe = safeText(text);
    log(tone, safe);
    // Pi 按列宽换行并填满背景，留白和日志均不带高亮控制符。
    if (tone === "user") return append(new Text("❯ " + safe.trimEnd(), 1, 0, highlight), true);
    append(new Text(prefix[tone] + safe.trimEnd(), 1, 0));
  }
  function onEvent(event: Output) {
    if (event.kind === "info") return print(event.text, "info");
    if (event.kind === "model_response") {
      // 服务端标识和工具编号同样来自外部，逐字段脱敏。明细只写日志，避免刷屏打断正文渲染。
      const r = event.value;
      return log(event.kind, r.purpose === "agent" ? "模型请求" : "历史压缩", {
        ...r, response_id: r.response_id && safeText(r.response_id),
        response_model: r.response_model && safeText(r.response_model),
        service_tier: r.service_tier && safeText(r.service_tier),
        tool_call_ids: r.tool_call_ids.map(safeText),
      });
    }
    if (event.kind === "tool") {
      return print(event.name + "  " + JSON.stringify(event.args), "info");
    }
    if (event.kind === "receipt") {
      const r = event.value;
      log("receipt", safeText(JSON.stringify(r)));
      const text = (r.success ? "✓ " : "× ") + r.tool + " · " + r.duration_ms + " ms"
        + (r.observation_id ? " · " + r.observation_id : "") + (r.error ? " · " + r.error + " " + r.message : "");
      return append(new Text((r.success ? paint("32") : paint("33"))(safeText(text)), 1, 0));
    }
    answer = event.kind === "delta" ? answer + event.text : event.text;
    const body = safeText(answer).replace(/^\s*\n/, "").trimEnd();
    if (!draft && body) {
      draft = new Markdown("", 1, 0, markdown);
      append(draft, true);
    }
    draft?.setText(body);
    if (event.kind === "answer") {
      log("answer", safeText(answer));
      draft = undefined;
      answer = "";
    }
    ui.requestRender();
  }

  // 与 Pi 一样把任务状态放在编辑器前，保留原生边框、多行滚动提示与光标位置。
  // 忙时唯一的空行位于动效上方，空闲时它也是最后一段正文的下边距。
  const activity: Component = {
    invalidate() {},
    render(width) {
      if (!animation) return paragraphEnd ? [""] : [];
      const phase = session.thinking ? "思考中" : "执行中";
      return ["", title(truncateToWidth(" " + spinner[frame] + " " + phase, width, ""))];
    },
  };

  function mountEditor() {
    input.clear();
    editor = new Editor(ui, {
      borderColor: aqua,
      selectList: { selectedPrefix: title, selectedText: title, description: dim, scrollInfo: dim, noMatch: dim },
    }, { paddingX: 1, autocompleteMaxVisible: config.terminal.menu_rows });
    editor.setAutocompleteProvider(commands.autocomplete());
    editor.onSubmit = value => {
      if (!value.trim()) return;
      editor.addToHistory(value);
      if (value.trimStart().startsWith("/")) print(value, "user");
      void commands.submit(value);
    };
    input.addChild(editor);
    ui.setFocus(editor);
  }
  const banner: Component = {
    invalidate() {},
    render(width) {
      const name = " ORA  " + version + "    " + profile.name;
      const details = "   ·   " + engine.model.id + " / " + config.openai.service_tier + " / " + config.openai.reasoning;
      return [...mark(width, terminal.rows), title(truncateToWidth(name + details, width))];
    },
  };
  const status: Component = {
    invalidate() {},
    render(width) {
      const state = commands.busy ? "Enter 插入新指令 · Esc 取消"
        : commands.manualControl ? "操作员控制 · /resume 接管" : engine.ready ? "就绪" : "未配置 OPENAI_API_KEY";
      const used = session.liveSize;
      const remaining = Math.max(0, config.openai.context_window - used);
      const context = "已用 " + numberFormat.format(used) + " / 剩余 " + numberFormat.format(remaining);
      const tools = "工具 " + session.calls + "  失败 " + session.errors;
      // 并排打开仿真窗口时优先保留两个数字。逐档缩短提示，不能截到只剩斜杠的一侧。
      const compactState = commands.busy ? "Esc 取消" : commands.manualControl ? "/resume" : state;
      const pairs = [
        [state + "   /help 帮助   /quit 退出   ·   " + tools, "上下文  " + context],
        [state + "   /help  /quit   ·   " + tools, "上下文  " + context],
        [compactState + "  /help /quit  " + tools, "上下文  " + context],
        ["/help  /quit   ·   " + tools, "上下文  " + context],
        ["/help /quit  " + tools, context],
        [tools, context],
        ["", "上下文  " + context],
        ["", context],
        ["", "用 " + shortTokens(used) + " / 余 " + shortTokens(remaining)],
      ];
      const [left, right] = pairs.find(([a, b]) => visibleWidth(a) + visibleWidth(b) + (a ? 4 : 2) <= width)
        ?? ["", shortTokens(used, 0) + "/" + shortTokens(remaining, 0)];
      const gap = Math.max(0, width - visibleWidth(left) - visibleWidth(right) - 2);
      const color = used >= config.context.compact_after_tokens ? paint("33") : aqua;
      return [truncateToWidth(" " + dim(left) + " ".repeat(gap) + color(right), width, "")];
    },
  };
  ui.addChild(banner);
  ui.addChild(feed);
  ui.addChild(activity);
  ui.addChild(input);
  ui.addChild(status);
  mountEditor();
  ui.addInputListener(data => {
    if (matchesKey(data, "escape")) {
      if (editor.isShowingAutocomplete()) return;
      if (commands.busy) print(commands.cancel(), "info");
      else editor.setText("");
    } else if (matchesKey(data, "ctrl+c")) {
      if (commands.busy) print(commands.cancel(), "info");
      else if (editor.getText()) editor.setText("");
      else commands.quit();
    } else if (matchesKey(data, "ctrl+d") && !editor.getText()) {
      commands.quit();
    } else return;
    return { consume: true };
  });
  print("输入指令，或输入 / 选择命令。Tab 补全，↑↓ 选择，Enter 提交。", "info");
  if (profile.name === "reference") print("本地参考本体 · 时钟与内存标记 · 未连接机器人", "info");
  if (profile.set.setControl) print("Agent 控制 · /manual 交给操作员 · /resume 接管 · /observe 查看读数", "info");
  if (!engine.ready) print("可直接用 /observe 查看读数。模型对话需要在 pi-auth.json 或环境变量中配置 OPENAI_API_KEY 后重启。", "warn");
  ui.start();
  return { commands, session, done };
}
