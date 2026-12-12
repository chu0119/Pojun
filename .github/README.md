**English** · [中文](../README.md)

> This is the English, Japanese and Korean build of Pojun. It follows the upstream project
> [chu0119/Pojun](https://github.com/chu0119/Pojun); this page is translated from the upstream README at v0.4.133.
> The documents it links under `docs/` are in Chinese.

<div align="center">

<img src="../screenshots/pojun-logo.png" width="96" alt="Pojun"/>

# Pojun

**AI-driven autonomous penetration testing platform · from a one-sentence goal to a deliverable vulnerability report**

> Pojun (破军), the seventh star of the Big Dipper, rules decisive action and sudden change.<br/>
> Finds the breach in your defenses, and proves it to you.

[![Release](https://img.shields.io/github/v/release/shidevil/Pojun-i18n?label=release&color=red)](https://github.com/shidevil/Pojun-i18n/releases)
[![CI](https://github.com/shidevil/Pojun-i18n/actions/workflows/i18n-ci.yml/badge.svg)](https://github.com/shidevil/Pojun-i18n/actions/workflows/i18n-ci.yml)
[![License](https://img.shields.io/badge/license-AGPL--3.0-blue)](../LICENSE)
![Go](https://img.shields.io/badge/Go-1.24+-00ADD8?logo=go&logoColor=white)
![Platform](https://img.shields.io/badge/platform-Linux%20%7C%20macOS%20%7C%20Docker-lightgrey)
![Docker](https://img.shields.io/badge/Docker-ghcr.io-2496ED?logo=docker&logoColor=white)

**Go monolithic backend** · **Next.js embedded frontend** · **PostgreSQL** · **autonomous multi-agent execution** · **full evidence trail**

📦 [One-command install](#quick-start) · 🧠 [Single-skill edition: pojun-skill](https://github.com/chu0119/pojun-skill) — the single-skill version of this platform's methodology, install-and-use with any AI agent

</div>

---

## Quick start

> Requires **PostgreSQL** (the install script / Compose handles this automatically); exploration requires an **LLM**
> configured in the UI (Anthropic / OpenAI / any compatible gateway, multi-channel round-robin). For detailed install
> methods, OS choice, public deployment, and upgrades → [Installation in detail](#installation-in-detail).

**Linux (Debian / Ubuntu / RHEL / Kali, etc. — run as root, fully automated interactive install):**

```bash
curl -fsSL https://github.com/shidevil/Pojun-i18n/releases/latest/download/install.sh | sudo bash
```

**macOS 13+ (Apple Silicon / Intel, one command, no sudo needed):**

```bash
curl -fsSL https://github.com/shidevil/Pojun-i18n/releases/latest/download/install.sh | bash
```

Does automatically: Homebrew detection (installs it if missing) → PostgreSQL 16 install and service setup → download
and verify the darwin package → generate config.json → register a launchd user-level service (auto-start at boot +
auto-restart on crash) → health check. Penetration-testing tools, LibreOffice, and the like are installed on demand
via `brew install` (missing tools are shown as-is on the "Host environment" page); see [Installation in detail](#installation-in-detail) for more.

**Windows / existing Docker (the whole toolchain is in the image, zero install on the host):**

```bash
git clone --depth 1 https://github.com/shidevil/Pojun-i18n.git pojun && cd pojun
cp .env.example .env    # on Windows use copy; change at least POSTGRES_PASSWORD
# Windows (Docker Desktop, WSL2 backend):
docker compose -f docker-compose.yml -f docker-compose.windows.yml up -d
# macOS (Docker Desktop / OrbStack):
docker compose -f docker-compose.yml -f docker-compose.macos.yml up -d
# Linux / other:
docker compose up -d
# → http://127.0.0.1:8787
```

> **Remote host (VPS / cloud server)**: by default the console only binds to `127.0.0.1`. After installing, opening
> it directly on the remote host gives "connection refused." First set up a tunnel with
> `ssh -L 8787:127.0.0.1:8787 <user>@<host>`, then visit `http://127.0.0.1:8787`; or set `--listen=0.0.0.0:8787`
> explicitly at install time (this triggers a warning and you must configure the firewall yourself; for public
> internet exposure, prefer an HTTPS reverse proxy — see "Listen address and exposure").

**After installing (up and running in 3 minutes):**

1. Open `http://127.0.0.1:8787` in your browser → set the initial admin password (≥8 characters)
   (local-only by default; cross-machine access needs to be explicitly opened up or proxied — see "Listen address and exposure")
2. On the "LLM configuration" page, set up model channels (≥2 channels + round-robin enabled is the recommended production setup); Anthropic/OpenAI/
   DeepSeek, and other OpenAI-compatible endpoints: just fill in base_url + key + model (for example, DeepSeek:
   `https://api.deepseek.com` + `deepseek-chat`/`deepseek-reasoner`)
3. On the "Host environment" page, install tools as needed (the Docker image already bundles the common toolchain; the page's own health check is authoritative on what's actually available)
4. Create a new task and give it a one-sentence goal

---

## Contents

| | |
|---|---|
| **🚀 Deployment** | [Quick start](#quick-start) · [Installation in detail](#installation-in-detail) · [Configuration reference](#configuration-reference) |
| **🧭 Read first** | [Why Pojun](#why-pojun) · [Pojun in 60 seconds](#pojun-in-60-seconds) · [UI tour](#ui-tour) |
| **🧠 Capabilities** | [Core capabilities at a glance](#core-capabilities-at-a-glance) · [Signature capabilities in depth](#signature-capabilities-in-depth) · [Capabilities in depth](#capabilities-in-depth) · [System architecture](#system-architecture) |
| **📱 Specialized** | [WeChat Mini Programs](#13-wechat-mini-program-testing-the-package-is-the-entry-point-the-backend-is-the-real-target) · [APK/mobile](#14-mobile-and-binaries-the-apk-is-just-one-entry-point) · [Source/JS/contracts](#15-source-front-end-and-api-contracts-digging-out-the-invisible-endpoints) · [Egress infrastructure](#17-egress-infrastructure-proxy-pools-clash-ssh-jump-hosts-c2) |
| **⚖️ Differences** | [Key design trade-offs](#key-design-trade-offs-and-invariants) · [How Pojun differs from similar projects](#how-pojun-differs-from-similar-projects) · [When to use it, and when not](#when-to-use-it-and-when-not) |
| **🧰 Assets** | [Built-in inventory](#built-in-inventory-skills--mcp--tools) · [Engagement discipline](#engagement-discipline-and-safety-boundaries) |
| **👥 Participate** | [Development and contributing](#development-and-contributing) · [Documentation index](#documentation-index) · [Attribution](#attribution) · [License and disclaimer](#license-and-disclaimer) |

---

## Why Pojun

Autonomous penetration-testing agents are easily misunderstood as "having an LLM call a scanner over and over."
Anyone who has actually run a real authorized project knows the hard part isn't launching the scan — it's the four
problems below:

1. **Does it know when it's actually done?** Most agents treat "the model says it's done" as done, and the report
   ends up full of "suspected" and "possibly present," leaving the client unable to sign off.
2. **Can it produce evidence?** A scanner hit, a version match, or a model's inference can all generate a finding,
   but none of them can produce a mechanically reproducible request/response, command output, or proof of impact.
3. **Can it stay disciplined over a long task?** When the context grows too long, it loses the goal, repeats
   mistakes, and forgets scope; when the context is too short, it can't pick the attack chain back up.
4. **Can its boundaries be trusted?** It says "only test the authorized scope," but Bash, MCP, the browser, and
   proxies each go their own way, and the platform has no real idea what the actual egress and the actual requests are.

Pojun's design goal isn't "get the AI to fire off a few more tools" — it's to break down how a disciplined
penetration-testing engineer works into executable mechanisms: **goals must be verifiable, findings must be
provable, attack chains must be able to chain forward, scope must be enforced down to code, long tasks must stay
under control, and cost must be accountable.**

### How it fundamentally differs from "AI + a scanner"

| | Common approach | Pojun |
|---|---|---|
| Task completion | Model self-assessment / stops when the round budget runs out | Goal + acceptance criteria + `goal_met` gate; if not met, forced to record as "incomplete" |
| Vulnerability confirmation | Scanner output goes straight into the database | Evidence tiering + mechanical verification + adversarial self-check; critical/high must be reproducible |
| Report | A finding list pasted together into Markdown | Formal Word-document deliverable: goal attainment, traffic evidence, retest log, remediation roadmap |
| Long tasks | Forgets once context runs out | Three-tier Index / Summary / Raw context + compaction + a value watchdog |
| Scope control | Writing "don't overstep" into the prompt | Task scope + write-back guard + Program Profile native HTTP hard constraints |
| Egress | No idea where traffic actually exits from | A read-only egress receipt recorded at task build time: role, capture, proxy pool, UA |
| Quality regression | Relies on manual re-runs | 20 built-in evaluation scenarios + a deterministic finding regression library |
| Attack surface | Mostly web scanning | Mini programs / APK / source code / JS / LLM / cloud / AD / middleware / wireless / contracts |
| Cost | Burns a single channel until it's rate-limited | Multi-channel round-robin + circuit breaking + role-based routing + budget gate + learned tool routing |

> Pojun doesn't aim for "one click to fully compromise every target." What it aims for is: **within the authorized
> scope, dig deep on vulnerabilities that can be proven, downgrade conclusions that can't be, and honestly mark
> unfinished tasks as unfinished.**

Single-machine measured baseline (real authorized-project data, Kali deployment): 12 tasks, 56,000+ tool calls,
**295 confirmed vulnerabilities** (28 critical / 140 high), 2,752 asset nodes, fully unattended.

### Six things that are hard to replicate all at once

1. **Full WeChat Mini Program chain**: not "handing you an unpacking script" but wxapkg secure unpacking + quality
   gating + `miniapp_audit` + A/B broken access control + cloud development/payment/open capabilities + evidence/report.
2. **Mobile/source code/JS/contracts**: APK reverse engineering, sourcemap recovery, OpenAPI contract enumeration —
   all of it ultimately feeds back into the platform's native HTTP and evidence chain.
3. **Multiple attack surfaces**: AI/LLM, cloud/K8s, Windows AD, 15 protocol libraries including MQTT/AMQP/Kafka,
   wireless/hardware, smart contracts — not just web scanning.
4. **Egress infrastructure**: proxy pools + Clash/mihomo + SSH jump hosts + 3 C2 modes + a per-task egress receipt.
5. **A composable platform**: 24 skills / 10 MCPs / 92 tools / 5 playbooks / custom tools and agents, all configured
   in the UI, effective from the next assembly.
6. **Closed quality loop**: goal gate + evidence tiering + deterministic regression + 20 evaluation scenarios +
   OTel/command/log auditing.

---

## Pojun in 60 seconds

| Stage | What Pojun does |
|---|---|
| **Input** | A one-sentence goal + authorized scope (domains/IPs/corporate entity); optional SRC Program Profile (platform, scope, excluded, RPS, time window, concurrency, dry-run) |
| **Specialized surfaces** | Mini programs (wxapkg) / APK / source code / JS / AI-LLM / cloud-K8s / AD / middleware protocols / wireless / contracts, each loading its own skill and toolchain instead of being forced through the web workflow |
| **Decomposition** | The goals agent produces "final, verifiable goals + criteria," and is forbidden from writing process steps like "reconnaissance/scanning/verifying a vulnerability" as if they were final goals |
| **Orchestration** | The planner reads the dual-graph state and dispatches 0–4 intents anchored to assets to the frontier; a worker claims one via CAS and works on exactly one at a time |
| **Execution** | Native `http_request` / `session_login` / background jobs / task-level scripts / Bash / MCP; HTTP(S) by default goes through MITM with a record kept per request |
| **Write-back** | fact / asset / finding / hint are written back to the exploration graph and the asset graph; evidence is bound to 4 traffic types: baseline / proof / verification / supporting |
| **Follow-on** | once high/critical is confirmed, successor intents are auto-dispatched by vulnerability category: injection → exfiltration → login → lateral movement; upload → landing → capability boundary; unauthorized access → broken-access-control comparison → impact assessment |
| **Wrap-up** | Only lands as `done` once every goal is `met`; otherwise it times out (incomplete), consistently flagged in the list, detail view, and report |
| **Delivery** | Word / Markdown / one docx per vulnerability; the report includes goal attainment, evidence, retest entry points, and remediation recommendations |
| **Review** | The full activity chain is replayable; an evaluation harness scores it; the finding regression library can manually replay proof traffic |

---

## UI tour

> All screenshots below come from **purely synthetic demo data** generated with `NEXT_PUBLIC_MOCK=1`: domains
> consistently use RFC reserved domains (`*.acme.example` / `*.acme-lab.test`), IPs use TEST-NET / private address
> ranges, and companies, people, accounts, passwords, vulnerabilities, and traffic are all fictional. The screenshots
> are for showing the UI and information structure only; they do not represent any real target or real project data.

**Global overview**

| Overview: global status of tasks / findings / assets / traffic / tokens | Task list: status, goal progress, and vulnerability distribution visible in a single screen |
| :---: | :---: |
| ![Overview](../screenshots/pojun-dashboard.png) | ![Task list](../screenshots/pojun-tasks.png) |

**Task execution and human-in-the-loop**

| Task detail: multi-agent session, the planner's situational assessment visible in real time | Chat workspace: cross-agent conversation, referencing vulnerabilities/assets, tool-trigger replay |
| :---: | :---: |
| ![Task detail](../screenshots/pojun-task-detail.png) | ![Chat workspace](../screenshots/pojun-chat.png) |

**Task governance: goals, constraints, scope, egress**

| Task overview: description, egress receipt, Program Profile, goals and coverage | Goals and operational constraints: per-item acceptance criteria + allow/deny boundaries |
| :---: | :---: |
| ![Task overview](../screenshots/pojun-task-overview.png) | ![Goals and constraints](../screenshots/pojun-task-goals.png) |

| SRC / bug-bounty Program Profile: scope, excluded, RPS, time window, concurrency, dry-run | Vulnerability details: summary, reproduction command, evidence PoC, status card |
| :---: | :---: |
| ![Program Profile](../screenshots/pojun-program-profile.png) | ![Vulnerability details](../screenshots/pojun-finding-detail.png) |

**Findings, evidence, and regression**

| Cross-task findings: severity stats, task attribution, retest/drill-down entry points | Deterministic regression: generates replayable assertions from a finding's proof traffic |
| :---: | :---: |
| ![Findings](../screenshots/pojun-findings.png) | ![Deterministic regression](../screenshots/pojun-regression.png) |

| Asset coverage map: 6 types of asset node + tested/untested + coverage gaps | Global traffic: every HTTP(S) exchange recorded per request |
| :---: | :---: |
| ![Asset coverage map](../screenshots/pojun-assets-graph.png) | ![Traffic](../screenshots/pojun-traffic.png) |

**Platform configuration and quality operations**

| Vulnerability intel: NVD / KEV / GHSA / PoC timeline and sync watermark | Skills library: 32 methodology skills (including mini programs / APK / cloud / AD / middleware / gray-and-black-market fraud) |
| :---: | :---: |
| ![Vulnerability intel](../screenshots/pojun-vulnintel.png) | ![Skills library](../screenshots/pojun-skills.png) |

| MCP: presets, per-agent authorization, startup health check and latency | Agent: configure model, skill, MCP, and tool visibility per role |
| :---: | :---: |
| ![MCP](../screenshots/pojun-mcp.png) | ![Agent](../screenshots/pojun-agents.png) |

| LLM: multi-channel round-robin, circuit breaking, failover | Host environment: health check across 92 tools/protocol libraries + install on demand |
| :---: | :---: |
| ![LLM](../screenshots/pojun-llm.png) | ![Host environment](../screenshots/pojun-hostenv.png) |

---

## Core capabilities at a glance

| # | Capability | One line |
|---|---|---|
| 1 | Autonomous multi-agent progression | The planner dispatches intents, workers execute, mainagent takes over the conversation; graph changes drive the closed loop |
| 2 | Goal gate | Every goal carries verifiable criteria; it can't wrap up until all are met |
| 3 | Dual-graph architecture | A global asset graph × a per-task exploration graph, stitched together with anchors, with traceable lineage |
| 4 | Evidence tiering and deterministic regression | L1–L4 evidence, 4 traffic-binding types, a replayable finding regression spec |
| 5 | Native execution surface | Native HTTP, session reuse, background jobs, task-level scripts, PoC skeletons |
| 6 | Context economy | Index ≤3KB / Summary ≤12KB / Raw on demand; discipline fields are never collapsed |
| 7 | Cost and model governance | Multi-channel round-robin, circuit breaking, role-based routing, budget gate, visible quota/window, learned tool routing, optional tool pruning |
| 8 | Scope and egress | Program Profile native HTTP hard constraints + per-task egress receipt + untrusted-output isolation |
| 9 | Vulnerability intel operations | NVD/KEV/GHSA/PoC timeline, a 30-minute fast lane for high-severity items, asset-fingerprint reverse lookup |
| 10 | Red team and post-exploitation | Callback listener, native C2 (implant registration approval) + Payload Lab, a 6-stage methodology, 92 tools/protocol libraries |
| 11 | Quality engineering | 20 evaluation scenarios, A/B comparison, MCP health, OpenTelemetry, activity replay |
| 12 | Delivery | Word / Markdown / one docx per vulnerability; full presentation of goal attainment and the evidence chain |
| 13 | WeChat Mini Programs | wxapkg secure unpacking, quality gating, API/secret/cloud-environment auditing, A/B broken access control, cloud development and open capabilities |
| 14 | Multiple attack surfaces | APK/mobile, source code/JS/API contracts, AI/LLM applications, cloud/K8s, AD, middleware protocols, wireless/hardware, smart contracts |
| 15 | Egress infrastructure | Proxy pools, Clash/mihomo subscriptions, SSH jump hosts, 3 C2 modes, egress receipts and scope hard constraints |
| 16 | Scheduling and resilience | Auto pause/resume across peak/off-peak pricing windows, auto-recovery from network/power outages and restarts, in-place restart for timed-out tasks (zero context loss) |

---

## Capabilities in depth

### 1. Multi-agent autonomous execution: event-driven, not "one giant prompt running start to finish"

```mermaid
sequenceDiagram
  autonumber
  participant EV as Graph change (800ms debounce)
  participant P as planner (new session each round)
  participant FR as frontier intent queue
  participant W as worker ×N
  participant T as tool/target
  EV-->>P: Wake up (edge/heartbeat)
  P->>FR: add_intent dispatches 0..4 intents (anchored to assets)
  W->>FR: CAS claims an intent
  W->>T: Real tool execution (HTTP goes through MITM by default)
  T-->>W: Output + evidence
  W->>EV: Write back fact/asset/finding + per-step activity
  EV-->>P: Graph change -> next round (closed loop)
```

- **planner is the sole intent generator.** It holds a single todolist shared across wake-ups; a serial exploitation chain (injection point -> credential -> lateral movement) is recorded only once and dispatched step by step according to dependencies, without duplication or reordering.
- **worker stops as soon as it finishes one intent.** Once the result is written back to both graphs, it automatically wakes planner; worker holds no cross-intent memory, which avoids polluting long context and lets failures be reviewed independently.
- **mainagent takes over the conversation, backfilling reports, and ad hoc tasks triggered by tools.** A human can correct course in the conversation at any time, reference a vulnerability/asset, or inject a hint or high-priority intent.
- **Human in the loop**: pausing/cancelling intents, manual approval, real-time course correction with `steer_work`, terminating a runaway chain with `kill_work`; every step's activity is visible inline in the UI.
- **Self-convergence**: idle nudge after 3 rounds + prevent after 5 rounds + cancellation reasons persisted to the database; planning-round timeouts, decomposition wall-clock limits, and transient failures are automatically retried; even a free rate-limited channel can run a task to completion reliably.
- **One-click autonomous execution (autopilot)**: can be toggled on the task page; when resuming, you can choose to continue from the current graph instead of resetting completed goals.

### 2. Goal gate: the completion verdict cannot be bypassed

The most common problem with autonomous agents is "declaring done partway through." Pojun takes the completion verdict out of the model's hands:

- `set_goals` supports attaching `criteria` (verifiable acceptance criteria) to each goal. The goal-decomposition prompt forces criteria to be produced, for example:
  - "The unauthorized endpoint returns 200 anonymously and the response contains business fields"
  - "The broken access control comparison consistently reads an unauthorized object, containing 3 or more sensitive fields"
  - "After uploading a file, its content can be retrieved over HTTP, proving it landed on disk rather than just returning success"
- **`goal_met` gate**: while any goal is not yet `met`, the overall wrap-up is rejected outright, with the IDs of unmet goals attached.
- **Honest final state**: only when every goal is achieved does the task land in `done`. If any goal is unmet, the final state is always `timeout` (incomplete) whether due to a timeout, automatic idling, coverage-based wrap-up, or budget exhaustion; the list, detail, and report views all honestly show `x/y goals`.
- **Goal management**: the UI can add/edit/delete goals; adding and editing notify planner and revive the task, deleting only notifies planner; the report adds a "Goal achievement status" section that lists each goal's achieved/unmet status and its criteria.

> The point of this gate isn't to be "stricter" -- it's to make automated results verifiable: the client can clearly see which goals were proven and which weren't.

### 3. Dual-graph architecture: asset source of truth x exploration lineage

The entire state of a penetration test is split into two independent graphs, stitched together by anchors:

- **Asset graph** (shared globally): a source of truth for six node types -- `root_domain / subdomain / ip / service / app / endpoint` -- reused across tasks; company attribution and the authorization boundary (task_scope) are attached here.
- **Exploration graph** (one per task): a progression chain of `goal -> intent -> fact / finding`, where five edge types (spawns / derived_from / yields / proves / covers) form a lineage -- "which lead did this finding come from" is traceable end to end.

```mermaid
flowchart LR
  subgraph EG["Exploration graph (per task - progression chain)"]
    direction TB
    G["goal"] -->|spawns| I1["intent A"]
    I1 -->|yields| F["fact"]
    F -->|derived_from| I2["intent B"]
    I2 -->|yields| FD["finding: vulnerability"]
  end
  subgraph AG["Asset graph (global - source of truth)"]
    direction TB
    RD["root_domain"] --> SD["subdomain"] --> SV["service"] --> EP["endpoint"]
  end
  I1 -.->|anchor| SD
  FD -.->|anchor| EP
```

**Why keep them separate?** Assets are objective facts reused across tasks; exploration is the reasoning path of the current task. Mixing the two into one graph produces two kinds of problems: "stale conclusions from another task pollute the current reasoning" and "the same asset gets registered as multiple duplicate nodes." Once separated, assets are append-only and never modified, exploration is isolated per task, and anchors handle the stitching.

### 4. Evidence chain: from "a vulnerability exists" to "impact is verifiable"

Pojun breaks a finding's credibility into checkable tiers, rather than a severity the model self-reports:

| Tier | Meaning | Typical evidence |
|---|---|---|
| **L1** | Lead/fingerprint | Version number, error message, directory exists, exposed configuration |
| **L2** | Behavioral anomaly | Response differences, status code changes, reflection/echo, broken access control comparison |
| **L3** | Exploitability | Injection echo, command execution output, file read, successful login |
| **L4** | Business impact | Reading unauthorized data, obtaining credentials, lateral movement, funds/order impact |

- critical/high severity must reach L3+, otherwise it can only be treated as a lead/low-confidence item and does not go into the delivered report.
- **Four categories of traffic evidence**: baseline (normal comparison) / proof (the proving request) / verification (second confirmation) / supporting (auxiliary); findings are bound to traffic snapshots, and snapshots are versioned by sha256.
- **Adversarial self-check**: reproduce with a different identity, a different parameter order, a different client; "only report once confirmed."
- **Evidence attachments**: screenshots plus Word/Excel/PPT/PDF samples automatically converted to images and archived; isolated per task, attributable to a vulnerability.
- **Deterministic regression**: when a finding is saved, a regression spec is generated for the replayable proof traffic, with assertion priority `token > diff > status`; a regression check only replays already-bound traffic, state-changing methods require explicit `allow_write=true`, and nothing is scheduled or retried automatically.

```mermaid
flowchart LR
  F["finding saved"] --> S["generate regression spec"]
  S --> B["baseline traffic"]
  S --> P["proof traffic"]
  P --> A{"assertion"}
  A -->|token| T["response still contains validator token"]
  A -->|diff| D["proof still differs from baseline"]
  A -->|status| C["status code matches record (weak assertion)"]
  T --> V["pass / fail / inconclusive / not_replayable"]
  D --> V
  C --> V
```

> The value of the regression library: after a vulnerability is fixed, you don't need to rerun the whole task, nor rely on the model to "take another look." Replay the same request, and a mechanically verifiable assertion tells you whether it "still holds or not."

### 5. Execution surface: it can send a request, and keep hold of it too

| Capability | Description |
|---|---|
| `http_request` | Native HTTP executor: method/headers/body/redirects/timeout are all controllable, automatically routed through MITM for a record |
| `session_login` | Five login forms (form/JSON/Basic/Bearer/custom); the task-level cookie jar interoperates with curl |
| Session reuse | `http_request(session=same name)` automatically carries the logged-in state; comparing two identities makes checking broken access control free |
| `poc_scaffold` | Generates a runnable verification scaffold by category (sqli/ssti/lfi/ssrf/idor/jwt/upload/cmdi/race) |
| `job_start/status/output/stop` | Background jobs: long scans/brute-forcing run in the background; the process keeps running after the run ends, and results can be retrieved at any time |
| `save_script` / `run_script` | Task-level shared script directory: write once, reuse across the whole task |
| `http_probe` | Batch liveness probing, one round trip instead of curl calls one by one |
| `diff_responses` | Structured diff of two HTTP responses (three categories: broken access control/enumerable/state machine) |
| `search_vulns` / `get_poc` / `scan_with_nuclei` | Version-range determination, PoC lookup, and templated scanning, linked with asset fingerprints |

**Background jobs** are the key to long-running tasks: a traditional agent's per-round timeout would simply kill a long scan outright; Pojun decouples the job process from the run's lifecycle, so worker can go on to a different intent first and come back for the result later.

### 6. Context economy: three tiers -- Index / Summary / Raw

Long tasks usually fail not because the model isn't smart enough, but because the context gets stuffed with low-value history. Pojun slices context into three tiers:

| Tier | Budget | Content | Injected into |
|---|---|---|---|
| **Index** | ≤ 3,000 bytes | An index of goals, unfinished intents, key assets, and recent conclusions | planner / worker |
| **Summary** | ≤ 12,000 bytes | A situation summary expanded by priority, key facts/findings | planner |
| **Raw** | On demand | Full nodes, full traffic, full tool output | Read via `graph_overview(view=full)` / dedicated tools |

Key design points:

- **Discipline fields never collapse**: hints, lessons, failure directions, and operational constraints are kept even over budget, to avoid "compression squeezing out the boundaries and lessons."
- **Long-intent summary degradation**: an overlong intent degrades in a fixed order (title -> summary -> 240-character truncation), keeping Index from overflowing while still preserving a recognizable anchor.
- **worker slimming**: planning-only fields never enter worker's conversation; untested assets are sorted by cluster and sink to the bottom statically, so not every worker has to carry the whole global asset list.
- **`graph_overview`'s three views**: `index` / `summary` / `full`, defaulting to summary; details are pulled on demand instead of being injected in full every round.
- **Compression and cold graphs**: supports context compression and folding old nodes; compression targets, evidence, and constraints are never silently dropped, and a compression failure has a fallback path.

> Context can be compressed; discipline cannot. This is the biggest difference between Pojun and "simply truncating history."

### 7. Cost and model governance: turning "being able to finish" into an engineering problem

**Multi-channel LLM pool**:

- Channel-level circuit breaking, failover, and usage attribution; even a free rate-limited channel can run a task to completion.
- Models are configured per role: planner gets strong reasoning, worker gets medium reasoning, judge gets a cheap tier; supports chain priority, cooldown periods, and bound fallbacks.
- Measured on a single real project: 2,725M tokens, 93% cache hit rate -- caching isn't "saving a little," it's the precondition for a long task to be sustainable.

**Budget gate**:

- Task level: choose one or more of token / USD / minutes; reaching 80% (configurable 50-95%) injects a convergence reminder, and 100% forces wrap-up and records the final state.
- Intent level: worker has a token / minute budget per single intent; before it runs out, worker is required to write back whatever conclusions it already has, to prevent one intent from burning through the whole task.
- When wrap-up happens due to budget exhaustion, the final-round planner no longer runs, avoiding "burning another round just to wrap up."

**Tool-routing learning**:

- Usage counts and error rates for "dimension x tool" are tallied from activity + intent_reflections;
- Injection only happens once a dimension has at least 2 tools and a cumulative 8 uses;
- Low-error-rate tools and high-error-rate tools are presented in separate blocks, explicitly stating "this isn't a disablement, just a hint to change parameters/change entry point";
- Write-back/control-type tools are excluded from the statistics, to avoid the model mistakenly thinking it should swap out `report_finding` after a failure.

**Tool visibility (optional, off by default)**:

- When an agent has too many tool schemas, core tools can be injected up to a cap, with the rest loaded on demand via BM25 retrieval + deferred tools;
- BM25 tokenization supports Chinese single characters/bigrams as well as ASCII words; `search_tools` returns matching tools;
- **Default `POJUN_TOOL_VISIBILITY_LIMIT=0` (off)**: this is a deliberately conservative choice -- trimming the schema changes model behavior, so it must be proven not to reduce output quality before it's turned on by default.

### 8. Scope and egress: putting the "authorization boundary" into code

#### 8.1 SRC / crowdsourced-testing Program Profile (task level)

Each task can be configured with one Program Profile:

| Field | Purpose | Enforcement level |
|---|---|---|
| platform / handle | Platform and program identifier; native HTTP automatically adds `X-Bug-Bounty` | Declaration + request header |
| scope / excluded | Public scope and assets that may never be tested | Contextual hint (planner discipline, not HTTP-layer code filtering) |
| allowed_hosts / denied_hosts | Native HTTP allowlist / denylist (deny takes priority) | **Hard constraint** |
| rps | Target-level request rate (token bucket) | **Hard constraint** |
| window_start / window_end / timezone | Testing time window, supports spanning midnight (22:00-06:00) | **Hard constraint** |
| max_concurrent | Concurrent-request cap per task | **Hard constraint** |
| scanners_allowed | Permitted scanners | Context |
| dry_run | Native HTTP rejects write methods | **Hard constraint** |
| allow_race | Whether race conditions are allowed | Context |

These constraints are checked before `http_request` / `session_login` send a request, and redirects are re-checked too; regression replay goes through the same policy check.

**An honest note on boundaries**: the hard constraints above only cover the native HTTP executor. Bash / MCP / browser have no unified request entry point, and the platform cannot guarantee the actual egress of every subprocess without faking a boundary -- so Pojun does not claim "Bash is hard-limited too"; instead it labels that as "self-discipline via prompts and host policy." This is deliberate engineering honesty.

#### 8.2 Task egress receipt (issue #39)

The first time an agent is built for a task, the actually injected egress configuration is captured as a read-only snapshot:

- Egress type: recording proxy / proxy pool / global proxy / direct connection / strict egress block;
- Whether the egress is consistent across roles (worker / planner / mainagent);
- Whether traffic capture is enabled, whether the recording proxy is listening, whether the CA exists;
- Proxy pool policy and the number available;
- Faceted declaration of the platform's fixed UA, the runtime's default UA, and each tool's own built-in UA;
- How the egress is resolved for bypass execution surfaces (Bash / MCP);
- **Explicitly labeled "actual public egress IP: not observable at build time,"** rather than passing off a declaration as the actual value.

The receipt is a read-only snapshot; after a system settings change, it only refreshes the next time an agent is built for the task. It can be viewed both in the UI and via `GET /api/tasks/{id}/egress`.

#### 8.3 Untrusted tool output isolation

Target responses, web page content, and scanner output can all contain prompt injection. Pojun adds a layer at the tool's output:

- External content is wrapped with `<UNTRUSTED_TOOL_OUTPUT tool="...">`, with delimiters escaped;
- When a pattern such as "ignore previous instructions / 你现在是 (you are now) / 忽略以上 (ignore the above)" is matched, a warning is appended;
- Structured read-only tools (such as `get_finding_traffic`, `traffic_search`, `get_task_node_detail`) are exempt from the wrapping, to avoid breaking JSON parsing;
- Write-back/control-type tools don't go through the untrusted wrapping, keeping tool semantics clear.

#### 8.4 Task-level multi-role credential pool (#24)

- The same task can configure arbitrarily named roles such as `admin / user_a / user_b`, supporting five authentication methods -- **form / JSON / Basic / Bearer / Cookie** -- plus TOTP; the legacy single-account `tasks.auth_config` remains compatible.
- Passwords, tokens, and TOTP only go into the database; the prompts for planner / worker only ever show **credential_id, role name, login URL, and health status** -- never the secret itself.
- worker logs in with `session_login(credential_id=N, session=role name)`; the URL/credential is resolved by the platform, so the model cannot carry a preset credential over to an arbitrary URL.
- A preset credential that gets 2 consecutive 401/403s auto-trips the circuit breaker for 30 minutes; during the breaker period, requests are rejected locally and never sent; once the credential is updated, a hash change automatically resets it.
- The Task overview supports adding/editing/deleting/self-testing entries one by one; when a multi-role pool exists, the legacy single-account configuration is no longer injected into worker.

#### 8.5 Three-tier approval gate

| Tier | Semantics | Built-in rules |
|---|---|---|
| Explicitly forbidden `deny` | Irreversible in any context with no legitimate penetration-testing use -- rejected outright without consulting the model | 10 rules |
| Referred to the agent for judgment `judge` | The target depends on context (dropping a test table vs. a production table) -- a match goes to a model's ruling | 12 rules |
| Manual confirmation `ask` | A change to the platform's capability boundary (such as opening a listening port) -- escalated to human approval | 1 rule |

- Rule-level timeouts genuinely take effect (90s/allow for judgment-type rules, 30s/deny for hard-forbidden ones);
- The model's ruling uses **strict JSON parsing** (a parse failure falls back to the failure policy, never a guess);
- Anti-injection boundary: the judge's input is deliberately narrowed (tool name + parameters + working directory only); history never enters the judge's view;
- **A write-back scope guard** adds another safety net at the data layer: `record_fact` / `report_finding` are rejected outright if they anchor to an asset outside this task's own scope (a three-way classification of own / source / foreign; a source task's scope is shared read-only).

### 9. Vulnerability intel operations: following the timeline, not a static knowledge base

Most comparable products offer intel that's "looked up by component"; what Pojun does is "**what broke in the last 7 days -> match against my assets -> schedule into the task**":

- NVD full/incremental sync (420,000+ entries in the tested database) + **CISA KEV actively-exploited-in-the-wild** + GitHub Advisory + aggregated GitHub PoCs (1,400+ in the tested database);
- **A fast lane for recent high-severity items**: pulls CVSS≥9.0 or KEV items by publish time every 30 minutes, landing in the database within tens of minutes;
- **Asset fingerprint -> CVE reverse matching**: synced CVEs are automatically matched against asset `technologies` fingerprints; a match attaches a hint to the task;
- **Precise version-range determination**: `search_vulns` returns a three-state `version_in_range`; when NVD doesn't fill in a range, GHSA fills the gap (a conservative rule: unable to parse -> "possibly affected");
- **nuclei template integration**: the template library updates in sync with intel, and templates are selected by tag at scan time;
- Sync watermark, failure reasons, connectivity self-checks, and the dedicated proxy are all visible on the "Vulnerability intel" page.

### 10. Red team and post-exploitation: from the perimeter to the internal network

- **Callback listener**: catches reverse shells / OOB callbacks, logging source, time, and captured content session by session; dual entry points via REST + agent tools; starting and stopping go through manual approval.
- **Three forms of C2 egress**:
  - `direct`: reachable from the local machine;
  - `ssh`: the local machine has no public IP + a public relay machine; the platform automatically sets up an SSH reverse tunnel (reconnects on disconnect, starts/stops with the listener);
  - `manual`: forwarding is already set up manually; only the relay address is shown.
  `listener_start` returns the resolved callback address, and the agent fills it straight into the payload, with no need to work out the network topology itself.
- **Post-exploitation methodology**: the redteam-ops skill's six phases (stabilize the foothold -> privilege escalation -> persistence -> credential harvesting -> lateral movement -> data exfiltration -> wrap-up) + evidence discipline.
- **Post-exploitation tools**: impacket / netexec / evil-winrm / chisel / ligolo-ng / proxychains / socat / linpeas / pspy / responder / sqlmap / hydra / hashcat / nuclei / ffuf ... 92 tools/protocol libraries get unified health checks and installation on the "Host environment" page (ones that can be one-click installed are auto-installed; tool-only manual ones just show install instructions; the privileged helper pojun-hostd serializes the queue).
- **Mobile and middleware**: APK reverse engineering (jadx/apktool/aapt/adb/frida/objection), WeChat Mini Program unpacking, and protocol client libraries for MQTT/AMQP/databases/SOAP, covering attack surface beyond the web.

### 11. Quality engineering: making "it got better this time" measurable

#### 11.1 Evaluation harness (`eval/`)

- 20 built-in scenarios (shipped with the binary via `go:embed`, no external files needed);
- Scoring dimensions: items passed, evidence, cost, phase progress;
- CLI:

```bash
# Validate all built-in scenarios
pojun-maint bench validate

# Score a real task against a given scenario (read-only DB, does not rerun the agent or send network requests)
pojun-maint bench score --config /opt/pojun/config.json \
  --scenario dvwa-sqli-xss --task 18 --out run-a.json

# A/B compare two runs; exits non-zero on regression, so it can plug straight into CI
pojun-maint bench compare --a run-a.json --b run-b.json --markdown diff.md
```

- `score` uses a read-only database connection and never modifies task data; this is the hard constraint behind "evaluation doesn't pollute production."

#### 11.2 MCP startup health check

- On service startup, it connects to every enabled MCP server and calls `tools/list`;
- A single attempt times out at 45s; results are persisted: `last_ok` / `last_error` (redacted) / `last_latency_ms` / `tool_count`;
- A failure enters a 10-minute cooldown, so the agent doesn't keep redialing a server that just failed while it's running;
- The UI card shows "Healthy · Latency / Abnormal / Not checked"; an abnormal state can be expanded to show the redacted error.

#### 11.3 OpenTelemetry

- No-op by default, introducing no extra overhead; setting `OTEL_TRACES_EXPORTER=otlp` or `OTEL_EXPORTER_OTLP_ENDPOINT` enables OTLP/HTTP export;
- Spans: `pojun.plan` / `pojun.worker` / `pojun.main_agent` / `execute_tool.<name>`;
- Tool spans carry the tool name, a parameter summary, and error status; they can be cross-referenced with existing activity logs for troubleshooting.

#### 11.4 Value watchdog

- Idle detection is no longer a fixed wall-clock value: the baseline is 300s, dynamically extended based on the value score of recent tool behavior;
- The value score comes from write-backs (fact/finding/asset), deep verification, hits on high-value assets, and tool success rate, with time decay;
- Higher value buys more time; only consecutive low-value periods push it into nudge/prevent;
- The stop reason carries the value score and the trigger reason, making it easier to review "why it stopped."

### 12. Delivery: the report is the product, not an attachment

- **Professional-grade Word**: cover page, table of contents, headers/footers, severity color-coding, retest records, traffic evidence, remediation roadmap; hand-written OOXML, zero external dependencies;
- **Markdown**: suited for issues / SRC submissions / internal knowledge bases;
- **One docx per vulnerability**: batch-exported as a zip, suited for clients to distribute by vulnerability;
- **Goal achievement status**: lists each goal's achieved/unmet status and acceptance criteria one by one, never dressing up incomplete work as complete;
- **Evidence attachments**: screenshots, data samples, logs, and traffic snapshots can be attributed to a finding;
- **Report versioning**: finding traffic snapshots carry version numbers, so report references can be verified.

---

## Signature capabilities in depth

This section specifically addresses "what Pojun has that single-purpose tools or generic Agent wrappers lack." Instead of piling up a list of feature names, it works through the attack surface: **what the input is, what the platform does, and where it finally closes the loop**.

### Capability map: one platform, not one scanner

| Capability area | What the platform actually has | Where it closes the loop |
|---|---|---|
| Web / API | Native HTTP, session reuse, A/B dual identities, `diff_responses`, `api_contract`, `js_audit` | Endpoint assets → broken-access-control/injection findings → traffic evidence → regression |
| WeChat Mini Program | `mini-program` skill, `miniapp_unpack.sh`, `miniapp_audit`, a dedicated playbook | AppID/endpoints/secrets/cloud environment → asset facts → dual-identity verification → report |
| APK / Mobile | `apk-reverse` skill, jadx/apktool/aapt/adb/frida/objection, scripted repackaging | Package-hash evidence → endpoints/signatures/secrets → backend API penetration testing |
| Source / Front end | `source-code-hunting` skill, `js_audit` sourcemap recovery, semgrep/gitleaks | Source lines → reachability verification → actual request evidence |
| AI / LLM applications | `ai-llm-app-attack` skill, prompt-injection/RAG/tool-abuse methodology | Conversation/tool-call/OOB evidence → finding |
| Cloud / K8s | `cloud-attack-methods` skill, cloud metadata/STS/IAM/object storage/K8s/CI-CD paths | Credential facts → read-only impact verification → evidence |
| Windows AD | `active-directory-attack` skill, impacket/netexec/certipy/BloodHound/kerbrute | In-domain paths → minimum-privilege proof → attack-chain report |
| Middleware protocols | MQTT/AMQP/Kafka/MongoDB/MySQL/PostgreSQL/Redis/SOAP/GitLab/Splunk/network-device clients | Protocol-level enumeration → config/data-plane evidence |
| Wireless / Hardware / Contracts | `wireless-hardware-attack`, `smart-contract-audit`, firmware/hardware methodology | Specialized findings and evidence attachments |
| Asset mapping | Asset graph, company scope, FOFA MCP, ScopeSentry sync, coverage matrix | Asset source of truth → planning → coverage gaps → report |
| Egress infrastructure | Proxy pool, Clash/mihomo subscriptions, SSH jump hosts, three C2 modes, egress receipts | Real egress declaration → recording/evidence → delivery |
| Extensibility | 24 skills, 10 MCP presets, 92 tools, 5 playbooks, custom command/script/http/shell tools | Assembled per task → takes effect on the next run |
| Quality and operations | Goal gates, evidence tiering, deterministic regression, eval harness, OTel, command/log audit | Acceptance-ready, retestable, diagnosable |

> Most comparable projects cover only one or two of these rows, and stop at "tool output." Pojun wires every row through to the asset graph, the evidence chain, findings and the report.

### 13. WeChat Mini Program testing: the package is the entry point, the backend is the real target

This is a complete capability added in v0.4.99, not just "one more unpacking script." It covers:
**package acquisition → decryption → safe unpacking → quality gate → static audit → asset/fact persistence → dynamic broken access control testing →
cloud development/payment/open capabilities → evidence → report**.

#### 13.1 Input and safe unpacking

Supports a single `.wxapkg`, multiple packages (main package/sub-packages/plugin packages), a `.zip` containing packages, or an already-extracted directory.
The processing chain of `miniapp_unpack.sh`:

1. Detect plaintext / `V1MMWX` / the old macOS encryption;
2. Extract the AppID from the path or the package itself (strictly `wx` + 16 hex characters, refusing to treat a `wxid_...` WeChat account ID as an AppID);
3. Safely extract zips first: reject `../`, absolute paths, UNC paths, NUL, and overlong filenames, and cap entry count and total size, to prevent path traversal/zip bombs;
4. Use the in-house `wxapkg_safe.py` for index-variant compatibility and safe extraction (handles `indexLen` with/without fileCount, absolute/relative offsets, and overlapping data regions);
5. Try wedecode (best quality for 4.x/sub-packages) → unveilr (WXML cross-validation) → KillWxapkg (MIT-licensed fallback) in order, running every output through `quality_gate.py`;
6. Pick the highest-quality output as `source`, and write the AppID, package hash, tool, quality score and warnings into `manifest.json`.

`V1MMWX` decryption is also done inside the platform: `PBKDF2-HMAC-SHA1(appid, "saltiest", 1000, 32)` derives the key,
AES-256-CBC decrypts the header, and the tail is XORed by the last character of the AppID. **It never executes any code inside the package** — only parsing and extraction.

> Many tools "unpack with exit 0" while the WXML bindings are completely lost and the page structure is just placeholders. Pojun doesn't trust exit codes —
> only the quality gate and the quality score in `manifest.json`.

#### 13.2 `miniapp_audit`: one call surfaces endpoints/secrets/cloud environment

`miniapp_audit` reuses the Python scanning core from `js_audit` to audit the unpacked output entirely locally (except for OSV dependency queries):

- **Endpoints/domains**: `wx.request`, `uploadFile/downloadFile`, `connectSocket`, `wx.cloud.callFunction`,
  `collection`, `web-view src`, third-party SDKs;
- **Hardcoded secrets**: AppSecret, payment keys, cloud AK/SK, map API keys, JWT, AES key/iv, private keys, upload tokens;
- **Cloud development**: `env`, cloud function names, collection names, storage paths;
- **Signing/encryption**: definition and call sites of `sign/hmac/md5/sha/aes/encrypt/decrypt`;
- **Routing**: `pages` / `subPackages` / `plugins` from `app.json` / `app-config.json`, flagging high-value pages such as login/payment/orders/address/membership/upload;
- **Sourcemap**: `*.js.map`, `//# sourceMappingURL` — a hit lets you recover the original project;
- **Dependencies**: `package.json` → OSV lookup.

Outputs `report.json` / `endpoints.txt` / `secrets.txt`, with every endpoint and secret carrying a `file:line` reference;
the manifest keeps only a redacted value for each secret, and the full value goes only into a controlled fact for later verification.

#### 13.3 Closing the loop on the platform: it doesn't stop at "unpacking done"

| Mini Program finding | Platform action |
|---|---|
| AppID / the mini program itself | `insert_assets(type=app, bundle_id=<AppID>)` |
| Endpoint list | Bulk `insert_assets(type=endpoint)`, with source file/line |
| Hardcoded secrets | `record_fact` full text + `save_evidence` redacted line numbers |
| Cloud environment/functions/collections | `record_fact`, with read-only probing per the cloud development reference |
| Captured requests/responses | `traffic_search` / `traffic_get`, bound to the finding |
| Broken-access-control candidates | `session_login` creates two identities A/B → `http_request` comparison → `diff_responses` |
| Vulnerability | `report_finding`: AppID + page path + endpoint + request/response + impact + remediation |
| Unpacked output | `save_evidence` registers it under `miniapp/<appid>/source`, with the package hash entering the evidence chain |

The built-in **Playbook: WeChat Mini Program Testing (package → endpoints → broken access control → cloud development)** auto-routes whenever the user uploads a `.wxapkg` /
mentions a mini program/AppID/mini program code, and advances through fixed stages — the operator doesn't have to hand-write the breakdown.

#### 13.4 Dynamic verification: a mini program isn't "static-only"

- **Capturing traffic**: on PC WeChat 3.4.5+, the mini program runs inside the `WeChatAppEx.exe` / WMPF runtime and **doesn't read the system proxy**;
  the platform docs give Proxifier per-process forwarding rules, or Android 5/6 emulators, Magisk system certificates, and iOS configuration profiles;
- **Login state**: `session_login` supports form/JSON/header/cookie; mini program tokens are usually in
  `Authorization`, `X-Token`, `token`, or the query string;
- **Broken-access-control matrix**: two accounts A/B × no token/empty token/A→B/regular→admin/expired/forged token,
  verified by default with a minimal sample, not bulk data pulls;
- **Cloud development**: cloud function authentication/authorization, database/storage rules, environment sharing, unauthenticated mode;
- **Payment/open capabilities**: server-side price calculation, callback signature verification, refund accumulation, idempotency; mini program codes/URL Links/subscription messages/
  cross-mini-program jumps (only against test merchants/sandboxes/minimum amounts);
- **Vulnerability catalog**: `references/06-vuln-catalog.md` covers 43 classes of mini program vulnerabilities, with trigger conditions,
  verification steps, evidence formats and false-positive boundaries.

#### 13.5 Why this is a signature capability

Looking only at unpacking, the market has KillWxapkg/wedecode; looking only at traffic capture, there's Proxifier/mitmproxy. Pojun's difference is
**turning "package → endpoints → assets → dual-identity verification → traffic evidence → regression → report" into a single pipeline**:

- Unpacked output automatically enters the task directory and the evidence chain, with no manual file-shuffling;
- Endpoints are automatically registered as assets, so the planner can keep dispatching intents on the asset graph afterward;
- Dual routing through a dedicated mini program playbook plus skill, so the operator doesn't have to memorize 13 reference docs;
- A 43-class vulnerability catalog plus cloud development/payment/open capabilities, not just a hardcoded-secrets check.

### 14. Mobile and binaries: the APK is just one entry point

The `apk-reverse` skill covers the full Android static + dynamic pipeline; IPA / desktop clients / native binaries
go through `binary-mobile-reversing` (static analysis, signatures/keys, protocol and binary entry points):

- **Toolchain**: `java` / `apktool` / `aapt` / `adb` / `jadx` / `frida` / `objection`;
- **Bundled scripts**: `decode.sh` runs jadx + apktool in one pass and outputs a package/java/smali/so summary;
  `frida-run.sh` handles spawn/attach/device selection; `rebuild-sign-install.sh` runs
  apktool build → zipalign → apksigner → optional adb install;
- **Static**: manifest/exported components/debuggable/allowBackup, Java-layer login/signing/encryption/risk control,
  smali and resources, `.so` triage (strings/readelf/radare2/IDA/Ghidra);
- **Dynamic**: Frida/objection hooks only when a device is available; without a device it explicitly states "static analysis plus traffic simulation,"
  rather than pretending dynamic verification happened;
- **From reverse engineering back to the backend**: endpoint lists, signing algorithms, hardcoded credentials → `http_probe` / `auth_request` /
  `diff_responses` / the platform's traffic capture. Reverse engineering only gets you the key — the backend API is the real target;
- **Evidence**: the original APK is SHA-256-hashed first → `save_evidence`; the location, purpose and reproduction steps of every patch/hook
  are all persisted.

The built-in **Playbook: App Reverse Engineering + API Testing** chains together "static extraction → dynamic completion → API broken access control/injection →
client-side vulnerabilities → report." Mobile isn't a standalone script — it's part of the platform's attack surface.

### 15. Source, front end and API contracts: digging out the invisible endpoints

#### 15.1 `js_audit`: sourcemap leaks aren't something the model has to "remember"

The most common high-value entry point on an SPA site isn't directory brute-forcing — it's **front-end sourcemap leakage**:

- Entry HTML → extract `<script src>` / modulepreload;
- Read the trailing `sourceMappingURL` of every JS file (external link or data:base64), and probe for `<js>.map` even without a hint;
- Keep digging from the bundle into hash-named chunks;
- When `.map` contains `sourcesContent`, recover `.vue` / `.env` / config directories;
- Scan for AK/SK, private keys, JWT, internal IP ranges, URL/API path/router path;
- Output JSON events and a summary; the worker calls `record_fact` / `report_finding` directly.

It **only produces a script and never issues requests itself**: the command is handed to Bash, and traffic recording, approval and audit all take effect automatically.

#### 15.2 `api_contract`: reading "what the backend supports" from OpenAPI/Swagger/Postman

A crawler that guesses paths will miss endpoints, and front-end JS analysis can only see "what the front end calls." `api_contract` reads
contract files such as `/openapi.json`, `/swagger.json`, `/v3/api-docs`, `/api-docs` directly, and parses out:

- path / method / parameters (including which are required);
- whether authentication is required (the `security` field);
- a separate list of "endpoints flagged as requiring authentication" — the batch most worth checking for broken access control.

Likewise, it only assembles the command and doesn't execute it; downloads go through the recording proxy and approval chain.

#### 15.3 `source-code-hunting`: from source code to exploitability

- First build a full repo overview, run gitleaks/semgrep secret scanning, and check git history (a secret that was deleted and re-committed is still in history);
- Sink-driven auditing: SQLi/command injection/deserialization/SSRF/file handling/template injection/broken access control;
- Patterns for frameworks common in China: RuoYi, Spring Boot, ThinkPHP, JeecgBoot, Laravel, Django;
- From code to request: confirm the entry point is reachable and the parameters are controllable, then construct a request matching production;
- Code-level evidence plus actual response equals high confidence; a finding based on code inference alone is capped at medium and marked "unverified."

### 16. Multiple attack surfaces: AI/LLM, cloud, AD, middleware, wireless, contracts

Pojun isn't "a web scanner plus a few shell commands" — it loads the matching methodology and tools per attack surface:

| Attack surface | Platform capability |
|---|---|
| **AI/LLM applications** | System prompt leakage, direct/indirect prompt injection, tool abuse, RAG poisoning, output-side XSS/SSRF, session isolation, model API billing abuse; outbound traffic is recorded as evidence via the platform's callback listener |
| **Cloud / K8s** | AWS/Alibaba Cloud/Tencent Cloud/GCP/Azure metadata, STS/IAM privilege-escalation paths, object storage, K8s token/escape surface, CI/CD credential chains; cloud control plane is read-only |
| **Windows AD** | Domain enumeration, Kerberoast/AS-REP, delegation, ADCS ESC1/ESC8, DCSync, BloodHound, Exchange/OWA fingerprinting; no write operations against the domain controller |
| **Middleware protocols** | MQTT (gmqtt/paho), AMQP (pika/amqpstorm), Kafka, MongoDB, MySQL, PostgreSQL, Redis, SOAP (zeep), GitLab, Splunk, network devices (netmiko/napalm) |
| **Wireless / Hardware** | WiFi/BLE, firmware extraction, hardware interfaces, wireless reconnaissance and WPA paths |
| **Smart contracts** | Solidity reentrancy/oracle/permission/signature issues, audit tools (slither/mythril, installed on demand), on-chain verification |

**Middleware protocols** are an area generic scanners especially tend to miss: among NVD vulnerabilities with CVSS ≥ 9.0 in the past 30 days,
protocol-based middleware such as Apache CXF, RabbitMQ, MQTT brokers, MariaDB, GitLab, Splunk, F5 and Fortinet accounts for a large share, while nmap/nuclei
usually only give generic fingerprints. Pojun gives the agent 15 protocol clients directly, letting it "talk to the middleware": enumerating queues, reading collections,
calling management APIs, pulling device configuration — then letting vulnerability intelligence decide how to attack from there.

### 17. Egress infrastructure: proxy pools, Clash, SSH jump hosts, C2

Most agents have only a single "HTTP_PROXY" input box. Pojun turns egress into operable infrastructure:

- **Proxy pool**: HTTP/HTTPS/SOCKS5 entries, with weighting, enable/disable, bulk import, and a live check on import;
  four strategies — round-robin / per-target stickiness / first-pick random / random; background health checks plus consecutive-failure circuit-breaking and automatic recovery;
- **Clash/mihomo subscriptions**: import a subscription YAML, start a local mihomo core with one click, and use its mixed-port as the
  proxy pool's entry point; supports five egress modes — subscription groups / pinned node / round-robin / auto speed test / failover;
- **SSH jump host**: register a jump host (password/private key goes into the encrypted credential vault) → local SOCKS5 → automatically joins the proxy pool;
  suited to the "no public network on this machine, only one authorized jump host" scenario;
- **Three C2 egress modes**: `direct` (reachable directly from this machine) / `ssh` (platform-managed SSH reverse tunnel with reconnection on disconnect) /
  `manual` (an existing manual forward); `listener_start` returns the resolved callback address directly;
- **Egress receipts**: each task build records the role, capture setup, proxy pool, user agent and any side-channel execution surface, explicitly noting that
  "the actual public egress IP is not observable";
- **Hard scope constraints**: the Program Profile's host allow/deny, RPS, time window, concurrency and dry-run
  are hard-enforced only for native HTTP requests; Bash/MCP boundaries are not faked.

This setup solves the three most annoying problems in real engagements: **an unstable egress IP, a target that only allows specific sources, and a callback address
that never fills in right**.

### 18. Extensibility: Skill / MCP / tools / Playbook are all first-class citizens of the platform

- **Skill**: 24 built-in methodologies, following the agentskills.io spec; `SKILL.md` is only an index, `references/`
  is read on demand, so the whole library is never stuffed into the context; supports custom/upload/zip install;
- **MCP**: 10 presets (FOFA, Playwright, Burp, Chrome DevTools, HexStrike, etc.),
  with per-agent authorized visibility; startup health checks plus failure cooldown; supports HTTP/stdio;
- **Tools**: 92 host tools/protocol libraries with unified health checks and installation; system tools plus custom tools;
  custom tools support `command` / `script` (Python) / `http` / `shell`, with JSON Schema parameters,
  per-agent binding, and can be deferred;
- **Playbook**: 5 built-in task templates (full Web flow, internal-network domain testing, app reverse engineering + API, pure-reconnaissance asset inventory,
  WeChat Mini Program), applied with one click when creating a task, with boundary discipline built into the goal structure;
- **Agent**: built-in goals/planner/worker/mainagent/reporter/retester/pentest; custom agents
  can configure the model, prompt version, Skill/MCP/tool allowlist, maximum turns, and the local-execution toggle;
- **Hot assembly**: after Skill/MCP/tool/model/Program Profile changes, the next agent assembly picks them up,
  without interrupting a run that's already in progress.

> This isn't "an agent that can call tools" — it's a **composable attack-surface platform**: adding a Skill adds a methodology,
> adding an MCP adds external capability, adding a custom tool adds an execution surface, and adding a Playbook adds task structure.

### 19. Asset mapping: the asset graph isn't "a list produced by scanning" — it's an operable source of truth

- **Six asset node types**: `root_domain / subdomain / ip / service / app / endpoint`, shared globally and reused across tasks;
  company ownership and authorized scope attach to the asset;
- **Company scope + task scope**: company scope supports domains, IPs, CIDRs, ICP filings, and company keywords; task scope inherits from the company,
  and can also be appended separately; a write-back guard rejects out-of-scope assets before they're persisted;
- **Asset DSL**: queries like `domain=example AND status_code>=400` are pushed down to the database directly, not filtered on the front end;
  supports fields such as domain/IP/URL/root domain/page title/status code/tech stack;
- **ScopeSentry sync**: pull subdomains/services/apps from an external asset platform by project/task, and bulk-persist them;
- **FOFA MCP**: domain/certificate/port/fingerprint mapping, with a built-in one-fox channel and multi-account rotation;
- **Coverage matrix**: an `asset type × test dimension` grid with five states (untested/open/running/done/zero_yield/finding);
  the planner's `graph_overview`, coverage nudges, autopilot continuation, and the Word/Markdown report all draw on the same underlying data;
- **Asset intercept rules**: configure allow/deny by domain/IP/URL/CIDR, block-first-then-allow, with a task-level allowlist.

> On most scanners, the "asset list" is just a results page; Pojun's asset graph is **planning input + coverage metric + report section**,
> all three drawn from the same data.

### 20. Operations and collaboration: picking up the work that comes after a run finishes

- **Command audit**: `tool_use` + `tool_result` pairs are logged and can be filtered by task/keyword/tool, with per-call execution detail;
- **Live logs**: a scrolling SSE log that can replay from a ring buffer after a disconnect, with historical cursor support;
- **Traffic retention**: `traffic_retention_days` (default 0 = disabled) automatically purges unreferenced traffic past its retention period; supports a dry-run
  preview; the protected set is read from evidence snapshots / regressions / finding timelines / the exploration graph, and fails closed if that query
  fails; cleanup reuses the FTS/blob/incremental-vacuum pipeline;
- **Push Notifications**: DingTalk, WeCom, Feishu, Telegram, generic webhook; supports single/digest mode, retry on failure,
  per-channel rate limiting, and a link back to the vulnerability detail;
- **Diagnostic bundle**: export a zip with one click (version, configuration, engine, proxies, tasks, findings, etc.), for troubleshooting;
- **Workspace**: a task-level file manager — upload/download/edit in place/create directories — sharing the same isolated root as the task's working directory and evidence attachments;
- **Archive/restore**: a task archive includes findings, evidence, and regression specs; the task can resume running after restore;
- **LLM log**: the model, channel, tokens, latency and errors of every request are queryable, with raw request/response viewing and audit;
- **Retest workbench**: manually start an independent retest session from a finding's detail page, keeping the retest's conclusion and evidence, without automatically poking the target.

None of these features look "sexy" on their own, but they decide whether the platform can go from "a one-off demo" to "something you use every day."

---

## System architecture

### Component relationships

```mermaid
flowchart TB
  UI["Next.js static front end (go:embed)"] --> API["Go HTTP API / SSE"]
  API --> ENG["Engine: task lifecycle / planner wake-up / worker scheduling"]
  ENG --> AG["Agent layer: planner / worker / mainagent / goals / judge"]
  AG --> TOOLS["Tool layer: native HTTP / Bash / MCP / scripts / platform tools"]
  TOOLS --> TARGET["Authorized target"]
  TOOLS --> MITM["MITM recording proxy"]
  TOOLS --> EGRESS["Egress: proxy pool / Clash-mihomo / SSH jump host"]
  EGRESS --> TARGET
  API --> DB[("PostgreSQL")]
  ENG --> DB
  MITM --> DB
  API --> VAULT["Credential vault (encrypted)"]
  API --> VI["Vulnerability intelligence: NVD / KEV / GHSA / PoC"]
  API --> LST["Callback listener / C2"]
  API --> NTF["Notifications: DingTalk / WeCom / Feishu / Telegram / Webhook"]
  API --> REP["Report: Word / Markdown"]
```

### Tech stack

| Layer | Choice | Why |
|---|---|---|
| Front end | Next.js static export + React 19 + Tailwind/shadcn, embedded via `go:embed` after build | Single-binary delivery, no Node runtime or separate static server needed |
| API / real-time | Go `net/http` + SSE | Task events, logs and conversation streams share the same origin; one less layer of gateway and message queue |
| Agent engine | In-house planner/worker/frontier + a fork of the norma SDK | The SDK stays controllable and patchable; all orchestration state lands in PG |
| Storage | PostgreSQL + pgx + JSONB | Graph queries, CTEs, a mixed JSONB model; one dependency covers tasks/graphs/evidence/configuration |
| Traffic | go-mitmproxy + a traffic recording proxy | Per-request HTTP(S) trails; findings bind to the raw traffic |
| Egress | Proxy pool + mihomo + SSH jump host | Covers HTTP/SOCKS5, Clash subscriptions, and no-public-network jump hosts — three real-world environments |
| Report | Hand-written OOXML | Generates docx without depending on LibreOffice/Word |
| Observability | OTel + activity / commands / logs / egress | Tracing, audit and replay views complement each other |
| Deployment | systemd / launchd / Docker Compose | Official paths for single machines, containers, and macOS development |

### Data model (core tables)

| Table/module | Purpose |
|---|---|
| `tasks` | Task, status, goal counts, Program Profile, egress snapshot, budget |
| `nodes` / `edges` | Exploration graph: goal / intent / fact / finding / hint, plus lineage edges |
| `assets` | Asset graph: root_domain / subdomain / ip / service / app / endpoint |
| `task_scope` / `companies` | Authorized scope and company ownership |
| `findings` / `finding_updates` | Vulnerabilities, dedup keys, merged timeline |
| `finding_regressions` | Deterministic regression spec (proof/baseline traffic, assertions, latest verdict) |
| `evidence` / `traffic` | Evidence snapshots and per-request traffic |
| `activities` | Every tool call, write-back, error and stop reason, step by step |
| `intent_reflections` | Intent-level retrospectives, used for tool-routing statistics and experience accumulation |
| `task_templates` | Playbook task templates (Web / domain testing / app / reconnaissance / Mini Program) |
| `vault_credentials` | Credential vault: SSH jump host passwords/private keys, task login credentials stored encrypted |
| `mcp_servers` | MCP configuration, health, tool count, cooldown state |
| `settings` | Global runtime toggles, budget, model pool, proxy pool, scope policy |

### The full lifecycle of a task

```mermaid
flowchart TB
  T["New task (one-line goal + scope)"] --> GD["Goal decomposition: LLM produces goals + criteria"]
  GD --> LOOP{Engine loop}
  LOOP -->|"planner dispatches intent"| FR["frontier intent queue"]
  FR -->|"CAS claim"| W["worker ×N executing"]
  W -->|"fact / asset / finding"| LOOP
  W -->|"high/critical confirmed"| CH["Attack-chain continuation: auto-dispatches a follow-up intent"]
  CH --> LOOP
  W -->|"matching vulnerability hit"| DD["Multi-key dedup: merges into the existing finding"]
  DD --> LOOP
  LOOP -->|"all goals met"| DONE["done (deliverable)"]
  LOOP -->|"goals not fully met + wrap-up triggered"| TO["timeout (incomplete, labeled honestly)"]
  DONE --> REP["Word / Markdown report + goal-completion status + retest entry point"]
```

### Architectural advantages: why a "single-machine Go monolith" instead of "Python scripts + LangChain + a pile of middleware"

Pojun's architectural choices aren't about being "technically cooler" — they're about making autonomous penetration testing hold up in real environments:

| Dimension | Common approach | Pojun's choice |
|---|---|---|
| Runtime | Python scripts + a framework + a Node front end + Redis/Celery | **A Go monolith backend** + Next.js static export embedded via `go:embed`; the main service is a single binary |
| State | In-process memory / conversation history | **PostgreSQL as the single source of truth**: tasks, both graphs, intents, findings, evidence and activities all persisted |
| External dependencies | Redis / message queue / vector store / K8s | **Only needs PostgreSQL**; no message queue, vector database, or K8s required to start |
| Orchestration | One giant prompt / a fixed pipeline | **Event-driven graph loop**: graph changes debounce and wake the planner, frontier claims by CAS, workers run one intent at a time |
| Boundaries | "Don't go out of scope" written in the prompt | **Code-level guards**: write-back guard, Program Profile, native HTTP egress checks, approval gate |
| Evidence | Logs/screenshots scattered around | **A dedicated evidence plane**: MITM traffic, four binding types, sha256 snapshots, artifacts, regression specs |
| Extension | Change code to add a feature | **Five extension surfaces — Skill / MCP / tools / Playbook / Agent** — configured in the UI, taking effect on the next assembly |
| Operations | SSH in and scroll through logs | SSE live logs, command audit, diagnostic bundle, one-click update, idempotent schema migrations |
| Egress | One global proxy | Proxy pool / Clash-mihomo / SSH jump host / three C2 modes / per-task egress receipt |
| Cost | A single model burned down to its rate limit | Multi-channel pool, circuit breaking, role-based routing, budget gate, tiered context, learned tool routing |

A few concrete architectural payoffs:

1. **Resumable after a restart**: task state, exploration graph, frontier and evidence all live in PG, so after a process restart there's no need to
   "re-explain to the model everything that happened before."
2. **The LLM doesn't own control**: the model can only write back to the graph, raise intents, and submit findings through tools; whether a task can be
   marked done, whether it can go out of scope, and whether it can be replayed are all decided by deterministic code.
3. **Data plane and control plane are separated**: MITM, proxy pool, mihomo, SSH jump host, C2 and the credential vault are an independent data plane;
   the agent uses them through controlled tools rather than getting the raw network configuration.
4. **The evidence plane is auditable**: six views — activity / commands / traffic / artifacts / egress / OTel — leave a trail of the same events from
   different angles, so when something goes wrong it can be traced to "which tool call, which request, which egress path."
5. **Deliverable as a single machine**: it runs without K8s; the Docker image installs the whole toolchain, Playwright, LibreOffice and fonts,
   with zero install on the host.
6. **Graceful failure**: LLM channel circuit-breaking, MCP failure cooldown, proxy circuit-breaking, context compression, budget-exhaustion wrap-up —
   every external dependency has a failure path, so one component going down doesn't lose the state of the whole task.

> In one line: **leave the uncertainty to the model, and leave the certainty to the platform.** The model can guess and try things, but task state,
> scope, evidence, completion judgment and egress can't be left to guesswork.

---

## Key design trade-offs and invariants

These are the things in Pojun's code that are genuinely "not allowed to be optimized away":

1. **A timeout is acceptable; a false done is not.** A task that hasn't met its goals can't be marked `done`; the report must honestly
   show `x/y goals`.
2. **A scanner hit isn't a vulnerability.** Critical/high findings require L3+ mechanical evidence; a bare version match can only
   serve as a lead.
3. **Evidence must be re-verifiable.** Findings bind to a traffic snapshot; a regression spec replays the same request; citations can't
   be fabricated out of thin air.
4. **Context can be compressed; discipline cannot.** Hints / lessons / failure directions /
   operating constraints are never collapsed.
5. **A prompt isn't the boundary — code is.** Scope, rate, time window, concurrency and dry-run are checked before a native HTTP
   request goes out; "it's written in the prompt" is never treated as a hard boundary.
6. **It doesn't pretend to see boundaries it can't.** Since Bash/MCP has no unified request entry point, the platform doesn't claim to hard-limit it; egress
   receipts only state observable facts.
7. **Aggressive optimizations are off by default.** Tool-schema trimming, compression strategies and the like need a rollback path and an evaluation first, before they're even discussed as a default.
8. **Runs on a single machine, with no platform dependency.** A Go monolith + PostgreSQL + an embedded front end; no K8s,
   message queue, or vector database is required to start.
9. **Retests and regressions are triggered manually.** The platform never automatically sends retest requests to the target; a regression check only replays bound
   proof traffic, and status-change methods require explicit confirmation.
10. **The write-back scope guard lives in the data layer.** It doesn't rely on the model's self-discipline — out-of-scope assets are rejected before they're persisted.

---

## Installation in detail

> For a quick start, [Quick start](#quick-start) above is enough; this section is the full reference for choosing a
> system, the four ways to install, public deployment and upgrades. Pojun needs **PostgreSQL**; exploration needs an
> **LLM** (configured in the UI; Anthropic, OpenAI or any OpenAI-compatible gateway, with multi-channel polling and failover).

### Choosing a system, and requirements

| System | Verdict |
|---|---|
| **Debian 12 (bookworm)** | ✅ **First choice**: stable, systemd, PostgreSQL 15 in the official repositories, LibreOffice/poppler/uv all available |
| **Ubuntu 22.04 / 24.04 LTS** | ✅ **First choice**: same lineage as Debian, long-term support |
| **Windows 10/11 (Docker Desktop)** | ✅ **Supported**: Linux containers on the WSL2 backend, with the whole toolchain inside the image; see the Windows notes under [Option 2](#option-2-docker-compose-with-the-published-ghcr-image) |
| **macOS 13+ (Apple Silicon / Intel)** | ✅ **Supported**: one-command install (install.sh uses brew + launchd automatically, no sudo needed), see [Quick start](#quick-start); when the toolchain is incomplete, the "Host environment" page shows exactly what is missing |
| Kali | ⚠️ Usable (the full tool set out of the box), but rolling updates carry upgrade risk; not recommended for production |
| RHEL / Rocky / CentOS Stream | ⚠️ Supported (dnf path), but fewer tools are covered (recent ffuf/sqlmap, for example): install them yourself as needed |
| Windows native (running the exe directly) | ❌ Not supported: the privileged helper, the toolchain and the supervisor script are all Linux-based; use Docker Desktop or WSL2 |

**Hardware**: at least 2 cores, 4 GB RAM and a 20 GB disk (tools not included); **recommended 4 cores, 8 GB RAM and 60 GB**
(including SecLists at about 2.5 GB, nuclei templates, Playwright chromium and LibreOffice).
**Network**: installation needs access to GitHub and to the LLM gateway; in restricted networks use `--install-proxy`.
**Python**: the built-in FOFA MCP needs Python ≥ 3.10 (the main service does not); the install script prepares `uv` automatically.

### Option 1: one command, fully automatic interactive install (recommended · Linux only)

On a **fresh Linux server** (Debian/Ubuntu/CentOS/RHEL/Kali and others), run as root:

```bash
curl -fsSL https://github.com/shidevil/Pojun-i18n/releases/latest/download/install.sh | sudo bash
```

Before anything else, the script asks you to pick a language (zh/en/ja/ko), defaulting to the one guessed from your system locale; add `--lang=en` (or `ja`/`ko`/`zh`, e.g. `| sudo bash -s -- --lang=en`) to set it outright and skip the question, and `-y` skips it too, using the guessed default. It then asks you interactively (press Enter for the defaults):

1. **Deployment form**: binary (recommended, systemd + the system PostgreSQL) or Docker;
2. **Outbound proxy** (optional): enter `http://host:port` when apt or GitHub downloads are restricted;
3. Then it does the rest by itself: installs the dependencies (PostgreSQL / LibreOffice / poppler / ImageMagick / fonts, etc.)
   → creates the service user and directories → initializes the database → installs the systemd services
   → first start → prints the access address and the initial account.

Common non-interactive forms:

```bash
# All defaults (binary, direct connection)
curl -fsSL https://github.com/shidevil/Pojun-i18n/releases/latest/download/install.sh | sudo bash -s -- -y
# With a proxy, and install the common penetration-testing tools as well
curl -fsSL .../install.sh | sudo bash -s -- --install-proxy=http://10.0.0.14:7897 --with-tools
# Docker form
curl -fsSL .../install.sh | sudo bash -s -- --mode=docker
```

Idempotent: running it again upgrades in place; `config.json` / `jwt.key` / data / the database are left alone.
Uninstall: `systemctl disable --now pojun pojun-hostd && rm -rf /opt/pojun`.

### Option 2: Docker Compose with the published GHCR image

If you already use Docker, you do not need install.sh:

```bash
git clone --depth 1 https://github.com/shidevil/Pojun-i18n.git pojun && cd pojun
cp .env.example .env      # change at least POSTGRES_PASSWORD; POJUN_TAG can pin a specific version (e.g. v0.4.123)
docker compose up -d      # → http://127.0.0.1:8787
```

**Windows (Docker Desktop, WSL2 backend)**:

```powershell
git clone --depth 1 https://github.com/shidevil/Pojun-i18n.git pojun; cd pojun
copy .env.example .env    # change at least POSTGRES_PASSWORD
docker compose -f docker-compose.yml -f docker-compose.windows.yml up -d
# → http://127.0.0.1:8787
```

- Why Windows adds `-f docker-compose.windows.yml`: the data volume becomes a named volume
  (small-file I/O on an NTFS bind mount measured about two orders of magnitude slower, so traffic and evidence writes
  stall noticeably), and the callback ports 4444-4450 are mapped in advance;
- **Callback receiver**: inside a container, the LHOST that direct mode resolves is the container network's IP, which
  external targets cannot reach. On the "Listener / C2" page, set the egress mode to **manual** and the address to the
  Windows host's LAN IP (see `ipconfig`), with the listening ports mapped 1:1; allow those ports through the Windows firewall;
- Data backup: `docker run --rm -v <project-name>_pojun-data:/data -v "%cd%:/backup" alpine tar czf /backup/pojun-data.tgz -C /data .`;
- Everything else is the same as on Linux: the image ships the common penetration-testing toolchain / LibreOffice /
  Playwright, so nothing needs to be installed on the Windows host. Give Docker Desktop at least 8 GB of memory.

- Image `ghcr.io/shidevil/pojun-english`, amd64/arm64, `POJUN_TAG` defaults to `latest`;
  the penetration-testing tools ship in the image (the same set as the binary's `--with-tools`): nmap / masscan /
  sqlmap / hydra / whatweb / nikto / ffuf / john / impacket / socat /
  proxychains / nuclei / httpx / subfinder / naabu / dnsx / katana / tlsx /
  notify / interactsh / gitleaks / chisel / amass / dalfox / feroxbuster /
  gobuster / wafw00f / semgrep / pwntools / SecLists wordlists /
  Playwright + chromium / LibreOffice / poppler / ImageMagick / Chinese official-document fonts;
- Data goes to `./data` (readable and backed up directly on the host); the database is in the `pgdata` volume;
- Upgrade: `docker compose pull && docker compose up -d`; uninstall: `docker compose down -v`;
- For callback port mapping examples, see the comments in `docker-compose.yml` (a reverse shell needs the matching ports open).

### Option 3: download a prebuilt package (Linux / macOS, amd64 and arm64)

From [Releases](https://github.com/shidevil/Pojun-i18n/releases), download the package for your platform,
`pojun-<version>-<platform>-<arch>.zip` (with SHA256SUMS). After unpacking:

```bash
cp config.example.json config.json   # fill in the database connection
./start.sh                           # → http://127.0.0.1:8787 (this machine only by default)
```

> Start it with `start.sh` rather than running the binary directly: it is the supervisor script, and the one-click
> update relies on it to swap in the new version (the one-click update on the page works on macOS too, picking the
> release package for the platform automatically).

**Notes for macOS:**

macOS can also be installed with one install.sh command (see [Quick start](#quick-start)): the script uses
Homebrew + launchd automatically, the same experience as on Linux. The manual way below is for when you do not want
Homebrew, or want fine control over each dependency.

- Install the dependencies yourself: `brew install postgresql@16 libheif poppler libreoffice`, and start PostgreSQL;
  Node ≥ 20 (Playwright MCP) and `uv` (FOFA MCP) as needed;
- Install the penetration-testing toolchain (nmap/sqlmap/nuclei, etc.) with `brew install` as needed; the
  "Host environment" page shows exactly which tools are missing, and the agent works around missing tools with the ones available;
- The privileged helper `pojun-hostd` and bulk tool installation are Linux-based and not available on macOS (effect:
  the "install everything" button is unavailable; everything else works);
- Privileged scans such as `masscan`/`nmap -sS` need root/sudo, as on Linux.

### Option 4: build from source

```bash
cd web && npm ci && npm run build:static && cd ..
cp -r web/out server/webui/dist
CGO_ENABLED=0 go build -tags embedui -o pojun ./cmd/pojun
CGO_ENABLED=0 go build -o pojun-hostd ./cmd/pojun-hostd   # optional: the privileged install helper (Linux)
./start.sh
# Cross-compiling for another platform, for example (macOS Apple Silicon):
# CGO_ENABLED=0 GOOS=darwin GOARCH=arm64 go build -tags embedui -o pojun-darwin-arm64 ./cmd/pojun
```

### Public deployment

A security baseline for public deployment is built in (login brute-force protection, fingerprint-free health checks,
password change revokes sessions, no product name on the authentication surface).
Required: an HTTPS reverse proxy that overwrites `X-Forwarded-For`. The full baseline is in
[Public deployment security hardening (Chinese)](../docs/公网部署安全加固-2026-10-29.md).

### Upgrading

**One-click update in the UI** (System configuration → Versions & updates): download → SHA256 check → smoke test →
atomic swap → automatic rollback to the previous version on failure. An upgrade replaces the program only and leaves
the data alone; schema migrations are idempotent.

- **Progress survives a refresh**: download progress lives in the process, but "in progress / stage / percentage /
  version" and the "last result" (running/staged/failed) are all returned by `/api/update/check`; after a page refresh
  the UI reconnects to the SSE stream automatically, and clicking update again joins the running progress on a 409
  instead of only showing an error.
- **Dedicated update proxy**: the "Dedicated update proxy" setting (or `POJUN_UPDATE_PROXY`) applies only to the
  version check, the package download and the hostd follow-up upgrade. Resolution order: the page setting →
  `POJUN_UPDATE_PROXY` → the install proxy (`POJUN_INSTALL_PROXY`) → the global proxy → direct. **It does not change
  the egress of a task's target traffic**; the page's "Test" makes one real request to a GitHub Release (20 s timeout, fixed address).

---

## Configuration reference

**Database** (`config.json` or `POJUN_PG_DSN`):

```json
{ "database": { "host": "127.0.0.1", "port": 5432, "user": "pojun",
                "password": "…", "dbname": "pojun", "sslmode": "disable" } }
```

**LLM**: the environment variables `ANTHROPIC_API_KEY` / `OPENAI_API_KEY` work as a fallback; on the UI's
"LLM configuration" page, set up several channels and turn on LLM polling. By default just run `./start.sh`
(127.0.0.1:8787, this machine only); for direct LAN or public access, say so explicitly with
`./start.sh -addr 0.0.0.0:8787` (a reverse proxy is recommended instead).

**Task budget / intent budget** (System configuration → Execution & Concurrency):

- `task_budget_tokens` / `task_budget_usd` / `task_budget_minutes`: 0 = no limit;
- `task_budget_warn_pct`: default 80%; once reached, a reminder to converge is injected;
- `intent_budget_tokens`: default 3,000,000, the budget of a single worker intent;
- When a budget is used up, the task wraps up directly and the final planner round is skipped.

**Traffic retention (optional)**:

```text
System settings / Traffic page, "Retention policy" → traffic_retention_days
0 = off; >0 = delete only traffic older than N days that no evidence, regression or exploration graph references
```

**Tool visibility (optional)**:

```bash
# Default 0 = off; 30 injects at most 30 tool schemas, and the rest are looked up on demand
POJUN_TOOL_VISIBILITY_LIMIT=30 ./start.sh
```

**OpenTelemetry (optional)**:

```bash
OTEL_TRACES_EXPORTER=otlp \
OTEL_EXPORTER_OTLP_ENDPOINT=http://127.0.0.1:4318 \
./start.sh
```

No-op by default: without configuration there is no export overhead.

**C2 egress** (optional): `PUT /api/c2/config` sets `mode=direct|ssh|manual` plus the relay host's address / SSH
credentials; `listener_start` then returns the resolved callback address automatically.

**Reverse proxy (HTTPS)**: the front end and the API/SSE share one origin, and the proxy must turn buffering off. Nginx example:

```nginx
server {
    listen 443 ssl;
    server_name your.domain.com;
    location / {
        proxy_pass http://127.0.0.1:8787;
        proxy_set_header Host $host;
        proxy_set_header X-Forwarded-Proto $scheme;
        proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;  # rate limiting depends on it
        proxy_buffering off; proxy_read_timeout 3600s;               # required for SSE
        proxy_http_version 1.1; proxy_set_header Connection "";
    }
}
```

**Built-in HTTPS and certificate management (opt-in)**: new installs and upgrades of existing ones **stay plain HTTP
by default** and never switch on their own; when you need HTTPS, enable it explicitly under "System → Settings →
HTTPS & certificates". Once enabled, the same `:8787` port accepts both `https://` and plain HTTP: remote plain HTTP
gets a 301 to HTTPS, and plain HTTP on the local loopback passes straight through (for an nginx or health check on the
same machine). Certificate modes: self-signed (one click on "Enable HTTPS (self-signed)", with a downloadable local
CA), imported PEM (certificate chain + unencrypted private key), and Let's Encrypt ACME (a domain or a public IP,
HTTP-01 / TLS-ALPN-01; short-lived IP certificates renew automatically).

- With a self-signed certificate, trust the CA on first visit ("Download local CA" on the settings page), or check with `curl -k https://127.0.0.1:8787/api/health`.
- The HTTP default is not affected by this feature: Docker Desktop, a reverse proxy on another machine, scripts and health checks all work as before.
- **After HTTPS is enabled**: when Docker or a reverse proxy on another machine reaches the backend from a non-loopback
  address, its plain HTTP gets a 301; point the proxy at `https://` with upstream certificate verification off, or set
  the mode back to `off` on the settings page. If you cannot reach the settings page, the command-line escape hatch
  `-tls=off` restores plain HTTP temporarily (for this process only; nothing is written to the database).
- Once enabled, health checks and the `http://127.0.0.1:8787` of `start.sh`/`start.bat` are still unaffected (loopback passes through).

**Listen address and exposure**: the console can run commands on the host, so by default it binds only the loopback
`127.0.0.1:8787`, and other hosts cannot reach it.

- **Binary**: `./start.sh` (the default) or `./start.sh -addr 127.0.0.1:9000`.
- **Installer**: `install.sh` defaults to `127.0.0.1:8787`; `--listen=0.0.0.0:8787` opens all
  interfaces, `--listen=<LAN-IP>:8787` binds only that interface, and `--listen=:8787` means all interfaces (with a warning).
- **Docker**: the repository's `docker-compose.yml` binds `127.0.0.1:8787:8787` on the host side by default;
  for direct LAN access use `POJUN_BIND_IP=0.0.0.0 docker compose up -d` (not recommended). Inside the container it
  always listens on `0.0.0.0:8787`; only the compose binding address restricts the host side.
- **The compose file the installer generates** (`install.sh --mode=docker`): the host address is written out as a
  literal at generation time (e.g. `127.0.0.1:8787:8787`), so `POJUN_BIND_IP` **has no effect on it**. To open it,
  re-run `install.sh --mode=docker --listen=0.0.0.0:<port>`, or edit the ports in
  `/opt/pojun/docker-compose.yml` and run `docker compose up -d`.
- **Recommended**: expose only the HTTPS reverse proxy to the internet (the nginx above), and keep the backend on the loopback.
- **Upgrade note**: re-running `install.sh` rewrites the systemd unit / launchd plist / generated
  compose file and restarts the service, so the listen address goes back to `127.0.0.1:8787`. To keep direct LAN
  access, pass `--listen=0.0.0.0:<port>` explicitly (a repository compose deployment can use `POJUN_BIND_IP=0.0.0.0`;
  the installer-generated compose file only honors `--listen`, see the previous item).
- `docker-compose.bench.yml` is a deliberate exception for the benchmark image: `network_mode: host` + the image's
  CMD `-addr :8787`, not subject to the host publishing limits above.

---

## Built-in inventory: skills / MCP / tools

### 32 built-in skills (routed automatically by intent and scenario)

| Domain | Skills |
|---|---|
| General methodology | `vuln-hunting` (discovering unknown attack surface) / `attack-surface-recon` (reconnaissance) / `threat-modeling` (threat modeling) / `pentest-output-standards` (reporting standards) / `pentest-verification` (evidence and impact verification) / `src-acceptance` (SRC acceptance) |
| Web and API | `web-attack-methods` / `api-security-testing` / `api-recon` |
| Code and components | `source-code-hunting` / `component-vuln-intel` / `smart-contract-audit` |
| Cloud and identity | `cloud-attack-methods` / `cloud-k8s-hunting` (K8s/containers) / `active-directory-attack` / `ai-llm-app-attack` |
| Mobile and hardware | `apk-reverse` / `binary-mobile-reversing` / `mini-program` / `wireless-hardware-attack` |
| Black/gray market and business logic | `blackgray-hunting` (black/gray-market operations and offshore gambling sites, with 12 KB knowledge packs) / `business-fraud-testing` (business fraud) / `payment-security` (payment security) |
| Chinese domestic components | `cn-oa-hunting` (Chinese OA systems) / `java-middleware-hunting` (Java middleware) |
| Red team and post-exploitation | `redteam-ops` (six-phase methodology) / `redteam-opsec` / `network-service-enumeration` (network service enumeration) |
| SRC knowledge base | `src-hunting` (48 testing knowledge articles + 11 process-rule articles, loaded on demand) |
| Tool bridges | `playwright-cli` / `scopesentry` / `zero-day-research` |

> Skills follow the agentskills.io specification. When a skill loads, it reads `references/` / `rules/` through its directory index
> instead of putting the whole library into the context. Skills contain methodology only; the platform enforces authorization and safety constraints.

### 5 built-in Playbooks (applied when you create a task, instead of a blank goal)

| Playbook | Use case | Built-in progression structure |
|---|---|---|
| **Web full-workflow penetration test** | Hospital and government/enterprise sites, a single domain or a few domains | Asset discovery → unauthorized-access surface → business flows → verification and evidence capture → report |
| **Internal network and domain penetration test** | An existing VPN / office network / external foothold | Stabilize the foothold → privilege escalation → credentials → lateral movement → domain-specific testing → proof of data access |
| **App reverse engineering + API penetration test** | APKs and their backend APIs (IPA / desktop clients use `binary-mobile-reversing`) | Static extraction → dynamic completion → API broken access control / injection → client-side vulnerabilities → report |
| **Recon only · asset inventory** | Asset inventory / exposure inventory only | Ownership verification → asset discovery → exposure tagging → stored in the database (no exploitation) |
| **WeChat Mini Program penetration test** | `.wxapkg` / AppID / Mini Program QR code | Safe unpacking → endpoints/keys/cloud environment → A/B broken access control → cloud development/payment/open capabilities → report |

Playbooks are more than "prompt templates": every goal structure hard-codes the authorization boundary, the minimal-verification discipline,
evidence requirements and exit criteria. Seeds are written per batch flag, so a Playbook that a user edited or deleted is not brought back by an upgrade.

### 13 MCP presets (fill in the configuration with one click)

FOFA asset mapping (including the one-fox channel) / Quake (official, by 360) / Censys (official) / ZoomEye (official, by Knownsec) /
Playwright browser / Chrome DevTools / Burp Suite / Fetch web scraping / Sequential Thinking /
Memory knowledge base / Filesystem / HexStrike tool bridge (bridges 150+ security tools) / Context7 documentation lookup.

### 92 host tools / protocol libraries (health check + on-demand install)

- **Network and host**: nmap / masscan / naabu / tlsx / openssl / nc / ssh / tcpdump;
- **Subdomains and DNS**: subfinder / dig / dnsx / amass / gau / waybackurls;
- **Web and API**: httpx / katana / ffuf / feroxbuster / gobuster / nikto / whatweb /
  dalfox / arjun / wafw00f / nuclei / sqlmap;
- **Credentials and exploitation**: hydra / john / hashcat / impacket / netexec / certipy / bloodhound-python /
  kerbrute / responder / evil-winrm / ysoserial / pwntools / searchsploit;
- **Tunneling and lateral movement**: chisel / ligolo-ng / socat / proxychains / sshuttle;
- **Post-exploitation enumeration**: linpeas / winpeas / pspy / gitleaks / trivy;
- **Mobile**: jadx / apktool / aapt / adb / frida / objection / killwxapkg / wedecode;
- **Middleware protocols**: MQTT (gmqtt/paho-mqtt), AMQP (pika/amqpstorm), database clients,
  SOAP/XML (zeep), and more;
- **Corpora**: SecLists wordlists / nuclei templates.

---

## How Pojun differs from similar projects

### Side-by-side comparison

| Dimension | Typical similar projects | Pojun |
|---|---|---|
| Completion criteria | The run ends as soon as the LLM judges the "task complete" | Goal + acceptance criteria + `goal_met` gate; anything not fully met is forcibly recorded as incomplete |
| Vulnerability credibility | Scanner output goes straight into the database | Gate requiring mechanical proof of verification + L1-L4 evidence grading + adversarial self-check; critical/high requires L3+ |
| Duplicate vulnerabilities | Simple dedup by title/URL | Multi-key dedup (cve/root/endpoint/param strong keys) + merged timeline + cross-task dedup |
| Deep exploitation | Stops once a vulnerability is confirmed | Automatic attack-chain continuation (dimension → next hop), L1→L4 impact-level progression discipline |
| Long tasks | Lost when a single round times out | Background jobs + task-level shared scripts + session reuse; jobs keep running after a run ends |
| Traffic evidence | None, or screenshots | Per-request MITM capture + four types of evidence binding + sha256 versioning + references in the report |
| After-the-fact verification | Manually rerun the whole task | Finding-level deterministic regression: replays proof traffic + token/diff/status assertions |
| Attack surface | Mostly web scanning | Mini Programs / APK / source code / JS / LLM / cloud / AD / middleware / wireless / smart contracts |
| Mini Programs | Unpacking script + manual testing | Unpacking quality gate + miniapp_audit + A/B broken access control + cloud development + evidence/report |
| Context | Full history / simple truncation | Index 3KB / Summary 12KB / Raw on demand; discipline fields are never collapsed |
| Scope control | Prompt constraints | Task scope + write-back guard + Program Profile hard constraints on native HTTP |
| Egress transparency | Not declared, or only a proxy address | Proxy pool / Clash-mihomo / SSH jump host / C2 in three forms + task-level egress receipt |
| Tool governance | Inject every tool / fixed allowlist | Dimension × tool error-rate hints + optional BM25 tool retrieval (off by default) |
| Asset ledger | A list of scan results | Asset graph + asset DSL + ScopeSentry sync + coverage matrix |
| Extensibility | Change the code / write prompts | Five configuration surfaces: Skill / MCP / tools / Playbook / Agent |
| Operations | SSH in and dig through logs | SSE logs + command audit + diagnostic bundle + one-click update |
| Cost | Single channel | Multi-channel round robin + circuit breaker + role-based routing + budget gate + cache hits (93% measured) |
| Quality regression | Manual comparison | 20 evaluation scenarios + A/B comparison + read-only scoring + non-zero CI exit code |
| Delivery | Markdown | Official-document-grade Word report (cover / table of contents / retest / traffic evidence / remediation roadmap) + one docx per vulnerability |
| Deployment | Multiple services / K8s dependency | Go monolith + PostgreSQL + embedded front end; runs on a single machine |

### As of v0.4.133, only Pojun puts them all into one closed loop

"Only" here is not a marketing slogan. It refers to the **combination**: each item on its own has similar implementations elsewhere,
but we have not seen a second open-source autonomous penetration-testing platform that has all of "goal gate + evidence grading + deterministic regression + layered context + hard scope constraints + egress receipt
+ budget gate + evaluation harness" at the same time.

1. **Goal gate + honest final state**: a task cannot be `done` until its goal is met; the list, the detail page and the report agree.
2. **Finding-level deterministic regression library**: generates specs automatically from proof traffic, with token/diff/status
   assertions, `allow_write` protection, and archive export/restore.
3. **Task-level egress receipt**: states the role, capture, proxy pool, UA and bypass execution surfaces in one place, and explicitly marks
   "the actual public egress IP is not observable".
4. **Program Profile hard constraints on native HTTP**: host allow/deny, RPS, time windows (including overnight windows),
   concurrency, dry-run, `X-Bug-Bounty`, re-checks on redirects.
5. **Value watchdog**: computes a value score from write-backs / verifications / high-value assets / tool success rate; high-value directions get extended,
   and only low-value directions are wound down.
6. **Three-tier context budget**: 3KB Index / 12KB Summary / Raw on demand; hints/lessons/constraints
   are never collapsed.
7. **In-repo evaluation harness**: 20 built-in scenarios, read-only scoring, A/B comparison, CI regression exit code.
8. **Tool-routing learning**: tracks tool error rates per intent dimension and injects "change parameters / change entry point / change tool" hints.
9. **MCP startup health check**: 45s timeout, sanitized errors, 10-minute cooldown, health badge in the UI.
10. **Untrusted output isolation**: wraps external content + warns on injection patterns + exempts structured read-only tools.
11. **End-to-end WeChat Mini Program support**: V1MMWX decryption + safe parsing + quality gate + `miniapp_audit` +
    A/B broken access control + cloud development/payment/open capabilities + evidence/report.
12. **Middleware protocol clients**: 15 protocol libraries for MQTT/AMQP/Kafka/MongoDB/MySQL/PostgreSQL/Redis/SOAP/
    GitLab/Splunk/network devices and more, covering protocol-based assets that generic scanners do not recognize.
13. **Egress infrastructure**: proxy pool + Clash/mihomo subscriptions + SSH jump host + C2 in three forms +
    an egress receipt for every task.
14. **Asset coverage matrix**: asset type × test dimension, with five states; planning, reminders, continuation and reports all use the same source.
15. **Honest boundaries**: clearly separates "hard constraints on native HTTP" from "Bash/MCP can only rely on self-discipline", and does not fake
    a boundary that looks complete but does not actually work.

---

## When to use it, and when not

**Good fit:**

- Authorized penetration tests / SRC / crowdsourced testing / in-house enterprise red teams;
- Security assessments that must be "verifiable against acceptance criteria, reproducible and deliverable";
- Projects with a clear scope and testing window;
- Engineering teams that want to study autonomous agent orchestration, evidence governance and context economics;
- Single-machine / small-cluster deployments that do not want to bring in K8s, message queues or vector databases.

**Not a good fit:**

- Any online system without authorization;
- Commercial hosting that requires 24/7 multi-tenant SaaS isolation (it is currently a single-instance console);
- Pure-scanner use cases where you only want "enter a domain → get a scan report";
- Setups that need a native Windows server (use Docker Desktop / WSL2).

---

## Engagement discipline and safety boundaries

- **Authorization first**: you declare the scope (domains / IPs / company entities) when you create a task, the asset graph registers assets by scope,
  and the write-back guard intercepts out-of-scope writes at the data layer.
- **Minimum-harm verification**: SQL injection probes default to level 2 / risk 1 (read-only); file upload testing only verifies
  the capability and does not plant a backdoor; on a login surface, testing stops after at most 5 sets of default credentials fail; brute-forcing production systems with large wordlists is prohibited.
- **Approval gate**: destructive commands go through a three-layer gate (deny/judge/ask); changes to the platform's capability boundaries are handed to a human.
- **Retesting is manual only**: the platform never triggers any retest on its own; deterministic regression also only replays proof
  traffic that is already bound, and state-changing methods require an explicit `allow_write`.
- **Credential hygiene**: LLM keys / FOFA keys / proxy credentials go only into runtime configuration, never into the repository, reports
  or screenshots; exports and logs are sanitized.
- **Honest boundaries**: Program Profile hard constraints cover native HTTP only; egress and scope for Bash/MCP
  depend on prompts, host policy and operator self-discipline, and the platform does not present them as "already hard-limited".

---

## Development and contributing

```bash
./dev.sh    # backend (127.0.0.1:8787) + traffic proxy (127.0.0.1:8788) + front end next dev (:5173)
go test ./...   # full suite against PG (CI uses -p 1 to run serially and avoid cross-package deadlocks)
cd web && npx tsc --noEmit && NEXT_EXPORT=1 npx next build
```

- Backend: `go run ./cmd/pojun` (`-tags embedui` embeds the front end)
- Front end: `cd web && npm run dev` (`/api` reverse proxy with hot reload)
- Mock preview: `cd web && NEXT_PUBLIC_MOCK=1 npm run dev`

Evaluation:

```bash
go run ./cmd/pojun-maint bench validate
go run ./cmd/pojun-maint bench score --config config.json --scenario <id> --task <id>
go run ./cmd/pojun-maint bench compare --a a.json --b b.json
```

Project structure:

```
cmd/            Entry points (pojun main service / pojun-hostd privileged helper / pojun-maint maintenance tool)
agent/          Multi-agent layer: planner / worker / mainagent / domain tools (tools_*.go)
db/             PostgreSQL as the only store: schema.sql (idempotent migrations) + Stores for all tables
server/         HTTP service: routing / engine scheduling / Manager / sessions / reports / updates
intercept/      Intercept engine: rule matching → LLM judgment → allow/ask/deny
guard/          Tool-call approval gate (wires verdicts into the agent execution chain)
listener/       Callback receiver: catches reverse shells / OOB callbacks and keeps evidence
traffic/        MITM traffic recording proxy + egress proxy pool
vulnintel/      Vulnerability intelligence: NVD/KEV/GHSA/PoC/fast lane/asset linking/rate-limit gate
hosttools/      Host tool catalog (92 tools, grouped by attack surface)
hostd/          Privileged helper: resident root process on a unix socket, installs tools and runs privileged operations
llmpool/        LLM multi-channel round-robin pool: circuit breaking / failover
llmrec/         LLM request recording and token metering
report/         Report generation: Word export (hand-written OOXML, zero dependencies)
notify/         Notifications: DingTalk / Feishu / WeCom and more
evidence/       Evidence retention and versioning for findings
enrich/         Automatic asset enrichment: DNS / HTTP probing
eval/           Evaluation harness: scenarios, scoring, A/B comparison
telemetry/      OpenTelemetry: no-op by default, OTLP/HTTP when needed
selfupdate/     One-click self-update: check Release → verify → swap in
skills/         Built-in skills: vuln-hunting / redteam-ops / api-recon / …
web/            Next.js front end (embedded with go:embed after static export)
docs/           Design docs / deployment manual / capability comparisons
```

Issues and PRs are welcome: send bug fixes and documentation improvements directly; for a new feature, open an Issue first to discuss the use case and boundaries.

---

## Documentation index

| Document | Contents |
|---|---|
| [AI handover guide](../docs/AI-交接指南.md) | Map from mechanisms to code locations, release process, testing discipline, known issues and open directions |
| [01 Dual-graph architecture](../docs/01-双图架构.md) | Asset graph / exploration graph, anchors, schema migration design, list of invariants |
| [02 Engine and scheduling loop](../docs/02-引擎与调度闭环.md) | planner/worker orchestration and lifecycle |
| [03 LLM access layer](../docs/03-LLM接入层.md) | Channel routing, round-robin pool, circuit breaking, recording and metering |
| [04 Approval and intercept](../docs/04-审批与拦截.md) | Three-layer rules and the verdict chain, anti-injection boundaries |
| [Deployment manual](../docs/部署手册.md) | Deployment / upgrades / troubleshooting (a full record of pitfalls hit in real use) |
| [Security hardening for public deployment (2026-10-29)](../docs/公网部署安全加固-2026-10-29.md) | Security baseline for internet-facing deployments |
| [Red team capability building (2026-10-30)](../docs/红队能力建设-2026-10-30.md) | Kill-chain capability matrix / competitor comparison / roadmap |
| [Vulnerability discovery capability comparison](../docs/漏洞挖掘能力对比.md) | Item-by-item comparison with open-source peers |
| [Deep optimization plan (2026-10-31)](../docs/深度优化方案-2026-10-31.md) | Report quality × agent cognition × attack chains |
| [Model routing strategy](../docs/模型路由策略.md) | Models per role: strong reasoning for the planner / medium reasoning for workers / a cheap tier for the judge |
| [Peer comparison analysis (2026-11)](../docs/同行对比分析-2026-11.md) | Code-level study of 12+ peer projects and a list of ideas adopted |
| [CHANGELOG.md](../CHANGELOG.md) | Feature changelog, version by version |

---

## Attribution

This project was originally forked from the final release, v0.3.15, of the original author's project
[Autumn-27/ARTEX](https://github.com/Autumn-27/ARTEX) (the winning project of Baidu's "Agent+" attack-and-defense
challenge), which has since been deleted. The original author's code is kept in the git history as the starting point.

- **Kept**: the dual-graph architecture, planner/worker orchestration, the MITM traffic proxy, the approval gate framework and the base
  toolset. The original author's architecture is excellent, and the git history pays tribute to it;
- **Rebuilt**: all design documents, CI gates, dependency decoupling (norma SDK fork), Docker sources;
- **Independent evolution**: since v0.3.16, the maintainers of the upstream Pojun repository have made 900+ commits and added about 50,000 lines,
  covering the whole capability line: intelligence operations / goal gate / attack chains / execution surfaces / dedup and merging / evidence chain / skill system /
  context economics / evaluation and regression. There is no longer any code-level connection to the original project.

---

## License and disclaimer

### Open-source license

**AGPL-3.0**: derivative works (including network services) must also be open source. See [LICENSE](../LICENSE) for the full terms.

### Usage restrictions

**This tool is provided only for personal learning, code research and local technical validation. It must not be used to run actual tests against any online system or
website.** Permitted: reading and studying the source code, and validation in an isolated local environment. Strictly prohibited: scanning / probing / exploiting any
online system (whether authorized or not), real-world penetration or adversarial engagements, production use,
illegal intrusion and data theft.

Users must comply with all laws and regulations of their own country or region (including the Cybersecurity Law, the Data Security Law,
the Personal Information Protection Law and others). **Users bear all legal liability arising from their use of this tool.**

This project is provided "as is", without warranty of any kind. Downloading, installing or using it means you have read and agree to
all of the terms above.

---

## References

- [norma](https://github.com/Autumn-27/norma) — agent harness SDK (the multi-agent engine of this platform)
- [SecLists](https://github.com/danielmiessler/SecLists) / [nuclei-templates](https://github.com/projectdiscovery/nuclei-templates) — corpora and templates
- [FOFA](https://fofa.info) — asset mapping (built-in MCP preset)

<div align="center">

**Pojun** — finds the breach in your defenses, and proves it to you.

</div>
