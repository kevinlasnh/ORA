import { isUtf8 } from "node:buffer";
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { open } from "node:fs/promises";
import { basename, dirname, join, relative, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { parse } from "yaml";
import { root } from "./config.ts";
import { toolkit, type ToolSet } from "./contract.ts";

export interface Skill {
  name: string;
  description: string;
  read(): string;
}
export interface Profile {
  name: string;
  card: string;
  skills: Map<string, Skill>;
  system: string;
  set: ToolSet;
}

function readCard(directory: string): string {
  // card/ 是本体作者明确选择的上下文。UTF-8 说明、参数及代码示例都原样展示，代码不会被执行。
  // 排除隐藏项、符号链接和二进制资料，避免把本机环境和原始网格送入模型。
  const files = new Map<string, string>();
  function visit(folder: string) {
    for (const entry of readdirSync(folder, { withFileTypes: true })) {
      if (entry.name.startsWith(".")) continue;
      const path = join(folder, entry.name);
      if (entry.isDirectory()) visit(path);
      if (entry.isFile()) {
        const content = readFileSync(path);
        if (isUtf8(content) && !content.includes(0)) files.set(relative(directory, path), content.toString("utf8"));
      }
    }
  }
  visit(directory);
  if (!files.get("ROBOT.md")?.trim()) throw new Error("缺少本体说明 " + join(directory, "ROBOT.md"));
  const order = ["ROBOT.md", ...[...files.keys()].filter(name => name !== "ROBOT.md").sort()];
  return order.map(name => "## " + name + "\n\n" + files.get(name)).join("\n\n");
}

async function skillHeader(path: string) {
  // 启动时只解析 YAML 索引，遇到第二个分隔行即停止。正文可以很长，按名称请求时再读。
  const file = await open(path, "r");
  try {
    let started = false;
    const lines: string[] = [];
    for await (const line of file.readLines({ autoClose: false })) {
      if (!started) {
        if (line !== "---") break;
        started = true;
      } else if (line === "---") return parse(lines.join("\n"));
      else lines.push(line);
    }
    throw new Error(path + " 需要 YAML 头部");
  } finally {
    await file.close();
  }
}

async function readSkills(directory: string) {
  const skills = new Map<string, Skill>();
  if (!existsSync(directory)) return skills;
  for (const entry of readdirSync(directory, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
    if (!entry.isDirectory() || entry.name.startsWith(".")) continue;
    const path = join(directory, entry.name, "SKILL.md");
    const info = await skillHeader(path);
    if (info?.name !== entry.name || !/^[a-z0-9][\w-]*$/.test(info.name)
        || typeof info.description !== "string" || !info.description.trim()) {
      throw new Error(path + " 需要与目录同名的 name 和非空 description");
    }
    // 会话只在索引中公开名称、简介。手动预览不改变上下文，模型实际调用时才把正文作为回执发送。
    skills.set(info.name, {
      name: info.name, description: info.description.trim(),
      read() {
        const text = readFileSync(path, "utf8");
        const body = /^---\r?\n[\s\S]+?\r?\n---\r?\n([\s\S]+)$/.exec(text)?.[1].trim();
        if (!body) throw new Error(path + " 缺少 Skill 正文");
        return body;
      },
    });
  }
  return skills;
}

// 允许私有资料和工具留在操作者自己的工程内。目录完全由本机启动环境选择。
export async function configuredProfile(name: string, external = process.env.ORA_ROBOT_DIR) {
  if (!external?.trim()) return loadProfile(name);
  const path = resolve(external);
  return loadProfile(basename(path), dirname(path));
}

export async function loadProfile(name: string, directory = join(root, "robots")): Promise<Profile> {
  const folder = join(directory, name);
  const card = readCard(join(folder, "card"));
  const skills = await readSkills(join(folder, "skills"));
  const index = Array.from(skills.values(), item => "- " + item.name + " · " + item.description);
  const system = [card, ...(index.length ? ["## Skills · 通过 skill_load 读取正文\n" + index.join("\n")] : [])].join("\n\n");
  // 仅加载本地配置选定的本体。模型参数只能查找已经建立的名称索引，不能导入任意模块。
  const module = await import(pathToFileURL(join(folder, "tools/index.mts")).href);
  const settings = join(folder, "config.yaml");
  const set: ToolSet = await module.createTools(toolkit, existsSync(settings) ? parse(readFileSync(settings, "utf8")) : {});
  if (typeof set?.capture !== "function" || !Array.isArray(set.tools)) {
    throw new Error("本体 " + name + " 的 createTools() 必须提供 capture 和 tools");
  }
  return { name, card, skills, system, set };
}
