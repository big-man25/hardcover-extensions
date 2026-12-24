// The logic of the daily check, with made-up sources and websites.
import assert from 'node:assert/strict'
import { test } from 'node:test'
import { checkSource, declaredHosts, hostProblem, issueBody, issueTitle, report, summary } from './check-sources.mjs'

const info = { id: 'Sample', name: 'Sample', version: '1.0.0', websiteBaseURL: 'https://sample.test' }
const code = '"https://sample.test" "https://img.sample.test/" "https://github.com/someone" "https://cdn.sample.test"'
const picture = () => new Response(new Uint8Array([0xFF, 0xD8, 0xFF, 0xE0]))

/** A website and its source, both fine unless told otherwise. */
function sample({ fetch = picture, ...methods } = {}) {
    const requests = []
    const titles = [{ mangaId: 'one', title: 'One' }, { mangaId: 'two', title: 'Two' }]
    return {
        requests,
        options: {
            info, code, pause: 0,
            fetch: async (address, options) => {
                requests.push({ address, userAgent: options.headers['user-agent'] })
                return fetch(address, options)
            },
            load: app => ({
                getHomePageSections: async callback => callback({ id: 'popular', items: titles }),
                getSearchResults: async () => ({ results: titles }),
                getMangaDetails: async () => ({ mangaInfo: { titles: ['One'], image: 'https://img.sample.test/cover.jpg' } }),
                getChapters: async () => [{ id: '2' }, { id: '1' }],
                getChapterDetails: async () => ({ pages: ['https://img.sample.test/1.jpg', 'https://img.sample.test/2.jpg'] }),
                ...Object.fromEntries(Object.entries(methods).map(([name, method]) => [name, (...values) => method(app, ...values)]))
            })
        }
    }
}

const states = result => Object.fromEntries([...result.outcome].map(([step, { state }]) => [step, state]))

test('a source that works', async () => {
    const { options, requests } = sample()
    const result = await checkSource(options)
    assert.equal(result.state, 'works')
    assert.equal(requests.length, 3, 'one cover and two pages')
    assert.match(summary([result]), /\| Sample \| 1\.0\.0 \| Works \|/)
})

test('an empty start page does not hide the steps after it', async () => {
    const searches = []
    const { options } = sample({
        getHomePageSections: async (_, callback) => callback({ id: 'popular', items: [] }),
        getSearchResults: async (_, query) => {
            searches.push(query.title)
            return { results: [{ mangaId: 'one', title: 'One' }] }
        }
    })
    const result = await checkSource(options)
    assert.equal(result.state, 'broken')
    const { Browse, ...others } = states(result)
    assert.equal(Browse, 'broken')
    assert.deepEqual(new Set(Object.values(others)), new Set(['works']))
    assert.equal(searches[0], 'the')
    assert.equal(issueTitle(result), 'Sample: Browse not working')
})

test('a hiccup is not a failure', async () => {
    let calls = 0
    const { options } = sample({
        getChapters: async () => {
            calls += 1
            if (calls <= 2) throw new Error('socket hang up')
            return [{ id: '1' }]
        }
    })
    assert.equal((await checkSource(options)).state, 'works')
})

test('one title without chapters is not a failure', async () => {
    const { options } = sample({ getChapters: async (_, title) => title === 'one' ? [] : [{ id: '1' }] })
    assert.equal((await checkSource(options)).state, 'works')
})

test('pictures are asked for again under the app’s own name', async () => {
    const { options, requests } = sample({
        fetch: (_, { headers }) => headers['user-agent'].startsWith('Mozilla') ? new Response('<html>') : picture()
    })
    assert.equal((await checkSource(options)).state, 'works')
    assert.equal(requests.length, 6)
})

test('a missing picture is a failure, and asked for only once', async () => {
    const { options, requests } = sample({ fetch: address => address.endsWith('1.jpg') ? new Response('', { status: 404 }) : picture() })
    const result = await checkSource({ ...options, attempts: 1 })
    assert.equal(states(result)['Page image'], 'broken')
    assert.equal(states(result).Cover, 'works')
    assert.equal(new Set(requests.filter(({ address }) => address.endsWith('1.jpg')).map(({ userAgent }) => userAgent)).size, 1)
})

test('a page on a host that the app refuses is a failure', async () => {
    const { options } = sample({ getChapterDetails: async () => ({ pages: ['https://elsewhere.test/1.jpg'] }) })
    const result = await checkSource(options)
    assert.equal(states(result).Pages, 'broken')
    assert.match(result.outcome.get('Pages').reason, /elsewhere\.test is not named/)
})

test('a site that turns the check away is not reported as broken', async () => {
    const throughTheApp = async app => {
        const request = { url: 'https://sample.test/list' }
        const answer = await app.createRequestManager({ requestsPerSecond: 1000 }).schedule(request)
        return JSON.parse(answer.data)
    }
    const { options } = sample({
        fetch: () => new Response('<html>Just a moment…</html>', { status: 403, headers: { 'cf-mitigated': 'challenge' } }),
        getHomePageSections: throughTheApp,
        getSearchResults: throughTheApp
    })
    const result = await checkSource(options)
    assert.equal(result.state, 'blocked')
    assert.match(summary([result]), /Not checked\. the site turned this check away at Browse, Search/)
})

test('code that does not load is a failure', async () => {
    const result = await checkSource({ ...sample().options, load: () => { throw new SyntaxError('Unexpected token') } })
    assert.equal(issueTitle(result), 'Sample: Start not working')
    assert.match(issueBody(result), /\| Start \| \*\*Fails:\*\* Unexpected token \|\n\| Browse \| Not reached \|/)
})

test('hosts are read from the code the way the app does it', () => {
    const hosts = declaredHosts(code)
    assert.deepEqual([...hosts], ['sample.test', 'img.sample.test', 'cdn.sample.test'])
    assert.equal(hostProblem('https://deep.img.sample.test/a.jpg', hosts), undefined)
    assert.match(hostProblem('http://sample.test/a.jpg', hosts), /not served over HTTPS/)
    assert.match(hostProblem('https://notsample.test/a.jpg', hosts), /not named/)
    assert.match(hostProblem('/a.jpg', hosts), /not an address/)
})

test('text from a website cannot format the issue or mention anyone', async () => {
    const { options } = sample({ getChapters: async () => { throw new Error('| `x` <img src=y> [a](b) @someone\n# Big') } })
    const row = issueBody(await checkSource(options)).split('\n').find(line => line.startsWith('| Chapters'))
    assert.equal(row, '| Chapters | **Fails:** \\| \\`x\\` \\<img src=y\\> \\[a\\](b) @\u200Bsomeone \\# Big |')
})

test('issues are opened, updated and closed, and only its own', async () => {
    const broken = await checkSource(sample({ getChapters: async () => [] }).options)
    const works = await checkSource(sample().options)
    const open = [
        { number: 1, body: 'My own words about Sample' },
        { number: 2, body: '<!-- source-check:Fixed --> …' },
        { number: 3, body: '<!-- source-check:Known --> …' },
        { number: 4, body: '<!-- source-check:Away --> …' },
        { number: 5, body: '<!-- source-check:Fixed --> …', pull_request: {} }
    ]
    const calls = []
    await report([
        { ...broken, id: 'New' }, { ...works, id: 'Fixed' }, { ...broken, id: 'Known' },
        { ...broken, id: 'Away', state: 'blocked' }, { ...works, id: 'Fine' }
    ], {
        api: 'https://api.test', repository: 'someone/sources', token: 'secret', runURL: 'https://run.test',
        fetch: async (address, { method, body }) => {
            calls.push([method, address.replace('https://api.test/repos/someone/sources', ''), body && JSON.parse(body)])
            return Response.json(method === 'GET' ? open : {})
        }
    })
    assert.match(calls[0][1], /creator=github-actions%5Bbot%5D/)
    assert.deepEqual(calls.slice(1).map(([method, route]) => `${method} ${route}`), [
        'POST /issues', 'POST /issues/2/comments', 'PATCH /issues/2', 'PATCH /issues/3'
    ])
    assert.equal(calls[1][2].title, 'Sample: Chapters not working')
    assert.match(calls[1][2].body, /^<!-- source-check:New -->/)
    assert.equal(calls[3][2].state, 'closed')
})
