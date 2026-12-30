import { test } from "node:test";
import { strict as assert } from "node:assert";
import { loadProfile } from "../src/profile.ts";
import { readConfig } from "../src/config.ts";
import { deepSeek } from "../src/model.ts";
import { launchTerminal, printable } from "../src/terminal.ts";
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
  assert.equal(app.commands.waiting, 0);
  assert.equal(mock.requests.length, 1);
  await app.commands.submit("继续");
  await app.commands.submit("/compact");
  assert.equal(app.session.summaries, 1);
  assert.equal(mock.requests.length, 3);
  assert.match(logs.join("\n"), /收到/);
  terminal.input("\x04");
  await app.done;
  assert.ok(terminal.stopped);
  assert.ok(!printable("DEEPSEEK_LOW_API_KEY=example\x1b[31m").includes("example"));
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
