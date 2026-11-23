import {
    SourceManga,
    Chapter,
    ChapterDetails,
    HomeSection,
    SearchRequest,
    PagedResults,
    SourceInfo,
    ContentRating,
    Request,
    Response,
    TagSection,
    SourceIntents,
    ChapterProviding,
    MangaProviding,
    SearchResultsProviding,
    HomePageSectionsProviding,
    Tag
} from '@paperback/types'

import * as cheerio from 'cheerio'

import {
    parseChapterDetails,
    parseChapters,
    parseHomeSections,
    parseMangaDetails,
    parseViewMore,
    parseSearch,
    parseTags
} from './MangaDemonParser'
import {
    createFilterSection,
    includedValues,
    namespaceTagSections,
    selectedValue
} from '../SearchFilters'

const MD_DOMAIN = 'https://demonicscans.org'
// MangaDemon serves chapter images from several separate hosts, chosen per
// title. Keeping every origin in the compiled bundle lets permission-enforcing
// hosts such as Hardcover disclose and approve them during installation; a
// page on a host missing from this list is refused by the app.
// Observed live on November 23, 2026. The bare demoniclibs.com entry covers
// its cdn and cdn2 subdomains.
const MD_IMAGE_CDNS = [
    'https://demoniclibs.com',
    'https://mangareadon.org',
    'https://mangafirst.org',
    'https://mangafifth.org'
]

function isImageCDN(url: string): boolean {
    const host = /^https:\/\/([^/?#]+)/i.exec(url)?.[1]?.toLowerCase() ?? ''
    return MD_IMAGE_CDNS.some(origin => {
        const allowed = origin.slice('https://'.length)
        return host === allowed || host.endsWith(`.${allowed}`)
    })
}

export const MangaDemonInfo: SourceInfo = {
    version: '1.2.1',
    name: 'MangaDemon',
    icon: 'icon.png',
    author: 'Netsky',
    authorWebsite: 'https://github.com/TheNetsky',
    description: 'Extension that pulls manga from demonicscans.org',
    contentRating: ContentRating.MATURE,
    websiteBaseURL: MD_DOMAIN,
    sourceTags: [],
    intents: SourceIntents.MANGA_CHAPTERS | SourceIntents.HOMEPAGE_SECTIONS | SourceIntents.CLOUDFLARE_BYPASS_REQUIRED
}

export class MangaDemon implements SearchResultsProviding, MangaProviding, ChapterProviding, HomePageSectionsProviding {

    requestManager = App.createRequestManager({
        requestsPerSecond: 4,
        requestTimeout: 15000,
        interceptor: {
            interceptRequest: async (request: Request): Promise<Request> => {
                const isImageCDNRequest = isImageCDN(request.url)
                request.headers = {
                    ...(request.headers ?? {}),
                    ...{
                        'referer': `${MD_DOMAIN}/`,
                        'user-agent': await this.requestManager.getDefaultUserAgent(),
                        ...(isImageCDNRequest ? { 'origin': MD_DOMAIN } : {})
                    }
                }
                return request
            },
            interceptResponse: async (response: Response): Promise<Response> => {
                return response
            }
        }
    });

    getMangaShareUrl(mangaId: string): string { return `${MD_DOMAIN}/manga/${mangaId}` }

    async getMangaDetails(mangaId: string): Promise<SourceManga> {
        const request = App.createRequest({
            url: `${MD_DOMAIN}/manga/${mangaId}`,
            method: 'GET'
        })

        const response = await this.requestManager.schedule(request, 1)
        this.CloudFlareError(response.status)
        const $ = cheerio.load(response.data as string)
        return parseMangaDetails($, mangaId)
    }

    async getChapters(mangaId: string): Promise<Chapter[]> {
        const request = App.createRequest({
            url: `${MD_DOMAIN}/manga/${mangaId}`,
            method: 'GET'
        })

        const response = await this.requestManager.schedule(request, 1)
        this.CloudFlareError(response.status)
        const $ = cheerio.load(response.data as string)
        return parseChapters($, mangaId)
    }

    async getChapterDetails(mangaId: string, chapterId: string): Promise<ChapterDetails> {
        const request = App.createRequest({
            // Lmao, garbage site
            url: `${MD_DOMAIN}/chaptered.php?${chapterId}`,
            method: 'GET'
        })

        const response = await this.requestManager.schedule(request, 1)
        this.CloudFlareError(response.status)
        const $ = cheerio.load(response.data as string)
        return await parseChapterDetails($, mangaId, chapterId)
    }

    async getHomePageSections(sectionCallback: (section: HomeSection) => void): Promise<void> {
        const request = App.createRequest({
            url: MD_DOMAIN,
            method: 'GET'
        })

        const response = await this.requestManager.schedule(request, 1)
        this.CloudFlareError(response.status)
        const $ = cheerio.load(response.data as string)
        parseHomeSections($, sectionCallback)
    }

    async getViewMoreItems(homepageSectionId: string, metadata: any): Promise<PagedResults> {
        const page: number = metadata?.page ?? 1
        let param = ''

        switch (homepageSectionId) {
            case 'updated':
                param = `lastupdates.php?list=${page}`
                break
            default:
                throw new Error('Requested to getViewMoreItems for a section ID which doesn\'t exist')
        }
        const request = App.createRequest({
            url: `${MD_DOMAIN}/${param}`,
            method: 'GET'
        })

        const response = await this.requestManager.schedule(request, 1)
        this.CloudFlareError(response.status)
        const $ = cheerio.load(response.data as string)
        const manga = parseViewMore($)

        metadata = { page: page + 1 }
        return App.createPagedResults({
            results: manga,
            metadata
        })
    }

    async getSearchTags(): Promise<TagSection[]> {
        const request = App.createRequest({
            url: `${MD_DOMAIN}/advanced.php`,
            method: 'GET'
        })

        const response = await this.requestManager.schedule(request, 1)
        const $ = cheerio.load(response.data as string)
        return [
            createFilterSection('sort', 'Sort', 'sort', [
                { value: 'VIEWS DESC', label: 'Top Views' },
                { value: 'ID DESC', label: 'Recently Added' },
                { value: 'NAME ASC', label: 'Title A–Z' }
            ], 'single'),
            createFilterSection('status', 'Status', 'status', [
                { value: 'ongoing', label: 'Ongoing' },
                { value: 'completed', label: 'Completed' }
            ], 'single'),
            ...namespaceTagSections(
                parseTags($),
                'genre',
                'multiple',
                new Set(['adult', 'hentai', 'smut', 'yaoi'])
            )
        ]
    }

    async getSearchResults(query: SearchRequest, metadata: any): Promise<PagedResults> {
        const page: number = metadata?.page ?? 1
        let request
        let isTagSearch = false

        // Regular search
        if (query.title) {
            request = App.createRequest({
                url: `${MD_DOMAIN}/search.php?manga=${encodeURI(query.title)}`,
                method: 'GET'
            })

            // Tag Search
        } else {
            const genres = includedValues(query, 'genre')
                .map(value => `&genre[]=${encodeURIComponent(value)}`)
                .join('')
            const status = selectedValue(query, 'status', 'all')
            const order = selectedValue(query, 'sort', 'VIEWS DESC')
            request = App.createRequest({
                url: `${MD_DOMAIN}/advanced.php?list=${page}${genres}&status=${encodeURIComponent(status)}&orderby=${encodeURIComponent(order)}`,
                method: 'GET'
            })
            metadata = { page: page + 1 }
            isTagSearch = true
        }

        const response = await this.requestManager.schedule(request, 1)
        const $ = cheerio.load(response.data as string)
        const manga = parseSearch($, isTagSearch)

        return App.createPagedResults({
            results: manga,
            metadata
        })
    }

    CloudFlareError(status: number): void {
        if (status == 503 || status == 403) {
            throw new Error(`CLOUDFLARE BYPASS ERROR:\nPlease go to the homepage of <${MangaDemon.name}> and press the cloud icon.`)
        }
    }

    async getCloudflareBypassRequestAsync(): Promise<Request> {
        return App.createRequest({
            url: MD_DOMAIN,
            method: 'GET',
            headers: {
                'referer': `${MD_DOMAIN}/`,
                'user-agent': await this.requestManager.getDefaultUserAgent()
            }
        })
    }
}
