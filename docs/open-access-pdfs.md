# Open-access PDFs

Zoteus can find the free copy of a paper and attach it, using the DOI already on the item.

This is not a way past a paywall. It finds only copies OpenAlex already knows about: arXiv,
PubMed Central and Europe PMC, DOAJ journals, and institutional repositories. When there is
no free copy, it says so in one sentence instead of guessing.

## Finding, without attaching

`zotero_scholar` with `action: "lookup"` reports what it found and writes nothing:

```json
{
  "action": "lookup",
  "doi": "10.1038/nature14539",
  "work": { "title": "Deep Learning", "citationCount": 80000 },
  "oa": {
    "url": "https://arxiv.org/pdf/2501.12345v1",
    "source": "arXiv",
    "version": "submitted",
    "licence": "cc-by",
    "versionCaveat": "This is a submitted manuscript (a preprint), not the published paper: ..."
  },
  "oaChecked": true
}
```

Three answers, kept apart on purpose:

| What you get | What it means |
| --- | --- |
| `oa` present | OpenAlex knows of a free PDF, at that URL, of that version |
| no `oa`, `oaChecked: true` | OpenAlex looked and reports no open-access copy |
| no `oa`, `oaChecked: false` | OpenAlex did not answer and the metadata came from Crossref, which has no open-access verdict. Nobody looked |

The lookup costs no extra request: the open-access block was already in the work object
Zoteus fetches for every lookup.

## Attaching

`zotero_attach_file` with `find_oa: true` and no `url`/`path`:

```
zotero_attach_file { "parent": "ABCD1234", "find_oa": true }
```

It reads the item's DOI (the DOI field, or a `DOI: 10.…` line in Extra for the item types
Zotero gives no DOI field), asks OpenAlex, downloads the PDF, checks that it really is one,
and stores it through whichever write path is available (the Zotero desktop app when it is
reachable, otherwise the cloud Web API).

## Which version you got

An open-access copy is often **not** the publisher's version of record. A green copy in a
repository may be the author's accepted manuscript (the reviewed text, different pagination)
or a submitted preprint (before review at all). Citing a page number from one of those points
at a page that does not exist in the version your reader holds.

So the version travels with the file rather than being flattened away:

- the tool result carries `oa.source`, `oa.version`, `oa.licence` and a `versionCaveat`
  sentence whenever the copy is not the version of record;
- the attachment's **title** in Zotero is written as, for example,
  `Open-access PDF (arXiv, submitted manuscript, cc-by)`;
- the attachment's **URL** field is the link the file came from.

Pass your own `title` to override the generated one.

## When nothing is attached, and why

Each answer is a different fact, and none of them is reported as any of the others. The
ordinary ones are results, not errors: `outcome` names which one it was, the summary starts
"Nothing was attached", and the result carries any link to hand the user. Running `find_oa`
over a whole reading list therefore reads as a list of answers, not a list of failures.

| `outcome` | Situation | What Zoteus says |
| --- | --- | --- |
| `already_has_pdf` | The item already has a PDF | Nothing is downloaded; `attachment` is the existing PDF's key |
| `no_doi` | The item has no DOI | There is nothing to search by. Attach by hand, or put the DOI on the item |
| `no_oa_record` | OpenAlex has no record of the DOI | It cannot say whether a free copy exists. Check the DOI |
| `no_oa_copy` | OpenAlex reports the work is closed | No open-access copy of that DOI. Get the PDF through your institution |
| `oa_no_pdf_link` | OpenAlex says the work is open but names only a web page | The page is returned as `landingPage`; the work is **not** called paywalled |
| `oa_download_blocked` | A free PDF exists but its host refused it, or served something that is not a PDF | The link is returned as `oaUrl`, and `blockedBy` says what stopped it (`http_403`, `not_a_pdf`, ...) |

"Attach by hand" depends on where Zoteus runs. On a local install that is `url` or `path`. On
a remote or hosted server `path` is the server's disk, so the advice is `file` (a PDF the
user uploads in the chat; ChatGPT passes it to the tool directly) or `url` with a direct link
to the PDF.

What stays an **error**: bad arguments, a parent key that does not exist, OpenAlex failing
(that is **not** evidence there is no free copy; retry shortly), a repository host that could
not be reached at all, and a failed write or upload.

The `not_a_pdf` case is the important one. A sign-in page or a "verify you are human"
interstitial is frequently served with `Content-Type: application/pdf`, and stored as the
item's full text it would then be read as the paper by `zotero_get_fulltext` and indexed by
`zotero_semantic_search`. So the decision is made from the bytes alone: no `%PDF-` header
means no attachment, whatever the server claimed, and the refusal happens before any item is
created, so a rejected candidate leaves the library byte for byte unchanged.

## Operator controls

`ZOTEUS_OA_FETCH` (default `true`) decides whether Zoteus may **download** from the host a
lookup named. Finding and reporting a link is always allowed, so turning it off does not make
discovery go silent: `zotero_scholar` still returns the `oa` block, and `find_oa` still tells
you the URL it found and then declines to fetch it.

Turn it off on a shared deployment where you do not want Zoteus fetching from whatever host a
lookup names. It is not a switch for all egress: the caller-named `url` argument of
`zotero_attach_file` and `zotero_import` stays available, so users can still download the
file themselves and attach it with `url`, or with `path` on a local install.

What every download is held to does not depend on that setting. An open-access fetch, and a
`url` given to a hosted Zoteus (one reached over the network rather than stdio), both go
through the same bounded transport: https only, public hosts only, redirects followed by hand
so every hop is re-checked against private address space and connected to the address that
was checked, and a 64 MB cap enforced while streaming rather than after buffering. So
`url: "http://169.254.169.254/..."` or `http://127.0.0.1:<port>/...` from a tenant of a hosted
deployment is refused before any request goes out. A local, stdio Zoteus keeps fetching `url`
from wherever its user points it, including http and their own loopback: that is their
machine. A legitimate file above the cap is still attachable with `path` on a local install, or
through Zotero itself.

There is a clock on them too, and it covers the body, not just the connection: 120 seconds for
the whole open-access download including every redirect (300 seconds for a `url` handed to a
hosted Zoteus), and 30 seconds of silence mid-file before the host is given up on. A repository that answers instantly and then trickles the file cannot
hold the tool call open; you get a sentence saying which limit was reached, and the link, so
you can fetch it yourself and attach it with `path`.
