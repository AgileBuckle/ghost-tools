// Serves ghost-admin-tools.html, and nothing else, to this computer only. Ghost accepts requests from pages on localhost.
import http from 'node:http';
import {readFile} from 'node:fs/promises';

const PORT = 4322;
const page = new URL('./ghost-admin-tools.html', import.meta.url);

http.createServer(async (req, res) => {
  if (!['/', '/ghost-admin-tools.html'].includes(req.url.split('?')[0])) return res.writeHead(404).end();
  try {
    const html = await readFile(page);
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Content-Security-Policy': "frame-ancestors 'none'"}).end(html);
  } catch (e) { res.writeHead(500).end(e.message); }
}).on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use by another program.` : e.message);
  process.exit(1);
}).listen(PORT, '127.0.0.1', () => console.log(`Ghost admin tools: http://localhost:${PORT}\nKeep this window open while you use the page. Press Control-C to stop.`));
