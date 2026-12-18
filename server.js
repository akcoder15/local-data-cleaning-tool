import express from 'express'
import OpenAI from 'openai'
import multer from 'multer'
import { randomUUID } from 'node:crypto'
import { mkdir, rm, unlink } from 'node:fs/promises'
import path from 'node:path'
import { DuckDBInstance } from '@duckdb/node-api'
import { inferDateFormats } from './dateFormats.js'
import { isSafeSql, runGuarded, toDuckPath, lockDownFileAccess } from './sqlGuard.js'
import { findSuspiciousValues } from './findings.js'

const PROJECT_DIR = import.meta.dirname
const PORT = Number(process.env.PORT ?? 8000)
// Loopback only: the tool has no login, so it must not be reachable from the network unless HOST says so.
const HOST = process.env.HOST ?? '127.0.0.1'
const MODEL = process.env.OLLAMA_MODEL ?? 'qwen2.5-coder:3b'
const MODEL_TIMEOUT_MS = Number(process.env.MODEL_TIMEOUT_MS ?? 120000)
const PREVIEW_ROWS = 5
const MAX_UPLOAD_BYTES = 50 * 1024 * 1024
const MAX_MODEL_STEPS = 10
const MAX_FIX_ATTEMPTS = 3
const MAX_JOBS_KEPT = 5
const MAX_ACTIVE_JOBS = 3
const CLEANED_TTL_MS = Number(process.env.CLEANED_TTL_MS ?? 30 * 60 * 1000)
const PUBLIC_DIR = path.join(PROJECT_DIR, 'public')
const UPLOAD_DIR = path.join(PROJECT_DIR, 'uploads')
const CLEANED_DIR = path.join(PROJECT_DIR, 'cleaned')

// An error the caller caused and may be told about; anything else is reported as a generic 500.
class ClientError extends Error {
    constructor(message, status = 400) {
        super(message)
        this.status = status
    }
}

const app = express()
const upload = multer({
    dest: UPLOAD_DIR,
    limits: { fileSize: MAX_UPLOAD_BYTES },
    fileFilter: (req, file, callback) =>
        callback(path.extname(file.originalname).toLowerCase() === '.csv' ? null : new ClientError('Only .csv files are accepted'), true)
})

const client = new OpenAI({
    // 127.0.0.1, not localhost: here localhost resolves to the Windows Ollama (::1), while the CLI and qwen2.5-coder live behind 127.0.0.1 (WSL).
    baseURL: process.env.OLLAMA_BASE_URL ?? 'http://127.0.0.1:11434/v1',
    apiKey: 'ollama',
    // A hung model call would block every queued upload; the client's default is 10 minutes and 2 retries.
    timeout: MODEL_TIMEOUT_MS,
    maxRetries: 0
})

const instance = await DuckDBInstance.create(':memory:')
const connection = await instance.connect()
// Files left by an earlier run (a crash, a stop mid-job) hold users' data that nothing will ever clean up.
async function emptyFolder(directory) {
    await rm(directory, { recursive: true, force: true })
    await mkdir(directory, { recursive: true })
}

await emptyFolder(UPLOAD_DIR)
await emptyFolder(CLEANED_DIR)
await lockDownFileAccess(connection, [UPLOAD_DIR, CLEANED_DIR])

// ---------------------------------------------------------------- prompts

const SYSTEM_PROMPT = `You are a deterministic DuckDB SQL data-cleaning assistant.
You receive a JSON profile of a DuckDB table named 'data': row count, duplicate row count, and per column the type, null count, distinct count, and either every value with its count (few distinct values) or sample values.
Trimming, case unification, date parsing, duplicate removal and text-to-number conversion have ALREADY been done. Only fix clear problems that remain, and return an empty list if you are not sure.

Return ONLY a valid JSON object containing an ordered list of DuckDB SQL statements. Return an empty list when nothing needs fixing.

Rules:
1. Use DuckDB syntax only. DuckDB has no ctid. Each step is exactly one statement and only modifies the table 'data'.
2. Never invent data, never replace existing values with NULL, never append or duplicate text.
3. Never drop columns unless they are 100% empty or the user says so.
4. Output ONLY raw JSON with no markdown fences and no explanations. Each step has a "reason" string and a single-statement "sql" string. With nothing to fix, output exactly:
{ "steps": [] }`

const FIX_PROMPT = `You fix broken DuckDB SQL. You receive a JSON object with the failing statement ("sql") and the exact problem ("error"): either the error DuckDB returned or a data-quality violation the statement caused. The statement runs against a table named 'data'.
Return ONLY raw JSON, no markdown and no explanations: { "sql": "<the corrected single statement>" }
Keep the original intent. Use DuckDB syntax only. Do not add new statements.`

const NOT_ALLOWED_MESSAGE =
    'Rejected: only a single UPDATE data, DELETE FROM data, ALTER TABLE data or CREATE OR REPLACE TABLE data AS statement is allowed'

function parseModelJson(modelOutput) {
    const json = modelOutput
        .replace(/<think>[\s\S]*?<\/think>/g, '')
        .replace(/```json|```/g, '')
        .trim()
    return JSON.parse(json)
}

function parseSteps(modelOutput) {
    const parsed = parseModelJson(modelOutput)
    if (!Array.isArray(parsed.steps)) throw new Error('Model response has no "steps" array')
    return parsed.steps
}

// ---------------------------------------------------------------- DuckDB helpers

const quote = (name) => `"${name.replaceAll('"', '""')}"`
const MAX_LISTED_VALUES = 15
const SAMPLE_SIZE = 8

async function queryJson(sql) {
    return (await connection.runAndReadAll(sql)).getRowObjectsJson()
}

async function loadCsv(filePath) {
    await connection.run(`CREATE OR REPLACE TABLE data AS SELECT * FROM read_csv_auto('${toDuckPath(filePath)}');`)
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

async function countRows() {
    const [{ total }] = await queryJson('SELECT count(*) AS total FROM data;')
    const [{ distinct_rows }] = await queryJson('SELECT count(*) AS distinct_rows FROM (SELECT DISTINCT * FROM data);')
    return { rows: Number(total), duplicate_rows: Number(total) - Number(distinct_rows) }
}

async function profileTable() {
    const columns = await queryJson('DESCRIBE data;')
    return {
        table: 'data',
        ...(await countRows()),
        columns: await Promise.all(columns.map(profileColumn))
    }
}

// ---------------------------------------------------------------- rule-based cleaning (no model)

const NUMBER_WORDS = ['zero', 'one', 'two', 'three', 'four', 'five', 'six', 'seven', 'eight', 'nine', 'ten']
const MAX_CASE_VARIANT_COLUMN_DISTINCT = 50
const MIN_NUMERIC_SHARE = 0.5

// Whole words only: replacing inside words would turn 'phone' into 'ph1'.
const wordsToDigits = (expression) =>
    NUMBER_WORDS.reduce((sql, word, digit) => `REGEXP_REPLACE(${sql}, '\\b${word}\\b', '${digit}', 'g')`, expression)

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
    const [{ castable, filled, zero_padded }] = await queryJson(
        `SELECT count(TRY_CAST(${column} AS DOUBLE)) AS castable, count(${column}) AS filled,
            count(*) FILTER (WHERE regexp_matches(${column}, '^0[0-9]+$')) AS zero_padded FROM data;`
    )
    if (Number(castable) === 0 || Number(castable) / Number(filled) < MIN_NUMERIC_SHARE) return null
    // Zero-padded digits (zip codes, product codes) are identifiers; as numbers they would lose their zeros.
    if (Number(zero_padded) > 0) return null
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

// Returns the steps that turn a date-like text column into a DATE (or TIMESTAMP) column; an empty list if it is not a date column.
async function dateSteps(name) {
    const column = quote(name)
    const values = (await queryJson(
        `SELECT DISTINCT ${column} AS value FROM data WHERE ${column} IS NOT NULL LIMIT ${MAX_DATE_INFERENCE_VALUES};`
    )).map((row) => row.value)
    const { formats, shapes, hasTime } = inferDateFormats(values)
    const targetType = hasTime ? 'TIMESTAMP' : 'DATE'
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
        reason: `Parse ${name} as ${hasTime ? 'timestamps' : 'dates'}: ${notes.join('; ')}`,
        sql: `ALTER TABLE data ALTER COLUMN ${column} TYPE ${targetType} USING CAST(${parsed} AS ${targetType});`
    })
    return steps
}

const dedupeStep = {
    reason: 'Remove exact duplicate rows',
    sql: 'CREATE OR REPLACE TABLE data AS SELECT DISTINCT * FROM data;'
}

async function runRuleBasedCleaning(job) {
    const run = async (step) => {
        if (!step) return
        await connection.run(step.sql)
        job.applied.push({ ...step, source: 'rules' })
    }

    for (const name of await textColumns()) await run(await trimStep(name))
    for (const name of await textColumns()) {
        for (const step of await dateSteps(name)) await run(step)
    }
    for (const name of await textColumns()) await run(await caseStep(name))
    for (const name of await textColumns()) await run(await numericTextStep(name))

    if ((await countRows()).duplicate_rows > 0) await run(dedupeStep)
}

// ---------------------------------------------------------------- model calls

async function requestCleaningSteps(profile) {
    const response = await client.chat.completions.create({
        model: MODEL,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: SYSTEM_PROMPT },
            { role: 'user', content: JSON.stringify(profile) }
        ]
    })
    return parseSteps(response.choices[0].message.content)
}

async function requestFixedSql(sql, error) {
    const response = await client.chat.completions.create({
        model: MODEL,
        temperature: 0,
        response_format: { type: 'json_object' },
        messages: [
            { role: 'system', content: FIX_PROMPT },
            { role: 'user', content: JSON.stringify({ sql, error }) }
        ]
    })
    return parseModelJson(response.choices[0].message.content).sql
}

// On failure, sends only the broken SQL and its exact problem back to the model.
async function runStepWithRetries(step) {
    let sql = step?.sql
    let lastError = ''
    for (let attempt = 0; attempt <= MAX_FIX_ATTEMPTS; attempt++) {
        if (attempt > 0) {
            try {
                sql = await requestFixedSql(sql, lastError)
            } catch (error) {
                lastError = `Model returned an unusable fix: ${error.message}`
                continue
            }
        }
        if (typeof sql !== 'string' || !isSafeSql(sql)) {
            lastError = NOT_ALLOWED_MESSAGE
            continue
        }
        const problem = await runGuarded(connection, sql)
        if (!problem) return { ok: true, sql, retries: attempt }
        lastError = problem
    }
    return { ok: false, sql, error: lastError }
}

async function runModelCleaning(job) {
    const steps = (await requestCleaningSteps(await profileTable())).slice(0, MAX_MODEL_STEPS)
    for (const step of steps) {
        job.stage = `Model step: ${step?.reason ?? 'unnamed'}`
        const result = await runStepWithRetries(step)
        if (result.ok) job.applied.push({ reason: step?.reason, sql: result.sql, retries: result.retries, source: 'model' })
        else job.skipped.push({ reason: step?.reason, sql: result.sql, error: result.error })
    }
}

// ---------------------------------------------------------------- jobs

const jobs = new Map()
let queue = Promise.resolve()

const isFinished = (job) => job.status === 'done' || job.status === 'error'
const activeJobCount = () => [...jobs.values()].filter((job) => !isFinished(job)).length

function createJob() {
    const job = { id: randomUUID(), status: 'queued', stage: 'Queued', applied: [], skipped: [], findings: [], preview: null, error: null, expired: false }
    jobs.set(job.id, job)
    // Only finished jobs are dropped (oldest first); a queued or running job must stay reachable for its page.
    const finished = [...jobs.values()].filter(isFinished)
    for (const old of finished.slice(0, Math.max(0, jobs.size - MAX_JOBS_KEPT))) {
        unlink(cleanedPath(old.id)).catch(() => {})
        jobs.delete(old.id)
    }
    return job
}

const cleanedPath = (jobId) => path.resolve(CLEANED_DIR, `${jobId}.csv`)

// The cleaned CSV is deleted some time after the job finishes so users' data does not pile up on disk.
function expireJob(job) {
    job.expired = true
    unlink(cleanedPath(job.id)).catch(() => {})
}

async function runJob(job, uploadedPath) {
    try {
        job.status = 'running'
        job.stage = 'Loading file'
        await loadCsv(uploadedPath)

        job.stage = 'Applying rule-based cleaning'
        await runRuleBasedCleaning(job)

        job.stage = 'Asking the model for remaining fixes'
        try {
            await runModelCleaning(job)
        } catch (error) {
            // The rule-based result is still good; losing it because the model is down would waste the whole run.
            console.error(error)
            job.skipped.push({ reason: 'Model cleaning failed; only the rule-based steps were applied', error: error.message })
        }

        job.stage = 'Checking for suspicious values'
        try {
            job.findings = await findSuspiciousValues(connection)
        } catch (error) {
            // Findings are advisory; a failure here must not lose the cleaned file.
            console.error(error)
        }

        job.preview = await queryJson(`SELECT * FROM data LIMIT ${PREVIEW_ROWS};`)
        await connection.run(`COPY data TO '${toDuckPath(cleanedPath(job.id))}' (FORMAT CSV, HEADER);`)
        job.status = 'done'
        job.stage = 'Done'
        setTimeout(() => expireJob(job), CLEANED_TTL_MS).unref()
    } catch (error) {
        console.error(error)
        job.status = 'error'
        job.error = error.message
    } finally {
        await connection.run('DROP TABLE IF EXISTS data_backup;').catch(() => {})
        await unlink(uploadedPath).catch(() => {})
    }
}

// ---------------------------------------------------------------- routes

// Browsers attach Origin to cross-site requests, so a web page on another site cannot upload files here.
function rejectCrossOrigin(req, res, next) {
    const { origin, host } = req.headers
    if (!origin) return next()
    const originHost = URL.canParse(origin) ? new URL(origin).host : null
    if (originHost === host) return next()
    res.status(403).json({ error: 'Cross-origin requests are not allowed' })
}

app.use(express.static(PUBLIC_DIR))
app.use('/api', rejectCrossOrigin)

// Parse errors from a broken multipart body are the client's fault; failures to write the file (disk full,
// folder missing) are system errors and stay 500.
function receiveFile(req, res, next) {
    upload.single('file')(req, res, (error) => {
        const isOurs = error instanceof ClientError || error instanceof multer.MulterError
        const isSystemError = typeof error?.errno === 'number' || typeof error?.syscall === 'string'
        next(error && !isOurs && !isSystemError ? new ClientError('Malformed upload') : error)
    })
}

app.post('/api/upload', receiveFile, async (req, res) => {
    if (!req.file) return res.status(400).json({ error: 'No file uploaded' })
    if (activeJobCount() >= MAX_ACTIVE_JOBS) {
        await unlink(req.file.path).catch(() => {})
        throw new ClientError('Too many files are being cleaned; try again in a moment', 429)
    }
    const job = createJob()
    queue = queue.then(() => runJob(job, req.file.path))
    res.status(202).json({ jobId: job.id })
})

app.get('/api/jobs/:id', (req, res) => {
    const job = jobs.get(req.params.id)
    if (!job) return res.status(404).json({ error: 'Unknown job' })
    res.json(job)
})

app.get('/api/jobs/:id/download', (req, res) => {
    const job = jobs.get(req.params.id)
    if (job?.expired) return res.status(410).json({ error: 'This cleaned file has expired; upload the file again' })
    if (!job || job.status !== 'done') return res.status(404).json({ error: 'No cleaned file for this job' })
    res.download(cleanedPath(job.id), 'cleaned.csv')
})

// Express identifies error handlers by their 4-argument signature, so the unused ones must stay.
app.use((error, _req, res, _next) => {
    if (error instanceof multer.MulterError) {
        const tooLarge = error.code === 'LIMIT_FILE_SIZE'
        const message = tooLarge ? `File is larger than ${MAX_UPLOAD_BYTES / 1024 / 1024} MB` : error.message
        return res.status(tooLarge ? 413 : 400).json({ error: message })
    }
    if (error instanceof ClientError) return res.status(error.status).json({ error: error.message })
    console.error(error)
    res.status(500).json({ error: 'Internal server error' })
})

app.listen(PORT, HOST, () => console.log(`App listening on http://${HOST}:${PORT}`))
