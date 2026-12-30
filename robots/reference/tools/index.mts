import { Type, tool, type ToolSet } from "../../../ora-pi/src/contract.ts";

// 本地参考工具只修改内存。用真实时钟验证跨帧读取，便于在未接硬件、没有固定场景时检查回执。
export function createTools(): ToolSet {
  const start = performance.now();
  let label = "";
  return {
    capture() {
      return { timestamp_ms: Date.now(), state: { elapsed_ms: Math.floor(performance.now() - start), label } };
    },
    tools: [
      tool({
        name: "label_set",
        description: "更新当前进程的读数标记。传入空字符串可移除标记。",
        parameters: Type.Object({ text: Type.String() }, { additionalProperties: false }),
        run({ text }) {
          const previous = label;
          label = text;
          return { state_changed: previous !== label, data: { previous, label } };
        },
      }),
    ],
  };
}
