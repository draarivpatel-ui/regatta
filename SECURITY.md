# Security Policy

## Supported versions

| Version | Supported |
| --- | --- |
| 0.1.x | Yes |

Regatta is pre 1.0. Security fixes land on `main` and are released in the next patch or minor release. There are no long lived release branches.

## Reporting a vulnerability

Report suspected vulnerabilities privately through [GitHub private vulnerability reporting](https://github.com/draarivpatel-ui/regatta/security/advisories/new). Do not open a public issue, public pull request or discussion with exploit details.

Include:

- the version or commit tested
- the smallest reproduction steps or input that demonstrates the problem
- the boundary you expected Regatta to enforce
- the observed effect, including whether local files, credentials or another agent lane were exposed

Do not include live credentials, private repository contents or personal data in a report. Rotate any credential used in a proof of concept before sending it.

## Response and coordinated disclosure

- Reports are acknowledged within 48 hours.
- An initial assessment, including whether the report is in scope, is sent within 7 calendar days.
- Confirmed issues are fixed or mitigated as soon as practical.
- Public disclosure is coordinated with the reporter. The default disclosure window is up to 90 days from acknowledgment, with earlier disclosure when a fix is available or a jointly agreed extension when more work is required.

Credit is offered in the advisory unless you ask to stay anonymous. This project does not operate a paid bounty.

## Scope

In scope:

- command injection or argument confusion that runs a command the user did not approve
- escape from an isolated worktree, lane or approval boundary
- exposure of agent credentials, tokens, account data or private file contents through the interface, logs, screenshots or shared artifacts
- unsafe handling of paths, symlinks, archives or process output that crosses a documented trust boundary
- unintended persistence or reuse of a denied approval
- a way for one agent lane to modify or observe another lane outside the documented controls

Out of scope:

- behavior of a third party agent CLI, terminal program or model provider
- malicious code in a repository that the user explicitly allows an agent to edit or execute
- the unsigned ad hoc build warning documented in the README, unless a report shows a new integrity failure beyond that known limitation
- denial of service caused only by the user running more local agents than the machine can support
- findings in a repository or service you do not own, unless they demonstrate a defect in Regatta itself

## Safe harbor

Good faith research on your own copy of the project is welcome. We will not pursue legal action for research that follows this policy, avoids privacy violations and does not degrade service for other users.
