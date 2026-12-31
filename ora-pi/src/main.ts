import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { readConfig, root, version } from "./config.ts";

const help = [
  "ORA " + version + " · Robot Agent Harness",
  "./scripts/ora            打开配置所选本体的交互终端",
  "./scripts/ora --check    只检查配置、本体与工具注册，不调用模型",
  "./scripts/ora --check-network  经当前网络查询模型信息，不启动本体、不生成内容",
  "./scripts/ora --version  查看版本",
  "./scripts/ora --help     查看帮助",
].join("\n");

async function main(args: string[]) {
  if (args.length > 1 || (args.length && !["--help", "--version", "--check", "--check-network"].includes(args[0]))) {
    process.exitCode = 1;
    return console.error("不支持的参数。\n" + help);
  }
  if (args[0] === "--help") return console.log(help);
  if (args[0] === "--version") return console.log(version);
  if (!args.length && (!process.stdin.isTTY || !process.stdout.isTTY)) {
    process.exitCode = 1;
    return console.error("交互会话需要终端。检查安装请运行 ./scripts/ora --check");
  }
  // 版本、帮助和用法错误不需要加载模型客户端、本体或编辑器，避免短命命令反复初始化整个 Pi。
  const [{ openAI, checkNetwork }, { configuredProfile }, { Session }] = await Promise.all([
    import("./model.ts"), import("./profile.ts"), import("./loop.ts"),
  ]);
  const config = readConfig();
  if (args[0] === "--check-network") return console.log(await checkNetwork(config));
  const engine = openAI(config);
  const profile = await configuredProfile(config.robot);
  try {
    if (args[0] === "--check") {
      const session = new Session(profile, config, engine, () => {});
      console.log("ORA " + version + " · " + profile.name + " · " + engine.model.id + " / " + config.openai.service_tier + " / " + config.openai.reasoning);
      console.log("常驻上下文 " + profile.system.length + " 字符 · 工具 " + session.tools.map(t => t.name).join(", "));
      console.log("上下文窗口 " + config.openai.context_window + " tokens · 自动压缩阈值 " + config.context.compact_after_tokens);
      console.log("技能 " + ([...profile.skills.keys()].join(", ") || "无"));
      console.log(engine.transport?.description);
      // 来源只用于离线诊断。文件内容、路径和密钥均不进入检查输出。
      const source = process.env.OPENAI_API_KEY?.trim() ? "环境变量" : "pi-auth.json";
      console.log(engine.ready ? "已从 " + source + " 读取密钥，未发起请求。"
        : "未设置 OPENAI_API_KEY，可在 pi-auth.json 或环境变量中配置。本地检查可用。");
      return;
    }

    const { launchTerminal, sessionLog } = await import("./terminal.ts");
    const directory = resolve(root, config.terminal.log_directory);
    mkdirSync(directory, { recursive: true, mode: 0o700 });
    const filename = join(directory, "ora-" + new Date().toISOString().replaceAll(":", "-") + "-" + process.pid + ".log");
    const log = sessionLog(filename);
    log("start", profile.name + " · " + engine.model.id + " / " + config.openai.service_tier + " / " + config.openai.reasoning + " · " + engine.transport?.description);
    if (profile.set.start) {
      console.log("正在启动 " + profile.name + " …");
      await profile.set.start({ snapshots: config.context.snapshots });
    }
    const running = launchTerminal(profile, config, engine, log);
    const shutdown = () => running.commands.quit();
    const signals = ["SIGHUP", "SIGINT", "SIGTERM"] as const;
    for (const signal of signals) process.on(signal, shutdown);
    process.stdin.once("end", shutdown);
    try {
      // 第一次观测只预热本地快照。收到用户指令时重新采集，不主动向模型发消息。
      if (profile.set.start) await running.commands.warmup();
      await running.done;
    } finally {
      for (const signal of signals) process.off(signal, shutdown);
      process.stdin.off("end", shutdown);
      log("exit", "回执 " + running.session.calls + " 次，取消 " + running.session.cancelled + " 次，失败 " + running.session.errors + " 次");
    }
    console.log("已退出 ORA · 日志 " + filename);
  } finally {
    await Promise.all([profile.set.close?.(), engine.transport?.close()]);
  }
}

main(process.argv.slice(2)).catch(async error => {
  const { printable } = await import("./terminal.ts");
  console.error(printable(error instanceof Error ? error.message : String(error)));
  process.exitCode = 1;
});
