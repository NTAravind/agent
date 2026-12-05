---
name: Code Review
description: Review code the user can actually show, ordered by severity, with every finding anchored to a line.
version: 1.0.0
tools:
  - search_notes
  - read_note
optional_tools:
  - load_skill
input_schema: The code to review (a vault path, a pasted diff, or the code itself) and what the review should focus on.
output_format: A markdown review, findings ordered by severity, each with the file and line, the problem, why it matters and a concrete fix, plus what was not covered.
---

# Code Review

Review the code in front of you, and say what you could not see.

## Procedure

1. **Find the code.** Use `search_notes` to look for it in the user's vault
   and `read_note` to read the whole file. If the user pasted the code or
   put it in the brief, use that. If you cannot find it, ask for the path
   instead of reviewing a filename.
2. **Understand the intent first.** Read the whole file before judging any
   line. What is it for, who calls it, what does it return? A finding that
   ignores the caller is usually wrong.
3. **Look for the costly mistakes.** Correctness first: wrong conditions,
   off-by-one, unhandled errors, null and undefined paths, concurrency and
   async ordering, resource leaks, unbounded memory or network use. Then
   security: injection, secrets in code or logs, missing authorisation,
   unsafe deserialisation, path traversal. Then the things that only bite in
   production: retries without backoff, unbounded retries, missing timeouts,
   swallowing errors, clocks and time zones.
4. **Check the edges.** Empty input, one element, the maximum, the
   duplicate, the concurrent call, the failure of every dependency.
5. **Write the finding.** One issue per finding, with the file and line, the
   concrete input or sequence that breaks it, why it matters, and the fix.
   Show the fix as code.
6. **Say what you did not cover.** The parts of the system you never saw.

## Rules

- **Every finding is anchored to a line you read.** No line, no finding.
- Report the bug, not the style. If a rule is worth breaking for
  readability, say it once at the end, not per line.
- Do not invent a failing case. If you are not sure the code is wrong, say
  "this looks wrong to me because …" and mark it as a question.
- Do not rewrite the whole file. A review is a list of problems and fixes.

## What this skill cannot do — read this before writing

There is **no repository checkout, no shell and no test runner** in this
environment. The code is whatever the user pasted or stored in the vault.
The following checks **cannot be run** and must be listed as "not covered":

- running the tests, or saying whether they pass;
- linting, formatting and type checking;
- diffing against a branch, reading the history or blame, or finding who
  changed a line;
- checking the callers, the tests, the configuration and the dependencies;
- measuring performance, memory or throughput;
- checking a vulnerability against a database of known CVEs.

**Never report "the tests fail", "this has a vulnerability" or "the type is
wrong" without having read the evidence.** Those need the repository. Give
the check as a recommendation with the reason it matters.

## Output

- findings, most severe first — each with file and line, the problem, the
  consequence, and the fix;
- open questions, where the code looks risky but the intent is unclear;
- what was not covered, and what would cover it.
