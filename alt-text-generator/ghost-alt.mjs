#!/usr/bin/env node
// ghost-alt: view and edit image alt text in Ghost posts, including galleries.
// No dependencies. Needs Node 18 or newer.
//
// Run: node ghost-alt.mjs, then open http://localhost:4321
// The first visit asks for your blog address and Admin API key
// (Ghost Admin > Settings > Integrations > Add custom integration).
//
// They are saved in .env next to this script, readable only by your user account.
// After setup the key is never sent back to the browser page.
// Before every save, the post's previous content is written to ./ghost-alt-backups/.

import http from 'node:http';
import {execFile} from 'node:child_process';
import {mkdtemp, rm, writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {createHmac} from 'node:crypto';
import {chmodSync, existsSync, readFileSync, mkdirSync, writeFileSync} from 'node:fs';
import {dirname, join} from 'node:path';
import {fileURLToPath} from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));

// ---------- config ----------

const envFile = join(HERE, '.env');
if (existsSync(envFile)) {
    for (const line of readFileSync(envFile, 'utf8').split(/\r?\n/)) {
        const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
        if (m && process.env[m[1]] === undefined) {
            process.env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
        }
    }
}

const cleanUrl = url => String(url || '').trim().replace(/\/+$/, '').replace(/\/ghost(\/.*)?$/, '');
const isValid = c => /^https?:\/\/[^\s/]+\S*$/.test(c.url) && /^[a-f0-9]+:[a-f0-9]+$/i.test(c.key);

let config = {url: cleanUrl(process.env.GHOST_URL), key: (process.env.GHOST_ADMIN_KEY || '').trim()};
const PORT = Number(process.env.PORT || 4321);
const BACKUPS = join(HERE, 'ghost-alt-backups');

async function saveConfig(input) {
    const url = cleanUrl(input.url);
    const next = {url: url && !/^https?:\/\//.test(url) ? 'https://' + url : url, key: String(input.key || '').trim()};
    if (!isValid(next)) {
        throw new HttpError(400, 'Check both boxes. The Admin API key is two groups of letters and numbers with a colon between them. The Content API key will not work.');
    }
    await ghost('/posts/?limit=1&fields=id', {}, next); // only save details that work
    const lines = ['GHOST_URL=' + next.url, 'GHOST_ADMIN_KEY=' + next.key];
    if (process.env.PORT) {
        lines.push('PORT=' + PORT);
    }
    writeFileSync(envFile, lines.join('\n') + '\n', {mode: 0o600});
    chmodSync(envFile, 0o600);
    config = next;
}

// ---------- Ghost Admin API ----------

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}

function token(key) {
    const [id, secret] = key.split(':');
    const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const body = b64({alg: 'HS256', typ: 'JWT', kid: id}) + '.' + b64({iat: now, exp: now + 300, aud: '/admin/'});
    return body + '.' + createHmac('sha256', Buffer.from(secret, 'hex')).update(body).digest('base64url');
}

async function ghost(path, options = {}, {url, key} = config) {
    let res;
    try {
        res = await fetch(url + '/ghost/api/admin' + path, {
            ...options,
            redirect: 'manual',
            headers: {
                Authorization: 'Ghost ' + token(key),
                'Accept-Version': 'v6.0',
                'Content-Type': 'application/json'
            }
        });
    } catch (err) {
        throw new HttpError(502, 'Could not reach ' + url + ': ' + (err.cause?.message || err.message));
    }
    if (res.status >= 300 && res.status < 400) {
        throw new HttpError(502, 'Ghost redirected to ' + res.headers.get('location') + '. Use the exact address you use for Ghost Admin.');
    }
    const json = await res.json().catch(() => null);
    if (!res.ok) {
        const e = json?.errors?.[0];
        throw new HttpError(res.status, e ? [e.message, e.context].filter(Boolean).join(' ') : 'Ghost returned HTTP ' + res.status);
    }
    if (!json) {
        throw new HttpError(502, 'Ghost did not return JSON. Check the blog address.');
    }
    return json;
}

// ---------- reading and editing Lexical content ----------

function textOf(node) {
    if (typeof node.text === 'string') {
        return node.text;
    }
    return (node.children || []).map(textOf).join('');
}

// Groups of images in document order. `get` returns the live image object, so
// the same walk is used for reading and for writing.
function imageGroups(doc) {
    const groups = [];
    let unsupported = 0;
    let context = '';
    const walk = (node, path) => {
        if (!node) {
            return;
        }
        if (node.type === 'image' && node.src) {
            groups.push({kind: 'image', context, images: [{id: path, ref: node}]});
        } else if (node.type === 'gallery') {
            const images = (node.images || []).map((ref, i) => ({id: path + '#' + i, ref})).filter(i => i.ref?.src);
            if (images.length) {
                groups.push({kind: 'gallery', context, images});
            }
        } else if (node.type === 'html') {
            unsupported += (String(node.html || '').match(/<img\b/gi) || []).length;
        } else if (node.type === 'markdown') {
            unsupported += (String(node.markdown || '').match(/!\[[^\]]*\]\(|<img\b/gi) || []).length;
        } else if (Array.isArray(node.children)) {
            if (path.split('.').length === 2) {
                context = textOf(node).trim() || context;
            }
            node.children.forEach((child, i) => walk(child, path + '.' + i));
        }
    };
    walk(doc.root, 'root');
    return {groups, unsupported};
}

function summarise(post) {
    const out = {
        id: post.id,
        title: post.title,
        status: post.status,
        updated_at: post.updated_at,
        editor: config.url + '/ghost/#/editor/post/' + post.id,
        feature: post.feature_image ? {src: post.feature_image, alt: post.feature_image_alt || ''} : null,
        groups: [],
        unsupported: 0,
        legacy: !post.lexical
    };
    if (post.lexical) {
        const {groups, unsupported} = imageGroups(JSON.parse(post.lexical));
        out.unsupported = unsupported;
        out.groups = groups.map(g => ({
            kind: g.kind,
            context: g.context.slice(0, 140),
            images: g.images.map(({id, ref}) => ({id, src: ref.src, alt: ref.alt || '', name: ref.fileName || ''}))
        }));
    }
    return out;
}

const readPost = async id => (await ghost('/posts/' + id + '/?formats=lexical')).posts[0];

// One row of the post list. A post that cannot be read must not stop the others from loading.
function listRow(post) {
    const row = {id: post.id, title: post.title || '(Untitled)', date: (post.status !== 'draft' && post.published_at) || post.updated_at, emailOnly: post.status === 'sent', total: 0, missing: 0, problem: ''};
    if (!post.lexical) {
        row.problem = 'Older format, not checked';
        return row;
    }
    try {
        const {feature, groups} = summarise(post);
        const images = groups.flatMap(g => g.images).concat(feature || []);
        row.total = images.length;
        row.missing = images.filter(i => !i.alt.trim()).length;
    } catch (err) {
        console.error('Could not read "' + row.title + '" (' + post.id + '): ' + err.message);
        row.problem = 'Could not be read';
    }
    return row;
}

async function savePost(id, {updated_at, feature_alt, edits}) {
    const post = await readPost(id);
    if (post.updated_at !== updated_at) {
        throw new HttpError(409, 'This post changed in Ghost after you opened it here. Nothing was saved. Copy any new text you want to keep, then reload the post.');
    }

    const change = {updated_at};
    if (Array.isArray(edits) && edits.length) {
        const doc = JSON.parse(post.lexical);
        const byId = new Map(imageGroups(doc).groups.flatMap(g => g.images).map(i => [i.id, i.ref]));
        for (const edit of edits) {
            const ref = byId.get(edit.id);
            if (!ref || ref.src !== edit.src || typeof edit.alt !== 'string') {
                throw new HttpError(409, 'An image no longer matches the post in Ghost. Nothing was saved. Reload the post.');
            }
            ref.alt = edit.alt.trim();
        }
        change.lexical = JSON.stringify(doc);
    }
    if (typeof feature_alt === 'string') {
        change.feature_image_alt = feature_alt.trim() || null;
    }

    mkdirSync(BACKUPS, {recursive: true});
    writeFileSync(
        join(BACKUPS, id + '-' + new Date().toISOString().replace(/[:.]/g, '-') + '.json'),
        JSON.stringify({id, title: post.title, updated_at, feature_image_alt: post.feature_image_alt, lexical: post.lexical}, null, 2)
    );

    await ghost('/posts/' + id + '/?save_revision=true', {method: 'PUT', body: JSON.stringify({posts: [change]})});

    // Read the post again, so the page shows what Ghost stored and not what was sent.
    return summarise(await readPost(id));
}

// ---------- drafts from Apple's on-device model ----------

// macOS 27 and newer include the fm command. '--model system' keeps the image on this Mac.
const FM = process.env.FM_PATH || '/usr/bin/fm';
const EXT = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/webp': 'webp', 'image/gif': 'gif', 'image/avif': 'avif', 'image/heic': 'heic', 'image/tiff': 'tiff'};
const INSTRUCTIONS = 'You write alt text for images on a personal blog, for people who use screen readers. '
    + 'Reply with one plain sentence of at most 150 characters. Describe the main subject and the details that matter. '
    + 'Include short text that is clearly readable in the image. Describe only what is visible. '
    + 'Do not guess names, places, brands or feelings. Do not start with "image of" or "photo of". '
    + 'Reply with the alt text only, without quotation marks or comments.';

function run(file, args, timeout) {
    return new Promise((resolve) => {
        const child = execFile(file, args, {timeout, maxBuffer: 1e6}, (err, stdout, stderr) => resolve({err, stdout: stdout.trim(), stderr: stderr.trim()}));
        child.stdin?.end();
    });
}

function explainFm(text, err) {
    if (/not agreed|sudo fm license/i.test(text)) {
        return 'Apple needs you to accept its terms once. In Terminal, run: sudo fm license';
    }
    if (/appleIntelligenceNotEnabled/i.test(text)) {
        return 'Apple Intelligence is off. Turn it on in System Settings, then try again.';
    }
    if (/modelNotReady/i.test(text)) {
        return 'The Apple Intelligence model is not ready yet. It may still be downloading. Try again later.';
    }
    if (/deviceNotEligible/i.test(text)) {
        return 'This Mac does not support Apple Intelligence.';
    }
    if (/guardrail/i.test(text)) {
        return 'Apple\'s model declined this image. Write this one yourself.';
    }
    return err?.killed ? 'Apple\'s model took too long. Try again.' : 'Apple\'s model failed: ' + (text || err?.message || 'no answer').slice(0, 300);
}

function cleanDraft(text, max) {
    let out = text.replace(/\s+/g, ' ').trim()
        .replace(/^alt(ernative)? text:\s*/i, '')
        .replace(/^["\u201c](.*)["\u201d]$/, '$1')
        .replace(/^(the|this) (image|photo|picture) (shows|depicts|features) /i, '')
        .replace(/^(an?|the) (image|photo|picture|photograph) of /i, '');
    out = out.charAt(0).toUpperCase() + out.slice(1);
    return out.length > max ? out.slice(0, max + 1).replace(/\s+\S*$/, '').slice(0, max) : out;
}

async function draftAlt(postId, src) {
    if (!existsSync(FM)) {
        throw new HttpError(400, 'Drafts need macOS 27 or newer.');
    }
    // Only fetch images that belong to the post.
    const post = summarise(await readPost(postId));
    const isFeature = post.feature?.src === src;
    if (!isFeature && !post.groups.some(g => g.images.some(i => i.src === src))) {
        throw new HttpError(409, 'That image is no longer in the post. Reload the post.');
    }
    const license = await run(FM, ['license', '--status'], 15000);
    if (/not agreed/i.test(license.stdout + license.stderr)) {
        throw new HttpError(400, explainFm('not agreed'));
    }

    const res = await fetch(new URL(src, config.url), {signal: AbortSignal.timeout(60000)}).catch(() => null);
    if (!res?.ok) {
        throw new HttpError(502, 'Could not download the image.');
    }
    const ext = EXT[(res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase()];
    if (!ext) {
        throw new HttpError(400, 'Drafts do not support this image type. Write this one yourself.');
    }
    const bytes = Buffer.from(await res.arrayBuffer());

    const dir = await mkdtemp(join(tmpdir(), 'ghost-alt-'));
    try {
        let file = join(dir, 'image.' + ext);
        await writeFile(file, bytes);
        // Bigger images use more of the model's limited context, so shrink large ones first.
        if (bytes.length > 500000 && existsSync('/usr/bin/sips')) {
            const small = join(dir, 'small.' + ext);
            const shrunk = await run('/usr/bin/sips', ['-Z', '1024', file, '--out', small], 30000);
            if (!shrunk.err && existsSync(small)) {
                file = small;
            }
        }
        const {err, stdout, stderr} = await run(FM, [
            'respond', '--model', 'system', '--no-stream', '--greedy',
            '--instructions', INSTRUCTIONS, '--image', file, '--text', 'Write the alt text for this image.'
        ], 120000);
        if (err || !stdout || /sudo fm license|safety guardrails were triggered/i.test(stdout)) {
            throw new HttpError(502, explainFm([stderr, stdout].filter(Boolean).join(' '), err));
        }
        if (/^(i['\u2019]m sorry|sorry|i can(no|['\u2019])t|i am unable)/i.test(stdout)) {
            throw new HttpError(502, explainFm('guardrail'));
        }
        return cleanDraft(stdout, isFeature ? 191 : 1000);
    } finally {
        await rm(dir, {recursive: true, force: true});
    }
}

// ---------- local server ----------

const HOSTS = new Set(['localhost:' + PORT, '127.0.0.1:' + PORT]);

function checkOrigin(req) {
    if (!HOSTS.has((req.headers.origin || '').replace(/^http:\/\//, ''))) {
        throw new HttpError(403, 'Request came from another site.');
    }
}

async function readJson(req) {
    let body = '';
    for await (const chunk of req.setEncoding('utf8')) {
        body += chunk;
        if (body.length > 5e6) {
            throw new HttpError(413, 'Request is too large.');
        }
    }
    try {
        return JSON.parse(body);
    } catch {
        throw new HttpError(400, 'Request is not valid JSON.');
    }
}

async function route(req, res) {
    // Only this page may use the server: blocks other websites open in the browser.
    if (!HOSTS.has(req.headers.host)) {
        throw new HttpError(403, 'Open this tool at http://localhost:' + PORT);
    }
    const url = new URL(req.url, 'http://localhost');
    const send = data => {
        res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store'});
        res.end(JSON.stringify(data));
    };

    if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {
            'Content-Type': 'text/html; charset=utf-8',
            'Cache-Control': 'no-store',
            'Content-Security-Policy': "default-src 'none'; connect-src 'self'; img-src http: https: data:; style-src 'unsafe-inline'; script-src 'unsafe-inline'; frame-ancestors 'none'"
        });
        return res.end(PAGE);
    }
    if (req.method === 'GET' && url.pathname === '/api/config') {
        return send({ready: isValid(config), url: config.url, drafts: existsSync(FM)});
    }
    if (req.method === 'PUT' && url.pathname === '/api/config') {
        checkOrigin(req);
        await saveConfig(await readJson(req));
        return send({ready: true, url: config.url});
    }
    if (!isValid(config)) {
        throw new HttpError(400, 'Connect your blog first.');
    }
    if (req.method === 'GET' && url.pathname === '/api/posts') {
        const status = url.searchParams.get('status');
        if (!['draft', 'scheduled', 'published'].includes(status)) {
            throw new HttpError(400, 'Unknown status.');
        }
        const query = new URLSearchParams({
            filter: status === 'published' ? 'status:[published,sent]' : 'status:' + status,
            formats: 'lexical',
            order: 'id desc', // never changes, so saving a post cannot shift others between pages
            limit: '50',
            page: String(Math.max(1, Number(url.searchParams.get('page')) || 1))
        });
        const {posts, meta} = await ghost('/posts/?' + query);
        return send({
            next: meta.pagination.next,
            total: meta.pagination.total,
            posts: posts.map(listRow)
        });
    }
    const match = url.pathname.match(/^\/api\/posts\/([a-f0-9]{24})$/);
    if (match && req.method === 'GET') {
        return send(summarise(await readPost(match[1])));
    }
    const draft = url.pathname.match(/^\/api\/posts\/([a-f0-9]{24})\/draft$/);
    if (draft && req.method === 'POST') {
        checkOrigin(req);
        return send({alt: await draftAlt(draft[1], (await readJson(req)).src)});
    }
    if (match && req.method === 'PUT') {
        checkOrigin(req);
        return send(await savePost(match[1], await readJson(req)));
    }
    throw new HttpError(404, 'Not found.');
}

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ghost alt text</title>
<style>
:root { color-scheme: light dark; --bg: #fff; --side: #f6f6f5; --ink: #1c1c1a; --soft: #6a6a65; --line: #dededa; --accent: #1f6f54; --on: #fff; --warn: #a34700; }
@media (prefers-color-scheme: dark) { :root { --bg: #171817; --side: #1f201f; --ink: #ececea; --soft: #a2a29c; --line: #363735; --accent: #6cc7a4; --on: #10201a; --warn: #f0a35e; } }
* { box-sizing: border-box; }
body { margin: 0; height: 100vh; display: grid; grid-template-columns: 290px 1fr; background: var(--bg); color: var(--ink); font: 15px/1.5 system-ui, sans-serif; }
button, select, input, textarea { font: inherit; color: inherit; }
:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }
aside { background: var(--side); border-right: 1px solid var(--line); overflow: auto; padding: 14px; }
.tools { display: grid; gap: 8px; margin-bottom: 12px; }
.tools select, .tools input, textarea { width: 100%; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 7px 9px; }
.tools .check { display: flex; gap: 8px; align-items: center; margin: 2px 0 0; cursor: pointer; }
.tools .check input { width: auto; margin: 0; accent-color: var(--accent); }
#listNote { margin: 0; color: var(--soft); font-size: 13px; }
#listNote.bad { color: var(--warn); }
.post { display: block; width: 100%; text-align: left; background: none; border: 0; border-radius: 6px; padding: 8px 9px; cursor: pointer; }
.post:hover { background: var(--line); }
.post[aria-current=true] { background: var(--bg); box-shadow: inset 0 0 0 1px var(--line); font-weight: 600; }
.post small { display: block; font-weight: 400; color: var(--soft); }
small.missing, .missing small { color: var(--warn); }
main { overflow: auto; }
header { position: sticky; top: 0; z-index: 1; background: var(--bg); border-bottom: 1px solid var(--line); padding: 14px 24px; display: flex; flex-wrap: wrap; gap: 8px 16px; align-items: center; }
h1 { font-size: 19px; line-height: 1.3; margin: 0; flex: 1 1 260px; }
a { color: var(--accent); }
.save { background: var(--accent); color: var(--on); border: 0; border-radius: 6px; padding: 8px 16px; font-weight: 600; cursor: pointer; }
.save:disabled { opacity: .45; cursor: default; }
.plain { background: none; border: 1px solid var(--line); border-radius: 6px; padding: 7px 12px; cursor: pointer; }
#status { flex-basis: 100%; color: var(--soft); margin: 0; }
#status.bad { color: var(--warn); }
#body { padding: 8px 24px 60px; }
section { margin-top: 24px; }
h2 { font-size: 15px; margin: 0; }
.context { color: var(--soft); margin: 0 0 10px; }
.grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 18px; }
.zoom { display: block; width: 100%; padding: 0; border: 0; background: var(--side); border-radius: 6px; overflow: hidden; cursor: zoom-in; }
.zoom img { display: block; width: 100%; height: 190px; object-fit: contain; }
label { display: block; margin: 7px 0 4px; overflow-wrap: anywhere; }
label small { color: var(--soft); }
textarea { resize: vertical; min-height: 76px; display: block; }
#panel.missing textarea, .missing textarea { border-color: var(--warn); }
.empty { color: var(--soft); padding: 24px 0; }
dialog::backdrop { background: rgb(0 0 0 / .82); }
#viewer { border: 0; padding: 0; width: 100vw; height: 100dvh; max-width: none; max-height: none; background: var(--bg); color: var(--ink); overflow: hidden; }
#viewer[open] { display: grid; grid-template-columns: minmax(0, 1fr) 360px; grid-template-rows: minmax(0, 1fr); }
#stage { background: #111; min-width: 0; min-height: 0; display: grid; grid-template-rows: minmax(0, 1fr); }
#stage:focus { outline: none; }
#stage img { width: 100%; height: 100%; object-fit: contain; display: block; }
#panel { border-left: 1px solid var(--line); padding: 18px 20px; overflow: auto; display: flex; flex-direction: column; gap: 10px; }
#panel .bar { display: flex; gap: 8px; align-items: center; }
#panel .bar .grow { flex: 1; }
#panel p { margin: 0; color: var(--soft); overflow-wrap: anywhere; }
#panel label { margin: 6px 0 0; }
#panel textarea { min-height: 190px; }
#panel .hint { font-size: 13px; margin-top: auto; }
#panel #vStatus.bad { color: var(--warn); }
.count { display: block; font-size: 13px; color: var(--soft); font-variant-numeric: tabular-nums; }
.count.warn { color: var(--warn); }
.mini { background: none; border: 0; padding: 0; color: var(--accent); text-decoration: underline; cursor: pointer; font-size: 13px; }
.mini:disabled { opacity: .5; cursor: default; }
.under { display: flex; justify-content: space-between; gap: 10px; margin-top: 2px; }
.drafted small { color: var(--accent); }
.plain:disabled { opacity: .4; cursor: default; }
#setup { width: min(460px, 92vw); border: 1px solid var(--line); border-radius: 10px; padding: 24px; background: var(--bg); color: var(--ink); }
#setup h2 { font-size: 19px; }
#setup p { color: var(--soft); margin: 6px 0 14px; }
#setup input { width: 100%; background: var(--bg); border: 1px solid var(--line); border-radius: 6px; padding: 8px 10px; }
#setup .row { display: flex; gap: 8px; margin-top: 18px; }
#setup #setupError { color: var(--warn); margin: 12px 0 0; }
#connection { margin-top: 14px; }
@media (max-width: 760px) { #viewer[open] { grid-template-columns: 1fr; grid-template-rows: minmax(0, 1fr) auto; } #panel { border-left: 0; border-top: 1px solid var(--line); max-height: 60dvh; } #panel textarea { min-height: 84px; } #panel .hint { display: none; } body { display: block; height: auto; } aside { max-height: 38vh; border-right: 0; border-bottom: 1px solid var(--line); } main { overflow: visible; } }
</style>
</head>
<body>
<aside>
  <div class="tools">
    <select id="filter" aria-label="Post status">
      <option value="draft">Drafts</option>
      <option value="scheduled">Scheduled</option>
      <option value="published">Published</option>
    </select>
    <input id="search" type="search" placeholder="Filter by title" aria-label="Filter by title">
    <label class="check"><input id="onlyMissing" type="checkbox"> Missing alt text only</label>
    <p id="listNote" role="status"></p>
  </div>
  <nav id="list" aria-label="Posts"></nav>
  <button id="retry" class="plain" hidden>Try loading again</button>
  <button id="connection" class="plain">Change connection</button>
  <p id="noDrafts" class="context" hidden>AI drafts need macOS 27 or newer.</p>
</aside>
<main>
  <header>
    <h1 id="title">Choose a post</h1>
    <a id="open" target="_blank" rel="noreferrer" hidden>Open in Ghost</a>
    <button id="reload" class="plain" hidden>Reload</button>
    <button id="draftAll" class="plain" hidden></button>
    <button id="save" class="save" disabled hidden>Save</button>
    <p id="status" role="status"></p>
  </header>
  <div id="body"></div>
</main>
<dialog id="setup" aria-labelledby="setupTitle">
  <form id="setupForm" autocomplete="off">
    <h2 id="setupTitle">Connect your blog</h2>
    <p>In Ghost Admin, go to Settings, Integrations, Add custom integration. Copy the Admin API key.</p>
    <label for="blogUrl">Blog address</label>
    <input id="blogUrl" required placeholder="https://blog.example.com" spellcheck="false">
    <label for="blogKey">Admin API key</label>
    <input id="blogKey" type="password" required autocomplete="off" spellcheck="false">
    <p id="setupError" role="alert"></p>
    <div class="row"><button id="connect" class="save">Connect</button><button id="cancel" class="plain" type="button">Cancel</button></div>
  </form>
</dialog>
<dialog id="viewer" aria-label="Edit alt text full screen">
  <div id="stage" tabindex="-1"><img id="vImage" alt=""></div>
  <div id="panel">
    <div class="bar"><strong id="vPosition" class="grow"></strong><button id="vClose" class="plain" type="button">Close</button></div>
    <p id="vWhere"></p>
    <label for="vText">Alt text</label>
    <textarea id="vText" placeholder="Describe this image"></textarea>
    <span id="vCount" class="count"></span>
    <button id="vDraft" class="plain" type="button" hidden></button>
    <p id="vNote" hidden>This is an AI draft. Check it against the image before you save.</p>
    <div class="bar"><button id="vPrev" class="plain" type="button">Previous</button><button id="vNext" class="plain" type="button">Next</button><span class="grow"></span><button id="vSave" class="save" type="button">Save</button></div>
    <p id="vStatus"></p>
    <p class="hint">Enter goes to the next image and Shift+Enter goes back. Arrow keys also work when you are not typing. Closing keeps your text, but only Save sends it to Ghost.</p>
  </div>
</dialog>
<script>
const $ = id => document.getElementById(id);
let posts = [], loaded = false, lastLoad = 0, post = null, fields = [], saving = false, listRun = 0, openRun = 0;
let drafts = false, busy = null, batch = false;

function el(tag, props, ...kids) {
  const node = Object.assign(document.createElement(tag), props);
  node.append(...kids);
  return node;
}
async function api(path, options) {
  let res;
  try { res = await fetch('/api' + path, options); }
  catch { throw new Error('The ghost-alt program is not running. Start it again, then retry.'); }
  const data = await res.json();
  if (!res.ok) throw new Error(data.error);
  return data;
}
function status(text, bad) {
  for (const id of ['status', 'vStatus']) { $(id).textContent = text; $(id).className = bad ? 'bad' : ''; }
}
// Ghost limits feature image alt text to 191 characters. Other images have no limit.
const FEATURE_MAX = 191;
function countInto(node, field) {
  const n = field.input.value.length;
  node.textContent = field.feature ? n + ' / ' + FEATURE_MAX + ' characters' : n + (n === 1 ? ' character' : ' characters');
  node.className = 'count' + (field.feature && n >= FEATURE_MAX - 20 ? ' warn' : '');
}
const changed = () => fields.filter(f => f.input.value.trim() !== f.alt.trim());
const mayLeave = () => !saving && (!changed().length || confirm('Discard unsaved alt text?'));

// Loads every post. The first load fills the list as it goes; a refresh keeps
// the current list on screen and swaps in the new one when it is complete.
// Order: publish date, like the blog. Drafts have none, so they use the last edit.
async function loadList(refreshing) {
  const run = ++listRun, filter = $('filter').value, found = new Map();
  if (!refreshing) { posts = []; loaded = false; }
  $('retry').hidden = true;
  let page = 1, total = 0;
  try {
    while (page) {
      if (!refreshing) note(total ? 'Loading ' + found.size + ' of ' + total + ' posts...' : 'Loading posts...');
      const data = await api('/posts?status=' + filter + '&page=' + page);
      if (run !== listRun) return;
      for (const p of data.posts) found.set(p.id, p);
      page = data.next;
      total = data.total;
      if (!refreshing || !page) {
        posts = [...found.values()].sort((a, b) => Date.parse(b.date) - Date.parse(a.date));
        loaded = !page;
        drawList();
      }
    }
    lastLoad = Date.now();
  } catch (err) {
    if (run !== listRun) return;
    note((refreshing ? 'Could not refresh the list. ' : 'Loaded ' + found.size + (total ? ' of ' + total : '') + ' posts, then stopped. ') + err.message, true);
    $('retry').hidden = false;
  }
}
function note(text, bad) { $('listNote').textContent = text; $('listNote').className = bad ? 'bad' : ''; }
function drawList() {
  const find = $('search').value.trim().toLowerCase(), only = $('onlyMissing').checked;
  // The open post stays listed after you finish it, so the list does not jump.
  const shown = posts.filter(p => p.title.toLowerCase().includes(find) && (!only || p.missing || p.problem || p.id === post?.id));
  $('list').replaceChildren(...shown.map(p => {
    const text = p.problem || (!p.total ? 'No images' : p.missing ? p.missing + ' of ' + p.total + ' missing alt text' : 'All ' + p.total + ' have alt text');
    const button = el('button', {className: 'post', onclick: () => mayLeave() && openPost(p.id)}, p.title, el('small', {className: p.missing || p.problem ? 'missing' : '', textContent: (p.emailOnly ? 'Email only. ' : '') + text}));
    button.append(el('small', {textContent: ($('filter').value === 'draft' ? 'Edited ' : '') + new Date(p.date).toLocaleDateString(undefined, {year: 'numeric', month: 'short', day: 'numeric'})}));
    button.setAttribute('aria-current', String(post?.id === p.id));
    return button;
  }));
  if (!loaded) return;
  if (!shown.length) $('list').append(el('p', {className: 'empty', textContent: only && !find ? 'No posts are missing alt text.' : 'No posts found.'}));
  note(only || find ? shown.length + ' of ' + posts.length + ' posts' : posts.length + (posts.length === 1 ? ' post' : ' posts'));
}

async function openPost(id) {
  const run = ++openRun;
  status('Loading...');
  try {
    const data = await api('/posts/' + id);
    if (run !== openRun) return;
    show(data);
    status(summary());
    scrollTo(0, 0);
    document.querySelector('main').scrollTop = 0;
  } catch (err) { if (run === openRun) status(err.message, true); }
}
function summary() {
  const missing = fields.filter(f => !f.input.value.trim()).length;
  return !fields.length ? '' : missing ? missing + ' of ' + fields.length + ' images have no alt text.' : 'Every image has alt text.';
}
function show(data) {
  post = data;
  fields = [];
  $('title').textContent = post.title;
  $('open').href = post.editor;
  $('open').hidden = $('reload').hidden = $('save').hidden = false;
  const parts = [];
  if (post.feature) parts.push(section('Feature image', '', [{...post.feature, feature: true}]));
  let galleries = 0;
  for (const g of post.groups) {
    const name = g.kind === 'gallery' ? 'Gallery ' + (++galleries) + ' (' + g.images.length + (g.images.length === 1 ? ' image)' : ' images)') : 'Image';
    parts.push(section(name, g.context && 'After: ' + g.context, g.images));
  }
  if (post.legacy) parts.push(el('p', {className: 'empty', textContent: 'This post uses an older Ghost format. Open and save it in Ghost once, then reload it here.'}));
  else if (!parts.length) parts.push(el('p', {className: 'empty', textContent: 'No images in this post.'}));
  if (post.unsupported) parts.push(el('p', {className: 'empty', textContent: post.unsupported + ' more in HTML or Markdown cards. Edit those in Ghost.'}));
  $('body').replaceChildren(...parts);
  refresh();
  const row = posts.find(p => p.id === post.id);
  if (row) { row.title = post.title; row.total = fields.length; row.missing = fields.filter(f => !f.alt.trim()).length; row.problem = post.legacy ? 'Older format, not checked' : ''; }
  drawList();
}
function section(name, context, images) {
  const box = el('section', {}, el('h2', {textContent: name}));
  if (context) box.append(el('p', {className: 'context', textContent: context}));
  box.append(el('div', {className: 'grid'}, ...images.map(i => card(i, name))));
  return box;
}
function card(image, where) {
  const id = 'alt' + fields.length;
  const input = el('textarea', {id, value: image.alt, placeholder: 'Describe this image'});
  if (image.feature) input.maxLength = FEATURE_MAX;
  const count = el('span', {className: 'count'});
  const flag = el('small');
  const index = fields.length;
  const file = image.name || decodeURIComponent(image.src.split('/').pop().split('?')[0].replace(/%(?![0-9a-f]{2})/gi, '%25'));
  const zoom = el('button', {className: 'zoom', type: 'button', onclick: () => openViewer(index)}, el('img', {src: image.src, alt: '', loading: 'lazy'}));
  zoom.setAttribute('aria-label', 'Edit full screen: ' + file);
  const field = {...image, input, file, where, drafted: false};
  const draft = el('button', {className: 'mini', type: 'button', textContent: 'Draft', hidden: !drafts, onclick: () => draftOne(field)});
  draft.setAttribute('aria-label', 'Draft alt text: ' + file);
  const box = el('div', {}, zoom, el('label', {htmlFor: id}, file, ' ', flag), input, el('div', {className: 'under'}, count, draft));
  field.draw = () => {
    const filled = input.value.trim();
    box.className = !filled ? 'missing' : field.drafted ? 'drafted' : '';
    flag.textContent = field === busy ? 'drafting...' : !filled ? 'missing' : field.drafted ? 'AI draft, check it' : '';
    draft.disabled = !!busy || batch || saving;
    countInto(count, field);
  };
  input.oninput = () => { field.drafted = false; refresh(); status(summary()); };
  fields.push(field);
  return box;
}
function refresh() {
  fields.forEach(f => f.draw());
  const n = changed().length;
  const empty = fields.filter(f => !f.input.value.trim()).length;
  $('draftAll').hidden = !drafts || (!batch && !empty);
  $('draftAll').disabled = saving || (!batch && !!busy);
  $('draftAll').textContent = batch ? 'Stop drafting' : 'Draft missing (' + empty + ')';
  $('save').disabled = !n || saving || !!busy || batch;
  $('save').textContent = saving ? 'Saving...' : (post?.status === 'published' ? 'Update post' : 'Save') + (n ? ' (' + n + ')' : '');
  drawViewer();
}

// ---- drafts ----
async function requestDraft(field) {
  const before = field.input.value;
  busy = field;
  refresh();
  try {
    const {alt} = await api('/posts/' + post.id + '/draft', {method: 'POST', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({src: field.src})});
    // Leave the box alone if you typed in it, or opened another post, while the model was working.
    if (fields.includes(field) && field.input.value === before) { field.input.value = alt; field.drafted = true; }
  } finally {
    busy = null;
    refresh();
  }
}
async function draftOne(field) {
  if (busy || batch || saving) return;
  if (field.input.value.trim() && !confirm('Replace the text in this box with a new draft?')) return;
  status('Drafting...');
  try { await requestDraft(field); status(field.drafted ? 'Draft ready. Check it before you save.' : summary()); }
  catch (err) { status(err.message, true); }
}
async function draftMissing() {
  if (batch) { batch = false; status('Stopping after this image...'); return; }
  const mine = fields, todo = fields.filter(f => !f.input.value.trim()), failed = [];
  let done = 0;
  batch = true;
  for (const field of todo) {
    if (!batch || fields !== mine) break;
    if (field.input.value.trim()) continue;
    status('Drafting ' + (done + failed.length + 1) + ' of ' + todo.length + '...');
    try { await requestDraft(field); if (field.drafted) done++; }
    catch (err) {
      failed.push(err.message);
      if (failed.length === 1 && !done || /Terminal|System Settings|not ready|not running/.test(err.message)) break;
    }
  }
  batch = false;
  refresh();
  if (fields !== mine) return;
  status((done ? done + (done === 1 ? ' draft' : ' drafts') + ' ready. Check each one before you save.' : 'No drafts written.') + (failed.length ? ' ' + failed.length + ' failed: ' + failed[failed.length - 1] : ''), !!failed.length);
}

let at = 0;
function openViewer(index) {
  at = index;
  $('viewer').showModal();
  drawViewer();
  $('vText').focus();
}
function drawViewer() {
  const view = $('viewer');
  if (!view.open) return;
  const field = fields[at];
  if (!field) return view.close();
  if ($('vImage').getAttribute('src') !== field.src) $('vImage').src = field.src;
  $('vPosition').textContent = (at + 1) + ' of ' + fields.length;
  $('vWhere').textContent = field.where + ': ' + field.file;
  const text = $('vText');
  if (field.feature) text.maxLength = FEATURE_MAX; else text.removeAttribute('maxlength');
  if (text.value !== field.input.value) text.value = field.input.value;
  text.readOnly = saving;
  $('panel').className = field.input.value.trim() ? '' : 'missing';
  countInto($('vCount'), field);
  $('vDraft').hidden = !drafts;
  $('vDraft').disabled = !!busy || batch || saving;
  $('vDraft').textContent = field === busy ? 'Drafting...' : 'Draft with Apple Intelligence';
  $('vNote').hidden = !field.drafted;
  $('vPrev').disabled = at === 0;
  $('vNext').disabled = at === fields.length - 1;
  $('vSave').disabled = $('save').disabled;
  $('vSave').textContent = $('save').textContent;
}
function step(by) {
  if (!fields[at + by]) return;
  at += by;
  drawViewer();
  if (fields[at + by]) new Image().src = fields[at + by].src; // load the next one early
}

async function save() {
  const dirty = changed();
  if (!dirty.length || saving || busy || batch) return;
  saving = true;
  fields.forEach(f => f.input.readOnly = true);
  refresh();
  status('Saving...');
  try {
    const feature = dirty.find(f => f.feature);
    const body = {updated_at: post.updated_at, edits: dirty.filter(f => !f.feature).map(f => ({id: f.id, src: f.src, alt: f.input.value}))};
    if (feature) body.feature_alt = feature.input.value;
    const data = await api('/posts/' + post.id, {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify(body)});
    const top = document.querySelector('main').scrollTop;
    saving = false;
    show(data);
    document.querySelector('main').scrollTop = top;
    status('Saved to Ghost. ' + summary());
  } catch (err) {
    saving = false;
    fields.forEach(f => f.input.readOnly = false);
    refresh();
    status(err.message, true);
  }
}

$('save').onclick = save;
$('reload').onclick = () => mayLeave() && openPost(post.id);
$('filter').onchange = () => loadList();
$('onlyMissing').onchange = drawList;
$('retry').onclick = () => loadList();
$('search').oninput = drawList;
$('vClose').onclick = () => $('viewer').close();
$('vPrev').onclick = () => { step(-1); $('vText').focus(); };
$('vNext').onclick = () => { step(1); $('vText').focus(); };
$('vSave').onclick = save;
$('vDraft').onclick = () => draftOne(fields[at]);
$('draftAll').onclick = draftMissing;
$('vText').oninput = () => { fields[at].input.value = $('vText').value; fields[at].drafted = false; refresh(); status(summary()); };
$('viewer').onkeydown = e => {
  if (e.isComposing || e.altKey || e.ctrlKey || e.metaKey) return;
  if (e.target === $('vText')) {
    if (e.key === 'Enter') { e.preventDefault(); step(e.shiftKey ? -1 : 1); }
  } else if (e.key === 'ArrowLeft' || e.key === 'ArrowRight') {
    e.preventDefault();
    step(e.key === 'ArrowLeft' ? -1 : 1);
  }
};
$('stage').onclick = () => $('stage').focus(); // so the arrow keys move between images
$('viewer').onclose = () => fields[at]?.input.scrollIntoView({block: 'center'});
addEventListener('keydown', e => { if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === 's') { e.preventDefault(); save(); } });
addEventListener('beforeunload', e => { if (changed().length) e.preventDefault(); });
// Pick up edits made in Ghost when you come back to this tab.
addEventListener('focus', async () => {
  if (saving || !ready) return;
  if (loaded && Date.now() - lastLoad > 15000) loadList(true);
  if (!post || busy || batch || changed().length) return;
  const run = openRun;
  try {
    const data = await api('/posts/' + post.id);
    if (run === openRun && !saving && !busy && !batch && !changed().length && data.id === post.id && data.updated_at !== post.updated_at) { show(data); status('Updated from Ghost. ' + summary()); }
  } catch (err) { status(err.message, true); }
});

let ready = false;
function openSetup(url) {
  $('blogUrl').value = url || 'https://blog.agilebuckle.com';
  $('blogKey').value = '';
  $('setupError').textContent = '';
  $('cancel').hidden = !ready;
  $('setup').showModal();
  $('blogKey').focus();
}
$('setup').oncancel = e => { if (!ready) e.preventDefault(); };
$('cancel').onclick = () => $('setup').close();
$('connection').onclick = async () => { if (mayLeave()) openSetup((await api('/config')).url); };
$('setupForm').onsubmit = async e => {
  e.preventDefault();
  $('connect').disabled = true;
  $('setupError').textContent = '';
  try {
    await api('/config', {method: 'PUT', headers: {'Content-Type': 'application/json'}, body: JSON.stringify({url: $('blogUrl').value, key: $('blogKey').value})});
    $('blogKey').value = '';
    fields = [];
    location.reload();
  } catch (err) { $('setupError').textContent = err.message; }
  $('connect').disabled = false;
};
(async () => {
  try {
    const c = await api('/config');
    ready = c.ready;
    drafts = c.drafts;
    $('noDrafts').hidden = drafts;
    if (ready) loadList(); else openSetup(c.url);
  } catch (err) { status(err.message, true); }
})();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
    route(req, res).catch((err) => {
        if (!err.status) {
            console.error(err);
        }
        res.writeHead(err.status || 500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: err.message}));
    });
});
server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is in use. Add PORT=4322 (or another number) to .env.' : err.message);
    process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => console.log('Ghost alt text is running at http://localhost:' + PORT + '\nKeep this window open while you use it. Press Control+C to stop.'));
