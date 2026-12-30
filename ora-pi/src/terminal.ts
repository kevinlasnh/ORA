import { appendFileSync } from "node:fs";
import {
  Container, Editor, Markdown, matchesKey, ProcessTerminal, stripTerminalSequences, Text,
  TuiMainScreen, truncateToWidth, type Component, type MarkdownTheme, type Terminal,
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
const prefix: Record<Tone, string> = { user: title("› "), warn: paint("33")("! "), info: aqua("· "), plain: "" };

// 模型输出、工具文本和用户输入可能包含终端控制序列。显示和写 .log 前统一清理。
export function printable(text: string) {
  const key = process.env.DEEPSEEK_LOW_API_KEY?.trim();
  const safe = key ? text.replaceAll(key, "[已隐藏]") : text;
  return stripTerminalSequences(safe).replace(/[\x00-\x08\x0b-\x1f\x7f]/g, "")
    .replace(/\bsk-[\w-]{8,}/g, "[已隐藏]").replace(/(DEEPSEEK_LOW_API_KEY\s*=\s*)\S+/gi, "$1[已隐藏]");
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
  const feed = new Container();
  const input = new Container();
  let editor: Editor;
  let draft: Markdown | undefined;
  let answer = "";
  let closed = false;
  let finish!: () => void;
  const done = new Promise<void>(resolve => { finish = resolve; });
  const safeText = (text: string) => printable(engine.redact(text));
  const session = new Session(profile, config, engine, onEvent);
  const commands = new ConsoleSession(session, {
    print, status() {
      // 流中断时可能没有最终正文，丢弃未完成的渲染引用，避免下一轮覆盖前一轮的内容。
      if (!commands.busy) {
        draft = undefined;
        answer = "";
      }
      if (!closed) ui.requestRender();
    }, clear() {
      // 用新的编辑器同时清除撤销、粘贴缓存和输入历史。仅 setText("") 会让旧指令被上箭头召回。
      feed.clear();
      mountEditor();
      ui.requestRender(true);
    },
    quit() {
      if (closed) return;
      closed = true;
      ui.stop();
      finish();
    },
  });

  function append(component: Component) {
    feed.addChild(component);
    while (feed.children.length > config.terminal.history_lines) feed.removeChild(feed.children[0]);
    ui.requestRender();
  }
  function print(text: string, tone: Tone = "plain") {
    const safe = safeText(text);
    log(tone, safe);
    append(new Text(prefix[tone] + safe, 1, 0));
  }
  function onEvent(event: Output) {
    if (event.kind === "info") return print(event.text, "info");
    if (event.kind === "model_response") {
      // 服务端标识和工具编号同样来自外部，逐字段脱敏。明细只写日志，避免刷屏打断正文渲染。
      const r = event.value;
      return log(event.kind, r.purpose === "agent" ? "模型请求" : "历史压缩", {
        ...r, response_id: r.response_id && safeText(r.response_id),
        response_model: r.response_model && safeText(r.response_model),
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
    if (!draft) {
      draft = new Markdown("", 1, 0, markdown);
      append(draft);
    }
    answer = event.kind === "delta" ? answer + event.text : event.text;
    draft.setText(safeText(answer));
    if (event.kind === "answer") {
      log("answer", safeText(answer));
      draft = undefined;
      answer = "";
    }
    ui.requestRender();
  }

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
      const details = "   ·   " + engine.model.id + " / " + config.deepseek.reasoning;
      return [title(truncateToWidth(name + details, width))];
    },
  };
  const status: Component = {
    invalidate() {},
    render(width) {
      const left = commands.busy ? "执行中 · Esc 取消" + (commands.waiting ? " · 排队 " + commands.waiting : "")
        : commands.manualControl ? "操作员控制 · /resume 接管" : engine.ready ? "就绪" : "未配置 DEEPSEEK_LOW_API_KEY";
      const right = "   /help 帮助   /quit 退出   ·   工具 " + session.calls + " 次，失败 " + session.errors + " 次";
      return [dim(truncateToWidth(" " + left + right, width))];
    },
  };
  ui.addChild(banner);
  ui.addChild(feed);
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
  if (!engine.ready) print("可直接用 /observe 查看读数。模型对话需要配置 DEEPSEEK_LOW_API_KEY 后重启。", "warn");
  ui.start();
  return { commands, session, done };
}
