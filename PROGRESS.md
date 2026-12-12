# Progress

- [x] F0 Foundation: Rust binary, store, tests
- [x] F1 Accounts and wrap: add/ls/use/rm/run/picker, provider table
- [x] F2 Native: pi per account, shared sessions, /account, guard, notify, usage
- [x] F3 Usage and history: local aggregation, vendor quota best-effort, resume
- [x] F4 Skills: add/ls/rm/sync via ~/.agents/skills
- [x] F5 Vim plugin at repo root
- [x] F6 Release configuration: cargo-dist workspace + GitHub workflow
- [x] Guard scan + multi-agent team runs (lanes, checkpoint, fresh verifier)
- [ ] Publish: GitHub repo, Homebrew tap, crates.io (owner accounts required)
- [ ] Verify on real machines: two-account Muse OAuth [?], Copilot
      simultaneous two-account use [?], pi extension API version pin


## 2026-12-12 multiple Muse login (this VM)

- Muse Code 1.4.28-R10562.1 installed from official launcher + channel manifest supplied by owner; Linux binary SHA-256 verified against release manifest.
- `api.meta.ai` is blocked from this VM shell/browser, so launcher auto-update is disabled (`MUSE_NO_AUTO_UPDATE=1`) and `muse usage` refresh fails transiently here.
- Device-code OAuth completed for both `muse-office` and `muse-private`; tokens differ, stored 0600 in each isolated `config/muse/auth.json`. `scripts/muse-device-login.py` reproduces the flow when binary polling cannot reach the token endpoint. Note: unset `ALL_PROXY`/`all_proxy` for the muse binary in this VM.
- Remaining verification: run `origz muse-office -- usage --json` and a model turn on a network where `api.meta.ai` is reachable (owner machine) to confirm the minted inference key step.
