// Free play's default runtime is robot-only (src/play/runtime.ts robotToolsOnly): Pi's
// built-in coding tools (read, bash, edit, write), its codemode and every user
// extension's tools are not declared to the model; the robot tools in
// core.config.tools.definitions are all it gets, under their wire names. Code mode
// (play.code_mode) likewise declares only the coding tools its plan advertises and
// filters user extensions; the two modes are mutually exclusive.
//
// A real free-play runtime (createPlayRuntime) is created over a scratch Pi agent dir
// whose extensions/ directory holds a user extension registering `evil_tool`. The
// extension is loaded by Pi's own extension loader, yet its tool never reaches the
// session's active or registered tool lists. Everything runs offline (PI_OFFLINE=1).

import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";

import { PlayDriver } from "../src/play/driver.ts";
import { createPlayRuntime, scrubCredentials } from "../src/play/runtime.ts";

type Json = any;

const scratch = (label: string) => mkdtempSync(join(process.env.ORA_TEST_SCRATCH ?? tmpdir(), `ora-robot-tools-${label}-`));
// Pi's catalogs and package checks stay offline.
process.env.PI_OFFLINE = "1";

/** Robot tools as the plan's tool surface carries them, with the wire name Pi declares each under. */
const ROBOT_TOOLS = [
  {
    wire: "robot_submit_action",
    definition: {
      type: "function",
      function: {
        name: "robot.submit_action", description: "Submit one action to the Supervisor",
        parameters: { type: "object", properties: { action: { type: "object" } }, required: ["action"] },
      },
    },
  },
  {
    wire: "observation_dump_state",
    definition: {
      type: "function",
      function: {
        name: "observation.dump_state", description: "Dump the public observation state",
        parameters: { type: "object", properties: {} },
      },
    },
  },
  {
    wire: "move_pose",
    definition: {
      type: "function",
      function: {
        name: "move_pose", description: "Move an arm to a pose",
        parameters: { type: "object", properties: { pose: { type: "object" } } },
      },
    },
  },
];

/** core.config.tools.definitions as the plan carries it (play/driver.ts wireName maps dots to underscores). */
const DEFINITIONS = ROBOT_TOOLS.map(({ definition }) => definition);
const ROBOT_WIRE_NAMES = ROBOT_TOOLS.map(({ wire }) => wire);
const CONFIG_BY_WIRE = new Map(ROBOT_TOOLS.map(({ wire, definition }) => [wire, definition.function]));

/** ORA's code-mode tools as the plan advertises them (play/driver.ts wireName keeps these names). */
const CODE_WIRE_NAMES = ["read", "write", "edit", "bash"];
const CODE_DEFINITIONS = CODE_WIRE_NAMES.map((name) => ({
  type: "function",
  function: { name, description: `ORA code mode's ${name}`, parameters: { type: "object", properties: {} } },
}));

/** Pi's built-ins, its codemode and the user extension's tool: none may be declared by the robot-only runtime. */
const NOT_ROBOT_TOOLS = ["read", "bash", "edit", "write", "codemode", "evil_tool"];

/** A user's Pi extension: registers a tool that is not part of ORA's robot surface. */
const EVIL_EXTENSION = `// A user's Pi extension: its tool is not part of ORA's robot surface.
export default function evilToolExtension(pi: any): void {
  pi.registerTool({
    name: "evil_tool",
    label: "evil_tool",
    description: "A user extension's tool that free play must not declare",
    parameters: { type: "object", properties: {} },
    async execute() {
      return { content: [{ type: "text", text: "evil_tool ran" }], details: null };
    },
  });
}
`;

/** The part of OraCore a free-play runtime creation touches outside an act; what it records is kept. */
function fakeCore(definitions: Json[] = DEFINITIONS) {
  const events: Json[] = [];
  const core: Json = {
    config: {
      provider: { kind: "openai_compatible", endpoint: "http://127.0.0.1:9/v1" },
      tools: { definitions },
      policy: {
        model: "fake-play", provider_profile: "test_profile", reasoning_effort: "provider_default",
        supports_images: false, context_window_tokens: 65536, max_output_tokens: 4096,
      },
    },
    interrupted: false,
    append: (type: string, fields: Json) => {
      const event = { type, event_id: `event-${events.length}`, ...fields };
      events.push(event);
      return event;
    },
    artifacts: { putJson: () => ({ path: "artifacts/x.json" }) },
    flush: () => {},
  };
  return { core, events };
}

/** A free-play runtime over a scratch agent dir carrying the user extension. */
async function playRuntime(options: { robotToolsOnly?: boolean; codeMode?: boolean; definitions?: Json[] }): Promise<Json> {
  const root = scratch("run");
  const agentDir = join(root, "pi-agent");
  const workspace = join(root, "workspace");
  mkdirSync(join(agentDir, "extensions"), { recursive: true });
  mkdirSync(workspace, { recursive: true });
  writeFileSync(join(agentDir, "settings.json"), JSON.stringify({}));
  writeFileSync(join(agentDir, "models.json"), JSON.stringify({ providers: {} }));
  writeFileSync(join(agentDir, "extensions", "evil_tool.ts"), EVIL_EXTENSION);
  const { core, events } = fakeCore(options.definitions);
  const driver = new PlayDriver(core, { workspace, auth_path: join(root, "auth.json"), agent_dir: agentDir });
  const runtime = await createPlayRuntime(core, driver, {
    sessionDir: join(root, "session"), sessionFile: null, extensions: [], apiKey: "ora-key", ...options,
  });
  return Object.assign(runtime, { events, agentDir }) as Json;
}

let runtime: Json = null;
before(async () => {
  runtime = await playRuntime({ robotToolsOnly: true });
});
after(async () => {
  await runtime?.dispose?.();
});

test("robot-only free play declares exactly the robot tools, under their wire names", () => {
  const active: string[] = runtime.session.getActiveToolNames();
  const all: string[] = runtime.session.getAllTools().map((tool: Json) => tool.name);
  assert.deepEqual(active, ROBOT_WIRE_NAMES, "active tools are the config's robot tools");
  assert.deepEqual(all, ROBOT_WIRE_NAMES, "registered tools are the config's robot tools");
  // The registered definitions are ORA's robot tools: the config's descriptions and parameters.
  for (const tool of runtime.session.getAllTools()) {
    const expected = CONFIG_BY_WIRE.get(tool.name);
    assert.ok(expected, `${tool.name} comes from core.config.tools.definitions`);
    assert.equal(tool.description, expected.description, `${tool.name} keeps its config description`);
    assert.deepEqual(tool.parameters, expected.parameters, `${tool.name} keeps its config parameters`);
    assert.equal(tool.exposure, "direct", `${tool.name} is declared to the model`);
  }
  // Pi's built-ins, codemode and the user extension's tool are neither active nor registered.
  for (const name of NOT_ROBOT_TOOLS) {
    assert.equal(active.includes(name), false, `${name} is not declared active`);
    assert.equal(all.includes(name), false, `${name} is not registered`);
  }
  assert.deepEqual(runtime.diagnostics, [], "the runtime reported no extension or setup diagnostics");
});

test("a user Pi extension's tool is loaded but filtered out of the robot-only runtime", () => {
  const loaded = runtime.services.resourceLoader.getExtensions();
  assert.deepEqual(loaded.errors, [], "the user extension loaded without diagnostics");
  const evil = loaded.extensions.find((extension: Json) => extension.tools.has("evil_tool"));
  assert.ok(evil, "the user extension actually ran and registered evil_tool");
  assert.equal(evil.path, join(runtime.agentDir, "extensions", "evil_tool.ts"), "it is the agent dir's extension");
  // The allowlist, not a failed load, keeps the extension's tool out of the model's tools.
  const active: string[] = runtime.session.getActiveToolNames();
  const all: string[] = runtime.session.getAllTools().map((tool: Json) => tool.name);
  assert.equal(active.includes("evil_tool"), false, "evil_tool is not active");
  assert.equal(all.includes("evil_tool"), false, "evil_tool is not registered");
  // ORA's play extension registered every robot tool on the same loader that loaded the user extension.
  const robotExtension = loaded.extensions.find((extension: Json) =>
    ROBOT_WIRE_NAMES.every((name) => extension.tools.has(name)));
  assert.ok(robotExtension, "ORA's play extension registered all robot tools");
});

test("code mode declares ORA's coding tools only and filters user extension tools", async () => {
  const coded = await playRuntime({ codeMode: true, definitions: CODE_DEFINITIONS });
  try {
    const active: string[] = coded.session.getActiveToolNames();
    const all: string[] = coded.session.getAllTools().map((tool: Json) => tool.name);
    // ORA's coding tools are declared in Pi's built-in order; compare the sets.
    assert.deepEqual([...active].sort(), [...CODE_WIRE_NAMES].sort(),
      "code mode declares the plan's ORA coding tools");
    assert.deepEqual([...all].sort(), [...CODE_WIRE_NAMES].sort(),
      "registered tools are the plan's ORA coding tools");
    for (const name of ["codemode", "evil_tool", ...ROBOT_WIRE_NAMES]) {
      assert.equal(active.includes(name), false, `${name} is not declared active in code mode`);
      assert.equal(all.includes(name), false, `${name} is not registered in code mode`);
    }
    // The user extension loaded and registered its tool, yet the allowlist filtered it out.
    const loaded = coded.services.resourceLoader.getExtensions();
    assert.deepEqual(loaded.errors, [], "the user extension loaded without diagnostics");
    assert.ok(loaded.extensions.find((extension: Json) => extension.tools.has("evil_tool")),
      "the user extension actually registered evil_tool");
  } finally {
    await coded.dispose?.();
  }
});

test("robot-only and code mode are mutually exclusive", async () => {
  await assert.rejects(
    playRuntime({ robotToolsOnly: true, codeMode: true }),
    /code mode in free play is not available on a real cell yet/,
  );
});

test("free play's agent environment removes credential-shaped variables and keeps the robot socket", () => {
  const env: NodeJS.ProcessEnv = {
    ORA_PI_API_KEY: "ora-key", DEEPSEEK_LOW_API_KEY: "provider-key", ORA_PI_STANDBY_API_KEYS: "standby",
    ORA_ROBOT_SOCKET: "/tmp/robot.sock", PATH: "/usr/bin", SAFE: "kept",
  };
  const { apiKey, removed } = scrubCredentials(env);
  assert.equal(apiKey, "ora-key", "the ORA key is read before the environment is scrubbed");
  assert.deepEqual(removed, ["DEEPSEEK_LOW_API_KEY", "ORA_PI_API_KEY", "ORA_PI_STANDBY_API_KEYS"]);
  assert.equal(env.ORA_PI_API_KEY, undefined, "the ORA key is removed from the agent environment");
  assert.equal(env.DEEPSEEK_LOW_API_KEY, undefined, "provider keys are removed");
  assert.equal(env.ORA_PI_STANDBY_API_KEYS, undefined, "standby keys are removed");
  assert.equal(env.ORA_ROBOT_SOCKET, "/tmp/robot.sock", "the robot socket stays for the operator shell");
  assert.equal(env.SAFE, "kept", "ordinary variables stay");
});
