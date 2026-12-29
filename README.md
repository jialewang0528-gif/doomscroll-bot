# Doomscroll Bot

Share an Instagram reel to this bot's account the way you would send it to a friend.
Claude can then tell you what it said, what was on screen, and which repo or tool it was about.

Status: in progress. The design, security rules, and known limits are in [SPEC.md](SPEC.md).

## Develop

Needs Node 24.

```bash
npm install
npm test
npm run typecheck
```

Tests start their own temporary Postgres server, so there is nothing else to install.
