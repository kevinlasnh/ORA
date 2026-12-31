import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { once } from "node:events";
import { createServer, type Server } from "node:http";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import { readConfig, root } from "../src/config.ts";
import { openAI, type ModelResponse } from "../src/model.ts";
import { Session } from "../src/loop.ts";
import { loadProfile } from "../src/profile.ts";
import { ModelTransport, resolveRoute } from "../src/transport.ts";

// 真实启动器只运行离线检查，隔离操作者的代理、密钥和本体目录。
function check(https_proxy: string) {
  return spawnSync(join(root, "scripts/ora"), ["--check"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ORA_NODE: process.execPath, OPENAI_API_KEY: "fixture-only",
      NODE_USE_ENV_PROXY: "1", https_proxy },
  });
}

test("启动器不依赖 Node 全局代理，也不回显有效或错误代理的口令", () => {
  const enabled = check("http://fixture:private-fixture@127.0.0.1:23456");
  assert.equal(enabled.status, 0);
  assert.match(enabled.stdout, /已启用环境代理/);
  const invalid = check("http://fixture:private-fixture@localhost:invalid");
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /代理地址无效/);
  for (const result of [enabled, invalid]) {
    assert.doesNotMatch(result.stderr + result.stdout, /private-fixture|fixture-only|UNDICI-EHPA/);
  }
});

test("终端优先，环境缺失才读取桌面，显式禁用时直连", () => {
  const proxy = "http://127.0.0.1:23456";
  const skip = (): never => { throw new Error("不应读取桌面"); };
  assert.deepEqual(resolveRoute({ https_proxy: proxy, HTTPS_PROXY: "other", NO_PROXY: "localhost" }, skip),
    { source: "env", proxy, noProxy: "localhost" });
  assert.equal(resolveRoute({ HTTP_PROXY: proxy }, skip).proxy, proxy);
  assert.equal(resolveRoute({ ALL_PROXY: "socks5://localhost:1234" }, skip).source, "env");
  assert.deepEqual(resolveRoute({ NODE_USE_ENV_PROXY: "0", HTTPS_PROXY: proxy }, skip), { source: "direct" });
  assert.deepEqual(resolveRoute({ no_proxy: "*" }, () => proxy), { source: "desktop", proxy, noProxy: "*" });
  assert.deepEqual(resolveRoute({}, () => ""), { source: "direct" });
});

// 每个测试只在本机环回口监听。代替隧道的另一端接收原始 POST，不向外部地址转发。
const config = { ...readConfig().openai, base_url: "http://127.0.0.1:1/v1", reconnect_delay_ms: 2,
  connect_attempts: 3, timeout_ms: 1500, connect_timeout_ms: 300 };
async function listen(t: TestContext, server: Server) {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  t.after(() => { server.close(); server.closeAllConnections(); });
  const addr = server.address();
  assert(addr && typeof addr === "object");
  return "http://127.0.0.1:" + addr.port;
}

test("握手掉线后重建隧道，完整 UTF-8 正文只送达一次，下一轮复用连接", async t => {
  const body = JSON.stringify({ text: "彩色与深度".repeat(50000) });
  let connects = 0, received = 0;
  const upstream = createServer(async (req, res) => {
    assert.equal(req.headers.authorization, "Bearer fixture");
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    assert.equal(Buffer.concat(chunks).toString(), body);
    received++;
    res.end("OK");
  });
  const proxy = createServer().on("connect", (req, socket) => {
    assert.equal(req.headers.authorization, undefined);
    if (++connects === 1) return socket.destroy();
    socket.write("HTTP/1.1 200 Connection established\r\n\r\n");
    upstream.emit("connection", socket);
  });
  const client = new ModelTransport(config, { source: "env", proxy: await listen(t, proxy), noProxy: "" });
  t.after(() => client.close());
  for (const attempts of [2, 1]) {
    const reply = await client.fetch(config.base_url + "/responses", {
      method: "POST", body, headers: { Authorization: "Bearer fixture" },
    });
    assert.equal(await reply.text(), "OK");
    assert.equal(client.report?.attempts, attempts);
    assert.equal(client.report?.request_bytes, Buffer.byteLength(body));
    assert.equal(client.report?.status, 200);
    assert.doesNotMatch(JSON.stringify(client.report), /fixture|彩色|127\.0\.0/);
  }
  assert.equal(received, 2);
  assert.equal(connects, 2);
});

test("代理连续掉线时限制尝试次数，主动取消后不重连", async t => {
  const ctrl = new AbortController();
  let count = 0;
  const server = createServer().on("connect", (_, socket) => {
    if (++count > config.connect_attempts) {
      // 这次代理故意不回答也不关闭，取消必须主动释放等待中的隧道。
      t.after(() => { socket.destroy(); });
      ctrl.abort();
    } else socket.destroy();
  });
  const client = new ModelTransport(config, { source: "desktop", proxy: await listen(t, server), noProxy: "" });
  t.after(() => client.close());
  const send = () => client.fetch(config.base_url + "/responses", { method: "POST", body: "{}", signal: ctrl.signal });
  await assert.rejects(send, /建连失败/);
  assert.equal(count, config.connect_attempts);
  await assert.rejects(send);
  assert.equal(count, config.connect_attempts + 1);
});

test("代理明确拒绝 CONNECT 时只报告状态码，不更换出口或重复握手", async t => {
  let count = 0;
  const proxy = createServer().on("connect", (_, socket) => {
    count++;
    socket.end("HTTP/1.1 407 Proxy Authentication Required\r\nContent-Length: 0\r\n\r\n");
  });
  const client = new ModelTransport(config, { source: "env", proxy: await listen(t, proxy), noProxy: "" });
  t.after(() => client.close());
  await assert.rejects(client.fetch(config.base_url + "/models"), /代理 HTTP 407/);
  assert.equal(count, 1);
});

test("NO_PROXY 直连，完整请求后的断线、HTTP 错误和响应流中断均不重发", async t => {
  let received = 0;
  const server = createServer(async (req, res) => {
    req.resume();
    await once(req, "end");
    received++;
    if (req.url === "/v1/lost") return req.socket.destroy();
    if (req.url === "/v1/http") return res.writeHead(503).end("unavailable");
    res.writeHead(200, { "content-length": 1234 });
    res.write("partial", () => setImmediate(() => req.socket.destroy()));
  });
  const base_url = await listen(t, server) + "/v1";
  const client = new ModelTransport({ ...config, base_url },
    { source: "env", proxy: "http://127.0.0.1:1", noProxy: "127.0.0.1" });
  t.after(() => client.close());
  const send = (path: string) => client.fetch(base_url + path, { method: "POST", body: "{}" });
  await assert.rejects(send("/lost"), /未重发/);
  assert.equal(received, 1);
  const error = await send("/http");
  assert.equal(error.status, 503);
  assert.equal(await error.text(), "unavailable");
  const partial = await send("/partial");
  await assert.rejects(partial.text());
  assert.match(client.report?.failure ?? "", /响应流中断/);
  assert.equal(received, 3);
});

test("大包在首块后丢连接，只有下一条连接收到完整请求体", async t => {
  // 超过本机回环套接字的发送缓冲，确保断线时仍有数据未交给网络层。
  const body = "a".repeat(12 * 1024 * 1024);
  let started = 0, complete = 0;
  const server = createServer((req, res) => {
    if (++started === 1) {
      req.once("data", () => req.socket.destroy());
      return;
    }
    let bytes = 0;
    req.on("data", chunk => { bytes += chunk.length; });
    req.on("end", () => {
      assert.equal(bytes, body.length);
      complete++;
      res.end("OK");
    });
  });
  const base_url = await listen(t, server) + "/v1";
  const client = new ModelTransport({ ...config, base_url }, { source: "direct" });
  t.after(() => client.close());
  const reply = await client.fetch(base_url + "/responses", { method: "POST", body });
  assert.equal(await reply.text(), "OK");
  assert.equal(started, 2);
  assert.equal(complete, 1);
  assert.equal(client.report?.attempts, 2);
});

test("Pi 会话遇到已发完的断线保留真实阶段和脱敏统计，只提交一次", async t => {
  // 仅对本测试进程使用回环服务，不能读取个人密钥或让外部代理接触测试请求。
  const saved = process.env.NODE_USE_ENV_PROXY;
  process.env.NODE_USE_ENV_PROXY = "0";
  t.after(() => {
    if (saved === undefined) delete process.env.NODE_USE_ENV_PROXY;
    else process.env.NODE_USE_ENV_PROXY = saved;
  });
  let sends = 0;
  const server = createServer(req => {
    req.resume();
    req.on("end", () => { sends++; req.socket.destroy(); });
  });
  const cfg = readConfig();
  cfg.openai.base_url = await listen(t, server) + "/v1";
  const engine = openAI(cfg, "fixture-only");
  t.after(() => engine.transport?.close());
  const reports: ModelResponse[] = [];
  const session = new Session(await loadProfile("reference"), cfg, engine, event => {
    if (event.kind === "model_response") reports.push(event.value);
  });
  await assert.rejects(session.prompt("断线测试", new AbortController().signal), /未重发/);
  assert.equal(sends, 1);
  assert.equal(reports.length, 1);
  assert.equal(reports[0].response_id, null);
  assert.equal(reports[0].network?.attempts, 1);
  assert.match(reports[0].network?.failure ?? "", /未重发/);
  assert.doesNotMatch(JSON.stringify(reports), /fixture-only|断线测试/);
});
