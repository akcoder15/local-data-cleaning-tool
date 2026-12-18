import express from 'express'
import multer from 'multer'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { inferDateFormats } from './dateFormats.js'

const PORT = 8000
const PREVIEW_ROWS = 5
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024

const app = express()
const upload = multer({
    dest: 'uploads/',
    limits: { fileSize: MAX_UPLOAD_BYTES },
    fileFilter: (req, file, callback) =>
        callback(path.extname(file.originalname).toLowerCase() === '.csv' ? null : new Error('Only .csv files are accepted'), true)
})

const instance = await DuckDBInstance.create(':memory:')
const connection = await instance.connect()

// ---------------------------------------------------------------- DuckDB helpers

const quote = (name) => `"${name.replaceAll('"', '""')}"`
const MAX_LISTED_VALUES = 15
const SAMPLE_SIZE = 8

async function queryJson(sql) {
    return (await connection.runAndReadAll(sql)).getRowObjectsJson()
}

async function loadCsv(filePath) {
    const escapedPath = filePath.replaceAll('\\', '/').replaceAll("'", "''")
    await connection.run(`CREATE OR REPLACE TABLE data AS SELECT * FROM read_csv_auto('${escapedPath}');`)
}

async function profileColumn({ column_name: name, column_type: type }) {
    const column = quote(name)
    const [stats] = await queryJson(
        `SELECT count(*) - count(${column}) AS nulls, count(DISTINCT ${column}) AS distinct_values FROM data;`
    )
    const profile = { name, type, nulls: Number(stats.nulls), distinct_values: Number(stats.distinct_values) }

    if (profile.distinct_values <= MAX_LISTED_VALUES) {
        profile.values = await queryJson(
            `SELECT ${column} AS value, count(*) AS count FROM data GROUP BY 1 ORDER BY 2 DESC;`
        )
        return profile
    }

    profile.samples = (await queryJson(
        `SELECT DISTINCT ${column} AS value FROM data WHERE ${column} IS NOT NULL LIMIT ${SAMPLE_SIZE};`
    )).map((row) => row.value)

    if (type === 'VARCHAR') {
        const [{ numeric }] = await queryJson(`SELECT count(TRY_CAST(${column} AS DOUBLE)) AS numeric FROM data;`)
        if (Number(numeric) > 0) {
            profile.non_numeric_samples = (await queryJson(
                `SELECT DISTINCT ${column} AS value FROM data WHERE ${column} IS NOT NULL AND TRY_CAST(${column} AS DOUBLE) IS NULL LIMIT ${SAMPLE_SIZE};`
            )).map((row) => row.value)
        }
    }
    return profile
}

async function profileTable() {
    const [{ total }] = await queryJson('SELECT count(*) AS total FROM data;')
    const [{ distinct_rows }] = await queryJson('SELECT count(*) AS distinct_rows FROM (SELECT DISTINCT * FROM data);')
    const columns = await queryJson('DESCRIBE data;')
    return {
        table: 'data',
        rows: Number(total),
        duplicate_rows: Number(total) - Number(distinct_rows),
        columns: await Promise.all(columns.map(profileColumn))
    }
}

// ---------------------------------------------------------------- rule-based cleaning (no model)

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const MAX_CASE_VARIANT_COLUMN_DISTINCT = 50
const MIN_NUMERIC_SHARE = 0.5

const wordsToDigits = (expression) =>
    NUMBER_WORDS.reduce((sql, word, digit) => `REPLACE(${sql}, '${word}', '${digit}')`, expression)

async function textColumns() {
    const columns = await queryJson('DESCRIBE data;')
    return columns.filter((column) => column.column_type === 'VARCHAR').map((column) => column.column_name)
}

async function trimStep(name) {
    const column = quote(name)
    return { reason: `Trim whitespace in ${name}`, sql: `UPDATE data SET ${column} = TRIM(${column}) WHERE ${column} <> TRIM(${column});` }
}

// Unifies variants like 'uae' / 'UAE' to the most common spelling.
async function caseStep(name) {
    const column = quote(name)
    const [{ distinct_values }] = await queryJson(`SELECT count(DISTINCT ${column}) AS distinct_values FROM data;`)
    if (Number(distinct_values) > MAX_CASE_VARIANT_COLUMN_DISTINCT) return null
    const [{ variants }] = await queryJson(
        `SELECT count(*) - count(DISTINCT key) AS variants FROM (SELECT lower(${column}) AS key FROM data WHERE ${column} IS NOT NULL GROUP BY ${column});`
    )
    if (Number(variants) === 0) return null
    return {
        reason: `Unify capitalization in ${name}`,
        sql: `UPDATE data SET ${column} = m.canonical FROM (
            SELECT lower(${column}) AS key, arg_max(${column}, n) AS canonical
            FROM (SELECT ${column}, count(*) AS n FROM data WHERE ${column} IS NOT NULL GROUP BY ${column})
            GROUP BY key
        ) m WHERE lower(data.${column}) = m.key AND data.${column} <> m.canonical;`
    }
}

async function numericTextStep(name) {
    const column = quote(name)
    const [{ castable, filled }] = await queryJson(
        `SELECT count(TRY_CAST(${column} AS DOUBLE)) AS castable, count(${column}) AS filled FROM data;`
    )
    if (Number(castable) === 0 || Number(castable) / Number(filled) < MIN_NUMERIC_SHARE) return null
    const digits = `TRY_CAST(REGEXP_REPLACE(${wordsToDigits(`LOWER(${column})`)}, '[^0-9.-]', '', 'g') AS DOUBLE)`
    return {
        reason: `Convert ${name} from text to a number`,
        sql: `ALTER TABLE data ALTER COLUMN ${column} TYPE DOUBLE USING CASE WHEN contains(${column}, '%') THEN ${digits} / 100 ELSE ${digits} END;`
    }
}

const MIN_DATE_SHARE = 0.5
const MAX_UNSURE_ROW_SHARE = 0.2
const MAX_DATE_INFERENCE_VALUES = 20000

// Rows whose date reads two ways (both parts 12 or less, different) in a shape whose order the data does not prove.
function unsureShapeCondition(column, shape) {
    const part = (group) => `TRY_CAST(regexp_extract(${column}, '${shape.pattern}', ${group}) AS INTEGER)`
    const [a, b] = [part(shape.aGroup), part(shape.bGroup)]
    return `(regexp_matches(${column}, '${shape.pattern}') AND ${a} <= 12 AND ${b} <= 12 AND ${a} <> ${b})`
}

// Returns the steps that turn a date-like text column into a DATE column; an empty list if it is not a date column.
async function dateSteps(name) {
    const column = quote(name)
    const values = (await queryJson(
        `SELECT DISTINCT ${column} AS value FROM data WHERE ${column} IS NOT NULL LIMIT ${MAX_DATE_INFERENCE_VALUES};`
    )).map((row) => row.value)
    const { formats, shapes } = inferDateFormats(values)
    const parsed = `try_strptime(${column}, [${formats.map((format) => `'${format}'`).join(', ')}])`

    const [{ parseable, filled }] = await queryJson(
        `SELECT count(${parsed}) AS parseable, count(${column}) AS filled FROM data;`
    )
    if (Number(parseable) === 0 || Number(parseable) / Number(filled) < MIN_DATE_SHARE) return []

    const unproven = shapes.filter((shape) => !shape.proven)
    const unsureCondition = unproven.map((shape) => unsureShapeCondition(column, shape)).join(' OR ')
    const steps = []
    let keptAmbiguous = 0

    let remainingFilter = ''
    if (unsureCondition) {
        const [{ unsure, total }] = await queryJson(
            `SELECT count(*) FILTER (WHERE COALESCE(${unsureCondition}, false)) AS unsure, count(*) AS total FROM data;`
        )
        if (Number(unsure) > 0 && Number(unsure) / Number(total) <= MAX_UNSURE_ROW_SHARE) {
            steps.push({
                reason: `Remove ${unsure} row${Number(unsure) === 1 ? '' : 's'} with an ambiguous ${name} date (${unproven.map((shape) => shape.note).join('; ')})`,
                sql: `DELETE FROM data WHERE COALESCE(${unsureCondition}, false);`
            })
            remainingFilter = `WHERE NOT COALESCE(${unsureCondition}, false)`
        } else {
            keptAmbiguous = Number(unsure)
        }
    }

    const [{ unparseable }] = await queryJson(
        `SELECT count(${column}) - count(${parsed}) AS unparseable FROM data ${remainingFilter};`
    )
    const notes = shapes.map((shape) => shape.note)
    if (keptAmbiguous > 0) {
        notes.push(`${keptAmbiguous} ambiguous values kept because they are over ${MAX_UNSURE_ROW_SHARE * 100}% of rows, read with the assumed order`)
    }
    if (Number(unparseable) > 0) notes.push(`${unparseable} unparseable value${Number(unparseable) === 1 ? '' : 's'} set to NULL`)

    steps.push({
        reason: `Parse ${name} as dates: ${notes.join('; ')}`,
        sql: `ALTER TABLE data ALTER COLUMN ${column} TYPE DATE USING CAST(${parsed} AS DATE);`
    })
    return steps
}

const dedupeStep = {
    reason: 'Remove exact duplicate rows',
    sql: 'CREATE OR REPLACE TABLE data AS SELECT DISTINCT * FROM data;'
}

async function runRuleBasedCleaning(applied) {
    const run = async (step) => {
        if (!step) return
        await connection.run(step.sql)
        applied.push({ ...step, source: 'rules' })
    }

    for (const name of await textColumns()) await run(await trimStep(name))
    for (const name of await textColumns()) {
        for (const step of await dateSteps(name)) await run(step)
    }
    for (const name of await textColumns()) await run(await caseStep(name))
    for (const name of await textColumns()) await run(await numericTextStep(name))

    const profile = await profileTable()
    if (profile.duplicate_rows > 0) await run(dedupeStep)
}

// ---------------------------------------------------------------- routes

app.use(express.static('public'))

app.post('/api/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' })

    try {
        await loadCsv(req.file.path)
        const applied = []
        await runRuleBasedCleaning(applied)
        const profile = await profileTable()
        const preview = await queryJson(`SELECT * FROM data LIMIT ${PREVIEW_ROWS};`)
        res.json({ rows: profile.rows, applied, profile, preview })
    } catch (error) {
        console.error(error)
        res.status(500).json({ error: error.message })
    } finally {
        await unlink(req.file.path).catch(() => {})
    }
})

// Express identifies error handlers by their 4-argument signature, so the unused ones must stay.
app.use((error, _req, res, _next) => {
    res.status(400).json({ error: error.message })
})

app.listen(PORT, () => console.log(`App listening on port ${PORT}`))
