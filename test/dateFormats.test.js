import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DuckDBInstance } from '@duckdb/node-api'
import { readNumericDate, inferDateFormats } from '../dateFormats.js'

test('readNumericDate reads year-first and year-last dates', () => {
    assert.deepEqual(readNumericDate('2026-03-15'), { separator: '-', yearFirst: true, yearDigits: 4, a: 3, b: 15, hasTime: false })
    assert.deepEqual(readNumericDate('15/03/2026'), { separator: '/', yearFirst: false, yearDigits: 4, a: 15, b: 3, hasTime: false })
})

test('readNumericDate reads a two-digit year as the last part', () => {
    assert.deepEqual(readNumericDate('15/03/26'), { separator: '/', yearFirst: false, yearDigits: 2, a: 15, b: 3, hasTime: false })
    assert.deepEqual(readNumericDate('5-3-26'), { separator: '-', yearFirst: false, yearDigits: 2, a: 5, b: 3, hasTime: false })
})

test('readNumericDate does not read dotted two-digit years, which look like version numbers', () => {
    assert.equal(readNumericDate('2.0.15'), null)
    assert.equal(readNumericDate('15.03.26'), null)
    assert.notEqual(readNumericDate('15.03.2026'), null)
})

test('readNumericDate reads an optional time of day', () => {
    assert.equal(readNumericDate('2026-03-15 14:30').hasTime, true)
    assert.equal(readNumericDate('2026-03-15T14:30:05').hasTime, true)
    assert.equal(readNumericDate('15/03/2026 9:05').hasTime, true)
    assert.equal(readNumericDate('15/03/26 09:05:07').hasTime, true)
})

test('readNumericDate returns null for anything else', () => {
    assert.equal(readNumericDate('Mar 15, 2026'), null)
    assert.equal(readNumericDate('15/03-2026'), null)
    assert.equal(readNumericDate('not a date'), null)
    assert.equal(readNumericDate('1/2/3'), null)
    assert.equal(readNumericDate('2026-03-15T14:30:00Z'), null)
    assert.equal(readNumericDate('2026-03-15 14:30:00.123'), null)
})

test('a first part above 12 proves day-first', () => {
    const { shapes } = inferDateFormats(['15/03/2026', '01/02/2026'])
    assert.equal(shapes.length, 1)
    assert.equal(shapes[0].proven, true)
    assert.deepEqual(shapes[0].formats, ['%d/%m/%Y'])
})

test('a second part above 12 proves month-first', () => {
    const { shapes } = inferDateFormats(['03-15-2026'])
    assert.deepEqual(shapes[0].formats, ['%m-%d-%Y'])
})

test('without evidence, year-last is day-first and year-first is ISO', () => {
    const yearLast = inferDateFormats(['01/02/2026']).shapes[0]
    assert.equal(yearLast.proven, false)
    assert.deepEqual(yearLast.formats, ['%d/%m/%Y'])
    assert.deepEqual(inferDateFormats(['2026-03-04']).shapes[0].formats, ['%Y-%m-%d'])
})

test('conflicting evidence tries both orders, default first', () => {
    const { shapes } = inferDateFormats(['15/03/2026', '03/15/2026'])
    assert.deepEqual(shapes[0].formats, ['%d/%m/%Y', '%m/%d/%Y'])
})

test('shapes with different separators are inferred independently', () => {
    const { shapes } = inferDateFormats(['15/03/2026', '03-15-2026'])
    assert.equal(shapes.length, 2)
})

test('two-digit and four-digit years are separate shapes, and two-digit formats come first', () => {
    const { shapes, formats } = inferDateFormats(['15/03/2026', '25/12/26'])
    assert.equal(shapes.length, 2)
    assert.deepEqual(shapes.find((shape) => shape.yearDigits === 2).formats, ['%d/%m/%y'])
    assert.ok(formats.indexOf('%d/%m/%y') < formats.indexOf('%d/%m/%Y'))
    assert.match(shapes.find((shape) => shape.yearDigits === 2).note, /DD\/MM\/YY/)
})

test('month-name formats are always included', () => {
    assert.ok(inferDateFormats([]).formats.includes('%b %d, %Y'))
})

test('time formats are added only when some value has a time of day', () => {
    const dateOnly = inferDateFormats(['2026-03-15', '2026-03-16'])
    assert.equal(dateOnly.hasTime, false)
    assert.ok(!dateOnly.formats.some((format) => format.includes('%H')))

    const withTime = inferDateFormats(['2026-03-15', '2026-03-16 14:30'])
    assert.equal(withTime.hasTime, true)
    for (const format of ['%Y-%m-%d', '%Y-%m-%d %H:%M', '%Y-%m-%d %H:%M:%S', '%Y-%m-%dT%H:%M', '%Y-%m-%dT%H:%M:%S']) {
        assert.ok(withTime.formats.includes(format), format)
    }
})

test('the inferred formats parse real values in DuckDB without reading 26 as the year 26', async () => {
    const connection = await (await DuckDBInstance.create(':memory:')).connect()
    const values = ['15/03/2026', '25/12/26', '01/02/26', '2026-03-15T14:30:05', '2026-03-16 09:05', '2026-03-17']
    const { formats, hasTime } = inferDateFormats(values)
    assert.equal(hasTime, true)

    const list = formats.map((format) => `'${format}'`).join(', ')
    const parse = async (value) =>
        (await connection.runAndReadAll(`SELECT strftime(try_strptime('${value}', [${list}]), '%Y-%m-%d %H:%M:%S') AS v`)).getRowObjectsJson()[0].v
    assert.equal(await parse('15/03/2026'), '2026-03-15 00:00:00')
    assert.equal(await parse('25/12/26'), '2026-12-25 00:00:00')
    assert.equal(await parse('01/02/26'), '2026-02-01 00:00:00')
    assert.equal(await parse('2026-03-15T14:30:05'), '2026-03-15 14:30:05')
    assert.equal(await parse('2026-03-16 09:05'), '2026-03-16 09:05:00')
    assert.equal(await parse('2026-03-17'), '2026-03-17 00:00:00')
    assert.equal(await parse('2026-03-15 25:61'), null)
})
