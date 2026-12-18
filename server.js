import express from 'express'
import multer from 'multer'
import { unlink } from 'node:fs/promises'
import path from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'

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

// ---------------------------------------------------------------- routes

app.use(express.static('public'))

app.post('/api/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' })

    try {
        await loadCsv(req.file.path)
        const profile = await profileTable()
        const preview = await queryJson(`SELECT * FROM data LIMIT ${PREVIEW_ROWS};`)
        res.json({ rows: profile.rows, profile, preview })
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
