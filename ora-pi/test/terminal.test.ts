import { test } from "node:test";
import { strict as assert } from "node:assert";
import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadProfile } from "../src/profile.ts";
import { readConfig } from "../src/config.ts";
import { deepSeek } from "../src/model.ts";
import { launchTerminal, printable, sessionLog } from "../src/terminal.ts";
import { Screen, tick, responder } from "./fixtures.ts";

const cfg = readConfig(undefined, {});

test("用 Pi 编辑器逐项操作斜杠菜单、参数补全、方向键、历史、粘贴、缩放和退出", async () => {
  const robot = await loadProfile("reference");
  const terminal = new Screen();
  const logs: string[] = [];
  const ui = launchTerminal(robot, cfg, deepSeek(cfg, ""), (_, t) => logs.push(t), terminal);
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
    await check("现在能看到什么", /未设置 DEEPSEEK_LOW_API_KEY/);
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
  const ui = launchTerminal(profile, cfg, deepSeek(cfg, "sk-local", mock.fetch), (_, t) => logs.push(t), screen);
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

test("取消模型请求同时清空队列，下一轮能正常执行，手动压缩后可清空及退出", async () => {
  const terminal = new Screen();
  const logs: string[] = [];
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const mock = responder((_body, signal) => {
    if (mock.requests.length !== 1) return "收到";
    return new Promise((_, reject) => {
      entered();
      signal!.addEventListener("abort", () => reject(new Error("已取消")), { once: true });
    });
  });
  const app = launchTerminal(await loadProfile("reference"), cfg, deepSeek(cfg, "sk-local", mock.fetch),
    (_, text) => logs.push(text), terminal);
  const running = app.commands.submit("运行");
  await ready;
  await app.commands.submit("排队");
  assert.equal(app.commands.waiting, 1);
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
  assert.ok(!printable("DEEPSEEK_LOW_API_KEY=example\x1b[31m").includes("example"));
});

test("逐次落盘响应 ID 和服务端总量，分辨零用量、缺报与半途断流，保留脱敏与日志权限", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ora-log-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "session.log");
  const chunk = (id: string, finish: boolean, total?: number) => ({
    id, model: "returned-model", choices: [{ index: 0, finish_reason: finish ? "stop" : null,
      delta: finish ? {} : { role: "assistant", reasoning_content: "private-reasoning", content: "收到" } }],
    // 故意让分项和总量不同。如果误用 Pi 重算值或把多块用量相加，读回断言应失败。
    usage: total === undefined ? null : { prompt_tokens: 10, completion_tokens: 6, total_tokens: total },
  });
  const replies = [
    [chunk("r1", false, 3), chunk("r1", true, 42)],
    [chunk("r2", false), chunk("r2", true, 0)],
    [chunk("r3", false), chunk("r3", true)],
    [chunk("r4-fixture-secret", false)],
  ];
  const engine = deepSeek(cfg, "fixture-secret", async () => new Response(
    replies.shift()!.map(value => "data: " + JSON.stringify(value) + "\n\n").join("") + "data: [DONE]\n\n",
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
    assert.match(rows.at(-1).text, /模型请求 4 次 · 已知用量 42 tokens · 用量缺失 2 次/);
    assert.match(rows.at(-1).text, /最近响应 ID r4-\[已隐藏\] · 用量未返回/);
  } finally { app.commands.quit(); await app.done; }
});

test("正常排队时按指令刷新快照，Ctrl+C 优先清输入再退出", async () => {
  const screen = new Screen();
  const mock = responder(() => "回复");
  const app = launchTerminal(await loadProfile("reference"), cfg, deepSeek(cfg, "sk-local", mock.fetch),
    () => {}, screen);
  const prompt = app.commands.submit("第一条");
  await app.commands.submit("第二条");
  await prompt;
  assert.equal(mock.requests.length, 2);
  assert.match(JSON.stringify(mock.requests[1].messages), /第二条/);
  assert.match(app.session.frames.latestId!, /-2$/);
  screen.type("清掉我");
  screen.input("\x03");
  assert.equal(screen.stopped, false);
  screen.input("\x03");
  await app.done;
  assert.ok(screen.stopped);
});
