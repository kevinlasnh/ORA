import { strict as assert } from "node:assert";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readConfig } from "../src/config.ts";
import { type Receipt, Snapshots } from "../src/tools.ts";
import { configuredProfile, loadProfile } from "../src/profile.ts";
import { Session, type Output } from "../src/loop.ts";
import { credential, openAI } from "../src/model.ts";
import { compact } from "../src/context.ts";
import { tool, Type } from "../src/contract.ts";
import { responder, type Reply } from "./fixtures.ts";

const cfg = readConfig();
const signal = () => new AbortController().signal;

test("真实 SDK 请求只含机器人资料和工具，技能按需加载，逐次记录模型错误，图片与深度分流", async () => {
  const robot = await loadProfile("reference");
  assert.match(robot.system, /sensors\.md/);
  const skill = robot.skills.get("compare-readings")!;
  assert.ok(robot.system.includes(skill.description));
  assert.ok(!robot.system.includes(skill.read()));
  const capture = robot.set.capture;
  robot.set.capture = async () => ({
    ...await capture(), local: { depth: "LOCAL_DEPTH_BUFFER" },
    images: { front: { type: "image", data: "AQID", mimeType: "image/png" } },
  });
  let trials = 0;
  robot.set.tools.push(tool({
    name: "fault", description: "错误回执", parameters: Type.Object({}),
    run() { trials++; throw new Error("sample fault"); },
  }));
  const replies: Reply[] = [
    [
      { name: "skill_load", args: { name: skill.name } },
      { name: "label_set", args: { text: "甲" } },
      { name: "observation_capture", args: {} },
      { name: "label_set", args: {} },
      { name: "missing", args: {} },
      { name: "fault", args: {} },
      { name: "skill_load", args: { name: "../invalid" } },
    ],
    "已读取", "历史已整理", "继续。",
  ];
  const mock = responder(() => replies.shift()!);
  const events: Output[] = [];
  const session = new Session(robot, cfg, openAI(cfg, "sk-local", mock.fetch), event => events.push(event));
  await session.prompt("读数并修改标记", signal());
  const [first, afterTools] = mock.requests;
  assert.equal(first.model, cfg.openai.model);
  assert.equal(first.stream, true);
  assert.equal(first.include.includes("reasoning.encrypted_content"), true);
  assert.equal(first.model, "gpt-6.3-astra");
  assert.equal(first.max_output_tokens, 16384);
  assert.equal(first.service_tier, "fast");
  assert.equal(first.store, false);
  assert.ok(!("thinking" in first) && !("max_tokens" in first));
  assert.equal(first.reasoning.effort, "low");
  assert.equal(first.input[0].role, "system");
  assert.equal(first.input.length, 2);
  assert.equal(afterTools.input[2].type, "reasoning");
  assert.match(JSON.stringify(afterTools.input[2]), /fixture-internal/);
  assert.ok(!("reasoning_effort" in first));
  assert.ok(first.tools?.every(tool => tool.strict === false));
  assert.match(JSON.stringify(afterTools.input), /data:image\/png;base64,AQID/);
  assert.doesNotMatch(JSON.stringify(events), /fixture-internal/);
  const wire = JSON.stringify(first.input);
  assert.ok(wire.includes(JSON.stringify(robot.system).slice(1, -1)));
  assert.ok(!wire.includes(skill.read()));
  assert.match(wire, /data:image\/png;base64,AQID/);
  assert.doesNotMatch(wire, /LOCAL_DEPTH_BUFFER|AGENTS\.md|coding assistant|gpt-|OPENAI_API_KEY/i);
  assert.deepEqual(first.tools?.map(t => t.name).sort(), ["fault", "label_set", "observation_capture", "observation_read", "skill_load"]);
  assert.equal(session.calls, 7);
  assert.equal(session.errors, 4);
  assert.equal(session.failures.get("label_set · tool_call_error"), 1);
  assert.equal(session.cancelled, 0);
  assert.equal(trials, 1);
  const records = events.filter(e => e.kind === "receipt").map(e => e.value);
  assert.equal((records[0].data as {content:string}).content, skill.read());
  assert.equal(records[1].state_changed, true);
  assert.notEqual(records[2].observation_id, records[1].observation_id);
  assert.equal((session.frames.read()!.state as {label:string}).label, "甲");
  assert.deepEqual(records.slice(3).map(r => r.error), ["tool_call_error", "tool_call_error", "tool_exception", "skill_missing"]);
  assert.equal(records[5].state_changed, null);
  const feedback = afterTools.input.filter(m => m.type === "function_call_output");
  assert.equal(feedback.length, records.length);
  for (const [i, m] of feedback.entries()) {
    assert.deepEqual(JSON.parse(typeof m.output === "string" ? m.output : m.output![0].text!), records[i]);
    assert.equal(m.call_id, records[i].call_id.split("|")[0]);
    assert.ok(JSON.stringify(m.output).includes("state_changed"));
  }
  assert.ok(events.some(e => e.kind === "delta" && e.text === "已读取"));
  await session.compress(signal());
  assert.equal(session.history.length, 1);
  assert.equal(mock.requests[2].tools, undefined);
  assert.equal(mock.requests[2].service_tier, "fast");
  assert.equal(mock.requests[2].reasoning.effort, "low");
  assert.equal(mock.requests[2].max_output_tokens, cfg.context.summary_tokens);
  assert.doesNotMatch(JSON.stringify(mock.requests[2]), /sensors\.md|base64|LOCAL_DEPTH_BUFFER|fixture-internal/);
  await session.prompt("继续", signal());
  const responses = events.filter(e => e.kind === "model_response").map(e => e.value);
  assert.deepEqual(responses.map(r => [r.purpose, r.response_id, r.total_tokens, r.stop_reason]), [
    ["agent", "res-1", 101, "toolUse"], ["agent", "res-2", 102, "stop"],
    ["compact", "res-3", 103, "stop"], ["agent", "res-4", 104, "stop"],
  ]);
  assert.deepEqual(responses.map(r => r.service_tier), ["fast", "default", "default", "default"]);
  assert.deepEqual(responses[0].tool_call_ids, records.map(r => r.call_id));
  assert.doesNotMatch(JSON.stringify(mock.requests), /res-1|model_response|total_tokens/);
  assert.deepEqual(mock.requests[3].input[0], first.input[0]);
  assert.deepEqual(mock.requests[3].tools, first.tools);
  assert.match(JSON.stringify(mock.requests[3].input), /历史已整理/);
  session.clear();
  assert.equal(session.usage.total, 410);
  assert.equal(session.history.length, 0);
  assert.equal(session.frames.latestId, undefined);
  assert.equal(session.system.content, robot.system);
});

test("同名工具依本体选择参数，旧快照与 SDK 复用缓冲互相独立，过期编号不回退", async () => {
  const profile = await loadProfile("reference");
  const sample = { timestamp_ms: 1, state: { angle: 2 }, local: new Float32Array([2]) };
  const frames = new Snapshots({ capture: () => sample, tools: [] }, 2);
  const a = await frames.capture();
  sample.state.angle = 5;
  sample.local[0] = 5;
  await frames.capture();
  (a.local as Float32Array)[0] = 66;
  assert.deepEqual(frames.read(a.id)?.state, { angle: 2 });
  assert.equal((frames.read(a.id)!.local as Float32Array)[0], 2);
  await frames.capture();
  assert.equal(frames.read(a.id), undefined);
  profile.set.tools = [tool({
    name: "label_set", description: "按编号写入", parameters: Type.Object({ number: Type.Number() }),
    run({ number }) { return { data: number, state_changed: true }; },
  })];
  const results: Receipt[] = [];
  const replies: Reply[] = [[{ name: "label_set", args: { number: 6 } },
    { name: "observation_read", args: { observation_id: a.id } }], "完成"];
  const mock = responder(() => replies.shift()!);
  const s = new Session(profile, cfg, openAI(cfg, "sk-local", mock.fetch), event => {
    if (event.kind === "receipt") results.push(event.value);
  });
  await s.prompt("记号", signal());
  assert.equal(results[0].data, 6);
  assert.equal(results[1].error, "snapshot_missing");
  assert.equal(results[1].observation_id, a.id);
  assert.ok(!JSON.stringify(mock.requests[0].tools).includes("更新当前进程"));
});

test("Pi 在长工具循环中自动压缩，不拆工具回执，失败时保留原会话", async () => {
  const profile = await loadProfile("reference");
  const auto = { ...cfg, context: { ...cfg.context, compact_after_tokens: 380, keep_recent_tokens: 70 } };
  let turn = 0;
  const mock = responder(body => {
    if (!body.tools) return "上一次会话摘要";
    return ++turn === 1 ? "长".repeat(720) : turn === 2 ? [{ name: "observation_capture", args: {} }] : "完成";
  });
  const s = new Session(profile, auto, openAI(auto, "sk-local", mock.fetch), () => {});
  await s.prompt("第一个任务", signal());
  await s.prompt("新指令", signal());
  assert.ok(s.summaries >= 1);
  assert.equal(s.usage.requests, mock.requests.length);
  assert.equal(s.usage.missing, 0);
  const last = mock.requests.at(-1)!;
  assert.match(JSON.stringify(last.input), /新指令/);
  assert.deepEqual(last.input[0], mock.requests[0].input[0]);
  const calls = last.input.filter(m => m.type === "function_call").map(m => m.call_id);
  assert.equal(calls.length, 1);
  assert.deepEqual(last.input.filter(m => m.type === "function_call_output").map(m => m.call_id), calls);
  const history = structuredClone(s.history);
  const broken = responder(() => { throw new Error("网络异常"); });
  await assert.rejects(compact(s.history, cfg.context, openAI(cfg, "sk-local", broken.fetch), signal(), true));
  assert.deepEqual(s.history, history);
});

test("请求只带最近的图像批次，旧帧仍可回读，按实际图像量估算压缩阈值", async () => {
  const robot = await loadProfile("reference");
  let count = 0;
  robot.set.capture = () => ({
    timestamp_ms: ++count, state: { count }, local: "private-buffer",
    images: { front: { type: "image", data: Buffer.from("pic" + count).toString("base64"), mimeType: "image/png" } },
  });
  const options = { ...cfg, context: { ...cfg.context, image_batches: 1, image_tokens: 10000, compact_after_tokens: 15000 } };
  const mock = responder(() => "已读");
  const s = new Session(robot, options, openAI(options, "sk-local", mock.fetch), () => {});
  await s.prompt("第一帧", signal());
  const first = s.frames.latestId!;
  await s.prompt("第二帧", signal());
  const wire = JSON.stringify(mock.requests[1].input);
  assert.equal(mock.requests.length, 2);
  assert.doesNotMatch(wire, /private-buffer|cGljMQ==/);
  assert.match(wire, /cGljMg==/);
  assert.ok(wire.includes(first) && wire.includes("第一帧"));
  assert.equal(s.frames.read(first)?.images?.front.data, "cGljMQ==");
  assert.ok(s.size < options.context.compact_after_tokens);
});

test("自动摘要异常时只保留原历史，不重复执行动作，不丢失当前用户请求", async () => {
  const profile = await loadProfile("reference");
  const options = { ...cfg, context: { ...cfg.context, compact_after_tokens: 350, keep_recent_tokens: 50 } };
  let attempts = 0, turns = 0;
  const mock = responder(body => {
    if (!body.tools) { attempts++; throw new Error("摘要异常"); }
    return ++turns === 1 ? "原始历史".repeat(150) : turns === 2 ? [{ name: "label_set", args: { text: "甲" } }] : "完成";
  });
  const s = new Session(profile, options, openAI(options, "sk-local", mock.fetch), () => {});
  await s.prompt("开始", signal());
  await s.prompt("记录新读数", signal());
  assert.equal(attempts, 1);
  assert.equal(s.usage.requests, mock.requests.length);
  assert.equal(s.usage.missing, 1);
  assert.equal(s.calls, 1);
  assert.match(JSON.stringify(mock.requests.at(-1)!.input), /原始历史.*记录新读数/);
});

test("每个本体有独立的 Card 与技能目录，支持空技能列表，正文只在预览或使用时读取", async t => {
  const root = mkdtempSync(join(tmpdir(), "ora-bodies-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const name of ["arm-a", "arm-b"]) {
    const card = join(root, name, "card");
    mkdirSync(join(card, "nested"), { recursive: true });
    writeFileSync(join(card, "ROBOT.md"), name);
    writeFileSync(join(card, "nested", "dimensions.yaml"), "width_mm: 42");
    writeFileSync(join(card, "nested", "sample.py"), "raise Exception('只当文本读取')");
    writeFileSync(join(card, ".env"), "hidden-entry");
    writeFileSync(join(card, "mesh.bin"), Buffer.from([0, 1, 2]));
    const tools = join(root, name, "tools");
    mkdirSync(tools);
    writeFileSync(join(tools, "index.mts"),
      "export function createTools() { return { capture: () => ({ timestamp_ms: 1, state: {} }), tools: [] }; }");
  }
  const skill = join(root, "arm-a", "skills", "a-only");
  mkdirSync(skill, { recursive: true });
  const path = join(skill, "SKILL.md");
  const header = "---\nname: a-only\ndescription: 测试简介\n---\n";
  writeFileSync(path, header + "旧正文");
  const a = await loadProfile("arm-a", root);
  const b = await loadProfile("arm-b", root);
  writeFileSync(path, header + "手工更新的正文");
  assert.match(a.system, /arm-a[\s\S]+width_mm: 42[\s\S]+只当文本读取[\s\S]+a-only/);
  assert.doesNotMatch(a.system, /hidden-entry|mesh.bin|arm-b|旧正文/);
  assert.equal(a.skills.get("a-only")!.read(), "手工更新的正文");
  assert.doesNotMatch(b.system, /arm-a|a-only|skill_load/);
  const empty = new Session(b, cfg, openAI(cfg, ""), () => {});
  assert.deepEqual(empty.tools.map(t => t.name), ["observation_capture", "observation_read"]);
  // 外部本体只从显式目录加载。不会把运行配置送进 Card，也不能在静态检查时启动设备。
  const second = join(root, "arm-c");
  mkdirSync(join(second, "card"), { recursive: true });
  mkdirSync(join(second, "tools"));
  writeFileSync(join(second, "card", "ROBOT.md"), "独立本体");
  writeFileSync(join(second, "config.yaml"), "value: hidden-config");
  writeFileSync(join(second, "tools", "index.mts"),
    "export function createTools({Type,tool}, config) {" +
    " let status=0; return { start: async o=>{status=o.snapshots}, close: async()=>{status=-1}," +
    " capture:()=>({timestamp_ms:1,state:status,local:config.value})," +
    " tools:[tool({name:'ping',description:'测试',parameters:Type.Object({}),run:()=>({state_changed:false})})] }; }");
  const selected = await configuredProfile("reference", second);
  assert.equal(selected.name, "arm-c");
  assert.doesNotMatch(selected.system, /hidden-config/);
  assert.equal(selected.set.tools[0].name, "ping");
  assert.equal((await selected.set.capture()).state, 0);
  assert.equal((await selected.set.capture()).local, "hidden-config");
  await selected.set.start!({ snapshots: cfg.context.snapshots });
  assert.equal((await selected.set.capture()).state, cfg.context.snapshots);
  await selected.set.close!();
  assert.equal((await selected.set.capture()).state, -1);
});

test("OpenAI 密钥依次使用非空环境变量、ORA 指定目录或 XDG 下的授权文件", t => {
  // 两个目录同时放置不同的模拟值，避免开发机实际凭据影响优先级和空白输入的判断。
  const dir = mkdtempSync(join(tmpdir(), "ora-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = { ORA_CONFIG_HOME: dir, XDG_CONFIG_HOME: dir };
  const path = join(dir, "pi-auth.json");
  const file = (key: string) => JSON.stringify({ "ora:OPENAI_API_KEY": { type: "api_key", key } });
  mkdirSync(join(dir, "ora"));
  writeFileSync(join(dir, "ora", "pi-auth.json"), file("fixture-xdg"));
  writeFileSync(path, file("  fixture-local  "));
  assert.equal(credential({ XDG_CONFIG_HOME: dir }), "fixture-xdg");
  const key = credential({ ...env, OPENAI_API_KEY: "  " });
  assert.equal(key, "fixture-local");
  assert.doesNotMatch(openAI(cfg, key).redact("包含 fixture-local"), /fixture-local/);

  // 有显式密钥时应跳过损坏的文件。无密钥时只提示文件名，不能把 JSON 片段抛给终端。
  writeFileSync(path, "fixture-private-invalid-json");
  assert.equal(credential({ ...env, OPENAI_API_KEY: "  fixture-current  " }), "fixture-current");
  assert.throws(() => credential(env), (error: unknown) =>
    error instanceof Error && error.message.includes("pi-auth.json") && !error.message.includes("fixture-private"));
});

test("缺失、空白或类型错误的 OpenAI 条目不会回退到其他服务或发出请求", async t => {
  const dir = mkdtempSync(join(tmpdir(), "ora-empty-auth-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const legacy = { ORA_CONFIG_HOME: dir, XDG_CONFIG_HOME: dir, DEEPSEEK_LOW_API_KEY: "fixture-only" };
  assert.equal(credential(legacy), "");
  const other = { type: "api_key", key: "fixture-other" };
  for (const item of [undefined, { type: "api_key", key: "  " }, { type: "api_key", key: 1 },
    { type: "oauth", key: "fixture-other" }]) {
    writeFileSync(join(dir, "pi-auth.json"), JSON.stringify({
      "ora:DEEPSEEK_LOW_API_KEY": other, "OPENAI_API_KEY": other, "ora:OPENAI_API_KEY": item,
    }));
    assert.equal(credential(legacy), "");
  }
  const mock = responder(() => "不应调用");
  const s = new Session(await loadProfile("reference"), cfg, openAI(cfg, credential(legacy), mock.fetch), () => {});
  await assert.rejects(s.prompt("测试", signal()), /OPENAI_API_KEY/);
  assert.equal(mock.requests.length, 0);
});

test("拒绝非官方端点和 Astra 不支持的推理及服务档位", t => {
  const dir = mkdtempSync(join(tmpdir(), "ora-config-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, "config.yaml");
  for (const [field, value] of [["base_url", "https://example.invalid/v1"], ["reasoning", "none"], ["service_tier", "ultrafast"]]) {
    writeFileSync(path, JSON.stringify({ ...cfg, openai: { ...cfg.openai, [field]: value } }));
    assert.throws(() => readConfig(path), new RegExp("openai\\." + field));
  }
});

test("Responses 只在授权头发送密钥，流式用量和实际服务等级不跨轮沿用", async () => {
  const auth = "fixture-current";
  const mock = responder(() => "已读");
  const engine = openAI(cfg, auth, async (...args) => {
    const authHeader = new Headers(args[1]?.headers).get("authorization");
    assert.equal(authHeader, "Bearer " + auth);
    assert.doesNotMatch(String(args[1]?.body), /fixture-current|reasoning_content|private-thinking/);
    const response = await mock.fetch(...args);
    const data = (await response.text())
      .replace('"service_tier":"default",', '');
    return new Response(data, { headers: response.headers });
  });
  const events: Output[] = [];
  const s = new Session(await loadProfile("reference"), cfg, engine, event => events.push(event));
  await s.prompt("查看", signal());
  await s.prompt("再看", signal());
  const reports = events.filter(e => e.kind === "model_response");
  assert.deepEqual(reports.map(e => e.value.service_tier), ["fast", null]);
  assert.deepEqual(reports.map(e => e.value.total_tokens), [101, 102]);
  assert.doesNotMatch(JSON.stringify(events), /fixture-current|private-thinking/);
});

test("工具批次中途取消，已执行动作不重复，未执行动作与异常都生成回执，下一条指令仍可用", async () => {
  const profile = await loadProfile("reference");
  const controller = new AbortController();
  let count = 0;
  profile.set.tools.push(tool({
    name: "interrupted", description: "模拟取消", parameters: Type.Object({}),
    run() {
      count++;
      controller.abort();
      throw new Error("已中断");
    },
  }));
  const replies: Reply[] = [[{ name: "label_set", args: { text: "保留" } }, { name: "interrupted", args: {} },
    { name: "label_set", args: { text: "不应执行" } }], "已恢复"];
  const mock = responder(() => replies.shift()!);
  const records: Receipt[] = [];
  const s = new Session(profile, cfg, openAI(cfg, "local", mock.fetch), e => {
    if (e.kind === "receipt") records.push(e.value);
  });
  await assert.rejects(s.prompt("测试取消", controller.signal), { name: "AbortError" });
  assert.equal(s.calls, 3);
  assert.equal(s.cancelled, 2);
  assert.equal(s.errors, 0);
  assert.deepEqual(records.map(r => r.state_changed), [true, null, false]);
  assert.deepEqual(records.map(r => r.error), [null, "aborted", "aborted"]);
  await s.prompt("恢复", signal());
  assert.equal(count, 1);
  assert.equal((s.frames.read()!.state as { label: string }).label, "保留");
  assert.deepEqual(mock.requests[1].input.filter(m => m.type === "function_call_output").map(m => m.call_id),
    records.map(r => r.call_id.split("|")[0]));
});

test("动作成功后网络中断，下次指令能看到原回执，不自动重发动作或请求", async () => {
  const profile = await loadProfile("reference");
  const mock = responder(() => {
    if (mock.requests.length === 1) return [{ name: "label_set", args: { text: "done" } }];
    if (mock.requests.length === 2) throw new Error("模拟工具后断线");
    return "恢复";
  });
  const s = new Session(profile, cfg, openAI(cfg, "local", mock.fetch), () => {});
  await assert.rejects(s.prompt("执行一次", signal()));
  assert.deepEqual(s.usage.last, { purpose: "agent", response_id: null, response_model: null, service_tier: null,
    total_tokens: null, stop_reason: "error", tool_call_ids: [] });
  assert.equal(s.usage.total, 101);
  assert.equal(mock.requests.length, 2);
  assert.equal(s.calls, 1);
  assert.equal(s.history.at(-1)?.role, "toolResult");
  await s.prompt("确认状态", signal());
  const messages = mock.requests[2].input;
  const results = messages.filter(m => m.type === "function_call_output");
  assert.equal(results.length, 1);
  const record = JSON.parse(results[0].output as string);
  assert.equal(record.success, true);
  assert.equal(record.state_changed, true);
  assert.equal(record.data.label, "done");
  assert.match(JSON.stringify(messages.at(-1)?.content), /确认状态/);
  assert.equal(s.calls, 1);
});
