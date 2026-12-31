import { strict as assert } from "node:assert";
import { spawnSync } from "node:child_process";
import { join } from "node:path";
import { test } from "node:test";
import { root } from "../src/config.ts";

// 调用真实启动器，隔离用户的代理、配置和凭据。只运行离线检查，代理地址不需要有监听服务。
function check(env: NodeJS.ProcessEnv) {
  return spawnSync(join(root, "scripts/ora"), ["--check"], {
    encoding: "utf8",
    env: { PATH: process.env.PATH, ORA_NODE: process.execPath, OPENAI_API_KEY: "fixture-only", ...env },
  });
}

test("启动器根据终端配置启用 Node 代理，尊重显式关闭且不打印代理地址", () => {
  const proxy = "http://fixture:private-fixture@127.0.0.1:23456";
  const enabled = check({ https_proxy: proxy, NO_PROXY: "localhost" });
  assert.equal(enabled.status, 0);
  if (process.allowedNodeEnvironmentFlags.has("--use-env-proxy") || process.versions.node.startsWith("24.")) {
    assert.match(enabled.stdout, /已启用 Node 环境代理/);
  } else {
    assert.match(enabled.stderr, /不支持自动使用环境代理/);
  }
  assert.doesNotMatch(enabled.stdout + enabled.stderr, /private-fixture|UNDICI-EHPA/);
  const disabled = check({ HTTPS_PROXY: proxy, NODE_USE_ENV_PROXY: "0" });
  assert.equal(disabled.status, 0);
  assert.doesNotMatch(disabled.stdout + disabled.stderr, /已启用 Node 环境代理|private-fixture/);
});

test("无效代理在 Node 初始化前给出不包含口令的错误", () => {
  const result = check({ HTTPS_PROXY: "http://fixture:private-fixture@localhost:invalid" });
  assert.notEqual(result.status, 0);
  assert.match(result.stderr, /代理地址无效/);
  assert.doesNotMatch(result.stderr + result.stdout, /private-fixture/);
});
