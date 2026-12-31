import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { stripTerminalSequences, TuiMainScreen, visibleWidth } from "@earendil-works/pi-tui";
import { loadProfile } from "../src/profile.ts";
import { readConfig } from "../src/config.ts";
import { openAI } from "../src/model.ts";
import { launchTerminal, printable, sessionLog } from "../src/terminal.ts";
import { Screen, tick, responder } from "./fixtures.ts";

const cfg = readConfig();

test("启动标志缩小且顶部留白，用户消息上下各一行，动效独立于输入框顶边", async t => {
  // 取 Pi 实际排版后的整帧，避开不同终端的增量重绘序列。只推进动画时钟，不依赖机器速度。
  const start = t.mock.method(TuiMainScreen.prototype, "start");
  t.mock.timers.enable({ apis: ["setInterval"] });
  const noColor = process.env.NO_COLOR;
  delete process.env.NO_COLOR;
  t.after(() => {
    if (noColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = noColor;
  });
  const screen = new Screen();
  const app = launchTerminal(await loadProfile("reference"), cfg, openAI(cfg, ""), () => {}, screen);
  const ui = start.mock.calls[0].this as TuiMainScreen;
  const render = (width = screen.columns) => ui.render(width);
  const clean = () => render().map(row => stripTerminalSequences(row).trim());
  const activity = () => clean().find(row => row.includes("执行中"));
  let finish!: () => void;
  const hold = new Promise<void>(resolve => { finish = resolve; });
  t.mock.method(app.session, "prompt", () => hold);
  t.after(() => { finish(); app.commands.quit(); });
  assert.equal(clean()[0], "");
  assert.match(clean()[1], /^▄█▀█▄/);
  assert.match(render()[3], /48;5;30m/);
  assert.equal(clean()[5], "Open Robot-Use Agents");
  assert.ok(render().slice(1, 5).every(line => visibleWidth(line) <= 30));
  assert.ok(render(24)[1].includes("▄█▀█▄"));
  screen.rows = 12;
  assert.ok(render(38)[0].includes("ORA"));
  screen.rows = 25;
  assert.equal(activity(), undefined);
  const running = app.commands.submit("第一行\n第二行");
  const body = clean();
  const first = body.indexOf("❯ 第一行");
  assert.ok(body[first - 2]);
  assert.deepEqual(body.slice(first - 1, first + 3), ["", "❯ 第一行", "第二行", ""]);
  assert.match(body[first + 3], /^. 执行中$/);
  assert.equal(body[first + 4], "─".repeat(screen.columns));
  for (const row of render().slice(first, first + 2)) {
    assert.match(row, /48;5;24m/);
    assert.equal(visibleWidth(row), screen.columns);
  }
  for (const width of [12, 24, 27, 28, 29, 38, 40, 41, 80]) assert.ok(render(width).every(row => visibleWidth(row) <= width));
  const initial = activity();
  assert.ok(initial);
  t.mock.timers.tick(cfg.terminal.spinner_ms);
  assert.ok(activity() && activity() !== initial);
  // 动画在边框外。多行编辑器的顶部完整保留 Pi 自带的滚动提示。
  screen.input("\x1b[200~" + Array.from({ length: 10 }, (_, i) => "草稿" + i).join("\n") + "\x1b[201~");
  const tail = clean().slice(-screen.rows);
  const top = tail.findIndex(row => row.includes("执行中"));
  assert.match(tail[top], /^. 执行中$/);
  assert.match(tail[top + 1], /↑ 3 more/);
  assert.equal(tail[top + 2], "草稿3");
  finish();
  await running;
  assert.equal(activity(), undefined);
  await app.commands.submit("/clear");
  assert.ok(!clean().includes("❯ 第一行"));
  assert.ok(!clean().some(row => row.includes("草稿")));
});

test("真实 Pi 循环的正文与工具共享一行间隔，思考动效紧贴完整边框，底栏随用量更新", async t => {
  const start = t.mock.method(TuiMainScreen.prototype, "start");
  const screen = new Screen();
  // 让第一次回复同时带有可见正文和工具请求，第二次停在等待模型的阶段检查中间帧。
  let enter!: () => void, finish!: () => void;
  const waiting = new Promise<void>(resolve => { enter = resolve; });
  const hold = new Promise<void>(resolve => { finish = resolve; });
  const mock = responder(async () => {
    if (mock.requests.length === 1) return [{ name: "observation_capture", args: {} }];
    enter();
    await hold;
    return "\n\n已获取新读数。\n\n";
  });
  const engine = openAI(cfg, "local", async (...args) => {
    const response = await mock.fetch(...args);
    if (mock.requests.length > 1) return response;
    const item = {type:"message", id:"msg_intro", content:[{type:"output_text",text:"我先检查。"}]};
    const beforeTool = [
      {type:"response.output_item.added", output_index:0, item},
      {type:"response.output_text.delta", output_index:0, delta:"我先检查。"},
      {type:"response.output_item.done", output_index:0, item},
    ].map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + await response.text();
    return new Response(beforeTool, { headers: response.headers });
  });
  const app = launchTerminal(await loadProfile("reference"), cfg, engine, () => {}, screen);
  t.after(() => { finish(); app.commands.quit(); });
  const ui = start.mock.calls[0].this as TuiMainScreen;
  const render = (width = 80) => ui.render(width).map(row => stripTerminalSequences(row).trim());
  const usage = () => {
    const line = render().at(-1)!;
    assert.match(line, /\/help.*\/quit.*工具.*失败.*上下文/);
    const match = line.replaceAll(",", "").match(/已用 (\d+) \/ 剩余 (\d+)/);
    assert.ok(match);
    assert.equal(Number(match[1]), app.session.liveSize);
    assert.equal(Number(match[1]) + Number(match[2]), cfg.openai.context_window);
    return Number(match[1]);
  };
  const initial = usage();
  const prompt = app.commands.submit("刷新观测");
  await waiting;
  const rows = render();
  const text = rows.indexOf("我先检查。");
  const thinking = rows.findIndex(row => row.includes("思考中"));
  assert.match(rows[text - 2], /观测/);
  assert.equal(rows[text - 1], "");
  assert.equal(rows[text + 1], "");
  assert.match(rows[text + 2], /^· observation_capture/);
  assert.match(rows[text + 3], /^✓ observation_capture/);
  assert.equal(thinking, text + 5);
  assert.equal(rows[thinking - 1], "");
  assert.equal(rows[thinking + 1], "─".repeat(80));
  assert.ok(usage() > initial);
  finish();
  await prompt;
  const done = render();
  const answer = done.indexOf("已获取新读数。");
  assert.equal(answer, thinking);
  assert.equal(done[answer - 1], "");
  assert.equal(done[answer + 1], "");
  assert.equal(done[answer + 2], "─".repeat(80));
  assert.doesNotMatch(done.join("\n"), /思考中|执行中/);
  assert.ok(usage() > initial);
  // 两个正文段相邻时不能叠加各自的上下边距。窄屏也要同时显示斜杠两侧的值。
  screen.submit("/help");
  assert.equal(render()[answer + 2], "❯ /help");
  for (const width of [12, 18, 29, 38, 65, 80, 120]) {
    const footer = render(width).at(-1)!;
    assert.ok(visibleWidth(footer) <= width);
    assert.match(footer, /\d[k]?\s*\/\s*(?:剩余 |余 )?\d/);
  }
  await app.commands.submit("/clear");
  assert.equal(usage(), initial);
  // 进入长会话后两侧同时达到六位数，常规宽度仍应显示精确数字，极窄屏压缩到千位。
  t.mock.getter(app.session, "liveSize", () => 123456);
  assert.match(render(80).at(-1)!, /已用 123,456 \/ 剩余 376,544/);
  assert.equal(render(12).at(-1), "123k/377k");
  assert.match(app.commands.status(), /123456 .*剩余约 376544/);
});

test("NO_COLOR 下启动标志和用户消息保留图形与缩进，不输出颜色控制符", async t => {
  const start = t.mock.method(TuiMainScreen.prototype, "start");
  const noColor = process.env.NO_COLOR;
  process.env.NO_COLOR = "1";
  t.after(() => {
    if (noColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = noColor;
  });
  const screen = new Screen();
  const app = launchTerminal(await loadProfile("reference"), cfg, openAI(cfg, ""), () => {}, screen);
  t.after(() => app.commands.quit());
  screen.submit("/status");
  const rows = (start.mock.calls[0].this as TuiMainScreen).render(screen.columns);
  assert.ok(rows[3].includes("▄█▄"));
  assert.doesNotMatch(rows.slice(0, 7).join(""), /\x1b/);
  assert.equal(rows.find(row => row.includes("/status"))?.trim(), "❯ /status");
});

test("用 Pi 编辑器逐项操作斜杠菜单、参数补全、方向键、历史、粘贴、缩放和退出", async () => {
  const robot = await loadProfile("reference");
  const terminal = new Screen();
  const logs: string[] = [];
  const ui = launchTerminal(robot, cfg, openAI(cfg, ""), (_, t) => logs.push(t), terminal);
  const check = async (input: string, expected: RegExp) => {
    const offset = logs.length;
    terminal.submit(input);
    await tick();
    assert.match(logs.slice(offset).join("\n"), expected, input);
  };
  try {
    await tick();
    const provider = ui.commands.autocomplete();
    const options = { signal: new AbortController().signal };
    const menu = await provider.getSuggestions(["/"], 0, 1, options);
    assert.deepEqual(menu!.items.map(i => i.value), [
      "/help", "/status", "/card", "/tools", "/skills", "/observe", "/compact", "/clear", "/stop", "/quit",
    ]);
    for (const item of menu!.items) assert.ok(ui.commands.help().includes(item.value));
    assert.equal(await provider.getSuggestions(["@/"], 0, 2, options), null);
    terminal.type("/");
    await tick();
    terminal.input("\x1b[B");
    terminal.input("\r");
    await tick();
    assert.match(logs.join("\n"), /当前快照/);
    await check("/help", /Ctrl\+D/);
    await check("/card", /sensors\.md/);
    await check("/tools", /observation_read/);
    terminal.type("/tools la");
    await tick();
    terminal.input("\t");
    terminal.input("\r");
    await tick();
    assert.match(logs.at(-1)!, /"properties"/);
    await check("/skills", /compare-readings/);
    await check("/skills compare-readings", /以第二帧/);
    await check("/observe", /elapsed_ms/);
    const id = ui.session.frames.latestId!;
    await check("/observe " + id, new RegExp(id));
    terminal.input("\x1b[A");
    terminal.input("\r");
    await tick();
    assert.match(logs.at(-1)!, new RegExp(id));
    terminal.columns = 38;
    terminal.rows = 12;
    terminal.resize();
    terminal.input("\x1b[200~/status\x1b[201~");
    terminal.input("\r");
    await tick();
    assert.match(logs.at(-1)!, /当前快照/);
    await check("/tools unknown", /工具不存在/);
    await check("/skills invalid", /技能不存在/);
    await check("/observe stale", /已淘汰/);
    await check("/model", /未知命令/);
    await check("/reset", /未知命令/);
    await check("!echo", /不执行 Shell/);
    await check("/compact", /尚无/);
    await check("/stop", /无运行/);
    await check("现在能看到什么", /未设置 OPENAI_API_KEY/);
    await check("/clear", /已清空/);
    assert.equal(ui.session.frames.latestId, undefined);
    await check("/quit extra", /命令参数不符/);
    terminal.submit("/quit");
    await ui.done;
    assert.ok(terminal.stopped);
  } finally {
    ui.commands.quit();
  }
});

test("按本体能力显示控制权菜单，交还时清理快照，重新接管先采集，不请求模型", async () => {
  const profile = await loadProfile("reference");
  const transitions: boolean[] = [];
  profile.set.setControl = async active => { transitions.push(active); };
  const screen = new Screen();
  const mock = responder(() => "不应调用");
  const logs: string[] = [];
  const ui = launchTerminal(profile, cfg, openAI(cfg, "sk-local", mock.fetch), (_, t) => logs.push(t), screen);
  try {
    const menu = await ui.commands.autocomplete().getSuggestions(["/"], 0, 1, { signal: new AbortController().signal });
    assert.ok(["/manual", "/resume"].every(name => menu!.items.some(item => item.value === name)));
    await ui.commands.warmup();
    assert.match(logs.at(-1)!, /本地观测/);
    const first = ui.session.frames.latestId!;
    for (const input of ["/manual", "/manual", "/observe", "待命"]) await ui.commands.submit(input);
    assert.equal(ui.session.frames.latestId, undefined);
    assert.match(logs.join("\n"), /手动控制期间/);
    assert.match(ui.commands.status(), /人工控制/);
    await ui.commands.submit("/resume");
    await ui.commands.submit("/resume");
    assert.deepEqual(transitions, [false, true]);
    assert.ok(ui.session.frames.latestId && ui.session.frames.latestId !== first);
    assert.equal(ui.session.frames.read(first), undefined);
    assert.equal(mock.requests.length, 0);
  } finally { ui.commands.quit(); await ui.done; }
});

// 卡住第一轮请求，只有真实传播至 fetch 的中断信号才能结束等待，不靠固定延时猜测任务进度。
function interruptedRequest() {
  let entered!: (signal: AbortSignal) => void;
  const ready = new Promise<AbortSignal>(resolve => { entered = resolve; });
  const mock = responder((_body, signal) => {
    if (mock.requests.length !== 1) return "收到";
    return new Promise((_, reject) => {
      entered(signal!);
      signal!.addEventListener("abort", () => reject(new Error("已取消")), { once: true });
    });
  });
  return { ready, mock };
}

for (const stop of ["Esc", "Ctrl+C", "/stop"]) {
  test("接续前用 " + stop + " 同时取消新旧请求，不再启动下一次观测", async t => {
    const terminal = new Screen();
    const { ready, mock } = interruptedRequest();
    const app = launchTerminal(await loadProfile("reference"), cfg, openAI(cfg, "sk-local", mock.fetch),
      () => {}, terminal);
    t.after(() => app.commands.quit());
    const running = app.commands.submit("运行");
    await ready;
    terminal.submit("新指令");
    assert.equal(app.commands.waiting, 1);
    if (stop === "/stop") terminal.submit(stop);
    else terminal.input(stop === "Esc" ? "\x1b" : "\x03");
    await running;
    assert.equal(app.commands.waiting, 0);
    assert.equal(mock.requests.length, 1);
    assert.match(app.session.frames.latestId!, /-1$/);
    assert.equal(terminal.stopped, false);
  });
}

test("取消模型请求后下一轮能正常执行，手动压缩后可清空及退出", async t => {
  const terminal = new Screen();
  const logs: string[] = [];
  const { ready, mock } = interruptedRequest();
  const app = launchTerminal(await loadProfile("reference"), cfg, openAI(cfg, "sk-local", mock.fetch),
    (_, text) => logs.push(text), terminal);
  t.after(() => app.commands.quit());
  const running = app.commands.submit("运行");
  await ready;
  await app.commands.submit("/clear");
  assert.match(logs.at(-1)!, /执行中/);
  terminal.input("\x1b");
  await running;
  assert.equal(app.session.usage.last?.stop_reason, "aborted");
  assert.equal(app.session.usage.last?.total_tokens, null);
  assert.equal(app.commands.waiting, 0);
  assert.equal(mock.requests.length, 1);
  await app.commands.submit("继续");
  await app.commands.submit("/compact");
  assert.equal(app.session.summaries, 1);
  assert.equal(mock.requests.length, 3);
  assert.equal(app.session.usage.total, 205);
  assert.equal(app.session.usage.missing, 1);
  assert.match(logs.join("\n"), /收到/);
  terminal.input("\x04");
  await app.done;
  assert.ok(terminal.stopped);
  assert.ok(!printable("OPENAI_API_KEY=example\x1b[31m").includes("example"));
});

test("逐次落盘响应 ID 和服务端总量，分辨零用量、缺报与半途断流，保留脱敏与日志权限", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ora-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "session.log");
  const chunk = (id: string, finish: boolean, total?: number) => ({
    type: finish ? "response.completed" : "response.created",
    response: {id, model:"returned-model", status:"completed", service_tier:finish ? "fast" : null,
      usage:total === undefined ? null : {input_tokens:10, output_tokens:6, total_tokens:total}},
  });
  const replies = [
    [chunk("r1", false, 3), chunk("r1", true, 42)],
    [chunk("r2", false), chunk("r2", true, 0)],
    [chunk("r3", false), chunk("r3", true)],
    [chunk("r4-fixture-secret", false)],
  ];
  const engine = openAI(cfg, "fixture-secret", async () => new Response(
    replies.shift()!.flatMap(value => value.type === "response.created" ? [value,
      {type:"response.output_item.done", output_index:0, item:{type:"reasoning",id:"rs_1",summary:[],encrypted_content:"private-reasoning"}},
      {type:"response.output_item.done", output_index:1, item:{type:"message",id:"msg_1",content:[{type:"output_text",text:"收到"}]}}] : [value]).map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n",
    { headers: { "Content-Type": "text/event-stream" } }));
  const app = launchTerminal(await loadProfile("reference"), cfg, engine, sessionLog(path), new Screen());
  try {
    for (const input of ["第一条", "/compact", "第二条", "第三条", "/clear", "/status"]) await app.commands.submit(input);
    const raw = readFileSync(path, "utf8");
    assert.equal(statSync(path).mode & 0o777, 0o600);
    assert.doesNotMatch(raw, /private-reasoning|fixture-secret/);
    const rows = raw.trim().split("\n").map(line => JSON.parse(line));
    const records = rows.filter(row => row.kind === "model_response");
    assert.deepEqual(records.map(r => [r.response_id, r.total_tokens, r.purpose, r.stop_reason]), [
      ["r1", 42, "agent", "stop"], ["r2", 0, "compact", "stop"],
      ["r3", null, "agent", "stop"], ["r4-[已隐藏]", null, "agent", "error"],
    ]);
    assert.ok(records.every(r => r.response_model === "returned-model"));
    assert.deepEqual(records.map(r => r.service_tier), ["fast", "fast", "fast", null]);
    assert.match(rows.at(-1).text, /gpt-6\.3-astra · fast · low/);
    assert.match(rows.at(-1).text, /服务端等级 未返回/);
    assert.match(rows.at(-1).text, /模型请求 4 次 · 已知用量 42 tokens · 用量缺失 2 次/);
    assert.match(rows.at(-1).text, /最近响应 ID r4-\[已隐藏\] · 用量未返回/);
  } finally { app.commands.quit(); await app.done; }
});

test("输入新指令同步回显并打断模型，接续后不覆盖旧回复，Ctrl+C 优先清输入再退出", async t => {
  const start = t.mock.method(TuiMainScreen.prototype, "start");
  const screen = new Screen();
  const { ready, mock } = interruptedRequest();
  const messages: string[] = [];
  const app = launchTerminal(await loadProfile("reference"), cfg, openAI(cfg, "sk-local", mock.fetch),
    (kind, text) => { if (kind === "user") messages.push(text); }, screen);
  t.after(() => app.commands.quit());
  const prompt = app.commands.submit("第一条");
  const old = await ready;
  // 中断发生在已经收到一些文字、尚无最终正文的时候。旧的 Markdown 组件不能再接收下一轮文字。
  app.session.emit({ kind: "delta", text: "中断前的文字" });
  screen.submit("第二条");
  assert.ok(old.aborted);
  assert.deepEqual(messages, ["第一条", "第二条"]);
  screen.submit("第三条");
  await prompt;
  assert.deepEqual(messages, ["第一条", "第二条", "第三条"]);
  assert.equal(mock.requests.length, 2);
  assert.match(JSON.stringify(mock.requests[1].input), /第二条.*第三条/);
  assert.match(app.session.frames.latestId!, /-2$/);
  const rows = (start.mock.calls[0].this as TuiMainScreen).render(screen.columns);
  const text = rows.map(row => stripTerminalSequences(row).trim()).join("\n");
  assert.match(text, /中断前的文字.*❯ 第二条.*❯ 第三条.*收到/s);
  assert.doesNotMatch(text, /切换指令|已排队/);
  screen.type("清掉我");
  screen.input("\x03");
  assert.equal(screen.stopped, false);
  screen.input("\x03");
  await app.done;
  assert.ok(screen.stopped);
});
