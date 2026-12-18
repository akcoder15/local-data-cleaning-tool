// Checks for model-generated SQL: which statements may run, and whether a statement that did run
// damaged the table. Pure functions only, so they can be tested without a database.

// Model-generated SQL may only modify the `data` table.
const ALLOWED_SQL = /^(UPDATE data\b|DELETE FROM data\b|ALTER TABLE data\b|CREATE OR REPLACE TABLE data AS\b)/i
const FORBIDDEN_SQL = /\b(read_\w+|copy|attach|detach|install|load|export|import|pragma|glob|httpfs|data_backup)\b/i

export function isSafeSql(sql) {
    const statement = sql.trim().replace(/;$/, '')
    return ALLOWED_SQL.test(statement) && !statement.includes(';') && !FORBIDDEN_SQL.test(statement)
}

const TEXT_GROWTH_LIMIT = 1.25
const MEAN_SHIFT_LIMIT = 2

// Returns a message describing what the step broke, or null when the step looks safe.
export function findViolation(before, after, sql) {
    const kind = sql.trim().split(/\s+/)[0].toUpperCase()
    if (kind !== 'DELETE' && kind !== 'CREATE' && after.rows !== before.rows) {
        return `Row count changed from ${before.rows} to ${after.rows}; only DELETE or CREATE OR REPLACE TABLE may change rows`
    }
    if (kind === 'ALTER') return null

    for (const [name, was] of Object.entries(before.columns)) {
        const now = after.columns[name]
        if (!now) return `Column "${name}" was removed`
        if (now.nulls > was.nulls) {
            return `Column "${name}" gained ${now.nulls - was.nulls} NULL values; never replace existing values with NULL`
        }
        if (was.meanLength && now.meanLength > was.meanLength * TEXT_GROWTH_LIMIT) {
            return `Values in "${name}" got longer (average length ${was.meanLength.toFixed(1)} to ${now.meanLength.toFixed(1)}); do not append or duplicate text`
        }
        if (was.mean && now.mean !== null) {
            const ratio = now.mean / was.mean
            if (ratio > MEAN_SHIFT_LIMIT || ratio < 1 / MEAN_SHIFT_LIMIT) {
                return `The average of "${name}" changed from ${was.mean.toFixed(3)} to ${now.mean.toFixed(3)}; numeric values were scaled or altered`
            }
        }
    }
    return null
}
