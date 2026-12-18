import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { isSafeSql, findViolation, lockDownFileAccess, toDuckPath } from '../sqlGuard.js'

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

test('isSafeSql ignores keywords inside data values and quoted column names', () => {
    assert.equal(isSafeSql(`UPDATE data SET "import" = trim("import")`), true)
    assert.equal(isSafeSql("UPDATE data SET kind = 'Export' WHERE kind = 'export'"), true)
    assert.equal(isSafeSql("UPDATE data SET note = 'it''s a load' WHERE id = 1"), true)
})

test('isSafeSql still rejects keywords outside quotes and quoted access to the backup table', () => {
    assert.equal(isSafeSql("UPDATE data SET a = 1 FROM read_csv('x.csv')"), false)
    assert.equal(isSafeSql('UPDATE data SET a = (SELECT count(*) FROM "data_backup")'), false)
    assert.equal(isSafeSql("UPDATE data SET a = 'x'; DROP TABLE data"), false)
})

test('toDuckPath uses forward slashes and escapes quotes', () => {
    assert.equal(toDuckPath("C:\\files\\it's.csv"), "C:/files/it''s.csv")
})

test('lockDownFileAccess lets DuckDB read and write only inside the allowed folders', async (t) => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'datapriv-'))
    t.after(() => rm(root, { recursive: true, force: true }))
    const allowed = path.join(root, 'allowed')
    const outside = path.join(root, 'outside')
    await mkdir(allowed)
    await mkdir(outside)
    await writeFile(path.join(allowed, 'in.csv'), 'x\n1\n')
    await writeFile(path.join(outside, 'secret.csv'), 'x\n2\n')

    const connection = await (await DuckDBInstance.create(':memory:')).connect()
    await lockDownFileAccess(connection, [allowed])
    const run = (sql) => connection.runAndReadAll(sql)

    await run(`CREATE TABLE data AS SELECT * FROM read_csv_auto('${toDuckPath(path.join(allowed, 'in.csv'))}')`)
    await run(`COPY data TO '${toDuckPath(path.join(allowed, 'out.csv'))}' (FORMAT CSV, HEADER)`)

    const secret = toDuckPath(path.join(outside, 'secret.csv'))
    await assert.rejects(run(`SELECT * FROM read_csv_auto('${secret}')`), /Permission Error/)
    await assert.rejects(run(`SELECT * FROM '${secret}'`), /Permission Error/)
    await assert.rejects(run(`UPDATE data SET x = (SELECT count(*) FROM '${secret}')`), /Permission Error/)
    await assert.rejects(run(`COPY data TO '${toDuckPath(path.join(outside, 'leak.csv'))}' (FORMAT CSV)`), /Permission Error/)
    await assert.rejects(run('SET enable_external_access=true'), /Cannot enable external access/)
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
