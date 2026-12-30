import { Type, type ImageContent, type JsonValue, type Static, type TSchema } from "@earendil-works/pi-ai";
export { Type };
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
  // 资源只在真正的交互会话中打开。纯本地 --check 不会拉起外部程序或取得控制权。
  start?(options: { snapshots: number }): Promise<void>;
  setControl?(active: boolean): Promise<void>;
  capture(signal?: AbortSignal): Sample | Promise<Sample>;
  tools: RobotTool<any>[];
  close?(): void | Promise<void>;
}

export function failure(code: string, message: string, retryable = false, changed: boolean | null = false): Outcome {
  return { state_changed: changed, error: { code, message, retryable } };
}

// 仓库外的本体也能使用同一版本的 TypeBox，无需在每个本体中安装或复制 Pi。
export const toolkit = { Type, tool, failure };
export type Toolkit = typeof toolkit;
