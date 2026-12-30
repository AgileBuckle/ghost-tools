# Ghost Tools

Standalone tools for a [Ghost](https://ghost.org) blog: two for bulk-editing through its Admin API, and one for making social images from posts. There is nothing to install or build beyond what each tool lists below.

| Tool | What it does | Start it |
| --- | --- | --- |
| [Alt text editor](#alt-text-editor) | Find and fill in missing image alt text | [`Ghost Alt Text.command`](alt-text-generator/Ghost%20Alt%20Text.command) or [`ghost-alt.mjs`](alt-text-generator/ghost-alt.mjs) |
| [Ghost Admin Tools](#ghost-admin-tools) | Every [TryGhost/gctools](https://github.com/TryGhost/gctools) command in one browser page | [`Ghost Admin Tools.command`](gctools/Ghost%20Admin%20Tools.command) or [`ghost-gctools.mjs`](gctools/ghost-gctools.mjs) |
| [Social image maker](#social-image-maker) | Turn a post's title and one of its images into a social post | [`Ghost Social Images.command`](social-image-maker/Ghost%20Social%20Images.command) or [`index.html`](social-image-maker/index.html) on a website |

## Before you start

The alt text editor and Ghost Admin Tools ask for your blog address and an **Admin API key**. In Ghost Admin, go to **Settings > Integrations > Add custom integration** and copy the Admin API key. The Content API key will not work.

Ghost Admin Tools also accepts a **staff access token**, which it needs to change staff accounts or the site menu. In Ghost Admin, open your own profile and scroll to the bottom to find it.

Both kinds of key can change and delete content on your blog. Keep it private and never commit it.

The social image maker needs neither of these.

## Alt text editor

Folder: [`alt-text-generator/`](alt-text-generator/)

A small local server with a browser page for viewing and editing image alt text in posts.

- Covers feature images, single images and galleries
- Lists draft, scheduled and published posts, and can show only those missing alt text
- Can draft alt text with Apple's on-device model (macOS 27 or newer). Drafts are not sent to Ghost until you save.

**Needs:** Node 18 or newer.

**Start it:** on a Mac, double-click `Ghost Alt Text.command`. Or, from the root of this repo, run:

```bash
node alt-text-generator/ghost-alt.mjs
```

Then open <http://localhost:4321>.

**Good to know**

- Your blog address and key are saved in `alt-text-generator/.env`, which git ignores.
- Before each save, the post's previous content is written to `alt-text-generator/ghost-alt-backups/`, which git also ignores.
- Images in HTML and Markdown cards are counted but must be edited in Ghost.
- Posts in Ghost's older format must be opened and saved in Ghost once before they can be edited here.

## Ghost Admin Tools

Tools in this folder are just GUIs of [gctools](https://github.com/TryGhost/gctools), a CLI provided by Ghost.

Folder: [`gctools/`](gctools/)

A small local server with a browser page for all 50 commands in [TryGhost/gctools](https://github.com/TryGhost/gctools), in one file with nothing to install.

| Group | Tools |
| --- | --- |
| Tags | Combine, add, remove, change from a CSV, delete, delete unused, keep only listed, clean up slugs |
| Authors | Replace, add, remove |
| Posts and pages | Status, access, tiers, public previews, find and replace, templates, feature images, podcast audio, canonical URLs, bring outside media into Ghost, pages to posts, delete |
| Import, export and reports | Update posts from JSON, export posts, export comments, blog statistics |
| Members | Complimentary access, newsletters, labels, split into two groups, clean up and compare member files |
| Staff | Roles, slugs, email notifications, bios, delete staff with no posts |
| Files | Create zips, split a zip, split or clean a Ghost export, download the media in an export |
| Demo content | Random posts, a full demo site |
| Undo | Put back what an earlier run changed |

"Remove an author" and "Undo" are not in gctools.

**Needs:** Node 18.17 or newer.

**Start it:** on a Mac, double-click `Ghost Admin Tools.command`. Or, from the root of this repo, run:

```bash
node gctools/ghost-gctools.mjs
```

Then open <http://localhost:4322>.

**Good to know**

- Every tool that changes something shows a preview first, where you can untick items. Deleting also asks you to type DELETE.
- Before each change, the previous version is written to `gctools/ghost-gctools-backups/`, which git ignores. These files can contain member email addresses.
- Undo cannot restore everything. Deleted posts, tags and labels come back as new copies with new IDs, without their comments, view counts or email history, and restored tags and labels are not put back on the posts and members that had them. Email-only posts, and scheduled posts whose date has passed, come back as drafts. Deleted staff accounts do not come back.
- Your key is only saved if you tick "Remember on this computer". It then goes in `gctools/.env`, which git ignores.
- With an Admin API key, the staff tools can only show a preview. Changing the menu and adding a demo author also need a staff access token.
- Complimentary access only opens "Paid members only" posts if Stripe is connected to your blog. The tool warns you when Ghost still counts a member as free.
- HEIC, AVIF and TIFF images can only be brought into Ghost on a Mac, which converts them to JPEG.

`ghost-combine-tags.html` is the earlier version of this tool, for combining tags and changing authors only. You can double-click it to open it, but Ghost 6.85 refused to connect to it that way in testing. If it does not connect for you, use `Ghost Admin Tools.command` instead. It has no preview, backups or undo.

## Social image maker

Folder: [`social-image-maker/`](social-image-maker/)

A static web page. Paste a link to a post, pick any of its images, and save it with the title on top. Works on phones too.

- Works with published posts and with preview links to drafts
- Uses the font the blog's theme gives its post titles. You can also use a Google font or a font file.
- Fills in the title. The tag, summary, author and site name can be switched on.
- Adds a credit to Unsplash photos only. It comes from the caption or, failing that, from the name Unsplash gives its downloads, so check the photographer's name in that case. Other images get no credit unless you type one.
- Story, portrait, square, link preview, wide, Pinterest and custom sizes, as PNG or JPEG
- Adjustable text size, weight, spacing, position, colors and shading. Drag the photo to move it.

**Needs:** a current browser. The launcher also needs Node 18 or newer.

**Start it:** on a Mac, double-click `Ghost Social Images.command`. Or, from the root of this repo, run:

```bash
node social-image-maker/serve.mjs
```

Then open <http://localhost:4323>.

**Putting it on a website, such as GitHub Pages**

Upload `index.html`; it is the whole tool. On GitHub, go to **Settings > Pages**, deploy from the `main` branch and `/ (root)`, then open `https://<account>.github.io/<repo>/social-image-maker/`. This publishes the repo's other files too. A private repo needs a paid or education GitHub plan for Pages, and the site itself is public.

- **Published posts** load through Ghost's [Content API](https://docs.ghost.org/content-api), which any website may use. `blog.agilebuckle.com` is built in. To use another blog, open "Connect a blog" on the page and paste its API URL and Content API key. They are remembered in that browser.
- **Previews of drafts** are not in that API, and Ghost refuses its Admin API to other websites even with a key. Add the tool to your blog as below, or use the bookmark under "Open a preview of a draft" on the page.
- **Fonts:** theme font files can't be read from another website, so the tool finds the font's name and gets it from Google Fonts. If the font isn't there, upload its file.

The built-in key is the read-only one Ghost already prints in every page of the blog. If it ever changes, update `BUILT_IN` in `index.html`.

**Adding it to your blog, so previews work**

Once the tool is on GitHub Pages, make a new page in Ghost (not a post), add an **HTML** card with this in it, and publish. Change the address if yours is different.

```html
<script>
fetch('https://agilebuckle.github.io/ghost-tools/social-image-maker/').then(r => r.ok ? r.text() : Promise.reject(r.status)).then(html => {
  const f = document.createElement('iframe');
  f.title = 'Ghost social images';
  f.allow = 'web-share; clipboard-write';
  f.style.cssText = 'position:fixed;inset:0;width:100%;height:100%;border:0;z-index:2147483647';
  f.srcdoc = html;
  document.body.style.overflow = 'hidden';
  document.body.append(f);
}).catch(e => document.body.prepend('The social image tool could not be loaded: ' + e));
</script>
```

Open that page's address on any device. Preview links, theme fonts and published posts all load directly, with no key. Anyone who finds the page can use it, but it gives them nothing they couldn't already open. The code runs as part of your blog, so only point it at a copy you control.

**Good to know**

- Opening `index.html` by double-clicking it will not work for loading posts, because browsers block pages opened as files. Uploading your own image still works.
- Nothing is sent to your blog or changed on it.
- If an image is hosted somewhere that blocks other pages, save it from your post and upload it in the tool.
