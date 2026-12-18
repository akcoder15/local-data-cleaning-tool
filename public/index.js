const dropzone = document.getElementById('dropzone')
const input = document.getElementById('file-input')
const fileRow = document.getElementById('file')
const fileName = document.getElementById('file-name')
const fileSize = document.getElementById('file-size')
const uploadButton = document.getElementById('upload')
const statusText = document.getElementById('status')

let selectedFile = null

const formatSize = (bytes) =>
  bytes < 1024 ? `${bytes} B`
  : bytes < 1024 * 1024 ? `${(bytes / 1024).toFixed(1)} KB`
  : `${(bytes / 1024 / 1024).toFixed(1)} MB`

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
  setStatus('')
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
  setStatus('Uploading…')
  try {
    const response = await fetch('/api/upload', { method: 'POST', body })
    const payload = await response.json()
    if (!response.ok) throw new Error(payload.error ?? `Server responded ${response.status}`)
    setStatus(`${payload.rows} rows processed`, 'success')
  } catch (error) {
    setStatus(error.message, 'error')
  }
  uploadButton.disabled = false
})
