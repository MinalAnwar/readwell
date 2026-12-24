# Reader

A free reading app for people who lose focus in long books. Open a PDF or paste text, then tap any word to see its meaning in English and Urdu, save it, and listen to the page read aloud.

## Features

- Open PDFs and read them page by page, with no Prev/Next buttons. Just scroll.
- Tap a word for an English meaning, an example sentence and an Urdu meaning.
- Google search and Google Translate buttons in every word popup.
- Saved words list, which you can remove from.
- Listen (read aloud) that starts from the word you tapped, and highlights each word.
- Resume banner: reopens the last page you read.
- "Mark where I stopped" saves the date, book, page and pages read to a reading log.
- Page goal, reading pace counter, text size, line spacing, Light / Sepia / Dark themes.
- Focus line and hide-top-bar for less distraction.
- Installable on a phone (add to home screen) and works offline for the app itself.
- Optional sync of reading position and saved words between devices (see below).

## Run it

It is a static site. Any static host works.

First make your own `config.js` from the example (it is not in this repo, so that nobody's keys are):

```bash
cp config.example.js config.js
```

Leave it as it is for a reader on one device. For sync between devices, fill it in as described under *Device sync* below.

**Locally:** serve the folder with any static server, for example:

```bash
npx serve .
# or
python3 -m http.server 8080
```

Then open the printed address. Opening `index.html` directly will not load the module files, so use a server.

**Netlify Drop:** go to https://app.netlify.com/drop and drag the folder in. Deploy the `reader` folder itself, not a parent folder.

## Device sync (optional, set up your own Supabase)

Sync shares your reading position and saved words between devices for the same signed-in email. Books are not uploaded: open the same PDF on each device. Each person who uses sync needs their own Supabase project, or can run the app on one device with sync left off.

### 1. Create a Supabase project

1. Sign up at https://supabase.com and click **New project**.
2. Give it a name (for example `reader`), set a database password, and pick a region near you.
3. Wait for the project to finish setting up (1-2 minutes).

### 2. Create the tables

1. In the left menu, open **SQL Editor** and click **New query**.
2. Paste the whole content of `supabase.sql` and click **Run**. It should say "Success".

### 3. Set the site address for sign-in links

1. Open **Authentication → URL Configuration**.
2. Set **Site URL** to the address where you deploy the app, for example `https://your-site.netlify.app`. Save.

Sign-in links send you to this address, so it must match your deployed app.

### 4. Copy the project URL and publishable key

1. Open **Project Settings → Data API** (or **API**). The **Project URL** is at the top, looks like `https://abcd1234.supabase.co`. Copy it.
2. Open **Project Settings → API Keys**. Copy the **publishable** key (starts with `sb_publishable_`). If your project shows the older **anon public** key instead, copy that.
3. Never copy or use the **secret** or **service_role** key in this app.

### 5. Put them in `config.js`

Copy `config.example.js` to `config.js` if you have not already, then fill in the two lines:

```js
export const SUPABASE_URL = "https://abcd1234.supabase.co";
export const SUPABASE_ANON_KEY = "sb_publishable_...";
```

`config.js` is in `.gitignore`, so your keys stay on your machine and are never committed. Leave both empty to turn sync off. The publishable key is safe to publish, because the rules in `supabase.sql` only let each signed-in person read and write their own rows.

### 6. Deploy and sign in

1. Deploy the folder (see *Run it*).
2. Open the app, press **Aa**, then **Sign in**, and type your email.
3. Open the link in the email on the same device. Then sign in on your other devices with the same email.

## Notes and limits

- Meanings come from the free dictionary API (dictionaryapi.dev). Urdu comes from free translators (MyMemory, then Google). Free services have daily limits, so an Urdu line can be empty for a while.
- Reading data stays in the browser on each device, except the position and words when sync is on.
- PDF rendering uses pdf.js from a CDN, so the first PDF needs internet.
- Tapping a word needs a single tap. Double-clicking a word on other sites is handled by the optional Chrome extension, not by this app.

## Files

| File | What it does |
| --- | --- |
| `index.html` | Page layout and the top bar |
| `app.js` | Reader, word popup, settings, reading log |
| `style.css` | Layout and themes |
| `sync.js` | Optional sign-in and device sync |
| `config.example.js` | Template for `config.js`. Copy it, then fill in your own keys |
| `supabase.sql` | Database tables and privacy rules for sync |
| `sw.js`, `manifest.json`, `icon.svg` | Offline shell and home-screen install |

## License

MIT. See `LICENSE`.
