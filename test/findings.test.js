import { test } from 'node:test'
import assert from 'node:assert/strict'
import { DuckDBInstance } from '@duckdb/node-api'
import { findSuspiciousValues } from '../findings.js'

async function tableFrom(selectSql) {
    const connection = await (await DuckDBInstance.create(':memory:')).connect()
    await connection.run(`CREATE TABLE data AS ${selectSql}`)
    return connection
}

const rows = 100

test('a clean table has no findings', async () => {
    const connection = await tableFrom(`SELECT 'A' || i AS order_id, 1 + i % 5 AS rating, 10.0 + i AS price FROM range(1, ${rows + 1}) t(i)`)
    assert.deepEqual(await findSuspiciousValues(connection), [])
})

test('an empty table has no findings and does not fail', async () => {
    const connection = await tableFrom(`SELECT 'A' AS order_id, 1 AS rating WHERE false`)
    assert.deepEqual(await findSuspiciousValues(connection), [])
})

test('an almost-unique key column that repeats values is reported with examples', async () => {
    const connection = await tableFrom(`SELECT 'A' || (CASE WHEN i > 98 THEN i - 98 ELSE i END) AS order_id, 'note ' || i AS note FROM range(1, ${rows + 1}) t(i)`)
    const findings = await findSuspiciousValues(connection)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /"order_id" is almost unique \(98 different values in 100 rows\) but 2 values appear on more than one row, for example A1, A2/)
})

test('columns that are not key-like, or repeat by design, are not reported as keys', async () => {
    const connection = await tableFrom(`SELECT 'C' || (i % 10) AS customer_id, 'text ' || (i % 95) AS comment FROM range(1, ${rows + 1}) t(i)`)
    assert.deepEqual(await findSuspiciousValues(connection), [])
})

test('values outside a small scale are reported', async () => {
    const connection = await tableFrom(`SELECT CASE WHEN i = 1 THEN 6 WHEN i = 2 THEN 0 ELSE 1 + i % 5 END AS customer_rating FROM range(1, ${rows + 1}) t(i)`)
    const findings = await findSuspiciousValues(connection)
    assert.deepEqual(findings, ['"customer_rating" has 1 value above 5 and 1 value below 1; most values are between 1 and 5.'])
})

test('far outliers and negative values in a continuous column are reported', async () => {
    const connection = await tableFrom(`SELECT CASE WHEN i = 1 THEN 99999.0 WHEN i = 2 THEN -5.0 ELSE 10.0 + i END AS amount FROM range(1, ${rows + 1}) t(i)`)
    const findings = await findSuspiciousValues(connection)
    assert.equal(findings.length, 1)
    assert.match(findings[0], /^"amount" has 1 value above [\d.]+ and 1 value below 0;/)
})

test('a skewed but ordinary spread is not reported as outliers', async () => {
    const connection = await tableFrom(`SELECT 10.0 + i * 3 AS amount FROM range(1, ${rows + 1}) t(i)`)
    assert.deepEqual(await findSuspiciousValues(connection), [])
})

const orders = (totalSql, discountSql = '0.1') => tableFrom(`
    SELECT 'ORD-' || i AS order_id, 1 + i % 5 AS quantity, 10.0 + i AS unit_price, ${discountSql}::DOUBLE AS discount_rate,
        ${totalSql} AS total_amount FROM range(1, ${rows + 1}) t(i)`)

test('totals that do not match quantity x price x (1 - discount) are reported with the worst row', async () => {
    const connection = await orders('CASE WHEN i IN (7, 8) THEN 99999.0 ELSE round((1 + i % 5) * (10.0 + i) * 0.9, 2) END')
    const findings = (await findSuspiciousValues(connection)).filter((finding) => finding.startsWith('total_amount does not equal'))
    assert.equal(findings.length, 1)
    assert.match(findings[0], /quantity x unit_price x \(1 - discount_rate\) on 2 of 100 rows, for example order_id ORD-[78]: quantity \d, unit_price 1\d, discount_rate 0.1, total_amount 99999\./)
})

test('matching totals produce no total finding', async () => {
    const connection = await orders('round((1 + i % 5) * (10.0 + i) * 0.9, 2)')
    assert.deepEqual(await findSuspiciousValues(connection), [])
})

test('when most totals differ the formula is assumed not to apply and nothing is reported', async () => {
    const connection = await orders('round((1 + i % 5) * (10.0 + i) * 0.9, 2) + 5')
    assert.deepEqual((await findSuspiciousValues(connection)).filter((finding) => finding.includes('does not equal')), [])
})

test('one bad discount value does not disable the total check, but a percentage scale does', async () => {
    const oneBad = await orders('CASE WHEN i = 1 THEN 99999.0 ELSE round((1 + i % 5) * (10.0 + i) * 0.9, 2) END', 'CASE WHEN i = 3 THEN 1.5 ELSE 0.1 END')
    assert.ok((await findSuspiciousValues(oneBad)).some((finding) => finding.includes('does not equal')))

    const percent = await orders('99999.0', '10')
    assert.ok(!(await findSuspiciousValues(percent)).some((finding) => finding.includes('does not equal')))
})

test('findings are limited to ten', async () => {
    const columns = Array.from({ length: 12 }, (_, n) => `CASE WHEN i = 1 THEN 9 ELSE 1 + i % 3 END AS scale_${n}`).join(', ')
    const connection = await tableFrom(`SELECT ${columns} FROM range(1, ${rows + 1}) t(i)`)
    assert.equal((await findSuspiciousValues(connection)).length, 10)
})
