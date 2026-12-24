// Uses every source the way a reader does: browse, search, open a title, list its
// chapters, open one and load its pages. By default it checks the published
// repository, because that is what people have installed.
//
//   node scripts/check-sources.mjs                    the published sources
//   node scripts/check-sources.mjs bundles/0.8        a local build
//   node scripts/check-sources.mjs --only Atsu        one source
//   node scripts/check-sources.mjs --report           also open or close GitHub issues
//
// A step counts as broken only when it fails in every attempt. Some sites turn away
// data-center addresses such as GitHub's, which says nothing about readers, so those
// steps are listed as not checked.
import { appendFile, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createRequire } from 'node:module'
import { tmpdir } from 'node:os'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import { setTimeout as sleep } from 'node:timers/promises'

const PUBLISHED = 'https://big-man25.github.io/hardcover-extensions/0.8'
// What Hardcover sends when a source does not choose its own.
const USER_AGENT = 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 '
    + '(KHTML, like Gecko) Mobile/15E148 Hardcover/1.0'
// What it calls itself when a site turns browsers away from its pictures.
const PLAIN_USER_AGENT = 'Hardcover/1.0'
// Hosts Hardcover ignores when it reads a source's network hosts from its code.
const IGNORED_HOSTS = [
    'github.com', 'npmjs.org', 'www.w3.org', 'w3.org', 'whatwg.org', 'tc39.es', 'nodejs.org', 'paperback.moe'
]
const TITLES_TO_TRY = 3
// Finds something on nearly every site when the start page lists nothing to search for.
const COMMON_WORD = 'the'
const BLOCKED_STATUSES = new Set([403, 429, 503])

export const STEPS = ['Start', 'Browse', 'Search', 'Title', 'Cover', 'Chapters', 'Pages', 'Page image']

/** A failure that a reader would see too. */
class StepError extends Error {}

export function declaredHosts(code) {
    const hosts = [...code.matchAll(/https:\/\/([A-Za-z0-9.-]+)/g)].map(match => match[1].toLowerCase())
    return new Set(hosts.filter(host => !IGNORED_HOSTS.some(ignored => isHostWithin(host, ignored))))
}

function isHostWithin(host, parent) {
    return host === parent || host.endsWith(`.${parent}`)
}

/** Hardcover loads nothing over plain HTTP and nothing from a host the source does not name in its code. */
export function hostProblem(address, hosts) {
    if (!URL.canParse(address)) return `“${address}” is not an address`
    const url = new URL(address)
    if (url.protocol !== 'https:') return `${url.host} is not served over HTTPS`
    if ([...hosts].some(host => isHostWithin(url.hostname, host))) return undefined
    return `${url.hostname} is not named in the source’s code, so Hardcover refuses it`
}

export function isImage(bytes) {
    const text = Buffer.from(bytes.subarray(0, 16)).toString('latin1')
    return text.startsWith('\xFF\xD8\xFF') || text.startsWith('\x89PNG') || text.startsWith('GIF8')
        || (text.startsWith('RIFF') && text.slice(8, 12) === 'WEBP')
        || /^ftyp(avif|avis|heic|heix|mif1|msf1)/.test(text.slice(4, 16))
}

/** The parts of the app that sources call. */
export function makeApp(hosts, { fetch, log = [] }) {
    const same = value => value ?? {}
    return {
        supportsTextChapters: true,
        createChapter: same,
        createChapterDetails: same,
        createHomeSection: same,
        createMangaInfo: same,
        createPartialSourceManga: same,
        createSourceManga: same,
        createTag: same,
        createTagSection: same,
        createPagedResults: value => ({ results: [], ...value }),
        createRequest: value => ({ headers: {}, ...value }),
        createRequestManager: ({ requestsPerSecond = 5, requestTimeout = 30_000, interceptor } = {}) => {
            let nextTurn = 0
            return {
                requestsPerSecond,
                requestTimeout,
                getDefaultUserAgent: async () => USER_AGENT,
                schedule: async (original, retries = 0) => {
                    const request = await interceptor?.interceptRequest?.(original) ?? original
                    const problem = hostProblem(request.url, hosts)
                    if (problem) throw new StepError(problem)
                    for (let attempt = 0; ; attempt += 1) {
                        const wait = nextTurn - Date.now()
                        nextTurn = Math.max(nextTurn, Date.now()) + 1000 / requestsPerSecond
                        if (wait > 0) await sleep(wait)
                        try {
                            const response = await fetch(request.url, {
                                method: request.method ?? 'GET',
                                headers: { 'user-agent': USER_AGENT, ...request.headers },
                                body: typeof request.data === 'string' ? request.data : undefined,
                                signal: AbortSignal.timeout(requestTimeout)
                            })
                            log.push(note(request.url, response))
                            const answer = {
                                request,
                                data: await response.text(),
                                status: response.status,
                                headers: Object.fromEntries(response.headers)
                            }
                            return await interceptor?.interceptResponse?.(answer) ?? answer
                        } catch (error) {
                            log.push({ host: new URL(request.url).host, error: describe(error) })
                            if (attempt >= retries) throw error
                        }
                    }
                }
            }
        }
    }
}

function note(address, response) {
    return {
        host: new URL(address).host,
        status: response.status,
        isChallenge: response.headers.get('cf-mitigated') === 'challenge'
    }
}

function describe(error) {
    const cause = error?.cause?.code ?? error?.cause?.message
    return [error?.message ?? String(error), cause && `(${cause})`].filter(Boolean).join(' ')
}

/**
 * Goes through the steps once and notes in `outcome` how each one went. A later step goes on
 * with whatever is there, so that one broken step does not hide the others.
 */
export async function tryOnce(source, { hosts, website, fetch, log, outcome, sample }) {
    const attempt = async (step, work) => {
        const start = log.length
        try {
            const value = await work()
            outcome.set(step, { state: 'works' })
            return value
        } catch (error) {
            if (outcome.get(step)?.state === 'works') return undefined
            const state = isTurnedAway(log, start) ? 'blocked' : 'broken'
            // The first title that fails says more than the last one.
            if (outcome.get(step)?.state !== 'broken') outcome.set(step, { state, reason: describe(error) })
            return undefined
        }
    }

    const listed = await attempt('Browse', async () => {
        const sections = new Map()
        await source.getHomePageSections(section => sections.set(section.id, section))
        const titles = [...sections.values()].flatMap(section => section.items ?? []).filter(title => title.mangaId)
        if (titles.length === 0) throw new StepError('The start page lists no titles')
        return titles
    }) ?? []

    const found = await attempt('Search', async () => {
        const words = listed.length > 0 ? unique(listed).slice(0, TITLES_TO_TRY).map(title => title.title) : [COMMON_WORD]
        let failure
        for (const title of words) {
            try {
                const answer = await source.getSearchResults({ title, includedTags: [], excludedTags: [], parameters: {} }, undefined)
                if (answer?.results?.length > 0) return answer.results
                failure ??= new StepError(`Searching for “${title}” finds nothing`)
            } catch (error) {
                failure ??= error
            }
        }
        throw failure
    }) ?? []

    // One title without chapters, or one chapter the site lost, does not make a source broken.
    for (const { mangaId } of unique([...listed, ...found]).slice(0, TITLES_TO_TRY)) {
        const details = await attempt('Title', async () => {
            const details = await source.getMangaDetails(mangaId)
            if (!details?.mangaInfo?.titles?.some(name => name?.trim())) throw new StepError('The title has no name')
            return details
        })
        if (!details) continue
        await attempt('Cover', () => loadImage(details.mangaInfo.image, { hosts, website, fetch, log }))
        const chapters = await attempt('Chapters', async () => {
            const chapters = await source.getChapters(mangaId)
            if (!chapters?.length) throw new StepError('The title lists no chapters')
            return chapters
        }) ?? []

        for (const { id } of new Set([chapters[0], chapters.at(-1)].filter(Boolean))) {
            Object.assign(sample, { title: mangaId, chapter: id })
            const chapter = await attempt('Pages', async () => {
                const chapter = await source.getChapterDetails(mangaId, id)
                if (chapter?.type === 'text' && chapter.paragraphs?.length) return chapter
                if (!chapter?.pages?.length) throw new StepError('The chapter has no pages')
                const problem = chapter.pages.map(page => hostProblem(page, hosts)).find(Boolean)
                if (problem) throw new StepError(problem)
                return chapter
            })
            if (!chapter) continue
            await attempt('Page image', async () => {
                for (const page of new Set([chapter.pages?.[0], chapter.pages?.at(-1)].filter(Boolean))) {
                    await loadImage(page, { hosts, website, fetch, log })
                }
            })
            if (allWork(outcome)) return
        }
    }
}

function unique(titles) {
    return titles.filter((title, index) => titles.findIndex(other => other.mangaId === title.mangaId) === index)
}

const allWork = outcome => STEPS.every(step => outcome.get(step)?.state === 'works')

async function loadImage(address, { hosts, website, fetch, log }) {
    const problem = hostProblem(address ?? '', hosts)
    if (problem) throw new StepError(problem)
    const { host } = new URL(address)
    let failure
    for (const userAgent of [USER_AGENT, PLAIN_USER_AGENT]) {
        const response = await fetch(address, {
            headers: { 'user-agent': userAgent, referer: website },
            signal: AbortSignal.timeout(30_000)
        })
        log.push(note(address, response))
        const isPicture = isImage(new Uint8Array(await response.arrayBuffer()))
        if (response.ok && isPicture) return
        failure ??= new StepError(
            response.ok ? `${host} answers an image request with something else`
                : `${host} answers an image request with HTTP ${response.status}`
        )
        if (!response.ok && response.status !== 401 && response.status !== 403) break
    }
    throw failure
}

/** A site that challenges us, or never once lets us in, may still work for readers. */
export function isTurnedAway(log, start = 0) {
    const last = log.at(-1)
    if (!last || log.length === start) return false
    if (last.isChallenge || last.status === 429) return true
    return log.filter(entry => entry.host === last.host).every(entry => BLOCKED_STATUSES.has(entry.status))
}

export async function checkSource({ info, code, load, fetch = globalThis.fetch, attempts = 3, pause = 20_000 }) {
    const hosts = declaredHosts(code)
    const website = `${info.websiteBaseURL}/`
    const outcome = new Map()
    const sample = {}
    for (let attempt = 1; attempt <= attempts && !allWork(outcome); attempt += 1) {
        if (attempt > 1) await sleep(pause)
        const log = []
        try {
            const source = await load(makeApp(hosts, { fetch, log }))
            outcome.set('Start', { state: 'works' })
            await tryOnce(source, { hosts, website, fetch, log, outcome, sample })
        } catch (error) {
            outcome.set('Start', { state: 'broken', reason: describe(error) })
        }
    }
    const states = [...outcome.values()].map(step => step.state)
    return {
        id: info.id,
        name: info.name,
        version: info.version,
        state: states.includes('broken') ? 'broken' : states.includes('blocked') ? 'blocked' : 'works',
        outcome,
        sample
    }
}

// MARK: Reporting

const marker = id => `<!-- source-check:${id} -->`

const stepsThat = (state, result) => STEPS.filter(step => result.outcome.get(step)?.state === state)

export function issueTitle(result) {
    return `${result.name}: ${stepsThat('broken', result).join(', ')} not working`
}

export function issueBody(result, { runURL, now = new Date() } = {}) {
    const words = {
        works: () => 'Works',
        broken: reason => `**Fails:** ${escaped(reason)}`,
        blocked: () => 'Not checked, because the site turned this check away'
    }
    const rows = STEPS.map(step => {
        const { state, reason } = result.outcome.get(step) ?? {}
        return `| ${step} | ${words[state]?.(reason) ?? 'Not reached'} |`
    })
    const sample = Object.entries(result.sample).map(([kind, id]) => `${kind} \`${String(id).replace(/[`\s]/g, '')}\``).join(', ')
    return [
        marker(result.id),
        `The daily check found a problem with **${escaped(result.name)} ${result.version}** that readers probably have too.`,
        '', '| Step | Result |', '| --- | --- |', ...rows, '',
        [`Checked on ${now.toISOString().slice(0, 10)}`, sample && `with ${sample}`].filter(Boolean).join(' ')
            + (runURL ? ` ([run](${runURL})).` : '.'),
        '',
        `To repeat it: \`node scripts/check-sources.mjs --only ${result.id}\`. This issue closes by itself once the source works again.`
    ].join('\n')
}

// The reason can quote the website, so keep it from formatting the table or mentioning anyone.
function escaped(text) {
    return String(text).replace(/\s+/g, ' ').slice(0, 300).replace(/[\\`*_{}[\]<>|#]/g, '\\$&').replace(/@/g, '@\u200B')
}

/** One open issue for each broken source, closed again when it works. */
export async function report(results, { api, repository, token, runURL, fetch = globalThis.fetch }) {
    const call = async (method, route, body) => {
        const response = await fetch(`${api}/repos/${repository}${route}`, {
            method,
            headers: {
                accept: 'application/vnd.github+json',
                authorization: `Bearer ${token}`,
                'x-github-api-version': '2022-11-28'
            },
            body: body && JSON.stringify(body)
        })
        if (!response.ok) throw new Error(`GitHub answered ${method} ${route} with HTTP ${response.status}`)
        return response.json()
    }
    // Only this workflow's own issues, whatever anyone else writes in theirs.
    const issues = (await call('GET', '/issues?state=open&per_page=100&creator=github-actions%5Bbot%5D'))
        .filter(issue => !issue.pull_request)
    for (const result of results) {
        const issue = issues.find(candidate => candidate.body?.includes(marker(result.id)))
        if (result.state === 'broken') {
            const content = { title: issueTitle(result), body: issueBody(result, { runURL }) }
            if (issue) await call('PATCH', `/issues/${issue.number}`, content)
            else await call('POST', '/issues', content)
        } else if (result.state === 'works' && issue) {
            await call('POST', `/issues/${issue.number}/comments`, { body: `${result.name} ${result.version} works again.` })
            await call('PATCH', `/issues/${issue.number}`, { state: 'closed', state_reason: 'completed' })
        }
    }
}

export function summary(results) {
    const labels = { works: 'Works', broken: 'Not working', blocked: 'Not checked' }
    return [
        '| Source | Version | Result |', '| --- | --- | --- |',
        ...results.map(result => {
            const why = result.state === 'broken'
                ? stepsThat('broken', result).map(step => `${step}: ${escaped(result.outcome.get(step).reason)}`).join('. ')
                : result.state === 'blocked' ? `the site turned this check away at ${stepsThat('blocked', result).join(', ')}` : ''
            return `| ${result.name} | ${result.version} | ${[labels[result.state], why].filter(Boolean).join('. ')} |`
        })
    ].join('\n')
}

// MARK: Running it

function reader(place) {
    if (!/^https:\/\//.test(place)) return file => readFile(path.join(place, file), 'utf8')
    return async file => {
        const response = await fetch(`${place}/${file}`, { signal: AbortSignal.timeout(30_000) })
        if (!response.ok) throw new Error(`${place}/${file} answers with HTTP ${response.status}`)
        return response.text()
    }
}

async function main(options) {
    const { GITHUB_API_URL: api, GITHUB_REPOSITORY: repository, GITHUB_TOKEN: token } = process.env
    const isReporting = options.includes('--report')
    if (isReporting && !(api && repository && token)) throw new Error('--report works only inside GitHub Actions')
    // The sources run in this process and have no use for it.
    delete process.env.GITHUB_TOKEN

    const only = options.includes('--only') ? options[options.indexOf('--only') + 1]?.split(',') ?? [] : undefined
    const place = options.find((option, index) => !option.startsWith('--') && options[index - 1] !== '--only') ?? PUBLISHED
    const read = reader(place)
    const { sources } = JSON.parse(await read('versioning.json'))
    const unknown = only?.filter(id => !sources.some(source => source.id === id)) ?? []
    if (unknown.length > 0) throw new Error(`No such source: ${unknown.join(', ')}`)

    const folder = await mkdtemp(path.join(tmpdir(), 'hardcover-sources-'))
    const require = createRequire(import.meta.url)
    try {
        const results = await Promise.all(sources.filter(source => only?.includes(source.id) ?? true).map(async info => {
            const code = await read(`${info.id}/source.js`)
            const file = path.join(folder, `${info.id}.cjs`)
            await writeFile(file, code)
            return checkSource({
                info,
                code,
                load: app => {
                    // The bundle reads `App` when it creates its request manager, which is right here.
                    globalThis.App = app
                    delete require.cache[file]
                    return new (require(file).Sources[info.id])()
                }
            })
        }))

        const table = summary(results)
        console.log(table)
        if (process.env.GITHUB_STEP_SUMMARY) await appendFile(process.env.GITHUB_STEP_SUMMARY, `${table}\n`)
        if (isReporting) {
            const { GITHUB_SERVER_URL: server, GITHUB_RUN_ID: run } = process.env
            await report(results, { api, repository, token, runURL: `${server}/${repository}/actions/runs/${run}` })
        } else if (results.some(result => result.state === 'broken')) {
            process.exitCode = 1
        }
    } finally {
        await rm(folder, { recursive: true, force: true })
    }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await main(process.argv.slice(2))
