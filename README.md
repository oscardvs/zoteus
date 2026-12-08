<div align="center">

# Zoteus

**A Zotero MCP server, so you can ask Claude or ChatGPT about the papers in your Zotero library.**

[![npm](https://img.shields.io/npm/v/@oscardvs/zoteus.svg?color=2ea44f)](https://www.npmjs.com/package/@oscardvs/zoteus)
[![npm downloads](https://img.shields.io/npm/dm/@oscardvs/zoteus.svg)](https://www.npmjs.com/package/@oscardvs/zoteus)
[![CI](https://github.com/oscardvs/zoteus/actions/workflows/ci.yml/badge.svg)](https://github.com/oscardvs/zoteus/actions/workflows/ci.yml)
[![Node](https://img.shields.io/node/v/@oscardvs/zoteus.svg?color=2ea44f)](https://www.npmjs.com/package/@oscardvs/zoteus)
[![License: MIT](https://img.shields.io/badge/License-MIT-2ea44f.svg)](./LICENSE)

</div>

<p>
<img alt="Claude in the browser answering a question from a Zotero library through Zoteus. The question is typed, the Zoteus tools run, and the answer arrives with a verbatim passage, its page number, and APA references." src="docs/assets/demo.gif" width="560">
<a href="https://zoteus.com/#chatgpt"><img alt="The ChatGPT app on an iPhone with the Zoteus plugin. Asked for Yann LeCun's latest paper, it adds the paper and its PDF to a Zotero collection, highlights and comments on the PDF, and explains the paper with page numbers." src="docs/assets/demo-chatgpt.gif" width="236"></a>
</p>

<sub>On the left, claude.ai in the browser. On the right, the ChatGPT app on an iPhone with the Zoteus plugin, sped up.</sub>

Zoteus lets Claude Desktop, claude.ai, ChatGPT, Claude Code, Cursor and other MCP clients work with your [Zotero](https://www.zotero.org) library. You can ask where you read something and get the passage back with its page number, compare what a set of papers says, format a bibliography in any CSL style, add a paper by its DOI, and have it tag and file things for you.

It's built around checking what the AI tells you. When it quotes a paper it gives you the page, and it can show you the PDF page itself.

It is free and open source when it runs on your own computer, with every feature included. If you would rather not install anything, or you want it in claude.ai or ChatGPT, there is a hosted version at [zoteus.com](https://zoteus.com/pricing).

## Install

Most clients need nothing downloaded: the client fetches Zoteus with `npx` the first time it starts. If you have never set up an MCP server before, [`docs/getting-started.md`](./docs/getting-started.md) walks through it.

| Client | How |
|---|---|
| **Claude Desktop** | Download the bundle for your system from the [latest release](https://github.com/oscardvs/zoteus/releases/latest) (`zoteus-macos.mcpb`, `zoteus-windows.mcpb` or `zoteus-linux.mcpb`) and double-click it. This install has a settings screen under **Settings → Extensions → Zoteus** and lets you set permissions per tool. |
| **Claude Code** | `claude mcp add --transport stdio zoteus -- npx -y @oscardvs/zoteus` |
| **Claude Code, as a plugin** | `/plugin marketplace add oscardvs/zoteus`, then `/plugin install zoteus@zoteus`. You get the same server plus four research skills, which teach Claude to quote passages with their pages, build evidence tables, cite, and tidy the library. To set the optional API key, open `/plugin`, pick Zoteus and choose **Configure options**. Claude Desktop shows no settings for plugins, so use the `.mcpb` there. More in [`plugins/zoteus`](./plugins/zoteus). |
| **Cursor, VS Code, Zed, Codex, Gemini CLI and other MCP clients** | `npx add-mcp @oscardvs/zoteus`, or add `npx -y @oscardvs/zoteus` as a stdio server by hand. |
| **claude.ai in the browser** | Add a custom connector that points at [hosted Zoteus](https://zoteus.com/pricing) or at [your own remote instance](./docs/remote-oauth.md). |
| **ChatGPT** | Open [Zoteus in ChatGPT's plugin directory](https://chatgpt.com/plugins/plugin_asdk_app_6adcac3c4d8c81918b04f04ec0640974) (or search **Plugins** for Zoteus), click **Install plugin** and sign in with your Zotero account. You don't need Developer mode. This goes through [hosted Zoteus](https://zoteus.com/pricing), because ChatGPT only connects to servers on the internet, so the `npx` install doesn't work there. If you run [your own remote instance](./docs/remote-oauth.md#connect-from-chatgpt), you add it as a custom MCP server instead, which OpenAI offers on its Business, Enterprise and Edu plans. |

Then open the Zotero desktop app. While it is running, Zoteus reads every library the app holds (yours and any group libraries synced into it) without a cloud key, and on Zotero 10 or later it writes to them too. You only need a Zotero API key for sync, for group libraries the app doesn't hold, and for when the app is closed:

```bash
claude mcp add --transport stdio zoteus -e ZOTERO_API_KEY=xxxxx -- npx -y @oscardvs/zoteus
```

You can create a key at [zotero.org/settings/keys](https://www.zotero.org/settings/keys). In the desktop app, turn on **Settings → Advanced → "Allow other applications on this computer to communicate with Zotero"**. There is a step-by-step guide for each client, with screenshots, at [zoteus.com/docs/connect-claude-to-zotero](https://zoteus.com/docs/connect-claude-to-zotero/).

A `.mcpb` you installed by hand (or an older `.dxt`) doesn't update itself. If you turn on **Check for updates** in the extension settings (or set `ZOTEUS_UPDATE_CHECK=true`), Zoteus asks GitHub once a day and `zotero_whoami` tells you in the chat when a newer version is out. Then download the new bundle and install it over the old one. The check is off by default. Installs that run through `npx -y` pick up new versions on their own, though `npx` can reuse a cached copy for a while.

## What it does

**Search your library.** Search works by keyword and by meaning over titles, abstracts, authors and tags, and by keyword inside your PDFs and notes, and the matching passage comes back with its page number. Your own notes and PDF annotations are indexed under the paper they belong to, so you can ask things like "where did I object to this?". If you set `ZOTEUS_INDEX_FULLTEXT` (or pass `fulltext:true` to `zotero_index`), search by meaning also covers the body text of your PDFs, within limits you can configure, so a claim that never made it into an abstract can still be found.

**Read the passage and look at the page.** `zotero_get_fulltext` returns the relevant passage with its nearest heading and its page. If Zotero hasn't indexed a PDF or EPUB yet, Zoteus extracts the text itself, from the running app or from Zotero's storage folder, so a file you added a minute ago is readable straight away. It can also return a PDF's table of contents and any page range, so working through a 400-page book takes a few small calls instead of one huge one. `zotero_pdf_images` renders a page as an image the model can look at, which helps with figures, tables, equations and scanned pages, and it can pull out the images embedded in a page.

**Cite.** Bibliographies are built from the citation data already in your library and formatted with [citeproc-js](https://citeproc-js.readthedocs.io), in any [CSL](https://citationstyles.org) style from the official styles repository. `zotero_word_document` writes a .docx whose citations are live Zotero fields ([`docs/word-documents.md`](./docs/word-documents.md); refreshing those fields in Word hasn't been verified yet).

**Add papers.** Give it a DOI or an arXiv id and it fetches the metadata and files the item. That works with nothing else installed. If you run a Zotero translation-server it also handles ISBN, PMID and URLs ([`docs/resolver.md`](./docs/resolver.md)). `zotero_import` reads BibTeX, RIS and CSL-JSON, can find a DOI or arXiv id on the first pages of a PDF, and can check whether you already have the item before saving it ([`docs/importing-bibliographies.md`](./docs/importing-bibliographies.md)).

**Change your library, carefully.** It can create items, edit them, tag them and sort them into collections. Each write checks the item's version first, so it won't overwrite a change made somewhere else in the meantime. Deleting moves items to Zotero's trash, where you can restore them. Permanent deletion is off unless you set `ZOTEUS_ALLOW_DELETE=true`, and even then every call has to confirm it. Other edits can't be undone, so you can ask to preview a metadata change before it is applied. `zotero_merge_items` merges duplicates: it previews first, fills in only what the main record is missing, and moves notes and attachments across before trashing the empty copies ([`docs/duplicates-and-merging.md`](./docs/duplicates-and-merging.md)).

**Write through the desktop app.** When Zotero is running, items, tags, collections, saved searches, merges, attachments, annotations and the trash are all written straight to the app, with no cloud key, in your own library and in any group library the app holds. On Zotero 10 and later this uses the local API, behind a key you allow once in Zotero ("Always Allow", stored for your user account only; [what that means](docs/writing.md)). The local API in Zotero 9 and earlier is read-only, so there Zoteus adds items and annotations the way the browser connector does. When the app isn't running, or for a group it doesn't hold, writes go through the cloud Web API.

**Annotate PDFs and keep notes.** `zotero_annotate` adds highlights, underlines and notes, the same kind the Zotero PDF reader makes. You quote the passage and Zoteus finds where it sits on the page, across line breaks and hyphenation, so nobody has to supply coordinates. `zotero_attach_file` attaches a local file or a URL to any item. The note tools write Zotero notes from Markdown and turn `[@ITEMKEY, p. 12]` into real Zotero citations that open the paper and stay live in Word. `zotero_annotation_digest` lists the highlights and comments on a paper or a whole collection, and `zotero_save_annotation_digest` saves them as a note laid out like Zotero's own "Add Note from Annotations", with each highlight still linked to its place in the PDF ([`docs/notes.md`](./docs/notes.md)).

**Check a draft.** `zotero_check_citations` reads a Markdown, LaTeX or plain-text draft and finds every citation in it, whether pandoc, `\cite`, author-year, numbered, a DOI or `[@ITEMKEY]`. It tells you which ones are in your library and which aren't, and looks up each direct quotation in the cited PDF to tell you whether it is there, on which page, or what the source actually says. It only reads, and it checks the wording, not whether the citation supports your point ([`docs/checking-a-draft.md`](./docs/checking-a-draft.md)).

**Screen with a review team.** `zotero_screen_items` records include, exclude and maybe decisions, with reasons and per reviewer, as Zotero tags in the group library, so they sync to everyone and stay in Zotero if you ever stop using Zoteus. `zotero_review` gives each reviewer a blind queue, counts agreement with Cohen's kappa, gives you the PRISMA flow numbers with a Mermaid diagram, and finds duplicates in the review collection. `zotero_activity` shows what was added, changed and annotated recently, and by whom ([`docs/screening-and-review-teams.md`](./docs/screening-and-review-teams.md)).

**Pull evidence together.** `zotero_evidence_table` turns gathered passages into a Markdown or CSV table, and the quotes in it can't drift from the passages they cite ([`docs/evidence-tables.md`](./docs/evidence-tables.md)). `zotero_save_extraction` stores the fields you pull out of each paper (sample size, method, country, outcome) as a child note that syncs, checking each quote against the paper, and `zotero_extraction_table` collects them for a whole collection and lists what is missing ([`docs/extraction.md`](./docs/extraction.md)).

**Follow the literature.** `zotero_scholar` looks up a paper's references, the works citing it and related works through OpenAlex, with Crossref as a fallback, and marks the ones already in your library. It also reports an open-access PDF when OpenAlex knows of one, which `zotero_attach_file` can fetch, and retraction or correction notices from Crossref and OpenAlex, reported as records rather than a verdict ([`docs/scholar.md`](./docs/scholar.md), [`docs/open-access-pdfs.md`](./docs/open-access-pdfs.md), [`docs/retraction-notices.md`](./docs/retraction-notices.md)). `zotero_suggest_related` finds items in your library that cite each other, and `zotero_relate_items` links them as Related ([`docs/related-items.md`](./docs/related-items.md)).

A few more things that are easy to miss. Scanned PDFs with no text layer can be read through an optional OCR engine ([`docs/ocr.md`](./docs/ocr.md)). Each library gets its own search index, and `zotero_semantic_search` can search several at once ([`docs/multiple-library-indexes.md`](./docs/multiple-library-indexes.md)). `ZOTEUS_EMBEDDINGS=ollama` builds the index through a local Ollama with no API key ([`docs/ollama.md`](./docs/ollama.md)), and `zoteus index build` builds it from the [command line](./docs/cli.md). For agents, there are 47 tools with structured outputs (49 over HTTP, which adds the generic `search` and `fetch`), MCP resources and prompts, and a generated tool tree for the [code execution with MCP](https://www.anthropic.com/engineering/code-execution-with-mcp) pattern ([`docs/code-execution.md`](./docs/code-execution.md)).

## How it talks to Zotero

When the Zotero desktop app is running, Zoteus talks to it directly. Reads use Zotero's local API and need no key, including full PDFs, saved-search results and building the search index. Writes go to the app too, for every library it holds. The cloud Web API v3 is the fallback, and you still need it for sync, for group libraries the app doesn't hold, and for writing while the app is closed. [`docs/writing.md`](./docs/writing.md) has the details.

To write to a group library, the group's settings have to let you edit it. A group the app holds is written through the app on Zotero 10 or later. Any other group goes through the cloud, which needs a `ZOTERO_API_KEY` with write access to that group. Refer to the group by the numeric `library_id` that `zotero_groups` returns (`library_type:"group"` on its own isn't enough), and use collection keys from that same group. See [Group libraries](./docs/writing.md#group-libraries).

If you are new to it, start with one passage you can check yourself: pick a [client and connection](https://zoteus.com/docs/), check that [search is ready](https://zoteus.com/docs/search-readiness/), then [find and verify a passage](https://zoteus.com/docs/first-research-task/). You don't need a full index for that. If your PDFs are only on your computer, in WebDAV or scanned, read [PDF availability](https://zoteus.com/docs/missing-pdfs/) first.

### Search by meaning

The first `zotero_semantic_search` builds the index in the background. On a very large library you can run `zotero_index` with `action:"build"` yourself and check `action:"status"` until it finishes. The build reads your library the same way every other read does, so it needs no cloud key while the app is running, for your own library and, on Zotero 10 or later, for any group the app holds.

Keyword search (BM25) works everywhere with nothing extra. Ranking by meaning on your own machine needs `@huggingface/transformers`, which the desktop bundle can't include because, with onnxruntime's native binaries, it comes to about 700 MB. Install it in a folder of its own:

```bash
mkdir -p ~/.zoteus-deps && cd ~/.zoteus-deps && npm init -y && npm i @huggingface/transformers
```

Then set `ZOTEUS_TRANSFORMERS_PATH` to `~/.zoteus-deps/node_modules`. Don't use `npm i -g`: Claude Desktop runs the server on its own built-in Node, so a global install under a version manager ends up next to a Node the extension never uses. If vectors aren't available, `zotero_index` status, `zotero_whoami` and `zotero_semantic_search` say so instead of quietly returning nothing. More in [`docs/semantic-search.md`](./docs/semantic-search.md).

If you embed through an API instead, a full-text build of a 10,000-item library is tens of thousands of requests, and at the default pace it runs into OpenAI's tokens-per-minute limit whatever your tier. A request that gets rate-limited waits and retries instead of failing, and a build that still stops early keeps what it indexed. Run `zotero_index action:"build"` again and it carries on with only the passages that have no vector yet (`action:"refresh"` is the one that starts over). To pace it from the start, set `ZOTEUS_EMBED_BATCH_SIZE=256` and `ZOTEUS_EMBED_BATCH_DELAY_MS=8000`. See [when a build gets rate-limited](./docs/semantic-search.md#when-a-build-gets-rate-limited).

## Configuration

| Variable | Default | Purpose |
|---|---|---|
| `ZOTERO_API_KEY` | none | Cloud access, for sync, groups the app doesn't hold, and writes without the desktop app. Optional otherwise. |
| `ZOTEUS_LOCAL` | `auto` | `auto\|on\|off`: whether to use the Zotero desktop app |
| `ZOTEUS_LOCAL_API_KEY` | none | Supplies the Zotero 10+ desktop write key up front, instead of allowing it once in the app |
| `ZOTEUS_EMBEDDINGS` | `local` | `local\|ollama\|openai\|gemini\|off`, for search by meaning |
| `ZOTEUS_EMBEDDING_MODEL` | provider default | The model to embed with, `local` included. `Xenova/all-MiniLM-L6-v2` is the default; use `Xenova/multilingual-e5-small` for a German or otherwise multilingual library |
| `ZOTEUS_EMBEDDING_DTYPE` | `fp32` | Weight precision of the on-device model. `q8` downloads `Xenova/multilingual-e5-small` at 129 MB instead of 465 MB. Anything other than `fp32` counts as a different embedder, so changing it needs one rebuild |
| `ZOTEUS_EMBED_BATCH_SIZE` | `32` | Passages per embedding call. Lower it if an API provider rejects a whole request (OpenAI answers `400` above 300K tokens per request) |
| `ZOTEUS_EMBED_BATCH_DELAY_MS` | `0` | Pause between embedding calls. Raise it if an API provider rate-limits a large build; `256` and `8000` together keep a full-text build near 400K tokens a minute |
| `ZOTEUS_INDEX_OWN_WORDS` | `true` | Index your own child notes and PDF annotations as searchable passages |
| `ZOTEUS_INDEX_FULLTEXT` | `false` | Index PDF body text for search by meaning. Off by default because it is slow and, with an API embedder, costs money |
| `ZOTEUS_INDEX_BACKEND` | `auto` | `auto\|sqlite\|memory`: where the index lives. `auto` uses SQLite (FTS5) on Node 22.13+, which is what a large library needs |
| `ZOTEUS_INDEX_MIN_FREE_MB` | 5% of RAM (Linux) | An index job stops itself, keeping what it saved, when free memory (RAM plus swap) drops below this, rather than being killed by the system. `0` turns it off |
| `ZOTEUS_TRANSFORMERS_PATH` | none | Where to find `@huggingface/transformers` for `local` embeddings when the install can't see it (the desktop extension) |
| `ZOTEUS_LOG_FILE` | none | Appends every log line to this file, for a server that runs without a terminal |
| `ZOTEUS_ALLOW_DELETE` | `false` | Must be `true` or `zotero_delete_items` refuses every call. The tool stays listed unless `ZOTEUS_READ_ONLY=true` |
| `ZOTEUS_SEARCH_FETCH_TOOLS` | `true` over HTTP, `false` on stdio | Adds the generic read-only `search` and `fetch` tools that ChatGPT's deep research and company knowledge call |

The full list is in [`docs/configuration.md`](./docs/configuration.md). To run a shared or remote instance yourself, on loopback or behind your own proxy, see [`docs/remote-oauth.md`](./docs/remote-oauth.md).

## Documentation

The guides live at **[zoteus.com/docs](https://zoteus.com/docs)**, including [connecting Claude](https://zoteus.com/docs/connect-claude-to-zotero/), [connecting ChatGPT](https://zoteus.com/docs/connect-chatgpt-to-zotero/), [group libraries for review teams](https://zoteus.com/docs/group-libraries-for-review-teams/) and [how Zoteus compares with zotero-mcp](https://zoteus.com/docs/zoteus-and-zotero-mcp/).

In this repository: [Getting started](./docs/getting-started.md) · [Configuration](./docs/configuration.md) · [Import and resolver](./docs/resolver.md) · [Importing bibliographies](./docs/importing-bibliographies.md) · [Duplicates and merging](./docs/duplicates-and-merging.md) · [Architecture](./docs/architecture.md) · [Safe writes](./docs/writing.md) · [Notes and annotation digests](./docs/notes.md) · [Checking a draft](./docs/checking-a-draft.md) · [Threat model](./docs/threat-model.md) · [Citations](./docs/citations.md) · [Word documents](./docs/word-documents.md) · [Evidence tables](./docs/evidence-tables.md) · [Structured extraction](./docs/extraction.md) · [Related items](./docs/related-items.md) · [Semantic search](./docs/semantic-search.md) · [Several library indexes](./docs/multiple-library-indexes.md) · [Ollama embeddings](./docs/ollama.md) · [OCR](./docs/ocr.md) · [Scholarly context](./docs/scholar.md) · [Open-access PDFs](./docs/open-access-pdfs.md) · [Retraction notices](./docs/retraction-notices.md) · [Command line](./docs/cli.md) · [Lab setup](./docs/lab-setup.md) · [Screening and review teams](./docs/screening-and-review-teams.md) · [Code execution](./docs/code-execution.md) · [Deployment](./docs/deployment.md) · [Uninstall](./docs/uninstall.md)

Zoteus is listed in the [MCP Registry](https://registry.modelcontextprotocol.io) as `io.github.oscardvs/zoteus`, on [mcpservers.org](https://mcpservers.org), and in Citation Styler's [overview of Zotero MCP projects](https://citationstyler.com/en/knowledge/zotero-and-mcp-all-projects-at-a-glance-to-connect-your-library-with-ai/).

## Uninstall

Everything Zoteus works out for itself (the search index, the on-device model weights, the update-check cache and the local write key) goes into one folder. That is `ZOTEUS_DATA_DIR` if you set it, and otherwise your system's usual application-data folder. To remove Zoteus, stop the server, take it out of your MCP client's configuration and delete that folder. Your Zotero library lives somewhere else and isn't touched. The paths for each system are in [`docs/uninstall.md`](./docs/uninstall.md).

## Privacy

Zoteus runs on your computer, or on the server you set it up on. Usage logging is off by default. What a tool returns goes to the AI client you use, and the features you turn on contact Zotero and whichever scholarly, PDF or embedding services they need. The full policy is in [`PRIVACY.md`](./PRIVACY.md).

## Contributing

Contributions are welcome, see [`CONTRIBUTING.md`](./CONTRIBUTING.md). Zoteus is MIT licensed.

## Acknowledgements

Zoteus is built on the [Model Context Protocol](https://modelcontextprotocol.io), the [Zotero Web API](https://www.zotero.org/support/dev/web_api/v3/basics), [citeproc-js](https://citeproc-js.readthedocs.io) and the [Citation Style Language](https://citationstyles.org). It is not affiliated with or endorsed by the Corporation for Digital Scholarship or Zotero.

citeproc-js implements the Citation Style Language. (c) Frank Bennett, used under the Common Public Attribution License 1.0. <https://citationstyles.org/> Dependency notices are collected in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
