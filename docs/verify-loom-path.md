# Loom-path checklist

This checklist walks through the demo path by hand. Use it at each milestone and before recording the Loom.

Run on the deployed URLs: app https://genesis-app-builder-989e5.web.app

## Before you start

- A fresh email address for sign-up.
- A HighLevel admin login for the sandbox agency (sub-account "Genesis Test Location").
- A second browser tab.

## Steps

1. Open the app URL while signed out. Expect: you are redirected to the login page.
2. Sign up with the new email and a password. Expect: you land on the dashboard. It shows "Signed in as <email>", "Connected sub-accounts: Not connected", and an empty Projects card.
3. Refresh the page. Expect: you are still signed in and on the dashboard.
4. Click "Connect a sub-account". Expect: HighLevel's sub-account picker opens. Log in as admin, choose "Genesis Test Location", and allow access. Expect: you are back on the dashboard with a "Connected: Genesis Test Location" message and a "connected" badge.
5. Click "New project". Expect: a dialog with a name field, a description field, and a sub-account dropdown with nothing selected. The Create button is disabled until you enter a name and choose a sub-account.
6. Create a project named "Contact dashboard" for "Genesis Test Location". Expect: it appears in the Projects list within a couple of seconds, with the sub-account badge, and without a reload.
7. Rename the project. Then switch to the second tab. Expect: the new name shows in both tabs without a reload.
8. Click the project name. Expect: the workspace opens with three panels (chat, code, preview), the project name and the sub-account badge in the top bar, and the two starter prompts in an empty chat.
9. Type the prompt "build a contact dashboard with search and a list of upcoming appointments" and press Send. Expect: the stage stepper moves through the stages with a running timer; the plan card appears and ticks off its files; code streams into the editor tab by tab; the editor can't be typed in while this happens. At the end a summary card lists the changed files and scopes, with status `completed`.
10. Open `src/App.vue`, change a line, and press Ctrl+S (Cmd+S on a Mac). Expect: the unsaved dot appears while editing and goes away after saving. Send is disabled with "Save or discard your changes first" while the edit is unsaved.
11. Refresh the page. Expect: the edit is still there, and the chat still shows the prompt and the summary.

## Coming in later slices (added as they land)

- Open the preview. Expect: real contacts and upcoming appointments from the sandbox sub-account. (S8)
- Restore an earlier snapshot. Expect: the earlier version comes back, and a new snapshot is added. (S8)

## Record results

For each run, note:

- Date.
- Commit SHA of the deployed build.
- Pass or fail for each step, with a short note on any failure.
