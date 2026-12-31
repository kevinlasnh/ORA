import type { FetchFunction } from "@earendil-works/pi-ai";
import type { Terminal } from "@earendil-works/pi-tui";
import { strict as assert } from "node:assert";

export type Reply = string | { name: string; args: unknown }[];
export type RequestBody = {
  model: string;
  input: { role?: string; type?: string; call_id?: string; content?: unknown; output?: string | {text?: string}[] }[];
  tools?: { name: string; strict: boolean }[];
  service_tier: string;
  store: boolean;
  reasoning: {effort: string};
  max_output_tokens: number;
  stream: boolean;
  include: string[];
};

// 真实 Pi 客户端生成请求，只在 fetch 边界回放 OpenAI Responses 的流式分块。
// 模拟函数参数跨事件到达，检查并行声明的多个工具能否正确拼接及逐一回传。
export function responder(next: (body: RequestBody, signal?: AbortSignal | null) => Reply | Promise<Reply>) {
  const requests: RequestBody[] = [];
  const fetch: FetchFunction = async (url, options) => {
    assert.equal(String(url), "https://api.openai.com/v1/responses");
    const body = JSON.parse(String(options?.body)) as RequestBody;
    requests.push(body);
    const reply = await next(body, options?.signal);
    const n = requests.length;
    const response = { id: "res-" + n, model: body.model };
    const events: object[] = [{type: "response.created", response}];
    function item(index: number, value: object, deltas: object[]) {
      events.push({type: "response.output_item.added", output_index: index, item: value},
        ...deltas.map(d => ({output_index: index, ...d})),
        {type: "response.output_item.done", output_index: index, item: value});
    }
    if (typeof reply === "string") {
      item(0, {type:"message", id:"msg_" + n, role:"assistant", content:[{type:"output_text", text:reply}]},
        [{type:"response.output_text.delta", delta:reply}]);
    } else {
      item(0, {type:"reasoning", id:"rs_" + n, summary:[], encrypted_content:"fixture-internal"}, []);
      for (const [index, {name, args}] of reply.entries()) {
        const json = JSON.stringify(args);
        item(index + 1, {type:"function_call", id:"fc_" + n + "_" + index,
          call_id:"call_" + n + "_" + index, name, arguments:json},
          [json.slice(0,1), json.slice(1)].map(delta => ({type:"response.function_call_arguments.delta", delta})));
      }
    }
    events.push({type:"response.completed", response:{...response, status:"completed",
      service_tier:n === 1 ? "fast" : "default",
      usage:{input_tokens:100, output_tokens:n, total_tokens:100+n}}});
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
