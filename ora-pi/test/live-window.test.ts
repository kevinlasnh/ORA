import { strict as assert } from "node:assert";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { Session, type Output } from "../src/loop.ts";
import { openAI } from "../src/model.ts";
import { loadProfile } from "../src/profile.ts";
import { responder, tick } from "./fixtures.ts";

const cfg = readConfig();

test("按 Pi 流式事件更新思考与执行状态，窗口增量不暴露思考，回执和清空后重新校准", async () => {
  // 首次请求逐块放行，让 Pi 处理每个真实的增量事件。后续工具轮和摘要复用本地回放。
  let open!: (output: ReadableStreamDefaultController<Uint8Array>) => void;
  const opened = new Promise<ReadableStreamDefaultController<Uint8Array>>(resolve => { open = resolve; });
  const mock = responder(body => body.tools ? "已执行" : "精简历史");
  let first = true;
  const engine = openAI(cfg, "local", async (...args) => {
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
  const send = async (chunk: object) => {
    out.enqueue(Buffer.from("data: " + JSON.stringify(chunk) + "\n\n"));
    await tick();
  };
  const thoughtPart = async (output_index: number) => {
    const item = {type:"reasoning", id:"rs_"+output_index, summary:[]};
    await send({type:"response.output_item.added", output_index, item});
    await send({type:"response.reasoning_summary_text.delta", output_index, delta:"隐藏推理"});
    await send({type:"response.output_item.done", output_index, item});
  };
  await thoughtPart(0);
  assert.equal(session.thinking, true);
  assert.ok(session.liveSize > request);
  const thought = session.liveSize;
  const message = {type:"message", id:"msg_1", content:[{type:"output_text", text:"准备更新"}]};
  await send({type:"response.output_item.added", output_index:1, item:message});
  await send({type:"response.output_text.delta", output_index:1, delta:"准备更新"});
  await send({type:"response.output_item.done", output_index:1, item:message});
  assert.equal(session.thinking, false);
  assert.ok(session.liveSize > thought);
  await thoughtPart(2);
  assert.equal(session.thinking, true);
  const answer = session.liveSize;
  const item = {type:"function_call", id:"fc_1", call_id:"call_1", name:"label_set", arguments:JSON.stringify({text:"测试"})};
  await send({type:"response.output_item.added", output_index:3, item});
  await send({type:"response.function_call_arguments.delta", output_index:3, delta:item.arguments});
  assert.ok(session.liveSize > answer);
  assert.equal(session.thinking, false);
  await send({type:"response.output_item.done", output_index:3, item});
  await send({type:"response.completed", response:{status:"completed", id:"resp_1"}});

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
  const session = new Session(await loadProfile("reference"), cfg, openAI(cfg, "local", mock.fetch), () => {});
  const running = session.prompt("等待", controller.signal);
  await started;
  assert.equal(session.thinking, true);
  controller.abort();
  assert.equal(session.thinking, false);
  await assert.rejects(running, { name: "AbortError" });
  assert.equal(session.liveSize, session.size);
});
