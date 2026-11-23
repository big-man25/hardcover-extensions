import {
    access,
    readFile
} from 'node:fs/promises'
import path from 'node:path'

const root = path.resolve('bundles/0.8')
const manifest = JSON.parse(await readFile(path.join(root, 'versioning.json'), 'utf8'))
const homepage = await readFile(path.join(root, 'index.html'), 'utf8')
const expectedIDs = [
    'Atsu',
    'MangaDemon',
    'MangaDex',
    'McReader',
    'PepperCarrot',
    'WeebCentral'
]
const actualIDs = manifest.sources.map((source) => source.id).sort()

if (JSON.stringify(actualIDs) !== JSON.stringify(expectedIDs)) {
    throw new Error(`Unexpected source set: ${actualIDs.join(', ')}`)
}
if (manifest.builtWith?.types !== '0.8.7') {
    throw new Error(`Expected extension types 0.8.7, found ${manifest.builtWith?.types ?? 'unknown'}`)
}
if (!homepage.includes('hardcover://addRepo?') || !homepage.includes('Add to Hardcover')) {
    throw new Error('Homepage is missing the Add to Hardcover deep link')
}
const legacyClientName = ['paper', 'back'].join('')
const legacyDisplayName = legacyClientName[0].toUpperCase() + legacyClientName.slice(1)
if (homepage.includes(`${legacyClientName}://addRepo?`) || homepage.includes(`Add to ${legacyDisplayName}`)) {
    throw new Error('Homepage still contains a legacy install link')
}

for (const source of manifest.sources) {
    if (source.contentRating === 'ADULT') {
        throw new Error(`${source.id} is marked ADULT and must not be published`)
    }
    if (!source.websiteBaseURL?.startsWith('https://')) {
        throw new Error(`${source.id} does not declare an HTTPS websiteBaseURL`)
    }
    await access(path.join(root, source.id, 'source.js'))
    await access(path.join(root, source.id, 'includes', source.icon))
}

const requiredRuntimeHosts = {
    Atsu: ['https://atsu.moe', 'https://cdn.atsu.moe'],
    MangaDemon: ['https://demoniclibs.com', 'https://mangareadon.org', 'https://mangafirst.org', 'https://mangafifth.org'],
    MangaDex: ['https://uploads.mangadex.org', 'https://mangadex.network'],
    McReader: ['https://imgsrv5.com', 'https://imgsrv4.com'],
    PepperCarrot: ['https://www.peppercarrot.com'],
    WeebCentral: [
        'https://lowee.us',
        'https://lastation.us',
        'https://planeptune.us'
    ]
}

for (const source of manifest.sources) {
    if ((source.intents & 1) !== 1) {
        throw new Error(`${source.id} is catalog-only; every published source must provide readable chapters`)
    }
}
for (const [sourceID, runtimeHosts] of Object.entries(requiredRuntimeHosts)) {
    const bundle = await readFile(path.join(root, sourceID, 'source.js'), 'utf8')
    for (const runtimeHost of runtimeHosts) {
        if (!bundle.includes(runtimeHost)) {
            throw new Error(`${sourceID} runtime host ${runtimeHost} is missing from the compiled bundle`)
        }
    }
}

console.log(`Verified extension repository with ${actualIDs.length} readable sources.`)
