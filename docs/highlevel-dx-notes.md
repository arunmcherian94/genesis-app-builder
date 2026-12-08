# HighLevel developer-experience notes

Things noticed while building against HighLevel's developer platform (December 2026), each with a suggestion.

## OAuth and install flow
- **`version_id` is required for draft apps, but the docs' authorize URL leaves it out.** Without it the install page loops on "Please login to HighLevel to continue", even when logged in. *Suggestion:* add it to the documented URL, or show "unknown app version" instead of the login prompt.
- **Cancel doesn't return to the app.** Cancel on the install screen goes to the Marketplace app list instead of `redirect_uri?error=access_denied` (RFC 6749 §4.1.2.1), so the app never learns the user cancelled. *Suggestion:* redirect with the standard error.
- **Non-admins hit a dead end.** A non-admin user is stopped on HighLevel's page ("Only subaccount admins can authorize apps!") with no way back to the app. Which roles can install isn't documented either. In practice: an agency admin, or a sub-account admin for their own sub-accounts. *Suggestion:* redirect with an OAuth error, and add one line on roles to the docs.
- **Scope mismatches fail late.** Scopes live in two places, the app settings and the authorize URL, and a mismatch only fails after picking a sub-account ("Invalid scope(s)"). *Suggestion:* validate before the picker, or default to the app's registered scopes.
- **The Login button** on the authorize page opens HighLevel in a new tab and never returns to the flow. *Suggestion:* log in inline and continue.
- **Token endpoint errors aren't standard OAuth.** They're always `401 {"error":"UnAuthorized!", ...}`, so clients must parse free text to tell a dead refresh token from a misconfigured app. *Suggestion:* the standard `invalid_grant` / `invalid_client` codes (RFC 6749 §5.2).
- **Refresh-token rotation differs from the docs.** A used refresh token worked again about a minute later. That's probably a grace window, but it isn't documented. *Suggestion:* document it, since concurrent-refresh designs depend on it.

## Docs
- **The authorize URL isn't documented.** The guide says "copy the Installation URL" but never lists the host or the query parameters. *Suggestion:* a reference for the authorize URL.
- **Contradictions between reference and guides:**
  - The token endpoint reference says form-encoded; the guide's sample sends JSON.
  - The `Version` header: reference pages list only `v3`, while the guides use `2021-07-28`. `v3` worked on every operation we used.

  *Suggestion:* align the samples, and add one "which version to send" note.
- **The docs are hard for tools to read.** `highlevel.stoplight.io` pages return an empty body to non-browser clients, which also affects AI assistants; marketplace.gohighlevel.com/docs works. *Suggestion:* server-render the docs, or link the readable copy.
- **Good:** single-use, rotating refresh tokens are clearly documented, which made the single-flight refresh design obvious.

## Developer portal and sandbox
- **New sandbox sub-accounts have no favicon**, so the browser tab icon is blank and several HighLevel tabs are hard to tell apart. *Suggestion:* a default favicon (the HighLevel logo or the sub-account's initials).
- **The sandbox agency dashboard stayed greyed out** after creation until a page refresh. *Suggestion:* fix the overlay.
- **The scopes picker** shows "11 scopes selected" but not which ones. *Suggestion:* a "Selected" filter.
- **A redirect URL is required to save even a private draft app**, though the docs say it's needed "before making your App public". Redirect URLs containing "highlevel" are rejected. *Suggestion:* allow saving without one, and document both rules.
- **Sandbox limits aren't documented.** In practice: one sandbox per developer account (the Create button disappears), 2 sub-accounts, 6 months, and no documented way to delete or reset it. *Suggestion:* document the limits and allow a reset.
- **"Connected apps" shows at agency level.** The Testing page lists "Connected apps: Genesis" for the agency, while installs are per sub-account. *Suggestion:* show installs per sub-account.
