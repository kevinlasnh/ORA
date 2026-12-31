# ORA · Robot Agent Harness

这个分支只提供一种交互方式。打开终端，选择已配置的本体，输入自然语言指令。每条指令开始执行时采集一次观测，模型根据本体资料、用户指令和传感器读数选择工具，看到回执后继续，直到给出答复或被取消。

**当前为 2.0.0-beta.1，内置 `reference` 只提供进程时钟与文字标记。** 这份参考实现可以验证整个循环，没有连接任何设备或仿真。旧版独立入口、评测任务和网页已从当前版本移除，历史版本保留在提交 [b14d8a1](https://github.com/kevinlasnh/ORA/tree/b14d8a1)。

## 使用

需要 Node.js 22.19 及以上版本和 npm。以下示例以检出目录 `$HOME/Projects/ORA` 为例。已安装依赖时可直接启动。

```bash
cd "$HOME/Projects/ORA" && npm ci --prefix ora-pi
cd "$HOME/Projects/ORA" && ./scripts/ora --check
cd "$HOME/Projects/ORA" && ./scripts/ora
```

`--check` 只加载本地配置、本体和工具，不启动设备或调用模型。若系统 Node 版本较低，可用环境变量 `ORA_NODE` 指向可执行文件。首次打开时输入 `/` 选择命令。

OpenAI 客户端每次启动按 `HTTPS_PROXY`、`HTTP_PROXY`、`ALL_PROXY` 的顺序选择代理，同名变量优先小写。未指定代理时，Linux 下会读取 GNOME 手动启用的本机回环代理。两者都没有时直连。遵循 `NO_PROXY`，`NODE_USE_ENV_PROXY=0` 可显式直连。修改代理设置后重启 ORA 即可，不需要给 Node 另加参数。

可选的联网检查使用与会话相同的网络配置和凭据，只查询模型信息，不启动本体、上传观测或生成内容。成功时显示 HTTP 200 和首包耗时。

```bash
cd "$HOME/Projects/ORA" && ./scripts/ora --check-network
```

本地工程可将 `ORA_ROBOT_DIR` 指向一个可信的[本体目录](robots/README.md)。它优先于 `config.yaml` 的 `robot`，每次只加载其中一个本体。工具集可以在交互启动时拉起配套窗口并采集首帧。首次模型请求等到你输入自然语言指令才发送，携带该时刻重新采集的读数。

### 模型连接

[config.yaml](config.yaml) 使用 [GPT-6.3 Astra](https://developers.openai.com/api/docs/models/gpt-6.3-astra)，模型 ID 为 `gpt-6.3-astra`，固定推理强度为最低档 `low`。主对话与摘要均请求 [Fast 模式](https://developers.openai.com/api/docs/guides/fast-mode)，每次最多输出 16,384 tokens。Fast 计费高于标准档，实际服务等级以响应为准。

在用户目录的 `~/.config/ora/pi-auth.json` 中配置 OpenAI 密钥。文件已有其他条目时只补充 `ora:OPENAI_API_KEY`，保留其余配置。把空字符串换成密钥并重启 ORA。文件以明文保存，建议权限设为 `600`，不要把它放在仓库内。

```json
{
  "ora:OPENAI_API_KEY": {
    "type": "api_key",
    "key": ""
  }
}
```

启动时优先使用非空的 `OPENAI_API_KEY` 环境变量，否则读取本地文件。配置目录依次取 `$ORA_CONFIG_HOME`、`$XDG_CONFIG_HOME/ora`、`~/.config/ora` 中首个已设置的目录，只读取其中的 OpenAI 条目。通过 `--check` 可确认凭据来源，通过 `--check-network` 核对模型信息读取权限。

缺少密钥时仍能查看本体、工具和技能、采集快照。自然语言指令及有历史时的压缩会调用模型，可能产生费用。首次请求会把已选的公开观测与本体资料发送到 OpenAI。

### 三分钟试用

先输入 `/observe` 查看一帧读数，复制返回的编号，用 `/observe 编号` 取回同一帧。接着用 `/tools label_set` 查看参数，或用 `/skills compare-readings` 预览操作方法。

已设置密钥时可以输入“把这次读数标记为开始，重新采集并告诉我新旧标记是否不同”。然后输入 `/status` 核对本次调用及失败原因。参考本体标记只保存在本进程内。

## 终端

| 命令 | 功能 |
| --- | --- |
| `/help` | 显示本会话支持的命令和按键 |
| `/status` | 查看最近响应 ID、实际服务等级和用量、累计 token、缺报次数、本体、模型、快照、窗口占用估算、压缩阈值与工具统计 |
| `/card` | 显示完整常驻本体资料 |
| `/tools [名称]` | 查看所有可调用工具或某一工具的参数结构 |
| `/skills [名称]` | 列出本体技能或本地预览正文，预览不改变对话 |
| `/observe [编号]` | 不带编号时采新帧，指定编号时读取保留的历史帧 |
| `/manual`、`/resume` | 支持交接的本体才显示。交出控制权后暂停模型操作，重新接管时清掉过期观测并采集新帧 |
| `/compact` | 压缩已完成的对话，保留 Robot Card、技能目录和工具声明 |
| `/clear` | 清空当前界面、对话、输入历史和快照，保留工具内部状态、本次启动的计数及已有日志 |
| `/stop` | 请求取消当前工作并清空待发指令，已经执行的工具不会回滚 |
| `/quit` | 取消工作，关闭工具集，退出终端 |

方向键选择或翻阅历史，Tab 补全，Enter 提交。Esc 先收起菜单，再按可取消当前请求。Ctrl+C 优先取消工作，其次清空输入，空闲且输入为空时退出。空输入 Ctrl+D 退出。未知斜杠命令会当场报错，不会作为模型请求提交。

**任务执行中也可以直接发消息。** 终端用整行底色突出你的输入，上下各留一行。模型正文与工具记录之间也隔一行。输入框上方的动效会显示「思考中」或「执行中」。新消息会立即中断当前模型请求，并通知运行中的工具停止。等待工具返回期间连续提交的补充会按顺序合并，重新观测后一起发给模型。只想停止就按 Esc 或输入 `/stop`。

默认上下文窗口为 500000 tokens，估算达到 450000 时在下一次模型主请求前压缩历史。Robot Card、技能索引与工具声明原文常驻。底栏实时显示「已用 / 剩余」的 token 估算量。输入 `/status` 可查看窗口总量、压缩次数和本次启动的累计用量。

`/status` 分开统计模型请求和工具回执。一次模型响应可以要求执行多个工具，也可以直接回答。工具失败率分母排除主动取消。此比例只描述工具调用，无法单凭它判定模型是否完成了用户任务。日志写入 `outputs/logs/*.log`，包含对话和工具数据，按本地私有资料保管。

### 核对每次模型响应

每次模型调用结束后写一条 `model_response`，包含服务端返回的 `response_id`、`response_model`、`service_tier`、`total_tokens`，以及用途 `purpose`、结束状态 `stop_reason` 和工具编号 `tool_call_ids`。用这些编号可关联后续 `receipt` 中的 `call_id`。取消或断流也保留已收到的字段，缺失值写 `null`。详见[用量统计](ora-pi/README.md#模型用量)。

安装了 jq 时，可查看最近写入的会话日志。

```bash
cd "$HOME/Projects/ORA" && jq -c 'select(.kind=="model_response")' "$(ls -1t outputs/logs/ora-*.log | head -n 1)"
```

## 目录拓扑

| 路径 | 用途 |
| --- | --- |
| [robots/](robots/README.md) | 每个本体独立的 Card、Tools 和 Skill，参考实现见 [reference](robots/reference/card/ROBOT.md) |
| [ora-pi/](ora-pi/README.md) | Pi 基本循环、请求组装、快照、回执、历史压缩及终端源码，离线回放位于 `test/` |
| [scripts/](scripts/README.md) | 仓库内唯一的启动脚本 |
| [config.yaml](config.yaml) | 本体、模型、上下文和终端参数 |
| `.github/workflows/` | 全新安装、类型检查、本地检查和离线回归 |
| `third_party/` | 旧版依赖的许可与署名记录 |
| `outputs/logs/` | 本机生成的会话日志，不纳入版本控制 |

开发和测试见 [贡献说明](CONTRIBUTING.md)。原 ORA 项目及历史贡献者见 [CITATION.cff](CITATION.cff)。本分支采用 [Apache-2.0](LICENSE)，保留 [NOTICE](NOTICE)。
