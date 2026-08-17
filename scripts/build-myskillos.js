/**
 * Generates the MySkillOS import artefacts from the files that already describe
 * this skill, so the two can never drift apart:
 *
 *   CLAUDE.md            -> the chief / orchestrator node
 *   .claude/agents/*.md  -> one sub-agent node each
 *
 *        v  generated  v
 *
 *   .myskillos/skill.json    the agent graph MySkillOS reads on import
 *   claude-agents-cli.json   flat name -> {description, prompt} map
 *
 * Run after editing CLAUDE.md or any agent definition:
 *
 *   node scripts/build-myskillos.js          write the files
 *   node scripts/build-myskillos.js --check  verify they are up to date (exit 1 if not)
 *
 * The node ids are fixed constants rather than random UUIDs: regenerating must
 * not invent a new graph every time, or MySkillOS would see a different team on
 * each import.
 */

import { readFile, writeFile, mkdir } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

/** The pipeline order. Must match AGENT_CHAIN in src/orchestrator.js. */
const CHAIN = ["planner", "vision", "research", "writer", "reviewer"];

const IDS = {
  chief: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b01",
  pipeline: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b02",
  planner: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b03",
  vision: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b04",
  research: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b05",
  writer: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b06",
  reviewer: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b07",
};

const CONNECTION_IDS = {
  chiefToPipeline: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b10",
  reviewerToChief: "0f1a4c7e-9b2d-4a51-8c30-1d6e5f7a9b11",
};

const ROLES = {
  planner: "Planner",
  vision: "Vision Analyst",
  research: "Researcher",
  writer: "Writer",
  reviewer: "Reviewer",
};

/** Minimal YAML frontmatter reader - enough for the keys these files use. */
function parseAgentFile(raw, file) {
  const match = /^---\r?\n([\s\S]*?)\r?\n---\r?\n([\s\S]*)$/.exec(raw);
  if (!match) throw new Error(`${file}: missing YAML frontmatter`);

  const [, frontmatter, body] = match;
  const meta = {};
  const lines = frontmatter.split(/\r?\n/);

  for (let i = 0; i < lines.length; i++) {
    const kv = /^([A-Za-z][\w-]*):\s*(.*)$/.exec(lines[i]);
    if (!kv) continue;
    const [, key, value] = kv;

    // Block scalar: "description: |" followed by indented lines.
    if (value.trim() === "|" || value.trim() === ">") {
      const collected = [];
      while (i + 1 < lines.length && /^\s+\S/.test(lines[i + 1])) {
        collected.push(lines[++i].replace(/^\s{2}/, ""));
      }
      meta[key] = collected.join("\n").trim();
    } else {
      meta[key] = value.trim();
    }
  }

  return { meta, prompt: body.trim() };
}

function extractChiefPrompt(claudeMd) {
  const start = claudeMd.indexOf("## Orchestration instructions (chief)");
  if (start === -1) throw new Error("CLAUDE.md: chief section heading not found");
  const rest = claudeMd.slice(start).split(/\r?\n/).slice(1).join("\n");
  const end = rest.indexOf("\n## ");
  return (end === -1 ? rest : rest.slice(0, end)).trim();
}

/** One node in the MySkillOS graph. Field order mirrors the platform's export. */
function node({ id, name, role, agentType, parentAgentId, x, y, description, systemPrompt, ...rest }) {
  return {
    id,
    name,
    role: role ?? "",
    agentType,
    parentAgentId: parentAgentId ?? null,
    positionX: x,
    positionY: y,
    systemPrompt: systemPrompt ?? "",
    agentScope: [],
    description: description ?? "",
    model: rest.model ?? "inherit",
    effort: rest.effort ?? "",
    tools: rest.tools ?? "",
    disallowedTools: "",
    permissionMode: rest.permissionMode ?? "",
    memory: rest.memory ?? "",
    maxTurns: "",
    background: false,
    isolation: false,
    color: rest.color ?? "",
    scope: "project",
  };
}

async function build() {
  const claudeMd = await readFile(path.join(root, "CLAUDE.md"), "utf8");

  const agents = [];
  for (const name of CHAIN) {
    const file = path.join(root, ".claude", "agents", `${name}.md`);
    const { meta, prompt } = parseAgentFile(await readFile(file, "utf8"), `${name}.md`);

    if (meta.name !== name) {
      throw new Error(`${name}.md: frontmatter name "${meta.name}" does not match the filename`);
    }
    if (!meta.description) {
      throw new Error(`${name}.md: description is empty - MySkillOS cannot auto-select this agent`);
    }
    agents.push({ name, meta, prompt });
  }

  const chiefDescription =
    "Chief orchestrator of the multimodal research pipeline. Delegates to five " +
    "specialised sub-agents in a fixed sequence (planner -> vision -> research -> " +
    "writer -> reviewer), skips the vision agent when no image is supplied, carries " +
    "state between agents, and enforces the human approval gate: a draft the reviewer " +
    "rejects is never rewritten without explicit human authorisation, and revisions " +
    "are capped at two rounds. Use proactively for any research-to-report request.";

  const nodes = [
    node({
      id: IDS.chief,
      name: "chief-orchestrator",
      role: "Chief / Orchestrator",
      agentType: "master",
      parentAgentId: null,
      x: 340,
      y: 60,
      description: chiefDescription,
      systemPrompt: extractChiefPrompt(claudeMd),
      // The chief is the only node that may delegate, so it is the only one
      // holding the Agent tool.
      model: "sonnet",
      effort: "high",
      tools: "Agent, Read, Write, Bash",
      memory: "project",
      color: "",
    }),
    node({
      id: IDS.pipeline,
      name: "research-pipeline",
      role: "",
      agentType: "sequential",
      parentAgentId: null,
      x: 330,
      y: 300,
      description:
        "Sequential workflow: each agent's output is the next one's input, in the " +
        "same order as AGENT_CHAIN in src/orchestrator.js.",
      model: "inherit",
    }),
  ];

  agents.forEach(({ name, meta, prompt }, index) => {
    nodes.push(
      node({
        id: IDS[name],
        name,
        role: ROLES[name],
        agentType: "sub",
        parentAgentId: IDS.pipeline,
        x: 16,
        y: 48 + index * 94,
        description: meta.description,
        systemPrompt: prompt,
        model: meta.model ?? "inherit",
        effort: meta.effort ?? "",
        tools: meta.tools ?? "",
        color: meta.color ?? "",
      })
    );
  });

  const skill = {
    version: 1,
    skill: "multimodal-research-orchestrator",
    llmTarget: "claude",
    deploymentTarget: "subagent",
    agents: nodes,
    connections: [
      {
        // The chief hands the whole request to the sequential pipeline.
        id: CONNECTION_IDS.chiefToPipeline,
        fromAgentId: IDS.chief,
        toAgentId: IDS.pipeline,
        connectionType: "handoff",
      },
      {
        // The reviewer's verdict goes back up to the chief, which is where the
        // human approval gate lives.
        id: CONNECTION_IDS.reviewerToChief,
        fromAgentId: IDS.reviewer,
        toAgentId: IDS.chief,
        connectionType: "report-to",
      },
    ],
  };

  const cli = {};
  for (const { name, meta, prompt } of agents) {
    cli[name] = { description: meta.description, prompt };
  }

  return {
    ".myskillos/skill.json": JSON.stringify(skill, null, 2) + "\n",
    "claude-agents-cli.json": JSON.stringify(cli, null, 2) + "\n",
  };
}

const files = await build();
const check = process.argv.includes("--check");
let stale = 0;

for (const [rel, content] of Object.entries(files)) {
  const target = path.join(root, rel);
  if (check) {
    const current = await readFile(target, "utf8").catch(() => null);
    if (current !== content) {
      console.error(`stale: ${rel}`);
      stale++;
    }
    continue;
  }
  await mkdir(path.dirname(target), { recursive: true });
  await writeFile(target, content);
  console.log(`wrote ${rel}`);
}

if (check) {
  if (stale > 0) {
    console.error(`\n${stale} file(s) out of date - run: node scripts/build-myskillos.js`);
    process.exit(1);
  }
  console.log("MySkillOS artefacts are up to date.");
}
