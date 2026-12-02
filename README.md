# MigrationGuard — Database Migration Risk Analyzer

MigrationGuard is a browser-based developer tool for analyzing SQL database migration scripts before production deployment. Built with vanilla HTML, CSS, and JavaScript, it runs completely locally in the browser with no frameworks, backend services, or external API calls.

## Features

- **Dual-Panel SQL Editor**: Compare a previous schema or migration against a target SQL script with syntax highlighting, line numbers, `.sql` file upload, input swapping, and keyboard shortcuts (`Ctrl/Cmd + Enter` to analyze).
- **Comment- & String-Aware Risk Engine**: Strips SQL comments (`--`, `#`, `/* */`) and quoted string literals (`'...'`, `$$...$$`) before rule evaluation so keywords inside comments or text values do not trigger false positives.
- **Imperative & Declarative Analysis**: Analyzes standalone `ALTER`/`DROP`/`CREATE` scripts as well as schema-to-schema differences between `CREATE TABLE` definitions.
- **Rollback Assessment**: Evaluates whether each change has a plausible inverse DDL operation (`Rollback available`, `Rollback incomplete`, or `Manual recovery required`) and generates a reference rollback SQL preview.
- **Migration Diff Viewer**: Highlights added, removed, modified, and potentially destructive statements with quick filters.
- **Actionable Recommendations**: Generates dialect-aware guidance (PostgreSQL, MySQL, Standard SQL) specific to the detected operations.
- **Local History & Overview Dashboard**: Tracks real session metrics, risk distribution charts, and chronological activity in `localStorage` across multiple projects.
- **Report Export**: Download reports as Markdown (`.md`) or JSON (`.json`), or copy them directly to the clipboard.
- **Built-In Samples**: Includes realistic migration scenarios for `DROP TABLE`, `NOT NULL` column additions, primary key modifications, and safe additive changes.

## Risk Classification

| Severity | Examples |
| --- | --- |
| **Critical** | `DROP TABLE`, `TRUNCATE TABLE`, `DROP COLUMN`, `DROP DATABASE`/`SCHEMA`, unbounded `DELETE`, dropping or rewriting a primary key |
| **High** | Setting `NOT NULL` without default/backfill, narrowing or incompatible data type changes, adding `UNIQUE` constraints, renaming columns/tables without a compatibility period, blocking `CREATE INDEX` |
| **Medium** | Adding columns without defaults, unvalidated foreign keys or `CHECK` constraints, `DROP INDEX`, altering column defaults, expensive table alterations |
| **Low** | Non-destructive nullable column additions, `COMMENT ON`, concurrent index builds, online constraint validation, additive table creation |

> **Static Analysis Disclaimer**: Risk scores (0–100) and verdicts are heuristic guidance. Static analysis cannot inspect live table row counts, traffic load, lock queues, or replication lag—always validate migrations on a production-like staging clone.

## Project Structure

```text
├── index.html   # Application layout, views, and semantic markup
├── style.css    # Dark charcoal & light theme styles, responsive layout
├── script.js    # SQL lexer, risk engine, rollback analyzer, diff viewer, and UI logic
└── README.md    # Project documentation
```

## Running Locally

Because MigrationGuard uses native ES modules (`<script type="module" src="./script.js">`), serve the directory over a local HTTP server (for example, Vite or Python's built-in server):

```bash
# Using Vite (included in package.json)
npm run dev
```

Or with any static file server:

```bash
python3 -m http.server 3000
```

Then open `http://localhost:3000` in your browser.

## Persistence & Privacy

All preferences (theme, SQL dialect, strict review mode, projects) and saved migration reports are stored locally in your browser's `localStorage`. No SQL scripts or report data leave your machine.
