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

async function queryJson(sql) {
    return (await connection.runAndReadAll(sql)).getRowObjectsJson()
}

async function loadCsv(filePath) {
    const escapedPath = filePath.replaceAll('\\', '/').replaceAll("'", "''")
    await connection.run(`CREATE OR REPLACE TABLE data AS SELECT * FROM read_csv_auto('${escapedPath}');`)
}

// ---------------------------------------------------------------- routes

app.use(express.static('public'))

app.post('/api/upload', upload.single('file'), async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' })

    try {
        await loadCsv(req.file.path)
        const [{ total }] = await queryJson('SELECT count(*) AS total FROM data;')
        const columns = (await queryJson('DESCRIBE data;')).map((column) => column.column_name)
        const preview = await queryJson(`SELECT * FROM data LIMIT ${PREVIEW_ROWS};`)
        res.json({ rows: Number(total), columns, preview })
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
