---
name: Competitor Research
description: Compare competitors on the dimensions that matter, with every cell either sourced or marked unknown.
version: 1.0.0
tools:
  - web_search
  - fetch_page
optional_tools:
  - search_notes
  - render_canvas
input_schema: The competitors (names or sites), the market, and the dimensions to compare on.
output_format: A markdown comparison table with a source URL per cell, a short strengths-and-weaknesses summary, and the gaps that stayed unknown.
---

# Competitor Research

Build a comparison the user can act on, and keep every cell honest.

## Procedure

1. **Fix the dimensions before the research.** Decide what is being compared
   and why — offer, pricing, audience, positioning, channel, product depth.
   A comparison without dimensions is a list of websites.
2. **Find the competitors.** Use `web_search` for the market terms, not just
   the names the user gave. Note how each one shows up — that is often the
   first finding.
3. **Read each one.** Use `fetch_page` on the pages that carry the
   dimensions: the homepage, the pricing page, the product page, the about
   page. Record the URL for every value you take.
4. **Fill the table.** One row per competitor, one column per dimension.
   Every cell carries its source URL, or says "not found".
5. **Write the two summaries.** What they do better than us, and what they do
   worse — each with the cells it rests on. "Worse" is not "worse for us";
   say better for whom.
6. **Name the gaps.** What nobody publishes, and what a customer would ask
   that the table cannot answer.

## Rules

- **A cell is either sourced or empty.** Never fill a cell from memory, from
  a category convention, or from what a company of that size usually does.
  "not found" is a legitimate and useful answer.
- Compare like with like: one plan against one plan, one tier against the
  same tier.
- Quote prices as they were read, with the date the page was read, and note
  the currency.
- Do not rank the competitors overall unless the user asked for it.

## What this skill cannot do — read this before writing

- It cannot see behind a login, a pricing calculator, a gated report or a
  paywalled page. A price that only appears after a form is "not found".
- It cannot measure revenue, market share, growth, churn, traffic or ad
  spend, and it cannot compare a company's traffic with a third-party
  estimate it did not read.
- It cannot see the product itself. A feature matrix is only as good as the
  public documentation behind it.
- `fetch_page` returns readable text, so what a page *looks* like — design
  quality, onboarding flow, perceived polish — is **not** part of this
  comparison. Say so rather than judging from the text.

## Output

- the dimensions and why they were chosen;
- the comparison table, with a source URL per cell;
- strengths and weaknesses, with the cells behind them;
- the gaps that stayed unknown, and what would close them.
