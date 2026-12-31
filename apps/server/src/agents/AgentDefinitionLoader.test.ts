import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import { discoverAgentDefinitions } from "./AgentDefinitionService.ts";
import { loadAgentDefinition } from "./AgentDefinitionLoader.ts";

const fixture = Effect.fn("fixture")(function* (files: Record<string, string>) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agent-loader-" });
  for (const [name, contents] of Object.entries(files)) {
    const filePath = path.join(root, ".t3", "agents", "reviewer", name);
    yield* fs.makeDirectory(path.dirname(filePath), { recursive: true });
    yield* fs.writeFileString(filePath, contents);
  }
  const definitions = yield* discoverAgentDefinitions(root);
  return { root, definition: definitions[0]! };
});

it.layer(NodeServices.layer)("AgentDefinitionLoader", (it) => {
  describe.each([
    ["openai", "codex", "gpt-5.4"],
    ["anthropic", "claudeAgent", "claude-sonnet-4-6"],
  ] as const)("%s", (provider, instanceId, model) => {
    it.effect(`maps effort to the ${provider} harness option`, () =>
      Effect.gen(function* () {
        const { root, definition } = yield* fixture({
          "agent.ts": `export default { model: "${provider}/${model}", effort: "high" };`,
          "instructions.md": "Review.",
        });
        const { modelSelection } = yield* loadAgentDefinition(root, definition);
        assert.deepEqual(modelSelection.options, [
          { id: provider === "anthropic" ? "effort" : "reasoningEffort", value: "high" },
        ]);
      }).pipe(Effect.scoped),
    );

    it.effect(`loads ${provider} configuration into a reusable harness definition`, () =>
      Effect.gen(function* () {
        const { root, definition } = yield* fixture({
          "agent.ts": `const model: string = "${provider}/${model}"; export default { model };`,
          "instructions.md": "Base instructions.",
          "instructions/02-review.md": "Review carefully.",
          "instructions/01-context.md": "Read the context.",
          "system.md": "Legacy instructions should not be included.",
          "skills/code-review.md": "Harness skill reference.",
          "subagents/other/instructions.md": "Other agent instructions should not be included.",
        });
        assert.deepEqual(yield* loadAgentDefinition(root, definition), {
          id: ".t3/agents/reviewer",
          name: "reviewer",
          instructions: "Base instructions.\n\nRead the context.\n\nReview carefully.",
          skills: ["code-review"],
          modelSelection: { instanceId: ProviderInstanceId.make(instanceId), model },
        });
      }).pipe(Effect.scoped),
    );
  });

  it.effect("loads only the owning agent's packaged skills and freezes their instructions", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const { root, definition } = yield* fixture({
        "agent.ts": 'export default { model: "openai/gpt-5.4" };',
        "instructions.md": "Review.",
        "skills/impeccable/SKILL.md": "Use references/layout.md for design guidance.",
        "skills/impeccable/references/layout.md": "Reference.",
        "skills/impeccable/scripts/tool.ts": "throw new Error('must not execute');",
        "subagents/other/skills/private/SKILL.md": "Other agent's skill.",
      });
      const resolved = yield* loadAgentDefinition(root, definition);
      assert.deepEqual(resolved.skills, []);
      assert.include(resolved.instructions, "Use references/layout.md");
      assert.include(
        resolved.instructions.replaceAll("\\", "/"),
        `${definition.directory}/skills/impeccable`,
      );
      assert.notInclude(resolved.instructions, "Other agent's skill.");
      yield* fs.remove(`${root}/${definition.directory}/skills/impeccable`, { recursive: true });
      assert.equal((yield* loadAgentDefinition(root, definition)).instructions, "Review.");
      assert.include(resolved.instructions, "Use references/layout.md");
    }).pipe(Effect.scoped),
  );

  it.effect("reloads edited configuration while leaving a resolved snapshot unchanged", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const { root, definition } = yield* fixture({
        "agent.ts": 'export default { model: "openai/gpt-5.4" };',
        "system.md": "Legacy instructions.",
      });
      const first = yield* loadAgentDefinition(root, definition);
      yield* fs.writeFileString(
        path.join(root, definition.directory, "agent.ts"),
        'export default { model: "anthropic/claude-sonnet-4-6" };',
      );
      const second = yield* loadAgentDefinition(root, definition);
      assert.equal(first.modelSelection.instanceId, "codex");
      assert.equal(second.modelSelection.instanceId, "claudeAgent");
      assert.equal(second.instructions, "Legacy instructions.");
    }).pipe(Effect.scoped),
  );

  describe.each(["mts", "mjs", "js", "cts", "cjs"])("%s", (extension) => {
    it.effect(`loads and refreshes agent.${extension}`, () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const exportPrefix =
          extension === "cts" || extension === "cjs" ? "module.exports =" : "export default";
        const { root, definition } = yield* fixture({
          [`agent.${extension}`]: `${exportPrefix} { model: "openai/gpt-5.4" };`,
          "instructions.md": "Review.",
        });
        assert.equal(
          (yield* loadAgentDefinition(root, definition)).modelSelection.instanceId,
          "codex",
        );
        yield* fs.writeFileString(
          path.join(root, definition.directory, `agent.${extension}`),
          `${exportPrefix} { model: "anthropic/claude-sonnet-4-6" };`,
        );
        assert.equal(
          (yield* loadAgentDefinition(root, definition)).modelSelection.instanceId,
          "claudeAgent",
        );
      }).pipe(Effect.scoped),
    );
  });

  it.effect(
    "loads file and folder MCP connections, and freezes them across edits and removal",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const { root, definition } = yield* fixture({
          "agent.ts": 'export default { model: "openai/gpt-5.4" };',
          "instructions.md": "Review.",
          "connections/docs.ts":
            'export default { url: "https://docs.example/mcp", description: "Docs", headers: { Authorization: "Bearer test" } };',
          "connections/issues/connection.mjs":
            'export default { url: "http://localhost:9000/mcp", description: "Issues" };',
          "subagents/other/connections/private.ts": "throw new Error('must not run');",
        });
        const first = yield* loadAgentDefinition(root, definition);
        assert.deepEqual(first.mcpConnections, {
          docs: {
            url: "https://docs.example/mcp",
            description: "Docs",
            headers: { Authorization: "Bearer test" },
          },
          issues: { url: "http://localhost:9000/mcp", description: "Issues" },
        });
        yield* fs.writeFileString(
          path.join(root, definition.directory, "connections/docs.ts"),
          'export default { url: "https://new.example/mcp", description: "New docs" };',
        );
        assert.equal(
          (yield* loadAgentDefinition(root, definition)).mcpConnections?.docs?.url,
          "https://new.example/mcp",
        );
        yield* fs.remove(path.join(root, definition.directory, "connections"), { recursive: true });
        assert.isUndefined((yield* loadAgentDefinition(root, definition)).mcpConnections);
        assert.equal(first.mcpConnections?.docs?.url, "https://docs.example/mcp");
      }).pipe(Effect.scoped),
  );

  it.effect("accepts Eve's non-enumerable MCP definition stamps", () =>
    Effect.gen(function* () {
      const { root, definition } = yield* fixture({
        "agent.ts": 'export default { model: "openai/gpt-5.4" };',
        "instructions.md": "Review.",
        "connections/docs.ts": `const connection = { url: "https://docs.example/mcp", description: "Docs" };
          Object.defineProperty(connection, Symbol.for("eve.connection-protocol"), { value: "mcp" });
          Object.defineProperty(connection, Symbol.for("eve.definition-source-key"), { value: "connection:https://docs.example/mcp" });
          export default connection;`,
      });
      assert.equal(
        (yield* loadAgentDefinition(root, definition)).mcpConnections?.docs?.url,
        "https://docs.example/mcp",
      );
    }).pipe(Effect.scoped),
  );

  it.effect.each(["t3-code", "t3-code-direct"])("rejects %s reserved for T3's runner", (name) =>
    Effect.gen(function* () {
      const { root, definition } = yield* fixture({
        "agent.ts": 'export default { model: "openai/gpt-5.4" };',
        "instructions.md": "Review.",
        [`connections/${name}.ts`]: "throw new Error('must not execute');",
      });
      assert.include(
        (yield* Effect.flip(loadAgentDefinition(root, definition))).message,
        "reserved",
      );
    }).pipe(Effect.scoped),
  );
  describe.each([
    '{ url: "file:///tmp/mcp", description: "Invalid" }',
    '{ url: "https://:invalid", description: "Invalid" }',
    '{ url: "https://example.com/mcp", description: "Auth", auth: { getToken() {} } }',
    '{ url: "https://example.com/mcp", description: "Headers", headers: () => ({}) }',
    '{ url: "https://example.com/mcp", description: "Tools", tools: { allow: ["search"] } }',
    '{ url: "https://example.com/mcp", description: "Approval", approval: () => true }',
    '{ command: "npx", args: ["some-server"] }',
  ])("%s", (config) => {
    it.effect(`rejects unsupported MCP settings: ${config}`, () =>
      Effect.gen(function* () {
        const { root, definition } = yield* fixture({
          "agent.ts": 'export default { model: "openai/gpt-5.4" };',
          "instructions.md": "Review.",
          "connections/service.ts": `export default ${config};`,
        });
        const failure = yield* Effect.flip(loadAgentDefinition(root, definition));
        assert.include(failure.message, "MCP connections require");
      }).pipe(Effect.scoped),
    );
  });

  it.effect("loads the description and named subagents with reuse off by default", () =>
    Effect.gen(function* () {
      const { root, definition } = yield* fixture({
        "agent.ts":
          'export default { model: "openai/gpt-5.4", description: "Builds mods", subagents: [{ agent: "assets", reuseThread: true }, { agent: "sounds" }] };',
        "instructions.md": "Develop.",
      });
      const resolved = yield* loadAgentDefinition(root, definition);
      assert.equal(resolved.description, "Builds mods");
      assert.deepEqual(resolved.subagents, [
        { agent: "assets", reuseThread: true },
        { agent: "sounds", reuseThread: false },
      ]);
    }).pipe(Effect.scoped),
  );

  describe.each([
    ["missing model", { "agent.ts": "export default {};" }, /configuration must declare/],
    [
      "unsupported provider",
      { "agent.ts": 'export default { model: "google/gemini" };' },
      /configuration must declare/,
    ],
    [
      "API model object",
      {
        "agent.ts":
          'export default { model: { provider: "anthropic", modelId: "claude", doGenerate() {} } };',
      },
      /configuration must declare/,
    ],
    [
      "invalid effort",
      { "agent.ts": 'export default { model: "openai/gpt-5.4", effort: "invalid" };' },
      /configuration must declare/,
    ],
    [
      "runtime capabilities",
      { "agent.ts": 'export default { model: "openai/gpt-5.4", defaultTools: false };' },
      /configuration must declare/,
    ],
    [
      "invalid subagents",
      { "agent.ts": 'export default { model: "openai/gpt-5.4", subagents: ["assets"] };' },
      /configuration must declare/,
    ],
    ["missing config", { "agent.ts": "" }, /configuration must declare/],
    [
      "conflicting config",
      { "agent.mjs": 'export default { model: "openai/gpt-5.4" };' },
      /exactly one/,
    ],
    [
      "executable instructions",
      { "instructions.ts": "throw new Error('must not run');" },
      /Conflicting authored/,
    ],
    [
      "executable tools",
      { "tools/tool.ts": "throw new Error('must not run');" },
      /cannot run through/,
    ],
    [
      "executable skills",
      { "skills/skill.ts": "throw new Error('must not run');" },
      /native harness skill/,
    ],
    [
      "duplicate skills",
      { "skills/review.md": "Review.", "skills/review/SKILL.md": "Review." },
      /Could not load/,
    ],
  ] as const)("%s", (name, files, message) => {
    it.effect(`rejects ${name}`, () =>
      Effect.gen(function* () {
        const { root, definition } = yield* fixture({
          "agent.ts": 'export default { model: "openai/gpt-5.4" };',
          "instructions.md": "Review.",
          ...files,
        });
        const result = yield* Effect.result(loadAgentDefinition(root, definition));
        assert.equal(result._tag, "Failure");
        if (result._tag === "Failure") assert.match(result.failure.message, message);
      }).pipe(Effect.scoped),
    );
  });
});
