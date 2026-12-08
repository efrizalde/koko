---
name: koko-task
description: Carry Koko work from acceptance criteria through focused validation, authorized integration on development, and a reviewed main PR. Supports implementation, promotion, and review-only requests.
---

# Koko’s branch workflow

## Select the requested operation

| Invocation | Result |
| :--- | :--- |
| `/koko-task <work item>` | Implement the stated acceptance criteria and complete only the integration actions the user authorizes. |
| `/koko-task promote <branch>` | Prepare, open, or verify the feature branch’s PR to main at its validated head. |
| `/koko-task review-only <PR>` | Inspect the named PR and return findings in this conversation. |

Use the available Koko GitHub integration first, with `gh` as the fallback. Use the supplied work item and refs. Dry runs produce plans or draft text. Review-only and dry runs leave tracked files, refs, commits, CI dispatch, PRs, reviews, and releases untouched.

## Follow authorization through the exact head

The request can authorize implementation, commit, push, integration to development, PR creation, or a posted review. This document grants none of those actions by itself. Honor Koko approval cards and leave rejected actions rejected across tools. Main promotion requires approval for the verified head. Merging main is a separate approval, including enabling automatic merge. If an action lacks permission or its prerequisite is absent, complete independent authorized work and name the exact blocker. Keep the requested base and target.

## Implement and integrate

1. Collect the acceptance criteria from the request, Koko task, or linked issue. Ask about decisions that prevent a concrete plan. Identify the affected code and how to verify each outcome.
2. Verify the repository remote and fetch. Create a feature branch from fresh `origin/main`. Development receives integration merges and is never a feature base or an input to the feature branch. Leave creation and synchronization of development to the separate maintenance process.
3. Implement the narrow change, then follow the [local check rules](../../../AGENTS.md). Verify UI behavior at its actual entry point and retain the automated receipt. If a commit is authorized, give it one independently revertible purpose and an imperative `type(scope): subject`. Add a real issue reference or rationale only where helpful.
4. With permission to publish and integrate, push the feature ref and merge that same head into a clean checkout of freshly fetched development using `git merge --no-ff <feature-branch>`. Push the resulting development commit. Development has no PR. On conflict, stop and report it without bringing development into the feature. Record both SHAs and the verification evidence.

## Verify a main PR

Confirm the remote source head still matches validation against fresh main. A conflict or unrelated diff is a blocker. Reuse a matching PR when available, otherwise open it with authorization from the feature ref to main. Record the development SHA when one exists. Use the PR’s checks and only dispatch a supported workflow if needed and authorized. Inspect results tied to the PR’s exact head. A new head requires fresh checks and review. Report the URL, SHA, check and review state, and any blockers. Merge only after separate user approval.

## Write the PR and review

Use `[Area] Imperative summary` for the title. Keep `Description` and `Verification` in the body, with `Risk and rollback` for material risks. Lead a review with findings and links to affected lines. Include check results and the reviewed SHA, and state when the diff raised no findings. Check the head and existing comments before posting an authorized review. Leave a comment review for our own PR rather than a formal approval.

For context, see the [contributor guide](../../../CONTRIBUTING.md), the [release runbook](../../../RELEASING.md), and the project note **Koko build, run, and test setup**. The `skill://create-skill` and `skill://lark-task` references describe authoring and workflow patterns. Koko uses GitHub branches and tools.
