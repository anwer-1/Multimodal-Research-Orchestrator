/**
 * Verifies the MySkillOS import layer.
 *
 * The point of these tests is that MySkillOS must see SIX nodes - one chief plus
 * five sub-agents inside a sequential workflow - and that those five correspond
 * to the agents the JavaScript pipeline actually runs. If someone adds an agent
 * to src/agents/ without describing it, or renames one, these fail.
 *
 * The expected field set is taken from a package exported by MySkillOS itself,
 * not invented here.
 */

import test from "node:test";
import assert from "node:assert/strict";
import { readFile, readdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

import { AGENT_CHAIN } from "../src/orchestrator.js";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const AGENT_FIELDS = [
  "id", "name", "role", "agentType", "parentAgentId", "positionX", "positionY",
  "systemPrompt", "agentScope", "description", "model", "effort", "tools",
  "disallowedTools", "permissionMode", "memory", "maxTurns", "background",
  "isolation", "color", "scope",
];

const readJson = async (rel) => JSON.parse(await readFile(path.join(root, rel), "utf8"));

test("skill.json uses the top-level shape MySkillOS exports", async () => {
  const skill = await readJson(".myskillos/skill.json");

  assert.deepEqual(Object.keys(skill), [
    "version", "skill", "llmTarget", "deploymentTarget", "agents", "connections",
  ]);
  assert.equal(skill.version, 1);
  assert.equal(skill.llmTarget, "claude");
  assert.equal(skill.deploymentTarget, "subagent");
  assert.equal(skill.skill, "multimodal-research-orchestrator");
});

test("every node carries the full field set, in order", async () => {
  const { agents } = await readJson(".myskillos/skill.json");

  for (const agent of agents) {
    assert.deepEqual(Object.keys(agent), AGENT_FIELDS, `node "${agent.name}" field set`);
    assert.match(agent.name, /^[a-z0-9]+(-[a-z0-9]+)*$/, `node "${agent.name}" must be lowercase-dash`);
  }
});

test("the team is one chief, one sequential workflow and five sub-agents", async () => {
  const { agents } = await readJson(".myskillos/skill.json");

  const byType = (type) => agents.filter((a) => a.agentType === type);

  assert.equal(byType("master").length, 1, "exactly one chief");
  assert.equal(byType("sequential").length, 1, "exactly one sequential workflow");
  assert.equal(byType("sub").length, 5, "five sub-agents");
  assert.equal(agents.length, 7);

  const chief = byType("master")[0];
  assert.equal(chief.name, "chief-orchestrator");
  assert.equal(chief.parentAgentId, null, "the chief is the root node");
  assert.match(chief.tools, /\bAgent\b/, "only the chief may delegate");
});

test("sub-agents sit inside the sequential workflow, in pipeline order", async () => {
  const { agents } = await readJson(".myskillos/skill.json");

  const pipeline = agents.find((a) => a.agentType === "sequential");
  const subs = agents.filter((a) => a.agentType === "sub");

  for (const sub of subs) {
    assert.equal(sub.parentAgentId, pipeline.id, `${sub.name} belongs to the workflow`);
  }

  // The visual order in the editor is positionY, so it has to encode the real
  // execution order rather than the order the files happened to be read in.
  const ordered = [...subs].sort((a, b) => a.positionY - b.positionY).map((a) => a.name);
  assert.deepEqual(ordered, AGENT_CHAIN, "canvas order matches AGENT_CHAIN");
});

test("the graph is the one the orchestrator actually implements", async () => {
  const { agents, connections } = await readJson(".myskillos/skill.json");

  const ids = new Set(agents.map((a) => a.id));
  assert.equal(new Set(agents.map((a) => a.name)).size, agents.length, "no duplicate names");
  assert.equal(ids.size, agents.length, "no duplicate ids");

  for (const c of connections) {
    assert.ok(ids.has(c.fromAgentId), `connection source ${c.fromAgentId} exists`);
    assert.ok(ids.has(c.toAgentId), `connection target ${c.toAgentId} exists`);
    assert.ok(["handoff", "report-to"].includes(c.connectionType));
  }

  const byName = Object.fromEntries(agents.map((a) => [a.name, a.id]));
  const has = (from, to, type) =>
    connections.some((c) => c.fromAgentId === byName[from] && c.toAgentId === byName[to] && c.connectionType === type);

  assert.ok(has("chief-orchestrator", "research-pipeline", "handoff"), "chief hands off to the pipeline");
  assert.ok(has("reviewer", "chief-orchestrator", "report-to"), "the verdict returns to the human gate");
});

test("no description is empty - MySkillOS needs them to auto-select agents", async () => {
  const { agents } = await readJson(".myskillos/skill.json");

  for (const agent of agents) {
    assert.ok(agent.description.trim().length > 20, `${agent.name} has a real description`);
    if (agent.agentType !== "sequential") {
      assert.ok(agent.systemPrompt.trim().length > 100, `${agent.name} has a system prompt`);
    }
  }
});

test("agent definitions, skill.json and src/agents/ describe the same five agents", async () => {
  const { agents } = await readJson(".myskillos/skill.json");
  const cli = await readJson("claude-agents-cli.json");

  const defs = (await readdir(path.join(root, ".claude", "agents")))
    .filter((f) => f.endsWith(".md"))
    .map((f) => f.replace(/\.md$/, ""))
    .sort();

  const sources = (await readdir(path.join(root, "src", "agents")))
    .filter((f) => f.endsWith(".js"))
    .map((f) => f.replace(/\.js$/, ""))
    .sort();

  const subs = agents.filter((a) => a.agentType === "sub").map((a) => a.name).sort();
  const chain = [...AGENT_CHAIN].sort();

  assert.deepEqual(defs, chain, ".claude/agents/*.md matches AGENT_CHAIN");
  assert.deepEqual(sources, chain, "src/agents/*.js matches AGENT_CHAIN");
  assert.deepEqual(subs, chain, "skill.json sub-agents match AGENT_CHAIN");
  assert.deepEqual(Object.keys(cli).sort(), chain, "claude-agents-cli.json matches AGENT_CHAIN");
});

test("the reviewer stays read-only and cannot order its own rewrite", async () => {
  const { agents } = await readJson(".myskillos/skill.json");
  const reviewer = agents.find((a) => a.name === "reviewer");

  // Least privilege, exactly as the code has it: the reviewer judges, a human
  // decides, the writer rewrites.
  assert.doesNotMatch(reviewer.tools, /\bWrite\b|\bEdit\b|\bBash\b/, "reviewer has no write tools");
  assert.match(reviewer.systemPrompt, /needs_revision/);
});

test("generated artefacts are in sync with their sources", async () => {
  const { execFile } = await import("node:child_process");
  const { promisify } = await import("node:util");

  // Fails if CLAUDE.md or an agent definition was edited without regenerating.
  await promisify(execFile)(process.execPath, ["scripts/build-myskillos.js", "--check"], { cwd: root });
});
