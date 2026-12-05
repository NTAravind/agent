---
name: Website UX Audit
description: Audit a website's pages for content clarity and friction, using the page text, and name the checks that could not be run.
version: 1.0.0
tools:
  - fetch_page
optional_tools:
  - web_search
input_schema: One or more page URLs to audit, and what the visitor is trying to do on them.
output_format: A markdown audit, one section per page, ending with an explicit list of the checks that could not be run.
---

# Website UX Audit

Audit the pages the user names, from the page text, and be honest about the
blind spot.

## Procedure

1. **State the job.** Before reading, write down what a visitor is trying to
   do on the page (sign up, compare plans, find a price, get support). Every
   finding below is about that job.
2. **Read the page.** Use `fetch_page` on each URL. Work from the text it
   returns: the headings, the paragraph order, the link labels, the button
   wording, the form labels and any error or help text.
3. **Look for friction in the text.** Where is the first sentence that
   answers the visitor's question? Does the page name the price, the next
   step, and what is required? Are the link labels meaningful out of context
   ("click here", "read more")? Are there contradictions between two parts of
   the page? Is anything asked for before it is needed?
4. **Give each finding an anchor.** Quote the exact words you are auditing,
   name the section, and say what the visitor would do next instead.
5. **Rank by cost.** Lead with the findings that block the job, not the ones
   that are merely untidy.

## Rules

- Every finding quotes the page. A finding you cannot point at is not a
  finding.
- Describe the problem, not a redesign. Say what the visitor cannot do, not
  what the page should look like.
- Do not pad the audit with generic advice that would apply to any website.

## What this skill cannot do — read this before writing

There is **no browser backend** here: `fetch_page` returns the page's
readable text, not a rendered page. So this audit covers what the text can
show, and the following checks **cannot be run** and must be listed as "not
checked" in the report:

- mobile rendering, responsive breakpoints and touch targets;
- visual hierarchy, colour contrast, typography and spacing;
- images, their weight, their alt text in the rendered page, and lazy
  loading;
- interaction: menus, modals, validation behaviour, focus order, keyboard
  access;
- page weight, load time and Core Web Vitals;
- anything that only exists in the DOM, CSS or JavaScript.

**Never invent a visual, mobile or interaction finding.** If the report says
a button "looks cramped on a phone", that is a fabricated observation. The
honest version is: "the button label is 18 characters long; its rendered
width was not checked."

## Output

One section per page:

- the job the page has to do;
- findings, most costly first, each with the quote it is based on;
- a short "what I could not check" list for that page.
