const POLL_INTERVAL_MS = 1500

const dropzone = document.getElementById('dropzone')
const input = document.getElementById('file-input')
const fileRow = document.getElementById('file')
const fileName = document.getElementById('file-name')
const fileSize = document.getElementById('file-size')
const uploadButton = document.getElementById('upload')
const statusText = document.getElementById('status')
const results = document.getElementById('results')
const appliedCount = document.getElementById('applied-count')
const appliedList = document.getElementById('applied-list')
const findingsBlock = document.getElementById('findings')
const findingsList = document.getElementById('findings-list')
const skippedBlock = document.getElementById('skipped')
const skippedList = document.getElementById('skipped-list')
const previewTable = document.getElementById('preview')
const downloadLink = document.getElementById('download')

let selectedFile = null

const formatSize = (bytes) =>
  bytes < 1024 ? `${bytes} B`
  : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
  : `${(bytes / 1024 / 1024).toFixed(1)} MB`

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function element(tag, text, className) {
  const node = document.createElement(tag)
  node.textContent = text
  if (className) node.className = className
  return node
}

function setStatus(message, kind = '') {
  statusText.textContent = message
  statusText.className = `status ${kind}`
}

function selectFile(file) {
  selectedFile = file
  fileName.textContent = file.name
  fileSize.textContent = formatSize(file.size)
  fileRow.classList.add('visible')
  uploadButton.disabled = false
  results.hidden = true
  setStatus('')
}

function renderSteps(job) {
  appliedCount.textContent = `${job.applied.length} steps applied`
  appliedList.replaceChildren(...job.applied.map((step) => {
    const item = element('li', step.reason)
    item.append(element('span', step.source, 'tag'))
    return item
  }))

  findingsBlock.hidden = job.findings.length === 0
  findingsList.replaceChildren(...job.findings.map((finding) => element('li', finding)))

  skippedBlock.hidden = job.skipped.length === 0
  skippedList.replaceChildren(...job.skipped.map((step) => {
    const item = element('li', step.reason ?? 'Unnamed step')
    item.append(element('span', step.error, 'step-error'))
    return item
  }))
}

function renderPreview(rows) {
  previewTable.replaceChildren()
  if (!rows?.length) return
  const columns = Object.keys(rows[0])
  const head = previewTable.createTHead().insertRow()
  columns.forEach((column) => head.append(element('th', column)))
  const body = previewTable.createTBody()
  rows.forEach((row) => {
    const tableRow = body.insertRow()
    columns.forEach((column) => tableRow.append(element('td', row[column] ?? '')))
  })
}

async function pollJob(jobId) {
  while (true) {
    const response = await fetch(`/api/jobs/${jobId}`)
    if (!response.ok) throw new Error(`Server responded ${response.status}`)
    const job = await response.json()
    if (job.status === 'error') throw new Error(job.error)
    if (job.status === 'done') return job
    setStatus(job.stage)
    await wait(POLL_INTERVAL_MS)
  }
}

input.addEventListener('change', () => input.files[0] && selectFile(input.files[0]))

dropzone.addEventListener('dragover', (event) => {
  event.preventDefault()
  dropzone.classList.add('dragging')
})
dropzone.addEventListener('dragleave', () => dropzone.classList.remove('dragging'))
dropzone.addEventListener('drop', (event) => {
  event.preventDefault()
  dropzone.classList.remove('dragging')
  if (event.dataTransfer.files[0]) selectFile(event.dataTransfer.files[0])
})

uploadButton.addEventListener('click', async () => {
  if (!selectedFile) return
  const body = new FormData()
  body.append('file', selectedFile)

  uploadButton.disabled = true
  results.hidden = true
  setStatus('Uploading…')
  try {
    const response = await fetch('/api/upload', { method: 'POST', body })
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error ?? `Server responded ${response.status}`)

    const job = await pollJob(payload.jobId)
    renderSteps(job)
    renderPreview(job.preview)
    downloadLink.href = `/api/jobs/${job.id}/download`
    results.hidden = false
    setStatus('Cleaning complete', 'success')
  } catch (error) {
    setStatus(error.message, 'error')
  }
  uploadButton.disabled = false
})
