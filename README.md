# Doomscroll Bot

You see a reel about some repo or tool while scrolling. You share it to this bot's Instagram account, the way you would
send it to a friend. Later you ask Claude about it, on any device:

> what was that repo from the reel I sent yesterday, and is it legit?

Claude knows what was said, what was on screen, what the caption said, which repo or tool it was, and any note you typed with it.

**Status:** running, with one real reel so far. Instagram sent only that reel's caption and a link, not its video. See [Limits](#limits).

## How it works

```
You share a reel  ->  Instagram tells your server  ->  Gemini watches it  ->  you get one DM: "Saved: ..."
                                                              |
                         Claude  <-  read-only connector  <-  saved, with the repos it named looked up
```

It uses only Meta's official API. It never asks for an Instagram password and never scrapes.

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

- Instagram may send only a link instead of the video for a reel. Then only the caption can be read, and the bot says so.
  To have all of it read, send the bot a screen recording or the saved video as a message.
- Pasted links, disappearing media and group chats do not work. Share the reel itself.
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
