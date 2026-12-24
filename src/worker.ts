import playlistHandler from './handlers/playlistHandler';
import videoHandler from './handlers/videoHandler';
import { Env, PublicCacheEntry } from './types/types';
import {
	deleteExpiredCacheEntries,
	getCacheEntry,
	getCountCacheEntries,
	getURLType,
	listCacheEntriesPaginated,
	renderGenericTemplate,
	stripTracking,
	cacheKeyForRequest,
	isVerifiedPreviewBot,
	updatePublicCount,
} from './utils';
import template from './templates/db_listing.html';
import { config, getRandomApiInstance, isListingBanned, robots } from './constants';
import embedImageHandler from './handlers/embedImageHandler';
import channelHandler from './handlers/channelHandler';

import { Buffer } from 'node:buffer';

declare global {
	interface URLSearchParams {
		getCaseInsensitive(param: string): string | null;
	}
}

URLSearchParams.prototype.getCaseInsensitive = function (param) {
	const lowercasedParam = param.toLowerCase();
	for (const [key, value] of this.entries()) {
		if (key.toLowerCase() === lowercasedParam) {
			return value;
		}
	}
	return null;
};

function isContentPath(pathname: string): boolean {
	if (pathname.startsWith('/img/')) return true;
	if (
		pathname.startsWith('/watch') ||
		pathname.startsWith('/shorts') ||
		pathname.startsWith('/embed') ||
		pathname.startsWith('/live') ||
		pathname.startsWith('/playlist') ||
		pathname.startsWith('/channel') ||
		pathname.startsWith('/c/') ||
		pathname.startsWith('/@') ||
		pathname.startsWith('/user/')
	)
		return true;
	return /^\/[A-Za-z0-9_-]{11}$/.test(pathname);
}

function uncachedRedirectUrl(requestUrl: string): string {
	const url = new URL(requestUrl);
	const suffix = url.pathname + url.search;
	let target: string;
	if (url.hostname === 'koutu.be' || url.hostname === 'www.koutu.be' || url.hostname === 'youtu.be' || url.hostname === 'www.youtu.be') {
		target = `https://youtu.be${suffix}`;
	} else if (url.hostname.startsWith('music.') || url.hostname.startsWith('www.music.')) {
		target = `https://music.youtube.com${suffix}`;
	} else if (url.hostname.startsWith('m.')) {
		target = `https://m.youtube.com${suffix}`;
	} else {
		target = `https://www.youtube.com${suffix}`;
	}
	return stripTracking(target);
}

async function withTiming(handler: () => Promise<Response>): Promise<Response> {
	const startTime = performance.now();
	const response = await handler();
	const duration = performance.now() - startTime;
	console.log({request_duration: duration});
	return response;
}

export default {
	async scheduled(event: ScheduledEvent, env: Env) {
		const deleted = await deleteExpiredCacheEntries(env.D1_DB);
		console.log({deleted_cache_entries: deleted, timestamp: new Date().toISOString()});
		await updatePublicCount(env.D1_DB);
	},

	async fetch(request: Request, env: Env, ctx: ExecutionContext): Promise<Response> {
		return withTiming(async () => {
			if (new URL(request.url).pathname === '/') {
				async function getListing(_request: Request) {
					// fuck facebook
					if (isListingBanned(_request.headers.get('user-agent') || '')) {
						return new Response('Not for crawlers.', { status: 403, headers: { 'Content-Type': 'text/plain' } });
					}

					const cache = caches.default;
					const cacheKey = new Request(new URL(_request.url).toString(), { method: 'GET' });
					const cached = await cache.match(cacheKey);
					if (cached) return cached;

					const searchParams = new URL(_request.url).searchParams;
					const page = parseInt(searchParams.get('page') || '1', 10) || 1;
					const cursorParam = (name: string) => {
						const value = searchParams.get(name);
						return value && value.length < 2048 ? value : undefined;
					};
					const after = cursorParam('after');
					const before = cursorParam('before');
					const { entries, total } = await listCacheEntriesPaginated(env.D1_DB, page, 100, after, before);

					let obj = entries.map((key) => {
						if (typeof key.name !== 'string' || key.name.startsWith('rateLimit:') || key.name.startsWith('api:') || key.name.startsWith('resolvedUrl:')) return;

						try {
							const url = new URL(key.name);
							if (url.searchParams.get('nocache') !== null) return;
							if (url.pathname.startsWith('/api')) return; // skip api entries, they are still in the db just not publicly listed

							const timecode = url.searchParams.get('t') || url.searchParams.get('time_continue');
							const obj: PublicCacheEntry = {
								url: url.href.replace(url.origin, '').replace('/', ''),
								type: getURLType(url),
								timecode: timecode || '',
								expiration: key?.expiration || 0,
								size: url.searchParams.get('size') || '',
								itag: (function () {
									const itag = url.searchParams.get('itag');
									if (itag === '18') return '360p';
									if (itag === '22') return '720p';
									return itag || '';
								})(),
								dearrow: url.searchParams.get('dearrow') !== null ? 'Yes' : '',
								stock: url.searchParams.get('stock') !== null ? 'Yes' : '',
							};

							return obj;
						} catch (e) {
							return;
						}
					});

					obj = obj.filter(Boolean);

					const body = template
						.replace('$CACHE_ENTRIES', () => JSON.stringify(obj).replace(/</g, '\\u003c'))
						.replace('$COUNT_ENTRIES', () => String(total))
						.replace(
							'$CURSORS',
							() =>
								JSON.stringify({
									next: entries.length === 100 ? entries[entries.length - 1].name : '',
									prev: entries.length > 0 ? entries[0].name : '',
								})
						);

					const response = new Response(body, {
						headers: {
							'Content-Type': 'text/html',
							'Cache-Control': 'public, max-age=60',
							'X-Robots-Tag': 'noindex, nofollow',
						},
					});
					ctx.waitUntil(cache.put(cacheKey, response.clone()));
					return response;
				}

				return getListing(request);
			}

			if (new URL(request.url).pathname === '/robots.txt') {
				return new Response(robots, {
					headers: { 'Content-Type': 'text/plain' },
				});
			}

			if (new URL(request.url).pathname === '/status' || new URL(request.url).pathname === '/api/status') {
				const count = await getCountCacheEntries(env.D1_DB);
				const body = JSON.stringify({ count, status: 'ok' });
				return new Response(body, {
					headers: { 'Content-Type': 'application/json' },
				});
			}

			// if we fetch oembed, get all params and return them as json
			// (not cached - before cache check)
			if (request.url.includes('oembed.json')) {
				let params: { [key: string]: string } = {};

				// get all params
				new URL(request.url).searchParams.forEach((value, key) => {
					params[key] = value;
				});

				// return them as json
				return new Response(JSON.stringify(params), {
					headers: {
						'Content-Type': 'application/json',
					},
				});
			}

			const MAX_RETRIES = 1;

			for (let attempt = 0; attempt < MAX_RETRIES; attempt++) {
				config.api_base = getRandomApiInstance();

				if (env.IV_AUTH && env.IV_DOMAIN) {
					config.api_base = 'https://' + env.IV_DOMAIN;
					config.auth = env.IV_AUTH;
				}
				config.fallback_base = env.IV_FALLBACK_DOMAIN ? 'https://' + env.IV_FALLBACK_DOMAIN : '';

				try {
					const url = cacheKeyForRequest(request.url);
					const cache = await getCacheEntry(env.D1_DB, url);
					const shouldCache = new URL(request.url).searchParams.getCaseInsensitive('nocache') === null;
					if (cache && shouldCache) {
						console.log({cache_hit_url: url});
						if (cache.headers['Content-Type'] === 'image/png') {
							const binaryData = Buffer.from(cache.response, 'base64');
							return new Response(binaryData, {
								headers: cache.headers,
							});
						}
						return new Response(cache.response, {
							headers: cache.headers,
						});
					}
				} catch (e) {
					console.error('Cache error', e);
				}

				const urlObj = new URL(request.url);
				const isApi = urlObj.pathname.startsWith('/api');

				// Non-preview-bot requests are cache-only. Generating an uncached
				// page means calling Invidious, so bounce them to YouTube instead.
				if (!isApi && isContentPath(urlObj.pathname) && !isVerifiedPreviewBot(request)) {
					return new Response(null, {
						status: 302,
						headers: {
							Location: uncachedRedirectUrl(request.url),
							'Cache-Control': 'no-store',
						},
					});
				}

				// if subdomain is img, embedImageHandler
				if ((urlObj.pathname.startsWith('/img/') || (isApi && urlObj.pathname.startsWith('/api/img/'))) && config.enableImageEmbeds) {
					return embedImageHandler.handleEmbedImage(request, env, isApi, ctx);
				}

				let originalPath = request.url.replace(new URL(request.url).origin, '');
				if (isApi && originalPath.startsWith('/api')) {
					originalPath = originalPath.substring(4);
				}

				const isPlaylist = originalPath.startsWith('/playlist');
				const isChannel =
					originalPath.startsWith('/channel') ||
					originalPath.startsWith('/c/') ||
					originalPath.startsWith('/@') ||
					originalPath.startsWith('/user/');

				try {
					let result;
					if (isPlaylist) {
						result = await playlistHandler.handlePlaylist(request, env, isApi, ctx);
					} else if (isChannel) {
						result = await channelHandler.handleChannel(request, env, isApi, ctx);
					} else {
						result = await videoHandler.handleVideo(request, env, isApi, ctx);
					}
					return result;
				} catch (e) {
					console.error('Error', e);
					let errorMessage = 'Could not fetch. This response was not cached';

					if ((e as Error).message === 'Invidious seems to have died')
						errorMessage =
							'Invidious returned an error indicating that YouTube is fighting unofficial access to their API. This response was not cached.';

					if (isApi) {
						return new Response(JSON.stringify({ error: errorMessage }), {
							status: 200,
							headers: { 'Content-Type': 'application/json' },
						});
					}

					const template = renderGenericTemplate(errorMessage, config.appLink, request, 'Error');
					return new Response(template, {
						status: 200,
						headers: {
							'Content-Type': 'text/html',
						},
					});
				}
			}

			const errorMessage = 'Could not fetch after several retries. This response was not cached.';
			const errorTemplate = renderGenericTemplate(errorMessage, config.appLink, request, 'Error');
			return new Response(errorTemplate, {
				status: 200,
				headers: {
					'Content-Type': 'text/html',
				},
			});
		});
	},
};
