# Twinn for Spotify

Drop your Spotify Wrapped screenshot, find your music twins around the world, and hang out with them in Twin Plaza.

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/neshath/twinn-for-spotify)

## Put it live

Cloudflare dashboard → **Workers & Pages** → **Create** → **Import a repository** → pick this repo → **Deploy**.
The database and plaza rooms are created on the first deploy, and every push to `main` goes live automatically.

## What runs where (all on Cloudflare)

- `public/index.html`: the whole site (served free, unlimited)
- `src/worker.js`: the API and twin search on a D1 database, plus Twin Plaza rooms on Durable Objects (up to 50 people per room)

The database tables are created automatically on first use, so there's no setup step.

## Free plan in short

- Page views: unlimited
- API: 100,000 requests a day
- Plaza: 100,000 room requests and 13,000 GB-s a day
- Database: 5M rows read and 100k rows written a day, 5 GB

If a daily limit is hit, that part pauses until 00:00 UTC. Nothing is ever billed on the free plan.

Made by [@nesh3d](https://x.com/nesh3d) · Tips: [paypal.me/nesh3d](https://paypal.me/nesh3d)
