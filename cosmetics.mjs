import { getStore } from '@netlify/blobs';
import { handleCosmeticsRequest } from './lib/cosmetics-api.mjs';

export default async function cosmeticsHandler(request) {
  try {
    const store = getStore({ name: 'articraft-visuals-share-v1', consistency: 'strong' });
    return await handleCosmeticsRequest(request, store);
  } catch (error) {
    console.error('[ArtiCraft Visual Sync] Storage error:', String(error?.message || error));
    return Response.json(
      { ok: false, error: 'Visual sync storage is unavailable' },
      { status: 503, headers: { 'Cache-Control': 'no-store' } },
    );
  }
}
