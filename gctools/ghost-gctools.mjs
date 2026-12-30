#!/usr/bin/env node
// Ghost Admin Tools: a browser page for every command in TryGhost/gctools, in one file.
// No dependencies. Needs Node 18.17 or newer.
//
// Run: node ghost-gctools.mjs, then open http://localhost:4322
//
// Every tool shows a preview first. Nothing changes in Ghost until you press the second button.
// Before something is changed or deleted, its previous version is written to ./ghost-gctools-backups/.
//
// The tools are ported from https://github.com/TryGhost/gctools, which has this license:
//
//   Copyright (c) 2013-2026 Ghost Foundation
//
//   Permission is hereby granted, free of charge, to any person obtaining a copy of this software
//   and associated documentation files (the "Software"), to deal in the Software without
//   restriction, including without limitation the rights to use, copy, modify, merge, publish,
//   distribute, sublicense, and/or sell copies of the Software, and to permit persons to whom the
//   Software is furnished to do so, subject to the following conditions:
//
//   The above copyright notice and this permission notice shall be included in all copies or
//   substantial portions of the Software.
//
//   THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED, INCLUDING
//   BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR PURPOSE AND
//   NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE FOR ANY CLAIM,
//   DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR OTHERWISE, ARISING FROM,
//   OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER DEALINGS IN THE SOFTWARE.

import http from 'node:http';
import {execFile} from 'node:child_process';
import {createHmac, randomBytes, randomUUID} from 'node:crypto';
import {
    appendFileSync, chmodSync, closeSync, createReadStream, createWriteStream, existsSync, fstatSync, mkdirSync,
    mkdtempSync, openSync, readFileSync, readSync, readdirSync, rmSync, statSync, writeFileSync, writeSync
} from 'node:fs';
import {tmpdir} from 'node:os';
import {basename, dirname, extname, join} from 'node:path';
import {pipeline} from 'node:stream/promises';
import {fileURLToPath} from 'node:url';
import {deflateRawSync, inflateRawSync} from 'node:zlib';

const HERE = dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT || 4322);
const ENV_FILE = join(HERE, '.env');
const BACKUPS = join(HERE, 'ghost-gctools-backups');
const TMP = mkdtempSync(join(tmpdir(), 'ghost-gctools-'));
process.on('exit', () => rmSync(TMP, {recursive: true, force: true}));
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(signal, () => process.exit(0));
}

// ---------- small helpers ----------

class HttpError extends Error {
    constructor(status, message) {
        super(message);
        this.status = status;
    }
}
class Skip extends Error {}
const fail = (message) => {
    throw new HttpError(400, message);
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const MANY = {'post or page': 'posts and pages', match: 'matches'};
const plural = (n, word) => n + ' ' + (n === 1 ? word : MANY[word] || word + 's');
const lower = value => String(value ?? '').trim().toLowerCase();
const list = value => (Array.isArray(value) ? value : value ? [value] : []);
const lines = value => String(value || '').split(/\r?\n|,/).map(v => v.trim()).filter(Boolean);
const chunk = (items, size) => Array.from({length: Math.ceil(items.length / size)}, (_, i) => items.slice(i * size, (i + 1) * size));
const pick = (obj, keys) => Object.fromEntries(keys.filter(k => obj[k] !== undefined).map(k => [k, obj[k]]));
const sameJson = (a, b) => JSON.stringify(a) === JSON.stringify(b);
const short = (value, max = 90) => {
    const text = value === null || value === undefined || value === '' ? '(empty)' : String(value).replace(/\s+/g, ' ');
    return text.length > max ? text.slice(0, max) + '…' : text;
};
const stamp = () => new Date().toISOString().slice(0, 19).replace(/[:.]/g, '-');
const q = value => "'" + String(value).replace(/\\/g, '\\\\').replace(/'/g, "\\'") + "'"; // a value in a Ghost filter
const inList = values => '[' + values.map(q).join(',') + ']';
const iso = value => (value === null || value === undefined || value === '' ? null : new Date(value).toISOString());
const isId = value => /^[a-f0-9]{24}$/i.test(value);
const TRUE = value => lower(value) === 'true';

function whole(value, name, min = 0, max = Infinity) {
    const n = Number(value);
    if (value === '' || value === null || value === undefined || !Number.isInteger(n) || n < min || n > max) {
        fail(name + ' must be a whole number' + (max === Infinity ? ' of ' + min + ' or more.' : ' from ' + min + ' to ' + max + '.'));
    }
    return n;
}

function day(value, name) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(value) || Number.isNaN(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) {
        fail(name + ' must be a real date.');
    }
    return value;
}

// ---------- CSV ----------

function parseCSV(text) {
    const rows = [];
    let row = [];
    let cell = '';
    let quoted = false;
    const src = text.replace(/^\uFEFF/, '');
    const endCell = () => {
        row.push(cell.trim());
        cell = '';
    };
    const endRow = () => {
        endCell();
        if (row.length > 1 || row[0] !== '') {
            rows.push(row);
        }
        row = [];
    };
    for (let i = 0; i < src.length; i += 1) {
        const c = src[i];
        if (quoted) {
            if (c === '"' && src[i + 1] === '"') {
                cell += '"';
                i += 1;
            } else if (c === '"') {
                quoted = false;
            } else {
                cell += c;
            }
        } else if (c === '"' && cell.trim() === '') {
            cell = '';
            quoted = true;
        } else if (c === ',') {
            endCell();
        } else if (c === '\n') {
            endRow();
        } else if (c !== '\r' || src[i + 1] !== '\n') {
            cell += c === '\r' ? '' : c;
            if (c === '\r') {
                endRow();
            }
        }
    }
    if (quoted) {
        fail('The CSV file has a quotation mark that is never closed, so it cannot be read safely.');
    }
    if (cell || row.length) {
        endRow();
    }
    const head = rows.shift() || [];
    return rows.map(cells => Object.fromEntries(head.map((name, i) => [name, cells[i] ?? ''])));
}

function toCSV(rows, columns = Object.keys(rows[0] || {})) {
    const cell = (value) => {
        const text = value === null || value === undefined ? '' : value instanceof Date ? value.toISOString() : String(value);
        return /[",\r\n]/.test(text) ? '"' + text.replace(/"/g, '""') + '"' : text;
    };
    return [columns, ...rows.map(r => columns.map(c => r[c]))].map(r => r.map(cell).join(',')).join('\r\n') + '\r\n';
}

// ---------- ZIP ----------

const CRC = Array.from({length: 256}, (_, n) => {
    let c = n;
    for (let k = 0; k < 8; k += 1) {
        c = c & 1 ? 0xEDB88320 ^ (c >>> 1) : c >>> 1;
    }
    return c >>> 0;
});
function crc32(buffer) {
    let c = 0xFFFFFFFF;
    for (let i = 0; i < buffer.length; i += 1) {
        c = CRC[(c ^ buffer[i]) & 0xFF] ^ (c >>> 8);
    }
    return (c ^ 0xFFFFFFFF) >>> 0;
}

function readZip(path) {
    const fd = openSync(path, 'r');
    const size = fstatSync(fd).size;
    const read = (length, position) => {
        const buffer = Buffer.alloc(length);
        if (length && readSync(fd, buffer, 0, length, position) !== length) {
            fail('The zip file is cut short.');
        }
        return buffer;
    };
    const tailSize = Math.min(size, 65557);
    const tail = read(tailSize, size - tailSize);
    const at = tail.lastIndexOf(Buffer.from([0x50, 0x4B, 5, 6]));
    if (at < 0) {
        closeSync(fd);
        fail('That is not a zip file, or it is damaged.');
    }
    const count = tail.readUInt16LE(at + 10);
    const dirSize = tail.readUInt32LE(at + 12);
    const dirAt = tail.readUInt32LE(at + 16);
    if (count === 0xFFFF || dirAt === 0xFFFFFFFF) {
        closeSync(fd);
        fail('This zip uses the Zip64 format (over 4 GB or 65,535 files), which this tool cannot read. Unzip it and use "Create zips" on the folder.');
    }
    const dir = read(dirSize, dirAt);
    const entries = [];
    for (let i = 0, p = 0; i < count; i += 1) {
        if (dir.readUInt32LE(p) !== 0x02014B50) {
            fail('The zip file is damaged.');
        }
        const nameSize = dir.readUInt16LE(p + 28);
        const entry = {
            flags: dir.readUInt16LE(p + 8),
            method: dir.readUInt16LE(p + 10),
            crc: dir.readUInt32LE(p + 16),
            packed: dir.readUInt32LE(p + 20),
            size: dir.readUInt32LE(p + 24),
            offset: dir.readUInt32LE(p + 42),
            name: dir.subarray(p + 46, p + 46 + nameSize).toString('utf8').replace(/\\/g, '/')
        };
        p += 46 + nameSize + dir.readUInt16LE(p + 30) + dir.readUInt16LE(p + 32);
        if (entry.name.endsWith('/')) {
            continue;
        }
        if (entry.flags & 1) {
            fail('This zip is password protected.');
        }
        if (entry.name.startsWith('/') || entry.name.split('/').includes('..')) {
            fail('This zip has an unsafe file path in it: ' + entry.name);
        }
        entry.raw = () => {
            const head = read(30, entry.offset);
            return read(entry.packed, entry.offset + 30 + head.readUInt16LE(26) + head.readUInt16LE(28));
        };
        entry.data = () => {
            const out = entry.method === 0 ? entry.raw() : entry.method === 8 ? inflateRawSync(entry.raw(), {maxOutputLength: entry.size + 1}) : fail('Unsupported compression in the zip: ' + entry.name);
            if (crc32(out) !== entry.crc) {
                fail('A file in the zip is damaged: ' + entry.name);
            }
            return out;
        };
        entries.push(entry);
    }
    return {entries, close: () => closeSync(fd)};
}

// Each entry is {name, size} plus data() for its contents, or raw() to copy already compressed bytes.
function writeZip(path, entries) {
    if (entries.length >= 0xFFFF) {
        fail('That is too many files for one zip. Choose a smaller size for each zip.');
    }
    const fd = openSync(path, 'w', 0o600);
    const central = [];
    let offset = 0;
    const write = (buffer) => {
        for (let done = 0; done < buffer.length;) {
            done += writeSync(fd, buffer, done);
        }
        offset += buffer.length;
    };
    try {
        for (const entry of entries) {
            const name = Buffer.from(entry.name, 'utf8');
            let {method, crc, size} = entry;
            let body;
            if (entry.raw) {
                body = entry.raw();
            } else {
                const data = entry.data();
                const packed = deflateRawSync(data);
                [method, body] = packed.length < data.length ? [8, packed] : [0, data];
                [crc, size] = [crc32(data), data.length];
            }
            const head = Buffer.alloc(26);
            head.writeUInt16LE(20, 0);
            head.writeUInt16LE(0x0800, 2); // names are UTF-8
            head.writeUInt16LE(method, 4);
            head.writeUInt16LE(0, 6);
            head.writeUInt16LE(0x21, 8);
            head.writeUInt32LE(crc, 10);
            head.writeUInt32LE(body.length, 14);
            head.writeUInt32LE(size, 18);
            head.writeUInt16LE(name.length, 22);
            const extra = Buffer.alloc(14);
            extra.writeUInt32LE(offset, 10);
            central.push(Buffer.concat([Buffer.from([0x50, 0x4B, 1, 2, 20, 0]), head, extra, name]));
            write(Buffer.concat([Buffer.from([0x50, 0x4B, 3, 4]), head, name]));
            write(body);
            if (offset > 0xFFFFFFFF) {
                fail('One zip would be over 4 GB. Choose a smaller size for each zip.');
            }
        }
        const start = offset;
        central.forEach(write);
        const end = Buffer.alloc(22);
        end.writeUInt32LE(0x06054B50, 0);
        end.writeUInt16LE(central.length, 8);
        end.writeUInt16LE(central.length, 10);
        end.writeUInt32LE(offset - start, 12);
        end.writeUInt32LE(start, 16);
        write(end);
    } finally {
        closeSync(fd);
    }
}

// Files go into zips in order. A new zip starts when the next file does not fit.
function chunkFiles(files, max) {
    const chunks = [];
    let used = 0;
    for (const file of files) {
        if (!chunks.length || used + file.size > max) {
            chunks.push([]);
            used = 0;
        }
        chunks[chunks.length - 1].push(file);
        used += file.size;
    }
    return chunks;
}
const isHidden = path => path.split('/').some(part => part.startsWith('.'));

// ---------- file types ----------

const IMAGE_TYPES = {'image/jpeg': 'jpg', 'image/png': 'png', 'image/gif': 'gif', 'image/webp': 'webp', 'image/svg+xml': 'svg', 'image/x-icon': 'ico', 'image/vnd.microsoft.icon': 'ico'};
const MEDIA_TYPES = {
    'video/mp4': 'mp4', 'video/webm': 'webm', 'video/ogg': 'ogv', 'audio/mpeg': 'mp3', 'audio/ogg': 'ogg', 'audio/wav': 'wav', 'audio/vnd.wav': 'wav',
    'audio/wave': 'wav', 'audio/x-wav': 'wav', 'audio/mp4': 'm4a', 'audio/x-m4a': 'm4a'
};
const FILE_TYPES = {
    'application/pdf': 'pdf', 'application/json': 'json', 'application/ld+json': 'jsonld', 'application/vnd.oasis.opendocument.presentation': 'odp',
    'application/vnd.oasis.opendocument.spreadsheet': 'ods', 'application/vnd.oasis.opendocument.text': 'odt', 'application/vnd.ms-powerpoint': 'ppt',
    'application/vnd.openxmlformats-officedocument.presentationml.presentation': 'pptx', 'application/rtf': 'rtf', 'text/plain': 'txt',
    'application/vnd.ms-excel': 'xls', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': 'xlsx', 'application/xml': 'xml', 'application/atom+xml': 'xml'
};
const CONVERT = ['image/heic', 'image/heif', 'image/avif', 'image/tiff']; // Ghost does not take these as images
const folderFor = mime => (IMAGE_TYPES[mime] ? 'images' : MEDIA_TYPES[mime] ? 'media' : FILE_TYPES[mime] ? 'files' : null);

function sniff(b) {
    const ascii = (from, to) => b.subarray(from, to).toString('latin1');
    if (b[0] === 0xFF && b[1] === 0xD8 && b[2] === 0xFF) {
        return 'image/jpeg';
    }
    if (ascii(0, 8) === '\x89PNG\r\n\x1a\n') {
        return 'image/png';
    }
    if (/^GIF8[79]a/.test(ascii(0, 6))) {
        return 'image/gif';
    }
    if (ascii(0, 4) === 'RIFF') {
        return {WEBP: 'image/webp', WAVE: 'audio/wav'}[ascii(8, 12)] || null;
    }
    if (ascii(4, 8) === 'ftyp') {
        const brand = ascii(8, 12);
        return /^avi[fs]/.test(brand) ? 'image/avif' : /^(hei|hev|mif1|msf1)/.test(brand) ? 'image/heic' : /^M4A/.test(brand) ? 'audio/mp4' : 'video/mp4';
    }
    if (ascii(0, 4) === 'II*\0' || ascii(0, 4) === 'MM\0*') {
        return 'image/tiff';
    }
    if (ascii(0, 4) === '\x1aE\xdf\xa3') {
        return 'video/webm';
    }
    if (ascii(0, 5) === '%PDF-') {
        return 'application/pdf';
    }
    if (ascii(0, 3) === 'ID3' || (b[0] === 0xFF && (b[1] & 0xE6) === 0xE2)) {
        return 'audio/mpeg';
    }
    if (ascii(0, 4) === 'OggS') {
        return 'audio/ogg';
    }
    return /^\s*(<\?xml[^>]*>\s*)?(<!--[\s\S]*?-->\s*)*(<!DOCTYPE svg[^>]*>\s*)?<svg[\s>]/i.test(ascii(0, 2000)) ? 'image/svg+xml' : null;
}

// sips comes with macOS. Without it, these images are reported and left alone.
async function toJpeg(data, mime) {
    const sips = process.env.SIPS_PATH || '/usr/bin/sips';
    if (!existsSync(sips)) {
        throw new Error('Ghost does not accept ' + mime + ' images, and converting them needs a Mac');
    }
    const from = join(TMP, randomUUID() + '.' + mime.slice(6));
    const to = from + '.jpg';
    try {
        writeFileSync(from, data);
        await new Promise((resolve, reject) => {
            execFile(sips, ['-s', 'format', 'jpeg', from, '--out', to], {timeout: 60000}, err => (err ? reject(new Error('The ' + mime + ' image could not be converted')) : resolve()));
        });
        const out = readFileSync(to);
        if (sniff(out) !== 'image/jpeg') {
            throw new Error('The ' + mime + ' image could not be converted');
        }
        return out;
    } finally {
        rmSync(from, {force: true});
        rmSync(to, {force: true});
    }
}

// Follows redirects itself, because some sites only serve media if you send back the cookies they set.
async function download(url, maxBytes = Infinity) {
    const cookies = new Map();
    let current = url;
    for (let hop = 0; hop < 10; hop += 1) {
        let res;
        try {
            res = await fetch(current, {
                redirect: 'manual',
                signal: AbortSignal.timeout(60000),
                headers: {'User-Agent': 'Mozilla/5.0 (compatible; GCTools/1.0)', Accept: '*/*', ...(cookies.size && {Cookie: [...cookies.values()].join('; ')})}
            });
        } catch (err) {
            throw new Error('Could not download it: ' + (err.cause?.message || err.message));
        }
        for (const line of res.headers.getSetCookie()) {
            const pair = line.split(';')[0].trim();
            cookies.set(pair.split('=')[0], pair);
        }
        if (res.status >= 300 && res.status < 400 && res.headers.get('location')) {
            const next = new URL(res.headers.get('location'), current);
            if (!/^https?:$/.test(next.protocol)) {
                throw new Error('It redirects to an address that is not a web page');
            }
            if (next.host !== new URL(current).host) {
                cookies.clear();
            }
            current = next.href;
            continue;
        }
        if (!res.ok) {
            throw new Error('The other site answered with HTTP ' + res.status);
        }
        const parts = [];
        let size = 0;
        for await (const part of res.body) {
            size += part.length;
            if (size > maxBytes) {
                throw new Error('It is larger than the size limit');
            }
            parts.push(part);
        }
        let data = Buffer.concat(parts);
        let mime = sniff(data) || (res.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
        if (CONVERT.includes(mime)) {
            data = await toJpeg(data, mime);
            mime = 'image/jpeg';
        }
        if (!folderFor(mime)) {
            throw new Error('Unsupported file type: ' + (mime || 'unknown'));
        }
        return {data, mime, ext: {...IMAGE_TYPES, ...MEDIA_TYPES, ...FILE_TYPES}[mime]};
    }
    throw new Error('Too many redirects');
}

// ---------- connection ----------

const cleanUrl = url => String(url || '').trim().replace(/\/+$/, '').replace(/\/ghost(\/.*)?$/, '');
const validKey = key => /^[a-f0-9]+:(?:[a-f0-9]{2})+$/i.test(key);

let config = null; // {url, key, title, version, me}

function savedDetails() {
    const env = {};
    if (existsSync(ENV_FILE)) {
        for (const line of readFileSync(ENV_FILE, 'utf8').split(/\r?\n/)) {
            const m = line.match(/^\s*([A-Z_]+)\s*=\s*(.*?)\s*$/);
            if (m) {
                env[m[1]] = m[2].replace(/^(["'])(.*)\1$/, '$2');
            }
        }
    }
    return {url: cleanUrl(env.GHOST_URL), key: String(env.GHOST_ADMIN_KEY || '').trim()};
}

function token(key) {
    const [id, secret] = key.split(':');
    const b64 = obj => Buffer.from(JSON.stringify(obj)).toString('base64url');
    const now = Math.floor(Date.now() / 1000);
    const body = b64({alg: 'HS256', typ: 'JWT', kid: id}) + '.' + b64({iat: now, exp: now + 300, aud: '/admin/'});
    return body + '.' + createHmac('sha256', Buffer.from(secret, 'hex')).update(body).digest('base64url');
}

async function ghost(path, {method = 'GET', body, base = '/ghost/api/admin'} = {}, to = config) {
    const isForm = body instanceof FormData;
    for (let attempt = 1; ; attempt += 1) {
        let res;
        try {
            res = await fetch(to.url + base + path, {
                method,
                redirect: 'manual',
                signal: AbortSignal.timeout(120000),
                headers: {
                    ...(base === '/ghost/api/admin' && {Authorization: 'Ghost ' + token(to.key)}),
                    'Accept-Version': 'v6.0',
                    ...(body && !isForm && {'Content-Type': 'application/json'})
                },
                body: body && !isForm ? JSON.stringify(body) : body
            });
        } catch (err) {
            throw new HttpError(502, 'Could not reach ' + to.url + ': ' + (err.cause?.message || err.message));
        }
        if (res.status === 429 && attempt < 4) {
            await sleep(Math.min(Number(res.headers.get('retry-after')) || attempt * 2, 30) * 1000);
            continue;
        }
        if (res.status >= 300 && res.status < 400) {
            throw new HttpError(502, 'Ghost redirected to ' + res.headers.get('location') + '. Use the exact address you use for Ghost Admin.');
        }
        if (res.status === 204) {
            return {};
        }
        const json = await res.json().catch(() => null);
        if (!res.ok) {
            const e = json?.errors?.[0];
            const err = new HttpError(res.status, e ? [...new Set([e.message, e.context].filter(Boolean))].join(' ') : 'Ghost returned HTTP ' + res.status);
            err.fromGhost = true;
            throw err;
        }
        if (!json) {
            throw new HttpError(502, 'Ghost did not return JSON. Check the blog address.');
        }
        return json;
    }
}

async function connect(input) {
    const url = cleanUrl(input.url);
    const next = {url: url && !/^https?:\/\//.test(url) ? 'https://' + url : url, key: String(input.key || '').trim()};
    if (!/^https?:\/\/[^\s/]+\S*$/.test(next.url) || !validKey(next.key)) {
        fail('Check both boxes. The key is two groups of letters and numbers with a colon between them. The Content API key will not work.');
    }
    await ghost('/posts/?limit=1&fields=id', {}, next); // only accept details that work
    const {site} = await ghost('/site/', {}, next);
    // Only a staff access token belongs to a person. For an integration key Ghost answers 404 here.
    const me = await ghost('/users/me/?include=roles', {}, next).catch((err) => {
        if (err.fromGhost && [403, 404].includes(err.status)) {
            return null;
        }
        throw err;
    });
    const user = me?.users?.[0];
    config = {...next, title: site.title, version: site.version, me: user ? {id: user.id, name: user.name, role: user.roles?.[0]?.name} : null};
    if (input.remember) {
        writeFileSync(ENV_FILE, 'GHOST_URL=' + next.url + '\nGHOST_ADMIN_KEY=' + next.key + '\n', {mode: 0o600});
        chmodSync(ENV_FILE, 0o600);
    }
}

// Reads every page. `id asc` keeps the pages stable, and the Map drops anything seen twice.
async function browse(kind, params = {}, job) {
    const found = new Map();
    const {limit = 100, ...rest} = params;
    for (let page = 1; page;) {
        job?.check();
        const query = new URLSearchParams({limit, page, order: 'id asc'});
        for (const [k, v] of Object.entries(rest)) {
            if (v) {
                query.set(k, v);
            }
        }
        const json = await ghost('/' + kind + '/?' + query);
        json[kind].forEach(item => found.set(item.id, item));
        page = json.meta?.pagination?.next || 0;
        job?.status('Read ' + found.size + ' of ' + (json.meta?.pagination?.total ?? found.size) + ' ' + kind);
    }
    return [...found.values()];
}
const count = async (kind, filter) => (await ghost('/' + kind + '/?' + new URLSearchParams({limit: 1, ...(filter && {filter})}))).meta.pagination.total;

// ---------- reading and writing one thing ----------

const PLURAL = {posts: 'post', pages: 'page'};
const adminLink = (kind, id) => config.url + '/ghost/#/' + ({posts: 'editor/post/', pages: 'editor/page/', members: 'members/', tags: 'tags/'}[kind] || '') + id;
const READ = {posts: '?formats=mobiledoc,lexical,html', pages: '?formats=mobiledoc,lexical,html', users: '?include=roles,count.posts', labels: '?include=count.members', tags: '?include=count.posts', members: '?include=newsletters,tiers,labels'};
const readOne = async (kind, id) => (await ghost('/' + kind + '/' + encodeURIComponent(id) + '/' + (READ[kind] || '')))[kind][0];

const trim = {
    tags: v => v.map(t => pick(t, ['id', 'name', 'slug'])),
    authors: v => v.map(a => pick(a, ['id', 'name', 'slug', 'email'])),
    roles: v => v.map(r => pick(r, ['id', 'name'])),
    tiers: v => v.map(t => ({id: t.id, name: t.name, ...(t.expiry_at !== undefined && {expiry_at: iso(t.expiry_at)})})),
    newsletters: v => v.map(n => pick(n, ['id', 'name', 'slug']))
};
const forBackup = (item, keys = Object.keys(item)) => Object.fromEntries(keys.map(k => [k, Array.isArray(item[k]) && trim[k] ? trim[k](item[k]) : item[k] ?? null]));

// Reads the newest version, works out the change from that, saves a backup, then writes.
// `change` returns the fields to set, or nothing if there is nothing left to do.
async function edit(job, kind, id, change, {query = ''} = {}) {
    const fresh = await readOne(kind, id);
    const fields = await change(fresh);
    if (!fields) {
        throw new Skip('Nothing to change any more');
    }
    // Undo also needs the tiers that go with "Specific tiers", and the date that goes with a status.
    const keys = new Set([...Object.keys(fields), ...(fields.visibility && fresh.visibility === 'tiers' ? ['tiers'] : []), ...(fields.status ? ['published_at'] : [])]);
    job.record({op: 'edit', kind, id, title: fresh.title || fresh.name || fresh.email, before: forBackup(fresh, [...keys])});
    const body = {...fields, ...(fresh.updated_at && kind !== 'members' && {updated_at: fresh.updated_at})};
    const params = new URLSearchParams(query);
    if (fields.lexical) {
        params.set('save_revision', 'true');
    }
    const saved = (await ghost('/' + kind + '/' + id + '/?' + params, {method: 'PUT', body: {[kind]: [body]}}))[kind][0];
    job.record({op: 'edited', kind, id, updated_at: saved.updated_at});
    return saved;
}
async function create(job, kind, data, query = '') {
    const saved = (await ghost('/' + kind + '/' + query, {method: 'POST', body: {[kind]: [data]}}))[kind][0];
    job.record({op: 'created', kind, id: saved.id, title: saved.title || saved.name, updated_at: saved.updated_at});
    return saved;
}
async function destroy(job, kind, id, check) {
    const fresh = await readOne(kind, id);
    const reason = check?.(fresh);
    if (reason) {
        throw new Skip(reason);
    }
    job.record({op: 'delete', kind, id, title: fresh.title || fresh.name, before: forBackup(fresh)});
    await ghost('/' + kind + '/' + id + '/', {method: 'DELETE'});
    job.record({op: 'deleted', kind, id});
}

// The parts of a post that can be sent back to Ghost to make a copy of it.
const COPY = [
    'title', 'slug', 'feature_image', 'feature_image_alt', 'feature_image_caption', 'featured', 'status', 'visibility', 'published_at', 'custom_excerpt',
    'codeinjection_head', 'codeinjection_foot', 'custom_template', 'canonical_url', 'og_image', 'og_title', 'og_description', 'twitter_image', 'twitter_title',
    'twitter_description', 'meta_title', 'meta_description', 'email_subject', 'frontmatter'
];
// Ghost publishes a new post that is sent in as "sent", and refuses to schedule one in the past.
const safeStatus = post => (post.status === 'sent' || (post.status === 'scheduled' && !(Date.parse(post.published_at) > Date.now() + 120000)) ? 'draft' : post.status);
function copyOf(post, tags) {
    const body = post.lexical ? {lexical: post.lexical} : post.mobiledoc ? {mobiledoc: post.mobiledoc} : {};
    return {
        ...pick(post, COPY),
        ...(post.status && {status: safeStatus(post)}),
        ...body,
        tags: tags || (post.tags || []).map(t => ({id: t.id, name: t.name, slug: t.slug})),
        ...(post.authors?.length && {authors: post.authors.map(a => ({id: a.id}))}),
        ...(post.visibility === 'tiers' && {tiers: (post.tiers || []).map(t => ({id: t.id}))})
    };
}

async function upload(kind, name, data, mime, fields = {}) {
    const form = new FormData();
    form.append('file', new Blob([data], {type: mime}), name);
    for (const [k, v] of Object.entries(fields)) {
        form.append(k, v);
    }
    return (await ghost('/' + kind + '/upload/', {method: 'POST', body: form}))[kind][0].url;
}

// ---------- form fields shared by the tools ----------

const ANY = [['all', 'Any']];
const F = {
    type: (d = 'posts') => ({k: 'type', t: 'select', l: 'Look in', o: [['posts', 'Posts'], ['pages', 'Pages'], ['all', 'Posts and pages']], d}),
    status: {k: 'status', t: 'select', l: 'Only with status', o: [...ANY, ['draft', 'Draft'], ['published', 'Published'], ['scheduled', 'Scheduled'], ['sent', 'Email only (sent)']], d: 'all'},
    visibility: {k: 'visibility', t: 'select', l: 'Only with access', o: [...ANY, ['public', 'Public'], ['members', 'Members only'], ['paid', 'Paid members only'], ['tiers', 'Specific tiers']], d: 'all'},
    tag: {k: 'tag', t: 'picker', src: 'tags', multi: true, l: 'Only with any of these tags'},
    author: {k: 'author', t: 'picker', src: 'authors', multi: true, l: 'Only by any of these authors'},
    after: {k: 'after', t: 'date', l: 'Published on or after', h: 'Days are counted in UTC.'},
    before: {k: 'before', t: 'date', l: 'Published on or before'},
    custom: {k: 'custom', t: 'text', l: 'Custom Ghost filter', h: 'Optional. Replaces every filter above, for example featured:true', adv: true},
    label: {k: 'label', t: 'picker', src: 'labels', multi: true, l: 'Only members with any of these labels', h: 'Leave empty for all members.'},
    csv: (l, h) => ({k: 'csv', t: 'file', accept: '.csv', l, h, req: true}),
    json: {k: 'json', t: 'file', accept: '.json', l: 'Ghost export file (.json)', req: true},
    force: h => ({k: 'force', t: 'check', l: 'Skip the safety check', h, adv: true})
};
const FILTERS = [F.status, F.visibility, F.tag, F.author];
const DATES = [F.after, F.before];

function dateFilter(o) {
    return [
        o.after && "published_at:>='" + day(o.after, 'The first date') + "T00:00:00.000Z'",
        o.before && "published_at:<='" + day(o.before, 'The last date') + "T23:59:59.999Z'"
    ].filter(Boolean);
}
function postFilter(o, extra = []) {
    if (String(o.custom || '').trim()) {
        return ['(' + o.custom.trim() + ')', ...extra].join('+');
    }
    return [
        o.status && o.status !== 'all' && 'status:' + o.status,
        o.visibility && o.visibility !== 'all' && 'visibility:' + o.visibility,
        list(o.tag).length && 'tags:' + inList(o.tag),
        list(o.author).length && 'authors:' + inList(o.author),
        ...dateFilter(o),
        ...extra
    ].filter(Boolean).join('+');
}
const kindsOf = o => (o.type === 'all' ? ['posts', 'pages'] : [o.type === 'pages' ? 'pages' : 'posts']);

async function findPosts(job, kinds, filter, content = false) {
    const found = [];
    for (const kind of kinds) {
        const items = await browse(kind, {filter, ...(content ? {limit: 50, formats: 'mobiledoc,lexical,html'} : {include: 'tags,authors,tiers', fields: 'id,title,slug,url,status,visibility,custom_template,canonical_url,updated_at,published_at'})}, job);
        found.push(...items.map(p => ({...p, kind})));
    }
    return found;
}

const names = items => items.map(i => i.name || i.email || i.slug).join(', ') || '(none)';
function describe(before, fields) {
    return Object.entries(fields).filter(([k, v]) => !(k === 'tiers' && !v.length)).map(([k, v]) => {
        if (k === 'lexical' || k === 'mobiledoc') {
            return 'content changes';
        }
        if (Array.isArray(v)) {
            return k + ': ' + names(before[k] || []) + ' → ' + names(v.map(x => ({...(before[k] || []).find(y => y.id === x.id), ...x})));
        }
        return k + ': ' + short(before[k]) + ' → ' + short(v);
    }).join(' · ');
}

const UNREADABLE = 'Its content is damaged, so it cannot be read safely';

// Most tools: find posts, show what would change, then change each one.
async function postPlan(job, o, {kinds = kindsOf(o), filter = postFilter(o), content, change, detail = describe, query}) {
    const posts = await findPosts(job, kinds, filter, content);
    const plan = {items: [], skipped: [], found: posts.length, noun: kinds.length > 1 ? 'post or page' : PLURAL[kinds[0]]};
    for (const post of posts) {
        const title = post.title || '(Untitled)';
        try {
            const fields = await change(post);
            if (fields) {
                plan.items.push({
                    title, tag: kinds.length > 1 ? PLURAL[post.kind] : '', link: adminLink(post.kind, post.id), detail: detail(post, fields), post,
                    run: j => edit(j, post.kind, post.id, change, {query: typeof query === 'function' ? query(fields) : query})
                });
            }
        } catch (err) {
            if (!(err instanceof Skip) && !(err instanceof SyntaxError)) {
                throw err;
            }
            plan.skipped.push({title, reason: err instanceof Skip ? err.message : UNREADABLE});
        }
    }
    const same = posts.length - plan.items.length - plan.skipped.length;
    if (same) {
        plan.note = plural(same, plan.noun) + ' already right, so not listed.';
    }
    return plan;
}
function deletePlan(kind, items, detail = i => i.slug, check) {
    return {
        items: items.map(i => ({title: i.title || i.name, link: kind === 'posts' || kind === 'pages' ? adminLink(kind, i.id) : '', detail: detail(i), id: i.id, run: j => destroy(j, kind, i.id, check)})),
        found: items.length
    };
}
const postCount = t => (t.count?.posts === undefined ? 'number of posts unknown' : plural(t.count.posts, 'post or page'));
const need = (value, message) => (list(value).length ? value : fail(message));
async function byKey(kind, key, value, what) {
    const item = (await browse(kind)).find(i => i[key] === value);
    return item || fail('That ' + what + ' no longer exists in Ghost. Press "Reload lists" and choose again.');
}
const csvRows = (o, field = 'csv') => parseCSV(readFileSync(need(o[field], 'Choose a CSV file first.').path, 'utf8'));
function needColumns(rows, columns) {
    if (!rows.length) {
        fail('The CSV file has no rows under its header.');
    }
    const missing = columns.filter(c => !(c in rows[0]));
    if (missing.length) {
        fail('The CSV file needs a column called ' + missing.map(c => '"' + c + '"').join(' and ') + '. It has: ' + Object.keys(rows[0]).join(', '));
    }
    return rows;
}

// ---------- keep lists (delete-labels and keep-tags) ----------

const keepValues = (values) => {
    const seen = new Map();
    values.map(v => String(v ?? '').trim()).filter(Boolean).forEach(v => seen.has(lower(v)) || seen.set(lower(v), v));
    return seen;
};
const firstColumn = rows => (rows.length ? rows.map(r => r[Object.keys(rows[0])[0]]) : []);
function matchKeep(item, values, by) {
    const slug = by !== 'name' && values.has(lower(item.slug)) && {by: 'slug', key: lower(item.slug)};
    const name = by !== 'slug' && values.has(lower(item.name)) && {by: 'name', key: lower(item.name)};
    return [slug, name].filter(Boolean);
}
const isInternalTag = t => t.visibility === 'internal' || String(t.name).startsWith('#') || String(t.slug).startsWith('hash-');

// ---------- find and replace ----------

const TEXT_FIELDS = [
    ['lexical', 'Post content'], ['mobiledoc', 'Post content (older editor)'], ['html', 'HTML (search only)'], ['title', 'Title'], ['slug', 'Slug'], ['custom_excerpt', 'Excerpt'],
    ['meta_title', 'Meta title'], ['meta_description', 'Meta description'], ['twitter_title', 'X title'], ['twitter_description', 'X description'],
    ['og_title', 'Facebook title'], ['og_description', 'Facebook description'], ['feature_image', 'Feature image address'],
    ['codeinjection_head', 'Code injection: head'], ['codeinjection_foot', 'Code injection: foot']
];
const STRUCTURE = new Set(['type', 'version', 'tag', 'mode', 'style', 'direction', 'listType', 'format', 'cardWidth', 'layout', 'alignment', 'embedType', 'mimeType', 'segment', 'backgroundSize', 'size']);

// Applies fn to the text and settings inside a post, but not to the words that hold its structure together.
function mapStrings(value, fn, key = '') {
    if (typeof value === 'string') {
        return STRUCTURE.has(key) ? value : fn(value);
    }
    if (Array.isArray(value)) {
        return value.map(v => mapStrings(v, fn, key));
    }
    return value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v, fn, k)])) : value;
}
function mapMobiledoc(doc, fn) {
    const marker = m => m.map((part, i) => (i === 3 && typeof part === 'string' ? fn(part) : part));
    return {
        ...doc,
        ...(doc.cards && {cards: doc.cards.map(([name, payload, ...rest]) => [name, mapStrings(payload, fn), ...rest])}),
        ...(doc.atoms && {atoms: doc.atoms.map(([name, text, payload, ...rest]) => [name, typeof text === 'string' ? fn(text) : text, mapStrings(payload, fn), ...rest])}),
        ...(doc.markups && {markups: doc.markups.map(([tag, attrs, ...rest]) => [tag, ...(attrs ? [attrs.map((a, i) => (i % 2 ? fn(a) : a))] : []), ...rest])}),
        ...(doc.sections && {
            sections: doc.sections.map((s) => {
                if (s[0] === 1) {
                    return [s[0], s[1], s[2].map(marker), ...s.slice(3)];
                }
                if (s[0] === 3) {
                    return [s[0], s[1], s[2].map(item => item.map(marker)), ...s.slice(3)];
                }
                return s[0] === 2 ? [s[0], fn(s[1]), ...s.slice(2)] : s;
            })
        })
    };
}
function mapField(field, value, fn) {
    if (field === 'lexical') {
        return JSON.stringify(mapStrings(JSON.parse(value), fn));
    }
    return field === 'mobiledoc' ? JSON.stringify(mapMobiledoc(JSON.parse(value), fn)) : fn(value);
}

// ---------- media inside posts ----------

const lexicalNodes = (node, out = []) => {
    if (node) {
        out.push(node);
        (node.children || []).forEach(child => lexicalNodes(child, out));
    }
    return out;
};
const parsed = (text) => {
    try {
        return JSON.parse(text);
    } catch {
        return null;
    }
};
function firstImage(post) {
    const lexical = (parsed(post.lexical)?.root?.children || []).find(n => n.type === 'image' && n.src);
    const card = (parsed(post.mobiledoc)?.cards || []).find(c => c[0] === 'image' && c[1]?.src);
    return lexical?.src || card?.[1].src || (post.html || '').match(/<img[^>]+src="([^">]+)"/)?.[1]?.replace(/&amp;/g, '&') || null;
}
const PODCAST_HOSTS = /soundcloud|spotify|anchor|buzzsprout|simplecast|libsyn/;
function audioInHtml(html) {
    const m = html.match(/<audio[^>]+src="([^">]+)"/)
        || html.match(/<div[^>]*class="[^"]*audio[^"]*"[^>]*>[\s\S]*?src="([^">]+)"/i)
        || html.match(/<iframe[^>]+src="([^">]*(?:soundcloud|spotify|anchor|buzzsprout|simplecast|libsyn)[^">]*)"/i);
    return m ? m[1].replace(/&amp;/g, '&') : null;
}
function firstAudio(post) {
    for (const n of lexicalNodes(parsed(post.lexical)?.root)) {
        if (n.type === 'audio' && n.src) {
            return n.src;
        }
        if (n.type === 'embed' && PODCAST_HOSTS.test(n.url || '')) {
            return n.url;
        }
    }
    for (const [type, card] of parsed(post.mobiledoc)?.cards || []) {
        const found = type === 'audio' ? card?.src : type === 'embed' ? PODCAST_HOSTS.test(card?.url || '') && card.url : type === 'html' && card?.html && audioInHtml(card.html);
        if (found) {
            return found;
        }
    }
    return audioInHtml(post.html || '');
}

const MEDIA_NODES = ['image', 'audio', 'video', 'file'];
const SRC_FIELDS = ['src', 'thumbnailSrc', 'customThumbnailSrc'];
const POST_IMAGES = ['feature_image', 'og_image', 'twitter_image'];
const INLINE_BLOCKED = ['storage.ghost.io', 'images.unsplash.com', 'gravatar.com'];
const onDomain = (host, domains) => domains.some(d => host === d || host.endsWith('.' + d));
const URL_TOKEN = /https?:\/\/[^\s"'<>\\)]+/gi;
const tidyUrl = url => url.replace(/(,|&quot;.*)$/, '');

function externalMedia(post, domains) {
    const found = POST_IMAGES.map(f => post[f]);
    const fromCard = (type, card) => {
        if (MEDIA_NODES.includes(type)) {
            SRC_FIELDS.forEach(f => found.push(card?.[f]));
        } else if (type === 'gallery') {
            (card?.images || []).forEach(i => found.push(i.src));
        }
    };
    lexicalNodes(parsed(post.lexical)?.root).forEach(n => fromCard(n.type, n));
    (parsed(post.mobiledoc)?.cards || []).forEach(([type, card]) => fromCard(type, card));
    if (domains.length) {
        // For the domains someone names, also look in links, HTML cards and Markdown.
        const collect = (text) => {
            (text.match(URL_TOKEN) || []).forEach(u => found.push(tidyUrl(u)));
            return text;
        };
        ['lexical', 'mobiledoc'].forEach(f => parsed(post[f]) && mapField(f, post[f], collect));
    }
    const site = new URL(config.url);
    return [...new Set(found.filter(Boolean))].filter((url) => {
        let u;
        try {
            u = new URL(url);
        } catch {
            return false;
        }
        if (!/^https?:$/.test(u.protocol) || (url.match(/https?:\/\//g) || []).length > 1 || u.host === site.host || onDomain(u.hostname, INLINE_BLOCKED)) {
            return false;
        }
        return !domains.length || onDomain(u.hostname, domains);
    });
}
const swapUrls = urls => text => urls.get(text) || text.replace(URL_TOKEN, (token) => {
    const url = tidyUrl(token);
    return urls.has(url) ? urls.get(url) + token.slice(url.length) : token;
});

// ---------- the tools ----------

const TOOLS = [];
const tool = (group, id, name, desc, rest) => TOOLS.push({group, id, name, desc, fields: [], writes: true, ...rest});

// ----- Tags

const tagKey = t => (t.id ? t.id : lower(t.name));
const newTagRefs = async (input) => {
    const all = await browse('tags');
    return [...keepValues(list(input)).values()].map((name) => {
        const known = all.find(t => t.name === name) || all.find(t => lower(t.name) === lower(name));
        return known ? pick(known, ['id', 'name', 'slug']) : {name};
    });
};
const plainTags = tags => tags.map(t => pick(t, ['id', 'name', 'slug']));

tool('Tags', 'combine-tags', 'Combine tags', 'Move everything from one or more tags to a single tag, then optionally delete the old ones.', {
    fields: [
        {k: 'sources', t: 'picker', src: 'tags', multi: true, l: 'Tags to combine', req: true},
        {k: 'target', t: 'picker', src: 'tags', l: 'Keep this tag', req: true},
        F.type('all'),
        {k: 'primary', t: 'check', l: 'Make the kept tag the primary tag'},
        {k: 'remove', t: 'check', l: 'Delete the old tags afterwards', h: 'An old tag is deleted only when Ghost confirms that nothing uses it any more.', d: true}
    ],
    async plan(job, o) {
        need(o.sources, 'Choose at least one tag to combine.');
        need(o.target, 'Choose the tag to keep.');
        const sources = list(o.sources).filter(s => s !== o.target);
        need(sources, 'The tag to keep is the only one you chose. Pick at least one other tag.');
        const target = pick(await byKey('tags', 'slug', o.target, 'tag'), ['id', 'name', 'slug']);
        const plan = await postPlan(job, o, {
            filter: 'tags:' + inList(sources),
            change(post) {
                if (!post.tags.some(t => sources.includes(t.slug))) {
                    return null;
                }
                const at = post.tags.findIndex(t => sources.includes(t.slug));
                const had = post.tags.some(t => t.id === target.id);
                let tags = post.tags.flatMap((t, i) => (sources.includes(t.slug) ? (i === at && !had ? [target] : []) : [t]));
                if (o.primary) {
                    tags = [target, ...tags.filter(t => t.id !== target.id)];
                }
                return {tags: plainTags(tags)};
            }
        });
        if (o.remove) {
            plan.note = 'Then delete: ' + sources.join(', ') + '. A tag stays if anything still uses it.';
            plan.allowEmpty = 'Delete the unused tags';
            plan.after = async (j) => {
                for (const slug of sources) {
                    j.check();
                    const tag = (await browse('tags', {filter: 'slug:' + q(slug)}))[0];
                    if (!tag) {
                        continue;
                    }
                    const left = await count('posts', 'tags:' + inList([slug])) + await count('pages', 'tags:' + inList([slug]));
                    if (left) {
                        j.log('Kept the tag "' + tag.name + '": ' + plural(left, 'item') + ' still using it.', 'warn');
                    } else {
                        await destroy(j, 'tags', tag.id);
                        j.log('Deleted the tag "' + tag.name + '".');
                    }
                }
            };
        }
        return plan;
    }
});

tool('Tags', 'add-tags', 'Add tags', 'Add one or more tags to the posts and pages you choose.', {
    fields: [
        {k: 'add', t: 'picker', src: 'tags', key: 'name', multi: true, free: true, l: 'Tags to add', h: 'Pick a tag, or type a new name and press Enter.', req: true},
        F.type('all'), ...FILTERS, ...DATES, F.custom
    ],
    async plan(job, o) {
        const add = await newTagRefs(need(o.add, 'Choose at least one tag to add.'));
        return postPlan(job, o, {
            change(post) {
                const extra = add.filter(a => !post.tags.some(t => t.id === a.id || lower(t.name) === lower(a.name)));
                return extra.length ? {tags: [...plainTags(post.tags), ...extra]} : null;
            }
        });
    }
});

tool('Tags', 'remove-tags', 'Remove tags', 'Remove tags from the posts and pages you choose. The tags themselves are not deleted.', {
    fields: [
        {k: 'remove', t: 'picker', src: 'tags', multi: true, l: 'Tags to remove'},
        {k: 'every', t: 'check', l: 'Remove every tag instead'},
        F.type('all'), ...FILTERS, ...DATES, F.custom
    ],
    plan(job, o) {
        if (!o.every) {
            need(o.remove, 'Choose at least one tag to remove, or tick "Remove every tag instead".');
        }
        return postPlan(job, o, {
            change(post) {
                const tags = o.every ? [] : post.tags.filter(t => !o.remove.includes(t.slug));
                return tags.length === post.tags.length ? null : {tags: plainTags(tags)};
            }
        });
    }
});

tool('Tags', 'change-tags', 'Change tags from a CSV', 'Add and remove tags post by post, using a spreadsheet.', {
    fields: [
        F.csv('CSV file', 'Columns: url, delete_tags, add_tags. Separate several tag names with commas.'),
        {k: 'primary', t: 'check', l: 'Put the added tags first', h: 'The first tag in add_tags becomes the primary tag.'}
    ],
    async plan(job, o) {
        const rows = needColumns(csvRows(o), ['url', 'delete_tags', 'add_tags']);
        const wanted = new Map();
        const skipped = [];
        for (const row of rows) {
            let slug;
            try {
                slug = decodeURIComponent(new URL(row.url).pathname).split('/').filter(Boolean).pop();
            } catch {
                slug = null;
            }
            if (!slug || wanted.has(slug)) {
                skipped.push({title: row.url || '(empty)', reason: slug ? 'This post is in the CSV more than once; only its first row is used' : 'Not a full web address'});
                continue;
            }
            wanted.set(slug, {url: row.url, remove: lines(row.delete_tags).map(lower), add: await newTagRefs(lines(row.add_tags))});
        }
        const found = new Set();
        const plan = await postPlan(job, {type: 'posts'}, {
            filter: '',
            change(post) {
                const row = wanted.get(post.slug);
                if (!row) {
                    return null;
                }
                found.add(post.slug);
                const has = (tags, a) => tags.some(t => t.id === a.id || lower(t.name) === lower(a.name));
                const kept = post.tags.filter(t => !row.remove.includes(lower(t.name)));
                const tags = plainTags(o.primary ? [...row.add, ...kept.filter(t => !has(row.add, t))] : [...kept, ...row.add.filter(a => !has(kept, a))]);
                return sameJson(tags.map(tagKey), post.tags.map(tagKey)) ? null : {tags};
            }
        });
        wanted.forEach((row, slug) => found.has(slug) || skipped.push({title: row.url, reason: 'No post with this address'}));
        plan.note = '';
        plan.found = found.size;
        plan.skipped.push(...skipped);
        return plan;
    }
});

tool('Tags', 'delete-tags', 'Delete tags', 'Delete the tags you choose. Posts stay, but lose the tag.', {
    danger: true,
    fields: [{k: 'tags', t: 'picker', src: 'tags', multi: true, l: 'Tags to delete', req: true}],
    async plan(job, o) {
        need(o.tags, 'Choose at least one tag.');
        return deletePlan('tags', (await browse('tags', {include: 'count.posts'}, job)).filter(t => o.tags.includes(t.slug)), t => t.slug + ' · ' + postCount(t));
    }
});

tool('Tags', 'delete-empty-tags', 'Delete unused tags', 'Delete tags that are on few or no posts and pages.', {
    danger: true,
    fields: [{k: 'max', t: 'number', l: 'Delete tags used this many times or fewer', d: 0, min: 0, h: '0 means only tags that nothing uses.'}],
    async plan(job, o) {
        const max = whole(o.max, 'The number of posts');
        const tags = await browse('tags', {include: 'count.posts'}, job);
        const few = t => Number.isInteger(t.count?.posts) && t.count.posts <= max;
        return {...deletePlan('tags', tags.filter(few), t => t.slug + ' · ' + postCount(t), t => !few(t) && 'Now used by ' + postCount(t)), found: tags.length};
    }
});

tool('Tags', 'keep-tags', 'Keep only listed tags', 'Delete every tag that is not in your list. Internal tags are always kept.', {
    danger: true,
    fields: [
        F.csv('CSV of tags to keep', 'Uses the first column. The first row is treated as a header.'),
        {k: 'matchBy', t: 'select', l: 'The list has tag', o: [['slug', 'Slugs'], ['name', 'Names'], ['either', 'Slugs or names']], d: 'slug'},
        F.force('Continue even if the list is empty or matches no tags. That deletes every tag except internal ones.')
    ],
    async plan(job, o) {
        const values = keepValues(firstColumn(csvRows(o)));
        if (!values.size && !o.force) {
            fail('The list is empty, so every tag would be deleted. Check the file. Its first row is treated as a header.');
        }
        const tags = await browse('tags', {include: 'count.posts'}, job);
        const used = new Set();
        const rows = tags.map((tag) => {
            const matches = matchKeep(tag, values, o.matchBy);
            matches.forEach(m => used.add(m.key));
            const internal = isInternalTag(tag);
            return {tag, action: internal ? 'kept_internal' : matches.length ? 'kept' : 'delete', by: internal ? 'internal' : matches[0]?.by || '', value: matches[0] ? values.get(matches[0].key) : ''};
        });
        if (tags.length && !rows.some(r => r.action === 'kept') && !o.force) {
            fail('None of the ' + values.size + ' values in the list match a tag, so nothing was planned. Check the column, or match by name.');
        }
        const plan = deletePlan('tags', rows.filter(r => r.action === 'delete').map(r => r.tag), t => t.slug + ' · ' + postCount(t));
        const unmatched = [...values].filter(([key]) => !used.has(key)).map(([, value]) => value);
        plan.found = tags.length;
        plan.note = 'Keeping ' + plural(tags.length - plan.items.length, 'tag') + '.';
        plan.skipped = unmatched.map(v => ({title: v, reason: 'In your list, but not a tag in Ghost'}));
        const report = results => toCSV([
            ...rows.map(({tag, action, by, value}) => {
                const r = results?.get(tag.id);
                return {
                    action: action !== 'delete' ? action : !results ? 'would_delete' : {ok: 'deleted', fail: 'delete_failed'}[r?.status] || 'not_attempted',
                    id: tag.id, name: tag.name, slug: tag.slug, post_count: tag.count?.posts ?? '', matched_by: by, csv_value: value, error: r?.status === 'fail' ? r.message : ''
                };
            }),
            ...unmatched.map(v => ({action: 'not_in_ghost', csv_value: v}))
        ], ['action', 'id', 'name', 'slug', 'post_count', 'matched_by', 'csv_value', 'error']);
        job.file('keep-tags-preview.csv', report());
        plan.after = (j, results) => j.file('keep-tags-report.csv', report(results));
        return plan;
    }
});

tool('Tags', 'clean-slugs', 'Clean up slugs', 'Remove long ID codes from the end of post and tag slugs, such as my-post-5f3a…', {
    warn: 'This changes web addresses. Old links to these posts and tags stop working unless you add redirects in Ghost.',
    fields: [{k: 'what', t: 'select', l: 'Clean', o: [['all', 'Posts and tags'], ['posts', 'Posts'], ['tags', 'Tags']], d: 'all'}],
    async plan(job, o) {
        const clean = item => (/-[a-f0-9]{24,}$/i.test(item.slug || '') ? {slug: item.slug.replace(/-[a-f0-9]{24,}$/i, '')} : null);
        const items = [];
        for (const kind of o.what === 'all' ? ['posts', 'tags'] : [o.what]) {
            for (const item of await browse(kind, {fields: kind === 'posts' ? 'id,title,slug' : ''}, job)) {
                const fields = clean(item);
                if (fields) {
                    items.push({
                        title: item.title || item.name, tag: kind.slice(0, -1), link: adminLink(kind, kind === 'tags' ? item.slug : item.id), detail: item.slug + ' → ' + fields.slug,
                        run: async (j) => {
                            const saved = await edit(j, kind, item.id, clean);
                            return saved.slug === fields.slug ? null : {note: 'That slug was taken, so Ghost used ' + saved.slug};
                        }
                    });
                }
            }
        }
        return {items};
    }
});

// ----- Authors

const authorRef = a => pick(a, ['id', 'name', 'slug', 'email']);
const AUTHOR_FILTERS = [F.type('posts'), F.status, F.visibility, F.tag];

tool('Authors', 'change-author', 'Replace an author', 'Swap one author for another on every post they wrote.', {
    fields: [
        {k: 'from', t: 'picker', src: 'authors', l: 'Replace this author', req: true},
        {k: 'to', t: 'picker', src: 'authors', l: 'With this author', req: true}, ...AUTHOR_FILTERS
    ],
    async plan(job, o) {
        need(o.from, 'Choose the author to replace.');
        need(o.to, 'Choose the new author.');
        if (o.from === o.to) {
            fail('Choose two different authors.');
        }
        const to = authorRef(await byKey('users', 'slug', o.to, 'author'));
        return postPlan(job, o, {
            filter: postFilter({...o, author: [o.from]}),
            change(post) {
                if (!post.authors.some(a => a.slug === o.from)) {
                    return null;
                }
                const had = post.authors.some(a => a.id === to.id);
                return {authors: post.authors.flatMap(a => (a.slug === o.from ? (had ? [] : [to]) : [authorRef(a)]))};
            }
        });
    }
});

tool('Authors', 'add-author', 'Add an author', 'Add a co-author to the posts you choose.', {
    fields: [
        {k: 'add', t: 'picker', src: 'authors', l: 'Author to add', req: true},
        {k: 'primary', t: 'check', l: 'Make them the primary author'}, ...AUTHOR_FILTERS, F.author
    ],
    async plan(job, o) {
        const add = authorRef(await byKey('users', 'slug', need(o.add, 'Choose an author to add.'), 'author'));
        return postPlan(job, o, {
            change(post) {
                const others = post.authors.filter(a => a.id !== add.id).map(authorRef);
                const has = others.length !== post.authors.length;
                if (has && (!o.primary || post.authors[0].id === add.id)) {
                    return null;
                }
                return {authors: o.primary ? [add, ...others] : [...others, add]};
            }
        });
    }
});

tool('Authors', 'remove-author', 'Remove an author', 'Take an author off every post that has at least one other author.', {
    extra: true,
    fields: [{k: 'remove', t: 'picker', src: 'authors', l: 'Author to remove', req: true}, ...AUTHOR_FILTERS],
    plan(job, o) {
        need(o.remove, 'Choose an author to remove.');
        return postPlan(job, o, {
            filter: postFilter({...o, author: [o.remove]}),
            change(post) {
                const authors = post.authors.filter(a => a.slug !== o.remove).map(authorRef);
                if (!authors.length) {
                    throw new Skip('They are the only author');
                }
                return authors.length === post.authors.length ? null : {authors};
            }
        });
    }
});

// ----- Posts and pages

tool('Posts and pages', 'change-status', 'Change status', 'Publish drafts, or turn published posts back into drafts.', {
    warn: 'Publishing makes posts public straight away. It does not send them as emails.',
    fields: [{k: 'to', t: 'select', l: 'Change to', o: [['draft', 'Draft'], ['published', 'Published']], d: 'draft'}, F.type('posts'), ...FILTERS],
    plan: (job, o) => postPlan(job, o, {
        change(post) {
            if (post.status === 'sent') {
                throw new Skip('Already sent as an email, so its status cannot change');
            }
            if (post.status === o.to) {
                return null;
            }
            // Ghost would keep a scheduled date, which would leave a published post dated in the future.
            const early = o.to === 'published' && Date.parse(post.published_at) > Date.now();
            return {status: o.to, ...(early && {published_at: new Date().toISOString()})};
        }
    })
});

for (const kind of ['posts', 'pages']) {
    tool('Posts and pages', 'change-visibility-' + kind, 'Change access to ' + kind, 'Choose who can read the ' + kind + ' you pick.', {
        fields: [{k: 'to', t: 'select', l: 'Who can read them', o: [['public', 'Public'], ['members', 'Members only'], ['paid', 'Paid members only']], d: 'members'}, ...(kind === 'posts' ? [F.status] : []), F.visibility, F.tag, F.author],
        plan: (job, o) => postPlan(job, {...o, type: kind}, {change: post => (post.visibility === o.to ? null : {visibility: o.to})})
    });
}

tool('Posts and pages', 'post-tiers', 'Add a tier to posts', 'Give members of one more tier access to posts that are limited to certain tiers.', {
    fields: [
        {k: 'add', t: 'picker', src: 'tiers', l: 'Tier to add', req: true},
        {k: 'which', t: 'select', l: 'Posts to change', o: [['tiers', 'Limited to specific tiers'], ['paid', 'Paid members only'], ['both', 'Both']], d: 'tiers', h: 'A "Paid members only" post is open to every paid tier. Changing it limits it to the tier you add.'},
        {k: 'has', t: 'picker', src: 'tiers', l: 'Only posts that already include this tier'}
    ],
    async plan(job, o) {
        const add = pick(await byKey('tiers', 'id', need(o.add, 'Choose the tier to add.'), 'tier'), ['id', 'name']);
        return postPlan(job, {type: 'posts'}, {
            filter: 'visibility:' + (o.which === 'both' ? '[paid,tiers]' : o.which),
            change(post) {
                const tiers = post.visibility === 'tiers' ? (post.tiers || []).map(t => pick(t, ['id', 'name'])) : [];
                if ((o.has && !tiers.some(t => t.id === o.has)) || tiers.some(t => t.id === add.id)) {
                    return null;
                }
                return {visibility: 'tiers', tiers: [...tiers, add]};
            },
            detail: (post, f) => (post.visibility === 'paid' ? 'every paid tier' : names(post.tiers || [])) + ' → ' + names(f.tiers)
        });
    }
});

tool('Posts and pages', 'add-preview', 'Add public previews', 'Insert a public preview divider, so visitors can read the start of a restricted post.', {
    fields: [
        {k: 'position', t: 'text', l: 'Where to put it', d: '2', req: true, h: 'A number puts it after that many blocks. A percentage, such as 50%, puts it that far into the post.'},
        {k: 'overwrite', t: 'check', l: 'Move the divider if a post already has one'}, ...FILTERS,
        {k: 'mark', t: 'check', l: 'Add an internal tag with today\'s date to changed posts', d: true}
    ],
    plan(job, o) {
        const m = String(o.position).trim().match(/^(\d+(?:\.\d+)?)(%?)$/) || fail('The position must be a number such as 2, or a percentage such as 50%.');
        const n = Number(m[1]);
        if (m[2] ? n > 100 : !Number.isInteger(n)) {
            fail(m[2] ? 'The percentage must be 100 or less.' : 'The position must be a whole number.');
        }
        const now = new Date();
        const two = v => String(v).padStart(2, '0');
        const mark = '#preview-added-' + [now.getFullYear(), two(now.getMonth() + 1), two(now.getDate()), two(now.getHours()), two(now.getMinutes())].join('-');
        return postPlan(job, {...o, type: 'posts'}, {
            content: true,
            change(post) {
                if (!post.lexical) {
                    throw new Skip('Uses the older editor. Open and save it in Ghost once first');
                }
                const doc = JSON.parse(post.lexical);
                const blocks = doc.root.children.filter(c => c.type !== 'paywall');
                if (blocks.length !== doc.root.children.length && !o.overwrite) {
                    throw new Skip('Already has a preview divider');
                }
                blocks.splice(m[2] ? Math.floor(blocks.length * n / 100) + 1 : n, 0, {type: 'paywall', version: 1});
                doc.root.children = blocks;
                return {lexical: JSON.stringify(doc), ...(o.mark && {tags: [...plainTags(post.tags), {name: mark}]})};
            },
            detail(post, f) {
                const blocks = JSON.parse(f.lexical).root.children;
                return 'Divider after block ' + blocks.findIndex(c => c.type === 'paywall') + ' of ' + (blocks.length - 1);
            }
        });
    }
});

tool('Posts and pages', 'find-replace', 'Find and replace', 'Find text across your posts, and replace it if you want.', {
    fields: [
        {k: 'find', t: 'text', l: 'Find', req: true, raw: true},
        {k: 'mode', t: 'select', l: 'Then', o: [['find', 'Only show where it appears'], ['replace', 'Replace it']], d: 'find'},
        {k: 'replace', t: 'text', l: 'Replace with', h: 'Leave empty to delete the text.', raw: true, show: {mode: 'replace'}},
        {k: 'where', t: 'checks', l: 'Parts to search', o: TEXT_FIELDS, d: ['lexical', 'mobiledoc'], h: 'Text with a link or formatting in the middle of it is stored in pieces, so it may not be found.'},
        {k: 'matchCase', t: 'check', l: 'Match upper and lower case'},
        {k: 'regex', t: 'check', l: 'Use a regular expression', h: 'In the replacement, $1 stands for the first group.'},
        F.type('posts'), ...FILTERS
    ],
    async plan(job, o) {
        need(o.find, 'Type the text to find.');
        const where = need(o.where, 'Choose at least one place to look.');
        let regex;
        try {
            regex = new RegExp(o.regex ? o.find : o.find.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), o.matchCase ? 'gm' : 'gmi');
        } catch (err) {
            fail('That regular expression is not valid: ' + err.message);
        }
        if (new RegExp(regex.source, regex.flags).test('')) {
            fail('That expression also matches empty text, so it would match everywhere.');
        }
        const value = o.regex ? String(o.replace ?? '') : () => String(o.replace ?? '');
        const hits = (post) => {
            const out = {};
            for (const field of where) {
                if (post[field]) {
                    let n = 0;
                    mapField(field, post[field], (text) => {
                        n += (text.match(regex) || []).length;
                        return text;
                    });
                    if (n) {
                        out[field] = n;
                    }
                }
            }
            return out;
        };
        const label = Object.fromEntries(TEXT_FIELDS);
        const detail = post => Object.entries(hits(post)).map(([f, n]) => label[f] + ': ' + plural(n, 'match')).join(' · ');
        if (o.mode !== 'replace') {
            const posts = await findPosts(job, kindsOf(o), postFilter(o), true);
            const skipped = [];
            const found = posts.filter((p) => {
                try {
                    return Object.keys(hits(p)).length;
                } catch (err) {
                    skipped.push({title: p.title || '(Untitled)', reason: UNREADABLE});
                    return false;
                }
            });
            return {items: [], skipped, found: posts.length, done: true, tables: [{title: plural(found.length, 'post or page') + ' with a match', columns: ['Title', 'Where'], rows: found.map(p => [{text: p.title || '(Untitled)', link: adminLink(p.kind, p.id)}, detail(p)])}]};
        }
        return postPlan(job, o, {
            content: true,
            change(post) {
                const found = Object.keys(hits(post));
                const fields = Object.fromEntries(found.filter(f => f !== 'html').map(f => [f, mapField(f, post[f], text => text.replace(regex, value))]).filter(([f, v]) => v !== post[f] && !sameJson(parsed(v) ?? v, parsed(post[f]) ?? post[f])));
                if (found.length && !Object.keys(fields).length && found.includes('html')) {
                    throw new Skip('Only the HTML matches. Ghost builds that from the post content, so it cannot be changed directly');
                }
                return Object.keys(fields).length ? fields : null;
            },
            detail
        });
    }
});

tool('Posts and pages', 'set-template', 'Set the template', 'Use a custom theme template for the posts you choose.', {
    fields: [{k: 'template', t: 'text', l: 'Template', req: true, h: 'The file name in your theme without .hbs, such as custom-wide. Type "default" to go back to the normal template.'}, F.type('posts'), ...FILTERS],
    plan(job, o) {
        const name = need(String(o.template || '').trim().replace(/\.hbs$/, ''), 'Type a template name.');
        const to = name === 'default' ? null : name;
        return postPlan(job, o, {change: post => ((post.custom_template || null) === to ? null : {custom_template: to})});
    }
});

tool('Posts and pages', 'set-featured-images', 'Fill in feature images', 'Give posts without a feature image the first image from their content.', {
    fields: [F.type('posts'), ...FILTERS],
    plan: (job, o) => postPlan(job, o, {
        content: true, filter: postFilter(o, ['feature_image:null']),
        change(post) {
            const image = !post.feature_image && firstImage(post);
            if (!image) {
                throw new Skip('No image in the content');
            }
            return {feature_image: image};
        }
    })
});

tool('Posts and pages', 'set-podcast', 'Set podcast audio', 'For posts tagged "podcast", copy the address of the first audio into the Facebook description, where podcast themes and feeds look for it.', {
    fields: [{k: 'tag', t: 'picker', src: 'tags', multi: true, l: 'Posts with this tag', d: ['podcast'], req: true}],
    plan: (job, o) => postPlan(job, {type: 'posts', tag: need(o.tag, 'Choose the podcast tag.')}, {
        content: true,
        change(post) {
            const audio = firstAudio(post);
            if (!audio) {
                throw new Skip('No audio in the content');
            }
            return post.og_description === audio ? null : {og_description: audio};
        }
    })
});

tool('Posts and pages', 'set-canonical-url', 'Set canonical URLs', 'Tell search engines which address is the original, or clear that setting.', {
    fields: [
        {k: 'mode', t: 'select', l: 'What to do', o: [['set', 'Set a canonical URL'], ['clear', 'Clear it']], d: 'set'},
        {k: 'url', t: 'text', l: 'New address', h: 'Use {slug} where the slug goes, such as https://example.com/topic/{slug}/', show: {mode: 'set'}},
        F.type('posts'), ...FILTERS, ...DATES
    ],
    plan(job, o) {
        const url = String(o.url || '').trim();
        if (o.mode !== 'clear') {
            if (!URL.canParse(url.replaceAll('{slug}', 'x')) || !/^https?:/.test(url)) {
                fail('Type a full address that starts with https://');
            }
        }
        return postPlan(job, o, {
            change(post) {
                const to = o.mode === 'clear' ? null : url.replaceAll('{slug}', post.slug);
                return (post.canonical_url || null) === to ? null : {canonical_url: to};
            }
        });
    }
});

tool('Posts and pages', 'inline-media', 'Bring media into Ghost', 'Download images, audio, video and files that your posts load from other sites, upload them to Ghost, and update the posts.', {
    fields: [
        {k: 'domains', t: 'text', l: 'Only from these domains', h: 'Such as cdn.example.com, images.example.com. When you name domains, links and HTML cards are checked too.'},
        F.type('all'), ...FILTERS, ...DATES,
        {k: 'slug', t: 'text', l: 'Only the post with this slug'}, {k: 'id', t: 'text', l: 'Only the post with this ID', adv: true}
    ],
    async plan(job, o) {
        const domains = lines(o.domains).map(d => lower(d).replace(/^https?:\/\//, '').replace(/\/.*$/, ''));
        const id = String(o.id || '').trim();
        if (id && !isId(id)) {
            fail('That is not a Ghost ID. They are 24 letters and numbers.');
        }
        const uploaded = new Map(); // one upload each, even when several posts use it
        const failed = new Map();
        const filter = id ? 'id:' + q(id) : postFilter(o, [String(o.slug || '').trim() && 'slug:' + q(o.slug.trim()), 'tags:-[hash-imagesuploaded]'].filter(Boolean));
        const plan = await postPlan(job, o, {
            content: true, filter,
            change(post) {
                const urls = externalMedia(post, domains);
                return urls.length ? {urls} : null;
            },
            detail: (post, f) => plural(f.urls.length, 'file') + ': ' + f.urls.map(u => short(u, 100)).join(' , ')
        });
        for (const item of plan.items) {
            item.run = async (j) => {
                const {kind, id: postId} = item.post;
                const urls = externalMedia(await readOne(kind, postId), domains);
                const problems = [];
                for (const url of urls) {
                    j.check();
                    if (!uploaded.has(url) && !failed.has(url)) {
                        j.status('Fetching ' + short(url, 80));
                        try {
                            const {data, mime, ext} = await download(url);
                            const base = basename(new URL(url).pathname, extname(new URL(url).pathname)).replace(/[^a-zA-Z0-9_-]/g, '_') || 'file';
                            uploaded.set(url, await upload(folderFor(mime), base.slice(-150) + '-' + Date.now() + '.' + ext, data, mime));
                        } catch (err) {
                            failed.set(url, err.message);
                        }
                    }
                    if (failed.has(url)) {
                        problems.push(url + ': ' + failed.get(url));
                    }
                }
                if (urls.some(u => uploaded.has(u))) {
                    const swap = swapUrls(uploaded);
                    await edit(j, kind, postId, (fresh) => {
                        const fields = {};
                        POST_IMAGES.filter(f => uploaded.has(fresh[f])).forEach((f) => {
                            fields[f] = uploaded.get(fresh[f]);
                        });
                        ['lexical', 'mobiledoc'].filter(f => fresh[f]).forEach((f) => {
                            const next = mapField(f, fresh[f], swap);
                            if (!sameJson(JSON.parse(next), JSON.parse(fresh[f]))) {
                                fields[f] = next;
                            }
                        });
                        // Only a finished post gets the tag that makes later runs leave it out.
                        return {...fields, ...(!problems.length && {tags: [...plainTags(fresh.tags), {name: '#ImagesUploaded'}]})};
                    });
                }
                if (problems.length) {
                    throw new Error((problems.length < urls.length ? 'Partly done. ' : '') + problems.join(' · '));
                }
                return null;
            };
        }
        return plan;
    }
});

const PAGE_TAG = {k: 'tag', t: 'picker', src: 'tags', multi: true, l: 'Only pages with any of these tags'};
tool('Posts and pages', 'page-to-post', 'Turn pages into posts', 'Copy each page to a new post with the same slug, then delete the page.', {
    danger: true,
    fields: [{k: 'pages', t: 'picker', src: 'pages', multi: true, l: 'Pages', h: 'Leave empty to use the tag below.'}, PAGE_TAG, {k: 'every', t: 'check', l: 'Convert every page'}],
    async plan(job, o) {
        if (!list(o.pages).length && !list(o.tag).length && !o.every) {
            fail('Choose pages or a tag, or tick "Convert every page".');
        }
        const pages = await browse('pages', {fields: 'id,title,slug,status', filter: list(o.pages).length ? 'id:' + inList(o.pages) : postFilter({tag: o.tag})}, job);
        return {
            found: pages.length,
            items: pages.map(p => ({
                title: p.title, link: adminLink('pages', p.id), detail: '/' + p.slug + '/ · ' + p.status,
                run: async (j) => {
                    const page = await readOne('pages', p.id);
                    const post = await create(j, 'posts', copyOf(page));
                    await destroy(j, 'pages', p.id);
                    if (post.slug !== page.slug) {
                        const saved = await ghost('/posts/' + post.id + '/', {method: 'PUT', body: {posts: [{slug: page.slug, updated_at: post.updated_at}]}});
                        j.record({op: 'edited', kind: 'posts', id: post.id, updated_at: saved.posts[0].updated_at});
                    }
                }
            }))
        };
    }
});

for (const kind of ['posts', 'pages']) {
    tool('Posts and pages', 'delete-' + kind, 'Delete ' + kind, 'Permanently delete the ' + kind + ' that match.', {
        danger: true, fields: [F.status, F.tag, F.author, ...DATES],
        async plan(job, o) {
            const items = await browse(kind, {fields: 'id,title,slug,status', filter: postFilter(o)}, job);
            return deletePlan(kind, items, p => '/' + p.slug + '/ · ' + p.status);
        }
    });
}

// ----- Import, export and reports

const JSON_FIELDS = [
    ['title', 'Title'], ['slug', 'Slug'], ['html', 'HTML'], ['lexical', 'Post content (Lexical)'], ['feature_image', 'Feature image'], ['feature_image_alt', 'Feature image alt text'],
    ['feature_image_caption', 'Feature image caption'], ['custom_excerpt', 'Excerpt'], ['meta_title', 'Meta title'], ['meta_description', 'Meta description'],
    ['og_title', 'Facebook title'], ['og_description', 'Facebook description'], ['og_image', 'Facebook image'], ['twitter_title', 'X title'], ['twitter_description', 'X description'],
    ['twitter_image', 'X image'], ['status', 'Status'], ['visibility', 'Access'], ['canonical_url', 'Canonical URL'], ['codeinjection_head', 'Code injection: head'],
    ['codeinjection_foot', 'Code injection: foot'], ['authors', 'Authors']
];

function readExport(file, need_ = ['posts']) {
    let json;
    try {
        json = JSON.parse(readFileSync(need(file, 'Choose a JSON file first.').path, 'utf8'));
    } catch (err) {
        if (err instanceof HttpError) {
            throw err;
        }
        fail('That file is not valid JSON.');
    }
    const box = json?.data ? json : json?.db?.[0];
    if (!box?.data || need_.some(k => !Array.isArray(box.data[k]))) {
        fail('That does not look like a Ghost export file.');
    }
    return {json, data: box.data, meta: box.meta || {}};
}
const wrapExport = (data, meta) => JSON.stringify({db: [{data, meta: {exported_on: meta.exported_on, version: meta.version}}]}, null, 4);
const groupBy = (rows, key) => (rows || []).reduce((map, row) => map.set(row[key], [...(map.get(row[key]) || []), row]), new Map());

tool('Import, export and reports', 'update-posts-from-json', 'Update posts from JSON', 'Match the posts in a Ghost export to your blog by slug, and copy over the fields you choose.', {
    fields: [
        F.json,
        {k: 'fields', t: 'checks', l: 'Fields to update', o: JSON_FIELDS, d: []},
        {k: 'insert', t: 'check', l: 'Create posts that are missing from Ghost', h: 'With no fields ticked, new posts get every field. They are drafts unless Status is included.'},
        {k: 'skipExisting', t: 'check', l: 'Leave posts that already exist alone'},
        {k: 'mark', t: 'check', l: 'Add an internal tag to changed and new posts', h: 'Such as #edited-2026-01-31T09-00-00.', d: true},
        {k: 'slug', t: 'text', l: 'Only the post with this slug'}
    ],
    async plan(job, o) {
        const raw = parsed(readFileSync(need(o.json, 'Choose a JSON file first.').path, 'utf8'));
        // Also takes the file that "Export posts" makes, where tags and authors are inside each post.
        const data = Array.isArray(raw?.posts) ? {posts: raw.posts} : readExport(o.json).data;
        let chosen = list(o.fields);
        if (!chosen.length) {
            if (!o.insert) {
                fail('Tick at least one field to update.');
            }
            chosen = JSON_FIELDS.map(([k]) => k);
        }
        const meta = new Map((data.posts_meta || []).map(m => [m.post_id, m]));
        const users = new Map((data.users || []).map(u => [u.id, u]));
        const tags = new Map((data.tags || []).map(t => [t.id, t]));
        const sorted = rows => groupBy([...(rows || [])].sort((a, b) => (a.sort_order || 0) - (b.sort_order || 0)), 'post_id');
        const authorsOf = sorted(data.posts_authors);
        const tagsOf = sorted(data.posts_tags);
        const fix = v => (typeof v === 'string' ? v.replaceAll('__GHOST_URL__', config.url) : v);
        const only = String(o.slug || '').trim();
        const wanted = {posts: [], pages: []};
        for (const p of data.posts) {
            if (!p.slug || (only && p.slug !== only)) {
                continue;
            }
            const merged = {...p};
            for (const [k, v] of Object.entries(meta.get(p.id) || {})) {
                if (!['id', 'post_id'].includes(k) && (merged[k] === undefined || merged[k] === null)) {
                    merged[k] = v;
                }
            }
            merged.emails = (p.authors?.map(a => a.email) || (authorsOf.get(p.id) || []).map(r => users.get(r.author_id)?.email)).filter(Boolean);
            merged.tagList = p.tags || (tagsOf.get(p.id) || []).map(r => tags.get(r.tag_id)).filter(Boolean);
            wanted[p.type === 'page' ? 'pages' : 'posts'].push(merged);
        }
        // Lexical is the exact content. HTML is converted, so it is only used when there is no Lexical.
        const valuesFor = p => Object.fromEntries(chosen.filter(f => f !== 'authors' && p[f] !== undefined && !(f === 'html' && chosen.includes('lexical') && p.lexical) && !(f === 'lexical' && !p.lexical)).map(f => [f, fix(p[f])]));
        const liveTiers = await browse('tiers');
        const tiersOf = (p) => {
            const old = p.tiers || (data.posts_products || []).filter(x => x.post_id === p.id).map(x => (data.products || []).find(t => t.id === x.product_id)).filter(Boolean);
            const found = old.map(t => liveTiers.find(x => x.id === t.id) || liveTiers.find(x => t.slug && x.slug === t.slug));
            if (!found.length || found.includes(undefined)) {
                throw new Skip('It is limited to specific tiers, and those tiers are not on this blog');
            }
            return found.map(t => pick(t, ['id', 'name']));
        };
        const known = new Map((await browse('users', {}, job)).map(u => [lower(u.email), u]));
        const people = (p) => {
            const missing = p.emails.filter(e => !known.has(lower(e)));
            if (missing.length) {
                throw new Skip('No staff account in Ghost for ' + missing.join(', '));
            }
            return p.emails.map(e => authorRef(known.get(lower(e))));
        };
        const now = stamp();
        const plan = {items: [], skipped: [], found: wanted.posts.length + wanted.pages.length};
        for (const kind of ['posts', 'pages']) {
            if (!wanted[kind].length) {
                continue;
            }
            const live = new Map((await browse(kind, {limit: 50, formats: 'lexical,html'}, job)).map(p => [p.slug, p]));
            for (const p of wanted[kind]) {
                const post = live.get(p.slug);
                const title = p.title || p.slug;
                const values = valuesFor(p);
                const change = (fresh) => {
                    const fields = Object.fromEntries(Object.entries(values).filter(([f, v]) => (f === 'lexical' ? !sameJson(parsed(v), parsed(fresh[f])) : (v || null) !== (fresh[f] || null))));
                    if (fields.status === 'sent' || fresh.status === 'sent') {
                        delete fields.status; // only sending an email can do this, and it cannot be taken back
                    }
                    if (values.visibility === 'tiers') {
                        const tiers = tiersOf(p);
                        if (fields.visibility || !sameJson(tiers.map(t => t.id).sort(), (fresh.tiers || []).map(t => t.id).sort())) {
                            Object.assign(fields, {visibility: 'tiers', tiers});
                        }
                    }
                    if (chosen.includes('authors') && p.emails.length) {
                        const authors = people(p);
                        if (!sameJson(authors.map(a => a.id), fresh.authors.map(a => a.id))) {
                            fields.authors = authors;
                        }
                    }
                    if (!Object.keys(fields).length) {
                        return null;
                    }
                    return {...fields, ...(o.mark && {tags: [...plainTags(fresh.tags), {name: '#edited-' + now}]})};
                };
                try {
                    if (post && o.skipExisting) {
                        plan.skipped.push({title, reason: 'Already in Ghost'});
                    } else if (post) {
                        const fields = change(post);
                        if (fields) {
                            plan.items.push({title, tag: 'update', link: adminLink(kind, post.id), detail: 'Update ' + Object.keys(fields).filter(f => f !== 'tags').join(', '), run: j => edit(j, kind, post.id, change, {query: fields.html ? 'source=html' : ''})});
                        } else {
                            plan.skipped.push({title, reason: 'Already the same'});
                        }
                    } else if (!o.insert) {
                        plan.skipped.push({title, reason: 'No ' + PLURAL[kind] + ' in Ghost with the slug ' + p.slug});
                    } else {
                        const authors = p.emails.length ? people(p) : null;
                        const post_ = {
                            status: 'draft', title, slug: p.slug, ...values, ...pick(p, ['published_at']),
                            ...(authors && {authors}),
                            ...(values.visibility === 'tiers' && {tiers: tiersOf(p)}),
                            tags: [...p.tagList.map(t => ({name: t.name, slug: t.slug})), ...(o.mark ? [{name: '#added-' + now}] : [])]
                        };
                        post_.status = safeStatus(post_);
                        plan.items.push({title, tag: 'new', detail: 'Create as ' + post_.status, run: async j => ({link: (await create(j, kind, post_, post_.html ? '?source=html' : '')).url})});
                    }
                } catch (err) {
                    if (!(err instanceof Skip)) {
                        throw err;
                    }
                    plan.skipped.push({title, reason: err.message});
                }
            }
        }
        return plan;
    }
});

tool('Import, export and reports', 'get-posts', 'Export posts', 'Save your posts, with their tags and authors, as a JSON file.', {
    writes: false, fields: [F.type('posts'), ...FILTERS, ...DATES],
    async plan(job, o) {
        const posts = (await findPosts(job, kindsOf(o), postFilter(o), true)).map(({kind, ...p}) => ({...p, type: PLURAL[kind]}));
        if (posts.length) {
            job.file('posts-' + stamp() + '.json', JSON.stringify({posts}, null, 2));
        }
        return {items: [], found: posts.length, done: true, note: plural(posts.length, 'item') + ' exported.'};
    }
});

tool('Import, export and reports', 'export-comments', 'Export comments', 'Save all comments as a CSV file.', {
    writes: false, fields: [{k: 'status', t: 'select', l: 'Comments', o: [['published', 'Published'], ['hidden', 'Hidden'], ['all', 'All']], d: 'published'}],
    async plan(job, o) {
        const all = new Map();
        const add = (comments, post, parent) => comments.forEach((c) => {
            if (o.status === 'all' || !c.status || c.status === o.status) {
                all.set(c.id, {...c, post: c.post || post, parent_id: c.parent_id || parent});
            }
            add(c.replies || [], c.post || post, c.id);
        });
        const pages = async (path, options) => {
            const out = [];
            for (let page = 1; page;) {
                job.check();
                const json = await ghost(path + '&limit=50&order=created_at%20asc&page=' + page, options);
                out.push(...json.comments);
                page = json.meta?.pagination?.next || 0;
                job.status('Read ' + out.length + ' comments');
            }
            return out;
        };
        let note = '';
        try {
            add(await pages('/comments/?' + new URLSearchParams(o.status === 'all' ? {} : {filter: 'status:' + o.status})));
        } catch (err) {
            if (!err.fromGhost || ![403, 404].includes(err.status)) {
                throw err;
            }
            if (o.status !== 'published') {
                fail('This version of Ghost only shares published comments.');
            }
            note = ' This older Ghost only shares public comments.';
            for (const post of await browse('posts', {fields: 'id,title,slug,url'}, job)) {
                add(await pages('/comments/?' + new URLSearchParams({filter: 'post_id:' + post.id}), {base: '/members/api'}), post);
            }
            const ids = [...new Set([...all.values()].map(c => c.member?.id).filter(Boolean))];
            const emails = new Map();
            for (const some of chunk(ids, 50)) {
                (await browse('members', {filter: 'id:' + inList(some)}, job)).forEach(m => emails.set(m.id, m.email));
            }
            all.forEach(c => c.member && (c.member.email = emails.get(c.member.id)));
        }
        // Drafts have no slug in their address, so look slugs up.
        const slugs = new Map(all.size ? (await browse('posts', {fields: 'id,slug'}, job)).map(p => [p.id, p.slug]) : []);
        const rows = [...all.values()].map(c => ({
            id: c.id, name: c.member?.name, email: c.member?.email, created_at: c.created_at, html: c.html, reply_to: c.parent_id, post_id: c.post?.id || c.post_id,
            post_title: c.post?.title, post_slug: c.post?.slug || slugs.get(c.post?.id || c.post_id) || String(c.post?.url || '').split('/').filter(Boolean).pop(), post_url: c.post?.url
        }));
        if (rows.length) {
            job.file('comments-' + stamp() + '.csv', toCSV(rows));
        }
        return {items: [], found: rows.length, done: true, note: plural(rows.length, 'comment') + ' exported.' + note};
    }
});

tool('Import, export and reports', 'content-stats', 'Blog statistics', 'Count your posts, pages, tags, staff and members.', {
    writes: false, fields: [{k: 'empty', t: 'check', l: 'Also list staff with no posts'}],
    async plan(job, o) {
        const rows = [];
        for (const [label, kind, filter] of [
            ['Posts', 'posts'], ['Posts: draft', 'posts', 'status:draft'], ['Posts: scheduled', 'posts', 'status:scheduled'], ['Posts: published', 'posts', 'status:published'],
            ['Posts: email only', 'posts', 'status:sent'], ['Posts: public', 'posts', 'visibility:public'], ['Posts: members only', 'posts', 'visibility:members'],
            ['Posts: paid members only', 'posts', 'visibility:paid'], ['Posts: specific tiers', 'posts', 'visibility:tiers'], ['Pages', 'pages'], ['Tags', 'tags'], ['Staff', 'users'], ['Members', 'members']
        ]) {
            job.check();
            job.status('Counting ' + label.toLowerCase());
            rows.push([label, await count(kind, filter)]);
        }
        const order = ['Owner', 'Administrator', 'Super Editor', 'Editor', 'Author', 'Contributor'];
        const rank = u => (order.indexOf(u.role) + 1 || 99);
        const staff = (await browse('users', {include: 'roles,count.posts'}, job)).map(u => ({...u, role: u.roles?.[0]?.name || 'Unknown'})).sort((a, b) => rank(a) - rank(b) || (b.count?.posts || 0) - (a.count?.posts || 0));
        const roles = [...new Set(staff.map(u => u.role))];
        const person = u => ({text: u.name, link: config.url + '/ghost/#/settings/staff/' + u.slug});
        return {
            items: [], done: true,
            tables: [
                {title: 'Content', columns: ['What', 'Count'], rows},
                {title: 'Staff by role', columns: ['Role', 'Count'], rows: roles.map(r => [r, staff.filter(u => u.role === r).length])},
                {title: 'Posts and pages by person', columns: ['Role', 'Name', 'Posts and pages'], rows: staff.map(u => [u.role, person(u), u.count?.posts ?? '?'])},
                ...(o.empty ? [{title: 'Staff with no posts or pages', columns: ['Name', 'Role'], rows: staff.filter(u => u.count?.posts === 0).map(u => [person(u), u.role])}] : [])
            ]
        };
    }
});

// ----- Members

const EXPIRY = {k: 'expires', t: 'date', l: 'Ends on', h: 'Leave empty for no end date. Ends at the start of that day in UTC.'};
const findMembers = (job, o) => browse('members', {include: 'newsletters,tiers,labels', filter: list(o.label).length ? 'label:' + inList(o.label) : ''}, job);
const whenText = v => (v ? 'until ' + iso(v).slice(0, 10) : 'no end date');
const tierRef = t => ({id: t.id, name: t.name, expiry_at: iso(t.expiry_at)});
const hasPaidPlan = m => (m.subscriptions || []).some(s => s.id && s.price?.amount > 0 && ['active', 'trialing', 'past_due', 'unpaid'].includes(s.status));

function giveTier(member, tier, expires) {
    if (hasPaidPlan(member)) {
        throw new Skip('Has a paid subscription, so Ghost does not allow a complimentary one');
    }
    const now = member.tiers || [];
    const done = now.length === 1 && now[0].id === tier.id && iso(now[0].expiry_at) === expires;
    return done ? null : {tiers: [{id: tier.id, name: tier.name, expiry_at: expires}]};
}
// Ghost only marks a member as complimentary when Stripe is connected. Without that it stores the tier,
// but still treats the member as free, and posts for "Paid members only" stay closed to them.
async function saveTier(job, id, change) {
    const saved = await edit(job, 'members', id, change);
    if (saved.status !== 'free') {
        return null;
    }
    if (!job.warnedStripe) {
        job.warnedStripe = true;
        job.log('Ghost added the tier but still counts these members as free, so they cannot read posts set to "Paid members only". This happens when Stripe is not connected to your blog. Connect it in Ghost, undo this run, then run it again.', 'warn');
    }
    return {note: 'Tier added, but Ghost still counts them as free'};
}
function memberPlan(members, change, detail, save = (j, id) => edit(j, 'members', id, change)) {
    const plan = {items: [], skipped: [], found: members.length};
    for (const m of members) {
        try {
            const fields = change(m);
            if (fields) {
                plan.items.push({title: m.email, link: adminLink('members', m.id), detail: detail(m, fields), run: j => save(j, m.id)});
            }
        } catch (err) {
            if (!(err instanceof Skip)) {
                throw err;
            }
            plan.skipped.push({title: m.email, reason: err.message});
        }
    }
    const same = members.length - plan.items.length - plan.skipped.length;
    plan.note = same ? plural(same, 'member') + ' already right, so not listed.' : '';
    return plan;
}
const tierChange = (m, f) => (m.tiers?.length ? m.tiers.map(t => t.name + ' ' + whenText(t.expiry_at)).join(', ') : 'no tier') + ' → ' + (f.tiers.length ? f.tiers.map(t => t.name + ' ' + whenText(t.expiry_at)).join(', ') : 'no tier');
const futureDate = (value) => {
    if (!value) {
        return null;
    }
    const at = iso(day(value, 'The end date'));
    return Date.parse(at) > Date.now() ? at : fail('The end date must be in the future.');
};

tool('Members', 'add-member-comp-subscription', 'Give complimentary access', 'Give members free access to a paid tier.', {
    fields: [{k: 'tier', t: 'picker', src: 'paidTiers', l: 'Tier', req: true}, EXPIRY, F.label],
    async plan(job, o) {
        const tier = await byKey('tiers', 'id', need(o.tier, 'Choose a tier.'), 'tier');
        const expires = futureDate(o.expires);
        const change = m => giveTier(m, tier, expires);
        return memberPlan(await findMembers(job, o), change, tierChange, (j, id) => saveTier(j, id, change));
    }
});

tool('Members', 'remove-member-comp-subscription', 'End complimentary access', 'Remove a tier from members who have it for free.', {
    fields: [{k: 'tier', t: 'picker', src: 'paidTiers', l: 'Tier to remove', req: true}, F.label],
    async plan(job, o) {
        need(o.tier, 'Choose a tier.');
        return memberPlan(await findMembers(job, o), (m) => {
            if (!(m.tiers || []).some(t => t.id === o.tier)) {
                return null;
            }
            if (hasPaidPlan(m)) {
                throw new Skip('Pays for a subscription. Cancel that in Ghost instead');
            }
            return {tiers: m.tiers.filter(t => t.id !== o.tier).map(tierRef)};
        }, tierChange);
    }
});

tool('Members', 'add-member-comp-from-csv', 'Give complimentary access from a CSV', 'Give free access to the members listed in a spreadsheet, each with their own tier and end date.', {
    fields: [
        F.csv('CSV file', 'Needs an email column. Optional columns: tierName, expireAt, note. Without expireAt, the first date in the note is used.'),
        {k: 'tier', t: 'picker', src: 'paidTiers', l: 'Tier for rows without a tierName', h: 'If you leave this empty and there is one paid tier, that tier is used.'},
        {k: 'column', t: 'text', l: 'Name of the email column', h: 'Only needed if it is not found automatically.', adv: true}
    ],
    async plan(job, o) {
        const rows = needColumns(csvRows(o), []);
        const columns = Object.keys(rows[0]);
        const letters = v => lower(v).replace(/[^a-z]/g, '');
        const column = o.column ? columns.find(c => lower(c) === lower(o.column)) : columns.find(c => ['email', 'emailaddress', 'memberemail', 'subscriberemail'].includes(letters(c)));
        if (!column) {
            fail(o.column ? 'The CSV has no column called "' + o.column + '".' : 'The CSV has no email column. It has: ' + columns.join(', '));
        }
        const tiers = (await browse('tiers')).filter(t => t.type === 'paid' && t.active !== false);
        const standard = o.tier ? tiers.find(t => t.id === o.tier) : tiers.length === 1 ? tiers[0] : tiers.find(t => t.slug === 'default-product');
        const members = new Map((await browse('members', {include: 'newsletters,tiers,labels'}, job)).map(m => [lower(m.email), m]));
        const plan = {items: [], skipped: [], found: rows.length};
        const seen = new Set();
        rows.forEach((row, i) => {
            const email = lower(row[column]);
            const title = 'Row ' + (i + 2) + ': ' + (email || '(no email address)');
            try {
                const member = members.get(email);
                const tier = row.tierName ? tiers.find(t => t.name === row.tierName) : standard;
                if (!email || !member) {
                    throw new Skip(email ? 'No member with this email address' : 'No email address');
                }
                if (seen.has(email)) {
                    throw new Skip('This member is in the CSV more than once; only their first row is used');
                }
                seen.add(email);
                if (!tier) {
                    throw new Skip(row.tierName ? 'No paid tier called "' + row.tierName + '"' : 'You have several paid tiers. Choose one above, or add a tierName column');
                }
                let expires = null;
                if (row.expireAt || row.note) {
                    const m = String(row.expireAt || row.note).match(/\d{4}-\d{2}-\d{2}(?:[T ]\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})?)?/);
                    let text = m?.[0].replace(' ', 'T');
                    if (text && text.length > 10 && !/(Z|[+-]\d{2}:?\d{2})$/.test(text)) {
                        text += 'Z'; // a time without a zone is read as UTC, the same as a date without a time
                    }
                    if (!text || Number.isNaN(Date.parse(text))) {
                        throw new Skip('No date found in "' + short(row.expireAt || row.note, 60) + '". Dates look like 2026-01-31');
                    }
                    expires = iso(text);
                    if (Date.parse(expires) <= Date.now()) {
                        throw new Skip('The end date ' + expires.slice(0, 10) + ' has already passed');
                    }
                }
                const change = m => giveTier(m, tier, expires);
                const fields = change(member);
                if (!fields) {
                    throw new Skip('Already has this access');
                }
                plan.items.push({title: member.email, link: adminLink('members', member.id), detail: tierChange(member, fields), run: j => saveTier(j, member.id, change)});
            } catch (err) {
                if (!(err instanceof Skip)) {
                    throw err;
                }
                plan.skipped.push({title, reason: err.message});
            }
        });
        return plan;
    }
});

tool('Members', 'add-member-newsletter-subscription', 'Subscribe members to a newsletter', 'Add a newsletter to every member who does not get it yet.', {
    warn: 'This also subscribes members who chose to unsubscribe. Only do this for people who agreed to get this newsletter.',
    fields: [{k: 'newsletter', t: 'picker', src: 'newsletters', l: 'Newsletter', req: true}, F.label],
    async plan(job, o) {
        const n = pick(await byKey('newsletters', 'id', need(o.newsletter, 'Choose a newsletter.'), 'newsletter'), ['id', 'name', 'slug']);
        return memberPlan(await findMembers(job, o), m => ((m.newsletters || []).some(x => x.id === n.id) ? null : {newsletters: [...trim.newsletters(m.newsletters || []), n]}), m => 'Now gets: ' + names(m.newsletters || []));
    }
});

const BACKUP_MODE = {k: 'mode', t: 'select', l: 'What to do', o: [['backup', 'Save a backup file'], ['restore', 'Restore from a backup file']], d: 'backup'};
tool('Members', 'member-newsletter-backup', 'Back up newsletter choices', 'Save which newsletters each member gets, or put those choices back later.', {
    fields: [BACKUP_MODE, {...F.label, show: {mode: 'backup'}}, {...F.csv('Backup file', 'Columns: email, newsletter_slugs.'), show: {mode: 'restore'}}],
    async plan(job, o) {
        const newsletters = await browse('newsletters');
        const slugOf = n => newsletters.find(x => x.id === n.id)?.slug || n.slug;
        if (o.mode !== 'restore') {
            const members = await findMembers(job, o);
            if (members.length) {
                job.file('member-newsletters-' + stamp() + '.csv', toCSV(members.map(m => ({id: m.id, email: m.email, name: m.name, newsletter_slugs: (m.newsletters || []).map(slugOf).join(',')}))));
            }
            return {items: [], done: true, found: members.length, note: plural(members.length, 'member') + ' saved.'};
        }
        const rows = new Map(needColumns(csvRows(o), ['email', 'newsletter_slugs']).map(r => [lower(r.email), r]));
        const members = (await browse('members', {include: 'newsletters,tiers,labels'}, job)).filter(m => rows.has(lower(m.email)));
        const plan = memberPlan(members, (m) => {
            const slugs = [...new Set(lines(rows.get(lower(m.email)).newsletter_slugs))];
            const missing = slugs.filter(s => !newsletters.some(n => n.slug === s));
            if (missing.length) {
                throw new Skip('No newsletter in Ghost with the slug ' + missing.join(', '));
            }
            return sameJson([...slugs].sort(), (m.newsletters || []).map(slugOf).sort()) ? null : {newsletters: slugs.map(s => pick(newsletters.find(n => n.slug === s), ['id', 'name', 'slug']))};
        }, describe);
        const known = new Set(members.map(m => lower(m.email)));
        rows.forEach((row, email) => known.has(email) || plan.skipped.push({title: row.email || '(empty)', reason: 'No member with this email address'}));
        return plan;
    }
});

// Labels go on in batches. The backup only lists members who did not have the label before.
function labelItems(members, label, size, title) {
    return chunk(members, size).map((batch, i, all) => ({
        title: title + ': "' + label.name + '", batch ' + (i + 1) + ' of ' + all.length, detail: plural(batch.length, 'member'),
        async run(j) {
            label.id ||= (await browse('labels')).find(l => l.name === label.name)?.id || (await create(j, 'labels', {name: label.name})).id;
            const ids = batch.map(m => m.id);
            const live = await browse('members', {filter: 'id:' + inList(ids), include: 'labels'});
            const without = live.filter(m => !(m.labels || []).some(l => l.id === label.id)).map(m => m.id);
            if (!without.length) {
                throw new Skip('They all have this label already');
            }
            j.record({op: 'label', kind: 'members', label: {id: label.id, name: label.name}, ids: without, title: plural(without.length, 'member') + ' labelled "' + label.name + '"'});
            const {bulk} = await ghost('/members/bulk/?' + new URLSearchParams({filter: 'id:' + inList(without)}), {method: 'PUT', body: {bulk: {action: 'addLabel', meta: {label: {id: label.id}}}}});
            const done = bulk?.meta?.stats?.successful ?? without.length;
            if (done !== without.length) {
                throw new Error('Ghost labelled ' + done + ' of ' + without.length + ' members');
            }
            await sleep(200); // at most 5 of these a second
            return {note: plural(done, 'member') + ' labelled'};
        }
    }));
}
const labelRef = async (name) => {
    const clean = String(list(name)[0] || '').trim();
    const found = (await browse('labels')).find(l => l.name === clean || l.id === clean);
    return found ? {id: found.id, name: found.name} : {name: clean};
};
const NEW_LABEL = {t: 'picker', src: 'labels', key: 'name', free: true, h: 'Pick a label, or type a new name and press Enter.'};

tool('Members', 'add-label-to-members', 'Label members from a CSV', 'Add a label to every member listed in a spreadsheet, such as a member export.', {
    fields: [F.csv('CSV file', 'Needs an id column or an email column.'), {...NEW_LABEL, k: 'label', l: 'Label to add', req: true}, {k: 'batch', t: 'number', l: 'Members at a time', d: 50, min: 1, max: 100, adv: true}],
    async plan(job, o) {
        need(o.label, 'Choose a label.');
        const size = whole(o.batch, 'Members at a time', 1, 100);
        const rows = needColumns(csvRows(o), []);
        const key = ['id', 'email'].find(k => k in rows[0]) || fail('The CSV file needs an id column or an email column.');
        const wanted = keepValues(rows.map(r => r[key]));
        const members = (await browse('members', {fields: 'id,email', include: 'labels'}, job)).filter(m => wanted.has(lower(m[key])));
        const label = await labelRef(o.label);
        const todo = members.filter(m => !(m.labels || []).some(l => l.id === label.id));
        const found = new Set(members.map(m => lower(m[key])));
        return {
            items: labelItems(todo, label, size, 'Add'), found: wanted.size, note: members.length === todo.length ? '' : plural(members.length - todo.length, 'member') + ' already labelled.',
            skipped: [...wanted].filter(([k]) => !found.has(k)).map(([, v]) => ({title: v, reason: 'No member with this ' + key}))
        };
    }
});

tool('Members', 'split-members', 'Split members into two groups', 'Divide members evenly into groups A and B by sign-up date, for A/B tests. You get three CSV files, and can label each group.', {
    fields: [
        {k: 'csv', t: 'file', accept: '.csv', l: 'CSV of members', h: 'Optional. Leave empty to read members from Ghost.'},
        {k: 'filter', t: 'text', l: 'Only these members', h: 'Optional. Paste a Ghost members page address, or a filter such as status:free. Not used with a CSV.'},
        {k: 'name', t: 'text', l: 'Start of the file names', d: 'members'},
        {...NEW_LABEL, k: 'a', l: 'Label for group A'}, {...NEW_LABEL, k: 'b', l: 'Label for group B'}
    ],
    async plan(job, o) {
        let members;
        if (o.csv) {
            members = csvRows(o);
        } else {
            let filter = String(o.filter || '').trim();
            const m = filter.match(/[?&]filter=([^&]+)/);
            if (m || /^https?:/.test(filter)) {
                filter = m ? decodeURIComponent(m[1]) : fail('That address has no filter in it. Filter the members page in Ghost first, then copy the address.');
            }
            members = (await browse('members', {filter, include: 'newsletters,tiers,labels'}, job)).map(x => ({
                id: x.id, email: x.email, name: x.name || '', note: x.note || '', subscribed_to_emails: Boolean(x.newsletters?.length), complimentary_plan: x.status === 'comped',
                stripe_customer_id: x.subscriptions?.find(s => s.customer?.id)?.customer.id || '', created_at: x.created_at, deleted_at: '',
                labels: (x.labels || []).map(l => l.name).join(', '), tiers: (x.tiers || []).map(t => t.name).join(', ')
            }));
        }
        if (!members.length) {
            return {items: [], found: 0, note: 'There are no members to split.'};
        }
        if (members.some(x => Number.isNaN(Date.parse(x.created_at)))) {
            fail('Every row needs a created_at date, because members are split by sign-up date.');
        }
        members.sort((x, y) => new Date(x.created_at) - new Date(y.created_at));
        const groups = {a: members.filter((x, i) => i % 2 === 0), b: members.filter((x, i) => i % 2)};
        const base = String(o.name || 'members').replace(/[^\w .-]/g, '_') || 'members';
        const columns = Object.keys(members[0]);
        job.file(base + '-all.csv', toCSV(members, columns));
        job.file(base + '-a.csv', toCSV(groups.a, columns));
        job.file(base + '-b.csv', toCSV(groups.b, columns));
        const items = [];
        if (list(o.a).length || list(o.b).length) {
            if (members.some(x => !isId(x.id))) {
                fail('To add labels, every row needs the member id column from a Ghost export.');
            }
            const same = lower(list(o.a)[0]) === lower(list(o.b)[0]);
            if (same) {
                fail('Use a different label for each group.');
            }
            for (const g of ['a', 'b']) {
                if (list(o[g]).length) {
                    items.push(...labelItems(groups[g], await labelRef(o[g]), 100, 'Group ' + g.toUpperCase()));
                }
            }
        }
        return {items, done: !items.length, found: members.length, note: 'Group A has ' + groups.a.length + ' and group B has ' + groups.b.length + '.'};
    }
});

tool('Members', 'delete-labels', 'Delete member labels', 'Delete member labels by name, all at once, or only the unused ones. Members stay.', {
    danger: true,
    fields: [
        {k: 'mode', t: 'select', l: 'Delete', o: [['named', 'The labels I choose'], ['unused', 'Labels no member has'], ['all', 'Every label, except a keep list']], d: 'named'},
        {k: 'labels', t: 'picker', src: 'labels', multi: true, l: 'Labels to delete', show: {mode: 'named'}},
        {k: 'keep', t: 'picker', src: 'labels', multi: true, l: 'Labels to keep', show: {mode: ['unused', 'all']}},
        {k: 'csv', t: 'file', accept: '.csv', l: 'CSV of labels to keep', h: 'Optional. Names or slugs in the first column, under a header.', show: {mode: ['unused', 'all']}},
        {...F.force('Allows deleting every label without a keep list, or with a keep list that matches nothing.'), show: {mode: ['unused', 'all']}}
    ],
    async plan(job, o) {
        const named = o.mode === 'named' || !o.mode;
        if (named) {
            need(o.labels, 'Choose at least one label.');
        }
        const keep = named ? new Map() : keepValues([...list(o.keep), ...(o.csv ? firstColumn(csvRows(o)) : [])]);
        if (!named && !keep.size && !o.force && (o.mode === 'all' || o.csv)) {
            fail(o.csv ? 'The keep list is empty. Its first row is treated as a header.' : 'Choose the labels to keep first. To delete every label, turn on "Skip the safety check".');
        }
        const labels = await browse('labels', {include: 'count.members'}, job);
        const members = l => (Number.isSafeInteger(l.count?.members) ? l.count.members : fail('Ghost did not say how many members have the label "' + l.name + '", so nothing was planned.'));
        const used = new Set();
        const rows = labels.map((label) => {
            const matches = named ? [] : matchKeep(label, keep, 'either');
            matches.forEach(m => used.add(m.key));
            const by = matches[0]?.by || (o.mode === 'unused' && members(label) ? 'in_use' : '');
            return {label, by, value: matches[0] ? keep.get(matches[0].key) : '', remove: named ? o.labels.includes(label.slug) : !by};
        });
        if (keep.size && labels.length && !used.size && !o.force) {
            fail('None of the labels to keep match a label in Ghost, so nothing was planned.');
        }
        const plan = deletePlan('labels', rows.filter(r => r.remove).map(r => r.label), l => l.slug + ' · ' + plural(members(l), 'member'), l => o.mode === 'unused' && members(l) > 0 && 'A member has this label now');
        const unmatched = [...keep].filter(([k]) => !used.has(k)).map(([, v]) => v);
        plan.found = labels.length;
        plan.stopOnError = true;
        plan.skipped = unmatched.map(v => ({title: v, reason: 'In your keep list, but not a label in Ghost'}));
        const report = results => toCSV([
            ...rows.filter(r => r.remove || !named).map(({label, by, value, remove}) => {
                const r = results?.get(label.id);
                return {
                    action: !remove ? 'kept' : !results ? 'would_delete' : {ok: 'deleted', skip: 'skipped_now_in_use', fail: 'delete_failed'}[r?.status] || 'not_attempted', id: label.id, name: label.name,
                    slug: label.slug, member_count: members(label), kept_by: remove ? '' : by, value, error: r?.status === 'fail' ? r.message : ''
                };
            }),
            ...unmatched.map(v => ({action: 'not_in_ghost', value: v}))
        ], ['action', 'id', 'name', 'slug', 'member_count', 'kept_by', 'value', 'error']);
        job.file('delete-labels-preview.csv', report());
        plan.after = (j, results) => j.file('delete-labels-report.csv', report(results));
        return plan;
    }
});

tool('Members', 'dedupe-members-csv', 'Remove known members from import files', 'Compare new member files with an export of current members. You get files with only the members who are new or whose plan changed.', {
    writes: false, offline: true,
    fields: [F.csv('CSV of current members'), ...[['free', 'New free members', true], ['comp', 'New complimentary members'], ['paid', 'New paid members']].map(([k, l, req]) => ({k, t: 'file', accept: '.csv', l: 'CSV: ' + l.toLowerCase(), req}))],
    async plan(job, o) {
        const existing = new Map(csvRows(o).map(m => [lower(m.email), m]));
        const incoming = ['free', 'comp', 'paid'].filter(k => o[k]).flatMap(k => needColumns(csvRows(o, k), ['email']));
        need(incoming, 'Choose at least one file of new members.');
        const plan = m => ({paid: Boolean(m.stripe_customer_id), comp: TRUE(m.complimentary_plan)});
        const out = {free: [], comp: [], paid: []};
        incoming.filter(m => !existing.has(lower(m.email)) || !sameJson(plan(m), plan(existing.get(lower(m.email))))).forEach((m) => {
            const p = plan(m);
            out[p.comp ? 'comp' : p.paid ? 'paid' : 'free'].push(m);
        });
        for (const [k, rows] of Object.entries(out)) {
            if (rows.length) {
                job.file('deduped-' + k + '-members.csv', toCSV(rows, [...new Set(rows.flatMap(Object.keys))]));
            }
        }
        return {items: [], done: true, found: incoming.length, note: 'New or changed: ' + out.free.length + ' free, ' + out.comp.length + ' complimentary, ' + out.paid.length + ' paid.'};
    }
});

tool('Members', 'compare-member-csv', 'Compare two member files', 'See who is new, who is gone and who changed between two member exports.', {
    writes: false, offline: true, fields: [F.csv('Older CSV'), {...F.csv('Newer CSV'), k: 'newer'}],
    async plan(job, o) {
        const read = field => new Map(needColumns(csvRows(o, field), ['email']).filter(m => m.email).map(m => [lower(m.email), m]));
        const [older, newer] = [read('csv'), read('newer')];
        const watch = ['stripe_customer_id', 'subscribed_to_emails', 'complimentary_plan', 'labels'];
        const out = {
            new: [...newer].filter(([e]) => !older.has(e)).map(([, m]) => m),
            unsubscribed: [...older].filter(([e]) => !newer.has(e)).map(([, m]) => m),
            updated: [...newer].filter(([e, m]) => older.has(e) && watch.some(k => (older.get(e)[k] || '') !== (m[k] || ''))).map(([, m]) => m)
        };
        for (const [k, rows] of Object.entries(out)) {
            if (rows.length) {
                job.file(k + '.csv', toCSV(rows));
            }
        }
        return {items: [], done: true, found: newer.size, note: out.new.length + ' new, ' + out.unsubscribed.length + ' no longer in the list, ' + out.updated.length + ' changed.'};
    }
});

// ----- Staff

const ROLE_NAMES = ['Contributor', 'Author', 'Editor', 'Super Editor', 'Administrator'];
const roleOf = u => u.roles?.[0]?.name || 'Unknown role';
const isOwner = u => (u.roles || []).some(r => r.name === 'Owner');
const staffLink = u => config.url + '/ghost/#/settings/staff/' + u.slug;
const findStaff = job => browse('users', {include: 'roles,count.posts'}, job);
const emailDomain = (value) => {
    const domain = lower(value).replace(/^@/, '');
    return !domain || /^[a-z0-9-]+(\.[a-z0-9-]+)+$/.test(domain) ? domain : fail('Type an email domain such as example.com.');
};
function staffPlan(users, change, detail = describe) {
    const items = [];
    for (const u of users) {
        const fields = change(u);
        if (fields) {
            items.push({title: u.name || u.email, link: staffLink(u), detail: detail(u, fields), run: j => edit(j, 'users', u.id, change)});
        }
    }
    return {items, skipped: [], found: users.length};
}

tool('Staff', 'change-role', 'Change staff roles', 'Give several staff members a new role. The owner is never changed.', {
    needs: 'staff',
    fields: [
        {k: 'from', t: 'checks', l: 'Staff who are now', o: ROLE_NAMES.map(r => [r, r]), d: []},
        {k: 'to', t: 'select', l: 'New role', o: ROLE_NAMES.map(r => [r, r]), d: 'Contributor'}
    ],
    async plan(job, o) {
        need(o.from, 'Tick at least one current role.');
        const role = pick((await ghost('/roles/')).roles.find(r => r.name === o.to) || fail('This Ghost has no role called ' + o.to + '.'), ['id', 'name']);
        const users = (await findStaff(job)).filter(u => !isOwner(u) && o.from.includes(roleOf(u)));
        const plan = staffPlan(users.filter(u => u.id !== config.me?.id), u => (isOwner(u) || roleOf(u) === o.to ? null : {roles: [role]}));
        plan.skipped = users.filter(u => u.id === config.me?.id).map(u => ({title: u.name, reason: 'This is you. Change your own role in Ghost'}));
        return plan;
    }
});

tool('Staff', 'clean-staff-slugs', 'Clean up staff slugs', 'Remove 24-character ID codes from the end of staff slugs.', {
    needs: 'staff', warn: 'This changes the web addresses of author pages.',
    async plan(job) {
        const users = await findStaff(job);
        const suffix = /-[a-f0-9]{24}$/i;
        const clean = u => (suffix.test(u.slug || '') ? u.slug.replace(suffix, '') : null);
        const taken = slug => users.filter(u => u.slug === slug || clean(u) === slug);
        const messy = users.filter(clean);
        const ok = messy.filter(u => taken(clean(u)).length === 1);
        return {
            ...staffPlan(ok, u => (clean(u) ? {slug: clean(u)} : null)), found: users.length,
            skipped: messy.filter(u => !ok.includes(u)).map(u => ({title: u.name, reason: clean(u) + ' would also belong to ' + names(taken(clean(u)).filter(x => x !== u))}))
        };
    }
});

const NOTIFY = ['comment_notifications', 'free_member_signup_notification', 'paid_subscription_canceled_notification', 'paid_subscription_started_notification'];
tool('Staff', 'comment-notifications', 'Staff email notifications', 'Turn comment emails on or off for all staff except the owner, with a backup you can restore.', {
    needs: 'staff',
    fields: [
        {k: 'mode', t: 'select', l: 'What to do', o: [['off', 'Turn comment emails off'], ['on', 'Turn comment emails on'], ['backup', 'Save a backup file'], ['restore', 'Restore from a backup file']], d: 'off'},
        {k: 'others', t: 'check', l: 'Also turn off emails about sign-ups and paid subscriptions', d: true, show: {mode: ['off', 'on']}},
        {...F.csv('Backup file'), show: {mode: 'restore'}}
    ],
    async plan(job, o) {
        const users = (await findStaff(job)).filter(u => !isOwner(u));
        const differ = (u, to) => (Object.entries(to).some(([k, v]) => Boolean(u[k]) !== v) ? to : null);
        const backup = () => users.length && job.file('staff-notifications-' + stamp() + '.csv', toCSV(users.map(u => pick(u, ['id', 'email', 'name', 'slug', ...NOTIFY]))));
        if (o.mode === 'backup') {
            backup();
            return {items: [], done: true, found: users.length, note: plural(users.length, 'staff member') + ' saved.'};
        }
        if (o.mode === 'restore') {
            const rows = new Map(needColumns(csvRows(o), ['id']).map(r => [r.id, r]));
            const plan = staffPlan(users.filter(u => rows.has(u.id)), u => differ(u, Object.fromEntries(NOTIFY.filter(k => /^(true|false)$/i.test(rows.get(u.id)[k] || '')).map(k => [k, TRUE(rows.get(u.id)[k])]))));
            plan.skipped = [...rows.values()].filter(r => !users.some(u => u.id === r.id)).map(r => ({title: r.name || r.email || r.id, reason: 'Not in Ghost, or the owner'}));
            return plan;
        }
        backup();
        return staffPlan(users, u => differ(u, {comment_notifications: o.mode === 'on', ...(o.others && Object.fromEntries(NOTIFY.slice(1).map(k => [k, false])))}));
    }
});

tool('Staff', 'delete-staff-users', 'Delete staff with no posts', 'Delete staff accounts that have no posts or pages. The owner and your own account are never deleted.', {
    needs: 'staff', danger: true,
    fields: [{k: 'roles', t: 'checks', l: 'Staff who are', o: ROLE_NAMES.map(r => [r, r]), d: []}, {k: 'domain', t: 'text', l: 'Only with this email domain', h: 'Such as example.com.'}],
    async plan(job, o) {
        need(o.roles, 'Tick at least one role.');
        if (!config.me) {
            fail('Connect with a staff access token first, so this tool knows which account is yours.');
        }
        const domain = emailDomain(o.domain);
        const reason = (u) => {
            if (isOwner(u)) {
                return 'The owner';
            }
            if (u.id === config.me.id) {
                return 'Your own account';
            }
            if (!(u.roles || []).some(r => o.roles.includes(r.name))) {
                return 'Has another role now';
            }
            if (domain && !lower(u.email).endsWith('@' + domain)) {
                return 'Has another email domain';
            }
            const n = u.count?.posts;
            return Number.isInteger(n) ? n > 0 && 'Has ' + plural(n, 'post or page') : 'Ghost did not say how many posts they have';
        };
        const users = await findStaff(job);
        const chosen = users.filter(u => (u.roles || []).some(r => o.roles.includes(r.name)));
        const plan = deletePlan('users', chosen.filter(u => !reason(u)), u => u.email + ' · ' + roleOf(u), reason);
        plan.skipped = chosen.filter(reason).map(u => ({title: u.name, reason: reason(u)}));
        plan.found = users.length;
        plan.note = 'Deleted staff accounts cannot be brought back with Undo.';
        return plan;
    }
});

tool('Staff', 'update-staff-bio', 'Add staff bios from a CSV', 'Fill in empty staff bios from a spreadsheet. Existing bios are kept.', {
    needs: 'staff',
    fields: [F.csv('CSV file', 'Columns: slug, bio. Ghost allows up to 250 characters for a bio.'), {k: 'domain', t: 'text', l: 'Match by email at this domain', h: 'Optional. With example.com, the slug "sam" means sam@example.com.'}],
    async plan(job, o) {
        const rows = needColumns(csvRows(o), ['slug', 'bio']);
        const domain = emailDomain(o.domain);
        const users = await findStaff(job);
        const plan = {items: [], skipped: [], found: rows.length};
        const long = [];
        const missing = [];
        const seen = new Set();
        rows.forEach((row, i) => {
            const user = row.slug && users.find(u => (domain ? lower(u.email) === lower(row.slug) + '@' + domain : u.slug === row.slug));
            const skip = reason => plan.skipped.push({title: row.slug || 'Row ' + (i + 2), reason});
            if (!row.slug || !row.bio) {
                skip(row.slug ? 'The bio is empty' : 'No slug');
            } else if (!user) {
                missing.push(pick(row, ['slug', 'bio']));
                skip('No staff member found');
            } else if (user.bio?.trim() || seen.has(user.id)) {
                skip(seen.has(user.id) ? 'In the CSV more than once; only the first row is used' : 'Already has a bio');
            } else if (row.bio.length > 250) {
                long.push({slug: row.slug, bio: row.bio, length: row.bio.length});
                skip('The bio has ' + row.bio.length + ' characters, and the limit is 250');
            } else {
                seen.add(user.id);
                plan.items.push({title: user.name, link: staffLink(user), detail: short(row.bio, 160), run: j => edit(j, 'users', user.id, u => (u.bio?.trim() ? null : {bio: row.bio}))});
            }
        });
        if (long.length) {
            job.file('bios-too-long.csv', toCSV(long));
        }
        if (missing.length) {
            job.file('bios-not-found.csv', toCSV(missing));
        }
        return plan;
    }
});

// ----- Files

const megabytes = value => (Number(value) > 0 ? Number(value) * 1000000 : fail('The size must be more than 0.'));
const sizeText = n => (n >= 1e6 ? (n / 1e6).toFixed(1) + ' MB' : Math.max(1, Math.round(n / 1000)) + ' KB');
const MAX_ZIP = {k: 'max', t: 'number', l: 'Largest size of each zip, in MB', d: 100, min: 1, h: 'Counts the files before they are compressed. A single bigger file gets its own zip.'};
function zipChunks(job, files, base, max, pad) {
    const chunks = chunkFiles(files, max);
    chunks.forEach((files_, i) => {
        job.check();
        job.status('Writing zip ' + (i + 1) + ' of ' + chunks.length);
        job.file(base + '_' + pad(i, chunks.length) + '.zip', path => writeZip(path, files_));
    });
    return {items: [], done: true, found: files.length, note: plural(files.length, 'file') + ' (' + sizeText(files.reduce((n, f) => n + f.size, 0)) + ') in ' + plural(chunks.length, 'zip') + '.'};
}

tool('Files', 'zip-create', 'Create zips from a folder', 'Turn a folder of images into zips that are small enough to import into Ghost.', {
    writes: false, offline: true,
    fields: [{k: 'files', t: 'folder', l: 'Folder', req: true}, MAX_ZIP, {k: 'inside', t: 'text', l: 'Folder name inside the zip', d: 'images', h: 'Ghost imports pictures from a folder called images.'}],
    async plan(job, o) {
        const max = megabytes(o.max);
        const inside = String(o.inside || '').trim().replace(/^\/+|\/+$/g, '');
        if (inside.split('/').includes('..')) {
            fail('The folder name inside the zip is not valid.');
        }
        const files = need(o.files, 'Choose a folder with files in it.').map((f) => {
            const parts = f.name.split('/');
            return {root: parts[0], path: parts.slice(1).join('/') || parts[0], size: f.size, from: f.path};
        }).filter(f => !isHidden(f.path)).sort((a, b) => (a.path < b.path ? -1 : 1));
        need(files, 'That folder only has hidden files.');
        return zipChunks(job, files.map(f => ({name: (inside ? inside + '/' : '') + f.path, size: f.size, data: () => readFileSync(f.from)})), files[0].root, max, i => String(i));
    }
});

tool('Files', 'zip-split', 'Split a zip', 'Split one large zip into smaller ones, keeping its folders.', {
    writes: false, offline: true, fields: [{k: 'zip', t: 'file', accept: '.zip', l: 'Zip file', req: true}, MAX_ZIP],
    async plan(job, o) {
        const file = need(o.zip, 'Choose a zip file first.');
        const max = megabytes(o.max);
        const zip = readZip(file.path);
        try {
            const entries = zip.entries.filter(e => !isHidden(e.name) && !e.name.startsWith('__MACOSX/'));
            need(entries, 'There are no files in that zip.');
            entries.forEach(e => e.data()); // stop if anything in it is damaged
            return zipChunks(job, entries, file.name.replace(/\.zip$/i, ''), max, (i, n) => String(i + 1).padStart(String(n).length, '0'));
        } finally {
            zip.close();
        }
    }
});

tool('Files', 'json-split', 'Split a Ghost export', 'Split a large Ghost export into smaller files that each work on their own.', {
    writes: false, offline: true, fields: [F.json, {k: 'max', t: 'number', l: 'Posts in each file', d: 500, min: 1}],
    async plan(job, o) {
        const max = whole(o.max, 'Posts in each file', 1);
        const {data, meta} = readExport(o.json);
        const links = {posts_authors: groupBy(data.posts_authors, 'post_id'), posts_tags: groupBy(data.posts_tags, 'post_id'), posts_meta: groupBy(data.posts_meta, 'post_id')};
        const chunks = chunk(data.posts, max);
        const base = o.json.name.replace(/\.json$/i, '');
        chunks.forEach((posts, i) => {
            const part = Object.fromEntries(Object.entries(links).map(([k, map]) => [k, posts.flatMap(p => map.get(p.id) || [])]));
            const authors = new Set(part.posts_authors.map(r => r.author_id));
            const tags = new Set(part.posts_tags.map(r => r.tag_id));
            job.file(base + '-posts-' + String(i).padStart(String(chunks.length).length + 1, '0') + '.json', wrapExport({
                posts, ...part, ...pick(data, ['roles', 'roles_users']), tags: (data.tags || []).filter(t => tags.has(t.id)), users: (data.users || []).filter(u => authors.has(u.id))
            }, meta));
        });
        return {items: [], done: true, found: data.posts.length, note: plural(data.posts.length, 'post') + ' in ' + plural(chunks.length, 'file') + '.'};
    }
});

const CLEAN_OUT = ['settings', 'custom_theme_settings', 'newsletters', 'products', 'offers', 'benefits', 'products_benefits', 'posts_products', 'offer_redemptions', 'stripe_products', 'stripe_prices', 'snippets'];
tool('Files', 'json-clean', 'Clean a Ghost export', 'Remove settings, tiers and unused staff from an export, and match its staff to accounts on your blog, so it imports cleanly.', {
    writes: false, offline: true,
    fields: [
        F.json,
        {k: 'keep', t: 'checks', l: 'Keep', o: [['post', 'Posts'], ['page', 'Pages']], d: ['post', 'page']},
        {k: 'match', t: 'check', l: 'Match staff to this blog by email', d: true},
        {k: 'edits', t: 'area', l: 'Change staff by hand', h: 'Optional. One person per line: current email or ID, new ID, new name, new slug, new email. Leave a part empty to keep it.'}
    ],
    async plan(job, o) {
        const {data: all, meta} = readExport(o.json, ['posts', 'users']);
        need(o.keep, 'Keep posts, pages or both.');
        const data = {...all};
        CLEAN_OUT.forEach(k => delete data[k]);
        data.posts = data.posts.filter(p => o.keep.includes(p.type || (p.page ? 'page' : 'post')));
        const ids = new Set(data.posts.map(p => p.id));
        ['posts_meta', 'posts_tags', 'posts_authors'].filter(k => data[k]).forEach((k) => {
            data[k] = data[k].filter(r => ids.has(r.post_id));
        });
        data.users = data.users.map(u => ({...u, id: u.id || 'temp-id-' + randomBytes(6).toString('hex')}));
        const writes = new Map();
        const add = (id, n = 1) => id && writes.set(id, (writes.get(id) || 0) + n);
        (data.posts_authors || []).forEach(r => add(r.author_id));
        data.posts.filter(() => !data.posts_authors).forEach(p => add(p.author_id));

        const removed = new Set();
        const edits = new Map();
        const items = [];
        const who = u => (u.name || u.slug) + (u.email ? ' (' + u.email + ')' : '');
        data.users.filter(u => !writes.has(u.id)).forEach(u => items.push({
            title: who(u), tag: 'remove', detail: 'Remove: no posts in this file', async run() {
                removed.add(u.id);
            }
        }));
        const change = (u, to, why) => items.push({
            title: who(u), tag: 'change', detail: why + ': ' + Object.keys(to).filter(k => to[k] !== u[k]).map(k => k + ' ' + short(u[k]) + ' → ' + short(to[k])).join(' · '), async run() {
                edits.set(u.id, {...(edits.get(u.id) || {}), ...to});
            }
        });
        if (o.match) {
            if (!config) {
                fail('Connect to your blog to match staff, or turn that off.');
            }
            const live = new Map((await browse('users', {}, job)).map(u => [lower(u.email), u]));
            data.users.filter(u => live.has(lower(u.email))).forEach((u) => {
                const to = pick(live.get(lower(u.email)), ['id', 'name', 'slug', 'email']);
                if (Object.keys(to).some(k => to[k] !== u[k])) {
                    change(u, to, 'Match');
                }
            });
        }
        String(o.edits || '').split(/\r?\n/).filter(l => l.trim()).forEach((line) => {
            const [key, id, name, slug, email] = line.split(',').map(v => v.trim());
            const user = data.users.find(u => u.id === key || lower(u.email) === lower(key)) || fail('No staff member in the file with the email or ID "' + key + '".');
            change(user, Object.fromEntries(Object.entries({id, name, slug, email}).filter(([, v]) => v)), 'By hand');
        });
        items.push({title: 'Write the cleaned file', detail: plural(data.posts.length, 'post or page'), async run(j) {
            const idOf = id => edits.get(id)?.id || id;
            const users = data.users.filter(u => !removed.has(u.id)).map(u => ({...u, ...edits.get(u.id)}));
            if (new Set(users.map(u => u.id)).size !== users.length) {
                throw new Error('Two staff members would have the same ID');
            }
            j.file(o.json.name.replace(/\.json$/i, '') + '_clean.json', wrapExport({
                ...data, users,
                posts: data.posts.map(p => ({...p, ...(p.author_id && {author_id: idOf(p.author_id)})})),
                ...(data.posts_authors && {posts_authors: data.posts_authors.map(r => ({...r, author_id: idOf(r.author_id)}))}),
                ...(data.roles_users && {roles_users: data.roles_users.filter(r => !removed.has(r.user_id)).map(r => ({...r, user_id: idOf(r.user_id)}))})
            }, meta));
        }});
        return {items, found: all.posts.length, note: 'Removed: ' + (CLEAN_OUT.filter(k => k in all).join(', ') || 'no settings or tiers were in the file') + '.', button: 'Create the file'};
    }
});

const ASSET_KEYS = ['src', 'feature_image', 'profile_image', 'cover_image', 'header_image', 'og_image', 'twitter_image', 'thumbnailSrc', 'customThumbnailSrc', 'productImageSrc'];
const ASSET_TEXT = ['html', 'lexical', 'mobiledoc', 'codeinjection_head', 'codeinjection_foot'];
const ASSET_SETTINGS = ['logo', 'cover_image', 'icon', 'og_image', 'twitter_image', 'portal_button_icon'];
const ASSET_BLOCKED = [
    /^images\.unsplash\.com$/, /^www\.gravatar\.com$/, /(^|\.)cdninstagram\.com$/, /^(www\.)?instagram\.com$/, /(^|\.)fbcdn\.net$/, /^(www\.)?facebook\.com$/, /(^|\.)ytimg\.com$/,
    /^(www\.)?(youtube\.com|youtu\.be)$/, /(^|\.)(twitter|x|twimg)\.com$/, /^(www\.)?amazon\.[a-z.]{2,}$/, /(^|\.)media-amazon\.com$/, /^(www\.)?ebay\.[a-z.]{2,}$/, /^i\.ebayimg\.com$/, /^(www\.)?etsy\.[a-z.]{2,}$/, /^i\.etsystatic\.com$/
];
const ASSET_TOKEN = /(?:https?:\/\/|__GHOST_URL__\/content\/(?:images|media|files)\/)[^\s"'<>\\)]+/gi;

tool('Files', 'fetch-assets', 'Download media for a Ghost export', 'Find the images, audio, video and files that a Ghost export loads from the web. Download them into a zip with an updated export, ready to import.', {
    writes: false, offline: true,
    fields: [
        F.json,
        {k: 'site', t: 'text', l: 'Address of the blog the export came from', h: 'Optional. Also downloads the files stored on that blog.'},
        {k: 'limit', t: 'number', l: 'Skip files larger than, in MB', h: 'Leave empty for no limit.'}
    ],
    async plan(job, o) {
        const {json, data} = readExport(o.json);
        const site = cleanUrl(o.site);
        if (site && !(/^https?:\/\//.test(site) && URL.canParse(site))) {
            fail('The blog address must start with https://');
        }
        const limit = o.limit ? megabytes(o.limit) : Infinity;
        const web = (raw) => {
            const text = raw.replace(/&amp;/g, '&');
            return text.startsWith('__GHOST_URL__') ? site && site + text.slice(13) : text.startsWith('//') ? 'https:' + text : text.startsWith('/') ? site && site + text : text;
        };
        const usable = (raw, inText) => {
            const url = web(raw);
            if (!url || !URL.canParse(url) || !/^https?:/.test(url)) {
                return null;
            }
            const u = new URL(url);
            const own = raw.startsWith('__GHOST_URL__') || (raw.startsWith('/') && !raw.startsWith('//'));
            return !own && (ASSET_BLOCKED.some(b => b.test(u.hostname)) || (inText && !/\.[a-z0-9]+$/i.test(u.pathname))) ? null : url;
        };
        // Visits every address in the export. `fn` gets the address and returns its replacement.
        const visit = (fn) => {
            const inText = text => text.replace(ASSET_TOKEN, (token) => {
                const raw = tidyUrl(token);
                return usable(raw, true) ? fn(raw) + token.slice(raw.length) : token;
            });
            const alone = v => (typeof v === 'string' && v && usable(v, false) ? fn(v) : v);
            const row = (r) => {
                ASSET_TEXT.filter(k => typeof r[k] === 'string').forEach((k) => {
                    r[k] = inText(r[k]);
                });
                ASSET_KEYS.filter(k => r[k]).forEach((k) => {
                    r[k] = alone(r[k]);
                });
            };
            ['posts', 'posts_meta', 'tags', 'users', 'newsletters', 'snippets'].forEach(k => (data[k] || []).forEach(row));
            (data.settings || []).filter(s => typeof s.value === 'string').forEach((s) => {
                if (/^codeinjection_/.test(s.key)) {
                    s.value = inText(s.value);
                } else if (ASSET_SETTINGS.includes(s.key) && s.value.includes('/')) {
                    s.value = alone(s.value);
                } else if (/navigation$/.test(s.key) && Array.isArray(parsed(s.value))) {
                    s.value = JSON.stringify(parsed(s.value).map(l => (l?.icon ? {...l, icon: alone(l.icon)} : l)));
                }
            });
            (data.custom_theme_settings || []).filter(s => s.type === 'image').forEach((s) => {
                s.value = alone(s.value);
            });
        };
        const found = new Map();
        visit((raw) => {
            found.set(web(raw), (found.get(web(raw)) || 0) + 1);
            return raw;
        });
        const stored = new Map(); // address → path in the zip
        const files = [];
        const taken = new Set();
        const plan = {
            found: found.size, button: 'Download and create the zip',
            items: [...found].map(([url, uses]) => ({
                title: short(url, 140), link: url, detail: 'Used ' + plural(uses, 'time'),
                async run() {
                    const {data: bytes, mime, ext} = await download(url, limit);
                    const u = new URL(url);
                    const clean = part => decodeURIComponentSafe(part).normalize('NFKD').replace(/[^\w-]+/g, '-').replace(/^-+|-+$/g, '');
                    const folders = [u.host, ...u.pathname.split('/').slice(1, -1)].map(clean).filter(Boolean);
                    const last = u.pathname.split('/').pop();
                    const base = [clean(last.replace(/\.[^.]*$/, '')), clean(u.search.slice(1))].filter(Boolean).join('-').slice(-150) || 'file';
                    let path;
                    for (let n = 1; !path || taken.has(path.toLowerCase()); n += 1) {
                        path = 'content/' + folderFor(mime) + '/' + [...folders, base + (n > 1 ? '-' + n : '') + '.' + ext].join('/').slice(-220);
                    }
                    taken.add(path.toLowerCase());
                    const local = join(TMP, randomUUID());
                    writeFileSync(local, bytes);
                    stored.set(url, path);
                    files.push({name: path, size: bytes.length, data: () => readFileSync(local)});
                    return {note: sizeText(bytes.length)};
                }
            }))
        };
        plan.after = (j) => {
            visit(raw => (stored.has(web(raw)) ? '__GHOST_URL__/' + stored.get(web(raw)) : raw));
            const out = Buffer.from(JSON.stringify(json, null, 4));
            const base = o.json.name.replace(/\.json$/i, '');
            j.file(base + '-with-media.zip', path => writeZip(path, [{name: base + '.json', size: out.length, data: () => out}, ...files]));
            j.log('Addresses of files that could not be downloaded were left as they were.');
        };
        return plan;
    }
});
function decodeURIComponentSafe(text) {
    try {
        return decodeURIComponent(text);
    } catch {
        return text;
    }
}

// ----- Demo content

const LOREM = ('ad adipisicing aliqua aliquip amet anim aute cillum commodo consectetur consequat culpa cupidatat deserunt do dolor dolore duis ea eiusmod elit enim esse est et eu ex excepteur '
    + 'exercitation fugiat id in incididunt ipsum irure labore laboris laborum lorem magna minim mollit nisi non nostrud nulla occaecat officia pariatur proident qui quis reprehenderit '
    + 'sint sit sunt tempor ullamco ut velit veniam voluptate').split(' ');
const between = (min, max) => min + Math.floor(Math.random() * (max - min + 1));
const words = n => Array.from({length: n}, () => LOREM[between(0, LOREM.length - 1)]).join(' ');
const capital = text => text.charAt(0).toUpperCase() + text.slice(1);
const titled = text => text.split(' ').map(capital).join(' ');
const sentence = (r = {}) => capital(words(between(r.wordMin || 5, r.wordMax || 15))) + '.';
const sentences = (n, r) => Array.from({length: n}, () => sentence(r)).join(' ');

const text = (t, format = 0) => ({type: 'extended-text', detail: 0, format, mode: 'normal', style: '', text: t, version: 1});
const block = (type, children, more = {}) => ({type, children, direction: 'ltr', format: '', indent: 0, version: 1, ...more});
const L = {
    p: (...kids) => block('paragraph', kids.map(k => (typeof k === 'string' ? text(k) : k))),
    h: (t, tag = 'h2') => block('extended-heading', [text(t)], {tag}),
    link: (t, url) => block('link', [text(t)], {rel: null, target: null, title: null, url}),
    list: (items, ordered = false) => block('list', items.map((kids, i) => block('listitem', [kids].flat().map(k => (typeof k === 'string' ? text(k) : k)), {value: i + 1})), {listType: ordered ? 'number' : 'bullet', tag: ordered ? 'ol' : 'ul', start: 1}),
    card: (type, more = {}) => ({type, version: 1, ...more}),
    image: (img, alt, caption = '', more = {}) => ({type: 'image', version: 1, src: img.url, width: img.width, height: img.height, title: '', alt, caption, cardWidth: 'regular', href: '', ...more}),
    doc: children => JSON.stringify({root: {type: 'root', children, direction: 'ltr', format: '', indent: 0, version: 1}})
};
const readTime = (o) => {
    if (!o.after && !o.before) {
        return null;
    }
    const from = Date.parse(day(o.after, 'The first date') + 'T00:00:00Z');
    const to = o.before ? Date.parse(day(o.before, 'The last date') + 'T23:59:59Z') : Math.max(Date.now(), from + 86399000);
    if (from > to) {
        fail('The first date must be before the last date.');
    }
    if (o.status !== 'published') {
        return {from, to};
    }
    return from <= Date.now() ? {from, to: Math.min(to, Date.now())} : fail('Published posts cannot have a date in the future.');
};
const RANGE = [{k: 'after', t: 'date', l: 'First publish date', h: 'Leave both empty to use the current time.'}, {k: 'before', t: 'date', l: 'Last publish date'}];

tool('Demo content', 'random-posts', 'Create random posts', 'Fill a test site with placeholder posts.', {
    warn: 'This is for test sites. On a live blog, visitors would see these posts.',
    fields: [
        {k: 'count', t: 'number', l: 'How many posts', d: 10, min: 1, max: 1000},
        {k: 'status', t: 'select', l: 'Status', o: [['published', 'Published'], ['draft', 'Draft'], ['scheduled', 'Scheduled']], d: 'published', h: 'Scheduled posts need future dates.'},
        {k: 'visibility', t: 'select', l: 'Who can read them', o: [['public', 'Public'], ['members', 'Members only'], ['paid', 'Paid members only']], d: 'public'},
        {k: 'tags', t: 'picker', src: 'tags', key: 'name', multi: true, free: true, l: 'Tags', d: ['#gctools']}, {k: 'authors', t: 'picker', src: 'authors', multi: true, l: 'Authors'}, ...RANGE,
        ...[['titleMin', 'Shortest title, in words', 3], ['titleMax', 'Longest title, in words', 8], ['content', 'Length of each post', 10]].map(([k, l, d]) => ({k, t: 'number', l, d, min: 1, adv: true})),
        {k: 'unit', t: 'select', l: 'Length is in', o: [['paragraphs', 'Paragraphs'], ['sentences', 'Sentences'], ['words', 'Words']], d: 'paragraphs', adv: true},
        ...[['paraMin', 'Fewest sentences in a paragraph', 3], ['paraMax', 'Most sentences in a paragraph', 7], ['wordMin', 'Fewest words in a sentence', 3], ['wordMax', 'Most words in a sentence', 15]].map(([k, l, d]) => ({k, t: 'number', l, d, min: 1, adv: true}))
    ],
    async plan(job, o) {
        const total = whole(o.count, 'How many posts', 1, 1000);
        const n = Object.fromEntries(['titleMin', 'titleMax', 'content', 'paraMin', 'paraMax', 'wordMin', 'wordMax'].map(k => [k, whole(o[k], 'Each length', 1, 5000)]));
        if (n.titleMin > n.titleMax || n.paraMin > n.paraMax || n.wordMin > n.wordMax) {
            fail('A smallest length is larger than its largest length.');
        }
        const range = readTime(o);
        if (o.status === 'scheduled' && !(range && range.from > Date.now())) {
            fail('Scheduled posts need a first publish date in the future.');
        }
        const tags = await newTagRefs(o.tags);
        const people = (await browse('users')).filter(u => list(o.authors).includes(u.slug)).map(authorRef);
        return {
            found: total,
            items: Array.from({length: total}, () => {
                const paragraphs = o.unit === 'words' ? [capital(words(n.content)) + '.'] : o.unit === 'sentences' ? [sentences(n.content, n)] : Array.from({length: n.content}, () => sentences(between(n.paraMin, n.paraMax), n));
                const title = titled(words(between(n.titleMin, n.titleMax)));
                const at = range ? new Date(between(range.from, range.to)).toISOString() : null;
                return {
                    title, detail: capital(o.status) + (at ? ' · ' + at.slice(0, 10) : ''),
                    run: async j => ({link: (await create(j, 'posts', {
                        title, status: o.status, visibility: o.visibility, custom_excerpt: sentences(2, n).slice(0, 300), lexical: L.doc(paragraphs.map(p => L.p(p))), tags,
                        ...(people.length && {authors: people}), ...(at && {published_at: at})
                    })).url})
                };
            })
        };
    }
});

// Placeholder pictures and media. If the download or upload fails, the post links to the original.
function placeholders(job) {
    const cache = new Map();
    const once = (key, make) => cache.get(key) || cache.set(key, make()).get(key);
    const keep = async (kind, url, name, more) => {
        try {
            const {data, mime} = await download(url);
            return {url: await upload(kind, name, data, mime, more)};
        } catch (err) {
            job.log('Linked to ' + url + ' instead of uploading it: ' + err.message, 'warn');
            return {url};
        } finally {
            await sleep(250);
        }
    };
    return {
        image: (key, width = 1200, height = 800) => once(key, async () => ({...await keep('images', 'https://picsum.photos/seed/' + encodeURIComponent(key) + '/' + width + '/' + height + '.jpg', key + '.jpg', {ref: key}), width, height})),
        media: type => once(type, async () => ({...await keep('media', 'https://lorem.media/' + type, type === 'audio' ? 'audio.mp3' : 'video.mp4', {purpose: type}), mime: type === 'audio' ? 'audio/mpeg' : 'video/mp4'})),
        file: () => once('file', async () => {
            const bytes = Buffer.from('Placeholder document made by Ghost Admin Tools.\n');
            return {url: await upload('files', 'placeholder.txt', bytes, 'text/plain'), size: bytes.length};
        })
    };
}

async function styleGuide(get, withPreview) {
    const kids = [];
    const add = (...nodes) => kids.push(...nodes);
    const img = async (key, w, h) => get.image('sg-' + key, w, h);
    add(L.p('This post shows every kind of content the Ghost editor can make, so you can check how a theme handles each one.'));
    add(L.h('Typography'), ...[2, 3, 4, 5, 6].map(n => L.h('Heading level ' + n, 'h' + n)), L.p(sentences(3)));
    add(L.h('Inline formatting', 'h3'), L.p(
        'This paragraph shows ', text('bold', 1), ', ', text('italic', 2), ', ', text('bold italic', 3), ', ', text('strikethrough', 4), ', ', text('underline', 8), ', ', text('inline code', 16), ', ',
        text('highlighted', 128), ', super', text('script', 64), ', sub', text('script', 32), ', and a ', L.link('link', 'https://ghost.org'), '.'
    ));
    add(L.h('Quotes', 'h3'), block('quote', [text(sentences(2))]), block('aside', [text(sentences(1))]));
    add(L.h('Lists', 'h3'), L.list([['An item with a ', L.link('link', 'https://ghost.org')], 'An item with a list inside', L.list(['First inner item', 'Second inner item']), 'The last item']), L.list(['First', 'Second', 'Third'], true));
    add(L.h('Tables', 'h3'), L.card('markdown', {markdown: '| Plan | Price | Best for |\n| --- | --- | --- |\n| Free | $0 | Trying things out |\n| Pro | $9 | Growing publications |\n| Business | $25 | Teams & scale |'}));
    add(L.h('Media'));
    for (const [width, w, h] of [['regular', 1200, 800], ['wide', 1600, 900], ['full', 2000, 1000]]) {
        add(L.image(await img('image-' + width, w, h), capital(width) + ' width image', capital(width) + ' width', {cardWidth: width}));
    }
    add(L.image(await img('image-linked'), 'Linked image', 'This image links to ghost.org', {href: 'https://ghost.org'}));
    for (const [key, alt] of [['nocaption', 'Image without a caption'], ['adj-a', 'First of two images in a row'], ['adj-b', 'Second of two images in a row']]) {
        add(L.image(await img('image-' + key), alt));
    }
    const gallery = [];
    for (let i = 0; i < 6; i += 1) {
        const {url, width, height} = await img('gallery-' + i);
        gallery.push({fileName: 'gallery-' + i + '.jpg', row: Math.floor(i / 3), width, height, src: url, caption: ''});
    }
    add(L.h('Gallery', 'h3'), L.card('gallery', {caption: 'Two rows of images', images: gallery}));
    const [audio, video, file] = [await get.media('audio'), await get.media('video'), await get.file()];
    add(L.h('Audio', 'h3'), L.card('audio', {src: audio.url, title: 'Placeholder audio', duration: 0, mimeType: audio.mime, thumbnailSrc: ''}));
    add(L.h('Video', 'h3'), L.card('video', {
        src: video.url, caption: 'Placeholder video', fileName: 'video.mp4', mimeType: video.mime, width: 1280, height: 720, duration: 0, thumbnailSrc: '', customThumbnailSrc: '',
        thumbnailWidth: 1280, thumbnailHeight: 720, cardWidth: 'regular', loop: false
    }));
    add(L.h('File download', 'h3'), L.card('file', {src: file.url, fileTitle: 'Placeholder document', fileCaption: 'A file to download', fileName: 'placeholder.txt', fileSize: file.size}));
    add(L.h('Cards'), L.h('Headers', 'h3'));
    const header = (heading, subheading, buttonText, more) => ({
        type: 'header', version: 2, size: 'small', style: 'dark', buttonEnabled: true, buttonUrl: '#/portal/signup', buttonText, header: heading, subheader: subheading, backgroundImageSrc: '', accentColor: '#FF1A75',
        alignment: 'center', backgroundColor: '#000000', backgroundImageWidth: null, backgroundImageHeight: null, backgroundSize: 'cover', textColor: '#FFFFFF', buttonColor: '#ffffff', buttonTextColor: '#000000', layout: 'full', swapped: false, ...more
    });
    const back = await img('header-bg', 2000, 1000);
    add(
        header('Dark header', 'A full-width header with a button', 'Get started'),
        header('Light header', 'The same card on a light background', 'Subscribe', {style: 'light', backgroundColor: '#ffffff', textColor: '#000000', buttonColor: '#000000', buttonTextColor: '#ffffff'}),
        header('Accent header', 'Using the accent color of the site', 'Join', {style: 'accent', backgroundColor: 'accent'}),
        header('Header with an image', 'Text over a picture', 'Read more', {style: 'image', size: 'large', backgroundImageSrc: back.url, backgroundImageWidth: back.width, backgroundImageHeight: back.height})
    );
    add(L.h('Callouts', 'h3'), ...['grey', 'white', 'blue', 'green', 'yellow', 'red', 'pink', 'purple'].map(c => L.card('callout', {calloutEmoji: '💡', calloutText: capital(c) + ' callout. ' + sentence(), backgroundColor: c})), L.card('callout', {calloutEmoji: '', calloutText: 'Callout with no emoji. ' + sentence(), backgroundColor: 'blue'}));
    add(L.h('Toggles', 'h3'), ...['When should I use toggles?', 'What goes inside one?'].map(heading => L.card('toggle', {heading, content: '<p>' + sentences(2) + '</p>'})));
    add(L.h('Bookmark', 'h3'), L.card('bookmark', {
        url: 'https://ghost.org', caption: '',
        metadata: {url: 'https://ghost.org', title: 'Ghost', description: 'An open source blog and newsletter platform.', icon: '', thumbnail: (await img('bookmark-thumb')).url, author: 'Ghost Foundation', publisher: 'Ghost'}
    }));
    add(L.h('Buttons', 'h3'), ...['center', 'left'].map(alignment => L.card('button', {buttonText: capital(alignment) + ' button', buttonUrl: '#/portal/signup', alignment})));
    const product = await img('product');
    add(L.h('Product', 'h3'), L.card('product', {
        productImageSrc: product.url, productImageWidth: product.width, productImageHeight: product.height, productTitle: 'Placeholder product', productDescription: sentences(2),
        productRatingEnabled: true, productStarRating: 5, productButtonEnabled: true, productButton: 'Buy now', productUrl: 'https://ghost.org'
    }));
    add(L.h('Signup', 'h3'), L.card('signup', {
        alignment: 'left', backgroundColor: '#F0F0F0', backgroundImageSrc: '', backgroundSize: 'cover', textColor: '#000000', buttonColor: 'accent', buttonTextColor: '#FFFFFF', buttonText: 'Subscribe',
        disclaimer: 'No spam. Unsubscribe anytime.', header: 'Sign up for our newsletter', layout: 'wide', subheader: sentence(), successMessage: 'Email sent! Check your inbox to complete your signup.', swapped: false, labels: []
    }));
    add(L.h('Embed', 'h3'), L.card('embed', {
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', embedType: 'video', caption: 'An embedded video', metadata: {},
        html: '<iframe width="480" height="270" src="https://www.youtube.com/embed/dQw4w9WgXcQ" frameborder="0" allow="autoplay; encrypted-media; picture-in-picture" allowfullscreen></iframe>'
    }));
    add(L.h('Code', 'h3'), L.card('codeblock', {code: 'function greet(name) {\n  return "Hello, " + name;\n}', language: 'javascript', caption: 'A JavaScript example'}));
    const everyone = 'status:free,status:-free';
    add(L.h('Call to action', 'h3'), L.card('call-to-action', {
        layout: 'minimal', alignment: 'left', textValue: '<p>' + sentence() + '</p>', showButton: true, showDividers: true, buttonText: 'Learn more', buttonUrl: 'https://ghost.org', buttonColor: '#000000', buttonTextColor: '#ffffff',
        hasSponsorLabel: true, sponsorLabel: '<p><span style="white-space: pre-wrap;">SPONSORED</span></p>', backgroundColor: 'grey', linkColor: 'text', imageUrl: '', imageWidth: null, imageHeight: null,
        visibility: {web: {nonMember: true, memberSegment: everyone}, email: {memberSegment: everyone}}
    }));
    add(L.h('Markdown', 'h3'), L.card('markdown', {markdown: 'You can also write in **Markdown**, with _emphasis_, `code`, and [links](https://ghost.org).'}));
    add(L.h('HTML', 'h3'), L.card('html', {html: '<div style="padding:1rem;border:1px solid #ddd;border-radius:6px;">A custom HTML card.</div>'}));
    add(L.h('Email-only cards'), L.p('The next two cards only appear in emails, not on the website.'), L.card('email', {html: '<p>This only appears in the email version of this post.</p>'}));
    add(L.card('email-cta', {alignment: 'left', buttonText: 'Upgrade', buttonUrl: '#/portal/signup', html: '<p>Only free members see this in the email.</p>', segment: 'status:free', showButton: true, showDividers: true}));
    add(L.h('Edge cases'), L.h('Divider', 'h3'), L.p(sentences(2)), L.card('horizontalrule'), L.p(sentences(2)));
    add(L.h('A deliberately long heading that should wrap neatly over several lines on narrow screens without breaking the layout', 'h3'));
    add(L.p('Supercalifragilisticexpialidocious-pneumonoultramicroscopicsilicovolcanoconiosis-antidisestablishmentarianism'));
    if (withPreview) {
        add(L.h('Public preview', 'h3'), L.p(sentences(2)), L.card('paywall'), L.p(sentences(2)));
    }
    return L.doc(kids);
}

const on = (k, l, d = true, more = {}) => ({k, t: 'check', l, d, ...more});
tool('Demo content', 'seed-demo', 'Build a demo site', 'Fill an empty test site with posts, images, tags, an About page, a style guide and a menu.', {
    warn: 'This is for test sites. It replaces your About page, your style-guide post and your main menu if you leave those on.',
    fields: [
        {k: 'count', t: 'number', l: 'How many posts', d: 10, min: 0, max: 200},
        {k: 'status', t: 'select', l: 'Status', o: [['published', 'Published'], ['draft', 'Draft']], d: 'published'},
        {k: 'visibility', t: 'select', l: 'Who can read them', o: [['public', 'Public'], ['members', 'Members only'], ['paid', 'Paid members only']], d: 'public'}, ...RANGE,
        {k: 'features', t: 'number', l: 'Posts with a feature image, in percent', d: 100, min: 0, max: 100},
        on('cards', 'Put images inside some posts'), on('tags', 'Tag the posts'), on('about', 'Create or replace the About page'), on('guide', 'Create or replace the style guide post'), on('nav', 'Update the main menu', true, {h: 'Needs a staff access token.'}),
        on('addAuthor', 'Add a made-up author', false, {h: 'Needs a staff access token.'}),
        {k: 'authorName', t: 'text', l: 'Author name', d: 'Sam Example', show: {addAuthor: true}}, {k: 'authorEmail', t: 'text', l: 'Author email', h: 'Leave empty to make one up at example.com.', show: {addAuthor: true}},
        {k: 'authorRole', t: 'select', l: 'Author role', o: ['Contributor', 'Author', 'Editor', 'Administrator'].map(r => [r, r]), d: 'Contributor', show: {addAuthor: true}},
        {k: 'authorShare', t: 'number', l: 'Posts led by this author, in percent', d: 30, min: 0, max: 100, show: {addAuthor: true}},
        {k: 'content', t: 'number', l: 'Paragraphs in each post', d: 6, min: 2, max: 100, adv: true}, {k: 'maxCards', t: 'number', l: 'Most images inside a post', d: 3, min: 0, max: 3, adv: true},
        {k: 'extraTags', t: 'number', l: 'Extra random tags', d: 0, min: 0, max: 30, adv: true}, {k: 'collection', t: 'text', l: 'Tag for the "Collection" menu link', d: 'lorem', adv: true},
        on('navAuthor', 'Put an author link in the menu', true, {adv: true}), on('navCollection', 'Put a collection link in the menu', true, {adv: true})
    ],
    async plan(job, o) {
        const total = whole(o.count, 'How many posts', 0, 200);
        const features = whole(o.features, 'The feature image percentage', 0, 100);
        const paragraphs = whole(o.content, 'Paragraphs in each post', 2, 100);
        const range = readTime(o);
        const users = await findStaff(job);
        const owner = users.find(isOwner) || users[0];
        const settings = Object.fromEntries((await ghost('/settings/')).settings.map(s => [s.key, s.value]));
        const collection = lower(o.collection) || 'lorem';
        const pool = ['lorem', 'ipsum', 'dolor', 'sit', 'amet'];
        for (const target = pool.length + whole(o.extraTags, 'Extra random tags', 0, 30); pool.length < target;) {
            const name = words(2);
            if (!pool.includes(name)) {
                pool.push(name);
            }
        }
        const shuffle = items => items.map(v => [Math.random(), v]).sort((a, b) => a[0] - b[0]).map(([, v]) => v);
        const state = {author: null};
        let get;
        const pictures = j => (get ||= placeholders(j));
        const items = [];
        const authors = lead => (state.author && lead ? {authors: [authorRef(state.author), authorRef(owner)]} : {authors: [authorRef(owner)]});
        if (o.addAuthor) {
            const name = String(o.authorName || '').trim() || 'Sam Example';
            const slug = lower(name).normalize('NFKD').replace(/[^\w\s-]/g, '').trim().replace(/[\s_]+/g, '-') || 'sam-example';
            const email = lower(o.authorEmail) || slug + '@example.com';
            const same = users.find(u => u.slug === slug || lower(u.email) === email);
            state.author = same || null;
            if (!same) {
                items.push({title: 'Author: ' + name, detail: email + ' · ' + o.authorRole, async run(j) {
                    const person = {id: randomBytes(12).toString('hex'), name, slug, email, roles: [o.authorRole], profile_image: (await pictures(j).image('author-' + slug, 500, 500)).url, bio: sentence()};
                    const file = JSON.stringify({meta: {exported_on: Date.now(), version: '5.0.0'}, data: {users: [person]}});
                    const form = new FormData();
                    form.append('importfile', new Blob([file], {type: 'application/json'}), 'author.json');
                    try {
                        await ghost('/db/', {method: 'POST', body: form});
                    } catch (err) {
                        if (err.status === 403) {
                            j.file('author-import.json', file);
                            throw new Error('This needs a staff access token. You can also import the file below in Ghost, under Settings > Import/Export');
                        }
                        throw err;
                    }
                    // Ghost finishes imports in the background, so give the author a moment to appear.
                    for (let tries = 0; tries < 60 && !state.author; tries += 1) {
                        await sleep(tries ? 500 : 0);
                        state.author = (await browse('users', {include: 'roles'})).find(u => lower(u.email) === email && u.roles?.length) || null;
                    }
                    if (!state.author) {
                        throw new Error('Ghost accepted the import, but the author has not appeared after 30 seconds. Check Settings > Staff in Ghost');
                    }
                    j.record({op: 'created', kind: 'users', id: state.author.id, title: name, updated_at: state.author.updated_at});
                }});
            }
        }
        const share = whole(o.authorShare, 'The author percentage', 0, 100);
        const leads = new Set(o.addAuthor ? shuffle(Array.from({length: total}, (_, i) => i)).slice(0, Math.round(total * share / 100)) : []);
        for (let i = 0; i < total; i += 1) {
            const title = titled(words(between(3, 8)));
            const slot = range && (range.to - range.from) / total;
            const at = range ? new Date(range.from + slot * i + Math.random() * slot).toISOString() : null;
            const tags = shuffle(pool).slice(0, between(1, 3));
            if (i % 2 === 0 && !tags.includes(collection)) {
                tags[tags.length - 1] = collection;
            }
            const picture = i * 100 / total < features;
            items.push({title, detail: [at?.slice(0, 10), o.tags && tags.join(', '), picture && 'feature image'].filter(Boolean).join(' · '), async run(j) {
                const kids = Array.from({length: paragraphs}, () => L.p(sentences(between(3, 7), {wordMin: 3, wordMax: 15})));
                if (o.cards) {
                    const dice = Math.random();
                    const n = Math.min(dice < 0.4 ? 0 : dice < 0.75 ? 1 : dice < 0.92 ? 2 : 3, whole(o.maxCards, 'Most images inside a post', 0, 3), paragraphs - 1);
                    const places = shuffle(Array.from({length: paragraphs - 1}, (_, p) => p + 1)).slice(0, n).sort((a, b) => b - a);
                    for (const [c, place] of places.entries()) {
                        kids.splice(place, 0, L.image(await pictures(j).image('post-' + i + '-img-' + c), words(3), titled(words(4))));
                    }
                }
                const post = await create(j, 'posts', {
                    title, status: o.status, visibility: o.visibility, custom_excerpt: sentences(2, {wordMin: 5, wordMax: 12}), lexical: L.doc(kids), ...authors(leads.has(i)), ...(at && {published_at: at}),
                    ...(o.tags && {tags: await newTagRefs(tags.map(titled))}),
                    ...(picture && {feature_image: (await pictures(j).image('post-' + i + '-feature', 1600, 900)).url, feature_image_alt: titled(words(3)), feature_image_caption: titled(words(4))})
                });
                return {link: post.url};
            }});
        }
        // Replaces the page or post if it exists, so running this twice does not make two of them.
        const upsert = async (j, kind, data) => {
            const old = (await browse(kind, {filter: 'slug:' + q(data.slug)}))[0];
            return {link: (old ? await edit(j, kind, old.id, () => data) : await create(j, kind, data)).url};
        };
        const has = async (kind, slug) => ((await browse(kind, {filter: 'slug:' + q(slug)})).length ? 'Replaces the one you have' : 'New');
        if (o.about) {
            items.push({title: 'About page', detail: await has('pages', 'about'), async run(j) {
                const kids = [L.p(sentences(3)), L.h('Our story'), L.p(sentences(4)), ...(o.cards ? [L.image(await pictures(j).image('about-inline'), 'About image', 'Placeholder image')] : []), L.h('What we do'), L.p(sentences(4))];
                return upsert(j, 'pages', {title: 'About', slug: 'about', status: 'published', lexical: L.doc(kids), ...(features && {feature_image: (await pictures(j).image('about-feature', 1600, 900)).url, feature_image_alt: 'About'})});
            }});
        }
        if (o.guide) {
            items.push({title: 'Style guide post', detail: await has('posts', 'style-guide'), async run(j) {
                return upsert(j, 'posts', {
                    title: 'Style Guide', slug: 'style-guide', status: o.status, visibility: 'public', custom_excerpt: 'Every kind of content the Ghost editor can make.',
                    lexical: await styleGuide(pictures(j), settings.members_signup_access !== 'none'), tags: await newTagRefs(['Style Guide', titled(collection)]),
                    authors: [authorRef(owner), ...(state.author ? [authorRef(state.author)] : [])],
                    ...(features && {feature_image: (await pictures(j).image('sg-feature', 1600, 900)).url, feature_image_alt: 'Style Guide', feature_image_caption: 'The style guide feature image'})
                });
            }});
        }
        if (o.nav) {
            const bare = url => (url === '/' ? '/' : String(url || '').replace(/\/+$/, ''));
            const menu = [
                {label: 'Home', url: '/'}, o.about && {label: 'About', url: '/about/'}, o.guide && {label: 'Style Guide', url: '/style-guide/'},
                o.navAuthor && {label: 'Author', url: '/author/' + owner.slug + '/'}, o.navCollection && {label: 'Collection', url: '/tag/' + collection.replace(/\s+/g, '-') + '/'}
            ].filter(Boolean);
            const mine = menu.slice();
            (parsed(settings.navigation) || []).filter(l => l?.url && !mine.some(m => bare(m.url) === bare(l.url) || lower(m.label) === lower(l.label))).forEach(l => menu.push({label: l.label, url: l.url}));
            items.push({title: 'Main menu', detail: menu.map(m => m.label).join(', '), async run(j) {
                j.record({op: 'edit', kind: 'settings', id: 'navigation', title: 'Main menu', before: {value: settings.navigation}});
                try {
                    await ghost('/settings/', {method: 'PUT', body: {settings: [{key: 'navigation', value: JSON.stringify(menu)}]}});
                } catch (err) {
                    throw err.status === 403 ? new Error('This needs a staff access token. You can also add these links in Ghost, under Settings > Navigation: ' + menu.map(m => m.label + ' ' + m.url).join(', ')) : err;
                }
                j.record({op: 'edited', kind: 'settings', id: 'navigation'});
            }});
        }
        return {items, found: items.length};
    }
});

// ----- Undo

function backupFiles() {
    if (!existsSync(BACKUPS)) {
        return [];
    }
    return readdirSync(BACKUPS).filter(f => /^[\w-]+\.jsonl$/.test(f)).sort().reverse().map((name) => {
        const head = parsed(readFileSync(join(BACKUPS, name), 'utf8').split('\n')[0]) || {};
        return {name, site: head.site, tool: TOOLS.find(t => t.id === head.tool)?.name || head.tool, date: head.date};
    });
}

tool('Undo', 'undo', 'Undo an earlier run', 'Put back what a tool changed or deleted, from the backup it saved.', {
    extra: true,
    warn: 'Deleted posts and tags come back as new copies with new IDs. Comments, view counts and email history do not come back. Deleted staff accounts cannot be restored.',
    fields: [{k: 'file', t: 'backup', l: 'Run to undo', req: true}],
    async plan(job, o) {
        const name = need(o.file, 'Choose a run to undo.');
        if (!backupFiles().some(f => f.name === name)) {
            fail('That backup no longer exists.');
        }
        const [head, ...records] = readFileSync(join(BACKUPS, name), 'utf8').split('\n').filter(Boolean).map(parsed);
        if (head.site !== config.url) {
            fail('That backup is from ' + head.site + ', and you are connected to ' + config.url + '.');
        }
        const finished = new Map(records.filter(r => ['edited', 'deleted'].includes(r?.op)).map(r => [r.kind + r.id, r]));
        const plan = {items: [], skipped: [], found: 0};
        // Newest first. Things the tool created go before the rest, so their slugs are free again for what comes back.
        const order = {label: 0, created: 1, edit: 2, delete: 2};
        for (const r of records.filter(x => x && x.op in order).reverse().sort((a, b) => order[a.op] - order[b.op])) {
            job.check();
            plan.found += 1;
            const title = r.title || r.id;
            const skip = reason => plan.skipped.push({title, reason});
            const end = finished.get(r.kind + r.id);
            if (r.op === 'label') {
                plan.items.push({title, tag: 'edit', detail: 'Take the label off again', run: async () => {
                    await ghost('/members/bulk/?' + new URLSearchParams({filter: 'id:' + inList(r.ids)}), {method: 'PUT', body: {bulk: {action: 'removeLabel', meta: {label: {id: r.label.id}}}}});
                }});
                continue;
            }
            if (r.kind === 'settings') {
                plan.items.push({title, tag: 'edit', detail: 'Put the old value back', async run() {
                    await ghost('/settings/', {method: 'PUT', body: {settings: [{key: r.id, value: r.before.value}]}});
                }});
                continue;
            }
            const live = await readOne(r.kind, r.id).catch((err) => {
                if (err.status === 404) {
                    return null;
                }
                throw err;
            });
            if (r.op === 'delete') {
                if (live) {
                    skip('Was not deleted');
                } else if (r.kind === 'users' || r.kind === 'members') {
                    skip('Staff accounts cannot be restored. Invite them again in Ghost');
                } else {
                    const b = r.before;
                    plan.items.push({title, tag: 'restore', detail: 'Create it again' + (b.status && safeStatus(b) !== b.status ? ' as a draft, because Ghost cannot restore the status "' + b.status + '"' : ''), async run(j) {
                        if (r.kind === 'posts' || r.kind === 'pages') {
                            await create(j, r.kind, copyOf(b, await tagsNow(b.tags || [])));
                        } else {
                            const {id, created_at, updated_at, count: _, url, visibility, ...rest} = b;
                            await create(j, r.kind, r.kind === 'labels' ? pick(b, ['name', 'slug']) : rest);
                        }
                        if (r.kind === 'tags' || r.kind === 'labels') {
                            return {note: 'Restored. ' + (r.kind === 'tags' ? 'Posts' : 'Members') + ' that had it are not linked to it again'};
                        }
                        return null;
                    }});
                }
                continue;
            }
            if (!live) {
                skip('No longer in Ghost');
                continue;
            }
            const touched = end?.updated_at || (r.op === 'created' && r.updated_at);
            const later = !touched || live.updated_at !== touched;
            if (r.op === 'created') {
                plan.items.push({title, tag: 'delete', off: Boolean(later), detail: 'Delete it, because the tool created it' + (later ? '. It was changed since, so this is not ticked' : ''), run: j => destroy(j, r.kind, r.id)});
            } else {
                plan.items.push({
                    title, tag: 'edit', off: Boolean(later),
                    detail: 'Put back: ' + Object.keys(r.before).join(', ') + (later ? '. It was changed since, so this is not ticked' : ''),
                    run: j => edit(j, r.kind, r.id, async () => ({...r.before, ...(r.before.tags && {tags: await tagsNow(r.before.tags)})}))
                });
            }
        }
        plan.danger = plan.items.some(i => i.tag === 'delete');
        return plan;
    }
});
// Tags may have been renamed or deleted since the backup, so look up which ones still exist.
async function tagsNow(tags) {
    const ids = new Set((await browse('tags')).map(t => t.id));
    return tags.map(t => (ids.has(t.id) ? {id: t.id, name: t.name, slug: t.slug} : {name: t.name, slug: t.slug}));
}

// ---------- running a tool ----------

class Stopped extends Error {}

const outputs = new Map(); // files a tool made, by ID
const uploads = new Map(); // files chosen in the page, by ID
let running = null;
let ready = null; // the last preview, waiting for the second button

class Job {
    constructor(toolId, send) {
        this.toolId = toolId;
        this.send = send;
        this.aborted = false;
    }
    check() {
        if (this.aborted) {
            throw new Stopped('Stopped');
        }
    }
    status(text_) {
        this.send({type: 'status', text: text_});
    }
    log(text_, level = 'info') {
        this.send({type: 'log', text: text_, level});
    }
    // `data` is the contents, or a function that writes them to a path.
    file(name, data) {
        const id = randomUUID();
        const path = join(TMP, id);
        if (typeof data === 'function') {
            data(path);
        } else {
            writeFileSync(path, data, {mode: 0o600});
        }
        const file = {id, name: basename(name), path, size: statSync(path).size};
        outputs.set(id, file);
        this.send({type: 'file', id, name: file.name, size: sizeText(file.size)});
    }
    record(entry) {
        if (!this.backup) {
            mkdirSync(BACKUPS, {recursive: true, mode: 0o700});
            const base = stamp() + '-' + this.toolId;
            for (let n = 1; !this.backup; n += 1) {
                const name = base + (n > 1 ? '-' + n : '') + '.jsonl';
                try {
                    writeFileSync(join(BACKUPS, name), JSON.stringify({tool: this.toolId, site: config.url, date: new Date().toISOString()}) + '\n', {flag: 'wx', mode: 0o600});
                    this.backup = name;
                } catch (err) {
                    if (err.code !== 'EEXIST') {
                        throw err;
                    }
                }
            }
        }
        appendFileSync(join(BACKUPS, this.backup), JSON.stringify(entry) + '\n');
    }
}

// Only accepts what the form can produce. Files are looked up here, so the page never names a path.
function readOptions(t, input) {
    const o = {};
    for (const f of t.fields) {
        const v = input?.[f.k];
        if (v === undefined || v === null || v === '') {
            continue;
        }
        const wrong = () => fail('"' + f.l + '" has a value that does not fit.');
        const strings = x => (Array.isArray(x) && x.every(y => typeof y === 'string') ? x : wrong());
        const file = x => uploads.get(x?.id) || fail('Choose the file for "' + f.l + '" again.');
        const known = x => (f.o.some(([key]) => key === x) ? x : wrong());
        if (f.t === 'file') {
            o[f.k] = file(v);
        } else if (f.t === 'folder') {
            o[f.k] = Array.isArray(v) ? v.map(file) : wrong();
        } else if (f.t === 'checks') {
            o[f.k] = strings(v).map(known);
        } else if (f.t === 'check') {
            o[f.k] = v === true;
        } else if (f.t === 'select') {
            o[f.k] = known(v);
        } else if (f.t === 'picker' && f.multi) {
            o[f.k] = strings(v);
        } else {
            o[f.k] = ['string', 'number'].includes(typeof v) ? (f.raw ? String(v) : String(v).trim()) : wrong();
        }
    }
    return o;
}

async function preview(t, input, job) {
    ready = null;
    const plan = {items: [], skipped: [], tables: [], note: '', ...await t.plan(job, readOptions(t, input))};
    plan.danger = plan.danger ?? Boolean(t.danger);
    const canRun = plan.items.length > 0 || Boolean(plan.allowEmpty);
    if (canRun) {
        ready = {id: randomUUID(), tool: t, plan};
    }
    job.send({
        type: 'plan', id: canRun ? ready.id : null, items: plan.items.map(i => pick(i, ['title', 'tag', 'link', 'detail', 'off'])), skipped: plan.skipped, tables: plan.tables,
        note: plan.note, found: plan.found, done: Boolean(plan.done), danger: plan.danger, button: plan.items.length ? plan.button : plan.allowEmpty
    });
}

async function apply({plan, tool: t}, exclude, job) {
    const off = new Set(exclude);
    const results = new Map();
    const totals = {ok: 0, skip: 0, fail: 0};
    let refused = 0;
    let stop = '';
    const todo = plan.items.map((item, i) => [item, i]).filter(([, i]) => !off.has(i));
    for (const [n, [item, i]] of todo.entries()) {
        if (job.aborted || stop) {
            break;
        }
        job.status(n + 1 + ' of ' + todo.length + ': ' + short(item.title, 80));
        let result;
        try {
            const done = await item.run(job);
            result = {status: 'ok', message: done?.note || '', link: done?.link};
            refused = 0;
        } catch (err) {
            if (err instanceof Stopped) {
                break;
            }
            result = {status: err instanceof Skip ? 'skip' : 'fail', message: err.message};
            refused = err instanceof HttpError && [401, 403, 502].includes(err.status) ? refused + 1 : 0;
            if (result.status === 'fail' && plan.stopOnError) {
                stop = 'Stopped after the first problem, so you can check it before the rest is changed.';
            } else if (refused >= 3) {
                stop = 'Stopped, because Ghost refused or did not answer three times in a row.';
            }
        }
        totals[result.status] += 1;
        results.set(item.id ?? i, result); // reports look items up by their Ghost ID
        job.send({type: 'item', i, ...result});
        if (!t.offline) {
            await sleep(t.group === 'Staff' ? 200 : 50);
        }
    }
    if (stop) {
        job.log(stop, 'warn');
    }
    if (plan.after) {
        try {
            await plan.after(job, results);
        } catch (err) {
            if (!(err instanceof Stopped)) {
                totals.fail += 1;
                job.log('The last step did not finish: ' + err.message, 'error');
            }
        }
    }
    job.send({type: 'end', ...totals, left: todo.length - results.size, stopped: job.aborted || Boolean(stop), backup: job.backup || ''});
}

// ---------- web server ----------

const HOSTS = new Set(['localhost:' + PORT, '127.0.0.1:' + PORT]);
const NONCE = randomBytes(16).toString('base64');
const CSP = "default-src 'none'; connect-src 'self'; style-src 'nonce-" + NONCE + "'; script-src 'nonce-" + NONCE + "'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";

async function readJson(req) {
    const parts = [];
    let size = 0;
    for await (const part of req) {
        size += part.length;
        if (size > 20e6) {
            throw new HttpError(413, 'That request is too large.');
        }
        parts.push(part);
    }
    return parsed(Buffer.concat(parts).toString('utf8')) || fail('Bad request.');
}

let connecting = null;
async function state() {
    let problem = '';
    const saved = savedDetails();
    if (!config && saved.url && saved.key) {
        connecting ||= connect(saved).finally(() => {
            connecting = null;
        });
        await connecting.catch((err) => {
            problem = 'The saved details did not work. ' + err.message;
        });
    }
    return {
        site: config && {...pick(config, ['url', 'title', 'version']), me: config.me}, saved: Boolean(saved.key), url: config?.url || saved.url, problem,
        tools: TOOLS.map(t => pick(t, ['id', 'group', 'name', 'desc', 'fields', 'writes', 'offline', 'needs', 'danger', 'warn', 'extra']))
    };
}

async function meta() {
    // A key without access to one of these should not stop the others from loading.
    const get = (kind, params) => browse(kind, params).catch(() => []);
    const [tags, authors, labels, tiers, newsletters, pages] = await Promise.all([
        get('tags', {include: 'count.posts'}), get('users', {include: 'roles'}), get('labels', {include: 'count.members'}), get('tiers'), get('newsletters'), get('pages', {fields: 'id,title,slug,status'})
    ]);
    const row = (i, hint) => ({id: i.id, slug: i.slug, name: i.name || i.title || i.email || i.slug, hint: String(hint ?? '')});
    const sorted = rows => rows.sort((a, b) => a.name.localeCompare(b.name));
    return {
        tags: sorted(tags.map(t => row(t, t.slug + ' · ' + (t.count?.posts ?? '?')))), authors: sorted(authors.map(a => row(a, a.slug + ' · ' + roleOf(a)))),
        labels: sorted(labels.map(l => row(l, l.count?.members ?? ''))), tiers: tiers.map(t => row(t, t.type + (t.active === false ? ' · archived' : ''))),
        paidTiers: tiers.filter(t => t.type === 'paid' && t.active !== false).map(t => row(t, 'paid')), newsletters: newsletters.map(n => row(n, n.slug)),
        pages: sorted(pages.map(p => row(p, p.slug + ' · ' + p.status)))
    };
}

// Sends one line of JSON for each thing that happens. Closing the page stops the job after the current item.
async function runJob(res, toolId, work) {
    if (running) {
        throw new HttpError(409, 'Another job is still running. Wait for it to finish, or stop it.');
    }
    const job = new Job(toolId, (event) => {
        if (!res.writableEnded && !res.destroyed) {
            res.write(JSON.stringify(event) + '\n');
        }
    });
    running = job;
    res.on('close', () => {
        job.aborted = true;
    });
    res.writeHead(200, {'Content-Type': 'application/x-ndjson', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
    try {
        await work(job);
    } catch (err) {
        if (!(err instanceof HttpError) && !(err instanceof Stopped)) {
            console.error(err);
        }
        job.send({type: 'error', text: err instanceof Stopped ? 'Stopped. Nothing was changed.' : err.message, backup: job.backup || ''});
    } finally {
        running = null;
        res.end();
    }
}

async function handle(req, res) {
    if (!HOSTS.has(req.headers.host)) {
        throw new HttpError(403, 'Open this tool at http://localhost:' + PORT);
    }
    const url = new URL(req.url, 'http://localhost');
    const send = (data) => {
        res.writeHead(200, {'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff'});
        res.end(JSON.stringify(data));
    };
    if (req.method === 'GET' && url.pathname === '/') {
        res.writeHead(200, {'Content-Type': 'text/html; charset=utf-8', 'Cache-Control': 'no-store', 'Referrer-Policy': 'no-referrer', 'X-Content-Type-Options': 'nosniff', 'Content-Security-Policy': CSP});
        return res.end(PAGE.replaceAll('NONCE', NONCE));
    }
    const file = req.method === 'GET' && url.pathname.match(/^\/api\/file\/([\w-]+)$/);
    if (file) {
        const {name, path, size} = outputs.get(file[1]) || (() => {
            throw new HttpError(404, 'That file is gone. Run the tool again.');
        })();
        res.writeHead(200, {
            'Content-Type': 'application/octet-stream', 'Content-Length': size, 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff',
            'Content-Disposition': "attachment; filename*=UTF-8''" + encodeURIComponent(name).replace(/['()*]/g, c => '%' + c.charCodeAt(0).toString(16))
        });
        return pipeline(createReadStream(path), res).catch(() => {});
    }
    // Other sites can make a browser send requests here, but not with this header and origin.
    if (req.method !== 'POST' || req.headers['x-gctools'] !== '1' || !HOSTS.has((req.headers.origin || '').replace(/^http:\/\//, ''))) {
        throw new HttpError(req.method === 'POST' ? 403 : 404, req.method === 'POST' ? 'Request came from another site.' : 'Not found.');
    }
    if (url.pathname === '/api/upload') {
        const id = randomUUID();
        const path = join(TMP, id);
        await pipeline(req, createWriteStream(path, {mode: 0o600}));
        const name = url.searchParams.get('name') || 'file';
        uploads.set(id, {name, path, size: statSync(path).size});
        return send({id, name, size: uploads.get(id).size});
    }
    const body = await readJson(req);
    if (url.pathname === '/api/state') {
        return send(await state());
    }
    if (url.pathname === '/api/cancel') {
        if (running) {
            running.aborted = true;
        }
        return send({});
    }
    if (url.pathname === '/api/connect' || url.pathname === '/api/forget') {
        if (running) {
            throw new HttpError(409, 'Wait for the current job to finish, or stop it.');
        }
        ready = null;
        if (url.pathname === '/api/connect') {
            await connect(body);
        } else {
            config = null;
            rmSync(ENV_FILE, {force: true});
        }
        return send(await state());
    }
    if (url.pathname === '/api/backups') {
        return send(backupFiles().filter(b => b.site === config?.url));
    }
    if (url.pathname === '/api/meta') {
        return send(config ? await meta() : {});
    }
    if (url.pathname === '/api/preview') {
        const t = TOOLS.find(x => x.id === body.tool) || fail('Unknown tool.');
        if (!config && !t.offline) {
            fail('Connect your blog first.');
        }
        return runJob(res, t.id, job => preview(t, body.options, job));
    }
    if (url.pathname === '/api/apply') {
        if (!ready || ready.id !== body.plan) {
            throw new HttpError(409, 'This preview is out of date. Make a new one.');
        }
        const exclude = Array.isArray(body.exclude) ? body.exclude : [];
        if (ready.plan.danger && body.confirm !== 'DELETE') {
            fail('Type DELETE to confirm.');
        }
        if (ready.tool.needs === 'staff' && !config?.me) {
            fail('This tool needs a staff access token.');
        }
        return runJob(res, ready.tool.id, (job) => {
            const plan = ready;
            ready = null; // each preview can be used once
            return apply(plan, exclude, job);
        });
    }
    throw new HttpError(404, 'Not found.');
}

// ---------- the page ----------
// Kept in String.raw, so the script below cannot use backticks or template strings.

const PAGE = String.raw`<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>Ghost admin tools</title>
<style nonce="NONCE">
:root{--bg:#0d0d0d;--surface:#161616;--raised:#1e1e1e;--border:#2a2a2a;--line:#5c5c5c;--accent:#e8ff47;--accent-dim:rgba(232,255,71,.12);--text:#f0f0f0;--muted:#9a9a9a;--danger:#ff6b6b;--success:#47ff9b;--warn:#ffc857;--purple:#a3a3ff;--radius:6px;--mono:ui-monospace,SFMono-Regular,Menlo,Consolas,monospace;color-scheme:dark}
*{box-sizing:border-box;margin:0;padding:0}
[hidden]{display:none!important}
body{background:var(--bg);color:var(--text);font:15px/1.5 system-ui,-apple-system,"Segoe UI",sans-serif;min-height:100vh}
button,input,select,textarea{font:inherit;color:inherit}
a{color:var(--accent)}
:focus-visible{outline:2px solid var(--accent);outline-offset:2px}
header{display:flex;gap:12px 20px;align-items:center;flex-wrap:wrap;padding:14px 24px;border-bottom:1px solid var(--border)}
header h1{font-size:18px;font-weight:700}
header .site{color:var(--muted);font-size:14px;flex:1;min-width:0;overflow-wrap:anywhere}
.layout{display:grid;grid-template-columns:270px minmax(0,1fr);align-items:start}
nav{position:sticky;top:0;height:100vh;overflow:auto;padding:16px 12px 40px 16px;border-right:1px solid var(--border)}
nav h2{font-size:13px;font-weight:600;color:var(--muted);margin:16px 8px 4px}
nav button.tool{display:block;width:100%;text-align:left;background:none;border:0;border-radius:var(--radius);padding:6px 8px;cursor:pointer;font-size:14px}
nav button.tool:hover{background:var(--raised)}
nav button.tool[aria-current=page]{background:var(--accent-dim);color:var(--accent)}
main{padding:24px 28px 80px;max-width:980px;width:100%}
main h2{font-size:22px;line-height:1.25}
.lead{color:var(--muted);margin:6px 0 20px;max-width:65ch}
.card{background:var(--surface);border:1px solid var(--border);border-radius:var(--radius);padding:20px;margin-bottom:20px}
.card h3{font-size:16px;margin-bottom:12px}
.field{margin-bottom:16px;border:0;min-width:0}
.field>label,.field>legend,.label{display:block;font-weight:600;font-size:14px;margin-bottom:5px}
.hint{color:var(--muted);font-size:13px;margin-top:4px;max-width:65ch}
input[type=text],input[type=password],input[type=search],input[type=number],input[type=date],select,textarea{width:100%;background:var(--bg);border:1px solid var(--line);border-radius:var(--radius);padding:8px 10px;min-height:40px}
input[type=number],input[type=date]{max-width:200px}
textarea{min-height:90px;font-family:var(--mono);font-size:13px}
input[type=checkbox]{accent-color:var(--accent);width:16px;height:16px;flex:none;margin-top:3px}
.tick{display:flex;gap:9px;align-items:flex-start;cursor:pointer;font-size:14px}
.field>.tick{display:flex;font-weight:400;margin:0}
.ticks{display:grid;grid-template-columns:repeat(auto-fill,minmax(210px,1fr));gap:6px 16px}
.pair{display:grid;grid-template-columns:repeat(auto-fit,minmax(230px,1fr));gap:0 20px}
details.more{border-top:1px solid var(--border);padding-top:12px;margin:4px 0 16px}
details.more summary{cursor:pointer;font-size:14px;color:var(--muted);margin-bottom:12px}
.btn{border:1px solid var(--line);background:var(--raised);border-radius:var(--radius);padding:8px 16px;min-height:40px;cursor:pointer;font-weight:600;font-size:14px}
.btn:hover{border-color:var(--text)}
.btn.main{background:var(--accent);border-color:var(--accent);color:#0d0d0d}
.btn.red{background:var(--danger);border-color:var(--danger);color:#0d0d0d}
.btn:disabled{opacity:.45;cursor:not-allowed}
.row+.scroll{margin-top:10px}
th:first-child:empty{width:40px}
.btn.small{min-height:32px;padding:4px 10px;font-size:13px;font-weight:500}
.row{display:flex;gap:10px 12px;flex-wrap:wrap;align-items:center}
.note{border:1px solid var(--border);background:var(--raised);border-radius:var(--radius);padding:10px 14px;margin-bottom:16px;font-size:14px;max-width:none;overflow-wrap:anywhere}
.note.warn{border-color:var(--warn);color:var(--warn);background:none}
.note.bad{border-color:var(--danger);color:var(--danger);background:none}
.note.good{border-color:var(--success);color:var(--success);background:none}
.chips{display:flex;flex-wrap:wrap;gap:6px;margin-bottom:6px}
.chips:empty{display:none}
.chip{background:var(--accent-dim);color:var(--accent);border:1px solid var(--accent);border-radius:4px;padding:2px 8px;font-size:13px;cursor:pointer;max-width:100%;overflow-wrap:anywhere;text-align:left}
.options{max-height:210px;overflow:auto;border:1px solid var(--border);border-radius:var(--radius);margin-top:6px;background:var(--bg)}
.option{display:flex;gap:10px;justify-content:space-between;width:100%;border:0;background:none;padding:6px 10px;text-align:left;cursor:pointer;font-size:14px}
.option:hover{background:var(--raised)}
.option:focus-visible{outline-offset:-2px}
.option[aria-pressed=true]{color:var(--accent)}
.option span:first-child{overflow-wrap:anywhere}
.option .hint{margin:0;text-align:right;overflow-wrap:anywhere;max-width:50%}
.empty{padding:8px 10px;color:var(--muted);font-size:13px}
.scroll{overflow:auto;max-height:520px;border:1px solid var(--border);border-radius:var(--radius);margin-bottom:14px}
table{border-collapse:collapse;width:100%;font-size:14px}
th,td{text-align:left;padding:7px 10px;border-bottom:1px solid var(--border);vertical-align:top;overflow-wrap:anywhere}
th{position:sticky;top:0;background:var(--raised);font-size:13px;z-index:1}
td:first-child input{margin-top:2px}
td .hint{max-width:none}
.pill{display:inline-block;border:1px solid var(--purple);color:var(--purple);border-radius:4px;font-size:12px;padding:0 6px;margin-right:6px}
.ok{color:var(--success)}.fail{color:var(--danger)}.skip{color:var(--muted)}
progress{width:100%;height:8px;accent-color:var(--accent);margin:8px 0}
.status{font-size:14px;color:var(--muted);overflow-wrap:anywhere}
.files{list-style:none;margin-bottom:14px}
.files li{margin-bottom:6px;overflow-wrap:anywhere}
.logs p{font-size:14px;margin-bottom:4px;overflow-wrap:anywhere}
.logs .warn{color:var(--warn)}.logs .error{color:var(--danger)}
.confirm{max-width:240px}
#menu{display:none}
@media (max-width:820px){
  .layout{display:block}
  #menu{display:inline-block}
  nav{position:static;height:auto;border-right:0;border-bottom:1px solid var(--border);display:none}
  nav.open{display:block}
  nav button.tool{padding:10px 8px}
  main{padding:20px 16px 60px}
  header{padding:12px 16px;gap:8px 12px}
  header h1{flex:1}
  header .site{order:1;flex:0 0 100%}
  #menu{order:0}
  .card{padding:16px}
}
</style>
</head>
<body>
<header>
  <h1>Ghost admin tools</h1>
  <div class="site" id="site"></div>
  <button class="btn small" id="reload" hidden>Reload lists</button>
  <button class="btn small" id="change" hidden>Change blog</button>
  <button class="btn small" id="menu" aria-expanded="false">All tools</button>
</header>
<div class="layout">
  <nav id="nav" aria-label="Tools">
    <input type="search" id="search" placeholder="Search tools" aria-label="Search tools">
    <div id="tools"></div>
  </nav>
  <main id="main" tabindex="-1"></main>
</div>
<script nonce="NONCE">
'use strict';
var S = {site: null, tools: [], meta: {}, backups: []};
var values = {};
var current = null;
var busy = false;
var edits = 0; // goes up when an option changes
var redraw = []; // refreshes the lists on the open form
var $ = function (id) { return document.getElementById(id); };

function h(tag, props) {
  var el = document.createElement(tag);
  Object.entries(props || {}).forEach(function (e) {
    var k = e[0], v = e[1];
    if (v === undefined || v === null || v === false) return;
    if (k === 'text') el.textContent = v;
    else if (k === 'class') el.className = v;
    else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
    else if (k in el && k !== 'list' && typeof v !== 'string') el[k] = v;
    else el.setAttribute(k, v === true ? '' : v);
  });
  for (var i = 2; i < arguments.length; i += 1) {
    [].concat(arguments[i]).forEach(function (kid) { if (kid || kid === 0) el.append(kid); });
  }
  return el;
}
function link(url, text) {
  return /^https?:\/\//.test(url || '') ? h('a', {href: url, target: '_blank', rel: 'noopener noreferrer', text: text}) : document.createTextNode(text);
}
function many(n, word) { return n + ' ' + word + (n === 1 ? '' : 's'); }

async function post(path, body, raw) {
  var res;
  try {
    res = await fetch(path, {method: 'POST', headers: {'X-GCTools': '1'}, body: raw || JSON.stringify(body || {})});
  } catch (err) {
    throw new Error('The tool is not running any more. Start it again, then reload this page.');
  }
  if (!res.ok) {
    var problem = await res.json().catch(function () { return {}; });
    throw new Error(problem.error || 'Something went wrong (' + res.status + ').');
  }
  return res;
}
async function call(path, body) { return (await post(path, body)).json(); }
async function stream(path, body, on) {
  var res = await post(path, body);
  var reader = res.body.getReader();
  var decoder = new TextDecoder();
  var rest = '';
  var ended = false;
  for (;;) {
    var part = await reader.read();
    rest += decoder.decode(part.value || new Uint8Array(), {stream: !part.done});
    var rows = rest.split('\n');
    rest = rows.pop();
    rows.filter(Boolean).forEach(function (row) {
      var event = JSON.parse(row);
      if (['plan', 'end', 'error'].includes(event.type)) ended = true;
      on(event);
    });
    if (part.done) break;
  }
  if (!ended) throw new Error('The connection to the tool was lost before it finished. Check your blog and the backup before you run it again.');
}

// ----- connecting

function showConnect(problem) {
  current = null;
  drawNav();
  var url = h('input', {type: 'text', id: 'c-url', placeholder: 'https://example.com', autocomplete: 'url', value: S.url || ''});
  url.value = S.url || '';
  var key = h('input', {type: 'password', id: 'c-key', autocomplete: 'off', spellcheck: 'false'});
  var remember = h('input', {type: 'checkbox', id: 'c-remember'});
  var error = h('div', {class: 'note bad', role: 'alert', hidden: !problem, text: problem || ''});
  var go = h('button', {class: 'btn main', type: 'submit', text: 'Connect'});
  var form = h('form', {class: 'card', onsubmit: async function (e) {
    e.preventDefault();
    go.disabled = true;
    error.hidden = true;
    try {
      take(await call('/api/connect', {url: url.value, key: key.value, remember: remember.checked}));
      await loadMeta();
      home();
    } catch (err) {
      error.textContent = err.message;
      error.hidden = false;
    }
    go.disabled = false;
  }},
    error,
    h('div', {class: 'field'}, h('label', {for: 'c-url', text: 'Blog address'}), url),
    h('div', {class: 'field'}, h('label', {for: 'c-key', text: 'Staff access token or Admin API key'}), key,
      h('p', {class: 'hint', text: 'A staff access token works with every tool. In Ghost Admin, open your own profile and scroll to the bottom to find it.'}),
      h('p', {class: 'hint', text: 'An Admin API key works with most tools, but cannot change staff or site settings. Find it in Settings > Integrations > Add custom integration.'})),
    h('div', {class: 'field'}, h('label', {class: 'tick'}, remember, h('span', {text: 'Remember on this computer'})),
      h('p', {class: 'hint', text: 'Saves the key in a file called .env next to this tool. Anyone who can read that file can change your blog.'})),
    h('div', {class: 'row'}, go, S.saved || S.site ? h('button', {type: 'button', class: 'btn', text: S.saved ? 'Forget saved details' : 'Disconnect', onclick: async function () {
      take(await call('/api/forget'));
      S.meta = {};
      showConnect();
    }}) : null));
  $('main').replaceChildren(h('h2', {text: 'Connect your blog'}), h('p', {class: 'lead', text: 'Your key stays on this computer and is only sent to your blog. The file tools marked "works offline" can be used without connecting.'}), form);
}
function take(state) {
  Object.assign(S, state);
  $('site').textContent = S.site ? S.site.title + ' · ' + S.site.url.replace(/^https?:\/\//, '') + (S.site.me ? ' · ' + S.site.me.name : ' · Admin API key') : 'Not connected';
  $('reload').hidden = !S.site;
  $('change').hidden = !S.site;
}
async function loadMeta() {
  var got = await Promise.all([call('/api/meta'), call('/api/backups')]);
  S.meta = got[0];
  S.backups = got[1];
  redraw.forEach(function (f) { f(); });
}

// ----- list of tools

function drawNav() {
  var find = $('search').value.trim().toLowerCase();
  var groups = new Map();
  S.tools.filter(function (t) { return !find || (t.name + ' ' + t.desc + ' ' + t.id + ' ' + t.group).toLowerCase().includes(find); }).forEach(function (t) {
    groups.set(t.group, (groups.get(t.group) || []).concat(t));
  });
  $('tools').replaceChildren.apply($('tools'), groups.size ? [].concat.apply([], Array.from(groups).map(function (g) {
    return [h('h2', {text: g[0]})].concat(g[1].map(function (t) {
      return h('button', {class: 'tool', 'aria-current': current === t ? 'page' : null, text: t.name, onclick: function () { open(t); }});
    }));
  })) : [h('p', {class: 'empty', text: 'No tool matches that search.'})]);
}
function home() {
  current = null;
  drawNav();
  $('main').replaceChildren(h('h2', {text: 'Choose a tool'}),
    h('p', {class: 'lead', text: 'Every tool shows a preview first. Nothing changes on your blog until you press the second button.'}),
    h('p', {class: 'lead', text: 'Before a tool changes or deletes something in Ghost, it saves the previous version on this computer. "Undo an earlier run" can put most of it back.'}));
}

// ----- form fields

function picker(f, value, set) {
  var chosen = new Set([].concat(value || []));
  var key = f.key || (['tiers', 'paidTiers', 'newsletters', 'pages'].includes(f.src) ? 'id' : 'slug');
  var all = [];
  var id = 'f-' + f.k;
  var chips = h('div', {class: 'chips'});
  var input = h('input', {type: 'search', id: id, placeholder: f.free ? 'Search or type a new name' : 'Search', autocomplete: 'off'});
  var box = h('div', {class: 'options'});
  var bar = h('div', {class: 'row'});
  function save() { set(f.multi ? Array.from(chosen) : Array.from(chosen)[0] || ''); draw(); }
  function toggle(v) {
    if (chosen.has(v)) chosen.delete(v);
    else { if (!f.multi) chosen.clear(); chosen.add(v); }
    save();
  }
  function matches() {
    var find = input.value.trim().toLowerCase();
    return all.filter(function (o) { return !find || (o.name + ' ' + (o.slug || '')).toLowerCase().includes(find); });
  }
  function draw() {
    all = S.meta[f.src] || [];
    var hits = matches();
    chips.replaceChildren.apply(chips, Array.from(chosen).map(function (v) {
      var o = all.find(function (x) { return x[key] === v; });
      var name = o ? o.name : v;
      return h('button', {type: 'button', class: 'chip', 'aria-label': 'Remove ' + name, text: name + ' ×', onclick: function () { toggle(v); input.focus(); }});
    }));
    var at = box.scrollTop;
    box.replaceChildren.apply(box, hits.slice(0, 200).map(function (o) {
      return h('button', {type: 'button', class: 'option', 'aria-pressed': String(chosen.has(o[key])), onclick: function () { toggle(o[key]); }}, h('span', {text: o.name}), h('span', {class: 'hint', text: o.hint}));
    }).concat(hits.length > 200 ? h('p', {class: 'empty', text: 'Showing 200 of ' + hits.length + '. Type to narrow the list.'}) : [], hits.length ? [] : h('p', {class: 'empty', text: f.free && input.value.trim() ? 'Press Enter to use "' + input.value.trim() + '".' : all.length ? 'Nothing matches.' : S.site ? 'There are none on this blog.' : 'Connect your blog to see these.'})));
    box.scrollTop = at;
    bar.hidden = !f.multi || !input.value.trim() || !hits.length;
    bar.replaceChildren(h('button', {type: 'button', class: 'btn small', text: 'Select all ' + hits.length + ' matches', onclick: function () { hits.forEach(function (o) { chosen.add(o[key]); }); save(); }}));
  }
  input.addEventListener('input', draw);
  input.addEventListener('keydown', function (e) {
    if (e.key !== 'Enter') return;
    e.preventDefault();
    var typed = input.value.trim();
    var hits = matches();
    var exact = hits.find(function (o) { return o.name.toLowerCase() === typed.toLowerCase(); });
    var v = exact ? exact[key] : f.free ? typed : hits.length === 1 ? hits[0][key] : '';
    if (!typed || !v) return;
    input.value = '';
    if (!chosen.has(v)) toggle(v); else draw();
  });
  draw();
  redraw.push(draw);
  bar.classList.add('hint');
  return h('div', {class: 'field'}, h('label', {for: id, text: f.l}), chips, input, bar, box, f.h && h('p', {class: 'hint', text: f.h}));
}

function filePicker(f, value, set) {
  var folder = f.t === 'folder';
  var id = 'f-' + f.k;
  var status = h('p', {class: 'hint', role: 'status', text: value ? (folder ? many(value.length, 'file') + ' chosen' : 'Using ' + value.name) : ''});
  var turn = 0;
  var input = h('input', {type: 'file', id: id, accept: f.accept, onchange: async function () {
    var mine = ++turn;
    var files = Array.from(input.files).filter(function (x) { return !(x.webkitRelativePath || x.name).split('/').some(function (p) { return p[0] === '.'; }); });
    set(undefined);
    if (!files.length) { status.textContent = input.files.length ? 'That folder only has hidden files.' : ''; return; }
    loading += 1;
    try {
      var out = [];
      for (var i = 0; i < files.length; i += 1) {
        status.textContent = 'Reading ' + (folder ? i + 1 + ' of ' + files.length : files[i].name);
        out.push(await (await post('/api/upload?name=' + encodeURIComponent(files[i].webkitRelativePath || files[i].name), null, files[i])).json());
        if (mine !== turn) return;
      }
      set(folder ? out : out[0]);
      status.textContent = folder ? many(out.length, 'file') + ' ready' : 'Ready: ' + files[0].name;
    } catch (err) {
      if (mine === turn) status.textContent = 'Could not read the file. ' + err.message;
    } finally {
      loading -= 1;
    }
  }});
  if (folder) input.webkitdirectory = true;
  return h('div', {class: 'field'}, h('label', {for: id, text: f.l}), input, status, f.h && h('p', {class: 'hint', text: f.h}));
}
var loading = 0;

function field(f, value, set) {
  var id = 'f-' + f.k;
  var hint = f.h && h('p', {class: 'hint', id: id + '-h', text: f.h});
  if (f.t === 'picker') return picker(f, value, set);
  if (f.t === 'file' || f.t === 'folder') return filePicker(f, value, set);
  if (f.t === 'check') {
    var box = h('input', {type: 'checkbox', id: id, checked: Boolean(value), onchange: function () { set(box.checked); }});
    return h('div', {class: 'field'}, h('label', {class: 'tick'}, box, h('span', {text: f.l})), hint);
  }
  if (f.t === 'checks') {
    var on = new Set(value || []);
    return h('fieldset', {class: 'field'}, h('legend', {text: f.l}), h('div', {class: 'ticks'}, f.o.map(function (o) {
      var c = h('input', {type: 'checkbox', value: o[0], checked: on.has(o[0]), onchange: function () { if (c.checked) on.add(o[0]); else on.delete(o[0]); set(Array.from(on)); }});
      return h('label', {class: 'tick'}, c, h('span', {text: o[1]}));
    })), hint);
  }
  var el;
  if (f.t === 'select' || f.t === 'backup') {
    el = h('select', {id: id});
    var fill = function () {
      var options = f.t === 'select' ? f.o : [['', S.backups.length ? 'Choose a run' : 'No runs saved for this blog yet']].concat(S.backups.map(function (b) { return [b.name, new Date(b.date).toLocaleString() + ' · ' + b.tool]; }));
      var now = el.value || value || options[0][0];
      el.replaceChildren.apply(el, options.map(function (o) { return h('option', {value: o[0], text: o[1]}); }));
      el.value = now;
    };
    fill();
    if (f.t === 'backup') redraw.push(fill);
  } else if (f.t === 'area') {
    el = h('textarea', {id: id, spellcheck: 'false'});
    el.value = value || '';
  } else {
    el = h('input', {type: f.t, id: id, min: f.min === undefined ? null : String(f.min), max: f.max === undefined ? null : String(f.max), autocomplete: 'off'});
    el.value = value === undefined || value === null ? '' : value;
  }
  if (hint) el.setAttribute('aria-describedby', id + '-h');
  el.addEventListener(f.t === 'select' || f.t === 'backup' ? 'change' : 'input', function () { set(el.value); });
  return h('div', {class: 'field'}, h('label', {for: id, text: f.l}), el, hint);
}

// ----- one tool

function open(t) {
  if (busy && !confirm('A job is still running. Stop it and open another tool?')) return;
  if (busy) call('/api/cancel');
  current = t;
  redraw = [];
  drawNav();
  $('nav').classList.remove('open');
  $('menu').setAttribute('aria-expanded', 'false');
  if (!values[t.id]) {
    values[t.id] = {};
    t.fields.forEach(function (f) { if (f.d !== undefined) values[t.id][f.k] = f.d; });
  }
  var v = values[t.id];
  var out = h('div', {id: 'out'});
  var rows = [];
  function shown(f) { return Object.entries(f.show || {}).every(function (e) { return [].concat(e[1]).includes(v[e[0]]); }); }
  function changed() {
    edits += 1;
    rows.forEach(function (r) { r.el.hidden = !shown(r.f); });
    if (!busy) out.replaceChildren();
  }
  function make(f) {
    var el = field(f, v[f.k], function (x) { v[f.k] = x; changed(); });
    rows.push({f: f, el: el});
    return el;
  }
  var small = function (f) { return ['select', 'date', 'number'].includes(f.t); };
  function lay(fields) {
    // Short fields that follow each other share a line.
    var kids = [];
    fields.forEach(function (f) {
      var last = kids[kids.length - 1];
      if (!small(f)) kids.push(make(f));
      else if (last && last.className === 'pair') last.append(make(f));
      else kids.push(h('div', {class: 'pair'}, make(f)));
    });
    return kids;
  }
  var basic = t.fields.filter(function (f) { return !f.adv; });
  var more = t.fields.filter(function (f) { return f.adv; });
  var off = !S.site && !t.offline;
  var go = h('button', {type: 'submit', class: 'btn main', id: 'go', disabled: off, text: t.writes || t.danger ? 'Preview' : 'Run'});
  var form = h('form', {class: 'card', onsubmit: function (e) { e.preventDefault(); run(t, out, shown); }},
    lay(basic), more.length ? h('details', {class: 'more'}, h('summary', {text: 'More options'}), lay(more)) : null,
    t.fields.length ? null : h('p', {class: 'hint', text: 'This tool has no options.'}), h('div', {class: 'row'}, go));
  form.noValidate = true;
  $('main').replaceChildren.apply($('main'), [
    h('h2', {text: t.name}), h('p', {class: 'lead', text: t.desc + (t.offline ? ' Works offline: it does not change your blog.' : '')}),
    off && h('div', {class: 'note warn'}, 'Connect your blog to use this tool. ', h('button', {class: 'btn small', text: 'Connect', onclick: function () { showConnect(); }})),
    t.needs === 'staff' && S.site && !S.site.me && h('div', {class: 'note warn', text: 'You can preview this, but Ghost only allows the change with a staff access token. In Ghost Admin, open your own profile, scroll to the bottom and copy it. Then press "Change blog" above.'}),
    t.warn && h('div', {class: 'note warn', text: t.warn}), form, out
  ].filter(Boolean));
  changed();
  window.scrollTo(0, 0);
  $('main').focus({preventScroll: true});
}

function working(out, text) {
  var bar = h('progress', {});
  var status = h('p', {class: 'status', role: 'status', text: text});
  var stop = h('button', {class: 'btn small', text: 'Stop', onclick: function () { stop.disabled = true; stop.textContent = 'Stopping…'; call('/api/cancel'); }});
  var box = h('div', {class: 'card'}, status, bar, stop);
  out.prepend(box);
  return {box: box, bar: bar, status: status};
}
function extras() {
  var files = h('ul', {class: 'files'});
  var logs = h('div', {class: 'logs'});
  return {files: files, logs: logs, take: function (e) {
    if (e.type === 'file') files.append(h('li', {}, h('a', {href: '/api/file/' + e.id, download: e.name, text: 'Download ' + e.name}), h('span', {class: 'hint', text: ' ' + e.size})));
    if (e.type === 'log') logs.append(h('p', {class: e.level, text: e.text}));
  }};
}
function setBusy(on) {
  busy = on;
  if ($('go')) $('go').disabled = on || (!S.site && !current.offline);
  $('reload').disabled = $('change').disabled = on;
}
function problem(text) { return h('div', {class: 'note bad', role: 'alert', text: text}); }

async function run(t, out, shown) {
  if (busy) return;
  var need = t.fields.find(function (f) { var x = values[t.id][f.k]; return f.req && shown(f) && (x === undefined || x === '' || (Array.isArray(x) && !x.length)); });
  if (loading || need) {
    out.replaceChildren(problem(loading ? 'Wait until the file has been read.' : 'Fill in "' + need.l + '" first.'));
    if (need && $('f-' + need.k)) $('f-' + need.k).focus();
    return;
  }
  var options = {};
  t.fields.filter(shown).forEach(function (f) { options[f.k] = values[t.id][f.k]; });
  out.replaceChildren();
  setBusy(true);
  var asked = edits;
  var w = working(out, 'Looking…');
  var side = extras();
  var plan = null;
  try {
    await stream('/api/preview', {tool: t.id, options: options}, function (e) {
      if (e.type === 'status') w.status.textContent = e.text;
      else if (e.type === 'plan') plan = e;
      else if (e.type === 'error') out.append(problem(e.text));
      else side.take(e);
    });
  } catch (err) {
    out.append(problem(err.message));
  }
  w.box.remove();
  setBusy(false);
  if (plan && asked !== edits) out.replaceChildren(problem('You changed the options while it was looking. Press the button again to see the right preview.'));
  else if (plan) showPlan(t, out, plan, side);
}

function showPlan(t, out, plan, side) {
  var picked = plan.items.map(function (i) { return !i.off; });
  var cells = [];
  var card = h('div', {class: 'card'});
  var title = plan.done ? 'Done' : plan.items.length ? 'Preview' : 'Nothing to change';
  card.append(h('h3', {text: title}));
  if (plan.note) card.append(h('p', {class: 'note', text: plan.note}));
  if (!plan.done && !plan.items.length && !plan.note) card.append(h('p', {class: 'status', text: plan.found === 0 ? 'Nothing matches your choices.' : 'Everything that matches is already right, or was left out.'}));
  card.append(side.files, side.logs);
  plan.tables.forEach(function (x) {
    card.append(h('h3', {text: x.title}));
    if (x.rows.length) card.append(h('div', {class: 'scroll', tabindex: '0', role: 'region', 'aria-label': x.title}, h('table', {}, h('thead', {}, h('tr', {}, x.columns.map(function (c) { return h('th', {text: c}); }))),
      h('tbody', {}, x.rows.map(function (r) { return h('tr', {}, r.map(function (c) { return h('td', {}, c && typeof c === 'object' ? link(c.link, c.text) : String(c)); })); })))));
  });
  var apply = null;
  var confirmBox = null;
  var countText = h('p', {class: 'status', role: 'status'});
  function refresh() {
    var n = picked.filter(Boolean).length;
    if (plan.items.length) countText.textContent = n + ' of ' + plan.items.length + ' selected';
    if (apply) {
      apply.textContent = plan.button || (plan.danger ? 'Delete ' : 'Apply to ') + n + (n === 1 ? ' item' : ' items');
      if (t.id === 'page-to-post') apply.textContent = 'Convert ' + many(n, 'page');
      if (t.id === 'undo') apply.textContent = 'Undo ' + many(n, 'change');
      apply.disabled = busy || (plan.items.length > 0 && !n) || (plan.danger && confirmBox.value !== 'DELETE') || (t.needs === 'staff' && !(S.site && S.site.me));
    }
  }
  if (plan.items.length) {
    var body = h('tbody');
    var shown = 0;
    var moreButton = h('button', {class: 'btn small', onclick: function () { add(); }});
    var add = function () {
      plan.items.slice(shown, shown + 300).forEach(function (item, n) {
        var i = shown + n;
        var box = h('input', {type: 'checkbox', checked: picked[i], 'aria-label': 'Include ' + item.title, onchange: function () { picked[i] = box.checked; refresh(); }});
        var result = h('td');
        cells[i] = {box: box, result: result};
        body.append(h('tr', {}, h('td', {}, box), h('td', {}, item.tag && h('span', {class: 'pill', text: item.tag}), link(item.link, item.title), item.detail && h('div', {class: 'hint', text: item.detail})), result));
        paint(i);
      });
      shown = Math.min(shown + 300, plan.items.length);
      moreButton.hidden = shown >= plan.items.length;
      moreButton.textContent = 'Show more (' + (plan.items.length - shown) + ' left)';
    };
    var results = [];
    var paint = function (i) {
      var r = results[i];
      if (r && cells[i]) cells[i].result.replaceChildren(h('span', {class: r.status, text: {ok: 'Done', skip: 'Skipped', fail: 'Failed'}[r.status]}), r.link ? ' ' : '', r.link ? link(r.link, 'View') : '', r.message ? h('div', {class: 'hint', text: r.message}) : '');
    };
    plan.setResult = function (e) { results[e.i] = e; paint(e.i); };
    add();
    var everyone = function (on) { return function () { picked.fill(on); cells.forEach(function (c) { c.box.checked = on; }); refresh(); }; };
    plan.tools = h('div', {class: 'row'}, countText, h('button', {class: 'btn small', text: 'Select all', onclick: everyone(true)}), h('button', {class: 'btn small', text: 'Select none', onclick: everyone(false)}));
    card.append(plan.tools, h('div', {class: 'scroll', tabindex: '0', role: 'region', 'aria-label': 'Items'}, h('table', {}, h('thead', {}, h('tr', {}, h('th'), h('th', {text: 'What'}), h('th', {text: 'Result'}))), body)), moreButton);
  }
  if (plan.skipped.length) {
    card.append(h('details', {class: 'more', open: !plan.items.length}, h('summary', {text: 'Left out: ' + plan.skipped.length}), h('div', {class: 'scroll', tabindex: '0'}, h('table', {}, h('tbody', {}, plan.skipped.slice(0, 1000).map(function (s) {
      return h('tr', {}, h('td', {text: s.title}), h('td', {class: 'skip', text: s.reason}));
    })))), plan.skipped.length > 1000 && h('p', {class: 'hint', text: 'Showing the first 1000.'})));
  }
  if (plan.id) {
    apply = h('button', {class: 'btn ' + (plan.danger ? 'red' : 'main'), id: 'apply', onclick: start});
    if (plan.danger) {
      confirmBox = h('input', {type: 'text', id: 'confirm', autocomplete: 'off', spellcheck: 'false', oninput: refresh});
      card.append(h('div', {class: 'field confirm'}, h('label', {for: 'confirm', text: 'Type DELETE to confirm'}), confirmBox));
    }
    var line = h('div', {class: 'row'}, apply);
    card.append(line);
  }
  refresh();
  out.append(card);
  if (!plan.items.length && !plan.done) card.append(h('p', {}));

  async function start() {
    var exclude = [];
    picked.forEach(function (on, i) { if (!on) exclude.push(i); });
    var total = picked.filter(Boolean).length;
    var done = 0;
    setBusy(true);
    apply.disabled = true;
    cells.forEach(function (c) { c.box.disabled = true; });
    if (plan.tools) plan.tools.hidden = true;
    if (confirmBox) confirmBox.disabled = true;
    var w = working(out, 'Starting…');
    w.bar.max = total || 1;
    w.bar.value = 0;
    var after = extras();
    var end = null;
    var error = '';
    w.box.scrollIntoView({block: 'nearest'});
    try {
      await stream('/api/apply', {plan: plan.id, exclude: exclude, confirm: confirmBox ? confirmBox.value : ''}, function (e) {
        if (e.type === 'status') w.status.textContent = e.text;
        else if (e.type === 'item') { done += 1; w.bar.value = done; plan.setResult(e); }
        else if (e.type === 'end') end = e;
        else if (e.type === 'error') error = e.text;
        else after.take(e);
      });
    } catch (err) {
      error = err.message;
    }
    line.remove();
    if (confirmBox) confirmBox.parentElement.remove();
    var sum = h('div', {class: 'card'});
    if (end) {
      var bad = end.fail || end.stopped;
      sum.append(h('h3', {text: end.stopped ? 'Stopped' : end.fail ? 'Finished with problems' : 'Finished'}), h('p', {class: 'note ' + (bad ? 'bad' : 'good'), role: 'status', text: end.ok + ' done, ' + end.skip + ' skipped, ' + end.fail + ' failed' + (end.left ? ', ' + end.left + ' not started' : '') + '.'}));
      if (end.backup) sum.append(h('p', {class: 'hint', text: 'The previous versions are saved in ghost-gctools-backups/' + end.backup + '. Use "Undo an earlier run" to put them back.'}));
    } else {
      sum.append(problem(error || 'It did not finish.'));
    }
    sum.append(after.files, after.logs);
    w.box.replaceWith(sum);
    setBusy(false);
    if (S.site && t.writes) loadMeta().catch(function () {});
  }
}

$('search').addEventListener('input', drawNav);
$('change').addEventListener('click', function () { showConnect(); });
$('menu').addEventListener('click', function () { $('menu').setAttribute('aria-expanded', String($('nav').classList.toggle('open'))); });
$('reload').addEventListener('click', async function () {
  $('reload').disabled = true;
  $('reload').textContent = 'Loading…';
  try { await loadMeta(); if (current) open(current); } catch (err) { alert(err.message); }
  $('reload').textContent = 'Reload lists';
  $('reload').disabled = false;
});
window.addEventListener('beforeunload', function (e) { if (busy) e.preventDefault(); });
(async function () {
  try {
    take(await call('/api/state'));
    drawNav();
    if (S.site) { await loadMeta(); home(); } else showConnect(S.problem);
  } catch (err) {
    $('main').replaceChildren(problem(err.message));
  }
})();
</script>
</body>
</html>`;

const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
        if (!(err instanceof HttpError)) {
            console.error(err);
        }
        if (res.headersSent) {
            return res.end();
        }
        res.writeHead(err.status || 500, {'Content-Type': 'application/json'});
        res.end(JSON.stringify({error: err.message}));
    });
});
server.requestTimeout = 0; // large files take a while to read
server.on('error', (err) => {
    console.error(err.code === 'EADDRINUSE' ? 'Port ' + PORT + ' is in use. The tool may already be open at http://localhost:' + PORT + '. To use another port, run: PORT=4323 node ghost-gctools.mjs' : err.message);
    process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => console.log('Ghost admin tools are running at http://localhost:' + PORT + '\nKeep this window open while you use them. Press Control+C to stop.'));
