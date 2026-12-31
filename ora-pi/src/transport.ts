import { execFileSync } from "node:child_process";
import { Readable } from "node:stream";
import { setTimeout as sleep } from "node:timers/promises";
import { Agent, Client, EnvHttpProxyAgent, request, type Dispatcher } from "undici";
import type { Config } from "./config.ts";

type Settings = Config["openai"];
type Route = { source: "env" | "desktop" | "direct"; proxy?: string; noProxy?: string };

// 桌面登录早于终端导出环境变量时，读取 GNOME 已启用的本地 HTTP 代理。
// 不访问外部代理目录，不更改系统配置，不猜测本机端口。
function desktopProxy(timeout: number): string {
  if (process.platform !== "linux") return "";
  let text: string;
  try {
    text = execFileSync("gsettings", ["list-recursively", "org.gnome.system.proxy"],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout });
  } catch { return ""; }
  if (!text.includes("org.gnome.system.proxy mode 'manual'")) return "";
  for (const scheme of ["https", "http"]) {
    const prefix = "org.gnome.system.proxy." + scheme + " ";
    const lines = text.split("\n").filter(line => line.startsWith(prefix)).map(line => line.slice(prefix.length));
    const host = lines.find(line => line.startsWith("host "))?.split("'")[1];
    const port = Number(lines.find(line => line.startsWith("port "))?.slice(5));
    if ((host === "127.0.0.1" || host === "localhost" || host === "::1") && port) {
      return "http://" + (host === "::1" ? "[::1]" : host) + ":" + port;
    }
  }
  return "";
}

export function resolveRoute(env: NodeJS.ProcessEnv, desktop: () => string): Route {
  if (env.NODE_USE_ENV_PROXY === "0") return { source: "direct" };
  const explicit = env.https_proxy || env.HTTPS_PROXY || env.http_proxy || env.HTTP_PROXY
    || env.all_proxy || env.ALL_PROXY;
  const proxy = explicit || desktop();
  if (!proxy) return { source: "direct" };
  try {
    const url = new URL(proxy);
    if (!["http:", "https:", "socks5:", "socks:"].includes(url.protocol) || !url.hostname) throw new Error();
    // 提前验证转义，避免底层解析异常在启动阶段回显原始地址或认证字段。
    decodeURIComponent(url.username);
    decodeURIComponent(url.password);
  } catch {
    throw new Error("ORA 代理地址无效，请检查 HTTPS_PROXY、HTTP_PROXY、ALL_PROXY 或桌面代理。");
  }
  return { source: explicit ? "env" : "desktop", proxy, noProxy: env.no_proxy ?? env.NO_PROXY ?? "" };
}

export type NetworkReport = {
  route: Route["source"];
  attempts: number;
  request_bytes: number;
  headers_ms?: number;
  status?: number;
  failure?: string;
};

const transient = new Set(["ECONNRESET", "EPIPE", "ECONNREFUSED", "EAI_AGAIN", "ENETUNREACH",
  "EHOSTUNREACH", "ETIMEDOUT", "UND_ERR_CONNECT_TIMEOUT", "UND_ERR_SOCKET", "UND_ERR_PRX_CONN",
  "UND_ERR_HEADERS_TIMEOUT", "ERR_HTTP2_GOAWAY_SESSION", "ERR_HTTP2_STREAM_CANCEL"]);

// 每次启动只给 OpenAI 建立一个连接池。请求与代理实现来自同一版 Undici，
// 不依赖 Node 全局 fetch 的代理开关。TLS 保持证书校验，HTTP/2 协商失败可使用 HTTP/1.1。
export class ModelTransport {
  private pool?: Dispatcher;
  private readonly settings: Settings;
  private readonly route: Route;
  report?: NetworkReport;

  constructor(settings: Settings, route = resolveRoute(process.env, () => desktopProxy(settings.desktop_timeout_ms))) {
    this.settings = settings;
    this.route = route;
  }

  get description() {
    if (this.route.source === "direct") return "OpenAI 直连";
    return (this.route.source === "desktop" ? "已加载桌面代理" : "已启用环境代理") + "，遵循 NO_PROXY";
  }

  private createPool() {
    const cfg = this.settings;
    const options = {
      allowH2: true, connections: 1, pipelining: 1, connectTimeout: cfg.connect_timeout_ms,
      keepAliveTimeout: cfg.keep_alive_ms, keepAliveMaxTimeout: cfg.keep_alive_ms,
      headersTimeout: cfg.timeout_ms, bodyTimeout: cfg.timeout_ms,
    };
    return this.route.proxy ? new EnvHttpProxyAgent({
      // 两种协议都使用同一条显式选中的代理。覆盖 Undici 的环境回退，保持 NO_PROXY 规则不变。
      ...options, httpProxy: this.route.proxy, httpsProxy: this.route.proxy, noProxy: this.route.noProxy,
      proxyTunnel: true,
      // 本机代理可能已接受 TCP，远端隧道却一直不返回 CONNECT 结果。
      // 单独限制这段握手时间，模型生成首包仍使用较长的 timeout_ms。
      clientFactory: (origin, opts) => new Client(origin, { ...opts, headersTimeout: cfg.connect_timeout_ms }),
    }) : new Agent(options);
  }

  async close() {
    const previous = this.pool;
    this.pool = undefined;
    await previous?.destroy();
  }

  // 适配 SDK 使用的 JSON POST 和模型信息 GET。固定 Content-Length，按流背压提供原始字节。
  // 一旦最后一块交给连接，就可能已产生计费响应，绝不重放。网络层没有工具执行入口。
  fetch: typeof globalThis.fetch = async (input, init) => {
    const url = input instanceof Request ? input.url : String(input);
    const method = init?.method ?? "GET";
    if (!url.startsWith(this.settings.base_url + "/")
        || (method !== "GET" && method !== "POST") || (method === "POST" && typeof init?.body !== "string")) {
      throw new Error("OpenAI 请求地址或请求体不符合预期。");
    }
    const buffer = Buffer.from(typeof init?.body === "string" ? init.body : "");
    const headers = new Headers(init?.headers);
    headers.set("accept-encoding", "identity");
    if (buffer.length) headers.set("content-length", String(buffer.length));
    const timeout = AbortSignal.timeout(this.settings.timeout_ms);
    const signal = init?.signal ? AbortSignal.any([init.signal, timeout]) : timeout;
    const started = Date.now();
    const report: NetworkReport = { route: this.route.source, attempts: 0, request_bytes: buffer.length };
    this.report = report;
    for (;;) {
      signal.throwIfAborted();
      report.attempts++;
      let offset = 0;
      const body = !buffer.length ? undefined : new Readable({
        read(size) {
          const start = offset;
          offset = Math.min(buffer.length, start + size);
          this.push(buffer.subarray(start, offset));
          if (offset === buffer.length) this.push(null);
        },
      });
      // CONNECT 未返回前，Undici 还没给请求分配可中断的流。此时取消要主动关闭
      // 当前会话独占的连接池，否则 Esc 或新指令可能被代理握手堵到超时。
      const abortPending = () => { void this.close(); };
      signal.addEventListener("abort", abortPending, { once: true });
      try {
        const reply = await request(url, {
          dispatcher: this.pool ??= this.createPool(), method, headers: Object.fromEntries(headers),
          body, signal, idempotent: false,
        });
        report.status = reply.statusCode;
        report.headers_ms = Date.now() - started;
        const result = new Headers();
        for (const [name, value] of Object.entries(reply.headers)) {
          if (value !== undefined && !name.startsWith(":")) result.set(name, String(value));
        }
        // 首包之后的错误只记入本轮，不从头发起请求。不要将底层异常里的 URL 带入会话。
        reply.body.once("error", () => {
          report.failure = signal.aborted ? "模型请求已取消或超时" : "已收到响应头，响应流中断，未重发";
        });
        if ([204, 205, 304].includes(reply.statusCode)) {
          reply.body.resume();
          return new Response(null, { headers: result, status: reply.statusCode });
        }
        return new Response(Readable.toWeb(reply.body) as ReadableStream<Uint8Array>,
          { headers: result, status: reply.statusCode });
      } catch (error) {
        body?.destroy();
        const code = (error as NodeJS.ErrnoException).code ?? "";
        const complete = method === "POST" && offset === buffer.length;
        await this.close();
        // 只重建未送完整的连接。取消、HTTP 响应、证书及配置错误、未知错误都不触发重连。
        if (signal.aborted || complete || report.status || !transient.has(code)
            || report.attempts >= this.settings.connect_attempts) {
          const phase = complete ? "已交给网络，服务端是否收到未知，未重发" : offset ? "上传中断" : "建连失败";
          // 隧道返回 407 等拒绝信息时仅提取状态码，不回显底层错误中的地址、用户名或口令。
          const rejected = error instanceof Error && /^Proxy response \((\d{3})\)/.exec(error.message);
          const reason = signal.aborted ? "已取消或超时" : rejected ? "代理 HTTP " + rejected[1]
            : transient.has(code) ? code : "请检查代理与 TLS";
          report.failure = phase + "（" + reason + "，连接 " + report.attempts + " 次）";
          throw new Error(report.failure);
        }
        await sleep(this.settings.reconnect_delay_ms * report.attempts, undefined, { signal });
      } finally {
        signal.removeEventListener("abort", abortPending);
      }
    }
  };
}
