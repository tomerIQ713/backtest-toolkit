// Production server: `npm run build && npm start`. Serves dist/ plus the API, on localhost only.
import { readFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import path from 'node:path'
import { handleApi } from './api.ts'

const DIST = path.join(process.cwd(), 'dist')
const TYPES: Record<string, string> = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.svg': 'image/svg+xml', '.png': 'image/png' }
const port = Number(process.env.PORT ?? 8787)

createServer(async (req, res) => {
  if (req.url?.startsWith('/api/')) return handleApi(req, res)
  let file = path.join(DIST, path.normalize(decodeURIComponent(new URL(req.url ?? '/', 'http://localhost').pathname)))
  if (!file.startsWith(DIST + path.sep)) file = path.join(DIST, 'index.html')
  const body = await readFile(file).catch(() => ((file = path.join(DIST, 'index.html')), readFile(file)))
  res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] ?? 'application/octet-stream' }).end(body)
}).listen(port, '127.0.0.1', () => console.log(`Trading platform on http://localhost:${port}`))
