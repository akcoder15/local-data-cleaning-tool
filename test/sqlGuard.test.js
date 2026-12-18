import { test } from 'node:test'
import assert from 'node:assert/strict'
import { isSafeSql, findViolation } from '../sqlGuard.js'

test('isSafeSql accepts a single statement that modifies data', () => {
    assert.equal(isSafeSql("UPDATE data SET country = 'USA' WHERE country = 'U.S.A'"), true)
    assert.equal(isSafeSql('DELETE FROM data WHERE id IS NULL;'), true)
    assert.equal(isSafeSql('ALTER TABLE data ALTER price TYPE DOUBLE'), true)
    assert.equal(isSafeSql('CREATE OR REPLACE TABLE data AS SELECT DISTINCT * FROM data'), true)
})

test('isSafeSql rejects other statements, multiple statements and file access', () => {
    assert.equal(isSafeSql('DROP TABLE data'), false)
    assert.equal(isSafeSql("COPY data TO 'x.csv'"), false)
    assert.equal(isSafeSql('UPDATE data SET a = 1; DROP TABLE data'), false)
    assert.equal(isSafeSql("CREATE OR REPLACE TABLE data AS SELECT * FROM read_csv('x.csv')"), false)
    assert.equal(isSafeSql('UPDATE data SET a = (SELECT count(*) FROM data_backup)'), false)
})

const metrics = (rows, columns) => ({ rows, columns })
const column = (overrides = {}) => ({ nulls: 0, meanLength: null, mean: null, ...overrides })

test('findViolation accepts a harmless update', () => {
    const before = metrics(100, { name: column({ meanLength: 5 }) })
    assert.equal(findViolation(before, before, 'UPDATE data SET name = trim(name)'), null)
})

test('findViolation rejects row changes from UPDATE and ALTER but not DELETE or CREATE', () => {
    const before = metrics(100, { name: column() })
    const fewer = metrics(98, { name: column() })
    assert.match(findViolation(before, fewer, 'UPDATE data SET name = name'), /Row count changed/)
    assert.match(findViolation(before, fewer, 'ALTER TABLE data ALTER name TYPE VARCHAR'), /Row count changed/)
    assert.equal(findViolation(before, fewer, 'DELETE FROM data WHERE name IS NULL'), null)
})

test('findViolation rejects removed columns, new NULLs, longer text and shifted means', () => {
    const before = metrics(100, { name: column({ meanLength: 5 }), price: column({ mean: 10 }) })
    assert.match(findViolation(before, metrics(100, { price: column({ mean: 10 }) }), 'UPDATE data SET a = 1'), /removed/)
    assert.match(findViolation(before, metrics(100, { name: column({ nulls: 4, meanLength: 5 }), price: column({ mean: 10 }) }), 'UPDATE data SET a = 1'), /gained 4 NULL/)
    assert.match(findViolation(before, metrics(100, { name: column({ meanLength: 10 }), price: column({ mean: 10 }) }), 'UPDATE data SET a = 1'), /got longer/)
    assert.match(findViolation(before, metrics(100, { name: column({ meanLength: 5 }), price: column({ mean: 0.1 }) }), 'UPDATE data SET a = 1'), /average of "price"/)
})
