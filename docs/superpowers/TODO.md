# TODO

## Cuby independence from Memmy

Memmy → Cuby data migration is explicitly out of scope: users install Cuby
fresh, and the two products must be able to run independently. The desktop now
ships one universal installer per platform/arch; legal/docs pages follow the UI
language. The remaining work to remove Memmy infrastructure dependencies:

- [ ] **Cloud service** — `CUBY_CLOUD_SERVICE` still points at
  `https://api.memmy.cn`. The backend cloud client, analytics transport, agent
  external API, and update checks all use it. Move it to the Cuby backend.
- [ ] **Online update channel (deferred)** — online upgrades are not used right
  now; users reinstall with the installer. When online updates are added, move
  `/api/memmy/desktop/latest` and the `platformType` keys to a Cuby namespace,
  and plan the transition for already-installed clients (keep publishing under
  the old keys, or force an update with `minSupportedVersion`).
- [ ] **Docs** — Memory documentation still links to `memmy.cn` / `memmy.bot`.
  Point it at the Cuby domains. The service and data agreements now ship as
  bundled local Markdown and no longer depend on remote URLs.

## App visibility by organization

Decided 2026-11-29. An app declares `access.organizations` in `app.json`:
`["*"]` (or the field missing) means any signed-in user, `["yeebo"]` means only
that organization, `[]` means effectively disabled. Matching is by organization
**name**, normalized (trim, case-folded), because the instance's numeric org id
changes per deployment and cannot be written into a static manifest. The
signed-in organization reaches the agent as runtime identity carried by the
`POST /api/apps` body — a claim from the renderer, treated as one: a wrong claim
hides apps, never reveals them, and the hardening path is main-process injection
(see below). An HTTP header was ruled out because organization names are not
ASCII-safe there.
Enforcement is one function called at three points: `summaries()`,
`startEntry()` (a hidden app is neither spawned nor gets tools registered), and
`openEntryPoint` / `callTool` / bridge. Filtering only in the sidebar hides the
row while leaving the process running and the tools exposed to the model.

- [ ] **Multi-organization accounts** — `provisionKey` takes `organizations[0]`
  (`cuberouter-account-service.ts:378`), and `AccountProfileView.organizationName`
  is a single value (`account-session-repo.ts:272`). Storage already accommodates
  more: `cloud_accounts.raw_profile_json` is free JSON and needs no migration.
  Multi-org needs a contract field, an active-organization selector, and per-org
  key/quota selection — not just a wider row. The reason this stays cheap is
  that app filtering reads one `identity` provider instead of the profile, so
  only that provider changes here.
- [x] **Account identity reaches the agent** — done 2026-11-29. `POST /api/apps`
  carries `{ identity }` in the same round trip as the list, so the agent applies
  it before answering (`handleAppsList` → runtime-control `action: "identity"` →
  `AppManager.applyIdentity`). One call, not two, because a separate "set
  identity" step leaves a window where the sidebar lists an app the account can
  no longer open. `GET /api/apps` still reads with the last applied identity.
  Login, logout, and organization switches all reload through it, since all three
  arrive as `accountUpdated`. A malformed body answers 400 instead of degrading
  to anonymous — a typo must not look like every scoped app disappeared.
- [ ] **The renderer's identity is a claim, not a fact** — accepted for now. If
  main can be the source, `CUBY_ACCOUNT_IDENTITY` at spawn plus the same control
  action after a change; main does not hold a backend connection today, so this
  is plumbing rather than a swap. The channel, the enforcement, and the manifest
  schema do not move. Blast radius until then: a local renderer sees another
  organization's app from the same package, whose data is already separated per
  organization on disk.
- [x] **`${APP_DATA}` is per app, not per organization** — done 2026-11-29.
  Organization-scoped apps resolve `${APP_DATA}` to
  `<app-data>/<organization>/<app-id>`; wildcard apps keep `<app-data>/<app-id>`,
  because splitting data for an app every organization sees only makes notes look
  deleted on an account switch. Switching identities tears down every app and
  restarts the visible set, since a server keeps the `APP_DATA` it was spawned
  with. Old transcripts lose their app cards after a switch by design — there is
  no view-record migration.
- [ ] **Organization rename** — name matching means a rename silently hides the
  app until every manifest is updated. Decide between warning at login and
  moving to a `nodeId:orgId` key.

## Syncing with upstream memmy-agent

Investigated 2026-12-10 against `https://github.com/MemTensor/memmy-agent`.
Two principles governed every conclusion: never break or delete existing Cuby
implementations, and never take a dependency on Memmy's cloud — Cuby is an
independent app that uses memmy-agent's *local* capabilities with its own
backend.

The fork point is `4da4f9e0` (2026-10-19), which lands **after v1.2.2 and
before v1.2.3**. That matters more than it first appears: Cuby has 412 commits
of its own since then, and upstream moved 3,244 files / +486,944 lines to
v1.2.9 over the same period. These are two product lines, not a lagging fork.

| Release | Date | Files | Insertions |
|---|---|---|---|
| v1.2.3 | 10-19 | 1,048 | +161,725 |
| v1.2.4 | 10-23 | 1,200 | +177,904 |
| v1.2.5 | 11-05 | 1,678 | +252,462 |
| v1.2.6 | 11-11 | 2,542 | +322,782 |
| v1.2.7 | 11-19 | 2,780 | +382,551 |
| v1.2.8 | 11-30 | 3,020 | +434,606 |
| v1.2.801 | 12-07 | 3,100 | +446,558 |
| v1.2.9 | 12-08 | 3,244 | +486,944 |

**Conclusion: stop syncing release by release.** Cherry-picking across this
divergence will hit conflicts on every patch, and most of what upstream ships
is not what Cuby is missing. Switch to pulling individual capabilities
vertically, each judged on its own.

### What Cuby already has (upstream adds reliability, not capability)

The most important finding of the whole investigation: **Cuby can already
operate the computer and the browser.** Upstream's 33,671 browser lines and
32,019 native computer-use lines are not filling a capability gap.

- **Browser** — `core/agent-runtime/tools/browser.ts` (807 lines) drives
  `@playwright/mcp@0.0.78` and registers 12 tools (`browser_navigate`,
  `browser_snapshot`, `browser_find`, `browser_click`, `browser_type`,
  `browser_select_option`, `browser_press_key`, `browser_wait_for`,
  `browser_console_messages`, `browser_network_requests`,
  `browser_take_screenshot`, `browser_resize`), with `browser-setup.ts` (441),
  `browser-preview.ts` (692) and `browser-preparation-wait.ts` (100) around
  it. That is complete web automation.
- **Computer use** — `tools/computer-use/managed-ocu-session.ts` drives the npm
  package `open-computer-use@0.3.5`, 9 tools (`list_apps`, `get_app_state`,
  `click`, `drag`, `perform_secondary_action`, `press_key`, `scroll`,
  `set_value`, `type_text`), instantiated at `core/agent-runtime/tools/mcp.ts:788`
  with permission preflight, guidance callbacks and an exclusive queue.
- **Upstream's native subsystem is the same code we already depend on.** Its
  README states the native code was imported from
  `iFurySt/open-codex-computer-use` tag `v0.3.5` — exactly our npm version,
  with an identical 9-tool set. Upstream inlined it and changed it over six
  releases. The differences are the bundle identifier (sharing the main app's
  identity so Accessibility / Input Monitoring / Screen Recording are granted
  once instead of twice), background operation without stealing focus, and
  observation-token binding that withholds an action when its target is gone.

So upstream's browser work splits into three layers Cuby lacks — an embedded
Electron browser panel (`embedded-browser-driver.ts`, 1,637), an external
Chrome/Edge MV3 extension (`background.js`, 2,386 plus relay and router), and
a 15-contract authorization layer. Only 22 files / +527 lines changed between
v1.2.4 and v1.2.9, which confirms the architecture settled in v1.2.3 and has
been maintained since. Each layer is a product decision, not a patch.

- [x] **Decided: do not port `native-computer-use`** — 2026-12-10. It is a
  fork of the package Cuby already uses, and adopting it means replacing the
  computer-use foundation, which breaks the first principle. The one benefit
  worth having separately is shared app identity (one permission grant instead
  of two): fork `iFurySt/open-codex-computer-use` v0.3.5, change the bundle
  identifier, sign it, and relax the hard check at
  `managed-ocu-session.ts:49` that demands "the unmodified Open Computer Use
  0.3.5 tool set". That is a small, logic-free change and a strict subset of
  the full port.
- [ ] **Browser authorization layer** — 15 `local-api-contracts/browser-*.ts`
  contracts plus three settings pages, roughly 2,500 lines, no Memmy cloud
  dependency. This is what stops an agent from acting on the user's browser
  without consent: site policies, per-task site permissions, read-only versus
  write CDP, download approval. Worth doing before Cuby exposes browser
  operation to users at scale, independent of which executor is used.
- [ ] **Embedded browser panel** — `embedded-browser-driver.ts` (1,637) plus a
  rewrite of `browser.ts` (+1,371/-43). A feature project, not a sync.
- [ ] **External Chrome/Edge driving** — requires shipping and maintaining an
  MV3 extension. Upstream's own forensics documents
  (`docs/investigations/2026-10-16-browser-first-connect-forensics.md` and
  three others) show first-connect, sleep/wake and false "not installed"
  reporting all bit them. Product and distribution decision first.

### computer-use MCP is on by default, with no gate

`MCPServerConfig` has no `enabled` field at all — only `enabledTools`, which
defaults to `["*"]`. Three independent paths install the server:

1. `App/memmy-agent/src/config/schema.ts:971-977` — the `pick` default.
2. `App/shell/desktop/src/main/runtime-services.ts:369-379` — written on first
   launch, guarded by `if (!existsSync(configPath))`.
3. `Migrations/src/migrations/v1.1.6/0001-add-open-computer-use-mcp.ts` — adds
   it to an existing config, with `createIfMissing: false` and an idempotent
   mutator that never overwrites a user's own entry.

Note that path 2 only covers fresh installs; path 3 is what covers upgrades,
and it lives in the separate `Migrations/` workspace package rather than in
agent or desktop code. An earlier pass of this investigation grepped only
`App/memmy-agent` and `App/shell/desktop`, missed it, and wrongly reported
that upgrading users could silently lose computer use.

### Migration runner semantics (easy to misread)

`Migrations/src/state-store.ts:200-215` — `isMigrationApplied` checks only
whether the state file already records that id and target. **It never compares
`introducedIn` against the running app version**; `introducedIn` is used solely
by `validateMigrationRegistry` to verify ordering. So a fresh v2.0.0 install,
whose state file is empty, is eligible for all nine inherited Memmy v1.x
migrations. Each was reviewed and is safe: four runtime-config migrations pass
`createIfMissing: false` and defer without writing state (so they stay
retryable), three workspace/DAG migrations scan directories that are empty on
a fresh profile, and `v1.0.7/0002` lacks `createIfMissing` — the writer
defaults it to `true`, so it could in principle create a config — but a
`databaseExists` guard at lines 46-50 returns `deferred` before it gets there.
`mutateRuntimeConfig` defaults to `createIfMissing ?? true`
(`runtime-config-writer.ts:346`), which is why that one guard matters.

- [x] **Pin fresh-install safety as a regression test** — done 2026-12-10.
  `Migrations/tests/fresh-install.test.ts`, 6 cases. Writing it corrected two
  wrong assumptions from the review above: the three workspace-scan migrations
  are *applied* with `scanned: 0` on an empty profile rather than deferred, and
  the YAML writer re-serializes (`type: "stdio"` becomes `type: stdio`), so the
  assertions compare parsed semantics instead of bytes. Full suite: 16 files /
  138 tests passing. The test also asserts no config, `app.sqlite`, `sessions`
  or `session-dag` is created, and that a user-authored computer-use server
  keeps its `command`, `args` and `enabledTools`.
- [x] **Add the missing `computer-use` skill** — done 2026-12-10.
  `App/memmy-agent/src/skills/computer-use/SKILL.md`. All nine tools were
  wired up but nothing taught the model when to reach for them, which was the
  single most concrete gap found. Written against Cuby's real tool names, not
  copied from upstream, whose version references `browser_list_tabs`,
  `browser_cdp_read`, `browser_auth_request`, `browser_site_permission`,
  `excel_live` and a `memmy_computer_use` prefix that do not exist here.
  Verified against the loader: skills are discovered by scanning for
  `SKILL.md`, `computer-use` is not in `DEFAULT_DISABLED_BUILTIN_SKILLS`, and
  the frontmatter has no `requires` or `manualOnly`, so it is enabled and
  reaches the skills summary by default.

### Computer History is macOS-only by design

`tools/computer-history/win/` contains only `.gitkeep`, which reads like a
broken Windows port but is not. Commit `6259dbc3` (2026-09-11) created it in
the same change that moved Computer History under `src/tools`, and says so
directly: "an empty `computer-history/win` held open for the Windows port".
The placeholder is whitelisted in `.gitignore` because `.*` would otherwise
drop the only file keeping the directory in the tree.

The feature is gated at five points: `platform.ts` hard-codes `darwin`,
`ComputerHistoryTool.enabled()` and three settings tools return false
elsewhere, two websocket routes answer HTTP 400, `skills.ts:16` filters the
skill out, and the frontend `computer-history-platform.ts` reads the Electron
host platform. Windows users see a feature that does not exist and is
deliberately hidden — a scope choice, not a defect.

- [ ] **Windows Computer History (not started, and compliance-sensitive)** —
  upstream v1.2.9 filled this in with 11 files / ~2,873 lines, limited to
  Windows 11 via `isWindows11()`. Its largest piece, `weixin_keys.py` (1,255
  lines), extracts WeChat's local database key. Reading a third-party app's
  stored data needs its own compliance review before it is even scoped. The
  pure-capability half (`win11-observer.ps1`, `app-icon.ps1`) could be taken
  without touching WeChat.

### Office: take the QA loop, not the plugin

Upstream's `plugins/office/` (v1.2.5, +7,676 lines) is the closest match to
"operate Office locally". The plugin itself is small and clean: `src/` is 875
lines (`main.mjs` 658, `cjk-fonts.mjs` 94, `process.mjs` 60, `delimited.mjs`
32, `execute.mjs` 31), and it has **no cloud dependency** — the only `http://`
strings in it are three OOXML namespace constants. Its entire host contract is
four environment variables: `MEMMY_PLUGIN_DATA_DIR`, `MEMMY_PLUGIN_INPUT_ROOTS`,
`MEMMY_OFFICE_TOOLS`, `MEMMY_OFFICE_TRACE`. Rendering uses portable LibreOffice
and Poppler pinned by SHA-256 (macOS 26.8.1.1; Windows 26.2.7 with Poppler
26.09.0), shipped as a separate artifact rather than inside the installer.

The cost is not in the plugin. **Cuby has no MPP plugin host at all** —
`App/backend/src/adapters/outbound/` has `agent-adapter/plugin-source.ts`,
which is unrelated, and none of `plugin-runtime`, `plugin-registry`,
`plugin-artifact` or `plugin-skill`. Upstream's host is ~4,457 lines of
production code plus 516 lines of contracts and three migrations
(`0026-plugin-host`, `0027-plugin-call-log`, `0029-plugin-uninstall-preferences`):
`command-adapter.ts` 1,156 (including the seatbelt and AppContainer sandboxes),
`plugin-mcp.ts` 375, `mcp-adapter.ts` 286, `plugin-artifact` 263,
`portable-installer.ts` 254, `runtime-host.ts` 247, `http-adapter.ts` 236,
`plugin-repo.ts` 226, `windows/Sandbox.cs` 203, and about 1,011 across twelve
smaller files.

**The reason the plugin cannot be lifted out on its own** is `execute.mjs`,
which is 31 lines and does this:

```js
const execute = new AsyncFunction("docx", "ExcelJS", "PptxGenJS", "JSZip",
  "PDFLib", "DOMParser", "XMLSerializer", "fs", "path", "workspace", code);
```

It compiles and runs JavaScript the model wrote, with `fs` and `path` in scope.
Upstream defends that with two layers: Node's permission model, and an outer OS
sandbox (`sandbox: z.enum(["required", "none"]).default("required")`, where
only a plugin holding a `requiredEntitlement` the account actually has can opt
out). Porting the plugin without the host means running model-generated code
unsandboxed — which is worse than not having the capability.

What the plugin genuinely adds over Cuby's existing skills is the **forced
visual QA loop**: `office_render` returns a page count and a revision,
`office_review_page` shows one rendered page as an image, and `office_deliver`
requires `revision`, `reviewedPages` and `reviewNotes`, with any edit
invalidating the prior review. The format knowledge itself is not new —
`plugins/office/scripts/build.mjs` generates its four skills by copying from
`../../App/memmy-agent/src/skills`, which is the directory Cuby already has.

- [x] **Port the QA loop into the four existing skills** — done 2026-12-10.
  Added a `## Delivery gate` section to `docx` (+20), `xlsx` (+28), `pptx`
  (+27) and `pdf` (+24); 99 lines added, nothing removed, frontmatter
  untouched. Four shared rules: render the file you intend to deliver and list
  the images; open **every** page image with `read_file` rather than inferring
  appearance from XML, extracted text or a neighbouring page; treat any edit as
  invalidating the previous review, since a local fix routinely reflows later
  pages; deliver only with no unreviewed page and no known defect. Each closes
  with the same rule — a missing renderer is never a passed check, so say
  plainly that visual QA was not performed.
  Per-format specifics: `xlsx` must render the *recalculated* file, because a
  render of the pre-recalculation workbook shows stale cached values and is not
  evidence, and reopening to confirm the original hash proves preservation, not
  appearance — both are required. `pptx` states that a
  `make_contact_sheet.mjs` contact sheet is an orientation aid only: it
  downsamples, so it cannot show clipped text, missing glyphs or contrast
  failures, and never replaces opening each page at full size. `pdf` has no
  `scripts/` directory and relies on system `pdftoppm`, so it also forbids
  installing system packages on the user's machine without asking.
  Verified that the loop is actually executable at the skill layer:
  `read_file` accepts images (`filesystem.ts:14` `IMAGE_EXTS` covers
  `.png/.jpg/.jpeg/.gif/.webp`, converted to a base64 `image_url` at lines
  653-657).
- [x] **Ship the Office skills enabled** — done 2026-12-10. Three separate
  layers kept them out, not one flag:
  1. `copy-build-assets.mjs` filtered `docx`/`pptx`/`xlsx` out of the
     `src/skills` → `dist/skills` copy and deleted any earlier output.
  2. `skills.ts` listed the same three in `DEFAULT_DISABLED_BUILTIN_SKILLS`,
     which `listSkills` and `loadSkill` both consult. The constant stays as an
     empty set rather than being deleted, so the mechanism is still there.
  3. All four `electron-builder*.yml` carried `!dist/runtime/.../skills/{docx,
     pptx,xlsx}` exclusions, and the staging guard
     `check-office-slim-assets.mjs` failed the build if any of them appeared.

  All three are now open. The copy step still clears `dist/skills/<skill>`
  before copying, because `cpSync` merges: without that, a file dropped from a
  skill would linger in `dist` from an earlier build. The guard survives but
  now checks only `dist/extra-dependencies/{office,docx}-rendering`, and the
  builder configs keep the same two renderer exclusions.

  This is a real capability gain, not a formality: the scripts only need
  dependencies the agent already declares (`exceljs`, `jszip`, `pngjs`,
  `@xmldom/xmldom`, `pptxgenjs`), and 30+ of the 49 Office scripts are pure
  OOXML work. Verified end to end from `dist/skills`: `inspect_workbook`,
  `check_workbook` and `check_formula_rules` read a generated workbook with a
  formula and report correctly. Tests updated where they pinned the old
  behaviour: `build-assets.test.ts`, `office-skills.test.ts`,
  `skills-loader.test.ts` (now asserts the three are listed, loadable,
  reachable via `$name` and present in the summary) and
  `tests/office-slim-assets.test.ts` (11 cases).
- [x] **System renderer fallback (no distribution needed)** — `render_docx.mjs`,
  `render_with_office.mjs`, `make_contact_sheet.mjs`, `office_convert.mjs` now
  fall back to a LibreOffice/Poppler installation already on the machine after
  every bundled root is rejected. Standard application directories come first
  (`/Applications/LibreOffice.app/Contents/MacOS`, `%ProgramFiles%\LibreOffice\program`,
  `/usr/lib/libreoffice/program`), then `PATH`; the chosen engine is printed or
  returned in `renderer`, so a system install is never a silent substitution.
  A partial install reports the missing tool: LibreOffice alone converts to PDF
  but cannot rasterize pages without Poppler. The shared resolver is duplicated
  per skill (`scripts/lib/system-renderer.mjs`) because each skill directory has
  to stay self-contained; `tests/skills/system-renderer.test.ts` fails if the
  copies drift.
- [ ] **Bundle the LibreOffice/Poppler payload (still open)** — the delivery
  gate remains unsatisfiable on a machine with neither LibreOffice nor Poppler.
  `extra-dependencies/office-rendering/<platform>-<arch>` is a 14 KB manifest
  with empty `sha256`/`toolVersions`, and nothing in this repository populates
  it: upstream `plugins/office/README.md` describes a Host-side runtime
  installer (`/api/v1/plugins/office/runtimes/<target>`, size + SHA-256 + per-file
  manifest, atomic cache, system installs preferred) that belongs to the MPP
  plugin host, which Cuby does not have. Deciding to provision means choosing
  between a per-platform build job (~300 MB portable LibreOffice + Poppler,
  Windows needs the LibreOfficeKit bridge) or a second downloader. Until then,
  docx/xlsx/pptx work ends at create/edit/audit, `pdf` uses system `pdftoppm`,
  and users who installed LibreOffice + Poppler get real visual QA for free.
- [ ] **MPP plugin host (only if the full Office engine is wanted)** — a
  feature project, not a sync. Two decisions gate it: whether to accept both a
  macOS seatbelt and a Windows AppContainer sandbox implementation, and how to
  distribute the LibreOffice runtime (upstream keeps it out of the installer
  and downloads it on plugin install). Note that `plugin-runtime` is generic
  infrastructure — upstream's TeX Live plugin uses the same host — so it is
  worth building for its own sake if a plugin surface is on the roadmap.
  Migration numbering needs care: Cuby's own migrations already reach `0032`.

### Housekeeping

- [x] **`AuthKey_VP2H7CZR27.p8` is still untracked** — resolved 2026-12-18: the
  stray root copy was moved into `.tmp/signing-credential-backup-20261218/`,
  `Mac软件打包/` is the single canonical location, and `.gitignore` covers
  `*.p8` / `*.p12` / `signing.env` anywhere in the tree (no tracked signing
  files: `git ls-files` returns none).
