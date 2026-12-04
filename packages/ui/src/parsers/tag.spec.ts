// @vitest-environment edge-runtime
import { test, expect } from 'vitest'
import { tagRegex, parseFunction, toFunctionString, handleTags, ParsedResult, replaceResponseTagRequestIds } from './tag'

const sumInput = 'sum(a=1, b=2)'
const sumParsedResult = {
    functionName: 'sum',
    parameters: {
        a: 1,
        b: 2,
    },
}

test('parseFunction: sum', async() => {
    const input = sumInput
    const expectedOutput = sumParsedResult
    const output = parseFunction(input)
    expect(output).toEqual(expectedOutput)
})

test('toFunctionString: sum', async() => {
    const input = sumParsedResult
    const expectedOutput = sumInput
    const output = toFunctionString(input)
    expect(output).toBe(expectedOutput)
})

const responseInput = `response(request='xyz', path='abc', behavior='always')`
const responseParsedResult = {
    functionName: 'response',
    parameters: {
        request: 'xyz',
        path: 'abc',
        behavior: 'always',
    },
}

test('parseFunction: response', async() => {
    const input = responseInput
    const expectedOutput = responseParsedResult
    const output = parseFunction(input)
    expect(output).toEqual(expectedOutput)
})

test('toFunctionString: response', async() => {
    const input = responseParsedResult
    const expectedOutput = responseInput
    const output = toFunctionString(input)
    expect(output).toBe(expectedOutput)
})

test('tagRegex', async() => {
    const input = `{% response( %}{% response() %}{% r %}{% response(path="100",cat="436") %} {% faker() %}{% base64() %}`

    const expectedMatches = [
        '{% response() %}',
        'response()',
        '{% response(path="100",cat="436") %}',
        'response(path="100",cat="436")',
        '{% faker() %}',
        'faker()',
        '{% base64() %}',
        'base64()'
    ]

    const matchesArray = Array.from(input.matchAll(tagRegex), m => [m[0], m[1]])
    const flattenedMatches = matchesArray.flat()

    expect(flattenedMatches).toEqual(expectedMatches)
})

test('handleTags: #311', async() => {
    const input = `{
        "a": "{% response(attribute='body', behavior='never', maxAge=60, request='JB-6w6Kp0YXPBU72__o2W', path='b64::YXJncy5h') %}",
        "b": "{% response(attribute='body', behavior='never', maxAge=60, request='JB-6w6Kp0YXPBU72__o2W', path='b64::YXJncy5i') %}"
    }`

    const expectedOutput = `{
        "a": "10",
        "b": "20"
    }`

    const handleResponseTag = async(parsedResult: ParsedResult) => {
        if (parsedResult.parameters.path === 'args.a') {
            return '10'
        }

        if (parsedResult.parameters.path === 'args.b') {
            return '20'
        }
    }

    expect(await handleTags(handleResponseTag, input, 'display', undefined, true)).toEqual(expectedOutput)
})

test('parseFunction: a bare true or false reads as 1 or 0, as the tag editor writes a checkbox', async() => {
    expect(parseFunction(`prompt(title='a', mask=true)`).parameters).toEqual({ title: 'a', mask: 1 })
    expect(parseFunction(`prompt(mask=false, ask='once')`).parameters).toEqual({ mask: 0, ask: 'once' })
    expect(parseFunction(`prompt(title='mask=true')`).parameters).toEqual({ title: 'mask=true' })
})

test('replaceResponseTagRequestIds: response tags read the new ids, in strings nested anywhere', () => {
    const tag = (id: string) => `{% response(attribute='body', behavior='never', request='${id}', path='b64::JA') %}`
    const file = new File([''], 'a.txt')
    const items = [{ _id: 'new', body: { text: `[${tag('old')}, ${tag('other')}]`, params: [{ value: tag('old'), files: [file] }] } }]
    const replaced = replaceResponseTagRequestIds(items, { old: 'new' })
    expect(replaced).toEqual([{ _id: 'new', body: { text: `[${tag('new')}, ${tag('other')}]`, params: [{ value: tag('new'), files: [file] }] } }])
    expect(replaced[0].body.params[0].files[0]).toBe(file)
    expect(replaceResponseTagRequestIds(`{% uuid(request='old') %}`, { old: 'new' })).toBe(`{% uuid(request='old') %}`)
})
