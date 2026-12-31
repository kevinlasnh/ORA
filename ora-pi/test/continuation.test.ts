import { strict as assert } from "node:assert";
import { test } from "node:test";
import { ConsoleSession } from "../src/commands.ts";
import { readConfig } from "../src/config.ts";
import { estimate } from "../src/context.ts";
import { failure, tool, Type } from "../src/contract.ts";
import { Session } from "../src/loop.ts";
import { openAI } from "../src/model.ts";
import { loadProfile } from "../src/profile.ts";
import { instruction } from "../src/tools.ts";
import { responder } from "./fixtures.ts";

const cfg = readConfig();
const signal = () => new AbortController().signal;
const view = { status() {}, print() {}, clear() {}, quit() {} };

test("包含常驻前缀时，449999 不压缩，450000 正好触发，单条超窗不会堵住下一次输入", async () => {
  const robot = await loadProfile("reference");
  const sample = { timestamp_ms: 1, state: {} };
  robot.set.capture = () => sample;
  assert.equal(cfg.openai.context_window, 500000);
  assert.equal(cfg.context.compact_after_tokens, 450000);
  for (const budget of [449999, 450000]) {
    const mock = responder(body => body.tools ? "收到" : "旧记录");
    const s = new Session(robot, cfg, openAI(cfg, "local", mock.fetch), () => {});
    // 观测编号固定宽度，用一字三字节的中文填充，不依赖本体说明文字是否变长。
    const current = instruction("当前任务", { ...sample, id: "12345678-1" });
    const old = { role: "user" as const, content: "", timestamp: 0 };
    old.content = "旧".repeat(budget - estimate([s.system, old, current], cfg.context.image_tokens));
    s.history = [old];
    await s.prompt("当前任务", signal());
    assert.equal(s.summaries, Number(budget === 450000));
    const main = mock.requests.at(-1)!;
    assert.equal(main.input[0].content, robot.system);
    assert.match(JSON.stringify(main.input.at(-1)), /当前任务/);
    if (s.summaries) {
      assert.doesNotMatch(JSON.stringify(mock.requests[0]), /当前任务|sensors\.md/);
      assert.ok(s.size < cfg.context.keep_recent_tokens);
    }
    const previous = s.history;
    await assert.rejects(s.prompt("超".repeat(500000), signal()), /单条指令过长/);
    assert.equal(s.history, previous);
    assert.equal(mock.requests.length, 1 + s.summaries);
  }
});

test("服务端用量提前到达阈值时也会压缩，紧随其后的主请求失败仍保存摘要和新指令", async () => {
  const mock = responder(body => {
    if (!body.tools) return "已整理";
    if (mock.requests.length > 1) throw new Error("主请求断开");
    return "旧回答";
  });
  const engine = openAI(cfg, "local", async (...args) => {
    const response = await mock.fetch(...args);
    const data = (await response.text()).replace('"total_tokens":101', '"total_tokens":450000');
    return new Response(data, { headers: response.headers });
  });
  const s = new Session(await loadProfile("reference"), cfg, engine, () => {});
  await s.prompt("首轮", signal());
  assert.equal(s.size, 450000);
  await assert.rejects(s.prompt("后续要求", signal()));
  assert.equal(s.summaries, 1);
  assert.equal(mock.requests.length, 3);
  assert.match(JSON.stringify(s.history), /已整理.*后续要求/);
  assert.doesNotMatch(JSON.stringify(s.history), /旧回答/);
  assert.ok(s.size < 450000);
  assert.deepEqual(mock.requests[0].tools, mock.requests[2].tools);
});

test("摘要截断后保留历史，下一批回执突破预留区时停止请求，不再调用模型或重放动作", async () => {
  const robot = await loadProfile("reference");
  let actions = 0;
  robot.set.tools.push(tool({
    name: "large_reply", description: "大回执", parameters: Type.Object({}),
    run() { actions++; return { state_changed: true, data: "读".repeat(42000) }; },
  }));
  const mock = responder(body => {
    if (actions && body.tools) throw new Error("摘要截断后不应再次请求工具");
    return body.tools ? [{ name: "large_reply", args: {} }] : "半截摘要";
  });
  const engine = openAI(cfg, "local", async (...args) => {
    const response = await mock.fetch(...args);
    // 仅模拟摘要达到输出上限，保留工具响应的正常完成事件。
    const raw = await response.text();
    const data = mock.requests.at(-1)?.tools ? raw : raw.replace("response.completed", "response.incomplete")
      .replace('"status":"completed"', '"status":"incomplete","incomplete_details":{"reason":"max_output_tokens"}');
    return new Response(data, { headers: response.headers });
  });
  const s = new Session(robot, cfg, engine, () => {});
  s.history = [{ role: "user", timestamp: 0, content: "历".repeat(450000) }];
  await assert.rejects(s.prompt("执行一次", signal()), /预留输出空间/);
  assert.equal(actions, 1);
  assert.equal(s.summaries, 0);
  assert.equal(mock.requests.length, 2);
  assert.equal(s.history.at(-1)?.role, "toolResult");
  assert.equal(s.history[0].content.length, 450000);
});

test("自动摘要期间插话，中断摘要且保留原文，新一轮带最新观测处理补充消息", async () => {
  const options = { ...cfg, context: { ...cfg.context, compact_after_tokens: 5000, keep_recent_tokens: 1500 } };
  let enter!: (signal: AbortSignal) => void;
  const started = new Promise<AbortSignal>(resolve => { enter = resolve; });
  const mock = responder((body, signal) => {
    if (body.tools) return "完成";
    if (mock.requests.length > 1) return "旧任务摘要";
    return new Promise((_, reject) => {
      enter(signal!);
      signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    });
  });
  const s = new Session(await loadProfile("reference"), options, openAI(options, "local", mock.fetch), () => {});
  s.history = [{ role: "user", timestamp: 0, content: "原".repeat(5500) }];
  const commands = new ConsoleSession(s, view);
  const first = commands.submit("拿起来");
  const initial = await started;
  await commands.submit("改用左手");
  assert.ok(initial.aborted);
  await first;
  assert.equal(s.summaries, 1);
  assert.equal(mock.requests.length, 3);
  assert.match(JSON.stringify(mock.requests[1]), /原原原/);
  assert.match(JSON.stringify(mock.requests[2].input), /旧任务摘要.*拿起来.*改用左手/);
  assert.match(s.frames.latestId!, /-2$/);
});

test("动作中插话会停止本批后续工具，保留部分位移回执，停止前不并发发起下一轮", async () => {
  const robot = await loadProfile("reference");
  let ready!: (signal: AbortSignal) => void;
  const inFlight = new Promise<AbortSignal>(resolve => { ready = resolve; });
  let finish!: () => void;
  const stopped = new Promise<void>(resolve => { finish = resolve; });
  let calls = 0;
  robot.set.tools.push(tool({
    name: "motion", description: "模拟慢动作", parameters: Type.Object({}),
    async run(_, ctx) {
      calls++;
      ready(ctx.signal!);
      await stopped;
      return failure("aborted", "有部分位移", false, true);
    },
  }));
  const mock = responder(() => mock.requests.length === 1
    ? [{ name: "motion", args: {} }, { name: "motion", args: {} }] : "已重新观测");
  const s = new Session(robot, cfg, openAI(cfg, "local", mock.fetch), () => {});
  const commands = new ConsoleSession(s, view);
  const running = commands.submit("移动");
  const action = await inFlight;
  await commands.submit("先别动");
  assert.ok(action.aborted);
  await commands.submit("只看位置");
  assert.equal(mock.requests.length, 1);
  assert.match(s.frames.latestId!, /-1$/);
  finish();
  await running;
  assert.equal(calls, 1);
  assert.equal(mock.requests.length, 2);
  assert.equal(s.cancelled, 2);
  const messages = mock.requests[1].input;
  assert.deepEqual(messages.filter(m => m.type === "function_call_output").map(m => JSON.parse(String(m.output)).state_changed), [true, false]);
  assert.match(JSON.stringify(messages.at(-1)), /先别动.*只看位置.*previous_request_interrupted/);
  assert.match(s.frames.latestId!, /-2$/);
});

test("首帧采集中插话只发送新快照，传递中断事件且两条原话各出现一次", async () => {
  const robot = await loadProfile("reference");
  let captures = 0;
  robot.set.capture = async signal => {
    if (++captures === 1) {
      await new Promise<void>(resolve => signal!.addEventListener("abort", () => resolve(), { once: true }));
      return { timestamp_ms: 1, state: "已作废" };
    }
    return { timestamp_ms: 2, state: "当前读数" };
  };
  const mock = responder(() => "收到");
  const s = new Session(robot, cfg, openAI(cfg, "local", mock.fetch), () => {});
  const commands = new ConsoleSession(s, view);
  const first = commands.submit("拿一下");
  await commands.submit("先只观察");
  await first;
  assert.equal(mock.requests.length, 1);
  const transcript = JSON.stringify(mock.requests[0].input);
  assert.deepEqual(transcript.match(/拿一下|先只观察/g), ["拿一下", "先只观察"]);
  assert.match(transcript, /当前读数.*previous_request_interrupted/);
  assert.doesNotMatch(transcript, /已作废/);
  assert.equal(captures, 2);
  assert.match(commands.status(), /500000.*450000.*Robot Card 原文常驻/);
});
