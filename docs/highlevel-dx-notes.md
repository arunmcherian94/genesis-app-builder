# HighLevel developer-experience notes

Things noticed while building against HighLevel's developer platform (December 2026), with a suggestion each.

- **`version_id` is required for draft apps.** Without it on the authorize URL, the install page shows "Please login to HighLevel to continue" forever, even when logged in. *Suggestion:* document it in the OAuth guide, or show a clear error.
- **The authorize URL isn't documented in full.** The guide says to copy the Installation URL but doesn't list the host and query parameters. *Suggestion:* a reference for the authorize URL.
- **Redirect URL required even for a private draft.** The Auth page won't save without one, although the docs say it's needed before going public. Redirect URLs containing "highlevel" are rejected. *Suggestion:* say both in the docs.
- **`Version` header ambiguity.** Reference pages list `v3`; guide samples send `2021-07-28`. (`v3` worked on every operation we used.) *Suggestion:* one recommended value for new integrations.
- **The token endpoint's errors aren't standard OAuth.** Always `401 {"error":"UnAuthorized!", "error_description": ...}`, and the reference says form-encoded while the guide sends JSON. *Suggestion:* standard `invalid_grant` / `invalid_client` codes.
- **Refresh-token rotation differs from the docs.** A refresh token that was already used worked again about a minute later. That's probably a grace window, but it isn't documented. *Suggestion:* document it, since concurrent-refresh designs depend on it.
- **Install dead ends.** Cancel on the install screen goes to the Marketplace list, not to the redirect URI with `error=access_denied`. A non-admin user is stopped with "Only subaccount admins can authorize apps!" and has no way back. In both cases the app never learns what happened. *Suggestion:* redirect with an OAuth error.
- **The scopes picker** shows "11 scopes selected" but not which ones. *Suggestion:* a "Selected" filter.
