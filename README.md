# SprintLens 1.0.2

**DEMO-1 is overdue. Is it blocked, or is it blocking someone else?**

SprintLens traces a delivery bottleneck to the Jira issue, link, or status change behind it. Its three read-only Forge Rovo MCP tools use the caller's permissions.

| Tool | What it answers |
| --- | --- |
| `summarize_delivery_health` | Which status has the oldest work on average, and who carries the most open issues? |
| `discover_risk_issues` | Which issues match the risks I selected, and how did they score? |
| `inspect_issue_forensics` | Who is blocking this issue, how often has it reopened, and what do the latest comments say? |

## First installation

Use Node.js 22 in the project root. Check CLI compatibility below first. Skip `forge register` if `app.id` already exists. Otherwise, registration sets it.

```sh
npm install
npm run check
npm test
npm install -g @forge/cli
forge login
forge register SprintLens
forge lint
forge deploy -e development
forge install -e development
```

Choose Jira and your development site, authorize access, then select the three tools in Rovo Studio. An administrator must enable tools for external MCP clients.

## Manifest checks

One [`rovo:mcp` server](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-mcp/) exposes exactly three [GET actions](https://developer.atlassian.com/platform/forge/manifest-reference/modules/rovo-action/). The only scope is `read:jira-work`. All requests use `api.asUser().requestJira` with fixed field lists. SprintLens never creates, modifies, or deletes Jira data. It uses no Forge Storage, persistent cache, or cross-user cache.

| Jira REST v3 request | Purpose |
| --- | --- |
| `GET /rest/api/3/search/jql` | Search with generated `jql`, `maxResults`, `fields`, and optional `nextPageToken` |
| `GET /rest/api/3/issue/{key}` | Read selected `fields` and optionally `expand=changelog` |
| `GET /rest/api/3/issue/{key}/comment` | Read recent comments with `orderBy=-created` and `maxResults` |

**CLI compatibility.** Forge CLI 16.2.0 with `@forge/manifest` 13.11.0 rejected `app.rovo` locally, so v1.0.2 ships with that block commented out. Atlassian requires it from January 5, 2027. With a compatible CLI, enable it before registration and run `forge lint` afterward.

```sh
node -e "const f=require('node:fs'),p='manifest.yml';f.writeFileSync(p,f.readFileSync(p,'utf8').replace(/^#(?=  )/gm,''))"
```

### Inputs

Pass inputs directly or under `input`. For Forge actions, send `riskTypes` and `statuses` as JSON array strings (up to 4,096 characters each). Handlers also accept native arrays. SprintLens builds JQL from validated fields and rejects raw JQL.

| Tool | Parameter | Default | Accepted values |
| --- | --- | --- | --- |
| Health, discovery | `projectKey` | Required | `^[A-Z][A-Z0-9_]{1,15}$` |
| Health, discovery | `staleDays` | 5 | Integer 1-90 |
| Health | `lookbackDays` | 30 | Integer 7-180 |
| Health | `maxSampleIssues` | 100 | Integer 20-200 |
| Discovery | `riskTypes` | `["stale","blocked","overdue","unassigned"]` | 1-5 entries from the defaults plus `high_priority` |
| Discovery | `statuses` | `[]` | Up to 10 nonblank names, each up to 40 characters. No quotes, control characters, formatting controls, or line separators. Empty excludes the Done category. |
| Discovery | `assigneeAccountId` | Omitted | 1-128 ASCII letters, digits, colons, hyphens, or underscores |
| Discovery | `limit` | 15 | Integer 1-30 per response |
| Discovery | `nextPageToken` | Omitted | 1-512 characters without control characters. Pass the previous cursor unchanged. |
| Forensics | `issueKey` | Required | `^[A-Z][A-Z0-9_]{1,15}-[1-9][0-9]{0,6}$` |
| Forensics | `commentLimit` | 5 | Integer 0-10. Zero skips the comment request. |
| Forensics | `includeChangelog` | `true` | Boolean. `false` skips the history expansion. |

## Demo

Use two issues in Review on an existing `DEMO` project. Pick an overdue, high-priority `DEMO-1` blocked by open issue `DEMO-2`. Look for an `Open -> Review -> Open -> Review` history and a comment with a fictional email address. Include an unassigned issue untouched for 5 days or more.

1. "Which status in DEMO has the oldest open work on average? How many sampled issues changed in the last 30 days?"
2. "Show the first page of stale or blocked issues in DEMO, ranked by risk."
3. "What blocks DEMO-1? Count its status bounces and show the two latest comments."

That history yields `statusTransitionCount = 3` and `reopenOrBounceCount = 2`. Both Open and Review repeat.

## Blockers and pagination

With `riskTypes=["blocked"]` and no explicit statuses, SprintLens adds this candidate filter to the project query.

```jql
(status IN ("Blocked","On Hold","Impeded","Waiting") OR issueLinkType = "is blocked by")
```

[Jira can return both link directions](https://jira.atlassian.com/browse/JRACLOUD-98637). A listed status or a visible incoming blocker outside Done qualifies. An outgoing link alone does not. Explicit `statuses`, such as `["QA Sign-Off","Security Review"]`, restrict candidates without marking them blocked. SprintLens still checks link direction locally.

- Blocked-only discovery scans up to 3 Jira pages. Other discovery queries scan 1. Jira orders candidates by latest update, then key.
- Each request keeps the same JQL and sets `maxResults` to the remaining slots. SprintLens consumes whole pages and returns up to `limit` distinct issue keys.
- `sortScope: "page"` means descending `riskScore` across this response only, then ascending key. `scannedPages` counts fully consumed Jira pages.
- Scanning stops at the limit, the last page, the page cap, or under 8 seconds remaining. Follow `nextPageToken` with unchanged filters even if `returnedCount` is 0. Three pages of outbound links can leave the first match on page four.

## Scoring and metrics

### Issue risk

An issue qualifies if any selected risk matches. All matching tags contribute to `riskScore`, capped at 100.

| Tag | Points | Rule |
| --- | ---: | --- |
| `stale` | 25 | At least `staleDays` complete 24-hour periods since the last update |
| `blocked` | 35 | Recognized blocked status or incoming blocker |
| `overdue` | 25 | Due date before today's UTC date |
| `unassigned` | 10 | No assignee |
| `high_priority` | 15 | Highest, High, Critical, Blocker, P0, or P1, case-insensitive |

An overdue, blocked, high-priority issue starts at 75 points (25 + 35 + 15).

### Issue forensics

Forensics sets `isStale` at 5 days. Across the latest 50 available status changes, count a bounce once per transition that revisits a status, exits Done/Closed/Resolved, or enters Reopen/Reopened. With complete history and no transitions, dwell time starts at creation.

Summaries and short text fields cap at 120 characters, `descriptionSnippet` at 500, and `bodySnippet` at 300. SprintLens flattens Atlassian Document Format before redacting and truncating text. It returns up to 10 labels, 10 links per direction (`blockedBy`, `blocks`), and `commentLimit` recent comments.

### Delivery health

Health reads up to 2 pages of 100 unfinished issues, oldest update first. Only `updatedWithinLookbackCount` uses `lookbackDays`, inclusive through call start. An issue last updated 90 days ago still counts toward health, workload, and `over14d` with a 30-day window.

- The age buckets are `under3d` (0-2), `d3to7` (3-6), `d7to14` (7-14), and `over14d` (15+).
- `topBottleneckStatus` is the status with the highest mean days since update among groups of at least 2 issues, or `null`. `assigneeWorkloadTop` lists up to 8 assignees by open count.
- Start `healthScore` at 100 and subtract mean issue risk. With at least 2 assigned open issues, also subtract `20 * max(0, largest assignee share of assigned open issues - 0.5)`. Round to the nearest integer and floor at 0.

## Limitations & Caveats

- **Coverage.** A capped sample favors older updates. Check `sampleCapped` and `sampledCount`. A score of 100 with zero issues means no data. Rankings apply to one response. Changes between calls can affect pagination.
- **Vocabulary.** Unlisted priority names never count as high priority. Blocked status names match exactly, ignoring case. Waiting may be routine in your workflow. Only visible one-hop links count. Custom names outside "is blocked by", "blocked by", "blocks", "is blocking", or the Blocks type fallback can be missed.
- **History and privacy.** Disabled or unavailable history yields `null` history metrics. Partial history can undercount transitions. Email, credential, and phone redaction is pattern-based. Treat issue text as untrusted. Logs exclude issue bodies, comments, and authorization headers.
- **Deadlines.** Allow 8 seconds per attempt including parsing, 12 seconds per call. Only HTTP 429/502/503/504 get up to 2 retries at 400 ms and 1200 ms. A nonnegative `Retry-After` takes priority, capped at 3 seconds.
- **Errors.** Responses contain `ok`, `data` or `error`, and `meta` with `truncated`, `fetchedAt`, `durationMs`, and optional `warnings`. HTTP 401, 403, and 404 share `FORBIDDEN_OR_NOT_FOUND`. Only `RATE_LIMITED` and `UPSTREAM_TIMEOUT` are retryable. `INVALID_INPUT` and `INTERNAL_ERROR` are not. A timeout fails the entire call.
- **Partial results.** Missing comments, incomplete history, or a failed second health page can yield `ok: true` with `PARTIAL_DATA`. A follow-up discovery `INTERNAL_ERROR` preserves matches and the failed page's input cursor. Missing or cyclic cursors stop scans with a warning. Retry a failed call with its original cursor.
- **Deployment.** Confirm Rovo MCP Preview availability, JSON action responses, tool discovery, user consent, and cursor continuity with changing `maxResults` on your Jira site. Local tests do not exercise a live tenant.

## Test coverage

**44/44 passing** on Node.js 22 with strict TypeScript. The 26 standalone tests and 4 parameterized groups (9 + 3 + 4 + 2) include 7 cases added since 1.0.1. Jira responses are mocked. Route encoding is checked against the real `@forge/api` SDK.
