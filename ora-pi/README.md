# ORA 的 Pi 运行时

这里只使用 Pi 的 `runAgentLoop`、模型协议和 TUI 组件。闭环从 [main.ts](src/main.ts) 进入，先读取根目录配置，加载唯一选中的 [本体目录](../robots/README.md)，再启动终端。不会扫描用户的编程工具、扩展、项目规则或通用提示词。

## 一次用户指令

1. [commands.ts](src/commands.ts) 处理本地斜杠命令。自然语言指令在队首真正开始执行时，由 [loop.ts](src/loop.ts) 请求本体采集一次。
2. [tools.ts](src/tools.ts) 分配会话内唯一编号并复制快照。图像和公开读数与用户指令一起发送，本机深度等私有数据留在快照中。可按编号重读最近的快照，保留数量由 `context.snapshots` 控制。
3. [profile.ts](src/profile.ts) 组装 Card 和 Skill 索引，[loop.ts](src/loop.ts) 将它们与当前工具定义作为固定前缀。Pi 顺序运行工具，不插入场景说明、执行监管或自动重试。
4. [model.ts](src/model.ts) 通过 Pi 的 Chat Completions 兼容客户端调用 DeepSeek。保留多轮工具协议所需的推理字段，终端只显示最终正文、工具调用和回执。模型不会收到 Shell、读写工程文件等编程工具。
5. [terminal.ts](src/terminal.ts) 渲染增量正文与简短回执。每批调用完成后再提交历史。后续请求失败不会抹掉此前已执行的动作。取消时保留已返回的结果，为未执行的调用补齐取消回执。

## 统一工具回执

| 字段 | 语义 |
| --- | --- |
| `tool`、`call_id` | 工具名称、与模型调用对应的编号 |
| `observation_id` | 此次操作依据或返回的快照，读取过期帧时保留原编号 |
| `success` | 本次工具是否成功 |
| `state_changed` | 工具报告的变化，取 `true`、`false` 或未知 `null` |
| `data` | 本体给出的结构化结果，图像另作内容块传输 |
| `error`、`message` | 失败码和原因，成功时为空 |
| `retryable` | 工具报告的可重试性，框架不会因此自动重试 |
| `duration_ms` | 本地执行耗时，单位毫秒 |

未知工具与参数错误等 Pi 调用失败也转换为这种格式。取消时已进入工具的异常默认记为状态未知，未开始的调用记为未变化。日志中的 `receipt` 条目保留整份 JSON 文本，按调用和快照编号可与相邻事件关联。

## 模型用量

[model.ts](src/model.ts) 通过 Pi 的 `onProviderStreamEvent` 读取 [DeepSeek 流式响应](https://api-docs.deepseek.com/api/create-chat-completion/) 的 `id`、`model` 和 `usage.total_tokens`。取首个非空标识与型号、最后一个有效总量。总量包括输入和输出，无需再累加缓存命中或推理 token。响应统计不进入后续模型请求，也不保存原始分块、请求头或推理正文。

主循环在每个助手消息结束时记录一次 `agent`，包括只调用工具的轮次。自动摘要和手动 `/compact` 都在独立请求结束后记录一次 `compact`，即使摘要最终未被采用。失败、取消和截断可看 `stop_reason`。没有收到服务端 ID 时留空，不使用工具编号或本地生成的 ID 替代。

`/status` 的已知用量按本次启动后所有已返回的总量相加，缺报单独计数，明确返回的 0 仍是有效用量。`/clear` 保留这些统计。“对话约”是当前历史的本地估算，仅用于压缩决策。

## 历史压缩

Pi 的基本循环提供请求钩子，编程 Agent 的压缩器和提示词没有载入。[context.ts](src/context.ts) 在 `prepareRequest` 中估算历史大小，达到阈值后保留最近对话、当前指令及配对的工具调用与回执。较早的历史交给同一模型做无工具摘要，排除历史图像和内部推理内容。手动 `/compact` 在空闲时压缩全部已完成历史。

请求按 `context.image_batches` 保留最近含图的若干条消息，同一条消息中的多路相机图像一起保留。历史图像省略后仍有原始文本、观测编号和工具回执，本机快照可按编号取回。压缩阈值和终端估算量按请求实际保留的图像计算。

只有得到完整摘要才替换对话。自动摘要失败但上下文仍有余量时，本轮保留原对话继续，不重发已完成的工具。手动压缩失败会提示用户。Card、Skill 索引及工具声明从不进入摘要，原文始终随主请求发送。Skill 正文作为一次工具结果，可以随历史压缩并再次调用。历史与快照只保存在当前进程，日志不进入下一次启动的上下文。

## 修改位置

- 更换本体及模型参数用 [config.yaml](../config.yaml)。入口、帮助与补全由 [commands.ts](src/commands.ts) 的同一份登记表驱动。
- 新本体遵循 [contract.ts](src/contract.ts)。不把本体特定的工具名、关节、场景或参数写进 Pi 循环。
- [test/](test/) 使用真实 Pi 编辑器与协议客户端，以内存终端和流式响应回放替换外部设备和服务。检验方式见 [贡献说明](../CONTRIBUTING.md)。
