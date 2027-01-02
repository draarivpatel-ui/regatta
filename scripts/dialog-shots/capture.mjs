import { mkdir } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createServer } from 'vite'
import { chromium } from 'playwright'

const out = process.argv[2]
if (!out) throw new Error('usage: node capture.mjs <output folder>')
await mkdir(out, { recursive: true })

const server = await createServer({
  configFile: fileURLToPath(new URL('./vite.config.ts', import.meta.url)),
  server: { host: '127.0.0.1' }
})
await server.listen()
const address = server.httpServer?.address()
const port = typeof address === 'object' && address ? address.port : null
if (!port) throw new Error('the dialog shot server did not start')

const ids = {
  crew: 'crew-modal',
  schedule: 'schedules-editor',
  task: 'tasks-editor',
  video: 'video-new-dialog'
}

const browser = await chromium.launch()
try {
  for (const [dialog, testId] of Object.entries(ids)) {
    for (const theme of ['light', 'dark']) {
      const page = await browser.newPage({ viewport: { width: 1440, height: 900 } })
      await page.emulateMedia({ reducedMotion: 'reduce' })
      await page.goto(`http://127.0.0.1:${port}/?dialog=${dialog}&theme=${theme}`, { waitUntil: 'networkidle' })
      await page.waitForSelector(`[data-testid="${testId}"]`, { timeout: 15000 })
      await page.waitForTimeout(100)
      await page.screenshot({ path: `${out}/${dialog}-${theme}.png` })
      await page.close()
    }
  }
} finally {
  await browser.close()
  await server.close()
}
