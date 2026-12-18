// Advisory checks on the cleaned `data` table: values that look wrong but that no rule can safely fix.
// Nothing here changes the data; each finding is a sentence for the user to act on.

const MAX_FINDINGS = 10
const MIN_ROWS = 20

const KEY_COLUMN_NAME = /(^|_)(id|key|uuid|code|no|number)$/i
const KEY_DISTINCT_SHARE = 0.9

const MAX_DISCRETE_VALUES = 20 // a column with this few distinct values is a small scale (ratings, quantities)
const COMMON_VALUE_SHARE = 0.01 // a value on at least this share of rows is part of the scale, not a mistake
const FAR_OUTLIER_IQR = 3
const MOSTLY_NON_NEGATIVE_SHARE = 0.95

const TOTAL_TOLERANCE = 0.02
const MAX_MISMATCH_SHARE = 0.2 // above this the total is probably not quantity x price (tax, shipping), so say nothing

const NUMERIC_TYPE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT|FLOAT|DOUBLE|DECIMAL)/
const INTEGER_TYPE = /^(TINYINT|SMALLINT|INTEGER|BIGINT|HUGEINT)/

const quote = (name) => `"${name.replaceAll('"', '""')}"`
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`
const show = (value) => String(Number(Number(value).toPrecision(6)))

async function queryJson(connection, sql) {
    return (await connection.runAndReadAll(sql)).getRowObjectsJson()
}

// A column that is almost unique but repeats a few values is probably a key with duplicated rows.
async function repeatedKeyFinding(connection, { column_name: name, column_type: type }) {
    if (!KEY_COLUMN_NAME.test(name) || !(type === 'VARCHAR' || INTEGER_TYPE.test(type))) return null
    const column = quote(name)
    const [stats] = await queryJson(connection, `SELECT count(${column}) AS filled, count(DISTINCT ${column}) AS distinct_values FROM data;`)
    const [filled, distinct] = [Number(stats.filled), Number(stats.distinct_values)]
    if (filled < MIN_ROWS || distinct === filled || distinct / filled < KEY_DISTINCT_SHARE) return null

    const [{ repeated_values: repeatedCount }] = await queryJson(
        connection,
        `SELECT count(*) AS repeated_values FROM (SELECT 1 FROM data WHERE ${column} IS NOT NULL GROUP BY ${column} HAVING count(*) > 1);`
    )
    const examples = (await queryJson(
        connection,
        `SELECT ${column} AS value FROM data WHERE ${column} IS NOT NULL GROUP BY ${column} HAVING count(*) > 1 ORDER BY count(*) DESC, 1 LIMIT 3;`
    )).map((row) => row.value).join(', ')
    const repeated = Number(repeatedCount)
    return `"${name}" is almost unique (${distinct} different values in ${filled} rows) but ${plural(repeated, 'value')} appear${repeated === 1 ? 's' : ''} on more than one row, for example ${examples}. If it is meant to be a key, check those rows.`
}

// Values outside the range most of the column uses. Small scales use the values that are common; other
// columns use far-out fences. A column that is almost all non-negative should not have negative values.
async function outOfRangeFinding(connection, { column_name: name, column_type: type }) {
    if (!NUMERIC_TYPE.test(type)) return null
    const column = quote(name)
    const [stats] = await queryJson(
        connection,
        `SELECT count(${column}) AS filled, count(DISTINCT ${column}) AS distinct_values,
            quantile_cont(${column}, 0.25) AS q1, quantile_cont(${column}, 0.75) AS q3,
            count(*) FILTER (WHERE ${column} >= 0) AS non_negative FROM data;`
    )
    const filled = Number(stats.filled)
    if (filled < MIN_ROWS) return null

    let low
    let high
    if (Number(stats.distinct_values) <= MAX_DISCRETE_VALUES) {
        const minCount = Math.max(2, Math.ceil(filled * COMMON_VALUE_SHARE))
        const [common] = await queryJson(
            connection,
            `SELECT min(value) AS low, max(value) AS high FROM (
                SELECT ${column} AS value FROM data WHERE ${column} IS NOT NULL GROUP BY 1 HAVING count(*) >= ${minCount});`
        )
        if (common.low === null) return null
        ;[low, high] = [Number(common.low), Number(common.high)]
    } else {
        const spread = (Number(stats.q3) - Number(stats.q1)) * FAR_OUTLIER_IQR
        if (!(spread > 0)) return null
        ;[low, high] = [Number(stats.q1) - spread, Number(stats.q3) + spread]
    }
    if (Number(stats.non_negative) / filled >= MOSTLY_NON_NEGATIVE_SHARE) low = Math.max(low, 0)

    const [counts] = await queryJson(
        connection,
        `SELECT count(*) FILTER (WHERE ${column} < ${low}) AS below, count(*) FILTER (WHERE ${column} > ${high}) AS above FROM data;`
    )
    const [below, above] = [Number(counts.below), Number(counts.above)]
    if (below === 0 && above === 0) return null

    const parts = []
    if (above > 0) parts.push(`${plural(above, 'value')} above ${show(high)}`)
    if (below > 0) parts.push(`${plural(below, 'value')} below ${show(low)}`)
    return `"${name}" has ${parts.join(' and ')}; most values are between ${show(low)} and ${show(high)}.`
}

const normalized = (name) => name.toLowerCase().replace(/[^a-z0-9]/g, '')
const findNumericColumn = (columns, names) =>
    columns.find((column) => NUMERIC_TYPE.test(column.column_type) && names.includes(normalized(column.column_name)))?.column_name

// Rows where total is not quantity x price x (1 - discount), when the table has columns for all of them.
async function totalFinding(connection, columns) {
    const quantity = findNumericColumn(columns, ['qty', 'quantity'])
    const price = findNumericColumn(columns, ['price', 'unitprice'])
    const total = findNumericColumn(columns, ['total', 'totalamount', 'amount', 'linetotal'])
    const discount = findNumericColumn(columns, ['discount', 'discountrate'])
    if (!quantity || !price || !total) return null

    const [q, p, t, d] = [quantity, price, total, discount].map((name) => name && quote(name))
    if (d) {
        // The 95th percentile, not the maximum: one bad value must not switch the whole check off.
        const [{ typical }] = await queryJson(connection, `SELECT quantile_cont(${d}, 0.95) AS typical FROM data;`)
        if (Number(typical) > 1) return null // a percentage such as 10, not a rate such as 0.1
    }
    const expected = d ? `${q} * ${p} * (1 - ${d})` : `${q} * ${p}`
    const checkable = `${q} IS NOT NULL AND ${p} IS NOT NULL AND ${t} IS NOT NULL${d ? ` AND ${d} IS NOT NULL` : ''}`
    const wrong = `abs(${t} - ${expected}) > ${TOTAL_TOLERANCE}`

    const [counts] = await queryJson(
        connection,
        `SELECT count(*) AS checked, count(*) FILTER (WHERE ${wrong}) AS mismatched FROM data WHERE ${checkable};`
    )
    const [checked, mismatched] = [Number(counts.checked), Number(counts.mismatched)]
    if (mismatched === 0 || mismatched / checked > MAX_MISMATCH_SHARE) return null

    const label = quote(columns[0].column_name)
    const [row] = await queryJson(
        connection,
        `SELECT ${label} AS label, ${q} AS q, ${p} AS p, ${d ?? 'NULL'} AS d, ${t} AS t FROM data
            WHERE ${checkable} AND ${wrong} ORDER BY abs(${t} - ${expected}) DESC, 1 LIMIT 1;`
    )
    const formula = d ? `${quantity} x ${price} x (1 - ${discount})` : `${quantity} x ${price}`
    const values = [`${quantity} ${show(row.q)}`, `${price} ${show(row.p)}`, d && `${discount} ${show(row.d)}`, `${total} ${show(row.t)}`]
    return `${total} does not equal ${formula} on ${mismatched} of ${checked} rows, for example ${columns[0].column_name} ${row.label}: ${values.filter(Boolean).join(', ')}.`
}

export async function findSuspiciousValues(connection) {
    const columns = await queryJson(connection, 'DESCRIBE data;')
    const findings = []
    for (const column of columns) findings.push(await repeatedKeyFinding(connection, column))
    findings.push(await totalFinding(connection, columns))
    for (const column of columns) findings.push(await outOfRangeFinding(connection, column))
    return findings.filter(Boolean).slice(0, MAX_FINDINGS)
}
