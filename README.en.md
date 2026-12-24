# dsh-gpt-yulia

Select **ChatGPT (Yulia)** in DeepSeek Harness (DSH) to use the models exposed by your local Codex ChatGPT sign-in. The provider ID is `chatgpt-yulia`. You can keep the original plugin enabled.

## Setup

1. Use Node.js 20.12+ and a Codex version that supports isolated dynamic tools. Windows testing included Codex CLI 0.179.0. The 1.2.1 network and quota checks used 0.180.0-alpha.5.1.
2. Sign in to ChatGPT in Codex. You can check the session with `codex login status`. API key accounts are rejected.
3. In DSH Settings → Plugins, add the absolute path of the repository root, enable the plugin and hot reload.
4. Pick a model under ChatGPT (Yulia). The ChatGPT subscription panel refreshes the catalog and quota windows. The badge shows remaining quota for this provider.

The adapter talks to the local Codex app server over stdio. It uses ephemeral threads and requires confirmation of tool isolation. DSH owns approvals, execution and durable history. After a restart, history rewrite or model switch, the adapter replays the supplied transcript and available images within an estimated token budget. Oversized requests fail explicitly. The adapter advertises 90% of the measured model window to leave room for DSH compaction.

Compaction buffers and checks a structured final answer before emitting any text. The adapter rejects invalid summaries and rebuilds threads after Codex reports internal compaction. Existing corrupted checkpoints are not rewritten. Transient failures can trigger one retry before any output or tool handoff. Matching completed actions are guarded during cold replay. No guarantee is possible for missing history or semantically equivalent operations with different arguments.

Optional settings live in `~/.dsh/dsh-gpt-yulia.local.json`. Copy the [example](dsh-gpt-yulia.local.example.json) and hot reload after changes. Use `DSH_GPT_CODEX_BIN` for an explicit executable and `DSH_GPT_LOCAL_FILE` for a different settings file. Network modes include `inherit` (default), `direct`, `custom`, `clash_shared` and `clash_isolated`. Isolated mode can fall back to a shared Clash port. See [the Chinese guide](README.md) for details.

The subscription panel reuses ACP's diagnostic card and collapsible sections. Codex plan identifiers `pro` and `prolite` display as ChatGPT Pro. A weekly-only response produces one full-width quota card. A five-hour card appears only when Codex reports that window. Missing limits remain unknown and a reported 0% remains visible.

Expand the proxy section to change modes, adjust the first response timeout, sync local nodes, test latency, drag nodes into priority order or switch the isolated node. Only the isolated sidecar can switch nodes automatically. Changes to the mode and priority save immediately. Custom addresses require explicit saving. Proxy credentials are masked in the panel and stored locally in the settings file. Set `autoRepair` to `false` to disable the single retry. The default thread limit is 12 and `queueTimeoutMs` defaults to 0.

Set `proxy.isolated.allowSharedFallback` to `false` to require a verified isolated node. When the active node cannot be verified, the gateway refuses new requests. Shared fallback is enabled by default. Global mode follows the selected GLOBAL chain and rejects direct, blocked and unverified exits. Shared mode also supports a SOCKS5-only listener. With `proxy-providers`, update any local provider cache in Clash before syncing the isolated copy.

You can run diagnostics or repair while the status check is pending. After three seconds the panel offers the first enabled alternative on an isolated route, if available. Choosing it saves the new preference. The panel stops waiting for a status response after 25 seconds and lets you refresh again.

The initial account lookup has a six-second timeout. With both `autoRepair` and `proxy.isolated.autoFailover` enabled, an idle plugin can try one reachable alternative after a connection timeout or interruption. An explicit repair can also try a backup when automatic failover is enabled. These changes last for the current run and preserve the saved preference. After login the model catalog and quota load in parallel. A missing quota, rate limit or invalid login alone will never trigger a switch.

Switching nodes cancels stale account, model and quota lookups. Active turns and pending tools block changes. The first response timeout remains adjustable when automatic retry is off.

The default `inherit` mode preserves the local Codex network settings. Other modes disable system proxy fallback for the plugin's child process. Gateway modes restrict `NO_PROXY` to loopback addresses. If Codex would overwrite the route using proxy settings in `$CODEX_HOME/.env`, the plugin creates a private temporary subdirectory under the original Codex home. It links the login, lock, configuration and instruction files and leaves the original `.env` alone. Other variables from that file must be supplied through the DSH environment. If file symlinks are unavailable or login uses only a keyring, choose `inherit` to avoid this conflict. Normal shutdown removes the temporary directory. Never share residual `dsh-gpt-yulia-*` directories after a forced exit.

On replay the adapter preserves the order of text and images within each message. The initial window estimate is 128,000 tokens. The optional `contextWindow` limits the window reported to DSH and cannot increase the input budget.

Run `npm test` offline. Use `npm run test:dsh:offline` with an installed DSH runtime and mock Codex. For custom paths set `DSH_LIB` to the unpacked `@deepseek-ai` directory or `DSH_ASAR` to the desktop archive. The archive loader uses Node's module hooks and was tested with Node 24.15.0 on Windows.

Run `npm run test:soak:offline` for simulated tool rounds and `npm run test:mihomo:local` to exercise the installed core with local fixtures. Optional live scripts consume ChatGPT quota. Use `npm run test:real` for the adapter, `npm run test:dsh` for an isolated DSH runtime, `npm run test:summary` for compaction, `npm run test:long` for 262 KB of history, and `npm run test:soak` for concurrent tool rounds.

Derived from [dsh-acp-yulia](https://github.com/jiangxian349/dsh-acp-yulia/tree/3e345483a6c204970bd6851df9aa3cc79adf97b5) and [dsh-antigravity-acp](https://github.com/angusggsimid/dsh-antigravity-acp). [MIT license](LICENSE).
