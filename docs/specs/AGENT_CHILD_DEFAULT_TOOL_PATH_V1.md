---
spec_id: AGENT_CHILD_DEFAULT_TOOL_PATH_V1
status: accepted
spec_kind: implementation
authority_level: governing_spec
implementation_authority: contracts
scope:
  - Default executable lookup for ordinary macOS DSH children after helper identity drop
governed_by:
  - AGENT_CORE_HARDENING_PROGRAM_V1
  - AGENT_PROCESS_LIFECYCLE_HARDENING_V4
  - DSH_NATIVE_ARM64_RUNTIME_V1
external_authorities: []
supersedes: []
superseded_by: null
owners: [mayf3]
---

# Default search path for optional Agent commands

This contract covers Core's macOS helper launch of an ordinary DSH child.
Implementation requires this accepted contract on main. No installation or release is authorized.

At Core `c08f61328`, the [launch template](../../scripts/production-runtime-launchd.mjs)
sets `/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin`. The [helper](../../scripts/dsh-agent-spawn-helper.c)
inherits it. On arm64 with Homebrew ripgrep installed, bare `rg` failed with
`ENOENT` under that path and succeeded with `/opt/homebrew/bin` appended.
Harness `514ab7b002` native `glob` selected the packaged binary by absolute
path and succeeded in both runs. A bare-command test cannot establish glob recovery.

## Contracts

- **CTR-ACP-001** Only after clearing supplementary groups, dropping GID and UID
  and verifying both real and effective IDs as 502/20 may the helper append
  `:/opt/homebrew/bin` to the exact default above for the ordinary child.
  Keep every other PATH unchanged, including absent, empty and custom values.
  If the change fails, report failure without executing the target.
- **CTR-ACP-002** Preserve direct `execv`, target and argv, identity checks,
  parent and privileged environments, native tool permissions and non-helper
  launches. The user-writable directory is for optional child commands only.
  Required runtime binaries remain subject to CTR-ARM-003/004. Never use
  this lookup to select Node, the Harness entrypoint or a packaged tool.

## Acceptance

- **ACC-ACP-001** For CTR-ACP-001, compile the helper in isolation. Record
  the post-drop child PATH and bare-command result with and without Homebrew
  installed. Require the exact suffix once, earlier commands retaining priority,
  ordinary missing-command failure without the binary, and unchanged custom,
  empty, absent and already-extended inputs.
- **ACC-ACP-002** For both contracts, trace identity and environment operations
  in a nonprivileged test double. Reject any earlier PATH change or execution
  after failed identity checks or PATH update. Verify the parent is unchanged,
  the original executable and arguments are preserved and non-helper launches
  are unchanged. Before claiming installed behavior, separately verify the
  actual helper digest and post-drop probe under authorized isolation.
