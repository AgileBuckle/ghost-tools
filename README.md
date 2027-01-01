# Ghost Tools

Standalone tools for a [Ghost](https://ghost.org) blog: two for bulk-editing through its Admin API, one for making social images from posts, and one for making trackable links. There is nothing to install or build beyond what each tool lists below.

| Tool | What it does | Start it |
| --- | --- | --- |
| [Alt text editor](#alt-text-editor) | Find and fill in missing image alt text | [`Ghost Alt Text.command`](alt-text-generator/Ghost%20Alt%20Text.command) or [`ghost-alt.mjs`](alt-text-generator/ghost-alt.mjs) |
| [Ghost Admin Tools](#ghost-admin-tools) | Every [TryGhost/gctools](https://github.com/TryGhost/gctools) command in one browser page | [`Ghost Admin Tools.command`](gctools/Ghost%20Admin%20Tools.command) |
| [Social image maker](#social-image-maker) | Turn a post's title and one of its images into a social post | [`Ghost Social Images.command`](social-image-maker/Ghost%20Social%20Images.command) or [`index.html`](social-image-maker/index.html) on a website |
| [UTM link generator](#utm-link-generator) | Add tracking tags to a link so you can see where visitors came from | [`index.html`](utm-generator/index.html) |

## Before you start

The alt text editor and Ghost Admin Tools ask for your Ghost address and an **Admin API key**. In Ghost Admin, go to **Settings > Integrations > Add custom integration** and copy the Admin API key. The Content API key will not work.

For the address, use the **API URL** shown next to the key. It is the address you open Ghost Admin at, without `/ghost` on the end. That is the same as your normal blog address, unless you set up a separate address for Ghost Admin.

Ghost Admin Tools also accepts a **staff access token**, which it needs to change staff accounts or the site menu. In Ghost Admin, open your own profile and scroll to the bottom to find it.

Both kinds of key can change and delete content on your blog. Keep it private and never commit it.

The social image maker and the UTM link generator need neither of these.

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

One HTML file with all 50 commands in [TryGhost/gctools](https://github.com/TryGhost/gctools). It runs in your browser, with nothing to install.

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

**Needs:** a current version of Firefox, Zen, Chrome or another modern browser. The launcher also needs Node 18 or newer.

**Start it:** on a Mac, double-click `Ghost Admin Tools.command`. Or, from the root of this repo, run:

```bash
node gctools/serve.mjs
```

Then open <http://localhost:4322>. Keep the terminal window open while you use it.

The launcher only opens the page from a `localhost` address, because Ghost refuses pages opened by double-clicking the HTML file. The tools in the Files group work either way.

**Good to know**

- "Stay logged in on this browser" saves the login in the browser's storage. The page can use the saved key but cannot read it back. "Forget saved login" removes it.
- Anyone who can use your browser profile can use the saved login. Do not put this page on a website.
- The saved login and backups belong to the address you opened the page at. Changing it, or clearing your browser data, loses them.
- Every tool that changes something shows a preview first, where you can untick items. Deleting also asks you to type DELETE.
- Before each change, the previous version is saved in the browser. Download the backups that matter, from the results or from "Undo an earlier run", which can also read a downloaded file. Backups can contain member email addresses.
- Undo cannot restore everything. Deleted posts, tags and labels come back as new copies with new IDs, without their comments, view counts or email history, and restored tags and labels are not put back on the posts and members that had them. Email-only posts, and scheduled posts whose date has passed, come back as drafts. Deleted staff accounts do not come back.
- With an Admin API key, the staff tools can only show a preview. Changing the menu and adding a demo author also need a staff access token.
- Complimentary access only opens "Paid members only" posts if Stripe is connected to your blog. The tool warns you when Ghost still counts a member as free.
- "Bring outside media into Ghost" and "Download the media in an export" can only copy files from sites that let web pages download them. The rest are listed as failed and left as they are.
- HEIC, AVIF and TIFF images are not converted, so they cannot be brought into Ghost.

`ghost-combine-tags.html` is the original tool, for combining tags and changing authors only. It has no preview, backups or undo.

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
- **Previews of drafts** are not in that API, and Ghost refuses its Admin API to other websites even with a key. Set up the relay below, or use the bookmark under "Open a preview of a draft" on the page.
- **Fonts:** theme font files can't be read from another website, so the tool finds the font's name and gets it from Google Fonts. If the font isn't there, upload its file.

The built-in key is the read-only one Ghost already prints in every page of the blog. If it ever changes, update `BUILT_IN` in `index.html`.

**Opening previews from a website**

[`relay.js`](social-image-maker/relay.js) is a small [Cloudflare Worker](https://developers.cloudflare.com/workers/) that fetches previews for the page. It needs a free Cloudflare account, and no Ghost key or change to your blog.

1. Check the two lists at the top of `relay.js`: the blogs it may read, and the websites that may use it.
2. In the Cloudflare dashboard, create a Worker, replace its code with the contents of `relay.js`, and deploy it.
3. Put the Worker's address in `relay: ''` under `BUILT_IN` in `index.html`, and publish the page again.

Preview links then work on any device. The relay only reads what anyone with the link could open, and refuses other blogs and the Ghost admin area. Published posts keep working if it is ever down.

**Good to know**

- Opening `index.html` by double-clicking it will not work for loading posts, because browsers block pages opened as files. Uploading your own image still works.
- Nothing is sent to your blog or changed on it.
- If an image is hosted somewhere that blocks other pages, save it from your post and upload it in the tool.

## UTM link generator

Folder: [`utm-generator/`](utm-generator/)

One HTML file. Paste a link, choose where you are sharing it, and copy the tagged link. Every field says what it is for and when to leave it empty.

**Needs:** a current browser. It works offline, and nothing you type is sent or saved.

**Start it:** double-click `index.html`.

**Good to know**

- It offers the five tags that Ghost's analytics and [Umami](https://docs.umami.is/docs/utm) record: source, medium, campaign, content and term.
- Anything else already in the link is kept. Old UTM tags are replaced, and `ref` and `source` are removed because Ghost would count them instead of your source. The page tells you what it removed.
- To change the choices, edit `SOURCES` and `MEDIUMS` in `index.html`.
