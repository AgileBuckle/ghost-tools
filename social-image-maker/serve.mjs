// Serves index.html to this computer only. Ghost lets pages on localhost read posts.
import http from 'node:http';
import {readFile} from 'node:fs/promises';

const PORT = 4323;
const page = new URL('./index.html', import.meta.url);

http.createServer(async (req, res) => {
  if (new URL(req.url, 'http://localhost').pathname !== '/') return res.writeHead(404).end();
  try {
    const html = await readFile(page);
    res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store'}).end(html);
  } catch (e) { res.writeHead(500).end(e.message); }
}).on('error', e => {
  console.error(e.code === 'EADDRINUSE' ? `Port ${PORT} is already in use.` : e.message);
  process.exit(1);
}).listen(PORT, '127.0.0.1', () => console.log(`Ghost social images: http://localhost:${PORT}\nPress Control-C to stop.`));
