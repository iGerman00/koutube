import { config } from './constants';
import { RYDResponse, PlaylistInfo, Video, ChannelInfo, DeArrowResponse, CacheData, CacheDataEntry, ResolvedURL } from './types/types';

export function getURLType(url: URL): string {
	const isShorts = url.pathname.startsWith('/shorts');
	const isWatch = url.pathname.startsWith('/watch');
	const isEmbed = url.pathname.startsWith('/embed');
	const isPlaylist = url.pathname.startsWith('/playlist');
	const isMusic = url.origin.startsWith('https://music') || url.origin.startsWith('https://www.music');
	const isChannel =
		url.pathname.startsWith('/channel') ||
		url.pathname.startsWith('/c') ||
		url.pathname.startsWith('/@') ||
		url.pathname.startsWith('/user/');
	const isImage = url.pathname.startsWith('/img');

	switch (true) {
		case isShorts:
			return 'shorts';
		case isWatch:
			return 'video';
		case isEmbed:
			return 'embed';
		case isPlaylist:
			return 'playlist';
		case isMusic:
			return 'music';
		case isChannel:
			return 'channel';
		case isImage:
			return 'image';
		default:
			return 'video';
	}
}

export async function isChannelVerified(channelId: string): Promise<boolean> {
	if (!config.enableTickCheck) return false;
	const page = await fetch(`${config.api_base}/api/v1/channels/${channelId}?hl=en`, {
		headers: {
			// set language to english
			'Accept-Language': 'en-US,en;q=0.9',
			'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
			Authorization: config.auth,
		},
	});
	const json = (await page.json()) as { authorVerified: boolean };
	return json.authorVerified;
}

const INVIDIOUS_HEADERS = {
	// set language to english
	'Accept-Language': 'en-US,en;q=0.9',
	'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
};

// broken instance errors
const INSTANCE_FAILURE_RE =
	/please sign in|our community|not a bot|likely blocked|companion|isn't the requested video|connection (refused|reset)|failed to connect|connect error|timed? ?out/i;

let fallbackPausedUntil = 0;

async function fetchFallback<T extends { error?: string }>(path: string): Promise<T | undefined> {
	if (Date.now() < fallbackPausedUntil) {
		console.log({ message: `Fallback paused, skipped ${path}`, fallback: 'paused', path, until: new Date(fallbackPausedUntil).toISOString() });
		return undefined;
	}

	const url = config.fallback_base + path;
	const startTime = performance.now();
	try {
		// dont send auth!
		const page = await fetch(url, { headers: INVIDIOUS_HEADERS, signal: AbortSignal.timeout(10_000) });
		if (page.status === 429 || page.status === 403) {
			// the owner asked to be told about these, along with the time and url
			console.error({ message: `Fallback refused with ${page.status}: ${url}`, fallback_refused: page.status, url, time: new Date().toISOString() });
			if (page.status === 429) {
				const retryAfter = Number(page.headers.get('Retry-After'));
				fallbackPausedUntil = Date.now() + (retryAfter > 0 ? retryAfter : 60) * 1000;
				const until = new Date(fallbackPausedUntil).toISOString();
				console.error({ message: `Fallback paused until ${until}`, fallback_paused_until: until }); // log visible in CF observability
			}
			return undefined;
		}
		const json = (await page.json()) as T;
		if (json.error ? INSTANCE_FAILURE_RE.test(json.error) : !page.ok) {
			console.error({ message: `Fallback failed: ${json.error ?? page.status}`, fallback_failed: json.error ?? page.status, url });
			return undefined;
		}
		console.log({ message: `Fallback answered ${path}`, fallback: 'api', path, duration: performance.now() - startTime });
		return json;
	} catch (e) {
		console.error({ message: `Fallback failed: ${e}`, fallback_failed: String(e), url });
		return undefined;
	}
}

async function fetchInvidious<T extends { error?: string }>(
	path: string,
	{ db, cacheKey, allowFallback = true }: { db?: D1Database; cacheKey?: string; allowFallback?: boolean } = {}
): Promise<{ json: T; fromFallback: boolean }> {
	const useFallback = allowFallback && config.fallback_base !== '';
	let json: T | undefined;
	let failure: unknown;

	try {
		const page = await fetch(config.api_base + path, {
			headers: { ...INVIDIOUS_HEADERS, Authorization: config.auth },
			signal: useFallback ? AbortSignal.timeout(config.primaryTimeoutMs) : undefined,
		});
		if (page.status === 403 || page.status === 401) {
			throw new Error('Could not fetch from Invidious, access forbidden');
		}
		json = (await page.json()) as T;
		if (json.error ? !INSTANCE_FAILURE_RE.test(json.error) : page.ok) return { json, fromFallback: false };
		failure = json.error ?? page.status;
	} catch (e) {
		failure = e;
	}

	if (useFallback) {
		console.error({ message: `Main instance failed: ${failure}`, primary_failed: String(failure), path });
		// ?nocache skips our cache only for main instance
		const cached = db && cacheKey ? await getCacheEntry(db, cacheKey) : undefined;
		if (cached) {
			console.log({ message: `Main instance failed, used cached metadata for ${path}`, fallback: 'cache', path });
			const cachedJson = JSON.parse(cached.response) as T & { fromFallback?: boolean };
			return { json: cachedJson, fromFallback: cachedJson.fromFallback === true };
		}
		const fallbackJson = await fetchFallback<T>(path);
		if (fallbackJson) return { json: fallbackJson, fromFallback: true };
	}

	if (json) return { json, fromFallback: false };
	throw failure;
}

export async function getVideoInfo(videoId: string, db?: D1Database, skipCache: boolean = false): Promise<Video> {
	if (db && !skipCache) {
		const cacheKey = `api:v1:videos:${videoId}`;
		const cached = await getCacheEntry(db, cacheKey);
		if (cached) {
			console.log({ video_metadata_cache_hit: videoId });
			return JSON.parse(cached.response) as Video;
		}
	}

	const { json, fromFallback } = await fetchInvidious<Video>(`/api/v1/videos/${videoId}?hl=en`, {
		db,
		cacheKey: `api:v1:videos:${videoId}`,
	});
	if (fromFallback) json.fromFallback = true;

	if (db && !json.error) {
		const cacheKey = `api:v1:videos:${videoId}`;
		const cacheData: CacheData = {
			response: JSON.stringify(json),
			headers: {
				'Content-Type': 'application/json',
				'Cached-On': new Date().toISOString(),
			},
		};
		// Cache metadata for 1 hour to keep it fresh but reduce load
		putCacheEntry(db, cacheKey, cacheData, 3600).catch((e) => console.error('Metadata cache save error', e));
	}

	return json;
}

export async function getPlaylistInfo(playlistId: string, db?: D1Database, skipCache: boolean = false): Promise<PlaylistInfo> {
	if (db && !skipCache) {
		const cacheKey = `api:v1:playlists:${playlistId}`;
		const cached = await getCacheEntry(db, cacheKey);
		if (cached) {
			return JSON.parse(cached.response) as PlaylistInfo;
		}
	}

	const { json } = await fetchInvidious<PlaylistInfo>(`/api/v1/playlists/${playlistId}?hl=en`, {
		db,
		cacheKey: `api:v1:playlists:${playlistId}`,
		allowFallback: !playlistId.startsWith('RD'), // mixes redirect to /mixes, which the fallback does not let us use
	});

	if (db && !json.error) {
		const cacheKey = `api:v1:playlists:${playlistId}`;
		const cacheData: CacheData = {
			response: JSON.stringify(json),
			headers: {
				'Content-Type': 'application/json',
				'Cached-On': new Date().toISOString(),
			},
		};
		putCacheEntry(db, cacheKey, cacheData, 3600).catch((e) => console.error('Metadata cache save error', e));
	}

	return json;
}

export async function getChannelInfo(channelId: string, db?: D1Database, skipCache: boolean = false): Promise<ChannelInfo> {
	if (db && !skipCache) {
		const cacheKey = `api:v1:channels:${channelId}`;
		const cached = await getCacheEntry(db, cacheKey);
		if (cached) {
			return JSON.parse(cached.response) as ChannelInfo;
		}
	}

	const { json } = await fetchInvidious<ChannelInfo>(`/api/v1/channels/${channelId}?hl=en`, {
		db,
		cacheKey: `api:v1:channels:${channelId}`,
	});

	if (db && !json.error) {
		const cacheKey = `api:v1:channels:${channelId}`;
		const cacheData: CacheData = {
			response: JSON.stringify(json),
			headers: {
				'Content-Type': 'application/json',
				'Cached-On': new Date().toISOString(),
			},
		};
		putCacheEntry(db, cacheKey, cacheData, 3600).catch((e) => console.error('Metadata cache save error', e));
	}

	return json;
}

export async function resolveUrl(url: string): Promise<ResolvedURL> {
	const { json } = await fetchInvidious<ResolvedURL>(`/api/v1/resolveurl?url=${encodeURIComponent(url)}`);
	return json;
}

export async function isMix(playlistId: string, request: Request): Promise<boolean> {
	// return true; // for testing
	const isMusic = request.url.startsWith('https://music') || request.url.startsWith('https://www.music');
	return isMusic;

	// not sure if to include the rest, for now no need

	const page = await fetch(`${config.api_base}/api/v1/playlists/${playlistId}?hl=en`, {
		headers: {
			'Accept-Language': 'en-US,en;q=0.9',
			'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
			Authorization: config.auth,
		},
	});
	const url = new URL(page.url);
	const isMix = url.pathname.startsWith('/api/v1/mixes');
	return isMix;
}

export function isVerifiedPreviewBot(request: Request): boolean {
	const cf = request.cf as { botManagement?: { verifiedBot?: boolean }; verifiedBotCategory?: string } | undefined;
	const category = cf?.verifiedBotCategory;
	if (category !== undefined) return category === 'Page Preview';
	return cf?.botManagement?.verifiedBot === true;
}

// list/index/start_radio do not change the rendered video page, so ignore them
// when addressing the page cache
export function cacheKeyForRequest(requestUrl: string): string {
	const url = new URL(stripTracking(requestUrl));
	if (url.pathname === '/watch' || url.pathname === '/api/watch' || url.pathname === '/img/watch' || url.pathname === '/api/img/watch') {
		for (const key of Array.from(url.searchParams.keys())) {
			const lower = key.toLowerCase();
			if (lower === 'list' || lower === 'index' || lower === 'start_radio') url.searchParams.delete(key);
		}
	}
	return url.toString();
}

export function stripTracking(link: string) {
	const url = new URL(link);
	url.searchParams.delete('feature');
	url.searchParams.delete('pp');
	url.searchParams.delete('si');
	url.searchParams.delete('is');
	url.searchParams.delete('a');
	url.searchParams.delete('embeds_referring_euri');
	url.searchParams.delete('embeds_referring_origin');
	url.searchParams.delete('embeds_euri');
	url.searchParams.delete('embeds_origin');
	url.searchParams.delete('embeds_widget_referrer');
	url.searchParams.delete('source_ve_path');
	url.searchParams.delete('iv_load_policy');
	url.searchParams.delete('rel');
	url.searchParams.delete('lc');
	url.searchParams.delete('ab_channel');
	// just to be safe:
	url.searchParams.delete('utm_source');
	url.searchParams.delete('utm_medium');
	url.searchParams.delete('utm_campaign');
	url.searchParams.delete('gclid');
	url.searchParams.delete('fbclid');
	url.searchParams.delete('cid');
	url.searchParams.delete('mc_cid');
	url.searchParams.delete('mc_eid');
	url.searchParams.delete('yclid');
	url.searchParams.delete('cmp');
	url.searchParams.delete('context');
	url.searchParams.delete('keyword');
	url.searchParams.delete('source');
	url.searchParams.delete('medium');
	url.searchParams.delete('campaign');
	url.searchParams.delete('term');
	url.searchParams.delete('content');

	return url.toString();
}

export async function getDislikes(videoId: string): Promise<RYDResponse | undefined> {
	try {
		const page = await fetch(`https://returnyoutubedislikeapi.com/votes?videoId=${videoId}`, {
			headers: {
				'Accept-Language': 'en-US,en;q=0.9',
				'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
			},
		});
		const json: RYDResponse = (await page.json()) as RYDResponse;
		return json;
	} catch (error: any) {
		console.error(error);
		return undefined;
	}
}

export async function getDearrowBranding(videoId: string): Promise<DeArrowResponse | undefined> {
	try {
		const url = new URL(`https://sponsor.ajay.app/api/branding`);
		url.searchParams.set('videoID', videoId);
		const page = await fetch(url, {
			headers: {
				'Accept-Language': 'en-US,en;q=0.9',
				'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
			},
		});
		const json = (await page.json()) as DeArrowResponse;
		return json;
	} catch (error: any) {
		console.error(error);
		return undefined;
	}
}

export async function getDearrowThumbnail(timestamp: number, videoId: string): Promise<string | undefined> {
	try {
		let url = new URL(`https://dearrow-thumb.ajay.app/api/v1/getThumbnail`);
		url.searchParams.set('videoID', videoId);
		url.searchParams.set('time', timestamp.toString());
		const response = await fetch(url, {
			method: 'HEAD',
			headers: {
				'Accept-Language': 'en-US,en;q=0.9',
				'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
			},
		});
		if (response.status === 200) return url.toString();
		return undefined;
	} catch (error: any) {
		console.error(error);
		return undefined;
	}
}

export function userAgentType(userAgent: string | null): string {
	if (!userAgent) return 'unknown';
	const mobileRegex = /Android|webOS|iPhone|iPad|iPod|BlackBerry|IEMobile|Opera Mini/i;
	return mobileRegex.test(userAgent) ? 'mobile' : 'desktop';
}

export function renderGenericTemplate(
	info: string,
	redirectUrl: string,
	request: Request,
	title: string,
	showStock?: boolean,
	id?: string
) {
	return `
<!DOCTYPE html>
<html lang="en">
<head>
<title>${config.appName}</title>
<style>body{background-color:#1f1f1f;color:white;}a{color:#ff5d5b;}</style>
<meta http-equiv="Content-Type" content="text/html; charset=UTF-8" />
<meta name="theme-color" content="#ff5d5b" />
<meta name="color-scheme" content="dark" />
<meta property="og:site_name" content="">
${
	showStock && id
		? `
<meta name="twitter:card" content="player" />
<meta name="twitter:image" content="https://i.ytimg.com/vi/${id}/hqdefault.jpg">
<meta property="twitter:player" content="https://www.youtube.com/embed/${id}" />
<meta property="twitter:player:width" content="1280" />
<meta property="twitter:player:height" content="720" />
`
		: ''
}
<meta property="og:description" content="${info.substring(0, 140) + (info.length > 140 ? '...' : '')}" />
<link rel="alternate" href="${
		new URL(request.url).origin +
		'/oembed.json?' +
		new URLSearchParams({
			author_name: showStock && id ? 'No info supported' : '',
			author_url: '',
			provider_name: config.appName,
			provider_url: config.appLink,
			title: title,
			type: 'video',
			version: '1.0',
		}).toString()
	}" type="application/json+oembed" title="d"/>
<meta http-equiv="refresh" content="0;url=${redirectUrl}">
</head>
<body>
Please wait...
<a href="${redirectUrl}">Or click here.</a>
</body>
</html>
`;
}

export function escapeHtml(html: any) {
	const regex_html_characters_to_escape = /["'&<>]/g;
	const escaped: { [key: string]: string } = {
		'"': '&quot;',
		"'": '&#39;',
		'&': '&amp;',
		'<': '&lt;',
		'>': '&gt;',
	};

	return String(html).replace(regex_html_characters_to_escape, (match) => escaped[match]);
}

// D1 DB functions

export async function getCacheEntry(db: D1Database, key: string): Promise<CacheData | undefined> {
	if (!db) {
		console.error('No database');
		return undefined;
	}
	const row = (await db.prepare('SELECT Entry FROM CacheEntries WHERE EntryKey = ?').bind(key).first()) as CacheDataEntry;
	if (!row) return undefined;
	try {
		return JSON.parse(row.Entry);
	} catch (error: any) {
		console.error(error);
		return undefined;
	}
}

export async function listCacheEntries(db: D1Database) {
	if (!db) {
		console.error('No database');
		return [];
	}

	try {
		const query = `
		SELECT
		  EntryKey,
		  Entry,
		  Expiration,
		  (Expiration < strftime('%s', 'now')) as Expired
		FROM CacheEntries
	  `;

		const rows = await db.prepare(query).all();

		return rows.results.map((row) => {
			const entryKey = row.EntryKey as string;
			const entry = JSON.parse(row.Entry as string);
			return {
				name: entryKey,
				value: entry,
				expiration: Number(row.Expiration),
				expired: Boolean(row.Expired),
			};
		});
	} catch (error: any) {
		console.error(error);
		return [];
	}
}

export async function deleteExpiredCacheEntries(db: D1Database) {
	if (!db) {
		console.error('No database');
		return 0;
	}
	try {
		const result = await db.prepare("DELETE FROM CacheEntries WHERE Expiration < strftime('%s', 'now')").run();
		return result.meta.changes;
	} catch (error: any) {
		console.error(error);
		return 0;
	}
}

const META_COUNT_KEY = '__meta:public_count';

const PUBLIC_CACHE_FILTER = `
	WHERE EntryKey NOT LIKE 'api:%'
	AND EntryKey NOT LIKE 'rateLimit:%'
	AND EntryKey NOT LIKE 'resolvedUrl:%'
	AND EntryKey NOT LIKE '%/api/%'
	AND EntryKey NOT LIKE '%nocache%'
	AND EntryKey NOT LIKE '__meta:%'
`;

export async function listCacheEntriesPaginated(
	db: D1Database,
	page: number = 1,
	limit: number = 10,
	after?: string,
	before?: string
) {
	if (!db) {
		console.error('No database');
		return { entries: [], total: 0 };
	}
	if (!Number.isFinite(page) || page < 1) page = 1;

	try {
		const total = await getCountCacheEntries(db);

		if (!after && !before && (page - 1) * limit >= total) {
			return { entries: [], total };
		}

		let filter = PUBLIC_CACHE_FILTER;
		const params: (string | number)[] = [];
		let direction = 'ASC';

		if (after) {
			filter += '	AND EntryKey > ?\n';
			params.push(after);
		} else if (before) {
			filter += '	AND EntryKey < ?\n';
			params.push(before);
			direction = 'DESC';
		}

		const query = `
		SELECT
		  EntryKey,
		  CachedOn,
		  ContentType,
		  Expiration,
		  (Expiration < strftime('%s', 'now')) as Expired
		FROM CacheEntries
		${filter}
		ORDER BY EntryKey ${direction}
		LIMIT ?
	  `;

		params.push(limit);
		const rows = await db.prepare(query).bind(...params).all();

		const results = direction === 'DESC' ? [...rows.results].reverse() : rows.results;

		const entries = results.map((row) => {
			return {
				name: row.EntryKey as string,
				cachedOn: row.CachedOn as number,
				contentType: row.ContentType as string,
				expiration: Number(row.Expiration),
				expired: Boolean(row.Expired),
			};
		});

		return {
			entries,
			total,
		};
	} catch (error: any) {
		console.error(error);
		return { entries: [], total: 0 };
	}
}

let _cachedCount: { count: number; ts: number } | null = null;

export async function getCountCacheEntries(db: D1Database) {
	if (!db) {
		console.error('No database');
		return 0;
	}

	const now = Date.now();
	if (_cachedCount && (now - _cachedCount.ts) < 30_000) {
		return _cachedCount.count;
	}

	try {
		const metaRow = await db.prepare('SELECT Entry FROM CacheEntries WHERE EntryKey = ?').bind(META_COUNT_KEY).first();
		if (metaRow) {
			try {
				const meta = JSON.parse(metaRow.Entry as string);
				if (meta.count != null && meta.updated && (now / 1000 - meta.updated) < 86_400) {
					_cachedCount = { count: meta.count, ts: now };
					return meta.count as number;
				}
			} catch { /* corrupt meta, fall through */ }
		}

		const row = await db.prepare(`SELECT COUNT(*) AS total FROM CacheEntries ${PUBLIC_CACHE_FILTER}`).first();
		const count = row ? (row.total as number) : 0;
		_cachedCount = { count, ts: now };
		await updatePublicCount(db, count);
		return count;
	} catch (error: any) {
		console.error(error);
		return 0;
	}
}

export async function updatePublicCount(db: D1Database, count?: number) {
	if (!db) return;
	try {
		if (count === undefined) {
			const row = await db.prepare(`SELECT COUNT(*) as total FROM CacheEntries ${PUBLIC_CACHE_FILTER}`).first();
			count = row ? (row.total as number) : 0;
		}
		const now = Math.floor(Date.now() / 1000);
		await db
			.prepare(
				`INSERT INTO CacheEntries (EntryKey, Entry, Expiration, ContentType, CachedOn)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(EntryKey) DO UPDATE SET
			   Entry = excluded.Entry,
			   Expiration = excluded.Expiration,
			   ContentType = excluded.ContentType,
			   CachedOn = excluded.CachedOn`
			)
			.bind(META_COUNT_KEY, JSON.stringify({ count, updated: now }), now + 86_400, 'text/plain', now)
			.run();
	} catch (e) {
		console.error('updatePublicCount error', e);
	}
}

export async function putCacheEntry(db: D1Database, key: string, value: CacheData, expiration: number) {
	if (!db) {
		console.error('No database');
		return;
	}
	expiration = Math.floor(Date.now() / 1000) + expiration;
	const cachedOn = Math.floor(Date.now() / 1000);
	const contentType = value.headers['Content-Type'];
	try {
		await db
			.prepare(
				`INSERT INTO CacheEntries (EntryKey, Entry, Expiration, ContentType, CachedOn)
			 VALUES (?, ?, ?, ?, ?)
			 ON CONFLICT(EntryKey) DO UPDATE SET
			   Entry = excluded.Entry,
			   Expiration = excluded.Expiration,
			   ContentType = excluded.ContentType,
			   CachedOn = excluded.CachedOn`
			)
			.bind(key, JSON.stringify(value), expiration, contentType, cachedOn)
			.run();
	} catch (error: any) {
		console.error('Error inserting cache entry:', error);
	}
}

export async function deleteCacheEntry(db: D1Database, key: string) {
	if (!db) {
		console.error('No database');
		return;
	}
	await db.prepare('DELETE FROM CacheEntries WHERE EntryKey = ?').bind(key).run();
}

export async function getDirectUrl(videoId: string, itag: string | number, db?: D1Database, skipCache: boolean = false): Promise<string> {
	const localParam = config.enableInvidiousProxying ? 'true' : 'false';
	const targetUrl = `${config.api_base}/latest_version?id=${videoId}&itag=${itag}&local=${localParam}`;

	if (!config.shouldResolveRedirect) {
		return targetUrl;
	}

	if (db && !skipCache) {
		const cacheKey = `resolvedUrl:${videoId}:${itag}`;
		const cached = await getCacheEntry(db, cacheKey);
		if (cached) {
			return cached.response;
		}
	}

	try {
		console.log('Attempting to resolve redirect for', targetUrl);
		const response = await fetch(targetUrl, {
			method: 'HEAD',
			headers: {
				'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
				Authorization: config.auth,
			},
			redirect: 'follow',
		});

		if (response.url && response.url !== targetUrl) {
			const resolvedUrl = response.url;

			if (db) {
				const cacheKey = `resolvedUrl:${videoId}:${itag}`;
				const cacheData: CacheData = {
					response: resolvedUrl,
					headers: {
						'Content-Type': 'text/plain',
						'Cached-On': new Date().toISOString(),
					},
				};
				// Cache resolved URL for 3 hours
				putCacheEntry(db, cacheKey, cacheData, 3 * 3600).catch((e) => console.error('Resolved URL cache save error', e));
			}
			return resolvedUrl;
		}
		return targetUrl;
	} catch (error) {
		return targetUrl;
	}
}

const CACHED_OG_VIDEO_RE = /<meta property="og:video" content="[^"]*\/latest_version\?id=([a-z0-9_-]{11})&itag=(\d+)/i;

// cached video pages skip handleVideo, pull the id out of the stored og:video and warm from there
export function warmCompanionFromCachedPage(html: string): Promise<boolean | undefined> | undefined {
	const match = CACHED_OG_VIDEO_RE.exec(html);
	if (!match) return undefined;
	return warmCompanionResolve(match[1], match[2]);
}

export async function warmCompanionResolve(videoId: string, itag: string | number = 18): Promise<boolean | undefined> {
	if (!config.enableCompanionPrewarm) return undefined;

	try {
		// do not prewarm fallback instance
		const response = await fetch(`${config.api_base}/companion/latest_version?id=${videoId}&itag=${itag}&local=false`, {
			headers: {
				'User-Agent': 'Mozilla/5.0 (compatible; Koutube/1.0; +https://github.com/igerman00/koutube)',
				Authorization: config.auth,
			},
			redirect: 'manual',
			signal: AbortSignal.timeout(20_000),
		});
		return response.status < 400;
	} catch (e) {
		console.error('Companion prewarm failed', e);
		return false;
	}
}

// the fallback serves an mp4 made for discord, up to 720p and under 25 MB
// null for livestreams and long videos, it has no mp4 for those
export function getFallbackVideoUrl(videoId: string, info: Video): string | null {
	if (!config.fallback_base || info.liveNow || info.isUpcoming) return null;
	if (!info.lengthSeconds || info.lengthSeconds > config.fallbackMaxVideoSeconds) return null;
	return `${config.fallback_base}/embed/${videoId}.mp4`;
}
