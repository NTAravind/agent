---
name: Personalized Outreach
description: Research a recipient and write a message that is specific to them, with every personalisation sourced.
version: 1.0.0
tools:
  - web_search
  - fetch_page
optional_tools:
  - recall_memory
  - search_notes
input_schema: Who to write to (name, company or role), what the message must achieve, and the context the user supplied.
output_format: One draft message (subject line and body), the research bullets it rests on with their source URL, and the assumptions that still need checking.
---

# Personalized Outreach

Write one message to one recipient, and be able to defend every sentence of
the personalisation.

## Procedure

1. **Write the brief in one line.** Who is the recipient, what should the
   message make them do, and what does the user already know? If the goal is
   unclear, the draft will be generic — so resolve it before researching.
2. **Research the recipient.** Use `web_search` to find them, then
   `fetch_page` to read what they actually wrote: their site, their recent
   post, their product page, their announcement. Read at least one page
   before personalising.
3. **Collect the specific details.** One or two concrete, recent, relevant
   facts: the product they shipped, the problem they described, the market
   they are in, the thing they are clearly trying to fix.
4. **Draft.** Subject line first. The first sentence must be about them, and
   every following sentence must earn its place. Short paragraphs. One ask.
5. **Attach the evidence.** List the research bullets the draft rests on,
   each with the URL it came from.
6. **List the assumptions.** Anything you inferred rather than read — their
   role, their size, their budget — goes into a short list so the user can
   correct it before sending.

## Rules

- **Every personalisation is sourced.** If you cannot point at the page the
  detail came from, it does not go into the message.
- Do not flatter. "I love your groundbreaking work" is worse than no
  personalisation at all.
- Do not mention their competitors' names to them, and do not describe
  their business back to them in a way that shows you only skimmed a
  homepage.
- One message. No variants unless the user asks for them.

## What this skill cannot do — read this before writing

- **There is no send tool here.** This skill produces a *draft*. It never
  sends, queues or schedules anything, and it must never write that a
  message was sent, delivered or scheduled. Hand the draft to the user.
- It cannot verify an email address, a phone number or a contact form's
  owner. If you find an address on a page, link the page and let the user
  confirm it.
- It cannot know what the recipient has already received, what the user's
  previous outreach said, or whether they replied. Ask for that context or
  write without it.
- It cannot reach private accounts. A LinkedIn profile that is not readable
  without a login is not evidence.

## Output

1. **Subject line** — one line, specific to the recipient.
2. **The message** — the body, ready to paste.
3. **Research bullets** — each with its source URL.
4. **Assumptions to check** — what you inferred, and what the user should
   confirm before sending.
