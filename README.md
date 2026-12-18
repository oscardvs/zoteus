<div align="center">

# Zoteus

**A Zotero MCP server for Claude, ChatGPT and any other MCP client.**

Ask questions about your papers and get answers quoted from your own PDFs, with page numbers.

[![Add to ChatGPT](https://img.shields.io/badge/Add_to-ChatGPT-1C1917?style=for-the-badge)](https://chatgpt.com/plugins/plugin_asdk_app_6adcac3c4d8c81918b04f04ec0640974)
[![Download for Claude Desktop](https://img.shields.io/badge/Download_for-Claude_Desktop-1C1917?style=for-the-badge)](https://github.com/oscardvs/zoteus/releases/latest)
[![Install in Cursor](https://img.shields.io/badge/Install_in-Cursor-1C1917?style=for-the-badge)](https://cursor.com/en/install-mcp?name=zoteus&config=eyJjb21tYW5kIjoibnB4IiwiYXJncyI6WyIteSIsIkBvc2NhcmR2cy96b3RldXMiXX0%3D)
[![Install in VS Code](https://img.shields.io/badge/Install_in-VS_Code-1C1917?style=for-the-badge)](https://vscode.dev/redirect/mcp/install?name=zoteus&config=%7B%22command%22%3A%22npx%22%2C%22args%22%3A%5B%22-y%22%2C%22%40oscardvs%2Fzoteus%22%5D%7D)

[![npm](https://img.shields.io/npm/v/@oscardvs/zoteus.svg?color=2ea44f)](https://www.npmjs.com/package/@oscardvs/zoteus)
[![npm downloads](https://img.shields.io/npm/dm/@oscardvs/zoteus.svg)](https://www.npmjs.com/package/@oscardvs/zoteus)
[![CI](https://github.com/oscardvs/zoteus/actions/workflows/ci.yml/badge.svg)](https://github.com/oscardvs/zoteus/actions/workflows/ci.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-2ea44f.svg)](./LICENSE)

</div>

<p align="center">
  <img alt="Claude in the browser answering a question from a Zotero library through Zoteus: the question is typed, the Zoteus tools run, and the answer arrives with a verbatim passage, its page number, and APA references." src="docs/assets/demo.gif" height="460">
  &nbsp;
  <img alt="ChatGPT on an iPhone with the Zoteus plugin: asked to find Yann LeCun's latest paper, it adds the paper and its PDF to the Reading list collection, highlights it in three colours, and explains it with page references." src="docs/assets/demo-chatgpt.webp" height="460">
</p>

## Try it

Once Zoteus is connected, ask things like:

- *What do the papers in my Thesis collection say about sample size? Quote them with page numbers.*
- *Add 10.1038/s41586-020-2649-2 to my Reading list collection.*
- *Here's my draft. Which citations aren't in my library, and are the quotes accurate?*
- *Highlight the sentence where Smith defines resilience.*
- *Make an APA bibliography of everything tagged chapter-2.*

## What it can do

- **Search** by keyword or by meaning, including your own notes and PDF highlights.
- **Quote** the passage that answers the question, with its page number.
- **Look at pages.** Figures, tables and scanned PDFs come back as images.
- **Cite** in any CSL style.
- **Add papers** by DOI or arXiv id, import BibTeX and RIS, merge duplicates.
- **Write back** notes, tags, collections, highlights, extraction tables and links between related papers. Deleting moves things to the trash.
- **Check a draft** for citations that aren't in your library and quotes that don't match the source.
- **Screen with a team**: include and exclude decisions per reviewer, Cohen's kappa, PRISMA counts.
- **Follow the literature**: references, citing papers, open-access copies and retraction notices, from OpenAlex and Crossref.

While the Zotero app is open, Zoteus reads straight from it, so you don't need an API key. On Zotero 10 it writes through the app too.

Zoteus is free and open source on your own computer, with every feature included. If you'd rather not install anything, there's a [hosted version](https://zoteus.com/pricing).

## Install

**Claude Desktop.** Download the bundle for your system from the [latest release](https://github.com/oscardvs/zoteus/releases/latest) (`zoteus-macos.mcpb`, `zoteus-windows.mcpb` or `zoteus-linux.mcpb`) and double-click it.

**ChatGPT.** Zoteus runs in ChatGPT on [hosted Zoteus](https://zoteus.com/pricing). Start the 14-day free trial there to get a licence key. Then open [Zoteus in ChatGPT](https://chatgpt.com/plugins/plugin_asdk_app_6adcac3c4d8c81918b04f04ec0640974), click **Install plugin**, paste the key and sign in with your Zotero account.

**Claude Code**

```bash
claude mcp add --transport stdio zoteus -- npx -y @oscardvs/zoteus
```

Or install the plugin, which adds four research skills: `/plugin marketplace add oscardvs/zoteus`, then `/plugin install zoteus@zoteus`.

**Cursor, VS Code, Codex, Zed, Gemini CLI and the rest**

```bash
npx add-mcp @oscardvs/zoteus
```

Or add it to your client's config by hand:

```json
{
  "mcpServers": {
    "zoteus": {
      "command": "npx",
      "args": ["-y", "@oscardvs/zoteus"]
    }
  }
}
```

**claude.ai in the browser.** Add a custom connector that points at [hosted Zoteus](https://zoteus.com/pricing) or at [your own server](./docs/remote-oauth.md).

### Then let Zoteus talk to Zotero

Open Zotero, go to **Settings → Advanced** and tick **Allow other applications on this computer to communicate with Zotero**. Hosted Zoteus doesn't need this.

A [Zotero API key](https://www.zotero.org/settings/keys) is optional. Add one as `ZOTERO_API_KEY` for group libraries the app doesn't hold, or to use Zoteus while Zotero is closed. In Claude Desktop it goes in **Settings → Extensions → Zoteus**.

Guides with screenshots for each client: [zoteus.com/docs](https://zoteus.com/docs/connect-claude-to-zotero/).

<details>
<summary><b>Updating the Claude Desktop bundle</b></summary>

The `.mcpb` doesn't update itself. Turn on **Check for updates** in its settings and Zoteus will tell you in chat when a new version is out. Then download the new bundle and double-click it. `npx` installs pick up new versions on their own, though `npx` can reuse a cached copy for a while.

</details>

## Search by meaning

Keyword search works right away. Search by meaning needs an embedding model. Pick one:

- **On your machine.** Install the model runtime once, in its own folder, and point Zoteus at it:

  ```bash
  mkdir -p ~/.zoteus-deps && cd ~/.zoteus-deps && npm init -y && npm i @huggingface/transformers
  ```

  Then set `ZOTEUS_TRANSFORMERS_PATH` to the full path of that `node_modules` folder, such as `/Users/you/.zoteus-deps/node_modules`.
- **Ollama.** Set `ZOTEUS_EMBEDDINGS=ollama` ([setup](./docs/ollama.md)).
- **An API.** Set `ZOTEUS_EMBEDDINGS=openai` with `OPENAI_API_KEY`, or `gemini` with `GEMINI_API_KEY`. Your text is sent to that provider.

The first search builds the index in the background. More in [docs/semantic-search.md](./docs/semantic-search.md).

## Configuration

Everything is optional. The settings people change most:

| Variable | Default | What it does |
|---|---|---|
| `ZOTERO_API_KEY` | none | Cloud access: groups the app doesn't hold, and Zotero closed |
| `ZOTEUS_EMBEDDINGS` | `local` | `local`, `ollama`, `openai`, `gemini` or `off` |
| `ZOTEUS_INDEX_FULLTEXT` | `false` | Also index the body text of your PDFs, not only titles, abstracts and notes |
| `ZOTEUS_EMBED_BATCH_SIZE` | `32` | Passages per embedding request |
| `ZOTEUS_EMBED_BATCH_DELAY_MS` | `0` | Pause between requests. If an API rate-limits a big build, try `256` and `8000` |
| `ZOTEUS_READ_ONLY` | `false` | Only offer tools that don't change your library |

The full list is in [docs/configuration.md](./docs/configuration.md).

## Docs

- [Getting started](./docs/getting-started.md)
- [Configuration](./docs/configuration.md)
- [Search by meaning](./docs/semantic-search.md)
- [How writes work, and group libraries](./docs/writing.md)
- [Checking a draft](./docs/checking-a-draft.md)
- [Screening with a review team](./docs/screening-and-review-teams.md)
- [Running your own remote server](./docs/remote-oauth.md)
- [Threat model](./docs/threat-model.md)
- [Uninstall](./docs/uninstall.md)
- [Zoteus and zotero-mcp, side by side](https://zoteus.com/docs/zoteus-and-zotero-mcp/)

Everything else is in [docs/](./docs) and on [zoteus.com/docs](https://zoteus.com/docs).

## Privacy

Zoteus runs on your machine, and usage logging is off by default. Your AI client sees the tool results. Features you turn on, like scholarly lookups or API embeddings, contact those services. Details in [PRIVACY.md](./PRIVACY.md).

## Contributing

Issues and pull requests are welcome. See [CONTRIBUTING.md](./CONTRIBUTING.md). MIT licensed.

## Acknowledgements

Built on the [Model Context Protocol](https://modelcontextprotocol.io), the [Zotero Web API](https://www.zotero.org/support/dev/web_api/v3/basics), [citeproc-js](https://citeproc-js.readthedocs.io) and the [Citation Style Language](https://citationstyles.org). Not affiliated with or endorsed by the Corporation for Digital Scholarship / Zotero.

citeproc-js implements the Citation Style Language. (c) Frank Bennett, used under the Common Public Attribution License 1.0. <https://citationstyles.org/> Dependency notices are collected in [`THIRD_PARTY_NOTICES.md`](./THIRD_PARTY_NOTICES.md).
