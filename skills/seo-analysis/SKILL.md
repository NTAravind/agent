---
name: SEO Analysis
description: Analyse a page for on-page SEO from its readable text and the live result pages, and name what could not be checked.
version: 1.0.0
tools:
  - fetch_page
  - web_search
optional_tools:
  - search_notes
input_schema: The page URL, the target keyword or topic, and the market the page competes in.
output_format: A markdown audit with evidence, a keyword coverage table, a list of prioritised actions, and the checks that could not be run.
---

# SEO Analysis

Analyse the page that was actually read, against the market that actually
competes for the keyword.

## Procedure

1. **Look at the market first.** Use `web_search` for the target keyword and
   read the result pages: who ranks, what they cover, what the search
   intent looks like (informational, commercial, transactional). The keyword
   is not what the user says it is — the result pages decide.
2. **Read the target page.** Use `fetch_page` and work from the text it
   returns: the headings, the wording, the questions answered, the links
   and their anchor text, the depth of the content.
3. **Compare against the ranking pages.** For each competitor that ranks,
   note what it covers that the target page does not, and vice versa.
4. **Check the keyword coverage.** Does the topic appear in the opening
   lines, in a heading, and in the body? Are the related questions the
   ranking pages answer also answered here? Are there terms the page repeats
   so often that it reads badly?
5. **Check the internal links.** Do the anchor texts describe the target, or
   are they generic? Is there a path from the page to the pages that matter?
6. **Prioritise.** Three to five actions, each with the reason and the
   expected effect. Not a list of forty.

## Rules

- Every claim points at the page or the result page it came from.
- Keyword density is not a goal. Readability is.
- If the page is thin, say the page is thin — do not propose to "optimise"
  a page that needs the content itself.

## What this skill cannot do — read this before writing

There is **no raw HTML, no crawler and no Search Console here**:
`fetch_page` returns the page's readable text. The following checks
**cannot be run** and must be listed as "not checked":

- the `<title>` tag and the meta description;
- canonical URLs, `hreflang`, Open Graph and Twitter cards;
- `robots.txt`, the XML sitemap, `noindex` and crawl directives;
- structured data / schema markup;
- index status, ranking position, impressions and click-through rate;
- backlinks, domain authority and Core Web Vitals;
- the rendered DOM, JavaScript-injected content and client-side routing.

**Never report a meta tag, a schema or a ranking position you did not read.**
If the user asks for one of these, say it needs raw HTML or Search Console
access and give the check as a recommendation instead of a finding.

## Output

- what the page is trying to rank for, and what the market rewards;
- findings with the evidence behind them;
- a keyword coverage table (term, where it appears, how the page uses it);
- prioritised actions;
- the checks that could not be run.
