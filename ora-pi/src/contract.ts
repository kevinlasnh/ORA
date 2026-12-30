import type { ImageContent, JsonValue, Static, TSchema } from "@earendil-works/pi-ai";
export { Type } from "@earendil-works/pi-ai";
export type { ImageContent, JsonValue };

/** 一次采集返回同一时刻的传感器读数。原始深度等大数组留在本机，只有显式挑选的图像和 state 进入模型。 */
export interface Sample {
  timestamp_ms: number;
  state: JsonValue;
  images?: Record<string, ImageContent>;
  local?: unknown;
}
export type Snapshot = Readonly<Sample & { id: string }>;
export interface ToolContext {
  snapshot: Snapshot;
  getSnapshot(id: string): Snapshot | undefined;
  signal?: AbortSignal;
}
export interface Outcome {
  data?: JsonValue;
  images?: ImageContent[];
  observation_id?: string;
  state_changed: boolean | null;
  error?: { code: string; message: string; retryable: boolean };
}

// 本体提供自己的工具声明与实现。参数由同一份 schema 推导，只有名称与回执格式跨本体约定。
export interface RobotTool<S extends TSchema = TSchema> {
  name: string;
  description: string;
  parameters: S;
  run(args: Static<S>, ctx: ToolContext): Outcome | Promise<Outcome>;
}
export function tool<S extends TSchema>(definition: RobotTool<S>): RobotTool<S> {
  return definition;
}

export interface ToolSet {
  capture(signal?: AbortSignal): Sample | Promise<Sample>;
  tools: RobotTool<any>[];
  close?(): void | Promise<void>;
}

export function failure(code: string, message: string, retryable = false, changed: boolean | null = false): Outcome {
  return { state_changed: changed, error: { code, message, retryable } };
}
