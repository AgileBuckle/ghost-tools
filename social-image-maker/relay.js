// A small Cloudflare Worker that lets the social image maker open draft previews from another website.
// It only fetches public pages and files from the blogs listed here, and holds no keys.
const BLOGS = ['blog.agilebuckle.com'];
const SITES = ['https://agilebuckle.github.io'];   // websites the tool is hosted on

const allowed = url => ['https:', 'http:'].includes(url.protocol) && BLOGS.includes(url.host)
  && !decodeURIComponent(url.pathname).toLowerCase().replace(/\/+/g, '/').startsWith('/ghost');   // never the admin area

export default {
  async fetch(request) {
    const origin = request.headers.get('Origin');
    const headers = {'Vary': 'Origin', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'};
    const refuse = (status, why) => new Response(why, {status, headers});
    if (!SITES.includes(origin)) return refuse(403, 'This website may not use the relay.');
    headers['Access-Control-Allow-Origin'] = origin;
    if (request.method !== 'GET') return refuse(405, 'Only GET is allowed.');
    try {
      let url = new URL(new URL(request.url).searchParams.get('url'));
      for (let hops = 0; hops < 5; hops++) {
        if (!allowed(url)) return refuse(403, 'That address is not on an allowed blog.');
        const r = await fetch(url, {redirect: 'manual'});
        const next = r.status >= 300 && r.status < 400 && r.headers.get('Location');
        if (next) { url = new URL(next, url); continue; }      // checked again before it is followed
        headers['Content-Type'] = r.headers.get('Content-Type') || 'application/octet-stream';
        headers['Content-Security-Policy'] = 'sandbox';        // never run as a page of its own
        return new Response(r.body, {status: r.status, headers});
      }
      return refuse(502, 'Too many redirects.');
    } catch (e) { return refuse(e instanceof TypeError || e instanceof URIError ? 400 : 502, 'That address could not be fetched.'); }
  }
};
