import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { Session, type Output } from "../src/loop.ts";
import { deepSeek } from "../src/model.ts";
import { loadProfile } from "../src/profile.ts";
import { responder, tick } from "./fixtures.ts";

const cfg = readConfig(undefined, {});

test("按 Pi 流式事件更新思考与执行状态，窗口增量不暴露思考，回执和清空后重新校准", async () => {
  // 首次请求逐块放行，让 Pi 处理每个真实的增量事件。后续工具轮和摘要复用本地回放。
  let open!: (output: ReadableStreamDefaultController<Uint8Array>) => void;
  const opened = new Promise<ReadableStreamDefaultController<Uint8Array>>(resolve => { open = resolve; });
  const mock = responder(body => body.tools ? "已执行" : "精简历史");
  let first = true;
  const engine = deepSeek(cfg, "local", async (...args) => {
    if (!first) return mock.fetch(...args);
    first = false;
    const stream = new ReadableStream<Uint8Array>({ start(output) { open(output); } });
    return new Response(stream, { headers: { "Content-Type": "text/event-stream" } });
  });
  const events: Output[] = [];
  const session = new Session(await loadProfile("reference"), cfg, engine, event => events.push(event));
  const initial = session.liveSize;
  const signal = new AbortController().signal;
  const running = session.prompt("更新标记", signal);
  assert.equal(session.thinking, false);
  assert.ok(session.liveSize > initial);
  const out = await opened;
  const request = session.liveSize;
  assert.equal(session.thinking, true);
  assert.equal(request, session.size);
  const send = async (delta: object, finish_reason: string | null = null) => {
    const chunk = { model: cfg.deepseek.model, choices: [{ index: 0, delta, finish_reason }] };
    out.enqueue(Buffer.from("data: " + JSON.stringify(chunk) + "\n\n"));
    await tick();
  };
  await send({ role: "assistant", reasoning_content: "隐藏推理" });
  assert.equal(session.thinking, true);
  assert.ok(session.liveSize > request);
  const thought = session.liveSize;
  await send({ content: "准备更新" });
  assert.equal(session.thinking, false);
  assert.ok(session.liveSize > thought);
  await send({ reasoning_content: "隐藏推理" });
  assert.equal(session.thinking, true);
  const answer = session.liveSize;
  await send({ tool_calls: [{ type: "function", id: "call_1", index: 0,
    function: { name: "label_set", arguments: JSON.stringify({ text: "测试" }) } }] });
  assert.ok(session.liveSize > answer);
  assert.equal(session.thinking, false);
  await send({}, "tool_calls");
  out.enqueue(Buffer.from("data: [DONE]\n\n"));
  out.close();
  await running;
  assert.equal(session.calls, 1);
  assert.equal(session.liveSize, session.size);
  assert.equal(session.thinking, false);
  assert.doesNotMatch(JSON.stringify(events), /隐藏推理/);
  const before = session.liveSize;
  const summary = session.compress(signal);
  assert.equal(session.thinking, true);
  assert.equal(session.liveSize, before);
  await summary;
  assert.equal(session.thinking, false);
  assert.ok(session.liveSize < before);
  assert.equal(session.liveSize, session.size);
  session.clear();
  assert.equal(session.liveSize, initial);
});

test("等待首包时取消任务立即退出思考状态，保留已提交的上下文", async () => {
  const controller = new AbortController();
  let enter!: () => void;
  const started = new Promise<void>(resolve => { enter = resolve; });
  const mock = responder((_, signal) => new Promise((_, reject) => {
    signal!.addEventListener("abort", () => reject(signal!.reason), { once: true });
    enter();
  }));
  const session = new Session(await loadProfile("reference"), cfg, deepSeek(cfg, "local", mock.fetch), () => {});
  const running = session.prompt("等待", controller.signal);
  await started;
  assert.equal(session.thinking, true);
  controller.abort();
  assert.equal(session.thinking, false);
  await assert.rejects(running, { name: "AbortError" });
  assert.equal(session.liveSize, session.size);
});
