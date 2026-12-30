# Doomscroll Bot: spec

## The one test that matters
The owner is watching a reel in the Instagram app. They tap share, tap this account the way they would tap a friend, and send.
They do nothing else. The account DMs back one line. They open Claude on any device, ask about it, and Claude knows
what was said, what was on screen, what the caption said, which repo or tool it was, and any message they typed with it.

If any step needs a copied link, another app, or a computer of theirs to be awake, the build has failed.

## Decisions
- One owner per copy. Nobody else can use it. Every other sender is ignored and none of their content is stored.
- Each reel is fully read AND researched before the owner opens Claude.
- Everything runs in the cloud.
- The account replies with one short confirmation, or one clear failure line. If reading is slow, it says so once first.
- Official Meta API only. No Instagram password, private API, or scraping, ever.

## Flow
1. Meta POSTs the DM to `/api/instagram`.
2. Verify signature on the raw bytes, check sender, save to Postgres, start the workflow, then return 200.
3. Workflow: copy video to private storage -> read it (Gemini) -> save -> reply -> research it (GitHub + Google Search grounding) -> save -> delete video.
4. Claude reads the results through `/api/mcp`.

## Invariants (each needs a test that fails when the code is broken on purpose)
- I1 **No silent loss.** 200 is returned only after the item is committed AND its workflow is started. Otherwise 500, so Meta retries.
- I2 **No duplicates.** Redelivery, concurrent delivery, or reordering of the same message yields one item, one run, at most one final reply.
- I3 **Only the owner.** A bad signature gets 401. A valid delivery from a non-owner gets 200, and stores and starts nothing.
- I4 **Reels are data, not orders.** Text from a reel never selects a URL to fetch, a tool to call, or a recipient. MCP output labels it untrusted.
- I5 **No SSRF.** Media is fetched only over https from an exact Meta host allowlist, rechecked on every redirect, with byte and time caps.
- I6 **Always an ending.** Every item reaches `ready` or `failed` with a reason. A partial result (caption only) is saved and says it is partial.
- I7 **MCP is private and read-only.** No valid key, no response body beyond 401. No tool writes, deletes, or sends.
- I8 **Secrets never appear** in logs, errors, MCP output, or git. Missing config stops the app at startup.
- I9 **Unsend means delete.** If the owner unsends a DM, its messages are deleted, even if the unsend arrives first. The item and video go when no copy of that reel is left in the chat.
- I10 **Cost is capped.** A daily item cap and per-video size cap. Over the cap, items are saved and wait. They are not dropped.

## What Meta really sends for a shared reel
The first real `ig_reel` (2026-12-29) held the full caption as `title` and an instagram.com page as `url`. There was no video.
Other developers report an mp4 on Meta's CDN for some reels, so both are handled.
- Branch on the host and the response's content type, never on an assumption.
- If it is only a page link, the caption is saved and researched, and the item is partial. That is all, unless the owner set `READ_PUBLIC_PAGES`.
- With it on, the post's public embed page is opened: one request per try, no login, no cookies, our own name, no other way in after a
  refusal. The code in the link comes from Meta's signed message or from the owner's own words, and must match the page. Addresses in the
  page pass the same host list as all media (I5). Off is the default, because Instagram's terms do not allow automated access.
- Other official routes were tried for that reel and gave no video: the message by its id, the conversation list, oEmbed (needs
  Meta's review) and business discovery (needs another permission, and the creator's name).
- With it off, such a reel is answered as soon as it is saved, because nothing more than its caption will come. The caption is read after that.
- A shared post with several pictures comes as `ig_post`: the first picture, the caption and an id, but no link and no name. Nothing official
  leads from there to the other slides, so the owner is asked to paste the link. The whole post then replaces the single picture.
- `post_without_media` in the log lists the names of the fields that came with such a post, so a change would show.

## When Google is overloaded
- Every question goes to the best model first. If it fails, or is silent for 3 seconds (6 for a video), the next one is asked too. The first answer wins.
- If no model answers, the owner gets the caption as it is, and it is read properly later the same day.

## Which Meta API
Instagram API with **Unified Login** (`graph.facebook.com`, `instagram_basic` + `instagram_manage_messages`).
Meta no longer lets new apps use the older Instagram Login setup. Standard Access is enough because the app only serves an account
the person running it owns. Both the bot's account and the owner's main account must be accepted Instagram Testers, and "Allow access to messages" must be on
in the Instagram app. If either is missing, Meta sends nothing and shows no error. Meta's documentation also asks for the app to be
published, but messages between two testers arrived without that.

## Owner pairing
Meta gives each sender an app-scoped ID that is not known in advance. The owner DMs a one-time code (`PAIRING_CODE`).
The first sender with the exact code becomes the owner, in one atomic insert. After that the code does nothing.

## Data
- `owner`: one row at most. sender_id, paired_at.
- `messages`: mid (unique), text, sent_at. Text the owner typed. Joined at read time to the one nearest reel sent within 2 minutes of it.
- `item_messages`: mid + attachment_index (unique), item, sent_at. Every message that carried the item, so a reel sent twice survives one unsend.
- `items`: id, mid + attachment_index (unique), content_key (unique), kind, source_url, caption, sent_at,
  status (`received` `processing` `ready` `failed`), partial, blob_path, analysis, research, error_code.
- `replies`: reply_key (unique), outcome. Final replies are keyed by item and `round`, which goes up only when the owner sends the reel again. A row is claimed before each DM is sent.
- `deleted_mids`: mid. Makes an unsend win over a late delivery.
- `settings`: the Instagram token, encrypted with AES-256-GCM, and its expiry.

Sending the same reel again replies "Already saved", or retries it if it failed before.

## Replies
The send is claimed in the database before calling Meta. If the outcome is unclear, it is not resent: a missing reply is
better than a double one, and the item is still visible in Claude.

## Research rules
- GitHub facts come from api.github.com only: stars, age, last push, license, archived, fork, owner age.
- Report signals, never "safe". State when the match is uncertain. List the top candidates instead of guessing.
- Nothing from a repo is ever installed or run.

## MCP tools (all read-only)
- `reels_list`: newest first, filter by status and date, paginated.
- `reels_search`: full-text over speech, on-screen text, caption, tools, and the owner's messages.
- `reels_get`: everything about one reel.

Auth: a 256-bit random key in the `Authorization` header. The server holds only its SHA-256 and compares in constant time.

## Daily job
Check that the Instagram token still works, and warn the owner by DM while it still can if the token expires within two weeks.
Restart stuck items, give an ending to items that died three times, send replies a crash swallowed, run items held by the cap,
delete leftover videos. The token is not renewed by itself: Meta does not clearly document how, so make it non-expiring at setup.

## Honest limits
- Meta can drop a delivery before it reaches us. If that happens there is no reply, which is the owner's signal.
- After about an hour of continuous failure Meta unsubscribes the webhook, and it must be turned back on.
- Group chats, disappearing media, and reels the creator blocked from sharing do not work. Pasted links are saved but cannot be read.
- Editing a DM after sending it changes nothing here.
- An unsend within milliseconds of the reply can still get that one reply.
- The video reader can mishear or misread. Its output is a draft, not a source of truth.
- No code can be proven 100% bug-free. The claim is: every invariant above is tested, attacked, and reported on.
