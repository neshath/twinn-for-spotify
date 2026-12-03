# Twinn for Spotify

Drop your Spotify Wrapped screenshots to meet your **Audio Twin** one to one, find your music twins around the world, and hang out in Twin Plaza.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/neshath/twinn-for-spotify)

## Put it live

Cloudflare dashboard → **Workers & Pages** → **Create** → **Import a repository** → pick this repo → **Deploy**.
The database and plaza rooms are created on the first deploy, and every push to `main` goes live automatically.

## Short link (twinn.pages.dev)

Every copy of the page (this Worker, any extra Worker, the Pages site) talks to one backend,
`twinn-for-spotify.mneshath7.workers.dev/api`, so everyone shares the same twins and the same plaza.

`pages/index.html` (with `pages/cities.json`) is for a Cloudflare Pages project:
Workers & Pages → Create → Pages → Import an existing Git repository → this repo → project name `twinn`,
framework preset **None**, build command empty, build output directory **`pages`** → Save and Deploy.
Both links share the same twins and the same plaza.

## What runs where (all on Cloudflare)

- `public/index.html`: the whole site (served free, unlimited)
- `pages/index.html`: the same site for the short pages.dev link
- `src/worker.js`: the API and twin search on a D1 database, plus Twin Plaza rooms on Durable Objects (up to 50 people per room)
- Audio Twin pairing: your own details (city, age, star sign, when you listen, when you joined) are matched against other people's
  Spotify Audio Twin cards, both ways. A match gets a private Twin Room for just the two of you. These details are never shown to anyone.
- Screenshot reader: Workers AI vision (`@cf/meta/llama-4-scout-17b-16e-instruct`) through the `AI` binding. Screenshots are read and
  dropped, never stored. When the free daily AI allowance runs out, the page reads screenshots on the phone instead.

The database tables are created automatically on first use, so there's no setup step.

## Free plan in short

- Page views: unlimited
- API: 100,000 requests a day
- Plaza: 100,000 room requests and 13,000 GB-s a day
- Database: 5M rows read and 100k rows written a day, 5 GB
- Screenshot reader (Workers AI): 10,000 neurons a day, roughly 100+ screenshots; after that the on-phone reader takes over

If a daily limit is hit, that part pauses until 00:00 UTC. Nothing is ever billed on the free plan.

Made by [@nesh3d](https://x.com/nesh3d) · Tips: [paypal.me/nesh3d](https://paypal.me/nesh3d)
