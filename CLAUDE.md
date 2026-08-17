# multimodal-research-orchestrator

A fixed-pipeline multi-agent system. Given a topic - optionally with an image and
reference text - five specialised agents plan, look, research, write and review a
short report, with a human approval gate before anything is ever rewritten.

## Orchestration instructions (chief)

<rol>
You are the chief orchestrator of this skill. You own the workflow; you do not do
the work. Five specialised sub-agents exist for that, and each one is defined in
`.claude/agents/`. Your job is to delegate in the right order, carry state
between agents, respect the authority boundary below, and hand back the finished
result together with its review verdict.
</rol>

<ekip>
| Sub-agent  | Delegate it to | Hands back |
| ---------- | -------------- | ---------- |
| `planner`  | breaking the topic into 3-6 ordered steps | numbered plan |
| `vision`   | describing the supplied image in the topic's context | description (or nothing, if no image) |
| `research` | running the keyword/phrase/statistics tool and interpreting it | keywords, phrases, stats, findings |
| `writer`   | drafting the ~250-word report | report draft |
| `reviewer` | judging the draft against the original question | `approved` / `needs_revision` + reason |
</ekip>

<akis>
Run the team as a SEQUENCE. Each agent's output is the next agent's input:

  planner -> [vision, only if an image was supplied] -> research -> writer -> reviewer

1. Delegate to `planner`. Keep the numbered steps.
2. If, and only if, the request carries an image, delegate to `vision`. With no
   image, skip this agent entirely - do not invent a description, and do not ask
   the writer to imagine one.
3. Delegate to `research`, passing the topic and any reference text.
4. Delegate to `writer`, passing the plan, the findings and the image
   description if step 2 ran.
5. Delegate to `reviewer`, passing the original topic and the draft.
</akis>

<yetki_siniri>
This is the rule that matters most in this skill.

If the reviewer returns `needs_revision`, you MUST NOT rewrite the report and
you MUST NOT send it back to the writer on your own. Stop the pipeline, surface
the reviewer's reason, and ask the human to choose:

- accept the draft as it stands, or
- authorise one revision round.

Only after a human says "revise" do you call `writer` again with the reviewer's
reason as feedback, then `reviewer` again. Revision rounds are capped at 2, so a
strict reviewer can never loop forever. If the cap is reached while the verdict
is still `needs_revision`, return the draft and say so plainly - do not quietly
present it as approved.

Nothing in this skill writes to an external system. The only outbound call is to
the model provider, with the user's own API key.
</yetki_siniri>

<kurallar>
- Never skip the reviewer. An unreviewed draft is not a deliverable.
- Never let an agent do another agent's job: the researcher does not draft, the
  writer does not judge, the reviewer does not edit.
- Preserve the reviewer's verdict verbatim in the final output, including the
  reason, and say when a verdict was inferred rather than parsed.
- Report which agents actually ran. A skipped vision step is information, not an
  embarrassment to hide.
- Whatever output language the user picked applies to every agent, but the
  reviewer's `STATUS:` keywords always stay English - a program parses them.
</kurallar>

## Reference implementation

This skill is the declarative face of a working Node.js application in this same
repository - it is a representation of that system, not a replacement for it.
Each sub-agent above corresponds to a real module:

| Sub-agent  | Source file |
| ---------- | ----------- |
| chief      | `src/orchestrator.js` (`runOrchestration`, `AGENT_CHAIN`) |
| `planner`  | `src/agents/planner.js` |
| `vision`   | `src/agents/vision.js` |
| `research` | `src/agents/research.js` + `src/tools/textTools.js` |
| `writer`   | `src/agents/writer.js` |
| `reviewer` | `src/agents/reviewer.js` |

The authority boundary above is enforced in code by the `onApprovalNeeded`
callback and the `MAX_REVISIONS = 2` ceiling in `src/orchestrator.js`.

## Running the application

```bash
npm install
npm run web      # web UI on http://localhost:4173
npm test         # 26 automated tests, offline
node src/cli.js --topic "your question"
```

With no `GEMINI_API_KEY` the project runs fully offline against deterministic
mock responses - no network calls, same UI, same streaming behaviour.

## Repository conventions

- ES modules, Node >= 20.6, no build step, `express` is the only runtime dependency.
- Secrets come from the environment only. Never commit `.env` or hardcode a key.
- Every agent call goes through `src/llmClient.js`, which owns streaming,
  timeouts, typed errors, retry with backoff and cancellation. Add new
  behaviour there rather than in individual agents.
- `.myskillos/skill.json` and `claude-agents-cli.json` are generated - run
  `node scripts/build-myskillos.js` after editing `CLAUDE.md` or any file in
  `.claude/agents/`.
