import type { FetchFunction } from "@earendil-works/pi-ai";
import type { Terminal } from "@earendil-works/pi-tui";
import { strict as assert } from "node:assert";

export type Reply = string | { name: string; args: unknown }[];
export type RequestBody = {
  model: string;
  messages: { role: string; content: unknown; reasoning_content?: string; tool_call_id?: string;
    tool_calls?: { id: string; function: { name: string } }[] }[];
  tools?: { function: { name: string } }[];
  thinking: { type: string };
  reasoning_effort: string;
  max_tokens: number;
  stream: boolean;
  stream_options: { include_usage: boolean };
};

// 真实 Pi 客户端生成请求，只在 fetch 边界回放 DeepSeek 的分块数据。
// 模拟函数参数跨事件到达，检查并行声明的多个工具能否正确拼接及逐一回传。
export function responder(next: (body: RequestBody, signal?: AbortSignal | null) => Reply | Promise<Reply>) {
  const requests: RequestBody[] = [];
  const fetch: FetchFunction = async (url, options) => {
    assert.equal(String(url), "https://api.deepseek.com/chat/completions");
    const body = JSON.parse(String(options?.body)) as RequestBody;
    requests.push(body);
    const reply = await next(body, options?.signal);
    const events: object[] = [];
    function chunk(delta: object, finish_reason: string | null = null) {
      events.push({ id: "res-" + requests.length, object: "chat.completion.chunk", model: body.model,
        // DeepSeek 在含结束原因的最后一个分块返回整次用量。每轮用量不同，便于发现串轮和重复计数。
        usage: finish_reason ? { prompt_tokens: 100, completion_tokens: requests.length, total_tokens: 100 + requests.length } : null,
        choices: [{ index: 0, delta, finish_reason }] });
    }
    chunk({ role: "assistant", reasoning_content: "fixture-internal" });
    if (typeof reply === "string") {
      chunk({ content: reply });
      chunk({}, "stop");
    } else {
      for (const [index, { name, args }] of reply.entries()) {
        const json = JSON.stringify(args);
        chunk({ tool_calls: [{ type: "function", id: "call_" + requests.length + "-" + index, index,
          function: { name, arguments: json.slice(0, 1) } }] });
        chunk({ tool_calls: [{ index, function: { arguments: json.slice(1) } }] });
      }
      chunk({}, "tool_calls");
    }
    return new Response(events.map(event => "data: " + JSON.stringify(event) + "\n\n").join("") + "data: [DONE]\n\n", {
      headers: { "Content-Type": "text/event-stream" },
    });
  };
  return { requests, fetch };
}

// 使用真正的 Pi 编辑器、自动补全与键盘处理；只把终端设备换成可记录的内存字节流。
export class Screen implements Terminal {
  columns = 90;
  rows = 25;
  kittyProtocolActive = false;
  data = "";
  stopped = false;
  input!: (data: string) => void;
  resize!: () => void;
  start(input: (data: string) => void, resize: () => void) { this.input = input; this.resize = resize; }
  stop() { this.stopped = true; }
  async drainInput() {}
  write(str: string) { this.data += str; }
  moveBy() {}
  hideCursor() {}
  showCursor() {}
  clearLine() {}
  clearFromCursor() {}
  clearScreen() {}
  setTitle() {}
  setProgress() {}
  setProgramStatus() {}
  type(value: string) { for (const key of value) this.input(key); }
  submit(value: string) { this.type(value); this.input("\r"); }
}
export const tick = () => new Promise<void>(resolve => setImmediate(resolve));
