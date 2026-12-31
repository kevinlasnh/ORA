import { randomUUID } from "node:crypto";
import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ImageContent, JsonValue, ToolResultMessage, UserMessage } from "@earendil-works/pi-ai";
import { Type, failure, tool, type Outcome, type RobotTool, type Snapshot, type ToolSet } from "./contract.ts";
import type { Profile } from "./profile.ts";

export type Receipt = {
  tool: string;
  call_id: string;
  observation_id: string | null;
  success: boolean;
  state_changed: boolean | null;
  data: JsonValue;
  error: string | null;
  message: string | null;
  retryable: boolean;
  duration_ms: number;
};

export function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** 同一帧的相机、标定和关节只采集一次。复制后再交给工具，隔离厂商 SDK 重用的缓冲区。 */
export class Snapshots {
  private readonly frames = new Map<string, Snapshot>();
  private readonly limit: number;
  private readonly set: ToolSet;
  private readonly session = randomUUID().slice(0, 8);
  private sequence = 0;
  latestId?: string;

  constructor(set: ToolSet, limit: number) {
    this.set = set;
    this.limit = limit;
  }

  async capture(signal?: AbortSignal): Promise<Snapshot> {
    signal?.throwIfAborted();
    const sample = await this.set.capture(signal);
    signal?.throwIfAborted();
    if (!Number.isFinite(sample.timestamp_ms) || sample.state === undefined) {
      throw new Error("采集结果缺少 timestamp_ms 或 state");
    }
    const id = this.session + "-" + ++this.sequence;
    const snapshot = { ...structuredClone(sample), id };
    this.frames.set(id, snapshot);
    this.latestId = id;
    if (this.frames.size > this.limit) this.frames.delete(this.frames.keys().next().value!);
    return structuredClone(snapshot);
  }

  read(id = this.latestId) {
    return id ? structuredClone(this.frames.get(id)) : undefined;
  }

  clear() {
    this.frames.clear();
    this.latestId = undefined;
  }
}

// 只把公开读数与具名图像送进模型，图像的顺序与 image_names 一致。local 可存深度数组等本地对象。
export function publicState(frame: Snapshot) {
  return { observation_id: frame.id, timestamp_ms: frame.timestamp_ms, state: frame.state,
    image_names: Object.keys(frame.images ?? {}) };
}
export function instruction(text: string, frame: Snapshot, interrupted = false): UserMessage {
  return { role: "user", timestamp: Date.now(), content: [
    { type: "text", text },
    { type: "text", text: JSON.stringify({ observation: publicState(frame),
      ...(interrupted ? { previous_request_interrupted: true } : {}) }) },
    ...Object.values(frame.images ?? {}),
  ] };
}
function reading(frame: Snapshot): Outcome {
  return { state_changed: false, observation_id: frame.id, data: publicState(frame), images: Object.values(frame.images ?? {}) };
}

function receipt(name: string, id: string, frame: string | undefined, result: Outcome, elapsed: number): Receipt {
  return {
    tool: name, call_id: id, observation_id: result.observation_id ?? frame ?? null,
    success: !result.error, state_changed: result.state_changed, data: result.data ?? null,
    error: result.error?.code ?? null, message: result.error?.message ?? null,
    retryable: result.error?.retryable ?? false, duration_ms: Math.round(elapsed),
  };
}

function payload(record: Receipt, images: ImageContent[] = []) {
  return { isError: !record.success, details: record, content: [
    { type: "text" as const, text: JSON.stringify(record) }, ...images,
  ] };
}

// Pi 在进入 execute 之前就会返回未知工具、参数不符、生成截断等错误。
// 在消息进入历史前统一打包，确保模型下轮看见的回执与终端、日志是同一份。
export function normalizeReceipt(message: ToolResultMessage, frame?: string, cancelled = false): Receipt {
  if (message.details && typeof message.details === "object" && "call_id" in message.details) {
    return message.details as Receipt;
  }
  const text = message.content.map(part => part.type === "text" ? part.text : "").join("");
  // Pi 进入本体前产生的失败没有运行工具，和运行中抛错的状态未知分开记录。
  const reason = failure(cancelled ? "aborted" : "tool_call_error", text, false, false);
  const record = receipt(message.toolName, message.toolCallId, frame, reason, message.durationMs ?? 0);
  Object.assign(message, payload(record));
  return record;
}

function wrap(def: RobotTool<any>, frames: Snapshots): AgentTool<any, Receipt> {
  return {
    name: def.name, label: def.name, description: def.description, parameters: def.parameters,
    async execute(id, args, signal) {
      const start = performance.now();
      const frame = frames.read();
      try {
        // 取消可能恰好落在参数校验之后。尚未交给本体的调用可以明确记录为未改变状态。
        if (signal?.aborted) return payload(receipt(def.name, id, frame?.id,
          failure("aborted", "用户已中断，未执行", false, false), 0));
        if (!frame) return payload(receipt(def.name, id, undefined, failure("no_observation", "请先采集观测"), 0));
        const result = await def.run(args, { snapshot: frame, getSnapshot: key => frames.read(key), signal });
        return payload(receipt(def.name, id, frame.id, result, performance.now() - start), result.images);
      } catch (error) {
        // 工具抛错无法推断设备是否已经变化。只记录未知，不做补偿执行或自动重试。
        const outcome = failure(signal?.aborted ? "aborted" : "tool_exception", errorText(error), false, null);
        return payload(receipt(def.name, id, frame?.id, outcome, performance.now() - start));
      }
    },
  };
}

export function buildTools(profile: Profile, frames: Snapshots) {
  const definitions: RobotTool<any>[] = [
    tool({
      name: "observation_capture", description: "重新采集当前本体的同步快照，包括可见的传感器图像。",
      parameters: Type.Object({}, { additionalProperties: false }),
      run: async (_, ctx) => reading(await frames.capture(ctx.signal)),
    }),
    tool({
      name: "observation_read", description: "按 observation_id 读取原始快照，不触发新采集。",
      parameters: Type.Object({ observation_id: Type.String() }, { additionalProperties: false }),
      run: ({ observation_id }, ctx) => {
        const frame = ctx.getSnapshot(observation_id);
        return frame ? reading(frame) : { ...failure("snapshot_missing", "快照不存在或已淘汰"), observation_id };
      },
    }),
    ...profile.set.tools,
  ];
  if (profile.skills.size) definitions.push(tool({
    name: "skill_load", description: "按当前本体 Skill 索引中的名称读取操作方法。只读，不执行动作。",
    parameters: Type.Object({ name: Type.String() }, { additionalProperties: false }),
    run({ name }) {
      const item = profile.skills.get(name);
      return item ? { state_changed: false, data: { name, content: item.read() } } : failure("skill_missing", "没有这个技能");
    },
  }));
  const names = new Set<string>();
  return definitions.map(def => {
    if (names.has(def.name) || !/^[\w-]{1,64}$/.test(def.name)) throw new Error("重复或无效的工具名 " + def.name);
    names.add(def.name);
    return wrap(def, frames);
  });
}
