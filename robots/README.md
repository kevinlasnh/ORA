# 编写一个本体目录

从 [reference](reference/card/ROBOT.md) 开始。每套本体配置独占一个目录。若仿真和实物的参数、工具或操作经验不同，使用两个目录。修改根目录 [config.yaml](../config.yaml) 的 `robot`，重启终端即可切换。

```text
robots/<id>/
  card/ROBOT.md
  card/...
  config.yaml
  tools/index.mts
  skills/<name>/SKILL.md
```

仓库外的本体可以在自己的启动脚本里将 `ORA_ROBOT_DIR` 设置为本体文件夹的绝对路径，再执行本仓库的 `scripts/ora`。该目录会执行本地工具模块，请只选择自己信任的目录。可选的本体 `config.yaml` 只传给工具工厂，不自动加入模型上下文。

## Robot Card

`card/ROBOT.md` 是首篇说明，其余普通 UTF-8 文本按相对路径排序并递归拼接。每份资料都带相对路径标题，参数表、代码片段和坐标系约定可以分文件维护。隐藏项、目录内的符号链接和二进制文件跳过。文本只作为资料，代码示例不会运行。

这里的全部上下文都随模型主请求发送。请只写跨任务可复用的事实，例如量纲、支架定义、可用传感器、硬件限制及如何解释读数。当前物体位置、场景答案和临时任务留给用户指令与观测。不要把密钥或大型资产放在这里。

## Robot Tools

[工具集入口](reference/tools/index.mts) 导出 `createTools(toolkit, config)`，返回 [ToolSet](../ora-pi/src/contract.ts)。可直接使用注入的 `toolkit.Type`、`toolkit.tool` 和 `toolkit.failure`。无需本地依赖的工具可以省略两个参数。工厂只注册工具，连接、采集、动作与厂商协议均由本体工具实现。

- 可选的 `start({ snapshots })` 只在打开交互终端时执行，负责申请资源。参数是框架保留的快照数量。启动成功后终端在本机预采一帧。静态检查也会创建工具集并调用 `close()`，请兼容尚未启动或启动失败时的清理。
- 可选的 `setControl(active)` 支持操作者通过 `/manual` 和 `/resume` 交接。它只对终端开放。成功交接后清理原快照，接管时再次取样，已有对话保留。

- `capture(signal)` 一次返回同一时刻的 `timestamp_ms`、可序列化的 `state`，以及可选的具名 `images` 和 `local`。在本体侧完成同步和时间戳对齐，框架不会把异步读数拼成假同步。
- `images` 使用 Pi 的图像内容格式。相机名和图片按同一顺序发送。`local` 保存深度数组等仅供本机工具使用的可复制对象。框架会复制采集结果，连接句柄请留在工厂闭包内。
- `tools` 中每项由 `tool({ name, description, parameters, run })` 声明。相同能力沿用同名动词及稳定语义，参数和单位由该本体的 TypeBox 声明和 Card 解释。声明与具体实现一起维护。工具名在当前本体内唯一。
- `run(args, ctx)` 从 `ctx.snapshot` 取最新快照，或用 `ctx.getSnapshot(id)` 取历史帧。动作不会自动重拍。需要新读数时调用 `observation_capture`。旧编号过期会明确失败，不替换成新帧。
- `run` 返回 `Outcome`，含 `state_changed`、可选的 `data`、图像、所用快照编号或 `error`。状态变化不能确定时填 `null`。执行中响应 `ctx.signal` 的取消请求，必要时实现 `close()` 清理连接。

`observation_capture`、`observation_read` 由框架提供。有技能时再提供 `skill_load`。模型只能选择本次注册的工具。错误会作为标准回执原样反馈，模型决定如何继续。

## Robot Skill

可省略整个 `skills/` 目录。创建技能时使用与目录同名的 `name`，例如 [compare-readings](reference/skills/compare-readings/SKILL.md)。名称使用小写字母、数字、短横线或下划线，以字母或数字开头。

```markdown
---
name: compare-readings
description: 比较两次快照并报告变化。
---

说明何时采集，使用哪些工具，应该根据哪些回执判断结果。
```

启动只解析名称与简介。模型调用 `skill_load` 才能把正文加入本轮对话，终端 `/skills 名称` 只在本机预览。Skill 是人工维护的操作经验，加载本身不执行动作。改动正文后下次读取生效，索引、工具和 Card 改动在重启后生效。
