# Ghost Tools

Standalone tools for bulk-editing a [Ghost](https://ghost.org) blog through its Admin API. There is nothing to install or build beyond what each tool lists below.

| Tool | What it does | Start it |
| --- | --- | --- |
| [Alt text editor](#alt-text-editor) | Find and fill in missing image alt text | [`Ghost Alt Text.command`](alt-text-generator/Ghost%20Alt%20Text.command) or [`ghost-alt.mjs`](alt-text-generator/ghost-alt.mjs) |
| [Ghost Admin Tools](#ghost-admin-tools) | Combine tags and bulk-edit post authors | [`ghost-combine-tags.html`](gctools/ghost-combine-tags.html) |

## Before you start

Both tools ask for your blog address and an **Admin API key**. In Ghost Admin, go to **Settings > Integrations > Add custom integration** and copy the Admin API key. The Content API key will not work.

The Admin API key can change and delete content on your blog. Keep it private and never commit it.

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

A single web page that talks to Ghost directly from your browser.

- **Combine Tags:** merge one or more source tags into a primary tag, and optionally delete the source tags
- **Bulk Authors:** replace an author, add an author to all posts or to posts with a certain tag, or remove an author

**Needs:** a web browser.

**Start it:** open `gctools/ghost-combine-tags.html` in your browser. The key is not saved, so you enter it each time.

**Good to know**

- Changes apply to your live blog as soon as you run them. There is no backup, confirmation step or undo, so export your content from Ghost Admin first.
- "Delete source tags after combining" is on by default, and tags are deleted even if some posts failed to update. Turn it off, check the results, then delete the old tags in Ghost.
- Combine Tags updates posts only, not Ghost pages.
