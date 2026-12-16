<p align="center">
  <img src="assets/octopulse-readme.png" alt="Octopulse octopus logo" width="280">
</p>

# Octopulse

A Linux desktop app for tracking GitHub pull requests through a local web interface and desktop notifications.

Keep up with your PRs and review requests, check reviews and CI, and get notified about noteworthy activity.

![Collage of Octopulse screenshots](assets/screenshots/collage.png)

## Install

Requires Linux, Node.js 24+, npm, systemd user services, and a desktop session with D-Bus for desktop notifications and tray integration.

From a checkout:

```sh
npm ci
npm run user-service:install
systemctl --user enable --now octopulse.service
```

The installer preserves existing files. Open [127.0.0.1:3000](http://127.0.0.1:3000) and use **Settings** to add a GitHub token with access to the repositories you want to monitor.

Alternatively, provide `GITHUB_TOKEN` in the service’s environment; a token saved in Settings takes precedence. Saved credentials are stored locally without encryption.

The service runs from this checkout using the current Node executable. After updating the checkout, use `npm run user-service:restart` to rebuild and restart an existing managed installation.

## Use

Open [127.0.0.1:3000](http://127.0.0.1:3000) in your browser.

Octopulse automatically discovers your open PRs and PRs requesting your review.

- Switch between **My PRs**, **Needs My Review**, and **Review Requests**, and filter by tracking status, PR state, or repository.
- Check reviewers under **Review** and CI and merge blockers under **Status**. Expand a PR for activity and workflow details; use **Untrack** to stop monitoring it or **Retrack** to resume.
- Use **Track a pull request** below the PR list to add another PR by its GitHub URL.
- Use **Refresh** to check GitHub now; progress appears while the check runs in the background.
- Open **Notification History** to inspect past notifications or resend one; use **Logs** to investigate problems.
- Existing comments and other past activity are silent on first tracking. Review requests and ready-for-review events remain eligible for sticky notifications, including outstanding requests for you or your team. Uncertain CI status does not delay these alerts.
- Team review requests stay silent while a PR is draft; direct requests can still notify. Readiness alerts require an open, non-draft PR and can recur on each new draft-to-ready transition. An initial review reminder also covers earlier readiness events.
- Use **Settings** to change credentials, polling, retention, or optional System One bot-comment classification.
- Under **Settings → Display**, hide selected GitHub owner prefixes in repository and team labels, including desktop notifications. This only changes display labels, not GitHub links or stored PR data.
- Repositories use locally generated [DiceBear Blobs](https://www.dicebear.com/styles/blobs/) icons. People keep their GitHub avatars, and desktop notifications retain their main PR-state icon.

If the GitHub token is missing or rejected, Octopulse shows a warning linking to Settings. Saved PR activity remains available but may be out of date until monitoring resumes.

Local data is stored in `~/.local/state/octopulse/`. To run in the foreground instead of using the service, stop the service with `systemctl --user stop octopulse.service` and run `npm start`. Ctrl+C stops the foreground process.

To uninstall, run `npm run user-service:uninstall`. Local settings and data are kept unless you explicitly confirm their deletion in the interactive prompt.
