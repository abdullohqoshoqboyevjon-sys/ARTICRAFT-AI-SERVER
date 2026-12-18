ArtiCraft Visual Sync — Netlify deployment package

This package contains the Netlify Functions source for the existing articraft-ai-server site.

Included:
- netlify/functions/ai.mjs (keep the existing Gemini AI function)
- netlify/functions/cosmetics.mjs (new multiplayer cosmetic sync endpoint)
- netlify/functions/lib/cosmetics-api.mjs (shared sync handler)
- package.json (@netlify/blobs dependency)
- netlify.toml (functions directory and bundler configuration)

IMPORTANT DEPLOYMENT NOTE
This is source code for Netlify Functions, not a static website output folder. Do not create a second site by uploading only these files as static assets.

Deploy it to the EXISTING articraft-ai-server project by adding/replacing these files in the root of that site's connected source repository, then trigger a deploy. Alternatively, from this extracted folder run Netlify CLI after linking it to the existing site:
  npm install
  npx netlify link
  npx netlify deploy --prod

The `ai.mjs` file is included to preserve the Gemini endpoint. Keep the existing GEMINI_API_KEY environment variable configured in Netlify; do not put the key in these files.

After a successful deploy, test:
https://articraft-ai-server.netlify.app/.netlify/functions/cosmetics?action=health&server=global
Expected response: {"ok":true,"service":"ArtiCraft Visual Sync",...}

This health check only confirms the function and storage are available. Both players still need the compatible ArtiCraft Visuals client mod.
