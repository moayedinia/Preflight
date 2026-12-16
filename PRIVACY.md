# Preflight for Jira: Privacy Policy

Last updated: 16 December 2026

This policy covers the Preflight app for Jira and Rovo, and the Preflight pipe for Bitbucket Pipelines.

## What the app stores

When your Bitbucket pipeline sends a scan report, the app stores:

- Workspace, repository, pull request, commit and Fix Version identifiers
- Jira project and issue keys
- Test results, which may include a short summary
- Findings: the rule, file, line number, explanation, suggested fix, and a short excerpt of the matching code (up to 180 characters)
- The state of each blocker and its history

**A code excerpt can contain sensitive text.** For example, if the scan finds a hardcoded key, the excerpt may include that key. Treat any exposed key as compromised and replace it.

The app does not collect or store Atlassian account IDs, names or email addresses. Text in your own code or test output could contain personal information, so avoid putting it there.

## Where it is stored

Scan results are stored in Atlassian's Forge storage. The app also creates and updates issues and comments in your Jira site, and the pipe adds a report to your Bitbucket pull request. The scan itself runs inside your own Bitbucket pipeline.

The app does not send your data to any server run by Preflight, to advertisers, or to any other third party. The app's developer can see technical logs that Atlassian provides for troubleshooting.

## How it is used

The data is used only to show release status, track blockers in Jira, and answer questions in Rovo.

## Keeping and deleting data

Stored scan results are kept while the app is installed. After you uninstall it, Atlassian handles the app's stored data under its own Forge data policies. Jira issues and comments, and Bitbucket reports, stay in your site until you delete them.

## Contact

For questions or deletion requests, [open an issue on GitHub](https://github.com/moayedinia/Preflight/issues). Issues are public, so please do not include secrets or personal information.
