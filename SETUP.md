# Set up your own bot

Allow about an hour, most of it in Meta's dashboard. Do the steps in order: later ones need values from earlier ones.

Words in capitals, such as `YOUR-APP`, are placeholders for your own values.

From step 3 on, this checks each part and says what to do next. Run it whenever something fails:

```bash
node --env-file=.env.local scripts/check-setup.ts
```

## 1. Before you start

You need:

- **Node 24.** `node --version` should print `v24` and some more numbers.
- **The Vercel CLI.** Run `npm install --global vercel`, then `vercel login`.
- **Your own Instagram account**, the one you scroll with.
- **A second Instagram account for the bot.** In its app settings, open **Account type and tools** and switch it to a professional account. Creator and Business both work. Meta gives a personal account no access to messages.
- **A Facebook account** to log in to Meta's developer site.

## 2. Get the code and hosting

```bash
git clone https://github.com/jialewang0528-gif/doomscroll-bot.git
cd doomscroll-bot
npm install
vercel link
```

`vercel link` asks a few questions. Create a new project.

**Find your app's address.** On vercel.com, open the project, then **Settings > Domains**. Copy the address that ends in `.vercel.app`. Nothing is there yet, but later steps ask for it. This guide calls it `YOUR-APP.vercel.app`. If none is listed, go on without it: it appears after you deploy in step 6.

Now give the project a database and private file storage. On vercel.com, open the project, then **Storage**:

1. **Create Database > Neon.** Connect it to the project for all environments.
2. **Create Storage > Blob.** Set access to **Private**. Connect it to the project for all environments, including Development.

Copy their settings to your computer:

```bash
vercel env pull .env.local
```

*It worked if* `.env.local` now has `DATABASE_URL`, `DATABASE_URL_UNPOOLED` and `BLOB_STORE_ID`. It holds secrets, and git ignores it.

## 3. Make the secrets and tables

```bash
node scripts/new-secrets.ts
node --env-file=.env.local scripts/migrate.ts
```

*It worked if* the first says `Added to .env.local:` with five names, and the second says `Applied:` with the migration files.

Then make a key at [Google AI Studio](https://aistudio.google.com/apikey) and put it in `.env.local`:

```
GEMINI_API_KEY=YOUR-KEY
```

A free key works, but it has no Google Search, so the bot can look up GitHub repos and not other tools.

Two more settings are optional. Leave them out if you are unsure:

- `GITHUB_TOKEN` lets the bot look up more repos per hour. Make a [fine-grained token](https://github.com/settings/personal-access-tokens/new) with access to **Public repositories** only and no other permissions.
- `DAILY_ITEM_CAP` is how many reels are read per day before the rest wait. It is 50 if you leave it out.

## 4. Create the Meta app

An "app" here is only a registration that lets your server talk to Instagram. Nobody installs it.

1. Open [developers.facebook.com/apps](https://developers.facebook.com/apps) and click **Create App**. Register as a developer if it asks.
2. For the use case, choose **Manage messaging & content on Instagram**.
3. When it asks for a **business portfolio**, choose one or create one. This matters: without a portfolio, the page you need in step 5 does not appear. You do not need to verify the business.
4. Open **App settings > Basic**. Copy the **App ID** and **App secret** into `.env.local`:

   ```
   META_APP_ID=YOUR-APP-ID
   META_APP_SECRET=YOUR-APP-SECRET
   ```

   Use these, not the separate "Instagram app ID" and secret shown on other pages.
5. **Make a privacy page.** Meta wants its address before you can publish the app in step 7. One free way: open [gist.github.com](https://gist.github.com), name the file `privacy.md`, paste the text below with your own names in it, and choose **Create public gist**. Copy the page's address into **Privacy policy URL** on the same **Basic** page, add an icon and a category, and save.

   ```
   # Privacy policy for YOUR-BOT-NAME

   This is a private bot. It serves one person, its owner.

   - It reads only the Instagram messages its owner sends to @YOUR-BOT. Messages from anyone else are not saved.
   - It saves the posts the owner shares, their captions, the owner's notes, and what was said and shown in them.
   - It uses Vercel for hosting, Neon for its database, Google Gemini to read videos, and GitHub to look up code projects.
   - Videos are deleted after they are read. When the owner unsends a message, what was saved from it is deleted.
   - Nothing is sold or used for advertising.

   Questions: YOUR-EMAIL
   ```

## 5. Connect the bot's account

In the App Dashboard, open **Use cases > Manage messaging & content on Instagram > Customize > API setup with Unified login**.

1. **Choose the permissions.** Under **Configure your app**, select **Create new configuration**. Open its preview and select **Edit permissions**. Keep only `instagram_basic` and `instagram_manage_messages`, because the bot uses nothing else. If you can choose when the token expires, choose never. Then select **Use this configuration**. If it asks for a redirect URL, enter `https://YOUR-APP.vercel.app/`, or your privacy page's address if you do not have that yet. The bot never uses it.
2. **Invite both Instagram accounts as testers.** Under **Generate access tokens**, select **Add account** and invite the bot's account. Then open **App roles > Roles**, and add your own account as an **Instagram Tester** too. Without that, Meta does not pass on your messages.
3. **Accept both invitations.** On instagram.com, signed in to each account in turn: **Settings > Website permissions > Apps and websites > Tester invites**.
4. **Generate the token.** Back under **Generate access tokens**, select **Generate token** next to the bot's account, and log in as the bot. Copy the token now, because Meta shows it once.

Save the token. Paste it when asked; it stays hidden:

```bash
node --env-file=.env.local scripts/save-token.ts
```

The first time, it stops with `IG_ACCOUNT_ID is not set yet` and shows the bot's account number. Add it to `.env.local`:

```
IG_ACCOUNT_ID=THE-NUMBER
```

Run the same command again and paste the same token.

*It worked if* it says `Saved. This token is for @YOUR-BOT`.

**Allow access to messages.** On your phone, in the Instagram app, signed in as the bot: **Settings > Messages and story replies > Message controls > Connected tools**, and turn on **Allow access to messages**. Some versions call the middle step **Message requests**. This setting only appears after an app is connected, so do it now and not earlier.

## 6. Deploy

Your server needs the settings too. On vercel.com, open the project, then **Settings > Environment Variables**. Add these eight for **Production**, with the values from `.env.local`:

`META_APP_SECRET`, `META_VERIFY_TOKEN`, `IG_ACCOUNT_ID`, `PAIRING_CODE`, `GEMINI_API_KEY`, `MCP_KEY_SHA256`, `TOKEN_ENCRYPTION_KEY`, `CRON_SECRET`

If you chose a `GITHUB_TOKEN` or a `DAILY_ITEM_CAP`, add those too. The database and storage settings are already there. Then:

```bash
vercel deploy --prod
```

*It worked if* the deployment finishes, and opening `https://YOUR-APP.vercel.app/api/mcp` in a browser shows an error 401. That means it is running and refusing strangers.

Copy the address from the project's page instead of typing it, open it once to be sure it is yours, and add it to `.env.local` with nothing after it:

```
APP_URL=https://YOUR-APP.vercel.app
```

Use exactly that address from here on. Meta sends your messages to whatever address you give it, so a typo would send them to a stranger.

**Limit strangers.** Anyone can send requests to the webhook address. This makes Vercel refuse a source that sends more than 100 a minute. The free plan includes one such rule:

```bash
vercel firewall rules add "Limit the webhook" --condition '{"type":"path","op":"eq","value":"/api/instagram"}' --action rate_limit --rate-limit-window 60 --rate-limit-requests 100 --rate-limit-keys ip --yes
vercel firewall publish
```

## 7. Point Meta at your server

1. In the App Dashboard, back on **API setup with Unified login**, open **Configure webhooks**:
   - **Callback URL:** the value of `APP_URL`, then `/api/instagram`. For example, `https://YOUR-APP.vercel.app/api/instagram`
   - **Verify token:** the value of `META_VERIFY_TOKEN` in `.env.local`
2. Select **Verify and save**. Then subscribe to the **messages** field.
3. Go on without publishing the app. Meta's documentation asks for it, but messages between two accepted testers have arrived without it. Only if the bot never answers in step 8, come back and click **Publish** in the left menu. If it asks for a privacy policy, an icon or a category, you skipped part of step 4. You do not need App Review, because the bot only serves accounts you own.
4. Turn on messages for the bot's account:

   ```bash
   node --env-file=.env.local scripts/subscribe.ts
   ```

*It worked if* it says `Subscribed to messages`.

## 8. Pair it with you

From **your own** Instagram account, send the bot the value of `PAIRING_CODE` in `.env.local` as a normal message. The first sender becomes its only user, so do it before you tell anyone about the bot. If the message lands in the bot's requests, accept it there.

*It worked if* it answers `Paired. Share a reel with me and I'll read it for Claude.`

## 9. Connect Claude

1. Open [claude.ai/customize/connectors](https://claude.ai/customize/connectors) and choose **Add > Add custom connector**.
2. Enter `https://YOUR-APP.vercel.app/api/mcp`, with no slash at the end, and click **Continue**.
3. Under **Request headers**, add a header:
   - **Name:** `Authorization`
   - **Value:** `Bearer YOUR-KEY`. That is the word `Bearer`, one space, then the key from `.env.mcp-key.local`.

   If you see **API key** instead, enter the key alone and set **Send as** to **Authorization: Bearer**.
4. Click **Add**.

*It worked if* the connector lists three tools: `reels_list`, `reels_search` and `reels_get`. It then works in Claude on your phone too.

## 10. Check it with one real reel

```bash
node --env-file=.env.local scripts/check-setup.ts
```

Every line should start with `OK`. If one says `FIX`, do what it says and run it again.

Now open any reel in Instagram, tap **Share**, and send it to the bot. Within a few minutes it answers `Saved:` and a title. Then ask Claude: *what was the reel I just sent?*

If the bot stays silent but every line is `OK`, check the three things that cannot be tested from your computer: **both** accounts accepted their tester invites, the app is **published** if nothing arrives without that, and you sent the reel from the account you paired.

## Update to a newer version

```bash
git pull
npm install
vercel env pull .env.local
node --env-file=.env.local scripts/migrate.ts
vercel deploy --prod
node --env-file=.env.local scripts/check-setup.ts
```

Migrate before you deploy, because new code expects the new tables. `Nothing to apply` is a normal answer.

## Change a secret

| To replace | Do this |
| --- | --- |
| The Instagram token | Generate a new one (step 5) and run `scripts/save-token.ts`. No deploy needed. |
| Claude's key | Delete the `MCP_KEY_SHA256` line from `.env.local` and the file `.env.mcp-key.local`. Run `scripts/new-secrets.ts`, update `MCP_KEY_SHA256` in Vercel, deploy, then remove the connector in Claude and add it again. |
| `TOKEN_ENCRYPTION_KEY` | Change it in both places and deploy, then run `scripts/save-token.ts` again. |

## Public pages

Meta's API passes on a shared reel as a caption and a link, without the video. If you set `READ_PUBLIC_PAGES` to `on`, the bot opens
the post's public embed page, the one Instagram offers for showing a post on other websites, and takes the video or the slides from it.

**Know this first.** Instagram's terms forbid collecting data by automated means without its written permission, and this is
automated. Instagram could block it, or act against your Meta app or accounts. It is off unless you decide otherwise.

To keep it small, the bot asks only for the page of a post that you send it yourself, and at most three times if a try to read it failed. It uses no login and no cookies, says its own name, never
tries another way when it is refused, and leaves alone any video that Instagram keeps to its app. The video is deleted once it was read.

To turn it on, add `READ_PUBLIC_PAGES` with the value `on` in Vercel, for **Production**, and deploy. To turn it off, remove it and deploy.

## If a wrong address was ever registered

If Meta ever had a wrong callback URL, whoever owns that address may have seen `META_VERIFY_TOKEN`, your `PAIRING_CODE` and your messages. Correct the address in **Configure webhooks** and in `APP_URL` first. Then replace all three secrets, including Claude's key:

```bash
grep -vE '^(PAIRING_CODE|META_VERIFY_TOKEN|MCP_KEY_SHA256)=' .env.local > .env.local.tmp && mv .env.local.tmp .env.local
rm -f .env.mcp-key.local
node scripts/new-secrets.ts
for name in PAIRING_CODE META_VERIFY_TOKEN MCP_KEY_SHA256; do grep "^$name=" .env.local | cut -d= -f2- | tr -d '\n' | vercel env update "$name" --environment production --yes; done
vercel deploy --prod
```

After that:

1. In **Configure webhooks**, enter the new `META_VERIFY_TOKEN` and verify again.
2. In Claude, remove the connector and add it again with the new key (step 9).
3. Send the bot the new `PAIRING_CODE`. If it answers `Paired`, you are still its only user. If it stays silent, someone else may have paired first. Unpair them, then send the code again:

   ```bash
   node --env-file=.env.local --input-type=module -e 'import { db } from "./src/db.ts"; await db().query("DELETE FROM owner"); await db().end();'
   ```
4. Run `scripts/check-setup.ts` again.

## Delete everything

1. In Claude, remove the connector.
2. In the App Dashboard, delete the app. Look under **App settings > Advanced**, or in the menu on the app's card in the list of your apps. Your server gets nothing from then on, and the token stops working.
3. On vercel.com, under **Storage**, delete the database and the Blob store. This removes every saved reel, note and video for good.
4. In the Vercel project's **Settings**, delete the project.
5. Delete the folder on your computer. It holds `.env.local` and `.env.mcp-key.local`.
6. Delete the Gemini key in Google AI Studio.

To remove one reel only, unsend it in Instagram. What was saved from it is deleted.
