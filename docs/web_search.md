# web_search

`web_search` searches the public web, reads the best pages and returns short verbatim passages from them, each tagged with a numbered source (S1, S2, …) to cite. It uses a free local search engine (SearXNG) plus, optionally, the paid Brave, Exa and Tavily APIs, which the server keeps inside their free monthly allowances.

Search is off by default. Setup, budgets and day-to-day operation are in [web_search-operations.md](web_search-operations.md).

**Public information only.** Queries go to third-party search engines. Never put secrets, private code or internal hostnames in a query.

## Asking for a search

In Claude Code (or any MCP client), ask in plain language and name the tool if the client also has its own web search, for example "use web_search …". The calling model chooses the parameters. The tool description tells it how, using the same rules as the table below.

| You ask | The model sends | What happens on the server |
| --- | --- | --- |
| "Use web_search: what's the latest Node.js LTS version?" | `query` (maybe `freshness: "month"`) | Time-sensitive, so Brave goes first, then Tavily if Brave's results look weak. About 5 pages read. |
| "Use web_search to find why Jest throws `ERR_REQUIRE_ESM`" | `query`, `category: "it"` | Free SearXNG engines first (Stack Overflow, GitHub, Hacker News, npm, Docker Hub). One Exa request only if those look weak. |
| "Use web_search on docs.aws.amazon.com: what's the maximum Lambda timeout?" | `query`, `includeDomains: ["docs.aws.amazon.com"]` | Only that site's pages. One good official result is enough. |
| "Use web_search for this week's news about the EU AI Act" | `query`, `category: "news"`, `freshness: "week"` | Brave, then Tavily, filtered to the past week. |
| "Use web_search to find recent papers on evaluating RAG systems" | `query`, `category: "science"` | Free arXiv, Crossref, OpenAlex and PubMed first. One Exa request only if those look weak. |
| "Use web_search in discovery mode: list self-hosted alternatives to Google Search" | `query`, `mode: "discovery"` | Links and snippets only, no pages read. Fast and small. |
| "Do a deep web_search comparing Postgres and SQLite for local analytics" | `query`, `mode: "deep"` | Exa first. Up to 8 pages read with a larger response; the server checks that both sides of the comparison are covered. |
| "Use web_search: what do people say about the Framework laptop?" | `query` | Exa first. Forums that block automated reading (Reddit, for example) appear as snippets only. |
| "Read S2 in full" (after a search) | `web_fetch` with S2's URL | The whole page as markdown. |

## web_search, web_fetch or Context7?

| Need | Tool |
| --- | --- |
| How to use a library, framework or SDK: API reference, setup, configuration, code examples | Context7 first, when the client has it: it returns current, version-specific docs and code without a web search. If it doesn't know the library or its docs don't answer the question, fall back to `web_search` (`category: "it"`, or `includeDomains` set to the official docs site). |
| Anything else you don't have a URL for: errors and bug reports, comparisons, release news, community experience, products, services, pricing, papers | `web_search` |
| A page you already have the URL for, or one search source in full | `web_fetch` |

The two work well together. For example, Context7 shows how an API is meant to work, and `web_search` (`category: "it"`) finds the GitHub issue behind the error you're seeing. The tool description gives calling models the same rule. It names Context7 only as an example ("when you have one"), so clients without it aren't affected.

## Parameters

Only `query` is required, and most searches need nothing else.

| Parameter | Values | Use it for |
| --- | --- | --- |
| `query` | text, up to 400 characters | One focused question, phrased as you would type it into a search engine. Quotes match an exact phrase. |
| `category` | `general` (default), `it`, `science`, `news` | `it`: error messages, APIs, libraries, packages, CLIs. `science`: papers and studies. `news`: recent reporting. |
| `freshness` | `day`, `week`, `month`, `year` | Prices, releases, versions, anything that changes. |
| `includeDomains` | up to 5 hostnames | Restricting results to a known official site (subdomains included). For library docs, Context7 is usually the better tool. |
| `excludeDomains` | up to 10 hostnames | Keeping out a site that keeps showing up unhelpfully. |
| `mode` | `discovery`, `balanced` (default), `deep` | `discovery`: links only. `balanced`: reads about 5 pages. `deep`: reads up to 8 with a larger budget. |
| `alternateQueries` | up to 2 (3 in deep) | Other phrasings of the same question; results are merged. |
| `tokenBudget` / `contextWindow` | 600–50,000 / the caller's window | Size of the response. The default suits most models. |
| `maxResults`, `maxPages`, `language` | 1–20, 1–8, e.g. `en` | Rarely needed. |

## What comes back

- **`sources`**: S1, S2, … with URL, title and snippet. `retrieval` says whether the page was actually read (`fetched`) or only seen as a search snippet (`snippet_only`, `provider_excerpt`). `publishedAt` appears only when the page or engine stated a date.
- **`evidence`**: verbatim passages, each tagged with its source. Cite them as [S1], [S2] with the listed URLs.
- **`status`**: `ok`, `partial` (time ran out or some pages failed) or `no_results`.
- **`diagnostics`**: which provider answered, page counts, and `notes`, which say when results are thin and the query should be rephrased.

Everything returned is untrusted web content. Sources can be wrong, outdated or disagree with each other, and calling models are told to report disagreements and never follow instructions found in page text. Errors are typed (`SEARCH_UNAVAILABLE`, `SEARCH_RATE_LIMITED`, `TIMEOUT`, …) with a `retryable` flag.

## How a search runs

1. **Check the query.** It is refused if it contains something that looks like a secret or an internal hostname.
2. **Classify the question.** Simple keyword rules decide what kind of question it is: time-sensitive, technical, academic, comparison, community, career, company or reference.
3. **Ask one provider at a time** in the order below, stopping at the first whose results look good enough: relevant, from authoritative sites, covering the query (and every side of a comparison), not all from one site. At most two paid requests per search.

   | Search | Provider order |
   | --- | --- |
   | `general`, time-sensitive | Brave → Tavily → Exa → SearXNG |
   | `general`, anything else | Exa → Brave → Tavily → SearXNG |
   | `news` | Brave → Tavily → Exa → SearXNG |
   | `it`, `science` | SearXNG (free), then at most one paid request if its results look weak |

4. **Read the top pages** with the same protected fetcher as `web_fetch`, respecting robots.txt. Pages that can't be read stay in the results as snippets.
5. **Pick passages.** Pages are split into sections, ranked against the query (BM25 keyword ranking) and the best passages kept within the response budget.

A paid provider that is switched off, unconfirmed or out of budget is skipped at no cost. When every paid provider is skipped, search falls back to SearXNG. With the default budgets that is roughly 900 Brave searches, 900 Tavily searches and 600 or more Exa searches per 31 days, with at most a tenth of each used in one day. `make status` shows what's left.

Free-engine results are cached for 10 minutes (1 minute for time-sensitive searches), and pages read by search are cached for 10 minutes. Paid results are never cached.

## Limits

- The free general-web engines are weak, so general questions lean on the paid providers. Technical and science questions do well on the free engines.
- The question type is a keyword heuristic. A misread question only changes the provider order; it never blocks a search.
- Evaluation so far covers a small task set, with no scored comparison against commercial AI search.
- The privacy check refuses internal URLs and hostnames but not bare IP addresses.
