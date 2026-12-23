# dsh-llm-deveco

Use the free **DevEco Code** model (Huawei) inside DeepSeek Harness — today the channel serves `DeepSeek-V4.1-Flash-1017`, on your own Huawei account, with no API key to copy around.

The plugin does two things:

1. **Hosts the DevEco OAuth proxy.** `proxy/` is a small loopback HTTP proxy that speaks OpenAI Chat Completions and (optionally) Anthropic Messages, signs its requests with the Huawei account token, and refreshes that token by itself. It listens on `127.0.0.1:17128` by default.
2. **Registers the `deveco-code` provider** in the host, pointing at that proxy, and keeps the model list in sync with whatever the proxy advertises.

Everything is local: the proxy only listens on loopback, and no traffic goes anywhere except DevEco's own API.

## DSH compatibility

`engines.dsh` declares the host releases this bundle supports: `>=0.1.7-rc.1 <0.5.0-0`. It is verified against **DSH `0.4.0-alpha.1`** (`@deepseek-ai/dsh-llm` / `dsh-llm-pi-ai` `0.4.0-alpha.1`, pi-ai `1.11.0`): `PiAiAdapter` still reads `profiles()`, `auth`, and `resolveApiKey(provider, profile)`, and the provider is registered through the unchanged `ctx.llm.registerAdapter()` / `ctx.llm.registerConfigurableProviders()` surface. The 0.4.0 breaking changes (agent carrier, auxiliary-model settings, `ctx.on()` options, jobs, workspaces, schedules, pi-ai's catalog data) do not reach this plugin's provider route.

## Install

1. Install this folder as a DSH bundle — in DSH Desktop open *Plugins → Add plugin*, or from a terminal:

   ```bash
   dsh plugin --profile <profile> add https://github.com/ocren0/dsh-llm-deveco
   ```

   (`<profile>` is the profile your DSH instance actually uses, e.g. `desktop`.)
2. Restart DSH so the host loads the plugin.
3. Sign in once — see below.

The bundle inserts one Loader entry:

```yaml
- insert:
    - id: dsh-llm-deveco
      name: dsh-llm-deveco
```

## Sign in

Open **http://127.0.0.1:17128/v2/login** in any browser and complete the Huawei account flow. The proxy stores the token itself and renews it before it expires, so this is a one-time step; `http://127.0.0.1:17128/v2/status` shows the session state (`logged_in`, `user`, `expires_in_ms`).

Check the provider is live with:

```bash
curl http://127.0.0.1:17128/v2/models
curl http://127.0.0.1:17128/v2/chat/completions \
  -H 'content-type: application/json' \
  -d '{"model":"DeepSeek-V4.1-Flash-1017","messages":[{"role":"user","content":"hi"}]}'
```

Then pick **DevEco Code** in the model picker.

## Configuration

All keys are optional — the defaults are what you want on a normal machine.

```yaml
- id: dsh-llm-deveco
  config:
    port: 17128          # preferred proxy port
    extraPorts: 2        # if taken, also try 17129, 17130
    reuseExisting: true  # reuse a healthy proxy already listening, never stop one we did not start
    displayName: DevEco Code
    modelIds: []         # restrict to these ids; empty = everything the proxy lists
    refreshMinutes: 10   # re-read /v2/models this often; 0 disables
```

Behaviour worth knowing:

- **Port already in use.** If a healthy DevEco proxy already answers on the port (which is the case when you also run the proxy by hand), the plugin reuses it and leaves it alone on shutdown. If the port is owned by something else, it walks up through `extraPorts` and starts its own proxy on the first free port.
- **Model catalog.** Read from the proxy at startup and re-read every `refreshMinutes`. A proxy with no DevEco session answers `/v2/models` from the static list it was built with, not from the channel, so while no account is signed in the plugin shows its own built-in catalog (`DeepSeek-V4.1-Flash-1017`) and only trusts the proxy once `/v2/status` reports `logged_in: true`. If the proxy cannot be reached at all, the plugin keeps the catalog it has and logs a warning rather than emptying the picker.
- **No credentials in DSH.** The provider hands the proxy a constant placeholder key; the real token never leaves the proxy's own storage.

## Where the token lives

The proxy keeps its session in `<opencode config dir>/deveco-oauth/jwt.json`, a mode-0600 JSON file. The directory is `$OPENCODE_CONFIG_DIR` when set, otherwise `$XDG_CONFIG_HOME/opencode`, otherwise `~/.config/opencode` — so on Windows it lands in `%USERPROFILE%\.config\opencode\deveco-oauth\jwt.json`. Deleting that file logs you out; `/v2/logout` does the same thing politely.

## Notes

- This is an **unofficial** integration. It uses the same endpoints the DevEco Code assistant uses, under your own account and its free quota. Rate limits and quotas are whatever Huawei applies; treat heavy automation as your own risk.
- The proxy is vendored from [`@wanghui-code/deveco-oauth`](https://www.npmjs.com/package/@wanghui-code/deveco-oauth) (MIT); `index.js` is the DSH side that hosts it and registers the provider.
- The plugin's model descriptors declare text-only models without reasoning-effort support, whatever the upstream model offers; tool-call round-trips are passed through as the proxy normalises them.

## Import DevEco sessions

DevEco Code keeps transcripts in `~/.local/share/deveco/deveco-stable.db` (opencode-style SQLite: `session` / `message` / `part`), while DSH stores a session as an event log at `~/.dsh/sessions/<workspace-key>/session-<uuid>/session.v4.jsonl.zstd`. `tools/import-deveco-sessions.mjs` converts the former into the latter: one DSH session per DevEco session, one turn per user message, one step per DevEco assistant message.

```bash
node tools/import-deveco-sessions.mjs --list        # what exists, what is already imported
node tools/import-deveco-sessions.mjs --dry-run     # print the files it would write
node tools/import-deveco-sessions.mjs               # import everything (default)
node tools/import-deveco-sessions.mjs --session ses_xxx   # one session, repeatable
node tools/import-deveco-sessions.mjs --force       # re-import, overwriting the same DSH session
node tools/import-deveco-sessions.mjs --force --keep-reasoning --tool-output-chars 100000   # full-fidelity rewrite
```

Conventions:

- **Needs Node ≥ 22.5** — the script opens DevEco's database read-only through the built-in `node:sqlite`, with no dependencies, and never writes to it.
- **Tool calls become text.** DevEco tool parts carry no DSH replay state, so each call renders as `🔧 **tool** — description` plus fenced command/output (`--tool-output-chars`, default 1200); reasoning parts are dropped by default (no replay state, `--keep-reasoning` keeps them as text), and patch parts become a one-line file list.
- **Re-runnable.** `~/.dsh/deveco-session-import.json` maps DevEco session ids to DSH session ids: unchanged sessions are skipped, and when DevEco has talked a few more turns only those new turns are **appended** to the DSH session (sequence continues, history untouched), while `--force` rewrites the whole log under the same DSH session id. So continuing the conversation in DevEco is fine — run the script again to top it up — but close that session in DSH before a `--force` rewrite, or the app's in-memory state will disagree with the file.
- **Full fidelity is opt-in.** The defaults keep the log readable, so long tool output is clipped at 1200 characters and reasoning is dropped. To re-import existing sessions with the complete transcript, run `--force --keep-reasoning --tool-output-chars 100000` (any limit above the longest real output behaves the same); patch file lists are always capped at a short preview.
- **Titles end in `(DevEco)`** so they are easy to tell apart from native DSH sessions.
- Imported messages are attributed to a model of the `deveco-code` provider, so continuing the conversation in DevEco Code keeps the context coherent.

### Verify an import

`tools/verify-deveco-import.mjs` uses `deveco export <sessionID>` — DevEco's own JSON export — as an independent reference and checks that every text block, reasoning block and tool output of every assistant message appears **verbatim** in the imported DSH log:

```bash
node tools/verify-deveco-import.mjs                        # every entry in the import manifest
node tools/verify-deveco-import.mjs --session ses_xxx      # one session
```

It exits non-zero on any loss, so it doubles as a check after changing the importer.

## Development

- `index.js` — provider registration, proxy lifecycle and the `Config` schema.
- `lib/catalog.js` — dependency-free helpers: catalog parsing, port candidate order, model descriptors and single-flight refresh.
- `test/catalog.test.mjs` — `node:test` coverage for those helpers.
- `proxy/` — vendored DevEco OAuth proxy (`@wanghui-code/deveco-oauth`, MIT); its own `package.json` and built `dist/` are self-contained.

Run the tests with plain Node (>= 20.11, no install step needed):

```bash
npm test
```

## License

MIT
