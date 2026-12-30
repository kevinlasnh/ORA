# Repository Agent Markdown

## 仓库定位

ORA 此分支是单入口 Robot Agent Harness。起点为上游 fast-rua/ORA，历史基线 b14d8a1。当前内置 reference 只提供本机时钟和内存标记，无硬件或仿真连接。

## 目录拓扑

- 根目录保存 README.md、config.yaml、版本记录、贡献说明、许可与引用资料。AGENTS.md 和 CLAUDE.md 逐字节一致。
- `scripts/` 只负责启动，唯一用户入口为 `scripts/ora`。
- `ora-pi/src/` 是 Pi 循环、模型通信、上下文、工具回执和终端。依赖版本由 `ora-pi/package-lock.json` 固定，`ora-pi/test/` 保存离线测试。
- `robots/<id>/card/` 是本体默认上下文，`tools/` 保存工具参数与实现，`skills/` 保存可选的本体专用技能。
- `.github/workflows/` 运行离线持续集成，`third_party/` 保留历史许可证。
- `outputs/logs/` 是本机日志，`node_modules/` 是安装产物。旧版生成缓存可能仍保存在本地，均不作为当前运行依赖。

## 运行边界

- Pi 只提供基本循环、模型通信和终端。保持单一机器人会话，不加载编程工具、通用项目提示、历史评测场景或任务答案。
- 本体 Card、技能索引与工具声明常驻，压缩仅针对对话历史。技能由人工维护，加载正文不能执行代码或写入技能。
- 不挂接额外执行监管或自动重试。所有工具结果与失败都经统一回执返回，未知状态明确标记，禁止虚构成功。
- 只在本体内实现具体 SDK、采集同步与参数。新增本体见 robots/README.md。终端命令统一在 commands.ts 登记，修改后更新帮助及按键测试。
- 密钥、私有观测和日志不得入库。自测使用本地流式回放，不连接设备或计费模型。开发入口见 CONTRIBUTING.md。
