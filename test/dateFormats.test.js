import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readNumericDate, inferDateFormats } from '../dateFormats.js'

test('readNumericDate reads year-first and year-last dates', () => {
    assert.deepEqual(readNumericDate('2026-03-15'), { separator: '-', yearFirst: true, a: 3, b: 15 })
    assert.deepEqual(readNumericDate('15/03/2026'), { separator: '/', yearFirst: false, a: 15, b: 3 })
})

test('readNumericDate returns null for anything else', () => {
    assert.equal(readNumericDate('Mar 15, 2026'), null)
    assert.equal(readNumericDate('15/03-2026'), null)
    assert.equal(readNumericDate('not a date'), null)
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

test('month-name formats are always included', () => {
    assert.ok(inferDateFormats([]).formats.includes('%b %d, %Y'))
})
