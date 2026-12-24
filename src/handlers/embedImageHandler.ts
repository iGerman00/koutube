import { config } from '../constants';
import { CacheData, Env, Video } from '../types/types';
import { putCacheEntry, stripTracking, getVideoInfo, getDearrowThumbnail, getDearrowBranding, cacheKeyForRequest } from '../utils';
import puppeteer from '@cloudflare/puppeteer';
import embedTemplate from '../templates/embed.html';

export default {
	async handleEmbedImage(request: Request, env: Env, isApi: boolean = false, ctx?: ExecutionContext): Promise<Response> {
		const overrideShorts = new URL(request.url).searchParams.getCaseInsensitive('shorts') !== null;
		const overrideSize = new URL(request.url).searchParams.getCaseInsensitive('size');

		let originalPath = request.url.replace(new URL(request.url).origin, '');
		if (isApi && originalPath.startsWith('/api')) {
			originalPath = originalPath.substring(4);
		}
		const isShorts = originalPath.startsWith('/shorts') || overrideShorts;
		const isWatch = originalPath.startsWith('/watch');
		const isEmbed = originalPath.startsWith('/embed');
		const isMusic = request.url.startsWith('https://music') || request.url.startsWith('https://www.music');

		function getOriginalUrl() {
			if (isShorts || isWatch || isEmbed) {
				return stripTracking(`https://www.youtube.com${originalPath}`);
			}
			if (isMusic) {
				return stripTracking(`https://music.youtube.com${originalPath}`);
			}
			return stripTracking(`https://youtu.be${originalPath}`);
		}

		let [width, height] = [640, 360];

		if (overrideSize) {
			switch (overrideSize) {
				case 'small':
					width = 320;
					height = 180;
					break;
				case 'medium':
					width = 640;
					height = 360;
					break;
				case 'large':
					width = 854;
					height = 480;
					break;
				case 'hd720':
					width = 1280;
					height = 720;
					break;
				case 'hd1080':
					width = 1920;
					height = 1080;
					break;
				default:
					break;
			}
		}

		if (isShorts) {
			[width, height] = [height, width];
		}

		const parserRe = /(.*?)(^|\/|v=)([a-z0-9_-]{11})(.*)?/gim;
		const match = parserRe.exec(getOriginalUrl());
		const videoId = match ? match[3] : null;

		if (!videoId) {
			return new Response('Video ID not found!', { status: 400 });
		}
		try {
			const shouldCache = new URL(request.url).searchParams.getCaseInsensitive('nocache') === null;
			const info = await getVideoInfo(videoId, env.D1_DB, !shouldCache);
			let bestThumbnail = info.videoThumbnails?.sort((a,b) => b.width - a.width)[0]?.url || `https://i.ytimg.com/vi/${videoId}/hqdefault.jpg`;
			let bestAvatar = info.authorThumbnails?.sort((a,b) => b.width - a.width)[0]?.url || 'https://yt3.ggpht.com/a/default-user=s48-c-k-c0x00ffffff-no-rj';

			if (new URL(request.url).searchParams.getCaseInsensitive('dearrow') !== null) {
				const [dearrowBranding] = await Promise.all([
					getDearrowBranding(videoId)
				]);
				if (dearrowBranding) {
					if (dearrowBranding.titles?.length) {
						info.title = dearrowBranding.titles[0].title;
					}
					if (dearrowBranding.thumbnails?.length) {
						const timestamp = dearrowBranding.thumbnails[0].timestamp;
						if (timestamp !== undefined) {
							const deArrowThumb = await getDearrowThumbnail(timestamp, videoId);
							if (deArrowThumb) {
								bestThumbnail = deArrowThumb;
							}
						}
					}
				}
			}

			const html = embedTemplate
				.replace('{{thumbnail_url}}', bestThumbnail)
				.replace('{{avatar_url}}', bestAvatar)
				.replace('{{title}}', info.title)
				.replace('{{channel}}', info.author);

			const browser = await puppeteer.launch(env.BROWSER);
			const page = await browser.newPage();
			await page.setViewport({ width, height }); // set viewport size
			await page.setContent(html, { waitUntil: 'networkidle0' });

			const screenshot = await page.screenshot();
			await browser.close();

			const base64Image = screenshot.toString('base64');

			if (isApi) {
				const apiResponse = {
					siteName: config.appName,
					contentType: 'image',
					themeColor: '#ff5d5b',
					playerStreamUrl: null,
					videoWidth: width,
					videoHeight: height,
					image: null,
					description: null,
					originalUrl: getOriginalUrl(),
					authorName: null,
					uploadDate: null,
					likeCount: null,
					dislikeCount: null,
					subscriberCount: null,
					followersCount: null,
					viewCount: null,
					videoCount: null,
					songCount: null,
					imageData: base64Image,
					error: null,
				};

				const json = JSON.stringify(apiResponse);
				const cacheEntry: CacheData = {
					response: json,
					headers: {
						'Content-Type': 'application/json',
						'Cached-On': new Date().toISOString(),
					},
				};
				const promise = putCacheEntry(env.D1_DB, cacheKeyForRequest(request.url), cacheEntry, config.imageExpireTime);
				if (ctx) {
					ctx.waitUntil(promise);
				} else {
					await promise;
				}
				return new Response(json, {
					status: 200,
					headers: {
						'Content-Type': 'application/json',
					},
				});
			}

			const cacheEntry: CacheData = {
				response: base64Image,
				headers: {
					'Content-Type': 'image/png',
					'Cached-On': new Date().toISOString(),
				},
			};

			const promise = putCacheEntry(env.D1_DB, cacheKeyForRequest(request.url), cacheEntry, config.imageExpireTime);
			if (ctx) {
				ctx.waitUntil(promise);
			} else {
				await promise;
			}

			return new Response(screenshot, {
				status: 200,
				headers: {
					'Content-Type': 'image/png',
					'Cache-Control': `public, max-age=31536000`, // 1 year, screw it
				},
			});
		} catch (e) {
			console.error(e);
			return new Response('Failed to render embed', { status: 500 });
		}
	},
};
