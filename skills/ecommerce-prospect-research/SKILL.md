---
name: Ecommerce Prospect Research
description: Find ecommerce companies that could buy a product, qualify them and list the ones worth approaching.
version: 1.0.0
tools:
  - web_search
  - fetch_page
optional_tools:
  - search_notes
  - recall_memory
input_schema: A product category or niche, the markets to look in, and what counts as a qualified prospect.
output_format: A markdown table of prospects (company, site, why it fits, contact page, source URL) and a short ranked shortlist.
---

# Ecommerce Prospect Research

Find the ecommerce companies that would actually buy the product, and show
your work. A list of names is worthless without a reason and a source.

## Procedure

1. **Fix the qualification rule first.** Write down what makes a company a
   prospect here: the platform they run, the size band, the market. Every
   candidate later has to pass the same rule.
2. **Search broadly, then narrow.** Use `web_search` with several phrasings
   of the niche ("independent skincare brands", "DTC homeware sellers",
   "Shopify stores in Germany"). Vary the phrasing — one search is one
   sample.
3. **Read before you believe.** Use `fetch_page` on the company's own pages:
   the homepage, the shop, the about page. A search snippet is a lead, not
   evidence.
4. **Check the fit.** Platform (Shopify, WooCommerce, custom), product range
   overlap with the offer, whether they sell in the target market, and any
   visible signal of traction (number of products, a careers page, a press
   mention).
5. **Find the contact route.** Look for a contact, wholesale or "become a
   stockist" page. Record the URL you actually read.
6. **Rank.** Put the strongest fits first and say in one line why each one
   made the list.

## Rules

- Every row carries the URL you read. If you did not read it, it is not a
  row.
- **Never invent a contact address, a revenue figure, a headcount or a
  funding round.** If the page does not say it, the cell says "not found".
- One company appears once, however many searches found it.

## What this skill cannot do

- It works from public pages only. It cannot see ad spend, revenue, margins,
  traffic or a customer's existing supplier list — any of those would need a
  data provider this skill does not have.
- It cannot tell you whether a company will *reply*. It tells you who fits
  and why, so the outreach is worth writing.
- If `fetch_page` returns a page that is mostly a script shell with no
  readable text, say so for that company instead of guessing from the URL.
