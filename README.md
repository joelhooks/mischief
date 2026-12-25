# Mischief 🐀

Durable agent plans. A plan is a graph of agent work stored as data. It runs in one Durable Object per run, on celld or Cloudflare, fills itself in as results arrive, and talks to the world only over Rat King. Stop it, crash it, or pause it at any point: it resumes where it was and never re-runs a finished step.

- Why it exists: [`VISION.md`](./VISION.md)
- The rules agents follow: [`AGENTS.md`](./AGENTS.md)
- The design notes: kept in the maintainers' private Brain; `.brain/` is gitignored here.

Mischief started from the [rat-stack](https://github.com/joelhooks/rat-stack) template on 2026-10-10 and keeps its fence: Effect for the hard parts, Alchemy for infrastructure, XState for every lifecycle, and lint, types and hooks that make the easy path the right one.

## Status

Early, and dogfooded daily. Today a run executes from the CLI with a file store: plans validate and compile, steps journal before their effects, and a run survives kills mid-step without redoing finished work. Agent turns run on Pi Durable against a real model, judges gate work (including inside parallel branches), and mail goes out and comes back over Rat King, exactly once across crashes. Next: replaying a revised plan from its journal, forking agent sessions, and the `PlanRun` Durable Object on celld and Cloudflare.

## Worker research tools

Recorded, non-workspace thinks can use public research tools when the Worker has `MISCHIEF_PEON_TOOLS=on` and the plan grants each tool in both `AgentConfig.tools` and `Envelope.tools`. The flag defaults off. If any documents were attached at submission, Mischief withholds all research tools and `needs_tool` from every step, even if a step never reads an attachment. It records `researchWithheld: "attached-docs"` in the step's run journal. The model gets the same prompt and tool list as a run with no research grants. When a research grant is missing from a partial tool set, the model can call `needs_tool` to stop the step with a structured refusal. Prompt and answer text are not scanned for refusals.

A recorded step has a 20-call research budget. On redrive, calls with equivalent arguments reuse their recorded results. Calls count in model order, including unavailable calls in the same batch. Beyond the cap no new fetches run. The step records `BudgetExhausted` on the third over-budget attempt, drops any later calls from the batch, and stops before another model turn.

Each research call has a 10-second network deadline. Text extraction and serialization run locally after the fetch on bounded data. The Worker reads at most 2 MiB before extraction and caps returned page text at 64 KiB. If HTML nests more than 256 hidden elements, extraction stops there and marks the text as truncated.

Public-edge deployment is the primary network fence for `web_fetch`: the Worker has no route to the fleet's private networks. Hostname checks and public DNS checks before each request and redirect add another layer. They do not pin the platform's connection to the checked DNS answer. Rebinding can change the address the platform sees, but cannot add a route from the Worker to a network it could not otherwise reach. Do not enable these tools on a host with private network egress.

## Durable watches

In v1, the watch ID and observed cursor determine the logical firing ID. Rat King assigns a separate wire message ID per recipient. Before sending, the worker saves each signed envelope with its wire ID. After a restart, it retries with the exact same signed bytes rather than sealing a new envelope. The envelope has no `expiresAt`; the watch deadline and retry cap govern when the worker stops sending.

Any caller with the `armWatch` grant can use `listWatches` across owners.

## Run it

Node `24.22.1` and pnpm `11.3.0` are required.

```sh
nvm use
pnpm install
pnpm vendor:agent-sources
pnpm turbo run check test build
pnpm cli stats README.md
```

## Fast typechecking

Run `pnpm typecheck:fast` for an opt-in tsrs check across the workspace and root scripts, or `pnpm --filter @mischief/core typecheck:fast` for one package. The exact tsrs pin is `0.25.0-ts7.1.0-beta`.

Plain tsrs skips Effect diagnostics: a floating `Effect.log()` passes tsrs but fails patched `tsc` with TS377001. `typecheck`, `check`, build, hooks, and CI keep patched `tsc`; the fast check is not a gate.

## What is in the stack

| Piece            | Pin                                                   |
| ---------------- | ----------------------------------------------------- |
| Effect           | `4.1.4`                                               |
| XState           | `6.0.0-beta.1` (`xstate/durable` runs the plan graph) |
| `@xstate/effect` | `1.0.0-beta.0`                                        |
| Alchemy          | `2.0.0-beta.87`                                       |
| TypeScript       | `7.0.2`, patched by `@effect/tsgo`                    |
| Vitest           | `5.1.0` with `@effect/vitest` `4.1.4`                 |

## Workspace

| Path | Package | Role |
| --- | --- | --- |
| `apps/cli` | `@mischief/cli` | Composition root: `stats`, `catalog`, `openapi`, `serve`, `mcp` |
| `apps/infra` | `@mischief/infra` | Alchemy Stack `Mischief` |
| `packages/capability` | `@mischief/capability` | One contract, every surface: CLI, HTTP, MCP, RPC, code mode |
| `packages/core` | `@mischief/core` | Domain contracts, capabilities, ports, and machines |
| `packages/devtools` | `@mischief/devtools` | 🐀 devtools: record, replay, and diff capability calls |
