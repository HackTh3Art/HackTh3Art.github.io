# HackTheArt Website

This repository contains the source code for the HackTheArt website: **https://hacktheart.ro**.

It is a Jekyll site built on top of the `jekyll-theme-chirpy` theme.

## Tech stack

- Jekyll
- Ruby + Bundler
- `jekyll-theme-chirpy`
- `html-proofer` for local link/content checks

## Repository structure

- `/_config.yml` — main Jekyll site configuration
- `/_posts/` — blog/news posts
- `/_tabs/` — top-level pages (About, Categories, Team, etc.)
- `/assets/` — CSS, JS, images, and static assets
- `/images/` — additional image content
- `/tools/run.sh` — helper script for local development server
- `/tools/test.sh` — helper script for production build + HTML checks

## Local setup

1. Install Ruby (version compatible with the current `Gemfile`).
2. Install dependencies:

   ```bash
   bundle install
   ```

## Run locally

Start the local development server:

```bash
bash /home/runner/work/HackTh3Art.github.io/HackTh3Art.github.io/tools/run.sh
```

Optional flags:

- `-H, --host <HOST>` — bind to a custom host
- `-p, --production` — run with `JEKYLL_ENV=production`

## Build and validate

Build and run HTML checks:

```bash
bash /home/runner/work/HackTh3Art.github.io/HackTh3Art.github.io/tools/test.sh
```

You can also pass custom config files:

```bash
bash /home/runner/work/HackTh3Art.github.io/HackTh3Art.github.io/tools/test.sh -c "_config.yml"
```

## Content workflow

### Add a post

1. Create a Markdown file in `/_posts/` using Jekyll naming convention: `YYYY-MM-DD-title.md`.
2. Add front matter (`title`, `date`, `categories`, `tags`, etc.).
3. Preview locally with `tools/run.sh`.

### Update navigation pages

Edit or add files in `/_tabs/` and define front matter fields such as:

- `icon`
- `order`

## Deployment notes

The repository includes deployment and rollback notes in `ROLLBACK.md` for the production hosting workflow.

## Newsletter Worker

The newsletter form posts to a Cloudflare Worker in `workers/newsletter`. The Worker runs at `hacktheart-newsletter.th3mujd11.workers.dev` and keeps the Posta API key outside the browser. It also serves the live calendar feed (`/api/events`, `/calendar.ics`) from the public Google Calendar.

Signups use double opt-in: the form makes the Worker email a signed confirmation link (via Posta's send API), and only clicking **Confirm** on that link subscribes the address to the `HackTheArt Newsletter` list in the HackTheArt workspace. Signups are limited to 5 per IP and 1 confirmation email per address per minute, and a hidden honeypot field drops simple bots.

Secrets (set with `npx wrangler secret put <NAME>` from `workers/newsletter`):

- `POSTA_API_KEY`: API key from the **HackTheArt** Posta workspace. It needs permission to send email and to subscribe to lists. **It expires on 2027-03-05; rotate it before then.**
- `CONFIRM_SIGNING_KEY`: a random string of 32 or more bytes, for example from `openssl rand -base64 32`. Changing it invalidates confirmation links that haven't been clicked yet.

The Posta URL and the list name are constants in `src/newsletter.ts`. The permitted website origin and the confirmation sender (`POSTA_FROM`, which must be on a domain verified in the HackTheArt workspace) are set in `wrangler.jsonc`. Deploy with `npm run deploy`.
