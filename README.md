# Ghost Tools

Standalone tools for bulk-editing a [Ghost](https://ghost.org) blog through its Admin API. There is nothing to install or build beyond what each tool lists below.

| Tool | What it does | Start it |
| --- | --- | --- |
| [Alt text editor](#alt-text-editor) | Find and fill in missing image alt text | [`Ghost Alt Text.command`](alt-text-generator/Ghost%20Alt%20Text.command) or [`ghost-alt.mjs`](alt-text-generator/ghost-alt.mjs) |
| [Ghost Admin Tools](#ghost-admin-tools) | Every [TryGhost/gctools](https://github.com/TryGhost/gctools) command in one browser page | [`ghost-admin-tools.html`](gctools/ghost-admin-tools.html) |

## Before you start

Both tools ask for your blog address and an **Admin API key**. In Ghost Admin, go to **Settings > Integrations > Add custom integration** and copy the Admin API key. The Content API key will not work.

Ghost Admin Tools also accepts a **staff access token**, which it needs to change staff accounts or the site menu. In Ghost Admin, open your own profile and scroll to the bottom to find it.

Both kinds of key can change and delete content on your blog. Keep it private and never commit it.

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

**Needs:** a current version of Firefox, Zen, Chrome or another modern browser.

**Start it:** double-click `ghost-admin-tools.html`.

**Good to know**

- Your blog has to accept requests from a page opened as a file. Standard Ghost refuses them (tested with 6.85), so this depends on your hosting setup. If it does not connect, run `python3 -m http.server 4322 --bind 127.0.0.1` in the `gctools` folder and open <http://localhost:4322/ghost-admin-tools.html>, which Ghost does accept.
- "Stay logged in on this browser" saves the login in the browser's storage. The page can use the saved key but cannot read it back. "Forget saved login" removes it.
- Anyone who can use your browser profile can use the saved login. In Chrome, other HTML files you open from your computer may be able to use it too. Do not put this page on a website.
- Moving or renaming the file, or clearing your browser data, may erase the saved login and the backups.
- Every tool that changes something shows a preview first, where you can untick items. Deleting also asks you to type DELETE.
- Before each change, the previous version is saved in the browser. Download the backups that matter, from the results or from "Undo an earlier run", which can also read a downloaded file. Backups can contain member email addresses.
- Undo cannot restore everything. Deleted posts, tags and labels come back as new copies with new IDs, without their comments, view counts or email history, and restored tags and labels are not put back on the posts and members that had them. Email-only posts, and scheduled posts whose date has passed, come back as drafts. Deleted staff accounts do not come back.
- With an Admin API key, the staff tools can only show a preview. Changing the menu and adding a demo author also need a staff access token.
- Complimentary access only opens "Paid members only" posts if Stripe is connected to your blog. The tool warns you when Ghost still counts a member as free.
- "Bring outside media into Ghost" and "Download the media in an export" can only copy files from sites that let web pages download them. The rest are listed as failed and left as they are.
- HEIC, AVIF and TIFF images are not converted, so they cannot be brought into Ghost.

`ghost-combine-tags.html` is the original tool, for combining tags and changing authors only. It has no preview, backups or undo.
