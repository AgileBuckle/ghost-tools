# Ghost Tools

Standalone tools for bulk-editing a [Ghost](https://ghost.org) blog through its Admin API. There is nothing to install or build beyond what each tool lists below.

| Tool | What it does | Start it |
| --- | --- | --- |
| [Alt text editor](#alt-text-editor) | Find and fill in missing image alt text | [`Ghost Alt Text.command`](alt-text-generator/Ghost%20Alt%20Text.command) or [`ghost-alt.mjs`](alt-text-generator/ghost-alt.mjs) |
| [Ghost Admin Tools](#ghost-admin-tools) | Every [TryGhost/gctools](https://github.com/TryGhost/gctools) command in one browser page | [`Ghost Admin Tools.command`](gctools/Ghost%20Admin%20Tools.command) or [`ghost-gctools.mjs`](gctools/ghost-gctools.mjs) |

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
