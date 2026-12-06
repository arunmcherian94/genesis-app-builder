# Git hooks

`pre-commit` scans the staged changes for secrets and blocks the commit if it finds any.

## Setup (once per clone)

```sh
git config core.hooksPath .githooks
```

Git does not run hooks from a committed folder by default, so every clone has to run this once.

## What it checks
- With [gitleaks](https://github.com/gitleaks/gitleaks) installed (`brew install gitleaks`), it runs gitleaks on the staged changes.
- Without it, a built-in scan checks the added lines for Anthropic API keys, Google API keys, private-key blocks, and quoted or env-style `secret`/`token`/`password`/`api_key` assignments.

Matched values are never printed. GitHub push protection is a second layer on the server side.
