# Doomscroll Bot

You see a reel about some repo or tool while scrolling. You share it to this bot's Instagram account, the way you would
send it to a friend. Later you ask Claude about it, on any device:

> what was that repo from the reel I sent yesterday, and is it legit?

Claude knows what was said, what was on screen, what the caption said, which repo or tool it was, and any note you typed with it.

**Status:** running, and used with real reels. See [Limits](#limits) for what Instagram does and does not hand over.

## How it works

```
You share a reel  ->  Instagram tells your server  ->  Gemini watches it  ->  you get one DM: "Saved: ..."
                                                              |
                         Claude  <-  read-only connector  <-  saved, with the repos it named looked up
```

Messages come and go through Meta's official API. It never asks for an Instagram password.

For a shared reel, that API passes on the caption and a link, but no video. So there is an optional setting, off by default, that
lets the bot open the post's public page. [Read what that means](SETUP.md#public-pages) before you turn it on.

## Run your own

Each copy serves one person. You need a second Instagram account, a Meta developer account, a Vercel account and a Gemini key.
[SETUP.md](SETUP.md) walks through it step by step.

Hosting is meant to fit the free plans of Vercel and Neon. Gemini has a free tier, but it leaves out Google Search, so
tools are only looked for on GitHub, by name, and Google may use what you send to improve its products. Check each service's current prices and limits.

## Safety

- Only the paired owner's DMs are read. Anything from anyone else is dropped unsaved.
- Claude can only read. Nothing it is told by a reel can change, send or delete anything.
- Reels come from strangers. Their words are labelled as untrusted, and repo checks report facts, never "safe".
- Videos are kept privately only while they are read, then deleted. Unsending a reel deletes what was saved from it.

The rules every change must keep, and how each is tested, are in [SPEC.md](SPEC.md).

## Limits

- Instagram sends only a link and the caption of a shared reel. With `READ_PUBLIC_PAGES` off, that is all the bot can read.
- With it on, the bot gets the video and every slide of public posts. Not of private accounts, and not of videos that
  Instagram keeps to its app, often because of their music. Of those it reads the cover.
- Of a shared post with several pictures, Instagram sends only the first, without a link. Paste the post's link to have all of them read.
- Disappearing media and group chats do not work. Pasted links work only with `READ_PUBLIC_PAGES` on.
- Google's models are sometimes overloaded, so three free ones stand in for each other. The backups can be less exact.
- The video reader makes mistakes. Treat what it writes as a draft.

## Develop

Needs Node 24. Tests start their own temporary Postgres server and never contact a real service.

```bash
npm install
npm run check
```

## License

[MIT](LICENSE). Not affiliated with Meta, Google or Anthropic.
