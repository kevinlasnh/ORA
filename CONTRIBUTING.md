# 参与开发

运行时与本体分开维护。本体能力、工具参数和技能说明都放在 [robots/](robots/README.md) 下。运行时只处理当前本体和操作员提供的信息。模型只能通过注册工具调用这些能力。

## 本地检查

以 `$HOME/Projects/ORA` 为例，使用 Node.js 22.19 或更高版本。

```bash
cd "$HOME/Projects/ORA" && npm ci --prefix ora-pi
cd "$HOME/Projects/ORA" && npm run check --prefix ora-pi
cd "$HOME/Projects/ORA" && ./scripts/ora --check
cd "$HOME/Projects/ORA" && npm test --prefix ora-pi
```

测试只使用本地输入与回放。更改模型协议要核对完整请求、工具参数与回执配对、流中断、压缩后前缀恢复。更改终端命令要覆盖帮助、补全、真实编辑器按键、错误提示和退出。更改本体约定要覆盖不同目录的隔离与同名工具的不同参数。

## 变更范围

不提交密钥、运行日志、私有观测、依赖目录或本机生成的模型资源。涉及厂商 SDK、工具实现或企业数据时，先确认这些内容允许随目标仓库分发。旧版源代码和变更记录保留在 Git 历史中。
